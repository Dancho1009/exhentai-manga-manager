const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
const { migrateData } = require('../scripts/migrate-data.cjs')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')

test('data migration writes container paths for the mounted storage layout', async () => {
  const fixture = await createFixture([{ id: 'migration-book' }])
  const target = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-migrated-'))
  await fs.rm(target, { recursive: true, force: true })
  await fs.writeFile(path.join(fixture.root, 'setting.json'), JSON.stringify({ library: fixture.library, metadataPath: fixture.root }))
  try {
    const result = await migrateData({ from: fixture.root, to: target, libraryTo: '/volume3/homes/reader', apply: true })
    const metadataTarget = path.join(target, 'metadata', 'metadata.sqlite')
    assert.equal(result.metadataOutput, path.join(target, 'metadata'))
    await fs.access(metadataTarget)
    await assert.rejects(fs.access(path.join(target, 'metadata.sqlite')))
    const setting = JSON.parse(await fs.readFile(path.join(target, 'setting.json'), 'utf8'))
    assert.equal(setting.library, '/volume3/homes/reader')
    assert.equal(setting.metadataPath, '/volume3/homes/reader/Metadata')
    assert.equal(setting.defaultQuarantineRoot, '/volume3/homes/reader/Quarantine')

    const Manga = prepareMangaModel(path.join(target, 'database.sqlite'))
    const Metadata = prepareMetadataModel(metadataTarget)
    await Promise.all([Manga.sync(), Metadata.sync()])
    assert.equal(await Manga.count(), 1)
    assert.equal(await Metadata.count(), 1)
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
  } finally {
    await fs.rm(target, { recursive: true, force: true })
    await fixture.cleanup()
  }
})

test('existing Web store migration distinguishes host source from old /data paths and preserves external metadata', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-web-store-upgrade-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = path.join(root, 'host-old'), target = path.join(root, 'host-new')
  await fs.mkdir(path.join(source, 'cover'), { recursive: true })
  await fs.writeFile(path.join(source, 'setting.json'), JSON.stringify({ library: '/library', metadataPath: '/metadata', defaultQuarantineRoot: '/quarantine' }))
  await fs.writeFile(path.join(source, 'cover/random.webp'), 'cover')
  await fs.writeFile(path.join(source, 'credential.key'), 'same-web-encryption-key')
  await fs.writeFile(path.join(source, 'ai-credentials.json'), 'same-web-encrypted-credentials')
  const job = path.join(source, 'audit/page-recovery/jobs/pending')
  await fs.mkdir(path.join(job, 'downloads'), { recursive: true })
  await fs.writeFile(path.join(job, 'downloads/page.png'), 'page')
  await fs.writeFile(path.join(job, 'state.json'), JSON.stringify({ bookId: 'one', filepath: '/library/book.cbz',
    candidates: [{ downloadPath: '/data/audit/page-recovery/jobs/pending/downloads/page.png' }] }))
  const database = await open({ filename: path.join(source, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas(id TEXT, filepath TEXT, coverPath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?,?,?)', 'one', '/library/book.cbz', '/data/cover/random.webp')
  await database.close()
  const report = await migrateData({ from: source, to: target, mode: 'web-store', sourceStorePath: '/data', dataTo: '/data-new',
    libraryTo: '/library-new', metadataTo: '/metadata-new', quarantineTo: '/quarantine-new', apply: true })
  assert.equal(report.completed, true)
  assert.equal(report.formatStatus, 'upgrade-required')
  assert.deepEqual(report.formatUpgrade, { required: true, completed: true })
  assert.deepEqual(report.relocation, { required: true, completed: true, strategy: 'upgrade-to-target' })
  assert.match(report.deployment, /\/data-new/)
  assert.match(report.deployment, /\/library-new/)
  assert.match(report.deployment, /\/metadata-new/)
  assert.match(report.deployment, /\/quarantine-new/)
  const migrated = await open({ filename: path.join(target, 'database.sqlite'), driver: sqlite3.Database })
  try {
    const row = await migrated.get('SELECT * FROM Mangas')
    assert.equal(row.coverPath, 'cover/random.webp')
    assert.equal(row.relativePath, 'book.cbz')
  } finally { await migrated.close() }
  const state = JSON.parse(await fs.readFile(path.join(target, 'audit/page-recovery/jobs/pending/state.json'), 'utf8'))
  assert.equal(state.candidates[0].downloadPath, 'downloads/page.png')
  assert.equal(await fs.readFile(path.join(target, 'credential.key'), 'utf8'), 'same-web-encryption-key')
  assert.equal(await fs.readFile(path.join(target, 'ai-credentials.json'), 'utf8'), 'same-web-encrypted-credentials')
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'setting.json'), 'utf8')).metadataPath, '/metadata-new')
  await assert.rejects(fs.access(path.join(target, 'metadata')))
})

