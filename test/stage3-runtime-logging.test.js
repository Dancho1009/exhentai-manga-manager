const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { ValidationError } = require('sequelize')
const { createLibraryApplication } = require('../modules/library_application.js')
const { createMetadataApplication } = require('../modules/metadata_application.js')
const { createAppService } = require('../modules/app_service.js')
const { createTaskRegistry } = require('../modules/task_registry.js')
const { createServer } = require('../server/index.js')

const captureLogger = () => {
  const entries = []
  return {
    entries,
    debug: (...args) => entries.push({ level: 'debug', args }),
    info: (...args) => entries.push({ level: 'info', args }),
    warn: (...args) => entries.push({ level: 'warn', args }),
    error: (...args) => entries.push({ level: 'error', args })
  }
}

const events = logger => logger.entries.map(({ args }) => args[1])

test('library scan records lifecycle and finishes its runtime task with scan counters', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-library-'))
  const bookPath = path.join(root, 'book-one')
  await fs.mkdir(bookPath)
  await fs.writeFile(path.join(bookPath, '01.png'), 'fixture')
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const row = { id: 'book-1', filepath: bookPath, type: 'folder', mtime: null, bundleSize: 0 }
  const logger = captureLogger()
  const taskRegistry = createTaskRegistry({ broadcastIntervalMs: 10 })
  const app = createLibraryApplication({
    runtime: {
      libraryKey: 'fixture',
      paths: { libraryPath: root, storePath: root, tempPath: path.join(root, 'tmp'), coverPath: path.join(root, 'cover'), viewerPath: path.join(root, 'viewer'), sevenZipPath: 'missing-7z' },
      capabilities: { canMutateLibrary: true }
    },
    Manga: { findAll: async () => [row], destroy: async () => {} },
    getMetadata: () => ({ findAll: async () => [] }),
    getSetting: () => ({ library: root, scanConcurrency: 1 }),
    books: { getEffectiveBooks: async () => [row], invalidateTagCatalog: () => {} },
    coordinator: { runMutation: (_name, task) => task() },
    logger,
    taskRegistry
  })

  await app.load({ scan: true, mode: 'quick' })

  assert.deepEqual(events(logger).filter(value => value.startsWith('scan.')), [
    'scan.start', 'scan.discovered', 'scan.progress', 'scan.finish'
  ])
  const finish = logger.entries.find(entry => entry.args[1] === 'scan.finish')
  assert.deepEqual(finish.args[2], '扫描完成')
  assert.equal(finish.args[3].details.added, 0)
  assert.equal(finish.args[3].details.updated, 0)
  assert.equal(finish.args[3].details.moved, 0)
  assert.equal(finish.args[3].details.removed, 0)
  assert.equal(finish.args[3].details.failed, 0)
  assert.equal(taskRegistry.snapshot().tasks.length, 0)
})

test('library scan records a moved registered book without counting it as a failure', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-library-moved-'))
  const newPath = path.join(root, 'new-location')
  await fs.mkdir(newPath)
  await fs.writeFile(path.join(newPath, '01.png'), 'fixture')
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const row = { id: 'book-1', filepath: path.join(root, 'old-location'), type: 'folder', exist: false }
  const updates = []
  const logger = captureLogger()
  const app = createLibraryApplication({
    runtime: {
      libraryKey: 'fixture',
      paths: { libraryPath: root, storePath: root, tempPath: path.join(root, 'tmp'), coverPath: path.join(root, 'cover'), viewerPath: path.join(root, 'viewer'), sevenZipPath: 'missing-7z' },
      capabilities: { canMutateLibrary: true }
    },
    Manga: {
      sequelize: { transaction: task => task({}) },
      findAll: async () => [row],
      findAndCountAll: async () => ({ count: 1, rows: [row] }),
      update: async (values, options) => updates.push({ values, options }),
      destroy: async () => {}
    },
    getMetadata: () => ({ findAll: async () => [] }),
    getSetting: () => ({ library: root, scanConcurrency: 1 }),
    books: { getEffectiveBooks: async () => [row], invalidateTagCatalog: () => {} },
    coordinator: { runMutation: (_name, task) => task() },
    logger,
    taskRegistry: createTaskRegistry({ broadcastIntervalMs: 10 })
  })

  await app.load({ scan: true, mode: 'deep' })

  const finish = logger.entries.find(entry => entry.args[1] === 'scan.finish')
  assert.equal(finish.args[3].details.moved, 1)
  assert.equal(finish.args[3].details.failed, 0)
  assert.equal(logger.entries.some(entry => entry.args[1] === 'scan.item_failed'), false)
  assert.equal(updates[0].values.relativePath, 'new-location')
})

