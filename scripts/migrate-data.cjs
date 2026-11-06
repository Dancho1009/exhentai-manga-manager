const fs = require('node:fs/promises')
const path = require('node:path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { createPathMapper, relativeLibraryPath } = require('../modules/runtime/app_runtime.js')
const { loadAiBooks, bookSnapshotKey } = require('../modules/audit/ai_snapshot.js')
const { stableId } = require('../modules/audit/utils.js')

const excluded = new Set(['tmp', 'viewer', 'Cache', 'Code Cache', 'GPUCache', 'Crashpad', 'DawnCache', 'DawnGraphiteCache',
  'ai-credentials.json', 'ai-chatgpt-json.json', 'ai-chatgpt-account.json', 'ai-oauth-host.json', 'credential.key', 'SingletonLock', 'SingletonCookie', 'SingletonSocket'])
const readJson = async (filename, fallback) => {
  const text = await fs.readFile(filename, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error })
  return text === null ? fallback : JSON.parse(text)
}
const walk = async root => {
  const files = []
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (excluded.has(entry.name) || /\.sqlite-(wal|shm|journal)$/.test(entry.name)) continue
    const filename = path.join(root, entry.name)
    if (entry.isDirectory()) files.push(...await walk(filename))
    else if (entry.isFile()) files.push(filename)
  }
  return files
}
const quote = value => `"${value.replace(/"/g, '""')}"`

