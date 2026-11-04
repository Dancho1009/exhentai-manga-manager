const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { runMigration, parseArgs } = require('../scripts/migrate-metadata-two-tables.cjs')

const createFixture = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'metadata-two-tables-'))
  const databasePath = path.join(root, 'database.sqlite')
  const metadataPath = path.join(root, 'metadata.sqlite')
  const database = await open({ filename: databasePath, driver: sqlite3.Database })
  const metadata = await open({ filename: metadataPath, driver: sqlite3.Database })
  await database.exec(`
    CREATE TABLE Mangas (
      id TEXT PRIMARY KEY,
      hash TEXT,
      rating REAL,
      tags TEXT,
      title TEXT,
      url TEXT,
      createdAt DATETIME,
      updatedAt DATETIME
    );
    CREATE INDEX idx_mangas_hash ON Mangas(hash);
  `)
  await metadata.exec(`
    CREATE TABLE Metadata (
      hash TEXT PRIMARY KEY,
      title TEXT,
      status TEXT,
      rating REAL,
      tags TEXT,
      title_jpn TEXT,
      filecount INTEGER,
      posted INTEGER,
      filesize INTEGER,
      category TEXT,
      url TEXT,
      mark INTEGER,
      createdAt DATETIME NOT NULL,
      updatedAt DATETIME NOT NULL
    );
  `)
  const mangaRows = [
    ['manga-a', 'hash-1', 0, '{"artist":["a"]}', 'A', 'https://exhentai.org/g/1001/ABC123/', '2026-01-01', '2026-01-01'],
    ['manga-b', 'hash-1', 4.5, '{"artist":["b"]}', 'B', 'https://e-hentai.org/g/1001/ABC123/', '2026-01-02', '2026-01-02'],
    ['manga-c', 'hash-2', null, '{"broken"', 'C', 'https://exhentai.org/g/1001/ABC123/', '2026-01-03', '2026-01-03'],
    ['manga-d', 'hash-3', 3, '{}', 'D', null, '2026-01-04', '2026-01-04'],
    ['manga-e', 'hash-4', 0, '{}', 'E', 'https://ehentai.org/g/1002/abc123/', '2026-01-05', '2026-01-05'],
    ['manga-f', 'hash-5', null, '{}', 'F', 'https://nhentai.net/g/1001/', '2026-01-06', '2026-01-06']
  ]
  for (const row of mangaRows) {
    await database.run(`INSERT INTO Mangas(id, hash, rating, tags, title, url, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, row)
  }
  const metadataRows = [
    ['hash-1', 'A', 'tagged', 0, '{"artist":["a"]}', 'A-jp', 10, 100, 1000, 'Doujinshi', 'https://exhentai.org/g/1001/abc123/', 0, '2026-01-01', '2026-01-01'],
    ['hash-2', 'A', 'tagged', 4.5, '{"artist":["a"]}', 'A-jp', 10, 100, 1000, 'Doujinshi', 'https://exhentai.org/g/1001/abc123/?p=2', 0, '2026-01-02', '2026-01-02'],
    ['hash-3', 'B', 'tagged', null, 'not-json', 'B-jp', 20, 200, 2000, 'Manga', 'https://e-hentai.org/g/1001/abc123/', 0, '2026-01-03', '2026-01-03'],
    ['hash-99', 'orphan', 'tagged', 0, '{}', null, null, null, null, null, null, 0, '2026-01-04', '2026-01-04'],
    ['hash-5', 'N', 'tagged', 2, '{}', null, 30, 300, 3000, 'Manga', 'https://nhentai.net/g/1001/', 0, '2026-01-05', '2026-01-05'],
    ['hash-6', 'invalid', 'tagged', 1, '{}', null, null, null, null, null, 'https://ehentai.org/g/1002/abc123/', 0, '2026-01-06', '2026-01-06']
  ]
  for (const row of metadataRows) {
    await metadata.run(`INSERT INTO Metadata(hash, title, status, rating, tags, title_jpn, filecount,
      posted, filesize, category, url, mark, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row)
  }
  await database.close()
  await metadata.close()
  return { root, databasePath, metadataPath }
}

const read = async (filename, sql, ...params) => {
  const database = await open({ filename, driver: sqlite3.Database })
  try {
    return await database.all(sql, ...params)
  } finally {
    await database.close()
  }
}

const fileState = async filename => {
  const stat = await fs.stat(filename)
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
}

const schema = async filename => ({
  tables: await read(filename, `SELECT name, sql FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`),
  columns: await read(filename, 'PRAGMA table_info("Mangas")'),
  metadataColumns: await read(filename, 'PRAGMA table_info("Metadata")')
})