test('library scan counts only persisted additions, updates, and moves', async t => {
  for (const counter of ['added', 'updated', 'moved']) {
    for (const failWrite of [true, false]) {
      await t.test(`${counter}: database write ${failWrite ? 'fails' : 'succeeds'}`, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-scan-write-'))
        t.after(() => fs.rm(root, { recursive: true, force: true }))
        const libraryPath = path.join(root, 'library')
        const bookPath = path.join(libraryPath, 'book-one')
        const tempPath = path.join(root, 'tmp')
        const coverPath = path.join(root, 'cover')
        await Promise.all([bookPath, tempPath, coverPath].map(dir => fs.mkdir(dir, { recursive: true })))
        await require('sharp')({ create: { width: 1, height: 1, channels: 3, background: '#ffffff' } })
          .png().toFile(path.join(bookPath, '01.png'))
        const row = { id: 'book-1', filepath: counter === 'moved' ? path.join(libraryPath, 'old-location') : bookPath, type: 'folder', mtime: null }
        const rows = counter === 'added' ? [] : [row]
        const write = async () => {
          if (failWrite) throw Object.assign(new ValidationError('fixture database write failed'), { code: 'FIXTURE_DB_WRITE_FAILED' })
        }
        const logger = captureLogger()
        const taskRegistry = createTaskRegistry({ broadcastIntervalMs: 10 })
        const finishTask = t.mock.method(taskRegistry, 'finish')
        const app = createLibraryApplication({
          runtime: {
            libraryKey: 'fixture',
            paths: { libraryPath, storePath: root, tempPath, coverPath, viewerPath: path.join(root, 'viewer'), sevenZipPath: 'missing-7z' },
            capabilities: { canMutateLibrary: true }
          },
          Manga: {
            sequelize: { transaction: task => task({}) },
            findAll: async () => rows,
            findAndCountAll: async () => ({ count: rows.length, rows }),
            update: write,
            create: write,
            destroy: async () => assert.fail('a discovered book must keep its registration')
          },
          getMetadata: () => ({ findAll: async () => [] }),
          getSetting: () => ({ library: libraryPath, scanConcurrency: 1 }),
          books: { getEffectiveBooks: async () => rows, invalidateTagCatalog: () => {} },
          coordinator: { runMutation: (_name, task) => task() },
          logger,
          taskRegistry
        })

        await app.load({ scan: true, mode: 'deep' })

        const finish = logger.entries.find(entry => entry.args[1] === 'scan.finish')
        const expected = { added: 0, updated: 0, moved: 0, removed: 0, failed: failWrite ? 1 : 0 }
        expected[counter] = failWrite ? 0 : 1
        assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, finish.args[3].details[key]])), expected)
        assert.deepEqual(finish.args[3].progress, { phase: 'completed', completed: 1, total: 1 })
        assert.equal(logger.entries.filter(entry => entry.args[1] === 'scan.item_failed').length, failWrite ? 1 : 0)
        if (failWrite) assert.equal(logger.entries.find(entry => entry.args[1] === 'scan.item_failed').args[3].details.errorCode, 'FIXTURE_DB_WRITE_FAILED')
        assert.equal(finishTask.mock.callCount(), 1)
        for (const [key, value] of Object.entries(expected)) assert.equal(finishTask.mock.calls[0].result[key], value)
        assert.equal(taskRegistry.snapshot().tasks.length, 0)
      })
    }
  }
})