test('canonical Web store migration uses pure relocation without rewriting canonical data', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-web-store-canonical-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = path.join(root, 'host-old'), target = path.join(root, 'host-new')
  await fs.mkdir(path.join(source, 'cover'), { recursive: true })
  await fs.writeFile(path.join(source, 'setting.json'), JSON.stringify({ library: '/library', metadataPath: '/metadata', defaultQuarantineRoot: '/quarantine' }))
  await fs.writeFile(path.join(source, 'cover/random.webp'), 'cover')
  const database = await open({ filename: path.join(source, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas(id TEXT, filepath TEXT, coverPath TEXT, relativePath TEXT, libraryKey TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?,?,?,?,?)', 'one', '/library/book.cbz', 'cover/random.webp', 'book.cbz', 'default')
  await database.close()
  const sourceDatabase = await fs.readFile(path.join(source, 'database.sqlite'))
  const events = []
  const report = await migrateData({ from: source, to: target, mode: 'web-store', sourceStorePath: '/data', dataTo: '/data-new',
    libraryTo: '/library-new', metadataTo: '/metadata-new', quarantineTo: '/quarantine-new', apply: true,
    onProgress: value => events.push(value) })
  assert.equal(report.completed, true)
  assert.equal(report.formatStatus, 'canonical')
  assert.deepEqual(await fs.readFile(path.join(target, 'database.sqlite')), sourceDatabase)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(target, 'setting.json'), 'utf8')), {
    library: '/library', metadataPath: '/metadata', defaultQuarantineRoot: '/quarantine'
  })
  assert.ok(events.length > 0)
  assert.ok(events.every(event => ['copy', 'verify'].includes(event.phase)))
})

test('Web store migration exports source-owned metadata to the external metadata output', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-web-store-owned-metadata-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = path.join(root, 'host-old'), target = path.join(root, 'host-new'), metadataOutput = path.join(root, 'host-metadata')
  await fs.mkdir(source, { recursive: true })
  await fs.writeFile(path.join(source, 'setting.json'), JSON.stringify({ library: '/library' }))
  const database = await open({ filename: path.join(source, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas(id TEXT, filepath TEXT, coverPath TEXT)')
  await database.close()
  const metadata = await open({ filename: path.join(source, 'metadata.sqlite'), driver: sqlite3.Database })
  await metadata.exec("CREATE TABLE Metadata (id TEXT); INSERT INTO Metadata VALUES ('source-owned')")
  await metadata.close()

  const dryRun = await migrateData({ from: source, to: target, mode: 'web-store', sourceStorePath: '/data', dataTo: '/data-new',
    libraryTo: '/library-new', metadataTo: '/metadata-new', metadataOutput, apply: false })
  assert.equal(dryRun.metadataSource, path.join(source, 'metadata.sqlite'))
  assert.equal(dryRun.metadataOutput, path.resolve(metadataOutput))
  assert.equal(dryRun.metadataTarget, path.join(path.resolve(metadataOutput), 'metadata.sqlite'))

  const report = await migrateData({ from: source, to: target, mode: 'web-store', sourceStorePath: '/data', dataTo: '/data-new',
    libraryTo: '/library-new', metadataTo: '/metadata-new', metadataOutput, apply: true })
  assert.equal(report.completed, true)
  const migrated = await open({ filename: path.join(metadataOutput, 'metadata.sqlite'), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try { assert.deepEqual(await migrated.get('SELECT id FROM Metadata'), { id: 'source-owned' }) } finally { await migrated.close() }
  await assert.rejects(fs.access(path.join(target, 'metadata.sqlite')))
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'setting.json'), 'utf8')).metadataPath, '/metadata-new')
})

