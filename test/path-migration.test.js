const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { upgradeStoreFormat } = require('../modules/runtime/store_upgrade.js')
const { relocateStore } = require('../modules/runtime/store_relocation.js')

const upgradeStoreFixture = options => upgradeStoreFormat({
  sourceDir: options.sourceDir,
  stagingDir: options.targetDir,
  sourceStorePath: options.sourceStorePath,
  targetStorePath: options.finalDataDir || options.targetDir,
  libraryRoots: options.libraryRoots,
  targetLibraryRoots: options.targetLibraryRoots,
  targetMetadataRoot: options.targetMetadataRoot,
  targetQuarantineRoot: options.targetQuarantineRoot,
  quarantineRoot: options.quarantineRoot,
  mode: options.mode,
  preserveCredentials: options.preserveCredentials,
  portableLegacy: options.portableLegacy,
  dryRun: options.dryRun,
  libraryKey: options.libraryKey,
  onProgress: options.onProgress
})

const fixture = async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-path-migration-'))
  const sourceDir = path.join(root, 'source'), targetDir = path.join(root, 'target')
  await fs.mkdir(sourceDir)
  const write = async (relative, value) => {
    const filename = path.join(sourceDir, relative)
    await fs.mkdir(path.dirname(filename), { recursive: true })
    await fs.writeFile(filename, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const db = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await db.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, coverPath TEXT, relativePath TEXT, libraryKey TEXT); CREATE TABLE Unrelated (payload TEXT)')
  t.after(async () => { await db.close(); await fs.rm(root, { recursive: true, force: true }) })
  return { root, sourceDir, targetDir, db, write }
}