test('metadata requests record retry, finish, and failure-safe fields without request content', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-metadata-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = captureLogger()
  let attempts = 0
  const app = createMetadataApplication({
    getSetting: () => ({ proxy: '' }),
    storePath,
    logger,
    fetchImpl: async () => {
      attempts += 1
      return attempts === 1
        ? { ok: false, status: 503, text: async () => '' }
        : { ok: true, status: 200, text: async () => 'page-result' }
    }
  })

  assert.equal(await app.getPage({ url: 'https://e-hentai.org/g/1/secret-token/' }), 'page-result')
  assert.deepEqual(events(logger), ['fetch.start', 'fetch.retry', 'fetch.finish'])
  assert.equal(logger.entries[1].args[3].details.attempt, 2)
  assert.equal(logger.entries[2].args[3].details.retryCount, 1)
  assert.doesNotMatch(JSON.stringify(logger.entries), /secret-token/)
})

test('metadata batch uses TaskRegistry while returning per-item results', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-metadata-batch-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = captureLogger()
  const taskRegistry = createTaskRegistry({ broadcastIntervalMs: 10 })
  const app = createMetadataApplication({
    getSetting: () => ({ proxy: '' }),
    storePath,
    logger,
    taskRegistry,
    getEhviewerData: async request => ({ gid: '1', token: request.filepath }),
    fetchImpl: async url => ({ ok: true, status: 200, text: async () => url.includes('one') ? 'one' : 'two' })
  })

  const result = await app.refreshBatch([
    { operation: 'getPage', request: { url: 'https://github.com/one' } },
    { operation: 'getPage', request: { url: 'https://github.com/two' } },
    { operation: 'getEhviewerData', request: { filepath: 'marker-path' } }
  ])

  assert.equal(result.status, 'completed')
  assert.deepEqual(result.results.map(item => item.value), ['one', 'two', { gid: '1', token: 'marker-path' }])
  assert.equal(taskRegistry.snapshot().tasks.length, 0)
  assert.ok(logger.entries.some(entry => entry.args[1] === 'batch.start'))
  assert.ok(logger.entries.some(entry => entry.args[1] === 'batch.finish'))
})

