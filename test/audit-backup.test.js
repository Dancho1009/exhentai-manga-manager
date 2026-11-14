const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const AdmZip = require('adm-zip')
const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
const { backupExecutionState } = require('../modules/audit/execution_common.js')
const { executeApprovedAnomalies } = require('../modules/audit/anomaly_action_executor.js')
const { executeApprovedDuplicates } = require('../modules/audit/dedupe_action_executor.js')
const { metadataFingerprint } = require('../modules/audit/utils.js')

const fixtureFor = async (t, descriptors = [{ id: 'book' }]) => {
  const fixture = await createFixture(descriptors)
  t.after(fixture.cleanup)
  const executionId = 'backup-execution'
  const executionDir = path.join(fixture.auditStorePath, 'executions', executionId)
  await fs.promises.mkdir(executionDir, { recursive: true })
  const collectionList = [{ id: 'collection', list: ['untouched'] }]
  await fs.promises.writeFile(path.join(fixture.root, 'collectionList.json'), JSON.stringify(collectionList))
  return { ...fixture, executionId, executionDir, collectionList,
    rendererState: { recentRead: [], viewerReadingProgress: [] },
    backupDir: path.join(fixture.auditStorePath, 'backups', executionId),
    saveCollectionList: async value => fs.promises.writeFile(path.join(fixture.root, 'collectionList.json'), JSON.stringify(value)) }
}

const executeAnomalies = async (fixture, anomalies, options = {}) => {
  const anomalyReport = { reportId: 'anomaly:backup', executable: true, anomalies }
  return await executeApprovedAnomalies({ ...fixture, anomalyReport,
    anomalyReview: { reportId: anomalyReport.reportId, actionIds: anomalies.map(item => item.id) },
    verifyRepairAction: async action => ({ valid: true, localUpdates: action.updates, metadata: { title: 'Updated metadata' } }),
    ...options })
}

const bookAction = async (fixture, type, extra = {}) => {
  const book = await fixture.Manga.findByPk('book', { raw: true })
  const stat = await fs.promises.stat(book.filepath)
  return { type, bookId: book.id, filepath: book.filepath, bookType: book.type,
    currentUrl: book.url, expectedSize: stat.size, expectedMtimeMs: stat.mtimeMs, ...extra }
}

const dedupeOptions = async fixture => {
  const books = await fixture.Manga.findAll({ where: { id: ['keep', 'remove'] }, raw: true })
  const items = await Promise.all(books.map(async book => {
    const stat = await fs.promises.stat(book.filepath)
    return { ...book, size: stat.size, mtimeMs: stat.mtimeMs }
  }))
  return { ...fixture, library: fixture.library, quarantineRoot: path.join(fixture.root, 'Quarantine'),
    dedupeReport: { reportId: 'dedupe:backup', executable: true,
      groups: [{ id: 'group', kind: 'exact-archive', eligible: true, actionable: true, items,
        equivalenceClasses: [{ eligible: true, memberIds: ['keep', 'remove'] }] }] },
    dedupeReview: { reportId: 'dedupe:backup', selections: { group: { keepId: 'keep', quarantineIds: ['remove'] } } } }
}