test('migration copies durable files and converts Windows book, store and pending recovery references', async t => {
  const f = await fixture(t), events = []
  const sourceStorePath = 'C:\\Old\\EMM\\data', library = '\\\\NAS\\Library'
  await f.write('setting.json', { library, metadataPath: sourceStorePath, defaultQuarantineRoot: '\\\\NAS\\Quarantine' })
  await f.write('cover/random-name.webp', 'cover')
  await f.write('ai-credentials.json', 'same-user-encrypted-data')
  await f.write('Cache/cache', 'excluded')
  await f.write('Network/Cookies', 'excluded')
  await f.write('tmp/large', 'excluded')
  await f.write('business/Cache/keep.txt', 'durable')
  await f.write('business/large.bin', 'x'.repeat(512 * 1024))
  await f.write('runtime.json', '{}')
  await f.write('audit/audit-cache.sqlite', 'discarded')
  await f.write('audit/audit-log.jsonl', '{"message":"C:\\\\Old\\\\EMM\\\\data"}\n')
  await f.db.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'b1', '\\\\NAS\\Library\\作者\\book.cbz', 'C:\\Old\\EMM\\data\\cover\\random-name.webp', null, null)
  await f.db.run('INSERT INTO Unrelated VALUES (?)', '{"path":"C:\\\\Old\\\\opaque"}')
  const job = 'audit/page-recovery/jobs/r1'
  await f.write(`${job}/downloads/page.png`, 'page')
  await f.write(`${job}/state.json`, { recoveryId: 'r1', bookId: 'b1', filepath: '\\\\NAS\\Library\\作者\\book.cbz', status: 'awaiting-confirmation',
    candidates: [{ downloadPath: `${sourceStorePath}\\audit\\page-recovery\\jobs\\r1\\downloads\\page.png`, targetPath: 'nested/page.png' }] })
  await f.write(`${job}/summary.json`, { recoveryId: 'r1', bookId: 'b1', filepath: '\\\\NAS\\Library\\作者\\book.cbz' })
  await f.write('audit/jobs/anomaly/a1/report.json', { reportType: 'anomaly', source: { library, databasePath: `${sourceStorePath}\\database.sqlite` },
    anomalies: [{ bookId: 'b1', filepath: '\\\\NAS\\Library\\作者\\book.cbz', evidence: { filepath: '\\\\NAS\\Library\\作者\\book.cbz', databasePath: `${sourceStorePath}\\database.sqlite` } },
      { id: 'unregistered-anomaly', bookId: null, filepath: '\\\\NAS\\Library\\new-book.cbz' }] })
  await f.write('audit/executions/e1/action-audit.jsonl', `${JSON.stringify({ type: 'quarantine', source: '\\\\NAS\\Library\\作者\\book.cbz', target: '\\\\NAS\\Quarantine\\e1\\book.cbz', bookId: 'b1' })}\n`)
  await f.write('audit/source-confirmations.json', { schemaVersion: 1, confirmations: [{ bookId: 'b1', filepath: '\\\\NAS\\Library\\作者\\book.cbz', identity: { gid: '123' } }] })
  const result = await upgradeStoreFixture({ sourceDir: f.sourceDir, targetDir: f.targetDir, sourceStorePath, onProgress: value => events.push(value) })
  assert.equal(result.completed, true)
  const db = await open({ filename: path.join(f.targetDir, 'database.sqlite'), driver: sqlite3.Database })
  try {
    const row = await db.get('SELECT * FROM Mangas')
    assert.equal(row.relativePath, '作者/book.cbz')
    assert.equal(row.libraryKey, 'default')
    assert.equal(row.coverPath, 'cover/random-name.webp')
    assert.equal((await db.get('SELECT payload FROM Unrelated')).payload, '{"path":"C:\\\\Old\\\\opaque"}')
  } finally { await db.close() }
  const state = JSON.parse(await fs.readFile(path.join(f.targetDir, job, 'state.json'), 'utf8'))
  assert.equal(state.filepath, undefined)
  assert.equal(state.relativePath, '作者/book.cbz')
  assert.equal(state.candidates[0].downloadPath, 'downloads/page.png')
  assert.equal(state.candidates[0].targetPath, 'nested/page.png')
  const report = JSON.parse(await fs.readFile(path.join(f.targetDir, 'audit/jobs/anomaly/a1/report.json'), 'utf8'))
  assert.deepEqual(report.source, { libraryKey: 'default' })
  assert.equal(report.anomalies[0].evidence.relativePath, '作者/book.cbz')
  assert.equal(report.anomalies[0].evidence.databasePath, 'database.sqlite')
  assert.equal(report.anomalies[1].bookId, null)
  assert.equal(report.anomalies[1].id, 'unregistered-anomaly')
  const entry = JSON.parse(await fs.readFile(path.join(f.targetDir, 'audit/executions/e1/action-audit.jsonl'), 'utf8'))
  assert.equal(entry.relativeTarget, 'e1/book.cbz')
  assert.equal(entry.source, undefined)
  const confirmation = JSON.parse(await fs.readFile(path.join(f.targetDir, 'audit/source-confirmations.json'), 'utf8')).confirmations[0]
  assert.equal(confirmation.filepath, undefined)
  assert.equal(confirmation.relativePath, '作者/book.cbz')
  assert.equal(await fs.readFile(path.join(f.targetDir, 'business/Cache/keep.txt'), 'utf8'), 'durable')
  for (const excluded of ['Cache', 'Network', 'tmp', 'runtime.json', 'audit/audit-cache.sqlite']) await assert.rejects(fs.access(path.join(f.targetDir, excluded)))
  assert.equal(await fs.readFile(path.join(f.targetDir, 'ai-credentials.json'), 'utf8'), 'same-user-encrypted-data')
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.targetDir, 'setting.json'), 'utf8')).metadataPath, { root: '$data', relative: '' })
  assert.ok(events.find(event => event.phase === 'copy' && event.bytesCompleted > 0))
  const streamed = events.filter(event => event.phase === 'copy' && event.message === path.join('business', 'large.bin'))
  assert.ok(streamed.length > 2)
  assert.ok(streamed.some((event, index) => index && event.bytesCompleted > streamed[index - 1].bytesCompleted))
  for (const phase of ['prepare', 'copy', 'convert', 'verify']) assert.ok(events.some(event => event.phase === phase), phase)
  await fs.access(path.join(f.sourceDir, 'database.sqlite'))
})