test('page recovery batch reports actual outcomes in its summary and terminal task', async t => {
  const scenarios = [
    { name: 'all failed', outcomes: ['failed', 'failed'], counts: { completedCount: 0, failedCount: 2, skippedCount: 0, awaitingCount: 0 }, appliedCount: 0, level: 'error', status: 'failed', phase: 'failed' },
    { name: 'book notification fails without duplicating the result', outcomes: ['failed'], failNotification: true, counts: { completedCount: 0, failedCount: 1, skippedCount: 0, awaitingCount: 0 }, appliedCount: 0, level: 'error', status: 'failed', phase: 'failed' },
    { name: 'mixed outcomes', outcomes: ['completed', 'failed', 'skipped', 'awaiting-confirmation'], counts: { completedCount: 1, failedCount: 1, skippedCount: 1, awaitingCount: 1 }, appliedCount: 2, level: 'warn', status: 'completed', phase: 'partial' },
    { name: 'all completed', outcomes: ['completed', 'completed'], counts: { completedCount: 2, failedCount: 0, skippedCount: 0, awaitingCount: 0 }, appliedCount: 2, level: 'info', status: 'completed', phase: 'completed' },
    { name: 'all skipped', outcomes: ['skipped', 'skipped'], counts: { completedCount: 0, failedCount: 0, skippedCount: 2, awaitingCount: 0 }, appliedCount: 0, level: 'warn', status: 'completed', phase: 'partial' },
    { name: 'all awaiting confirmation', outcomes: ['awaiting-confirmation', 'awaiting-confirmation'], counts: { completedCount: 0, failedCount: 0, skippedCount: 0, awaitingCount: 2 }, appliedCount: 2, level: 'warn', status: 'completed', phase: 'partial' }
  ]
  for (const scenario of scenarios) {
    await t.test(scenario.name, async t => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-recovery-outcomes-'))
      t.after(() => fs.rm(root, { recursive: true, force: true }))
      await fs.mkdir(path.join(root, 'audit'))
      const anomalyIds = scenario.outcomes.map((_outcome, index) => `anomaly-${index}`)
      const sessions = new Map(anomalyIds.map((anomalyId, index) => [anomalyId, {
        recoveryId: anomalyId,
        anomalyId,
        bookId: anomalyId,
        filepath: root,
        bookType: 'folder',
        status: 'awaiting-confirmation',
        batchWriteBackSupported: true,
        candidates: [{ id: 'candidate-1', status: 'downloaded' }],
        remainingMissingPages: scenario.outcomes[index] === 'awaiting-confirmation' ? [2] : []
      }]))
      const logger = captureLogger()
      const taskRegistry = createTaskRegistry({ broadcastIntervalMs: 10 })
      const finishTask = t.mock.method(taskRegistry, 'finish')
      let staleCalls = 0
      let invalidationCalls = 0
      let libraryChangedCalls = 0
      const service = createAppService({
        runtime: {
          paths: { storePath: root, databasePath: path.join(root, 'unused.sqlite'), metadataPath: path.join(root, 'unused-metadata.sqlite'), libraryPath: root, tempPath: path.join(root, 'tmp'), auditPath: path.join(root, 'audit'), sevenZipPath: 'missing-7z' },
          capabilities: { canMutateLibrary: true },
          ensureDirectories: async () => {}
        },
        setting: { library: root },
        Manga: { update: async () => {} },
        getMetadata: () => ({}),
        getDatabaseReady: async () => {},
        auditWorkspaceManager: {
          getReport: async () => ({ reportId: 'report-1' }),
          markAnomaliesResolved: async () => {},
          markReportsStale: async () => { staleCalls += 1 }
        },
        pageRecoveryManager: {
          listLatestSessionSummaries: async () => anomalyIds
            .filter((_id, index) => scenario.outcomes[index] !== 'skipped')
            .map(anomalyId => ({ anomalyId, recoveryId: anomalyId })),
          getLatestSession: async ({ anomalyId }) => sessions.get(anomalyId),
          apply: async ({ recoveryId }) => {
            if (scenario.outcomes[anomalyIds.indexOf(recoveryId)] === 'failed' && !scenario.failNotification) throw new Error('FIXTURE_RECOVERY_FAILED')
            return { session: sessions.get(recoveryId), health: { pageCount: 1 } }
          }
        },
        onBookChanged: async () => {
          if (scenario.failNotification) throw new Error('FIXTURE_NOTIFICATION_FAILED')
        },
        dedupeReviewService: {},
        bookDetailService: { invalidateTagCatalog: () => { invalidationCalls += 1 } },
        onLibraryChanged: async () => { libraryChangedCalls += 1 },
        logger,
        taskRegistry
      })

      const result = await service.pageRecovery.applyBatch({ reportId: 'report-1', anomalyIds: [...anomalyIds, anomalyIds[0], '  ', null] })

      assert.deepEqual(result.results.map(item => item.status), scenario.outcomes)
      assert.equal(result.status, scenario.status)
      assert.equal(result.appliedCount, scenario.appliedCount)
      assert.equal(staleCalls, scenario.appliedCount ? 1 : 0)
      assert.equal(invalidationCalls, scenario.appliedCount ? 1 : 0)
      assert.equal(libraryChangedCalls, scenario.appliedCount ? 1 : 0)
      for (const [key, value] of Object.entries(scenario.counts)) assert.equal(result[key], value)
      const terminal = logger.entries.filter(entry => /page-recovery\.apply-batch\.(finish|failed)$/.test(entry.args[1]))
      assert.equal(terminal.length, 1)
      assert.equal(terminal[0].level, scenario.level)
      assert.equal(terminal[0].args[1], `page-recovery.apply-batch.${scenario.status === 'failed' ? 'failed' : 'finish'}`)
      const { operationId, progress, details } = terminal[0].args[3]
      assert.equal(operationId, logger.entries[0].args[3].operationId)
      assert.deepEqual(progress, { phase: scenario.phase, completed: anomalyIds.length, total: anomalyIds.length })
      assert.equal(details.total, anomalyIds.length)
      for (const [key, value] of Object.entries(scenario.counts)) assert.equal(details[key], value)
      assert.equal(finishTask.mock.callCount(), 1)
      const finished = finishTask.mock.calls[0].result
      assert.equal(finished.status, scenario.status)
      assert.equal(finished.phase, scenario.phase)
      assert.equal(finished.completed, anomalyIds.length)
      assert.equal(finished.total, anomalyIds.length)
      assert.equal(finished.current, null)
      for (const [key, value] of Object.entries(scenario.counts)) assert.equal(finished[key], value)
      assert.equal(taskRegistry.snapshot().tasks.length, 0)
    })
  }
})

