const fs = require('node:fs/promises')
const path = require('node:path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { inspectStoreFormat } = require('../modules/runtime/store_format.js')
const { upgradeStoreFormat } = require('../modules/runtime/store_upgrade.js')
const { relocateStore } = require('../modules/runtime/store_relocation.js')
const { backupSqlite } = require('../modules/runtime/path_migration.js')
const { relativeStorePath } = require('../modules/runtime/app_runtime.js')

// Export a stopped desktop store for an explicitly configured Web deployment.
async function migrateData(options) {
  const source = path.resolve(options.from), target = path.resolve(options.to)
  const settingText = await fs.readFile(path.join(source, 'setting.json'), 'utf8').catch(error => { if (error.code === 'ENOENT') return '{}'; throw error })
  const setting = JSON.parse(settingText)
  const libraryFrom = options.libraryFrom || setting.library
  if (!libraryFrom) throw new Error('Specify --library-from or provide setting.library')
  const libraryKey = options.libraryKey || 'default'
  if (options.mode === 'web-store') {
    const dataRoot = options.dataTo || '/data'
    const libraryRoot = options.libraryTo || setting.library || '/library'
    const metadataRoot = options.metadataTo || setting.metadataPath || '/metadata'
    const quarantineRoot = options.quarantineTo || setting.defaultQuarantineRoot || '/quarantine'
    const metadataSource = options.metadataFrom || (setting.metadataPath ? path.join(setting.metadataPath, 'metadata.sqlite') : path.join(source, 'metadata.sqlite'))
    const metadataOutput = options.metadataOutput ? path.resolve(options.metadataOutput) : null
    const metadataOwnedPath = relativeStorePath(metadataSource, source)
    const sourceOwnsMetadata = metadataOwnedPath !== null && await fs.access(metadataSource).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    const targetMetadataIsExternal = relativeStorePath(metadataRoot, dataRoot) === null
    if (sourceOwnsMetadata && targetMetadataIsExternal && !metadataOutput) {
      throw new Error('Specify --metadata-output when source metadata is stored in application data and target metadata root is external')
    }
    const metadataTarget = metadataOutput && (Boolean(options.metadataFrom) || sourceOwnsMetadata && targetMetadataIsExternal)
      ? path.join(metadataOutput, 'metadata.sqlite') : null
    const sourceStorePath = options.sourceStorePath || '/data'
    const inspection = await inspectStoreFormat({ storeDir: source, sourceStorePath,
      libraryRoots: { [libraryKey]: libraryFrom }, quarantineRoot })
    const isLegacy = inspection.status === 'upgrade-required'
    let report
    if (isLegacy) {
      report = await upgradeStoreFormat({ sourceDir: source, stagingDir: target, sourceStorePath,
        targetStorePath: dataRoot, mode: 'web', preserveCredentials: true, dryRun: !options.apply,
        libraryRoots: { [libraryKey]: libraryFrom }, targetLibraryRoots: { [libraryKey]: libraryRoot },
        libraryKey, targetMetadataRoot: metadataRoot, targetQuarantineRoot: quarantineRoot, onProgress: options.onProgress })
    } else if (options.apply) {
      report = await relocateStore({ sourceDir: source, targetDir: target, onProgress: options.onProgress })
    } else {
      report = { sourceDir: source, targetDir: target, completed: false, fileCount: 0, bytesTotal: 0 }
    }
    if (options.apply && metadataTarget) {
      await fs.mkdir(metadataOutput, { recursive: true })
      const stagedMetadata = metadataOwnedPath === null ? null : path.join(target, ...metadataOwnedPath.split('/'))
      if (!stagedMetadata || path.resolve(stagedMetadata) !== path.resolve(metadataTarget)) {
        await backupSqlite(metadataSource, metadataTarget)
      }
      const database = await open({ filename: metadataTarget, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
      try {
        const result = await database.get('PRAGMA quick_check')
        if (Object.values(result)[0] !== 'ok') throw new Error(`SQLite verification failed: ${metadataTarget}`)
      } finally { await database.close() }
      if (stagedMetadata && path.resolve(stagedMetadata) !== path.resolve(metadataTarget)) await fs.rm(stagedMetadata, { force: true })
    }
    if (options.apply && !isLegacy && metadataTarget) {
      const targetSettingPath = path.join(target, 'setting.json')
      const targetSettingText = await fs.readFile(targetSettingPath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (targetSettingText !== null) {
        const targetSetting = JSON.parse(targetSettingText)
        targetSetting.library = libraryRoot
        targetSetting.metadataPath = metadataRoot
        targetSetting.defaultQuarantineRoot = quarantineRoot
        targetSetting.enabledLANBrowsing = false
        await fs.writeFile(targetSettingPath, JSON.stringify(targetSetting, null, 2))
      }
    }
    return { ...report, source, target, formatStatus: inspection.status,
      formatUpgrade: { required: isLegacy, completed: isLegacy && Boolean(options.apply) },
      relocation: { required: true, completed: Boolean(options.apply), strategy: isLegacy ? 'upgrade-to-target' : 'copy' },
      metadataSource, metadataOutput, metadataTarget,
      deployment: `Keep the old Web container stopped. Mount ${target} at ${dataRoot}, mount the Library at ${libraryRoot}, Metadata at ${metadataRoot}, and quarantine at ${quarantineRoot}, then start the Web container.` }
  }
  if (options.mode && options.mode !== 'export') throw new Error(`Unsupported migration mode: ${options.mode}`)
  const libraryTo = options.libraryTo
  if (!libraryTo) throw new Error('Specify --library-to with the container mount target')
  const metadataTo = options.metadataTo || path.posix.join(libraryTo, 'Metadata')
  const quarantineTo = options.quarantineTo || path.posix.join(libraryTo, 'Quarantine')
  const metadataOutput = path.resolve(options.metadataOutput || path.join(target, 'metadata'))
  const metadataSource = options.metadataFrom || (setting.metadataPath ? path.join(setting.metadataPath, 'metadata.sqlite') : path.join(source, 'metadata.sqlite'))
  const report = await upgradeStoreFormat({ sourceDir: source, stagingDir: target, targetStorePath: target, mode: 'web', dryRun: !options.apply,
    sourceStorePath: options.sourceStorePath,
    libraryRoots: { [libraryKey]: libraryFrom }, targetLibraryRoots: { [libraryKey]: libraryTo }, libraryKey,
    targetMetadataRoot: metadataTo, targetQuarantineRoot: quarantineTo, onProgress: options.onProgress })
  if (options.apply) {
    await fs.mkdir(metadataOutput, { recursive: true })
    const metadataTarget = path.join(metadataOutput, 'metadata.sqlite')
    const owned = relativeStorePath(metadataSource, source)
    if (owned !== null) {
      const copied = path.join(target, ...owned.split('/'))
      if (path.resolve(copied) !== path.resolve(metadataTarget)) {
        if (await fs.access(copied).then(() => true, () => false)) await fs.rename(copied, metadataTarget)
        else await backupSqlite(metadataSource, metadataTarget)
      }
    } else await backupSqlite(metadataSource, metadataTarget)
    const database = await open({ filename: metadataTarget, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
    try {
      const result = await database.get('PRAGMA quick_check')
      if (Object.values(result)[0] !== 'ok') throw new Error(`SQLite verification failed: ${metadataTarget}`)
    } finally { await database.close() }
  }
  return { ...report, mode: options.apply ? 'apply' : 'dry-run', source, target, metadataSource, metadataOutput,
    mappings: [{ from: libraryFrom, to: libraryTo }, { from: source, to: options.dataTo || '/data' }],
    credentials: 'Sign in again in the Web deployment. Host-encrypted credential files are excluded.',
    deployment: `Keep the source stopped. Mount ${target} at ${options.dataTo || '/data'}, mount the library at ${libraryTo}, metadata at ${metadataTo}, and quarantine at ${quarantineTo}, then start the Web container.` }
}

if (require.main === module) {
  const args = process.argv.slice(2), options = { onProgress: value => console.error(JSON.stringify(value)) }
  const names = { '--from': 'from', '--to': 'to', '--library-from': 'libraryFrom', '--library-to': 'libraryTo', '--data-to': 'dataTo',
    '--mode': 'mode', '--source-store-path': 'sourceStorePath',
    '--metadata-from': 'metadataFrom', '--metadata-to': 'metadataTo', '--metadata-output': 'metadataOutput', '--library-key': 'libraryKey', '--quarantine-to': 'quarantineTo' }
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--apply') options.apply = true
    else if (names[args[index]] && args[index + 1]) options[names[args[index]]] = args[++index]
    else throw new Error(`Unknown or incomplete option: ${args[index]}`)
  }
  if (!options.from || !options.to) {
    console.log('Web upgrade: npm run data:migrate -- --mode web-store --from <old-host-data> --to <empty-host-data> --source-store-path /data [--data-to /data] [--library-to <new-library-root>] [--metadata-from <source-metadata.sqlite>] [--metadata-to <new-metadata-root>] [--metadata-output <host-metadata-root>] [--quarantine-to <new-quarantine-root>] [--apply]\nDesktop export: npm run data:migrate -- --from <desktop-data-dir> --to <empty-export-dir> --library-to <container-library-root> [--library-from <old-root>] [--metadata-from <metadata.sqlite>] [--metadata-to <container-metadata-root>] [--metadata-output <host-metadata-dir>] [--quarantine-to <container-quarantine-root>] [--library-key default] [--apply]')
    process.exitCode = 1
  } else migrateData(options).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1 })
}

module.exports = { migrateData }
