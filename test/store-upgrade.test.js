const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { upgradeStoreFormat } = require('../modules/runtime/store_upgrade.js')

test('managed format upgrade stages only files that can change format', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-upgrade-managed-'))
  const sourceDir = path.join(root, 'source'), stagingDir = path.join(root, 'staging')
  await fs.mkdir(path.join(sourceDir, 'audit', 'jobs', 'anomaly', 'job-1'), { recursive: true })
  await fs.mkdir(path.join(sourceDir, 'audit', 'ai', 'trace', 'run-1'), { recursive: true })
  await fs.mkdir(path.join(sourceDir, 'logs'), { recursive: true })
  await fs.mkdir(path.join(sourceDir, 'cover'), { recursive: true })
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?)', 'book-1', 'C:\\Library\\book.cbz')
  await database.close()
  await fs.writeFile(path.join(sourceDir, 'setting.json'), JSON.stringify({ library: 'C:\\Library' }))
  await fs.writeFile(path.join(sourceDir, 'audit', 'jobs', 'anomaly', 'job-1', 'report.json'), JSON.stringify({ reportType: 'anomaly', anomalies: [] }))
  await fs.writeFile(path.join(sourceDir, 'audit', 'ai', 'trace', 'run-1', 'content.txt'), 'trace')
  await fs.writeFile(path.join(sourceDir, 'logs', 'app.log'), 'log')
  await fs.writeFile(path.join(sourceDir, 'cover', 'cover.webp'), 'cover')
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const result = await upgradeStoreFormat({ sourceDir, stagingDir, sourceStorePath: sourceDir, targetStorePath: sourceDir,
    copyMode: 'managed', libraryRoots: { default: 'C:\\Library' }, targetLibraryRoots: { default: 'C:\\Library' } })
  assert.equal(result.completed, true)
  await fs.access(path.join(stagingDir, 'database.sqlite'))
  await fs.access(path.join(stagingDir, 'setting.json'))
  await fs.access(path.join(stagingDir, 'audit', 'jobs', 'anomaly', 'job-1', 'report.json'))
  await assert.rejects(fs.access(path.join(stagingDir, 'audit', 'ai')))
  await assert.rejects(fs.access(path.join(stagingDir, 'logs')))
  await assert.rejects(fs.access(path.join(stagingDir, 'cover')))
})

test('format upgrade writes canonical data only to staging and leaves source readable', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-upgrade-'))
  const sourceDir = path.join(root, 'source'), stagingDir = path.join(root, 'staging')
  await fs.mkdir(sourceDir)
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, coverPath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', null)
  await database.close()
  await fs.writeFile(path.join(sourceDir, 'setting.json'), JSON.stringify({ library: 'C:\\Library' }))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const result = await upgradeStoreFormat({ sourceDir, stagingDir, sourceStorePath: 'C:\\Old\\data', targetStorePath: 'C:\\Current\\data', libraryRoots: { default: 'C:\\Library' }, targetLibraryRoots: { default: 'C:\\Library' } })
  assert.equal(result.completed, true)
  const migrated = await open({ filename: path.join(stagingDir, 'database.sqlite'), driver: sqlite3.Database })
  try {
    const row = await migrated.get('SELECT relativePath, libraryKey FROM Mangas')
    assert.deepEqual(row, { relativePath: 'book.cbz', libraryKey: 'default' })
  } finally { await migrated.close() }
  const source = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try { assert.equal((await source.get('PRAGMA table_info("Mangas")')).name, 'id') } finally { await source.close() }
})

test('format upgrade is repeatable for canonical input', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-upgrade-repeat-'))
  const sourceDir = path.join(root, 'source'), firstDir = path.join(root, 'first'), secondDir = path.join(root, 'second')
  await fs.mkdir(sourceDir)
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT, coverPath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'book-1', 'stale', 'book.cbz', 'default', null)
  await database.close()
  await fs.writeFile(path.join(sourceDir, 'setting.json'), JSON.stringify({ library: 'C:\\Library' }))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const options = { sourceStorePath: 'C:\\Old\\data', targetStorePath: 'C:\\Current\\data', libraryRoots: { default: 'C:\\Library' }, targetLibraryRoots: { default: 'C:\\Library' } }
  await upgradeStoreFormat({ sourceDir, stagingDir: firstDir, ...options })
  await upgradeStoreFormat({ sourceDir: firstDir, stagingDir: secondDir, ...options, sourceStorePath: firstDir, targetStorePath: secondDir })
  const firstDatabase = await open({ filename: path.join(firstDir, 'database.sqlite'), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  const secondDatabase = await open({ filename: path.join(secondDir, 'database.sqlite'), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try {
    assert.deepEqual(await firstDatabase.get('SELECT relativePath, libraryKey, coverPath FROM Mangas'), await secondDatabase.get('SELECT relativePath, libraryKey, coverPath FROM Mangas'))
  } finally {
    await firstDatabase.close()
    await secondDatabase.close()
  }
})

test('application database paths in structured evidence stay store-relative instead of becoming book references', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-upgrade-database-path-'))
  const sourceDir = path.join(root, 'source'), stagingDir = path.join(root, 'staging')
  await fs.mkdir(path.join(sourceDir, 'audit', 'jobs', 'anomaly', 'job-1'), { recursive: true })
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT, coverPath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'book-1', 'C:\\Library\\book.cbz', 'book.cbz', 'default', null)
  await database.close()
  await fs.writeFile(path.join(sourceDir, 'setting.json'), JSON.stringify({ library: 'C:\\Library' }))
  await fs.writeFile(path.join(sourceDir, 'audit', 'jobs', 'anomaly', 'job-1', 'report.json'), JSON.stringify({
    reportType: 'anomaly',
    anomalies: [{ bookId: 'book-1', evidence: { databasePath: 'C:\\Old\\data\\database.sqlite', normalizedPath: 'C:\\Old\\data\\audit\\normalized.json' } }]
  }))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const result = await upgradeStoreFormat({ sourceDir, stagingDir, sourceStorePath: 'C:\\Old\\data', targetStorePath: 'C:\\New\\data', libraryRoots: { default: 'C:\\Library' }, targetLibraryRoots: { default: 'C:\\Library' } })
  assert.equal(result.completed, true)
  const report = JSON.parse(await fs.readFile(path.join(stagingDir, 'audit', 'jobs', 'anomaly', 'job-1', 'report.json'), 'utf8'))
  assert.equal(report.anomalies[0].evidence.databasePath, 'database.sqlite')
  assert.equal(report.anomalies[0].evidence.normalizedPath, 'audit/normalized.json')
  assert.equal(report.anomalies[0].evidence.relativePath, undefined)
})