test('page recovery and reader failures have lifecycle logs', async t => {
  const logger = captureLogger()
  const taskRegistry = createTaskRegistry({ broadcastIntervalMs: 10 })
  const finishTask = t.mock.method(taskRegistry, 'finish')
  const runtime = {
    paths: { storePath: '/data', databasePath: '/data/database.sqlite', metadataPath: '/data/metadata.sqlite', libraryPath: '/library', tempPath: '/tmp', auditPath: '/data/audit', sevenZipPath: 'missing-7z' },
    capabilities: { canMutateLibrary: true },
    ensureDirectories: async () => {}
  }
  const service = createAppService({
    runtime,
    setting: { library: '/library' },
    Manga: {},
    getMetadata: () => ({}),
    getDatabaseReady: async () => {},
    auditWorkspaceManager: { getReport: async () => ({ reportId: 'report-1' }) },
    pageRecoveryManager: { fetchSelectedPages: async () => { throw Object.assign(new Error('PAGE_RECOVERY_FAILED'), { code: 'PAGE_RECOVERY_FAILED' }) } },
    dedupeReviewService: {},
    bookDetailService: { invalidateTagCatalog: () => {} },
    logger,
    taskRegistry
  })

  await assert.rejects(service.pageRecovery.fetch({ reportId: 'report-1', anomalyId: 'anomaly-1', pageNumbers: [1] }), /PAGE_RECOVERY_FAILED/)
  assert.deepEqual(events(logger).filter(value => value.startsWith('page-recovery.fetch.')), ['page-recovery.fetch.start', 'page-recovery.fetch.failed'])
  assert.equal(finishTask.mock.callCount(), 1)
  assert.equal(finishTask.mock.calls[0].result.status, 'failed')
  assert.equal(finishTask.mock.calls[0].result.errorCode, 'PAGE_RECOVERY_FAILED')
  assert.equal(taskRegistry.snapshot().tasks.length, 0)

  const readerLogger = captureLogger()
  const library = createLibraryApplication({
    runtime: { paths: { libraryPath: '/library', storePath: '/data', tempPath: '/tmp', coverPath: '/cover', viewerPath: '/viewer', sevenZipPath: 'missing-7z' }, capabilities: { canMutateLibrary: true } },
    Manga: {}, getMetadata: () => ({}), getSetting: () => ({ library: '/library' }),
    books: { getEffectiveBookById: async () => null, invalidateTagCatalog: () => {} },
    logger: readerLogger
  })
  await assert.rejects(library.reader({ bookId: 'missing-book' }), /BOOK_NOT_FOUND/)
  assert.deepEqual(events(readerLogger).filter(value => value.startsWith('open.')), ['open.start', 'open.failed'])
})

test('page recovery failure result keeps failed status and does not report successful 1/1 progress', async t => {
  const logger = captureLogger()
  const taskRegistry = createTaskRegistry({ broadcastIntervalMs: 10 })
  const finishTask = t.mock.method(taskRegistry, 'finish')
  const service = createAppService({
    runtime: {
      paths: { storePath: '/data', databasePath: '/data/database.sqlite', metadataPath: '/data/metadata.sqlite', libraryPath: '/library', tempPath: '/tmp', auditPath: '/data/audit', sevenZipPath: 'missing-7z' },
      capabilities: { canMutateLibrary: true },
      ensureDirectories: async () => {}
    },
    setting: { library: '/library' },
    Manga: {},
    getMetadata: () => ({}),
    getDatabaseReady: async () => {},
    auditWorkspaceManager: { getReport: async () => ({ reportId: 'report-1' }) },
    pageRecoveryManager: {
      fetchSelectedPages: async () => ({ status: 'failed', session: null, error: { code: 'PAGE_RECOVERY_FAILED', message: 'fixture failed' } })
    },
    dedupeReviewService: {},
    bookDetailService: { invalidateTagCatalog: () => {} },
    logger,
    taskRegistry
  })

  const result = await service.pageRecovery.fetch({ reportId: 'report-1', anomalyId: 'anomaly-1', pageNumbers: [1] })

  assert.equal(result.status, 'failed')
  assert.equal(finishTask.mock.calls[0].result.status, 'failed')
  assert.equal(finishTask.mock.calls[0].result.completed, 0)
  assert.equal(finishTask.mock.calls[0].result.total, 1)
  assert.equal(finishTask.mock.calls[0].result.failedCount, 1)
  assert.equal(logger.entries.at(-1).args[1], 'page-recovery.fetch.failed')
})