test('legacy audit layouts and execution-specific quarantine roots convert before strict new readers', async t => {
  const f = await fixture(t)
  const library = 'C:\\Library', customQuarantine = 'D:\\Chosen-Quarantine'
  await f.write('setting.json', { library, defaultQuarantineRoot: 'D:\\Default-Quarantine' })
  await f.db.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'b', 'C:\\Library\\book.cbz', null, null, null)
  await f.write('audit/jobs/old/state.json', { mode: 'quick', updatedAt: '2026-01-01' })
  await f.write('audit/jobs/old/report.json', { mode: 'quick', createdAt: '2026-01-01', source: { library }, anomalies: [{ bookId: 'b', filepath: 'C:\\Library\\book.cbz' }] })
  await f.write('audit/executions/e/dedupe-state.json', { review: { quarantineRoot: customQuarantine }, movedFiles: [{ bookId: 'b', source: 'C:\\Library\\book.cbz', target: 'D:\\Chosen-Quarantine\\e\\book.cbz' }] })
  await f.write('audit/executions/e/action-audit.jsonl', JSON.stringify({ bookId: 'b', source: 'C:\\Library\\book.cbz', target: 'D:\\Chosen-Quarantine\\e\\book.cbz' }) + '\n')
  await upgradeStoreFixture({ sourceDir: f.sourceDir, targetDir: f.targetDir })
  const { AuditReportRepository } = require('../modules/audit/report_repository.js')
  const repository = new AuditReportRepository(f.targetDir, () => ({ library, libraryKey: 'default', quarantineRoot: 'D:\\Default-Quarantine' }))
  const state = await repository.loadChannelState('anomaly')
  const report = await repository.getReport('anomaly', state)
  assert.equal(report.anomalies[0].filepath, 'C:\\Library\\book.cbz')
  const line = JSON.parse(await fs.readFile(path.join(f.targetDir, 'audit/executions/e/action-audit.jsonl'), 'utf8'))
  assert.equal(line.relativeTarget, 'e/book.cbz')
  const execution = JSON.parse(await fs.readFile(path.join(f.targetDir, 'audit/executions/e/dedupe-state.json'), 'utf8'))
  assert.equal(execution.movedFiles[0].relativeTarget, 'e/book.cbz')
})

test('canonical references survive two moves and Linux root changes without requiring book files', async t => {
  const f = await fixture(t)
  await f.write('setting.json', { library: 'C:\\Unavailable\\Library', metadataPath: '\\\\NAS\\Metadata' })
  await f.db.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'b1', 'old stale filepath', null, '作者/book.cbz', 'default')
  await upgradeStoreFixture({ sourceDir: f.sourceDir, targetDir: f.targetDir, targetLibraryRoots: { default: '/library' }, mode: 'web' })
  const third = path.join(f.root, 'third')
  await upgradeStoreFixture({ sourceDir: f.targetDir, targetDir: third, targetLibraryRoots: { default: '/another-library' }, mode: 'web' })
  const db = await open({ filename: path.join(third, 'database.sqlite'), driver: sqlite3.Database })
  try { assert.equal((await db.get('SELECT * FROM Mangas')).relativePath, '作者/book.cbz') } finally { await db.close() }
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(third, 'setting.json'), 'utf8')).library, { root: '/', relative: 'another-library' })
})

test('unclassifiable book fails with an actual path and source survives', async t => {
  const f = await fixture(t), events = []
  await f.write('setting.json', { library: 'C:\\Library' })
  await f.db.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'bad', 'D:\\Other\\lost.cbz', null, null, null)
  await assert.rejects(upgradeStoreFixture({ sourceDir: f.sourceDir, targetDir: f.targetDir, onProgress: value => events.push(value) }), /D:\\Other\\lost.cbz/)
  assert.equal((await f.db.get('SELECT filepath FROM Mangas')).filepath, 'D:\\Other\\lost.cbz')
  assert.ok(events.some(event => event.phase === 'failure'))
})

test('external covers are imported with their random names and nonempty targets are rejected', async t => {
  const f = await fixture(t)
  const cover = path.join(f.root, 'random-123.webp')
  await fs.writeFile(cover, 'external cover')
  await f.write('setting.json', { library: '/library' })
  await f.db.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'b', '/library/book.cbz', cover, null, null)
  await f.write('audit/jobs/anomaly/a/report.json', { reportType: 'anomaly', anomalies: [{ bookId: 'b', filepath: '/library/book.cbz', coverPath: cover }] })
  await upgradeStoreFixture({ sourceDir: f.sourceDir, targetDir: f.targetDir })
  assert.equal(await fs.readFile(path.join(f.targetDir, 'cover/imported/random-123.webp'), 'utf8'), 'external cover')
  assert.equal(JSON.parse(await fs.readFile(path.join(f.targetDir, 'audit/jobs/anomaly/a/report.json'), 'utf8')).anomalies[0].coverPath, 'cover/imported/random-123.webp')
  await assert.rejects(upgradeStoreFixture({ sourceDir: f.sourceDir, targetDir: f.targetDir }), /empty/)
})