test('external metadata sqlite is excluded from application staging', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-upgrade-metadata-'))
  const sourceDir = path.join(root, 'source'), stagingDir = path.join(root, 'staging'), externalMetadata = path.join(root, 'metadata')
  await fs.mkdir(externalMetadata)
  const metadataSource = path.join(externalMetadata, 'metadata.sqlite')
  const metadata = await open({ filename: metadataSource, driver: sqlite3.Database })
  await metadata.exec('CREATE TABLE Metadata (id TEXT)')
  await metadata.close()
  await fs.mkdir(sourceDir)
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Unrelated (payload TEXT)')
  await database.close()
  await fs.writeFile(path.join(sourceDir, 'metadata.sqlite'), 'source-local-metadata')
  await fs.writeFile(path.join(sourceDir, 'setting.json'), JSON.stringify({ metadataPath: metadataSource }))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const result = await upgradeStoreFormat({ sourceDir, stagingDir, sourceStorePath: sourceDir, targetStorePath: stagingDir, targetMetadataRoot: '/mounted/metadata' })
  assert.equal(result.completed, true)
  await assert.rejects(fs.access(path.join(stagingDir, 'metadata.sqlite')))
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(stagingDir, 'setting.json'), 'utf8')).metadataPath, { root: '/mounted', relative: 'metadata' })
  await fs.access(metadataSource)
})

test('application metadata sqlite stays in staging when no external metadata root is configured', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-upgrade-local-metadata-'))
  const sourceDir = path.join(root, 'source'), stagingDir = path.join(root, 'staging')
  await fs.mkdir(sourceDir)
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Unrelated (payload TEXT)')
  await database.close()
  const metadata = await open({ filename: path.join(sourceDir, 'metadata.sqlite'), driver: sqlite3.Database })
  await metadata.exec('CREATE TABLE Metadata (id TEXT); INSERT INTO Metadata VALUES (\'local\')')
  await metadata.close()
  await fs.writeFile(path.join(sourceDir, 'setting.json'), JSON.stringify({ library: '/library' }))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const result = await upgradeStoreFormat({ sourceDir, stagingDir, sourceStorePath: sourceDir, targetStorePath: stagingDir })
  assert.equal(result.completed, true)
  const migrated = await open({ filename: path.join(stagingDir, 'metadata.sqlite'), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try { assert.deepEqual(await migrated.get('SELECT id FROM Metadata'), { id: 'local' }) } finally { await migrated.close() }
})

test('format upgrade converts legacy setting paths to data-root and external references', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-store-upgrade-setting-'))
  const sourceDir = path.join(root, 'source'), stagingDir = path.join(root, 'staging')
  await fs.mkdir(path.join(sourceDir, 'Library'), { recursive: true })
  await fs.mkdir(path.join(sourceDir, 'DedupeReview'), { recursive: true })
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Unrelated (payload TEXT)')
  await database.close()
  await fs.writeFile(path.join(sourceDir, 'setting.json'), JSON.stringify({
    library: path.join(sourceDir, 'Library'),
    metadataPath: path.join(root, 'Metadata'),
    defaultQuarantineRoot: path.join(sourceDir, 'DedupeReview')
  }))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const result = await upgradeStoreFormat({ sourceDir, stagingDir, sourceStorePath: sourceDir, targetStorePath: stagingDir })
  assert.equal(result.completed, true)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(stagingDir, 'setting.json'), 'utf8')), {
    library: { root: '$data', relative: 'Library' },
    metadataPath: { root, relative: 'Metadata' },
    defaultQuarantineRoot: { root: '$data', relative: 'DedupeReview' }
  })
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(sourceDir, 'setting.json'), 'utf8')), {
    library: path.join(sourceDir, 'Library'),
    metadataPath: path.join(root, 'Metadata'),
    defaultQuarantineRoot: path.join(sourceDir, 'DedupeReview')
  })
})