test('page recovery fetch cancellation returns its partial session and closes the task', async t => {
  const logger = captureLogger()
  const taskRegistry = createTaskRegistry({ broadcastIntervalMs: 10 })
  const service = createAppService({
    runtime: {
      paths: { storePath: '/data', databasePath: '/data/database.sqlite', metadataPath: '/data/metadata.sqlite', libraryPath: '/library', tempPath: '/tmp', auditPath: '/data/audit', sevenZipPath: 'missing-7z' },
      capabilities: { canMutateLibrary: true },
      ensureDirectories: async () => {}
    },
    setting: { library: '/library' },
    Manga: {},
    getMetadata: () => ({}),
    getDatabaseReady: async () => {},
    auditWorkspaceManager: { getReport: async () => ({ reportId: 'report-1' }) },
    pageRecoveryManager: {
      fetchSelectedPages: async (_request, control) => {
        control.onProgress({ phase: 'download', completed: 1, total: 2, cancellable: true })
        while (!control.shouldStop()) await new Promise(resolve => setTimeout(resolve, 1))
        return { status: 'cancelled', session: { status: 'awaiting-confirmation', candidates: [{ id: 'candidate-1' }] } }
      }
    },
    dedupeReviewService: {},
    bookDetailService: { invalidateTagCatalog: () => {} },
    logger,
    taskRegistry
  })

  const pending = service.pageRecovery.fetch({ reportId: 'report-1', anomalyId: 'anomaly-1', pageNumbers: [1, 2] })
  while (!taskRegistry.snapshot().tasks.length) await new Promise(resolve => setTimeout(resolve, 1))
  const operationId = taskRegistry.snapshot().tasks[0].operationId
  assert.deepEqual(taskRegistry.requestCancel(operationId), { status: 'cancelling' })
  const result = await pending
  assert.equal(result.status, 'cancelled')
  assert.equal(result.session.status, 'awaiting-confirmation')
  assert.deepEqual(logger.entries.filter(entry => entry.args[1].startsWith('page-recovery.fetch.')).map(entry => entry.args[1]), [
    'page-recovery.fetch.start', 'page-recovery.fetch.cancelled'
  ])
  assert.equal(taskRegistry.snapshot().tasks.length, 0)
})

test('page recovery batch writeback stops before the next book after the current book finishes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-recovery-cancel-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(path.join(root, 'audit'))
  const anomalyIds = ['anomaly-1', 'anomaly-2', 'anomaly-3']
  const sessions = new Map(anomalyIds.map(anomalyId => [anomalyId, {
    recoveryId: anomalyId, anomalyId, bookId: anomalyId, filepath: root, bookType: 'folder', status: 'awaiting-confirmation',
    batchWriteBackSupported: true, candidates: [{ id: `${anomalyId}:candidate`, status: 'downloaded' }]
  }]))
  let firstApplyStarted
  const firstApply = new Promise(resolve => { firstApplyStarted = resolve })
  let releaseFirstApply
  const firstApplyRelease = new Promise(resolve => { releaseFirstApply = resolve })
  const appliedIds = []
  const logger = captureLogger()
  const taskRegistry = createTaskRegistry({ broadcastIntervalMs: 10 })
  const service = createAppService({
    runtime: {
      paths: { storePath: root, databasePath: path.join(root, 'database.sqlite'), metadataPath: path.join(root, 'metadata.sqlite'), libraryPath: root, tempPath: path.join(root, 'tmp'), auditPath: path.join(root, 'audit'), sevenZipPath: 'missing-7z' },
      capabilities: { canMutateLibrary: true },
      ensureDirectories: async () => {}
    },
    setting: { library: root },
    Manga: { update: async () => {} },
    getMetadata: () => ({}),
    getDatabaseReady: async () => {},
    auditWorkspaceManager: {
      getReport: async () => ({ reportId: 'report-1' }),
      markAnomaliesResolved: async () => {},
      markReportsStale: async () => {}
    },
    pageRecoveryManager: {
      listLatestSessionSummaries: async () => anomalyIds.map(anomalyId => ({ anomalyId, recoveryId: anomalyId })),
      getLatestSession: async ({ anomalyId }) => sessions.get(anomalyId),
      apply: async ({ recoveryId }) => {
        appliedIds.push(recoveryId)
        if (recoveryId === 'anomaly-1') {
          firstApplyStarted()
          await firstApplyRelease
        }
        return { session: sessions.get(recoveryId), health: { pageCount: 1 } }
      }
    },
    onBookChanged: async () => {},
    onLibraryChanged: async () => {},
    libraryTaskCoordinator: { runMutation: (_name, operation) => operation() },
    dedupeReviewService: {},
    bookDetailService: { invalidateTagCatalog: () => {} },
    logger,
    taskRegistry
  })

  const pending = service.pageRecovery.applyBatch({ reportId: 'report-1', anomalyIds })
  await firstApply
  const operationId = taskRegistry.snapshot().tasks[0].operationId
  assert.deepEqual(taskRegistry.requestCancel(operationId), { status: 'cancelling' })
  releaseFirstApply()
  const result = await pending
  assert.equal(result.status, 'cancelled')
  assert.deepEqual(appliedIds, ['anomaly-1'])
  assert.deepEqual(result.results.map(item => item.anomalyId), ['anomaly-1'])
  assert.equal(result.completedCount, 1)
  assert.equal(taskRegistry.snapshot().tasks.length, 0)
})

