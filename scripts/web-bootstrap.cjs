const fs = require('node:fs/promises')
const path = require('node:path')
const { inspectStoreFormat: defaultInspectStoreFormat } = require('../modules/runtime/store_format.js')
const { upgradeStoreFormat: defaultUpgradeStoreFormat } = require('../modules/runtime/store_upgrade.js')
const { PROFILE_ENTRIES } = require('../modules/runtime/path_migration.js')
const { createServer } = require('../server/index.js')

const writeLog = (logger, message, details) => {
  if (typeof logger === 'function') return logger(message, details)
  if (logger && typeof logger.info === 'function') return logger.info(message, details)
  console.log(`[web-bootstrap] ${message}`, details || '')
}

const startWebServer = ({ dataDir }) => {
  const port = Number(process.env.PORT || 8080)
  const host = process.env.HOST || (process.env.WEB_AUTH_TOKEN ? '0.0.0.0' : '127.0.0.1')
  const { app, runtime, close } = createServer({ dataDir })
  const server = app.listen(port, host, () => console.log(`Web server listening at http://${host}:${port}`))
  runtime.ready.catch(error => {
    console.error('Web runtime initialization failed:', error.message)
    server.close()
    process.exitCode = 1
  })
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    server.close()
    close().catch(error => { console.error(error.message); process.exitCode = 1 })
  })
  return { app, runtime, server, close }
}

const promoteStaging = async (stagingDir, dataDir) => {
  for (const entry of await fs.readdir(stagingDir, { withFileTypes: true })) {
    await fs.rename(path.join(stagingDir, entry.name), path.join(dataDir, entry.name))
  }
  await fs.rm(stagingDir, { recursive: true, force: true })
}

const moveDataEntries = async (dataDir, targetDir) => {
  const moved = []
  try {
    for (const entry of await fs.readdir(dataDir, { withFileTypes: true })) {
      if (entry.name === path.basename(targetDir)) continue
      await fs.rename(path.join(dataDir, entry.name), path.join(targetDir, entry.name))
      moved.push(entry.name)
    }
  } catch (error) {
    for (const name of moved.reverse()) await fs.rename(path.join(targetDir, name), path.join(dataDir, name))
    throw error
  }
}

const restoreDataEntries = async (dataDir, sourceDir) => {
  for (const entry of await fs.readdir(dataDir, { withFileTypes: true })) {
    if (entry.name !== path.basename(sourceDir)) await fs.rm(path.join(dataDir, entry.name), { recursive: true, force: true })
  }
  for (const entry of await fs.readdir(sourceDir, { withFileTypes: true })) {
    await fs.rename(path.join(sourceDir, entry.name), path.join(dataDir, entry.name))
  }
}

const recoverInterruptedUpgrade = async dataDir => {
  const entries = await fs.readdir(dataDir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const sourceBackups = entries.filter(entry => entry.isDirectory() && entry.name.startsWith('.web-format-source-'))
  if (!sourceBackups.length) return
  const stagingEntries = entries.filter(entry => entry.isDirectory() && entry.name.startsWith('.web-format-upgrade-'))
  const remaining = entries.filter(entry => !sourceBackups.includes(entry) && !stagingEntries.includes(entry))
  if (sourceBackups.length !== 1 || remaining.length) throw new Error('WEB_FORMAT_RECOVERY_AMBIGUOUS')
  const sourceDir = path.join(dataDir, sourceBackups[0].name)
  const sourceEntries = await fs.readdir(sourceDir, { withFileTypes: true })
  if (!sourceEntries.length) throw new Error('WEB_FORMAT_RECOVERY_INCOMPLETE')
  for (const entry of stagingEntries) await fs.rm(path.join(dataDir, entry.name), { recursive: true, force: true })
  for (const entry of sourceEntries) await fs.rename(path.join(sourceDir, entry.name), path.join(dataDir, entry.name))
  await fs.rm(sourceDir, { recursive: true, force: true })
}

const bootstrap = async (options = {}) => {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || '/data')
  const inspectStoreFormat = options.inspectStoreFormat || defaultInspectStoreFormat
  const upgradeStoreFormat = options.upgradeStoreFormat || defaultUpgradeStoreFormat
  const startServer = options.startServer || startWebServer
  const log = options.log || console
  let stage = 'inspect'
  let sourceBackup = null
  let sourceMoved = false
  let stagingDir = null

  try {
    await recoverInterruptedUpgrade(dataDir)
    const inspection = await inspectStoreFormat({ storeDir: dataDir, sourceStorePath: dataDir })
    writeLog(log, `inspect ${inspection.status}`, inspection)
    if (inspection.status === 'canonical' || inspection.status === 'empty') return startServer({ dataDir })
    if (inspection.status !== 'upgrade-required') throw new Error(`Unsupported store format: ${inspection.status}`)

    stage = 'upgrade'
    sourceBackup = path.join(dataDir, `.web-format-source-${process.pid}-${Date.now()}`)
    await fs.mkdir(sourceBackup)
    try {
      await moveDataEntries(dataDir, sourceBackup)
    } catch (error) {
      await fs.rm(sourceBackup, { recursive: true, force: true })
      throw error
    }
    sourceMoved = true
    stagingDir = await fs.mkdtemp(path.join(dataDir, '.web-format-upgrade-'))
    const report = await upgradeStoreFormat({
      sourceDir: sourceBackup,
      stagingDir,
      sourceStorePath: dataDir,
      targetStorePath: dataDir,
      mode: 'web',
      preserveCredentials: true,
      onProgress: value => {
        writeLog(log, 'upgrade', value)
        options.onProgress?.(value)
      }
    })
    if (report?.completed !== true) throw new Error('Web format upgrade did not complete')
    writeLog(log, 'promote', { stagingDir, dataDir })
    await promoteStaging(stagingDir, dataDir)
    stagingDir = null
    for (const entry of await fs.readdir(sourceBackup, { withFileTypes: true })) {
      if (PROFILE_ENTRIES.has(entry.name)) await fs.rename(path.join(sourceBackup, entry.name), path.join(dataDir, entry.name))
    }
    await fs.rm(sourceBackup, { recursive: true, force: true })
    sourceBackup = null
    sourceMoved = false
    stage = 'start'
    return startServer({ dataDir })
  } catch (error) {
    writeLog(log, `failure ${stage}`, { error: error.message })
    if (sourceMoved && sourceBackup) {
      if (stagingDir) await fs.rm(stagingDir, { recursive: true, force: true })
      await restoreDataEntries(dataDir, sourceBackup)
      await fs.rm(sourceBackup, { recursive: true, force: true })
    }
    throw error
  }
}

if (require.main === module) {
  bootstrap().catch(error => {
    console.error(`Web bootstrap failed: ${error.message}`)
    process.exitCode = 1
  })
}

module.exports = { bootstrap, startWebServer, promoteStaging, recoverInterruptedUpgrade }
