const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createAiLogger } = require('../modules/ai_logger.js')
const { AiTraceStore } = require('../modules/ai_trace_store.js')
const { AuditWorkspaceManager } = require('../modules/audit/job_manager.js')
const { createWebRuntime } = require('../server/runtime.js')

test('AI logger forwards only summary events to AppLogger while keeping injected output', () => {
  const shared = []
  const legacy = []
  const logger = createAiLogger({
    appLogger: { log: (...args) => shared.push(args) },
    write: line => legacy.push(line),
    now: () => Date.parse('2026-11-07T10:20:30.123+08:00')
  })

  logger('request:start', { runId: 'run-1', task: 'analyze', provider: 'compatible', model: 'model-1' })
  logger('request:retry', { runId: 'run-1', task: 'analyze', errorCode: 'AI_RETRYABLE', attempt: 2 })
  logger('request:finish', { runId: 'run-1', task: 'analyze', status: 'completed', durationMs: 10 })
  logger('task:start', { runId: 'run-1', task: 'discovery', status: 'running' })
  logger('task:progress', { runId: 'run-1', task: 'discovery', status: 'running', phase: 'normalizing' })
  logger('task:finish', { runId: 'run-1', task: 'discovery', status: 'completed' })
  logger('cache:hit', { runId: 'run-1', task: 'normalize', cachedCount: 1 })

  assert.deepEqual(shared.map(([level, module, event]) => [level, module, event]), [
    ['info', 'ai', 'ai.request.start'],
    ['warn', 'ai', 'ai.request.retry'],
    ['info', 'ai', 'ai.request.finish'],
    ['info', 'ai', 'ai.task.start'],
    ['info', 'ai', 'ai.task.progress'],
    ['info', 'ai', 'ai.task.finish']
  ])
  assert.equal(legacy.length, 7)
})

test('AI trace store writes trace files without a default human-readable console sink', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-trace-no-console-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const writes = []
  const log = console.log
  console.log = (...args) => writes.push(args)
  t.after(() => { console.log = log })

  const store = new AiTraceStore({ storePath })
  await store.ready
  store.run('run-1', { status: 'running', phase: 'preparing' })
  await store.close()

  assert.deepEqual(writes, [])
})

test('audit appendLog keeps detailed evidence without emitting the old log event', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-audit-runtime-logging-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const coordinator = {
    getState: () => ({ auditRunning: false, auditJobId: null, mutationCount: 0 }),
    beginAudit: () => {},
    endAudit: () => {}
  }
  const manager = new AuditWorkspaceManager({ storePath, coordinator })
  await manager.initialize()
  const events = []
  manager.on('log', entry => events.push(entry))

  await manager.appendLog('anomaly', 'job-1', '详细证据', 'info')

  assert.deepEqual(events, [])
  const content = await fs.readFile(path.join(storePath, 'audit', 'jobs', 'anomaly', 'job-1', 'log.jsonl'), 'utf8')
  assert.match(content, /详细证据/)
})

test('web runtime bridges shared logs and task snapshots through its event bus', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-web-runtime-logging-'))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(storageRoot, { recursive: true })
  const runtime = createWebRuntime({ dataDir, storageRoot, sevenZipPath: path.join(root, 'missing-7z.exe') })
  await runtime.ready
  t.after(async () => {
    await runtime.close()
    await fs.rm(root, { recursive: true, force: true })
  })
  const logs = [], states = []
  runtime.events.on('runtime:log', value => logs.push(value))
  runtime.events.on('runtime:state', value => states.push(value))

  runtime.appLogger.info('runtime', 'test', '测试日志')
  runtime.taskRegistry.begin({ operationId: 'task-1', module: 'library', task: 'scan', phase: 'scan', total: 1 })
  runtime.taskRegistry.finish('task-1', { status: 'completed' })
  await runtime.appLogger.close()

  assert.equal(logs.at(-1).event, 'test')
  assert.equal(states.at(-1).tasks.length, 0)
})

test('audit execution writes lifecycle summaries for start, phases, finish, cancellation and failure', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-audit-summary-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const coordinator = {
    getState: () => ({ auditRunning: false, auditJobId: null, mutationCount: 0 }),
    beginAudit: () => {},
    endAudit: () => {}
  }
  const calls = []
  const logger = { info: (...args) => calls.push(['info', ...args]), warn: (...args) => calls.push(['warn', ...args]), error: (...args) => calls.push(['error', ...args]) }
  const manager = new AuditWorkspaceManager({ storePath, coordinator, logger })
  await manager.initialize()

  await manager.runExecution(async ({ setProgress }) => {
    await setProgress({ phase: 'writing' })
    return { repairedCount: 1, skippedCount: 0 }
  }, { sourceTaskType: 'anomaly', reportId: 'report-1' })
  await assert.rejects(manager.runExecution(async () => { throw new Error('AUDIT_CANCELLED') }, { sourceTaskType: 'anomaly', reportId: 'report-2' }), /AUDIT_CANCELLED/)
  await assert.rejects(manager.runExecution(async () => { throw Object.assign(new Error('failed'), { code: 'AUDIT_FAILED' }) }, { sourceTaskType: 'anomaly', reportId: 'report-3' }), /failed/)

  assert.deepEqual(calls.map(([, , event]) => event).filter(event => event?.startsWith('audit.task')), [
    'audit.task.start', 'audit.task.finish',
    'audit.task.start', 'audit.task.cancelled',
    'audit.task.start', 'audit.task.failed'
  ])
  assert.ok(calls.some(([, , event]) => event === 'audit.phase.change'))
})