test('HTTP request logs use route and status fields while omitting query and body secrets', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-http-'))
  const instance = createServer({ storePath, logLevel: 'debug', staticRoot: path.join(storePath, 'missing-dist') })
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.rm(storePath, { recursive: true, force: true })
  })
  await instance.runtime.ready
  const base = `http://127.0.0.1:${server.address().port}`

  assert.equal((await fetch(`${base}/api/v1/books?oauth=body-secret`)).status, 200)
  assert.equal((await fetch(`${base}/api/v1/ai/discover?token=query-secret`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'body-secret' })
  })).status, 409)
  assert.equal((await fetch(`${base}/api/v1/audit/tasks/unknown`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  })).status, 400)

  const logs = await instance.runtime.appLogger.getRecent(1000, { module: 'http' })
  assert.ok(logs.some(entry => entry.event === 'request.start' && entry.level === 'debug'))
  assert.ok(logs.some(entry => entry.event === 'request.finish' && entry.details?.status === 200))
  assert.ok(logs.some(entry => entry.event === 'request.failed' && entry.details?.status === 409))
  assert.ok(logs.some(entry => entry.event === 'request.start' && entry.details?.route === '/api/v1/audit/tasks/:taskType'))
  assert.ok(logs.some(entry => entry.event === 'request.failed' && entry.details?.route === '/api/v1/audit/tasks/:taskType'))
  assert.ok(logs.some(entry => entry.details?.route === '/api/v1/ai/discover'))
  assert.doesNotMatch(JSON.stringify(logs), /query-secret|body-secret/)
})

test('HTTP logs include health and authentication failures before the API router', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-stage3-http-auth-'))
  const instance = createServer({ storePath, authToken: 'auth-secret', logLevel: 'debug', staticRoot: path.join(storePath, 'missing-dist') })
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.rm(storePath, { recursive: true, force: true })
  })
  await instance.runtime.ready
  const base = `http://127.0.0.1:${server.address().port}`
  assert.equal((await fetch(`${base}/api/v1/health`)).status, 200)
  assert.equal((await fetch(`${base}/api/v1/settings`)).status, 401)

  const logs = await instance.runtime.appLogger.getRecent(1000, { module: 'http' })
  assert.ok(logs.some(entry => entry.event === 'request.finish' && entry.details?.route === '/api/v1/health'))
  assert.ok(logs.some(entry => entry.event === 'request.failed' && entry.details?.route === '/api/v1/settings' && entry.details?.status === 401 && entry.details?.errorCode === 'AUTH_REQUIRED'))
  assert.doesNotMatch(JSON.stringify(logs), /auth-secret/)
})
