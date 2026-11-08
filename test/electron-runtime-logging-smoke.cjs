// node test/electron-runtime-logging-smoke.cjs
// Two sequential production Electron processes share only this run's TEMP profile.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const projectRoot = path.resolve(__dirname, '..')
const write = (root, name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value, null, 2))
const readLogs = root => fs.readFileSync(path.join(root, 'profile/logs/desktop.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))

const command = async (root, name, executable, args, env = process.env) => {
  console.log('COMMAND ' + JSON.stringify({ executable, args }))
  const child = spawn(executable, args, { cwd: projectRoot, env, windowsHide: true,
    ...(name === 'audit-cdp' ? { timeout: 60000 } : {}), stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout = fs.createWriteStream(path.join(root, name + '.stdout.log'))
  const stderr = fs.createWriteStream(path.join(root, name + '.stderr.log'))
  const streamsClosed = Promise.all([once(stdout, 'close'), once(stderr, 'close')])
  child.stdout.pipe(stdout); child.stderr.pipe(stderr)
  child.stdout.on('data', chunk => process.stdout.write(chunk))
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  const [code, signal] = await once(child, 'close')
  await streamsClosed
  write(root, name + '.exit-code.json', { code, signal, pid: child.pid, executable, args })
  return code
}

const freePort = async () => {
  const reservation = require('node:net').createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  return port
}

const waitUntil = async (read, label) => {
  for (let i = 0; i < 400; i++) {
    const value = await read()
    if (value) return value
    await delay(50)
  }
  throw new Error('Timed out: ' + label)
}

const childRun = async (root, phase, origin, cdpPort) => {
  const { app, BrowserWindow, ipcMain } = require('electron')
  const profile = path.join(root, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  fs.mkdirSync(path.join(profile, 'browser-session'), { recursive: true })
  app.setPath('sessionData', path.join(profile, 'browser-session'))
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
  app.commandLine.appendSwitch('remote-debugging-port', String(cdpPort))
  // Match the package root when Electron's entry file lives in test/.
  require('../modules/utils.js').getRootPath = () => projectRoot
  const { prepareSetting, STORE_PATH } = require('../modules/init_folder_setting.js')
  assert.equal(STORE_PATH, profile)
  const database = require('../modules/database.js')
  const marker = path.join(profile, '.runtime-logging-smoke')
  if (phase === 'first') {
    assert.ok(!fs.existsSync(marker))
    const library = path.join(profile, 'Library')
    fs.mkdirSync(library)
    const Manga = database.prepareMangaModel(path.join(profile, 'database.sqlite'))
    const Metadata = database.prepareMetadataModel(path.join(profile, 'metadata.sqlite'))
    await Promise.all([Manga.sync(), Metadata.sync()])
    for (let i = 1; i <= 3; i++) {
      const filepath = path.join(library, 'Fixture ' + i)
      fs.mkdirSync(filepath)
      fs.copyFileSync(path.join(projectRoot, 'public/icon.png'), path.join(filepath, '01.png'))
      await Manga.create({ id: 'fixture-' + i, title: 'Runtime fixture ' + i, filepath, type: 'folder', pageCount: 1,
        mtime: fs.statSync(filepath).mtime.toISOString(), bundleSize: 0, status: 'non-tag' })
    }
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
    fs.writeFileSync(path.join(profile, 'setting.json'), JSON.stringify({ ...prepareSetting(), library, metadataPath: profile,
      language: 'zh-CN', theme: 'light', scanConcurrency: 25, loadOnStart: false, autoCheckUpdates: false, enabledLANBrowsing: false,
      startOnLogin: false, minimizeOnStart: false, minimizeToTray: false, closeToTray: false, proxy: '', disableRandomTag: true }))
    fs.writeFileSync(path.join(profile, 'collectionList.json'), '[]')
    fs.writeFileSync(marker, 'TEMP runtime logging fixture')
  } else assert.equal(fs.readFileSync(marker, 'utf8'), 'TEMP runtime logging fixture')

  let main, audit, armed = false, entered = false, release, model
  const gate = new Promise(resolve => { release = resolve })
  const prepareManga = database.prepareMangaModel
  database.prepareMangaModel = (...args) => {
    model = prepareManga(...args)
    assert.equal(path.resolve(model.sequelize.options.storage), path.join(profile, 'database.sqlite'))
    const findAll = model.findAll.bind(model)
    model.findAll = async (...query) => {
      if (armed && query[0]?.attributes?.includes('mtime')) { armed = false; entered = true; await gate }
      return findAll(...query)
    }
    return model
  }
  const validation = { success: false, phase, profile, origin, cdpPort, checks: {}, rendererErrors: [] }
  const scanSql = []
  app.on('browser-window-created', (_event, win) => {
    // Keep only this fixture's real windows hidden. Business IPC/logger are untouched.
    win.show = () => {}; win.focus = () => {}
    win.webContents.setBackgroundThrottling(false)
    const loadURL = win.loadURL.bind(win)
    win.loadURL = value => {
      const url = new URL(value)
      assert.equal(url.origin, 'http://localhost:15374')
      return loadURL(origin + url.pathname + url.search + url.hash)
    }
    win.webContents.on('console-message', (_event, level, message) => {
      if (level >= 3 && !message.includes('Content Security Policy')) validation.rendererErrors.push(message)
    })
    if (!main) main = win
  })
  const evaluate = code => main.webContents.executeJavaScript(code)
  const screenshot = async (win, name) => {
    await win.webContents.executeJavaScript('(async () => { await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); await Promise.allSettled(document.getAnimations().filter(a => a.effect.getComputedTiming().iterations !== Infinity).map(a => a.finished)) })()')
    fs.writeFileSync(path.join(root, name), (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG())
  }
  let productionLoaded = false
  try {
    require('../index.js')
    productionLoaded = true
    await waitUntil(async () => main && !main.webContents.isLoading() && await evaluate('Boolean(window.appApi && document.querySelector(".runtime-status-entry"))'), 'production main Vue/preload')
    await waitUntil(() => evaluate('!document.querySelector("button[title=深度扫描]").disabled'), 'initial library load')
    assert.equal(await model.count(), phase === 'first' ? 3 : 29)
    assert.equal((await evaluate('window.appApi.loadSetting()')).scanConcurrency, 25)
    assert.equal(await evaluate('Boolean(window.ipcRenderer)'), false, 'Production named preload API is used')
    if (phase === 'first') {
      let auditComplete = false
      const auditCommand = command(root, 'audit-cdp', process.env.STAGE5_NODE_EXECUTABLE,
        [path.join(projectRoot, 'test/electron-audit-smoke.js'), String(cdpPort), path.join(root, 'electron-audit.png')],
        { ...process.env, AUDIT_SMOKE_START_TASK: '' }).finally(() => { auditComplete = true })
      // Hidden windows need a capturer to produce CDP screenshot frames.
      // Keep the real compositor painting while the unchanged smoke runs.
      const painting = (async () => {
        while (!auditComplete) {
          const win = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes('audit.html'))
          if (win && !win.webContents.isLoading()) await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
          await delay(100)
        }
      })()
      const code = await auditCommand
      await painting
      validation.checks.existingAuditSmokeExitCode = code
      // Preserve the original verdict and finish the independent runtime checks.
      audit = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes('audit.html'))
      assert.ok(audit)
      const originalBooks = await model.findAll({ raw: true })
      assert.equal(originalBooks.length, 3, 'existing audit smoke runs before new scan fixtures')
      const names = Array.from({ length: 26 }, (_, index) => `Scan ${String(index + 1).padStart(2, '0')}`)
      for (const name of names) {
        const folder = path.join(profile, 'Library', name)
        fs.mkdirSync(folder)
        fs.copyFileSync(path.join(projectRoot, 'public/icon.png'), path.join(folder, '01.png'))
      }
      await evaluate(`(() => {
        window.concurrentScanStates = []
        window.stopConcurrentScanStates = window.appApi.onRuntimeState(state => window.concurrentScanStates.push(state))
      })()`)
      model.sequelize.addHook('afterQuery', 'concurrent-scan-smoke', (options, query) => {
        scanSql.push({ statement: query.sql.trim(), transactionId: options.transaction?.id || null })
      })
      armed = true
      await evaluate('document.querySelector("button[title=深度扫描]").click()')
      await waitUntil(() => entered, 'real scan SQLite query barrier')
      await waitUntil(() => evaluate('document.querySelector(".runtime-status-entry").textContent.includes("1")'), 'main active task')
      await evaluate('document.querySelector(".runtime-status-entry").click()')
      await waitUntil(() => evaluate('Boolean(document.querySelector(".runtime-log-task"))'), 'main task panel')
      await waitUntil(() => audit.webContents.executeJavaScript('Boolean(document.querySelector(".runtime-log-task"))'), 'audit task panel')
      validation.checks.active = {
        main: await evaluate('window.appApi.getRuntimeState()'),
        audit: await audit.webContents.executeJavaScript('window.auditApi.getRuntimeState()')
      }
      assert.deepEqual(validation.checks.active.main.tasks, validation.checks.active.audit.tasks)
      assert.equal(validation.checks.active.main.tasks[0].task, 'scan')
      await screenshot(main, 'electron-main-active.png')
      await screenshot(audit, 'electron-audit-active.png')
      release()
      await waitUntil(() => evaluate('document.querySelector(".runtime-status-entry").textContent.includes("0") && [...document.querySelectorAll(".runtime-log-entry")].some(n => n.textContent.includes("scan.finish"))'), 'scan finish UI')
      await waitUntil(() => evaluate('!document.querySelector("button[title=深度扫描]").disabled'), 'scan IPC result applied by main UI')
      model.sequelize.removeHook('afterQuery', 'concurrent-scan-smoke')
      await waitUntil(() => audit.webContents.executeJavaScript('[...document.querySelectorAll(".runtime-log-entry")].some(n => n.textContent.includes("scan.finish")) && !document.querySelector(".runtime-log-task")'), 'audit finish UI')
      const books = await evaluate('window.appApi.library.load({ scan: false })')
      assert.equal(books.length, 29)
      assert.equal(new Set(books.map(book => book.id)).size, 29)
      const persisted = await model.findAll({ raw: true })
      assert.deepEqual(persisted.map(book => book.id).sort(), books.map(book => book.id).sort())
      assert.deepEqual(persisted.filter(book => book.id.startsWith('fixture-')).sort((left, right) => left.id.localeCompare(right.id)),
        originalBooks.sort((left, right) => left.id.localeCompare(right.id)))
      const addedBooks = persisted.filter(book => !book.id.startsWith('fixture-'))
      assert.deepEqual(addedBooks.map(book => book.relativePath).sort(), names)
      for (const book of addedBooks) {
        assert.equal(book.filepath, path.join(profile, 'Library', book.relativePath))
        assert.equal(book.type, 'folder')
        assert.equal(book.pageCount, 1)
        assert.equal(book.bundleSize, fs.statSync(path.join(projectRoot, 'public/icon.png')).size)
        assert.equal(book.exist, 1)
        assert.ok(fs.existsSync(book.coverPath))
      }
      const writes = scanSql.filter(query => /^(INSERT|UPDATE)\b/i.test(query.statement))
      const begins = scanSql.filter(query => /^BEGIN\b/i.test(query.statement))
      const commits = scanSql.filter(query => /^COMMIT\b/i.test(query.statement))
      const outsideTransactionWrites = writes.filter(query => !query.transactionId).length
      const transactionWriteCounts = commits.map(commit => writes.filter(query => query.transactionId === commit.transactionId).length)
      assert.equal(writes.length, 26)
      assert.ok(writes.every(query => /^INSERT\b/i.test(query.statement)))
      assert.equal(outsideTransactionWrites, 0)
      assert.equal(begins.length, 2)
      assert.equal(commits.length, 2)
      assert.deepEqual(commits.map(query => query.transactionId), begins.map(query => query.transactionId))
      assert.ok(transactionWriteCounts.every(count => count > 0 && count <= 25))
      assert.equal(transactionWriteCounts.reduce((sum, count) => sum + count, 0), 26)
      assert.equal(scanSql.filter(query => /^(ROLLBACK|SAVEPOINT)\b/i.test(query.statement)).length, 0)
      validation.checks.scanSql = { writes: writes.length, outsideTransactionWrites, commits: commits.length, transactionWriteCounts, queries: scanSql }
      validation.checks.books = persisted.map(({ id, relativePath, type, pageCount, bundleSize }) => ({ id, relativePath, type, pageCount, bundleSize }))
      const mainLogs = await evaluate('window.appApi.getRuntimeLogs(400)')
      const auditLogs = await audit.webContents.executeJavaScript('window.auditApi.getRuntimeLogs(400)')
      const scans = mainLogs.filter(e => e.module === 'library' && e.event.startsWith('scan.'))
      assert.equal(scans[0].event, 'scan.start')
      assert.deepEqual(scans[0].details, { mode: 'deep', concurrency: 25 })
      assert.ok(scans.every(entry => entry.operationId === scans[0].operationId))
      assert.ok(scans.every(entry => ['scan.start', 'scan.discovered', 'scan.progress', 'scan.finish'].includes(entry.event)))
      assert.equal(scans.filter(entry => entry.event === 'scan.discovered').length, 1)
      assert.equal(scans.find(entry => entry.event === 'scan.discovered').progress.total, 29)
      const progress = scans.filter(entry => entry.event === 'scan.progress').map(entry => entry.progress)
      assert.ok(progress.length > 0)
      assert.ok(progress.some(value => value.phase === 'persisting'))
      for (let index = 0; index < progress.length; index += 1) {
        assert.equal(progress[index].total, 29)
        assert.ok(progress[index].completed > (progress[index - 1]?.completed || 0))
        assert.ok(progress[index].completed <= 29)
      }
      assert.equal(progress.at(-1).completed, 29)
      assert.equal(scans.at(-1).event, 'scan.finish')
      assert.equal(scans.filter(entry => entry.event === 'scan.finish').length, 1)
      assert.deepEqual(scans.at(-1).progress, { phase: 'completed', completed: 29, total: 29 })
      assert.deepEqual({ ...scans.at(-1).details, durationMs: 0 }, { completed: 29, added: 26, updated: 0, moved: 0, removed: 0, failed: 0, durationMs: 0 })
      const states = await evaluate('window.stopConcurrentScanStates(); window.concurrentScanStates')
      const active = states.flatMap(state => state.tasks).filter(task => task.operationId === scans[0].operationId)
      assert.ok(active.length > 0)
      assert.ok(active.every(task => task.task === 'scan' && task.status === 'running'))
      for (let index = 1; index < active.length; index += 1) assert.ok(active[index].completed >= active[index - 1].completed)
      assert.deepEqual(states.at(-1).tasks, [])
      assert.deepEqual((await evaluate('window.appApi.getRuntimeState()')).tasks, [])
      assert.deepEqual((await audit.webContents.executeJavaScript('window.auditApi.getRuntimeState()')).tasks, [])
      validation.checks.scanStates = states
      assert.deepEqual(auditLogs.filter(e => e.operationId === scans[0].operationId), scans)
      assert.deepEqual(readLogs(root).filter(e => e.operationId === scans[0].operationId), scans)
      const mainRows = await evaluate('[...document.querySelectorAll(".runtime-log-entry")].filter(n => n.textContent.includes("scan.")).map(n => n.textContent)')
      const auditRows = await audit.webContents.executeJavaScript('[...document.querySelectorAll(".runtime-log-entry")].filter(n => n.textContent.includes("scan.")).map(n => n.textContent)')
      assert.deepEqual(mainRows, auditRows)
      validation.checks.scan = scans
      validation.checks.sharedDisplayedRows = mainRows
      await screenshot(main, 'electron-main-completed.png')
      await screenshot(audit, 'electron-audit-completed.png')
    } else {
      const previous = JSON.parse(fs.readFileSync(path.join(root, 'first-validation.json'), 'utf8'))
      const books = await evaluate('window.appApi.library.load({ scan: false })')
      assert.deepEqual(books.map(({ id, relativePath, type, pageCount, bundleSize }) => ({ id, relativePath, type, pageCount, bundleSize }))
        .sort((left, right) => left.id.localeCompare(right.id)), previous.checks.books.sort((left, right) => left.id.localeCompare(right.id)))
      const logs = await evaluate('window.appApi.getRuntimeLogs(400)')
      assert.deepEqual(logs.filter(e => e.operationId === previous.checks.scan[0].operationId), previous.checks.scan)
      assert.equal(logs.filter(e => e.module === 'runtime' && e.event === 'start').length, 2)
      assert.equal((await evaluate('window.appApi.getRuntimeState()')).tasks.length, 0)
      await evaluate('document.querySelector(".runtime-status-entry").click()')
      await waitUntil(() => evaluate('[...document.querySelectorAll(".runtime-log-entry")].some(n => n.textContent.includes("scan.finish"))'), 'restart UI history')
      validation.checks.restartHistory = true
      await screenshot(main, 'electron-restarted.png')
    }
    assert.equal(ipcMain._invokeHandlers.has('audit:get-logs'), false)
    validation.checks.oldAuditLogHandlerAbsent = true
    assert.equal(fs.existsSync(path.join(profile, 'logs/web.jsonl')), false)
    assert.deepEqual(validation.rendererErrors, [])
    validation.success = true
  } catch (error) {
    validation.error = error.stack
    if (main && !main.isDestroyed()) await screenshot(main, phase + '-failed.png').catch(() => {})
    throw error
  } finally {
    release()
    model?.sequelize.removeHook('afterQuery', 'concurrent-scan-smoke')
    write(root, phase + '-validation.json', validation)
    // Exercise the actual before-quit close path. The parent proves the flush after exit.
    if (productionLoaded) app.quit()
    else app.exit(1)
  }
}

const main = async () => {
  assert.ok(!fs.existsSync(path.join(projectRoot, 'data')) && !fs.existsSync(path.join(projectRoot, 'portable')), 'Non-portable checkout required')
  if (process.versions.electron) {
    console.log('ELECTRON_RUNTIME_CHILD ' + JSON.stringify({ argv: process.argv, electron: process.versions.electron }))
    await childRun(process.argv[2], process.argv[3], process.env.STAGE5_FRONTEND_ORIGIN, Number(process.env.STAGE5_CDP_PORT))
    return
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emm-stage5-electron-'))
  console.log('STAGE5_ELECTRON_OUTPUT ' + root)
  const { createServer } = await import('vite')
  const vite = await createServer({ root: projectRoot, cacheDir: path.join(root, 'vite-cache'),
    server: { host: '127.0.0.1', port: await freePort(), strictPort: true, open: false, hmr: false, watch: null } })
  const validation = { success: false, processes: [] }
  try {
    await vite.listen()
    const origin = `http://127.0.0.1:${vite.httpServer.address().port}`
    for (const phase of ['first', 'second']) {
      const env = { ...process.env, STAGE5_NODE_EXECUTABLE: process.execPath, STAGE5_FRONTEND_ORIGIN: origin, STAGE5_CDP_PORT: String(await freePort()) }
      delete env.ELECTRON_RUN_AS_NODE
      const code = await command(root, phase, require('electron'), [__filename, root, phase], env)
      assert.equal(code, 0, phase + ' Electron exit')
      const result = JSON.parse(fs.readFileSync(path.join(root, phase + '-validation.json'), 'utf8'))
      assert.equal(result.success, true, result.error)
      // Read the real file only after the OS has reaped the Electron process.
      const logs = readLogs(root)
      const starts = logs.filter(e => e.module === 'runtime' && e.event === 'shutdown.start')
      const finishes = logs.filter(e => e.module === 'runtime' && e.event === 'shutdown.finish')
      const expected = phase === 'first' ? 1 : 2
      assert.equal(starts.length, expected)
      assert.equal(finishes.length, expected)
      assert.equal(logs.at(-1).event, 'shutdown.finish')
      validation.processes.push({ phase, code, shutdownStarts: starts, shutdownFinishes: finishes, result })
    }
    validation.runtimeSuccess = true
    validation.success = validation.processes[0].result.checks.existingAuditSmokeExitCode === 0
    process.exitCode = validation.success ? 0 : 1
    console.log('STAGE5_ELECTRON_RUNTIME_OK ' + root)
  } catch (error) { validation.error = error.stack; throw error }
  finally { await vite.close(); write(root, 'validation.json', validation) }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1 })
