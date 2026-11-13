const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { AuditReportRepository } = require('../modules/audit/report_repository.js')
const { serializeAuditPaths, hydrateAuditPaths } = require('../modules/audit/path_serialization.js')
const { createFixture, scan } = require('./fixtures/dedupe-fixture.cjs')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
const { executeApprovedDuplicates } = require('../modules/audit/dedupe_action_executor.js')
const { makeAnomaly } = require('../modules/audit/anomaly_analyzer.js')

test('untracked file anomalies retain their null book identity after report reopening', async t => {
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'audit-untracked-identity-'))
  t.after(() => fs.promises.rm(storePath, { recursive: true, force: true }))
  const oldLibrary = path.join(storePath, 'old-library')
  const repository = new AuditReportRepository(storePath, () => ({ library: oldLibrary, libraryKey: 'default' }))
  await repository.initialize()
  const anomaly = makeAnomaly('library-file-untracked', 'high', {
    filepath: path.join(oldLibrary, 'untracked.cbz'), relativePath: 'untracked.cbz', libraryKey: 'default'
  })
  assert.equal(anomaly.bookId, null)
  const jobId = 'untracked'
  const reportPath = path.join(await repository.createJob('anomaly', jobId), 'report.json')
  await repository.writeReport(reportPath, {
    schemaVersion: 4, reportType: 'anomaly', reportId: `anomaly:${jobId}`, jobId, anomalies: [anomaly]
  })
  await repository.saveChannelState('anomaly', await repository.activateReport('anomaly', jobId, reportPath))
  const storedAnomaly = JSON.parse(await fs.promises.readFile(reportPath, 'utf8')).anomalies[0]
  assert.equal(storedAnomaly.bookId, null)
  assert.equal(storedAnomaly.id, anomaly.id)
  assert.equal(storedAnomaly.libraryKey, 'default')
  assert.equal(storedAnomaly.relativePath, 'untracked.cbz')
  assert.equal(storedAnomaly.filepath, undefined)
  const newLibrary = path.join(storePath, 'new-library')
  const reopened = new AuditReportRepository(storePath, () => ({ library: newLibrary, libraryKey: 'default' }))
  const report = await reopened.getReport('anomaly', await reopened.loadChannelState('anomaly'))
  assert.equal(report.anomalies[0].bookId, null)
  assert.equal(report.anomalies[0].id, anomaly.id)
  assert.equal(report.anomalies[0].filepath, path.join(newLibrary, 'untracked.cbz'))
})

test('audit report, review, channel and execution references follow relocated roots', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'audit-portable-paths-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const oldStore = path.join(root, 'old-store')
  const oldLibrary = path.join(root, 'old-library')
  const oldContext = { storePath: oldStore, library: oldLibrary, libraryKey: 'default' }
  const repository = new AuditReportRepository(oldStore, () => oldContext)
  await repository.initialize()
  const jobDir = await repository.createJob('anomaly', 'portable')
  const filepath = path.join(oldLibrary, 'author', 'book.cbz')
  const reportPath = path.join(jobDir, 'report.json')
  const report = { reportType: 'anomaly', reportId: 'anomaly:portable', jobId: 'portable', schemaVersion: 4,
    anomalies: [{ id: 'anomaly', bookId: 'book', filepath, action: { type: 'repair-local-scan', bookId: 'book', filepath },
      evidence: { coverPath: path.join(oldStore, 'cover', 'book.webp'), entryPath: 'nested/001.jpg' } }] }
  await repository.writeReport(reportPath, report)
  const activated = await repository.activateReport('anomaly', 'portable', reportPath)
  const state = await repository.saveChannelState('anomaly', { ...activated, currentItem: { id: 'book', filepath } })
  await repository.saveReview('anomaly', state, { actionIds: ['anomaly'], manualActions: { anomaly: { bookId: 'book', filepath } } })
  const storedReport = JSON.parse(await fs.promises.readFile(reportPath, 'utf8'))
  assert.equal(storedReport.anomalies[0].filepath, undefined)
  assert.equal(storedReport.anomalies[0].relativePath, 'author/book.cbz')
  assert.equal(storedReport.anomalies[0].evidence.coverPath, 'cover/book.webp')
  const storedState = JSON.parse(await fs.promises.readFile(repository.getChannelStatePath('anomaly'), 'utf8'))
  assert.equal(storedState.latestReportPath, 'audit/jobs/anomaly/portable/report.json')
  assert.equal(storedState.currentItem.filepath, undefined)
  const newStore = path.join(root, 'new-store')
  const newLibrary = path.join(root, 'new-library')
  await fs.promises.cp(oldStore, newStore, { recursive: true })
  const current = new AuditReportRepository(newStore, () => ({ library: newLibrary, libraryKey: 'default' }))
  await current.initialize()
  const reopenedState = await current.loadChannelState('anomaly')
  const reopened = await current.getReport('anomaly', reopenedState)
  assert.equal(reopenedState.latestReportPath, path.join(newStore, 'audit/jobs/anomaly/portable/report.json'))
  assert.equal(reopened.anomalies[0].filepath, path.join(newLibrary, 'author/book.cbz'))
  assert.equal(reopened.anomalies[0].bookId, 'book')
  assert.equal(reopened.anomalies[0].action.filepath, path.join(newLibrary, 'author/book.cbz'))
  assert.equal(reopened.anomalies[0].action.bookId, 'book')
  assert.equal(reopened.anomalies[0].evidence.coverPath, path.join(newStore, 'cover/book.webp'))
  assert.equal(reopened.anomalies[0].evidence.entryPath, 'nested/001.jpg')
  assert.equal((await current.getReview('anomaly', reopenedState)).manualActions.anomaly.filepath, path.join(newLibrary, 'author/book.cbz'))
})