test('dry run validates actual book rows and reports source counts without writing a target', async t => {
  const f = await fixture(t)
  await f.write('setting.json', { library: '/library' })
  await f.db.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'bad', '/other/b.cbz', null, null, null)
  await assert.rejects(upgradeStoreFixture({ sourceDir: f.sourceDir, targetDir: f.targetDir, dryRun: true }), /other/)
  await f.db.run('UPDATE Mangas SET filepath=?', '/library/missing.cbz')
  const report = await upgradeStoreFixture({ sourceDir: f.sourceDir, targetDir: f.targetDir, dryRun: true })
  assert.equal(report.bookCount, 1)
  await assert.rejects(fs.access(f.targetDir))
})

test('pure relocation copies canonical files without changing database content', async t => {
  const f = await fixture(t)
  await f.write('setting.json', { library: '/library' })
  await f.db.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'book-1', 'stale', 'cover/book.webp', 'book/book.cbz', 'default')
  await f.write('cover/book.webp', 'cover')
  await f.write('logs/history.log', 'C:\\Old\\data\\book.cbz')
  const sourceBytes = await fs.readFile(path.join(f.sourceDir, 'database.sqlite'))
  const events = []
  const result = await relocateStore({ sourceDir: f.sourceDir, targetDir: f.targetDir, onProgress: value => events.push(value) })
  assert.equal(result.completed, true)
  assert.equal(result.cleanupDir, f.sourceDir)
  assert.deepEqual(await fs.readFile(path.join(f.targetDir, 'database.sqlite')), sourceBytes)
  assert.equal(await fs.readFile(path.join(f.targetDir, 'cover/book.webp'), 'utf8'), 'cover')
  assert.ok(events.every(event => ['copy', 'verify'].includes(event.phase)))
})

test('pure relocation preserves application metadata when no external metadata root is configured', async t => {
  const f = await fixture(t)
  await f.write('setting.json', { library: '/library' })
  const metadataPath = path.join(f.sourceDir, 'metadata.sqlite')
  const metadata = await open({ filename: metadataPath, driver: sqlite3.Database })
  await metadata.exec('CREATE TABLE Metadata (id TEXT); INSERT INTO Metadata VALUES (\'local\')')
  await metadata.close()
  const result = await relocateStore({ sourceDir: f.sourceDir, targetDir: f.targetDir })
  assert.equal(result.completed, true)
  const relocated = await open({ filename: path.join(f.targetDir, 'metadata.sqlite'), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try { assert.deepEqual(await relocated.get('SELECT id FROM Metadata'), { id: 'local' }) } finally { await relocated.close() }
})

test('pure relocation copies resources rooted in the application data directory and preserves external references', async t => {
  const f = await fixture(t)
  const externalQuarantine = path.join(f.root, 'external-quarantine')
  await fs.mkdir(path.join(externalQuarantine, 'current'), { recursive: true })
  await fs.writeFile(path.join(externalQuarantine, 'current', 'outside.txt'), 'outside')
  await f.write('setting.json', {
    library: { root: '$data', relative: 'Library' },
    metadataPath: { root: '$data', relative: 'Metadata' },
    defaultQuarantineRoot: { root: externalQuarantine, relative: 'current' }
  })
  await f.write('Library/book.cbz', 'book')
  await f.write('Metadata/metadata.sqlite', 'metadata')
  const result = await relocateStore({ sourceDir: f.sourceDir, targetDir: f.targetDir })

  assert.equal(result.completed, true)
  for (const relative of ['Library/book.cbz', 'Metadata/metadata.sqlite']) {
    await fs.access(path.join(f.targetDir, relative))
  }
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.targetDir, 'setting.json'), 'utf8')).defaultQuarantineRoot, {
    root: externalQuarantine, relative: 'current'
  })
  await assert.rejects(fs.access(path.join(f.targetDir, 'external-quarantine')))
})