test('dry-run reports migration facts deterministically without writing SQLite files', async t => {
  const fixture = await createFixture()
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }))
  const before = await Promise.all([schema(fixture.databasePath), schema(fixture.metadataPath),
    fileState(fixture.databasePath), fileState(fixture.metadataPath)])
  const reportPath = path.join(fixture.root, 'reports', 'dry-run.json')

  const first = await runMigration({ databasePath: fixture.databasePath, metadataPath: fixture.metadataPath, reportPath })
  const second = await runMigration({ databasePath: fixture.databasePath, metadataPath: fixture.metadataPath })

  assert.deepEqual(first, second)
  assert.deepEqual(JSON.parse(await fs.readFile(reportPath, 'utf8')), first)
  assert.equal(first.mode, 'dry-run')
  assert.deepEqual(first.counts.mangas, {
    rows: 6,
    hashes: 5,
    sourceKeys: 3,
    noUrl: 1,
    invalidUrl: 1,
    metadataKeyAssignments: 4
  })
  assert.deepEqual(first.counts.metadata, {
    rows: 6,
    hashes: 6,
    sourceKeys: 3,
    noUrl: 1,
    invalidUrl: 1,
    orphanRows: 2
  })
  assert.deepEqual(first.counts.groups, { sameHashMultiSource: 1, sameSourceMultiHash: 1 })
  assert.deepEqual(first.counts.invalidTags, { mangas: 1, metadata: 1, total: 2 })
  assert.equal(first.details.conflicts.length, 1)
  assert.deepEqual(first.details.conflicts.map(item => item.sourceKey), ['exhentai:1001:abc123'])
  assert.ok(first.details.conflicts.every(item => item.fields.includes('rating')))
  assert.deepEqual(first.details.conflicts[0].candidates.map(item => item.hash), ['hash-1', 'hash-2'])
  assert.deepEqual(first.details.conflicts[0].candidates.map(item => item.values.rating), [0, 4.5])
  assert.deepEqual(first.rating.mangas, { rows: 6, nonNull: 4, null: 2, zero: 2 })
  assert.deepEqual(first.rating.metadata, { rows: 6, nonNull: 5, null: 1, zero: 2 })
  assert.deepEqual(first.rating.joinedByHash, {
    equal: 1,
    different: 1,
    mangaOnly: 2,
    metadataOnly: 2,
    bothNull: 0,
    metadataMissing: 1,
    equalZero: 1,
    differentWithZero: 1
  })
  assert.deepEqual(first.rating.migration, {
    equalCleared: 1,
    differentPreserved: 1,
    metadataMissingPreserved: 1,
    metadataNullPreserved: 1,
    mangaNull: 2
  })
  assert.deepEqual(before, await Promise.all([schema(fixture.databasePath), schema(fixture.metadataPath),
    fileState(fixture.databasePath), fileState(fixture.metadataPath)]))
})