test('execution snapshots retain quarantine root configuration and relative physical targets', () => {
  const context = { storePath: '/data', library: '/library', libraryKey: 'default', quarantineRoot: '/review' }
  const stored = serializeAuditPaths({ review: { quarantineRoot: '/review' }, movedFiles: [{ bookId: 'book', source: '/library/book.cbz', target: '/review/run/book_2.cbz' }],
    backupDir: '/data/audit/backups/run', statePath: '/data/audit/executions/run/dedupe-state.json' }, context)
  assert.deepEqual(stored.movedFiles[0], { bookId: 'book', libraryKey: 'default', relativePath: 'book.cbz', relativeTarget: 'run/book_2.cbz' })
  assert.equal(stored.review.quarantineRoot, '/review')
  const runtime = hydrateAuditPaths(stored, { ...context, storePath: '/new-data', library: '/new-library', quarantineRoot: '/new-review' })
  assert.equal(runtime.movedFiles[0].source, '/new-library/book.cbz')
  assert.equal(runtime.movedFiles[0].target, '/new-review/run/book_2.cbz')
  assert.equal(runtime.backupDir, '/new-data/audit/backups/run')
})

test('canonical audit readers require migration of persisted absolute book paths', () => {
  assert.throws(() => hydrateAuditPaths({ bookId: 'book', filepath: '/old-library/book.cbz' }, {
    library: '/library', storePath: '/data'
  }), /AUDIT_PATH_MIGRATION_REQUIRED/)
  assert.throws(() => hydrateAuditPaths({ type: 'quarantine', source: '/old-library/book.cbz', target: '/old-review/run/book.cbz' }, {
    library: '/library', storePath: '/data', quarantineRoot: '/review'
  }), /AUDIT_PATH_MIGRATION_REQUIRED/)
})

test('a scanned dedupe report reopens and executes after moving store and library', async t => {
  const fixture = await createFixture([{ id: 'keep' }, { id: 'remove' }])
  t.after(fixture.cleanup)
  const movedRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'audit-execute-relocated-'))
  let Manga
  let Metadata
  t.after(async () => {
    await Promise.all([Manga?.sequelize.close(), Metadata?.sequelize.close()].filter(Boolean))
    await fs.promises.rm(movedRoot, { recursive: true, force: true })
  })
  const report = await scan(fixture, {}, 'portable-dedupe')
  const group = report.groups[0]
  const quarantineRoot = path.join(movedRoot, 'chosen-quarantine')
  const original = new AuditReportRepository(fixture.root, () => ({ library: fixture.library }))
  await original.initialize()
  const reportPath = path.join(original.getJobDir('dedupe', report.jobId), 'report.json')
  const originalState = await original.saveChannelState('dedupe', await original.activateReport('dedupe', report.jobId, reportPath))
  await original.saveReview('dedupe', originalState, { quarantineRoot, decisions: {
    [group.id]: { disposition: 'duplicate', evidenceRevision: group.evidenceRevision, selectionMode: 'checkbox', keepIds: ['keep'] }
  } })
  const storePath = path.join(movedRoot, 'data')
  const library = path.join(movedRoot, 'books')
  await fs.promises.mkdir(storePath)
  await fs.promises.cp(fixture.auditStorePath, path.join(storePath, 'audit'), { recursive: true })
  await fs.promises.cp(fixture.library, library, { recursive: true })
  await fs.promises.copyFile(fixture.databasePath, path.join(storePath, 'database.sqlite'))
  await fs.promises.copyFile(fixture.metadataPath, path.join(storePath, 'metadata.sqlite'))
  Manga = prepareMangaModel(path.join(storePath, 'database.sqlite'))
  Metadata = prepareMetadataModel(path.join(storePath, 'metadata.sqlite'))
  Manga.setPathContext({ libraryRoot: library, storePath })
  const repository = new AuditReportRepository(storePath, () => ({ library }))
  await repository.initialize()
  const state = await repository.loadChannelState('dedupe')
  const currentReport = await repository.getReport('dedupe', state)
  const review = await repository.getReview('dedupe', state)
  assert.equal(review.quarantineRoot, quarantineRoot)
  assert.equal((await repository.getDedupeEvidence(currentReport.groups[0].items[0])).filepath.startsWith(library), true)
  const executionId = 'relocated-execution'
  const executionDir = await repository.createJob('execution', executionId)
  const result = await executeApprovedDuplicates({ dedupeReport: currentReport, dedupeReview: review,
    library, Manga, Metadata, databasePath: path.join(storePath, 'database.sqlite'), metadataPath: path.join(storePath, 'metadata.sqlite'),
    auditStorePath: path.join(storePath, 'audit'), executionId, executionDir, collectionList: [], rendererState: {}, saveCollectionList: async () => {} })
  assert.equal(result.movedCount, 1)
  assert.equal(await Manga.count(), 1)
  assert.equal(fs.existsSync(path.join(quarantineRoot, executionId, 'remove.zip')), true)
  assert.equal(fs.existsSync(path.join(library, 'keep.zip')), true)
  const persisted = JSON.parse(await fs.promises.readFile(result.statePath, 'utf8'))
  assert.equal(persisted.before.mangas.every(book => !book.filepath && book.libraryKey === 'default' && book.relativePath), true)
  assert.equal(typeof persisted.before.metadata[0].createdAt, 'string')
  assert.equal(persisted.movedFiles[0].relativeTarget, 'relocated-execution/remove.zip')
  assert.equal(persisted.movedFiles[0].source, undefined)
  assert.equal(persisted.movedFiles[0].target, undefined)
  const log = await repository.getExecutionActionLog(executionId)
  assert.equal(log.find(item => item.status === 'file-verified').target, path.join(quarantineRoot, executionId, 'remove.zip'))
})
