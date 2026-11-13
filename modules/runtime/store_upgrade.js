const fs = require('node:fs')
const path = require('node:path')
const { pipeline } = require('node:stream/promises')
const { Transform } = require('node:stream')
const { promisify } = require('node:util')
const zlib = require('node:zlib')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { relativeLibraryPath, relativeStorePath, resolveLibraryPath, resolveStorePath, pathIdentityKey } = require('./app_runtime.js')
const { normalizeSettingPathRefs, resolveSettingPaths, toPathRef } = require('./path_refs.js')
const { serializeAuditPaths, hydrateAuditPaths } = require('../audit/path_serialization.js')
const { AuditReportRepository } = require('../audit/report_repository.js')
const {
  absolutePath,
  pathModule,
  readJson,
  requireSeparateDirectories,
  assertEmptyTarget,
  scanStore,
  backupSqlite
} = require('./path_migration.js')

const STORE_FIELDS = new Set(['coverPath', 'latestReportPath', 'resultPath', 'backupPath', 'backupDir', 'statePath', 'actionLogPath', 'targetStorePath'])

const normalizeRelative = value => value.replace(/\\/g, '/')
const isStructuredFile = relative => {
  const normalized = normalizeRelative(relative)
  return normalized === 'bookList.json' || normalized === 'bookList.json.br' ||
    /^audit\/(?:channels|jobs|executions)\/.*\.json$/.test(normalized) ||
    /^audit\/page-recovery\/jobs\/[^/]+\/(?:state|summary)\.json$/.test(normalized) ||
    normalized === 'audit/source-confirmations.json' ||
    /^audit\/executions\/[^/]+\/action-audit\.jsonl$/.test(normalized)
}

const isLegacyReportFile = relative => /^audit\/jobs\/(?!anomaly\/|dedupe\/)[^/]+\/(?:report|state|review)\.json$/.test(normalizeRelative(relative))

const isManagedFile = (relative, includeMetadata) => {
  const normalized = normalizeRelative(relative)
  return normalized === 'database.sqlite' || normalized === 'setting.json' ||
    (includeMetadata && normalized === 'metadata.sqlite') ||
    isStructuredFile(normalized) || isLegacyReportFile(normalized)
}

