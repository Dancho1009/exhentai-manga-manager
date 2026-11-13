const test = require('node:test')
const assert = require('node:assert/strict')
const fsSync = require('node:fs')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { inspectStoreFormat } = require('../modules/runtime/store_format.js')

const makeStore = async (t, schema, rows = []) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-format-'))
  const storeDir = path.join(root, 'store')
  await fs.mkdir(storeDir)
  const database = await open({ filename: path.join(storeDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec(schema)
  for (const row of rows) await database.run(...row)
  t.after(async () => {
    await database.close()
    await fs.rm(root, { recursive: true, force: true })
  })
  return { root, storeDir, database }
}

test('canonical store format is directly runnable', async t => {
  const fixture = await makeStore(t,
    'CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT, coverPath TEXT)',
    [['INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', 'author/book.cbz', 'default', 'cover/book.webp']])
  const result = await inspectStoreFormat({ storeDir: fixture.storeDir, sourceStorePath: 'C:\\Old\\data', libraryRoots: { default: 'C:\\Library' } })
  assert.equal(result.status, 'canonical')
  assert.deepEqual(result.reasons, [])
  assert.deepEqual(result.counts, { mangaRows: 1, legacyPathRows: 0, legacyStructuredFiles: 0 })
})

test('legacy setting paths require upgrade even when the database is canonical', async t => {
  const fixture = await makeStore(t,
    'CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT, coverPath TEXT)',
    [['INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', 'author/book.cbz', 'default', 'cover/book.webp']])
  await fs.writeFile(path.join(fixture.storeDir, 'setting.json'), JSON.stringify({
    library: 'C:\\Library',
    metadataPath: '\\\\Dancho_NAS\\Metadata',
    defaultQuarantineRoot: 'C:\\Quarantine'
  }))
  const result = await inspectStoreFormat({ storeDir: fixture.storeDir, sourceStorePath: fixture.storeDir, libraryRoots: { default: 'C:\\Library' } })

  assert.equal(result.status, 'upgrade-required')
  assert.ok(result.reasons.includes('settings-legacy-paths'))
})

test('canonical path references do not require a format upgrade', async t => {
  const fixture = await makeStore(t,
    'CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT, coverPath TEXT)',
    [['INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', 'author/book.cbz', 'default', 'cover/book.webp']])
  await fs.writeFile(path.join(fixture.storeDir, 'setting.json'), JSON.stringify({
    library: { root: '$data', relative: 'Library' },
    metadataPath: { root: '\\\\Dancho_NAS', relative: 'Metadata' },
    defaultQuarantineRoot: { root: '$data', relative: 'DedupeReview' }
  }))
  const result = await inspectStoreFormat({ storeDir: fixture.storeDir, sourceStorePath: fixture.storeDir, libraryRoots: { default: 'C:\\Library' } })

  assert.equal(result.status, 'canonical')
  assert.deepEqual(result.reasons, [])
})

test('legacy store format requires upgrade when canonical fields are absent', async t => {
  const fixture = await makeStore(t, 'CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, coverPath TEXT)',
    [['INSERT INTO Mangas VALUES (?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', 'cover/book.webp']])
  const result = await inspectStoreFormat({ storeDir: fixture.storeDir, sourceStorePath: 'C:\\Old\\data', libraryRoots: { default: 'C:\\Library' } })
  assert.equal(result.status, 'upgrade-required')
  assert.ok(result.reasons.includes('mangas-missing-canonical-fields'))
  assert.equal(result.counts.mangaRows, 1)
  assert.equal(result.counts.legacyPathRows, 1)
})

test('empty store ignores logs and historical traces', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-format-empty-'))
  const storeDir = path.join(root, 'store')
  await fs.mkdir(path.join(storeDir, 'logs'), { recursive: true })
  await fs.writeFile(path.join(storeDir, 'logs', 'app.log'), 'C:\\Old\\data\\database.sqlite')
  await fs.writeFile(path.join(storeDir, 'trace.jsonl'), JSON.stringify({ path: 'C:\\Old\\data' }))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const result = await inspectStoreFormat({ storeDir, sourceStorePath: 'C:\\Old\\data' })
  assert.equal(result.status, 'empty')
  assert.deepEqual(result.reasons, [])
  assert.deepEqual(result.counts, { mangaRows: 0, legacyPathRows: 0, legacyStructuredFiles: 0 })
})

test('format inspection skips unrelated large runtime directories', async t => {
  const fixture = await makeStore(t,
    'CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT)',
    [['INSERT INTO Mangas VALUES (?, ?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', 'author/book.cbz', 'default']])
  const coverDir = path.join(fixture.storeDir, 'cover')
  await fs.mkdir(path.join(coverDir, 'nested'), { recursive: true })
  await fs.writeFile(path.join(coverDir, 'nested', 'cover.webp'), 'cover')
  const downloadsDir = path.join(fixture.storeDir, 'audit', 'page-recovery', 'jobs', 'job-1', 'downloads')
  await fs.mkdir(downloadsDir, { recursive: true })
  await fs.writeFile(path.join(downloadsDir, 'page.webp'), 'page')
  const originalReaddir = fsSync.promises.readdir
  const progress = []
  t.mock.method(fsSync.promises, 'readdir', async (directory, options) => {
    const normalized = path.resolve(directory)
    if (normalized === path.resolve(coverDir) || normalized === path.resolve(downloadsDir)) throw new Error('unrelated runtime directory was scanned')
    return originalReaddir.call(fsSync.promises, directory, options)
  })

  const result = await inspectStoreFormat({ storeDir: fixture.storeDir, sourceStorePath: 'C:\\Old\\data', libraryRoots: { default: 'C:\\Library' }, onProgress: event => progress.push(event) })
  assert.equal(result.status, 'canonical')
  assert.deepEqual(result.reasons, [])
  assert.ok(progress.some(event => event.phase === 'inspect'))
})

test('legacy structured files require upgrade without scanning logs', async t => {
  const fixture = await makeStore(t, 'CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT)',
    [['INSERT INTO Mangas VALUES (?, ?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', 'author/book.cbz', 'default']])
  await fs.mkdir(path.join(fixture.storeDir, 'audit'), { recursive: true })
  await fs.writeFile(path.join(fixture.storeDir, 'audit', 'source-confirmations.json'), JSON.stringify({ filepath: 'C:\\Library\\book.cbz' }))
  await fs.mkdir(path.join(fixture.storeDir, 'logs'), { recursive: true })
  await fs.writeFile(path.join(fixture.storeDir, 'logs', 'legacy.json'), JSON.stringify({ filepath: 'C:\\Library\\ignored.cbz' }))
  const result = await inspectStoreFormat({ storeDir: fixture.storeDir, sourceStorePath: 'C:\\Old\\data', libraryRoots: { default: 'C:\\Library' } })
  assert.equal(result.status, 'upgrade-required')
  assert.ok(result.reasons.includes('legacy-structured-paths'))
  assert.equal(result.counts.legacyStructuredFiles, 1)
})

test('legacy book list files require upgrade even without a database', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-format-book-list-'))
  const storeDir = path.join(root, 'store')
  await fs.mkdir(storeDir)
  const books = JSON.stringify([{ filepath: 'C:\\Library\\book.cbz' }])
  await fs.writeFile(path.join(storeDir, 'bookList.json'), books)
  await fs.writeFile(path.join(storeDir, 'bookList.json.br'), zlib.brotliCompressSync(Buffer.from(books)))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const result = await inspectStoreFormat({ storeDir, sourceStorePath: 'C:\\Old\\data', libraryRoots: { default: 'C:\\Library' } })
  assert.equal(result.status, 'upgrade-required')
  assert.ok(result.reasons.includes('legacy-structured-paths'))
  assert.equal(result.counts.legacyStructuredFiles, 2)
})

test('external database and normalized evidence paths do not require a format upgrade', async t => {
  const fixture = await makeStore(t, 'CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT)',
    [['INSERT INTO Mangas VALUES (?, ?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', 'author/book.cbz', 'default']])
  await fs.mkdir(path.join(fixture.storeDir, 'audit', 'jobs', 'anomaly', 'job-1'), { recursive: true })
  await fs.writeFile(path.join(fixture.storeDir, 'audit', 'jobs', 'anomaly', 'job-1', 'report.json'), JSON.stringify({
    reportType: 'anomaly',
    anomalies: [{ bookId: 'book-1', evidence: {
      databasePath: 'D:\\External\\metadata.sqlite',
      normalizedPath: 'D:\\External\\audit\\normalized.json'
    } }]
  }))
  const result = await inspectStoreFormat({ storeDir: fixture.storeDir, sourceStorePath: 'C:\\Old\\data', libraryRoots: { default: 'C:\\Library' } })
  assert.equal(result.status, 'canonical')
  assert.deepEqual(result.reasons, [])
  assert.equal(result.counts.legacyStructuredFiles, 0)
})