const readBackupRow = async (fixture, filename, sql) => {
  const database = await open({ filename: path.join(fixture.backupDir, filename), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try { return await database.get(sql) } finally { await database.close() }
}

test('an empty execution change scope creates no backup directory', async t => {
  const fixture = await fixtureFor(t)
  await backupExecutionState({ ...fixture, changes: {} })
  assert.equal(fs.existsSync(fixture.backupDir), false)
})

test('local scan repair backs up only the database and preserves its previous row', async t => {
  const fixture = await fixtureFor(t)
  await fixture.Manga.update({ pageCount: 0 }, { where: { id: 'book' } })
  const action = await bookAction(fixture, 'repair-local-scan', { updates: { pageCount: 2 } })
  const result = await executeAnomalies(fixture, [{ id: 'scan', action }])
  assert.equal(result.repairedCount, 1)
  assert.equal((await fixture.Manga.findByPk('book')).pageCount, 2)
  assert.deepEqual(await fs.promises.readdir(fixture.backupDir), ['database.sqlite'])
  assert.equal((await readBackupRow(fixture, 'database.sqlite', "SELECT pageCount FROM Mangas WHERE id = 'book'")).pageCount, 0)
})

test('source file repair retains its original archive without copying untouched metadata or UI state', async t => {
  const fixture = await fixtureFor(t, [{ id: 'book', url: 'https://nhentai.net/g/582321/' }])
  const action = await bookAction(fixture, 'repair-nhentai-meta', {
    repairKind: 'nhentai-meta-sync-from-current-source', identity: { id: '582321' }, entryPath: 'meta.json', targetExists: false
  })
  const original = await fs.promises.readFile(action.filepath)
  await executeAnomalies(fixture, [{ id: 'marker', action }])
  assert.deepEqual((await fs.promises.readdir(fixture.backupDir)).sort(), ['database.sqlite', 'nhentai-meta-sources'])
  assert.deepEqual(await fs.promises.readFile(path.join(fixture.backupDir, 'nhentai-meta-sources', 'book', 'book.zip')), original)
  assert.equal(JSON.parse(new AdmZip(action.filepath).getEntry('meta.json').getData()).id, 582321)
})

test('orphan metadata deletion backs up only metadata and retains the deleted row', async t => {
  const fixture = await fixtureFor(t)
  await fixture.Metadata.create({ sourceKey: 'nhentai:999', title: 'Orphan title' })
  const metadata = await fixture.Metadata.findByPk('nhentai:999', { raw: true })
  await executeAnomalies(fixture, [{ id: 'orphan', type: 'orphan-metadata', sourceKey: metadata.sourceKey,
    action: { type: 'delete-orphan-metadata', sourceKey: metadata.sourceKey, expectedFingerprint: metadataFingerprint(metadata) } }])
  assert.equal(await fixture.Metadata.findByPk(metadata.sourceKey), null)
  assert.deepEqual(await fs.promises.readdir(fixture.backupDir), ['metadata.sqlite'])
  assert.equal((await readBackupRow(fixture, 'metadata.sqlite', "SELECT title FROM Metadata WHERE sourceKey = 'nhentai:999'")).title, 'Orphan title')
})

test('source replacement backs up both databases without copying collections or renderer state', async t => {
  const fixture = await fixtureFor(t)
  const action = await bookAction(fixture, 'repair-url', { newUrl: 'https://exhentai.org/g/999999/bbbbbbbbbb/' })
  await executeAnomalies(fixture, [{ id: 'url', action }])
  assert.equal((await fixture.Manga.findByPk('book')).metadataKey, 'exhentai:999999:bbbbbbbbbb')
  assert.equal((await fixture.Metadata.findByPk('exhentai:999999:bbbbbbbbbb')).title, 'Updated metadata')
  assert.deepEqual((await fs.promises.readdir(fixture.backupDir)).sort(), ['database.sqlite', 'metadata.sqlite'])
})

test('skipped approvals and empty anomaly approvals leave no backup', async t => {
  const fixture = await fixtureFor(t)
  const action = await bookAction(fixture, 'repair-local-scan', { expectedSize: -1, updates: { pageCount: 2 } })
  const result = await executeAnomalies(fixture, [{ id: 'stale', action }])
  assert.equal(result.skippedCount, 1)
  assert.equal(result.backupDir, null)
  await assert.rejects(executeAnomalies(fixture, []), /NO_APPROVED_ACTIONS/)
  assert.equal(fs.existsSync(fixture.backupDir), false)
})

test('dedupe keeps metadata referenced by an unselected book and backs up only the database', async t => {
  const fixture = await fixtureFor(t, [{ id: 'keep' }, { id: 'remove' }, { id: 'outside' }])
  const removed = await fixture.Manga.findByPk('remove')
  await fixture.Manga.update({ metadataKey: removed.metadataKey }, { where: { id: 'outside' } })
  const collectionPath = path.join(fixture.root, 'collectionList.json')
  const oldCollectionTime = new Date('2020-01-01T00:00:00Z')
  await fs.promises.utimes(collectionPath, oldCollectionTime, oldCollectionTime)
  const result = await executeApprovedDuplicates(await dedupeOptions(fixture))
  assert.equal(result.movedCount, 1)
  assert.equal(await fixture.Manga.findByPk('remove'), null)
  assert.ok(await fixture.Metadata.findByPk(removed.metadataKey))
  assert.deepEqual(result.collectionList, fixture.collectionList)
  assert.deepEqual(result.rendererState, fixture.rendererState)
  assert.equal((await fs.promises.stat(collectionPath)).mtimeMs, oldCollectionTime.getTime())
  assert.deepEqual(await fs.promises.readdir(fixture.backupDir), ['database.sqlite'])
})

test('dedupe backs up each changed database, collection, and renderer family before applying changes', async t => {
  const fixture = await fixtureFor(t, [{ id: 'keep' }, { id: 'remove' }])
  const collectionList = [{ id: 'collection', list: ['sample-remove'] }]
  const rendererState = { recentRead: [{ id: 'remove', read_time: 10 }], viewerReadingProgress: [{ bookId: 'remove', pageId: '001.jpg' }] }
  await fixture.saveCollectionList(collectionList)
  const removed = await fixture.Manga.findByPk('remove')
  const result = await executeApprovedDuplicates({ ...await dedupeOptions(fixture), collectionList, rendererState })
  assert.equal(await fixture.Metadata.findByPk(removed.metadataKey), null)
  assert.deepEqual(result.collectionList[0].list, ['sample-keep'])
  assert.equal(result.rendererState.recentRead[0].id, 'keep')
  assert.deepEqual((await fs.promises.readdir(fixture.backupDir)).sort(), ['collectionList.json', 'database.sqlite', 'metadata.sqlite', 'renderer-state.json'])
  assert.deepEqual(JSON.parse(await fs.promises.readFile(path.join(fixture.backupDir, 'collectionList.json'))), collectionList)
  assert.deepEqual(JSON.parse(await fs.promises.readFile(path.join(fixture.backupDir, 'renderer-state.json'))), rendererState)
  assert.equal((await readBackupRow(fixture, 'metadata.sqlite', `SELECT sourceKey FROM Metadata WHERE sourceKey = '${removed.metadataKey}'`)).sourceKey, removed.metadataKey)
  assert.equal((await readBackupRow(fixture, 'database.sqlite', "SELECT COUNT(*) AS count FROM Mangas")).count, 2)
})

test('failed dedupe collection write rolls back files and database rows while retaining only needed backups', async t => {
  const fixture = await fixtureFor(t, [{ id: 'keep' }, { id: 'remove' }])
  const collectionList = [{ id: 'collection', list: ['sample-remove'] }]
  await fixture.saveCollectionList(collectionList)
  const removed = await fixture.Manga.findByPk('remove')
  let writes = 0
  await assert.rejects(executeApprovedDuplicates({ ...await dedupeOptions(fixture), collectionList,
    saveCollectionList: async value => {
      await fixture.saveCollectionList(value)
      if (++writes === 1) throw new Error('COLLECTION_WRITE_FAILED')
    } }), /COLLECTION_WRITE_FAILED/)
  assert.equal(await fixture.Manga.count(), 2)
  assert.ok(await fixture.Metadata.findByPk(removed.metadataKey))
  assert.ok(fs.existsSync(removed.filepath))
  assert.deepEqual(JSON.parse(await fs.promises.readFile(path.join(fixture.root, 'collectionList.json'))), collectionList)
  assert.deepEqual((await fs.promises.readdir(fixture.backupDir)).sort(), ['collectionList.json', 'database.sqlite', 'metadata.sqlite'])
})

test('database commit failure leaves untouched metadata alone when dedupe only changes Manga', async t => {
  const fixture = await fixtureFor(t, [{ id: 'keep' }, { id: 'remove' }])
  const keeper = await fixture.Manga.findByPk('keep')
  await fixture.Manga.update({ metadataKey: keeper.metadataKey }, { where: { id: 'remove' } })
  await fixture.Metadata.sequelize.query("CREATE TRIGGER untouched_metadata BEFORE DELETE ON Metadata BEGIN SELECT RAISE(ABORT, 'UNTOUCHED_METADATA'); END")
  const createTransaction = fixture.Manga.sequelize.transaction.bind(fixture.Manga.sequelize)
  t.mock.method(fixture.Manga.sequelize, 'transaction', async (...args) => {
    const transaction = await createTransaction(...args)
    transaction.commit = async () => { throw new Error('MANGA_COMMIT_FAILED') }
    return transaction
  })
  const options = await dedupeOptions(fixture)
  const removedFilepath = options.dedupeReport.groups[0].items.find(item => item.id === 'remove').filepath
  await assert.rejects(executeApprovedDuplicates(options), /MANGA_COMMIT_FAILED/)
  assert.equal(await fixture.Manga.count(), 2)
  assert.ok(await fixture.Metadata.findByPk(keeper.metadataKey))
  assert.ok(fs.existsSync(removedFilepath))
  assert.deepEqual(await fs.promises.readdir(fixture.backupDir), ['database.sqlite'])
})

test('dedupe with no approved actions creates no backup', async t => {
  const fixture = await fixtureFor(t, [{ id: 'keep' }, { id: 'remove' }])
  const options = await dedupeOptions(fixture)
  await assert.rejects(executeApprovedDuplicates({ ...options, dedupeReview: { reportId: 'dedupe:backup', selections: {} } }), /NO_APPROVED_ACTIONS/)
  assert.equal(fs.existsSync(fixture.backupDir), false)
})