const upgradeStoreFormat = async options => {
  const sourceDir = path.resolve(options.sourceDir)
  const stagingDir = path.resolve(options.stagingDir)
  const sourceStorePath = options.sourceStorePath || sourceDir
  const targetStorePath = options.targetStorePath || stagingDir
  const mode = options.mode || 'desktop'
  const outputStorePath = options.copyMode === 'managed' ? targetStorePath : stagingDir
  const report = { sourceDir, stagingDir, targetStorePath, mode, completed: false, bookCount: 0, convertedBooks: 0, convertedJson: 0, importedCovers: 0, unresolved: [], removedFiles: [] }
  let bytesCompleted = 0
  let bytesTotal = 0
  const progress = (phase, message, completed = 0, total = 0) => options.onProgress?.({ phase, completed, total, bytesCompleted, bytesTotal, message })
  try {
    requireSeparateDirectories(sourceDir, stagingDir, { portableLegacy: options.portableLegacy })
    await assertEmptyTarget(stagingDir)
    const savedSetting = await readJson(path.join(sourceDir, 'setting.json'), {})
    const settingRefs = normalizeSettingPathRefs(savedSetting, sourceStorePath)
    const setting = resolveSettingPaths(settingRefs, sourceStorePath)
    const libraryRoots = options.libraryRoots || { [options.libraryKey || 'default']: setting.library }
    const defaultKey = options.libraryKey || Object.keys(libraryRoots)[0] || 'default'
    const library = libraryRoots[defaultKey]
    const quarantineRoot = options.quarantineRoot || setting.defaultQuarantineRoot
    const relocateOwnedRoot = root => {
      if (!root) return root
      const relative = relativeStorePath(root, sourceStorePath)
      return relative === null ? root : resolveStorePath(targetStorePath, relative)
    }
    const targetRoots = options.targetLibraryRoots || Object.fromEntries(Object.entries(libraryRoots).map(([key, root]) => [key, relocateOwnedRoot(root)]))
    const targetQuarantineRoot = options.targetQuarantineRoot || relocateOwnedRoot(quarantineRoot)
    const metadataRoot = setting.metadataPath
      ? (absolutePath(setting.metadataPath) ? setting.metadataPath : resolveStorePath(sourceStorePath, setting.metadataPath))
      : sourceStorePath
    const includeMetadata = !setting.metadataPath || relativeStorePath(metadataRoot, sourceStorePath) !== null
    const byId = new Map()
    const byPath = new Map()
    const invalid = (field, value) => {
      const record = { field, path: value }
      report.unresolved.push(record)
      const error = new Error(`Unclassifiable migration path (${field}): ${value}`)
      error.report = report
      throw error
    }
    const bookReference = (value, fallbackBookId) => {
      const filename = value.filepath || value.source
      const known = absolutePath(filename) && byPath.get(pathIdentityKey(filename))
      const explicitBookId = Object.hasOwn(value, 'bookId')
      const bookId = explicitBookId ? value.bookId : known?.bookId ?? fallbackBookId
      const identity = explicitBookId || bookId !== undefined ? { bookId: bookId === null ? null : String(bookId) } : {}
      if (typeof value.relativePath === 'string') {
        const libraryKey = value.libraryKey || defaultKey
        const root = libraryRoots[libraryKey]
        if (!root || !targetRoots[libraryKey]) return invalid('libraryKey', libraryKey)
        resolveLibraryPath(root, value.relativePath)
        return { ...identity, libraryKey, relativePath: value.relativePath }
      }
      for (const [key, root] of Object.entries(libraryRoots)) {
        if (!root) continue
        const relativePath = absolutePath(filename) && relativeLibraryPath(filename, root)
        if (relativePath !== null && relativePath !== false) return serializeAuditPaths({ filepath: filename, ...identity }, { storePath: sourceStorePath, library: root, libraryKey: key })
      }
      return invalid('book', filename)
    }
    const storeRelative = (value, field) => {
      if (!absolutePath(value)) { resolveStorePath(sourceStorePath, value); return value }
      const relative = relativeStorePath(value, sourceStorePath)
      if (relative !== null) return relative
      const generated = relativeStorePath(value, stagingDir)
      return generated === null ? invalid(field, value) : generated
    }
    const applicationPath = value => {
      if (!absolutePath(value)) { resolveStorePath(sourceStorePath, value); return value }
      const relative = relativeStorePath(value, sourceStorePath)
      return relative === null ? value : relative
    }
    const files = await scanStore(sourceDir, mode, options.preserveCredentials, { portableLegacy: options.portableLegacy, targetDir: stagingDir, includeMetadata })
    const stagedFiles = options.copyMode === 'managed' ? files.filter(file => isManagedFile(file.relative, includeMetadata)) : files
    bytesTotal = stagedFiles.reduce((sum, file) => sum + file.size, 0)
    report.fileCount = stagedFiles.length
    report.sourceFileCount = files.length
    report.bytesTotal = bytesTotal
    const hasDatabase = files.some(file => file.relative === 'database.sqlite')
    if (hasDatabase) {
      const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
      try {
        const table = await database.get("SELECT name FROM sqlite_master WHERE type='table' AND name='Mangas'")
        if (table) for (const row of await database.all('SELECT * FROM "Mangas"')) {
          const reference = bookReference(row, row.id)
          byId.set(String(row.id), reference)
          if (absolutePath(row.filepath)) byPath.set(pathIdentityKey(row.filepath), reference)
        }
        report.bookCount = byId.size
      } finally { await database.close() }
    }
    progress('prepare', `Prepared ${stagedFiles.length} files`, stagedFiles.length, stagedFiles.length)
    if (options.dryRun) return report
    await fs.promises.mkdir(stagingDir, { recursive: true })
    progress('copy', 'Copying application data', 0, stagedFiles.length)
    let copied = 0
    for (const file of stagedFiles) {
      const destination = path.join(stagingDir, file.relative)
      await fs.promises.mkdir(path.dirname(destination), { recursive: true })
      if (/\.sqlite$/i.test(file.filename)) {
        await backupSqlite(file.filename, destination)
        bytesCompleted += file.size
      } else {
        await pipeline(fs.createReadStream(file.filename), new Transform({ transform(chunk, encoding, callback) {
          bytesCompleted += chunk.length
          progress('copy', file.relative, copied, stagedFiles.length)
          callback(null, chunk)
        } }), fs.createWriteStream(destination, { flags: 'wx' }))
      }
      copied++
      progress('copy', file.relative, copied, stagedFiles.length)
    }

    const importedCovers = new Map()
    const importCover = async value => {
      if (!value) return value
      if (!absolutePath(value)) { resolveStorePath(stagingDir, value); return value }
      const owned = relativeStorePath(value, sourceStorePath)
      if (owned !== null) return owned
      if (importedCovers.has(pathIdentityKey(value))) return importedCovers.get(pathIdentityKey(value))
      const basename = pathModule(value).basename(value)
      let relative = `cover/imported/${basename}`
      let number = 1
      const exists = filename => fs.promises.access(filename).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
      while (await exists(resolveStorePath(stagingDir, relative)) || await exists(resolveStorePath(sourceDir, relative))) {
        const extension = pathModule(value).extname(basename)
        relative = `cover/imported/${basename.slice(0, basename.length - extension.length)}-${number++}${extension}`
      }
      const destination = resolveStorePath(stagingDir, relative)
      await fs.promises.mkdir(path.dirname(destination), { recursive: true })
      await fs.promises.copyFile(value, destination)
      importedCovers.set(pathIdentityKey(value), relative)
      report.importedCovers++
      return relative
    }
    const databasePath = path.join(stagingDir, 'database.sqlite')
    progress('convert', 'Converting persistent paths')
    if (hasDatabase) {
      const database = await open({ filename: databasePath, driver: sqlite3.Database })
      try {
        const table = await database.get("SELECT name FROM sqlite_master WHERE type='table' AND name='Mangas'")
        if (table) {
          const columns = new Set((await database.all('PRAGMA table_info("Mangas")')).map(column => column.name))
          for (const column of ['relativePath', 'libraryKey', 'coverPath']) if (!columns.has(column)) await database.run(`ALTER TABLE "Mangas" ADD COLUMN "${column}" TEXT`)
          const rows = await database.all('SELECT id, filepath, coverPath, relativePath, libraryKey FROM "Mangas"')
          report.bookCount = rows.length
          progress('convert', 'Converting registered books', 0, rows.length)
          for (const row of rows) {
            const reference = bookReference(row, row.id)
            byId.set(String(row.id), reference)
            if (absolutePath(row.filepath)) byPath.set(pathIdentityKey(row.filepath), reference)
            const coverPath = await importCover(row.coverPath)
            await database.run('UPDATE "Mangas" SET relativePath=?, libraryKey=?, coverPath=? WHERE id=?', reference.relativePath, reference.libraryKey, coverPath, row.id)
            report.convertedBooks++
            progress('convert', `Book ${row.id}`, report.convertedBooks, rows.length)
          }
        }
      } finally { await database.close() }
    }

    const convertAudit = (value, context = {}) => {
      if (Array.isArray(value)) return value.map(item => convertAudit(item, context))
      if (!value || typeof value !== 'object') return value
      const result = {}
      const localContext = { ...context, quarantineRoot: value.quarantineRoot || value.review?.quarantineRoot || context.quarantineRoot || quarantineRoot }
      const hasBook = typeof value.relativePath === 'string' || typeof value.filepath === 'string' && value.filepath || absolutePath(value.source)
      if (hasBook) Object.assign(result, bookReference(value))
      else if (value.bookId && byId.has(String(value.bookId))) Object.assign(result, byId.get(String(value.bookId)))
      for (const [key, item] of Object.entries(value)) {
        if ((key === 'filepath' && hasBook) || (key === 'source' && absolutePath(item))) continue
        if (['libraryKey', 'relativePath'].includes(key) && Object.hasOwn(result, key)) continue
        if (key === 'source' && item && typeof item === 'object' && ('library' in item || 'databasePath' in item)) result.source = { libraryKey: defaultKey }
        else if (['databasePath', 'normalizedPath'].includes(key) && item) result[key] = applicationPath(item)
        else if (key === 'coverPath' && importedCovers.has(pathIdentityKey(item))) result[key] = importedCovers.get(pathIdentityKey(item))
        else if (STORE_FIELDS.has(key) && item) result[key] = storeRelative(item, key)
        else if (key === 'relativeTarget' && item) { resolveLibraryPath(targetQuarantineRoot || stagingDir, item); result[key] = item }
        else if (key === 'target' && absolutePath(item)) {
          if (value.relativeTarget) continue
          const relativeTarget = localContext.quarantineRoot && relativeLibraryPath(item, localContext.quarantineRoot)
          if (relativeTarget !== null && relativeTarget !== undefined && relativeTarget !== false) result.relativeTarget = relativeTarget
          else {
            const owned = relativeStorePath(item, sourceStorePath)
            if (owned !== null) result.targetStorePath = owned
            else Object.assign(result, bookReference({ filepath: item, bookId: value.bookId }))
          }
        } else if (key === 'quarantineRoot') result[key] = options.targetQuarantineRoot || relocateOwnedRoot(item)
        else result[key] = convertAudit(item, localContext)
      }
      return result
    }
    const convertRecovery = (value, relativeFilename) => {
      const jobRelative = path.posix.dirname(relativeFilename.replace(/\\/g, '/'))
      const jobRoot = resolveStorePath(sourceStorePath, jobRelative)
      const reference = value.libraryKey && value.relativePath !== undefined ? bookReference(value)
        : absolutePath(value.filepath) ? bookReference(value) : byId.get(String(value.bookId))
      if (!reference) return invalid('page-recovery book', value.filepath || value.bookId)
      const result = { ...value, ...reference }
      delete result.filepath
      const jobPath = item => {
        if (!item) return item
        if (!absolutePath(item)) { resolveStorePath(jobRoot, item); return item }
        const relative = relativeStorePath(item, jobRoot)
        return relative === null ? invalid('page-recovery file', item) : relative
      }
      if (result.backupPath) result.backupPath = jobPath(result.backupPath)
      if (Array.isArray(result.candidates)) result.candidates = result.candidates.map(candidate => ({ ...candidate,
        ...(candidate.downloadPath ? { downloadPath: jobPath(candidate.downloadPath) } : {}),
        ...(candidate.previewPath ? { previewPath: jobPath(candidate.previewPath) } : {}) }))
      return result
    }
    const repository = new AuditReportRepository(stagingDir, () => ({ storePath: outputStorePath, library, libraryKey: defaultKey, quarantineRoot }))
    if (files.some(file => /^audit\/jobs\/(?!anomaly\/|dedupe\/)[^/]+\/report\.json$/.test(file.relative.replace(/\\/g, '/')))) {
      await repository.initialize()
      await repository.migrateLegacyReports()
    }
    const auditFiles = await scanStore(stagingDir, mode, options.preserveCredentials)
    const structuredFiles = auditFiles.filter(file => {
      const relative = file.relative.replace(/\\/g, '/')
      return /^audit\/(?:channels|jobs|executions)\/.*\.json$/.test(relative) || /^audit\/page-recovery\/jobs\/[^/]+\/(?:state|summary)\.json$/.test(relative) || relative === 'audit/source-confirmations.json' || /^audit\/executions\/[^/]+\/action-audit\.jsonl$/.test(relative)
    })
    const executionRoots = new Map()
    for (const file of structuredFiles) {
      const relative = file.relative.replace(/\\/g, '/')
      if (/^audit\/executions\/[^/]+\/dedupe-state\.json$/.test(relative)) {
        const state = await readJson(path.join(stagingDir, file.relative))
        if (state?.review?.quarantineRoot || state?.quarantineRoot) executionRoots.set(path.posix.dirname(relative), state.review?.quarantineRoot || state.quarantineRoot)
      }
    }
    const importStructuredCovers = async value => {
      if (!value || typeof value !== 'object') return
      for (const [key, item] of Object.entries(value)) {
        if (key === 'coverPath' && item) await importCover(item)
        else if (item && typeof item === 'object') await importStructuredCovers(item)
      }
    }
    let converted = 0
    for (const file of structuredFiles) {
      const filename = path.join(stagingDir, file.relative)
      const relative = file.relative.replace(/\\/g, '/')
      const context = { quarantineRoot: executionRoots.get(path.posix.dirname(relative)) || quarantineRoot }
      if (relative.endsWith('.jsonl')) {
        const lines = (await fs.promises.readFile(filename, 'utf8')).split(/\r?\n/).filter(Boolean)
        const entries = lines.map(line => JSON.parse(line))
        await importStructuredCovers(entries)
        const canonical = entries.map(entry => convertAudit(entry, context))
        for (const entry of canonical) hydrateAuditPaths(entry, { storePath: outputStorePath, library: targetRoots[defaultKey], libraryKey: defaultKey, quarantineRoot: options.targetQuarantineRoot || relocateOwnedRoot(context.quarantineRoot) })
        await fs.promises.writeFile(filename, canonical.map(entry => JSON.stringify(entry)).join('\n') + (lines.length ? '\n' : ''))
      } else {
        const value = await readJson(filename)
        await importStructuredCovers(value)
        const recovery = /^audit\/page-recovery\//.test(relative)
        const next = recovery ? convertRecovery(value, relative) : convertAudit(value, context)
        if (!recovery) hydrateAuditPaths(next, { storePath: outputStorePath, library: targetRoots[defaultKey], libraryKey: defaultKey, quarantineRoot: options.targetQuarantineRoot || relocateOwnedRoot(context.quarantineRoot) })
        await fs.promises.writeFile(filename, JSON.stringify(next, null, 2))
      }
      report.convertedJson++
      progress('convert', file.relative, ++converted, structuredFiles.length)
    }
    for (const name of ['bookList.json', 'bookList.json.br']) {
      if (!files.some(file => file.relative === name)) continue
      const filename = path.join(stagingDir, name)
      const buffer = await fs.promises.readFile(filename)
      const content = name.endsWith('.br') ? await promisify(zlib.brotliDecompress)(buffer) : buffer
      const books = JSON.parse(content.toString())
      await importStructuredCovers(books)
      const output = JSON.stringify(convertAudit(books))
      await fs.promises.writeFile(filename, name.endsWith('.br') ? await promisify(zlib.brotliCompress)(Buffer.from(output)) : output)
    }
    const outputSetting = { ...settingRefs }
    if (setting.library || targetRoots[defaultKey]) outputSetting.library = toPathRef(targetRoots[defaultKey], targetStorePath)
    if (options.metadataRoot) outputSetting.metadataPath = toPathRef(options.metadataRoot, targetStorePath)
    else if (options.targetMetadataRoot) outputSetting.metadataPath = toPathRef(options.targetMetadataRoot, targetStorePath)
    if (targetQuarantineRoot) outputSetting.defaultQuarantineRoot = toPathRef(targetQuarantineRoot, targetStorePath)
    if (mode === 'web') outputSetting.enabledLANBrowsing = false
    await fs.promises.writeFile(path.join(stagingDir, 'setting.json'), JSON.stringify(outputSetting, null, 2))
    progress('verify', 'Checking SQLite databases and canonical references')
    const stagedOutputFiles = await scanStore(stagingDir, mode, options.preserveCredentials, { includeMetadata: true })
    const sqliteFiles = stagedOutputFiles.filter(file => /\.sqlite$/i.test(file.relative))
    for (const file of sqliteFiles) {
      const database = await open({ filename: path.join(stagingDir, file.relative), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
      try {
        const result = await database.get('PRAGMA quick_check')
        if (Object.values(result)[0] !== 'ok') throw new Error(`SQLite verification failed: ${file.relative}`)
      } finally { await database.close() }
    }
    for (const reference of byId.values()) resolveLibraryPath(targetRoots[reference.libraryKey], reference.relativePath)
    for (const file of stagedOutputFiles) await fs.promises.access(path.join(stagingDir, file.relative))
    for (const file of stagedOutputFiles) {
      const relative = file.relative.replace(/\\/g, '/')
      const legacyMatch = relative.match(/^(audit\/jobs\/(?!anomaly\/|dedupe\/)[^/]+)\/report\.json$/)
      if (!legacyMatch) continue
      const legacyState = await readJson(path.join(stagingDir, legacyMatch[1], 'state.json'), null)
      if (!legacyState) continue
      const migrated = await Promise.any([
        fs.promises.access(path.join(stagingDir, 'audit', 'jobs', 'anomaly', `legacy-${path.posix.basename(legacyMatch[1])}`, 'report.json')),
        fs.promises.access(path.join(stagingDir, 'audit', 'jobs', 'dedupe', `legacy-${path.posix.basename(legacyMatch[1])}`, 'report.json'))
      ]).then(() => true, () => false)
      if (!migrated) continue
      const reportFile = path.join(stagingDir, relative)
      const stateRelative = path.join(legacyMatch[1], 'state.json')
      const stateFile = path.join(stagingDir, stateRelative)
      await fs.promises.rm(reportFile, { force: true })
      await fs.promises.rm(stateFile, { force: true })
      report.removedFiles.push(relative, stateRelative)
    }
    progress('verify', 'Format upgrade verified', sqliteFiles.length + byId.size, sqliteFiles.length + byId.size)
    report.completed = true
    return report
  } catch (error) {
    progress('failure', error.message)
    throw error
  }
}

module.exports = { upgradeStoreFormat }