async function migrateData(options) {
  const source = path.resolve(options.from)
  const target = path.resolve(options.to)
  if (relativeLibraryPath(target, source) !== null || relativeLibraryPath(source, target) !== null) throw new Error('Source and destination must be separate directories')
  const setting = await readJson(path.join(source, 'setting.json'), {})
  const libraryFrom = options.libraryFrom || setting.library
  if (!libraryFrom) throw new Error('Specify --library-from or provide setting.library')
  const libraryTo = options.libraryTo
  if (!libraryTo) throw new Error('Specify --library-to with the container mount target')
  const metadataTo = options.metadataTo || path.posix.join(libraryTo, 'Metadata')
  const quarantineTo = options.quarantineTo || path.posix.join(libraryTo, 'Quarantine')
  const dataTo = options.dataTo || '/data'
  const metadataOutput = path.resolve(options.metadataOutput || path.join(target, 'metadata'))
  const metadataSource = options.metadataFrom || (setting.metadataPath ? path.join(setting.metadataPath, 'metadata.sqlite') : path.join(source, 'metadata.sqlite'))
  const mappings = [{ from: libraryFrom, to: libraryTo }, { from: source, to: dataTo },
    ...(options.mappings || [])]
  const mapper = createPathMapper(mappings)
  const files = await walk(source)
  const booksBefore = await loadAiBooks({ databasePath: path.join(source, 'database.sqlite'), metadataPath: metadataSource })
  const outsideLibrary = booksBefore.filter(book => relativeLibraryPath(book.filepath, libraryFrom) === null)
  if (outsideLibrary.length) throw new Error(`${outsideLibrary.length} registered books are outside --library-from; add the correct library root before migrating`)
  const missingBooks = []
  for (const book of booksBefore) {
    await fs.access(book.filepath).catch(error => {
      if (error.code === 'ENOENT') missingBooks.push(book.filepath)
      else throw error
    })
  }
  const summary = { mode: options.apply ? 'apply' : 'dry-run', source, target, bookCount: booksBefore.length,
    fileCount: files.length, mappings, metadataSource, metadataOutput, missingBooks,
    credentials: 'Re-enter API key or sign in after migration; encrypted desktop credentials are excluded.' }
  if (options.apply && missingBooks.length) throw new Error(`${missingBooks.length} registered books are missing; migration stopped before writing`)
  if (!options.apply) return summary
  await fs.mkdir(target, { recursive: false })
  const copy = async (filename, destination) => {
    await fs.mkdir(path.dirname(destination), { recursive: true })
    if (/\.sqlite$/i.test(filename)) {
      const db = await open({ filename, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
      try { await db.run('VACUUM INTO ?', destination) } finally { await db.close() }
    } else await fs.copyFile(filename, destination)
  }
  for (const filename of files) {
    if (path.resolve(filename) === path.resolve(metadataSource)) continue
    await copy(filename, path.join(target, path.relative(source, filename)))
  }
  await fs.mkdir(metadataOutput, { recursive: true })
  const metadataTarget = path.join(metadataOutput, 'metadata.sqlite')
  await copy(metadataSource, metadataTarget)

  // Windows cache path keys were lowercased. Recover the book's original case
  // before mapping to a case-sensitive Linux filesystem.
  const bookPaths = new Map(booksBefore.map(book => [book.filepath.replace(/\\/g, '/').toLowerCase(), mapper.mapPath(book.filepath)]))
  const aliases = new Map()
  const remap = value => {
    if (typeof value === 'string') {
      if (aliases.has(value)) return aliases.get(value)
      if (!/^(?:[a-z]:[\\/]|\\\\|\/)/i.test(value)) return value
      return bookPaths.get(value.replace(/\\/g, '/').toLowerCase()) || mapper.mapPath(value)
    }
    if (Array.isArray(value)) return value.map(remap)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [remap(key), remap(item)]))
    return value
  }
  const remapText = value => {
    if (typeof value !== 'string') return value
    if (/^\s*[\[{]/.test(value)) return JSON.stringify(remap(JSON.parse(value)))
    return remap(value)
  }
  const rewriteDatabase = async filename => {
    const db = await open({ filename, driver: sqlite3.Database })
    try {
      const tables = await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      await db.exec('BEGIN')
      for (const { name } of tables) {
        for (const row of await db.all(`SELECT rowid AS __migration_rowid__, * FROM ${quote(name)}`)) {
          const changed = Object.entries(row).filter(([key]) => key !== '__migration_rowid__')
            .map(([key, value]) => [key, remapText(value), value]).filter(([, next, previous]) => next !== previous)
          if (changed.length) await db.run(`UPDATE ${quote(name)} SET ${changed.map(([key]) => `${quote(key)} = ?`).join(', ')} WHERE rowid = ?`,
            ...changed.map(([, value]) => value), row.__migration_rowid__)
        }
      }
      await db.exec('COMMIT')
      const result = await db.get('PRAGMA quick_check')
      if (Object.values(result)[0] !== 'ok') throw new Error(`SQLite verification failed: ${filename}`)
    } finally { await db.close() }
  }
  await rewriteDatabase(path.join(target, 'database.sqlite'))
  const targetBookColumns = await open({ filename: path.join(target, 'database.sqlite'), driver: sqlite3.Database })
  try {
    const columns = await targetBookColumns.all('PRAGMA table_info("Mangas")')
    const names = new Set(columns.map(column => column.name))
    if (!names.has('relativePath')) await targetBookColumns.run('ALTER TABLE "Mangas" ADD COLUMN "relativePath" TEXT')
    if (!names.has('libraryKey')) await targetBookColumns.run('ALTER TABLE "Mangas" ADD COLUMN "libraryKey" TEXT')
    const rows = await targetBookColumns.all('SELECT id, filepath, relativePath, libraryKey FROM "Mangas"')
    for (const row of rows) {
      const relativePath = row.relativePath || relativeLibraryPath(row.filepath, libraryTo)
      if (relativePath === null) throw new Error(`Migrated book is outside --library-to: ${row.filepath}`)
      await targetBookColumns.run('UPDATE "Mangas" SET filepath = ?, relativePath = ?, libraryKey = ? WHERE id = ?',
        path.posix.join(libraryTo, ...relativePath.split('/')), relativePath, options.libraryKey || 'default', row.id)
    }
  } finally { await targetBookColumns.close() }
  const booksAfter = await loadAiBooks({ databasePath: path.join(target, 'database.sqlite'), metadataPath: metadataTarget })
  const afterById = new Map(booksAfter.map(book => [book.id, book]))
  for (const before of booksBefore) aliases.set(bookSnapshotKey(before), bookSnapshotKey(afterById.get(before.id)))

  const targetFiles = await walk(target)
  const jsonFiles = targetFiles.filter(filename => filename.endsWith('.json') && !filename.includes(`${path.sep}trace${path.sep}`))
  // Decisions bind to the exact evidence revision, which includes each path.
  // Re-key that revision without changing IDs, comparisons, or the decision.
  for (const filename of jsonFiles) {
    const report = await readJson(filename)
    if (report?.reportType !== 'dedupe' || !Array.isArray(report.groups)) continue
    for (const group of report.groups) {
      if (!group.evidenceRevision || !Array.isArray(group.items) || !Array.isArray(group.relations)) continue
      const items = remap(group.items)
      const revision = stableId(report.dedupeRulesVersion, items.map(item => [item.id, item.libraryKey || 'default', item.relativePath || item.filepath, item.archiveSha256,
        item.contentProof, item.folderFingerprint, item.size, item.mtimeMs, item.sourceEvidence?.fingerprint || null,
        item.metadataFingerprint, (Array.isArray(item.nestedBookIds) ? item.nestedBookIds : []).slice().sort()]), group.relations.map(({ leftId, rightId, declaredRelation,
          contentRelation, matchedPages, leftPages, rightPages, sources }) =>
          [leftId, rightId, declaredRelation, contentRelation, matchedPages, leftPages, rightPages, sources]))
      if (Number.isInteger(report.dedupeRulesVersion)) aliases.set(group.evidenceRevision, revision)
    }
  }
  for (const filename of jsonFiles) {
    const value = remap(await readJson(filename))
    if (filename === path.join(target, 'setting.json')) {
      value.library = libraryTo
      value.metadataPath = metadataTo
      value.defaultQuarantineRoot = quarantineTo
      value.enabledLANBrowsing = false
    }
    await fs.writeFile(filename, JSON.stringify(value, null, 2))
  }
  const cachePath = path.join(target, 'audit', 'audit-cache.sqlite')
  if (targetFiles.includes(cachePath)) {
    const db = await open({ filename: cachePath, driver: sqlite3.Database })
    try {
      const table = await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_results'")
      if (table) for (const row of await db.all('SELECT fingerprint, result FROM ai_results')) {
        const envelope = JSON.parse(row.result)
        if (envelope.kind !== 'book-semantic' || !aliases.has(envelope.snapshotKey)) continue
        const snapshotKey = aliases.get(envelope.snapshotKey)
        const fingerprint = stableId('ai-semantic-v4', snapshotKey, envelope.promptVersion)
        await db.run('UPDATE ai_results SET fingerprint = ?, result = ? WHERE fingerprint = ?', fingerprint,
          JSON.stringify({ ...envelope, snapshotKey }), row.fingerprint)
      }
    } finally { await db.close() }
  }
  const sqliteFiles = targetFiles.filter(filename => filename.endsWith('.sqlite') && filename !== path.join(target, 'database.sqlite'))
  if (!sqliteFiles.includes(metadataTarget)) sqliteFiles.push(metadataTarget)
  for (const filename of sqliteFiles) await rewriteDatabase(filename)
  await fs.writeFile(path.join(target, 'migration-summary.json'), JSON.stringify({ ...summary, completedAt: new Date().toISOString(),
    semanticSnapshotsMapped: booksBefore.length, evidenceAliasesMapped: aliases.size - booksBefore.length }, null, 2))
  return { ...summary, completed: true, semanticSnapshotsMapped: booksBefore.length }
}

if (require.main === module) {
  const args = process.argv.slice(2), options = {}
  const names = { '--from': 'from', '--to': 'to', '--library-from': 'libraryFrom', '--library-to': 'libraryTo',
    '--data-to': 'dataTo', '--metadata-from': 'metadataFrom', '--metadata-to': 'metadataTo', '--metadata-output': 'metadataOutput',
    '--library-key': 'libraryKey', '--quarantine-to': 'quarantineTo' }
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--apply') options.apply = true
    else if (names[args[index]] && args[index + 1]) options[names[args[index]]] = args[++index]
    else throw new Error(`Unknown or incomplete option: ${args[index]}`)
  }
  if (!options.from || !options.to) {
    console.log('Usage: npm run data:migrate -- --from <desktop-data-dir> --to <new-export-dir> --library-to <container-mount-target> [--library-from <old-root>] [--metadata-from <metadata.sqlite>] [--metadata-to <container-metadata-directory>] [--metadata-output <host-metadata-dir>] [--quarantine-to <container-quarantine-directory>] [--library-key default] [--apply]')
    process.exitCode = 1
  } else migrateData(options).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { migrateData }
