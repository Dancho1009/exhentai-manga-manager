const fs = require('node:fs')
const path = require('node:path')
const { inspectStoreFormat } = require('./store_format.js')
const { upgradeStoreFormat } = require('./store_upgrade.js')
const { scanStore } = require('./path_migration.js')

const CURRENT_FORMAT_VERSION = 1

const normalRelaunchArgs = argv => {
  const result = []
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--migrate-data-dir' || argv[index] === '--cleanup-old-dir') index++
    else if (!argv[index].startsWith('--migrate-data-dir=') && !argv[index].startsWith('--cleanup-old-dir=')) result.push(argv[index])
  }
  return result
}

const writeRuntimePointer = (profileDir, dataDir, formatVersion = CURRENT_FORMAT_VERSION) => {
  fs.mkdirSync(profileDir, { recursive: true })
  const filename = path.join(profileDir, 'runtime.json')
  const temporary = `${filename}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify({ dataDir, formatVersion }, null, 2) + '\n')
  fs.renameSync(temporary, filename)
}

const requestedMigrationTarget = argv => {
  const argument = argv.find(value => value.startsWith('--migrate-data-dir='))
  const argumentIndex = argv.indexOf('--migrate-data-dir')
  const target = argument ? argument.slice('--migrate-data-dir='.length) : argumentIndex >= 0 ? argv[argumentIndex + 1] : null
  if ((argument || argumentIndex >= 0) && (!target || !path.isAbsolute(target))) throw new Error('Invalid --migrate-data-dir target')
  return target ? path.resolve(target) : null
}

const requestedCleanupDir = argv => {
  const argument = argv.find(value => value.startsWith('--cleanup-old-dir='))
  const argumentIndex = argv.indexOf('--cleanup-old-dir')
  const target = argument ? argument.slice('--cleanup-old-dir='.length) : argumentIndex >= 0 ? argv[argumentIndex + 1] : null
  if ((argument || argumentIndex >= 0) && (!target || !path.isAbsolute(target))) throw new Error('Invalid --cleanup-old-dir target')
  return target ? path.resolve(target) : null
}

const durableData = directory => ['database.sqlite', 'setting.json', 'bookList.json', 'bookList.json.br']
  .some(name => fs.existsSync(path.join(directory, name)))

// This synchronous resolver is intentionally limited to pointer and directory
// selection. Format inspection is asynchronous and is performed by
// resolveDesktopBootstrap before any business module is loaded.
const resolveDesktopDataDir = ({ profileDir, rootDir, argv = process.argv.slice(1) }) => {
  const pointerPath = path.join(profileDir, 'runtime.json')
  let dataDir = null
  let hasPointer = false
  let pointer = null
  if (fs.existsSync(pointerPath)) {
    hasPointer = true
    try { pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8')) } catch (error) { throw new Error(`Invalid runtime.json (${pointerPath}): ${error.message}`) }
    if (!pointer || typeof pointer.dataDir !== 'string' || !path.isAbsolute(pointer.dataDir)) {
      throw new Error(`Invalid runtime.json dataDir: ${pointerPath}`)
    }
    if (pointer.formatVersion !== undefined && (!Number.isInteger(pointer.formatVersion) || pointer.formatVersion < 0)) {
      throw new Error(`Invalid runtime.json formatVersion: ${pointerPath}`)
    }
    dataDir = path.normalize(pointer.dataDir)
    if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) throw new Error(`runtime.json dataDir is unavailable: ${dataDir}`)
  }

  const requestedTarget = requestedMigrationTarget(argv)
  const programData = path.join(rootDir, 'data')
  const sourceDir = dataDir || (durableData(programData) ? programData : fs.existsSync(path.join(rootDir, 'portable')) ? rootDir : durableData(profileDir) ? profileDir : null)
  const portableLegacy = sourceDir === rootDir && fs.existsSync(path.join(rootDir, 'portable'))
  if (requestedTarget) {
    if (!sourceDir) throw new Error('No source data directory is available for migration')
    return { dataDir: sourceDir, profileDir, pointerPath, formatVersion: pointer?.formatVersion ?? null,
      hasPointer, needsPointer: !hasPointer,
      migration: { sourceDir, targetDir: requestedTarget, ...(portableLegacy ? { portableLegacy: true } : {}) } }
  }

  if (sourceDir) return { dataDir: sourceDir, profileDir, pointerPath, hasPointer, needsPointer: !hasPointer,
    formatVersion: pointer?.formatVersion ?? null,
    portableLegacy, migration: null }

  try {
    fs.mkdirSync(programData, { recursive: true })
    if (fs.readdirSync(programData).length) throw new Error(`New data directory must be empty: ${programData}`)
    writeRuntimePointer(profileDir, programData)
  } catch (error) {
    error.code = 'DESKTOP_INITIAL_DATA_UNAVAILABLE'
    throw error
  }
  return { dataDir: programData, profileDir, pointerPath, hasPointer: true, needsPointer: false,
    formatVersion: CURRENT_FORMAT_VERSION,
    portableLegacy: false, migration: null }
}

const resolveDesktopBootstrap = async ({ profileDir, rootDir, argv = process.argv.slice(1), libraryRoots, quarantineRoot, onProgress, selectedBootstrap } = {}) => {
  const bootstrap = selectedBootstrap || resolveDesktopDataDir({ profileDir, rootDir, argv })
  if (bootstrap.formatVersion > CURRENT_FORMAT_VERSION) throw new Error(`DATA_FORMAT_TOO_NEW: ${bootstrap.formatVersion}`)
  if (bootstrap.migration) return { ...bootstrap, format: null, formatStatus: null, requiresFormatUpgrade: false }
  if (bootstrap.formatVersion === CURRENT_FORMAT_VERSION) {
    return { ...bootstrap, format: { status: 'canonical', reasons: [], counts: null }, formatStatus: 'canonical', requiresFormatUpgrade: false, formatVersion: CURRENT_FORMAT_VERSION }
  }
  const format = await inspectStoreFormat({ storeDir: bootstrap.dataDir, sourceStorePath: bootstrap.dataDir, libraryRoots, quarantineRoot, onProgress })
  return { ...bootstrap, format, formatStatus: format.status, requiresFormatUpgrade: format.status === 'upgrade-required' }
}

const removeLegacyReportLayout = async rootDir => {
  const jobsDir = path.join(rootDir, 'audit', 'jobs')
  const entries = await fs.promises.readdir(jobsDir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isDirectory() || ['anomaly', 'dedupe'].includes(entry.name)) continue
    const legacyDir = path.join(jobsDir, entry.name)
    const migrated = await Promise.any([
      fs.promises.access(path.join(jobsDir, 'anomaly', `legacy-${entry.name}`, 'report.json')),
      fs.promises.access(path.join(jobsDir, 'dedupe', `legacy-${entry.name}`, 'report.json'))
    ]).then(() => true, () => false)
    if (!migrated) continue
    for (const filename of ['report.json', 'state.json']) await fs.promises.rm(path.join(legacyDir, filename), { force: true })
    const remaining = await fs.promises.readdir(legacyDir).catch(() => [])
    if (!remaining.length) await fs.promises.rm(legacyDir, { recursive: true, force: true })
  }
}

const promoteFormatUpgrade = async (bootstrap, stagingDir, report = {}, { copyMode = 'managed' } = {}) => {
  if (copyMode !== 'managed') throw new Error(`Unsupported format promotion mode: ${copyMode}`)
  const backupDir = path.join(path.dirname(bootstrap.dataDir), `.emm-format-backup-${process.pid}-${Date.now()}`)
  const stagedFiles = await scanStore(stagingDir, undefined, false, { includeMetadata: true })
  const stagedByRelative = new Map(stagedFiles.map(file => [file.relative, file]))
  const removedFiles = Array.isArray(report.removedFiles) ? report.removedFiles : []
  const filesToBackup = [...new Set([...stagedFiles.map(file => file.relative), ...removedFiles])]
  const moved = []
  try {
    for (const relative of filesToBackup) {
      const file = stagedByRelative.get(relative)
      const source = path.join(bootstrap.dataDir, relative)
      const backup = path.join(backupDir, relative)
      const sourceExists = fs.existsSync(source)
      if (sourceExists) {
        await fs.promises.mkdir(path.dirname(backup), { recursive: true })
        await fs.promises.rename(source, backup)
      }
      moved.push({ relative, sourceExists, staged: Boolean(file) })
      if (file) {
        await fs.promises.mkdir(path.dirname(source), { recursive: true })
        await fs.promises.rename(file.filename, source)
      }
    }
    await removeLegacyReportLayout(bootstrap.dataDir)
  } catch (error) {
    for (const file of moved.reverse()) {
      const source = path.join(bootstrap.dataDir, file.relative)
      const backup = path.join(backupDir, file.relative)
      await fs.promises.rm(source, { force: true })
      if (file.sourceExists) {
        await fs.promises.mkdir(path.dirname(source), { recursive: true })
        await fs.promises.rename(backup, source)
      }
    }
    throw error
  } finally {
    await fs.promises.rm(backupDir, { recursive: true, force: true })
  }
}

const ensureDesktopStoreReady = async (bootstrap, onProgress) => {
  if (bootstrap.migration) return bootstrap
  let format = bootstrap.format
  let formatStatus = bootstrap.formatStatus
  let formatVersion = bootstrap.formatVersion
  let requiresFormatUpgrade = bootstrap.requiresFormatUpgrade
  if (bootstrap.requiresFormatUpgrade) {
    const stagingDir = path.join(path.dirname(bootstrap.dataDir), `.emm-format-upgrade-${process.pid}-${Date.now()}`)
    try {
      onProgress?.({ phase: 'prepare', message: '开始准备运行时格式升级' })
      const upgradeReport = await upgradeStoreFormat({ sourceDir: bootstrap.dataDir, stagingDir, sourceStorePath: bootstrap.dataDir,
        targetStorePath: bootstrap.dataDir, portableLegacy: bootstrap.portableLegacy, copyMode: 'managed', onProgress })
      await promoteFormatUpgrade(bootstrap, stagingDir, upgradeReport, { copyMode: 'managed' })
      format = await inspectStoreFormat({ storeDir: bootstrap.dataDir, sourceStorePath: bootstrap.dataDir, onProgress })
      formatStatus = format.status
      requiresFormatUpgrade = format.status === 'upgrade-required'
    } finally {
      await fs.promises.rm(stagingDir, { recursive: true, force: true })
    }
  }
  if (!requiresFormatUpgrade && (bootstrap.needsPointer || formatVersion !== CURRENT_FORMAT_VERSION)) {
    writeRuntimePointer(bootstrap.profileDir, bootstrap.dataDir, CURRENT_FORMAT_VERSION)
    formatVersion = CURRENT_FORMAT_VERSION
  }
  return { ...bootstrap, needsPointer: false,
    format, formatStatus, requiresFormatUpgrade, formatVersion }
}

module.exports = { CURRENT_FORMAT_VERSION, resolveDesktopBootstrap, resolveDesktopDataDir, ensureDesktopStoreReady, writeRuntimePointer, normalRelaunchArgs, requestedCleanupDir }