test('Web store migration copies source-owned metadata across filesystem boundaries and cleans staging', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-web-store-cross-volume-metadata-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = path.join(root, 'host-old'), target = path.join(root, 'host-new'), metadataOutput = path.join(root, 'external-metadata')
  await fs.mkdir(source, { recursive: true })
  await fs.writeFile(path.join(source, 'setting.json'), JSON.stringify({ library: '/library' }))
  const database = await open({ filename: path.join(source, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas(id TEXT, filepath TEXT, coverPath TEXT)')
  await database.close()
  const metadata = await open({ filename: path.join(source, 'metadata.sqlite'), driver: sqlite3.Database })
  await metadata.exec("CREATE TABLE Metadata (id TEXT); INSERT INTO Metadata VALUES ('cross-volume')")
  await metadata.close()

  t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('cross-volume rename'), { code: 'EXDEV' }) })
  const report = await migrateData({ from: source, to: target, mode: 'web-store', sourceStorePath: '/data', dataTo: '/data-new',
    libraryTo: '/library-new', metadataTo: '/metadata-new', metadataOutput, apply: true })
  assert.equal(report.completed, true)
  const metadataTarget = path.join(metadataOutput, 'metadata.sqlite')
  const migrated = await open({ filename: metadataTarget, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try {
    assert.deepEqual(await migrated.get('SELECT id FROM Metadata'), { id: 'cross-volume' })
    assert.equal(Object.values(await migrated.get('PRAGMA quick_check'))[0], 'ok')
  } finally { await migrated.close() }
  await assert.rejects(fs.access(path.join(target, 'metadata.sqlite')), { code: 'ENOENT' })
})

test('Web store migration copies explicitly external metadata to metadata output', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-web-store-external-metadata-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = path.join(root, 'host-old'), target = path.join(root, 'host-new')
  const metadataSource = path.join(root, 'old-metadata', 'metadata.sqlite')
  const metadataOutput = path.join(root, 'new-metadata')
  await fs.mkdir(source, { recursive: true })
  await fs.writeFile(path.join(source, 'setting.json'), JSON.stringify({ library: '/library', metadataPath: '/metadata' }))
  const database = await open({ filename: path.join(source, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas(id TEXT, filepath TEXT, coverPath TEXT, relativePath TEXT, libraryKey TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?,?,?,?,?)', 'book', '/library/book.cbz', null, 'book.cbz', 'default')
  await database.close()
  await fs.mkdir(path.dirname(metadataSource), { recursive: true })
  const metadata = await open({ filename: metadataSource, driver: sqlite3.Database })
  await metadata.exec("CREATE TABLE Metadata (id TEXT); INSERT INTO Metadata VALUES ('external-source')")
  await metadata.close()

  const report = await migrateData({ from: source, to: target, mode: 'web-store', sourceStorePath: '/data', dataTo: '/data-new',
    libraryTo: '/library-new', metadataTo: '/metadata-new', metadataFrom: metadataSource, metadataOutput, apply: true })
  const metadataTarget = path.join(metadataOutput, 'metadata.sqlite')
  assert.equal(report.metadataTarget, metadataTarget)
  const migrated = await open({ filename: metadataTarget, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try {
    assert.deepEqual(await migrated.get('SELECT id FROM Metadata'), { id: 'external-source' })
    assert.equal(Object.values(await migrated.get('PRAGMA quick_check'))[0], 'ok')
  } finally { await migrated.close() }
  await assert.rejects(fs.access(path.join(target, 'metadata.sqlite')), { code: 'ENOENT' })
})