test('apply is explicit, uses a temporary backup, and creates source-key schema without legacy keys', async t => {
  const fixture = await createFixture()
  const backupDir = path.join(fixture.root, 'backup')
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }))

  const result = await runMigration({
    databasePath: fixture.databasePath,
    metadataPath: fixture.metadataPath,
    mode: 'apply',
    backupDir
  })

  assert.equal(result.mode, 'apply')
  assert.match(result.apply.backup.timestamp, /^\d{8}T\d{6}Z$/)
  assert.match(path.basename(result.apply.backup.files.database), new RegExp(`^${result.apply.backup.timestamp}-database\\.sqlite$`))
  assert.match(path.basename(result.apply.backup.files.metadata), new RegExp(`^${result.apply.backup.timestamp}-metadata\\.sqlite$`))
  await fs.access(result.apply.backup.files.database)
  await fs.access(result.apply.backup.files.metadata)
  assert.deepEqual(result.apply.recovery.steps, [
    '停止桌面版、WebUI/Vite 和后台任务。',
    `将 ${result.apply.backup.files.database} 复制回 ${fixture.databasePath}。`,
    `将 ${result.apply.backup.files.metadata} 复制回 ${fixture.metadataPath}。`,
    '恢复后分别运行 PRAGMA quick_check，并重新执行 dry-run。'
  ])

  const mangaColumns = await read(fixture.databasePath, 'PRAGMA table_info("Mangas")')
  assert.ok(mangaColumns.some(column => column.name === 'metadataKey'))
  const metadataColumns = await read(fixture.metadataPath, 'PRAGMA table_info("Metadata")')
  assert.ok(metadataColumns.some(column => column.name === 'sourceKey' && column.pk === 1))
  assert.ok(metadataColumns.some(column => column.name === 'hash' && column.pk === 0))

  const mangaKeys = await read(fixture.databasePath, 'SELECT id, metadataKey FROM Mangas ORDER BY id')
  assert.deepEqual(mangaKeys, [
    { id: 'manga-a', metadataKey: 'exhentai:1001:abc123' },
    { id: 'manga-b', metadataKey: 'ehentai:1001:abc123' },
    { id: 'manga-c', metadataKey: 'exhentai:1001:abc123' },
    { id: 'manga-d', metadataKey: null },
    { id: 'manga-e', metadataKey: null },
    { id: 'manga-f', metadataKey: 'nhentai:1001' }
  ])
  const mangaRatings = await read(fixture.databasePath, 'SELECT id, rating FROM Mangas ORDER BY id')
  assert.deepEqual(mangaRatings, [
    { id: 'manga-a', rating: null },
    { id: 'manga-b', rating: 4.5 },
    { id: 'manga-c', rating: null },
    { id: 'manga-d', rating: 3 },
    { id: 'manga-e', rating: 0 },
    { id: 'manga-f', rating: null }
  ])
  const metadataKeys = await read(fixture.metadataPath, 'SELECT sourceKey FROM Metadata ORDER BY sourceKey')
  assert.deepEqual(metadataKeys.map(row => row.sourceKey), [
    'ehentai:1001:abc123',
    'exhentai:1001:abc123',
    'nhentai:1001'
  ])
  assert.deepEqual(await read(fixture.metadataPath, 'SELECT sourceKey, tags FROM Metadata ORDER BY sourceKey'), [
    { sourceKey: 'ehentai:1001:abc123', tags: '{}' },
    { sourceKey: 'exhentai:1001:abc123', tags: '{"artist":["a"]}' },
    { sourceKey: 'nhentai:1001', tags: '{}' }
  ])
  assert.equal((await read(fixture.metadataPath, "SELECT COUNT(*) AS count FROM Metadata WHERE sourceKey LIKE 'legacy:%'"))[0].count, 0)
  assert.equal((await read(fixture.databasePath, 'PRAGMA quick_check'))[0].quick_check, 'ok')
  assert.equal((await read(fixture.metadataPath, 'PRAGMA quick_check'))[0].quick_check, 'ok')
  assert.deepEqual(result.apply.verification.rowCounts, { mangas: 6, metadata: 3 })
  assert.deepEqual(result.apply.verification.primaryKeys, { mangas: ['id'], metadata: ['sourceKey'] })
  assert.ok(result.apply.verification.indexes.mangas.includes('Mangas_metadataKey_idx'))
  assert.ok(result.apply.verification.indexes.metadata.includes('Metadata_hash_idx'))
  assert.equal(result.apply.verification.sourceKeyUnique, true)
  assert.deepEqual(result.apply.verification.metadataKeyReferences, { total: 4, null: 2, missing: 0 })
  assert.deepEqual(result.apply.verification.legacyHashCompat, { column: true, primaryKey: false, index: true, unique: false })
})

test('the migration module does not load Sequelize or invoke model sync', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', 'scripts', 'migrate-metadata-two-tables.cjs'), 'utf8')

  assert.doesNotMatch(source, /sequelize/i)
  assert.doesNotMatch(source, /\.sync\s*\(/)
  assert.doesNotMatch(source, /\.upsert\s*\(/)
  assert.deepEqual(parseArgs(['--database', 'db.sqlite', '--metadata', 'metadata.sqlite', '--report', 'report.json']), {
    mode: 'dry-run', databasePath: 'db.sqlite', metadataPath: 'metadata.sqlite', reportPath: 'report.json'
  })
})

test('a valid Manga URL without an old Metadata row gets a source-key row with empty source fields', async t => {
  const fixture = await createFixture()
  const database = await open({ filename: fixture.databasePath, driver: sqlite3.Database })
  await database.run(`INSERT INTO Mangas(id, hash, rating, tags, title, url, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ['manga-source-only', 'hash-source-only', 1, '{}', 'local',
    'https://exhentai.org/g/2002/DEF456/', '2026-01-07', '2026-01-07'])
  await database.close()
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }))

  await runMigration({ databasePath: fixture.databasePath, metadataPath: fixture.metadataPath, mode: 'apply', backupDir: path.join(fixture.root, 'backup') })
  assert.deepEqual(await read(fixture.databasePath, 'SELECT metadataKey, rating FROM Mangas WHERE id = ?', 'manga-source-only'), [
    { metadataKey: 'exhentai:2002:def456', rating: 1 }
  ])
  assert.deepEqual(await read(fixture.metadataPath, 'SELECT sourceKey, title, url, tags FROM Metadata WHERE sourceKey = ?', 'exhentai:2002:def456'), [
    { sourceKey: 'exhentai:2002:def456', title: null, url: null, tags: '{}' }
  ])
})
