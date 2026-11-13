const fs = require('node:fs')
const path = require('node:path')
const { inspectStoreFormat } = require('./store_format.js')
const { upgradeStoreFormat } = require('./store_upgrade.js')
const { relocateStore } = require('./store_relocation.js')
const { assertEmptyTarget, requireSeparateDirectories } = require('./path_migration.js')
const { writeRuntimePointer, normalRelaunchArgs } = require('./desktop_bootstrap.js')

const assertMigrationIdle = ({ taskRegistry, coordinator }) => {
  const lock = coordinator.getState()
  if (taskRegistry.snapshot().tasks.length || lock.auditRunning || lock.mutationCount) throw new Error('DATA_MIGRATION_BUSY: Wait for current tasks to finish before migrating data.')
}

const validateMigrationTarget = async (sourceDir, targetDir) => {
  if (typeof targetDir !== 'string' || !path.isAbsolute(targetDir)) throw new Error('DATA_MIGRATION_TARGET_INVALID')
  requireSeparateDirectories(sourceDir, path.resolve(targetDir))
  await assertEmptyTarget(targetDir)
  return path.resolve(targetDir)
}

const migrateDesktopStore = async ({ profileDir, sourceDir, targetDir, finalDir, portableLegacy = false, onProgress }) => {
  sourceDir = path.resolve(sourceDir)
  targetDir = path.resolve(targetDir)
  if (finalDir) finalDir = path.resolve(finalDir)
  const format = await inspectStoreFormat({ storeDir: sourceDir, sourceStorePath: sourceDir })
  const report = format.status === 'upgrade-required'
    ? await upgradeStoreFormat({ sourceDir, stagingDir: targetDir, sourceStorePath: sourceDir,
      targetStorePath: finalDir || targetDir, portableLegacy, onProgress })
    : await relocateStore({ sourceDir, targetDir, portableLegacy, onProgress })
  let dataDir = targetDir, backupDir
  if (finalDir) {
    backupDir = `${sourceDir}-backup-${Date.now()}`
    await fs.promises.rename(sourceDir, backupDir)
    try { await fs.promises.rename(targetDir, finalDir) } catch (error) {
      await fs.promises.rename(backupDir, sourceDir)
      throw error
    }
    dataDir = finalDir
  }
  onProgress?.({ phase: 'switch', completed: 1, total: 1, bytesCompleted: report.bytesTotal, bytesTotal: report.bytesTotal,
    message: '迁移完成，正在重启' })
  try { writeRuntimePointer(profileDir, dataDir) } catch (error) {
    if (backupDir) {
      await fs.promises.rename(finalDir, targetDir)
      await fs.promises.rename(backupDir, sourceDir)
    }
    throw error
  }
  const profileRoot = profileDir && path.resolve(profileDir)
  const cleanupDir = portableLegacy || (!backupDir && profileRoot === sourceDir) ? null : (backupDir || report.cleanupDir || sourceDir)
  return { ...report, dataDir, cleanupDir, ...(backupDir ? { backupDir } : {}) }
}

const promptDesktopCleanup = async ({ dialog, window, cleanupDir, fsModule = fs }) => {
  if (!cleanupDir || !fsModule.existsSync(cleanupDir)) return { prompted: false, deleted: false }
  const response = await dialog.showMessageBox(window, {
    type: 'question',
    title: '迁移已完成',
    message: '应用数据已经迁移到新目录，是否删除旧应用数据目录？',
    detail: `旧目录：${cleanupDir}\n删除后无法通过本应用恢复旧目录；如需保留备份，请选择“暂不删除”。`,
    buttons: ['删除旧目录', '暂不删除'],
    defaultId: 1,
    cancelId: 1
  })
  if (response.response !== 0) return { prompted: true, deleted: false }
  try {
    await fsModule.promises.rm(cleanupDir, { recursive: true, force: true })
    return { prompted: true, deleted: true }
  } catch (error) {
    dialog.showErrorBox('旧目录删除失败', error.message)
    return { prompted: true, deleted: false, error: error.message }
  }
}

const runDesktopMigration = async ({ app, BrowserWindow, ipcMain, dialog, bootstrap, argv = process.argv.slice(1) }) => {
  const window = new BrowserWindow({ width: 600, height: 360, resizable: false, maximizable: false, closable: false,
    title: '应用数据迁移', backgroundColor: '#f6f5f2',
    webPreferences: { preload: path.join(__dirname, 'migration-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  await window.loadFile(path.join(__dirname, 'migration.html'))
  const onProgress = event => {
    if (!window.isDestroyed()) {
      window.webContents.send('data-migration:progress', event)
      window.setProgressBar(event.phase === 'failure' ? -1 : event.phase === 'copy' && event.bytesTotal ? event.bytesCompleted / event.bytesTotal : event.total ? event.completed / event.total : 2)
    }
  }
  const failed = error => {
    onProgress({ phase: 'failure', completed: 0, total: 0, bytesCompleted: 0, bytesTotal: 0, message: error.message })
    window.setClosable(true)
    return { completed: false, error: error.message }
  }
  const execute = async migration => {
    window.setClosable(false)
    try {
      const report = await migrateDesktopStore({ profileDir: bootstrap.profileDir, ...migration, onProgress })
      const relaunchArgs = normalRelaunchArgs(argv)
      if (report.cleanupDir) relaunchArgs.push('--cleanup-old-dir', report.cleanupDir)
      app.relaunch({ args: relaunchArgs })
      app.quit()
      return report
    } catch (error) { return failed(error) }
  }
  if (ipcMain && dialog) ipcMain.handle('data-migration:select-directory', async event => {
    if (event.sender !== window.webContents) throw new Error('DATA_MIGRATION_INVALID_SENDER')
    const selection = await dialog.showOpenDialog(window, { title: '选择其他应用数据目录', properties: ['openDirectory', 'createDirectory'] })
    if (selection.canceled) return { canceled: true }
    try {
      const sourceDir = bootstrap.migration.sourceDir
      const targetDir = await validateMigrationTarget(sourceDir, selection.filePaths[0])
      return await execute({ sourceDir, targetDir, ...(bootstrap.migration.portableLegacy ? { portableLegacy: true } : {}) })
    } catch (error) { return failed(error) }
  })
  window.on('closed', () => {
    ipcMain?.removeHandler('data-migration:select-directory')
    app.quit()
  })
  return execute(bootstrap.migration)
}

const createFormatUpgradeWindow = async BrowserWindow => {
  const window = new BrowserWindow({ width: 600, height: 360, resizable: false, maximizable: false, closable: false,
    title: '升级运行时数据', backgroundColor: '#f6f5f2',
    webPreferences: { preload: path.join(__dirname, 'migration-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  await window.loadFile(path.join(__dirname, 'migration.html'), { query: { mode: 'format' } })
  return window
}

const handleBootstrapFailure = async ({ app, dialog, error, profileDir, argv = process.argv.slice(1) }) => {
  await app.whenReady()
  if (error.code !== 'DESKTOP_INITIAL_DATA_UNAVAILABLE') {
    dialog.showErrorBox('应用数据目录无法启动', error.message)
    app.quit()
    return
  }
  const response = await dialog.showMessageBox({ type: 'error', title: '无法创建默认数据目录', message: error.message,
    detail: '请选择一个空目录作为应用数据目录。', buttons: ['选择其他数据目录', '退出'], defaultId: 0, cancelId: 1 })
  if (response.response !== 0) { app.quit(); return }
  const selection = await dialog.showOpenDialog({ title: '选择应用数据目录', properties: ['openDirectory', 'createDirectory'] })
  if (selection.canceled) { app.quit(); return }
  const dataDir = selection.filePaths[0]
  try {
    await assertEmptyTarget(dataDir)
    writeRuntimePointer(profileDir, dataDir)
    app.relaunch({ args: normalRelaunchArgs(argv) })
    app.quit()
  } catch (failure) {
    dialog.showErrorBox('应用数据目录无法启动', failure.message)
    app.quit()
  }
}

module.exports = { assertMigrationIdle, validateMigrationTarget, migrateDesktopStore, promptDesktopCleanup, runDesktopMigration, createFormatUpgradeWindow, handleBootstrapFailure }
