const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createRuntimeDataCleanup } = require('../modules/runtime/data_cleanup.js')
const { AuditWorkspaceManager } = require('../modules/audit/job_manager.js')
const { LibraryTaskCoordinator } = require('../modules/audit/task_coordinator.js')
const { PageRecoveryManager } = require('../modules/audit/page_recovery.js')
const { AiTraceStore } = require('../modules/ai_trace_store.js')
const { createAppLogger } = require('../modules/app_logger.js')

const fixture = async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-cleanup-'))
  const setting = { theme: 'dark', runtimeData: { aiTraceDays: 3 } }
  const coordinator = new LibraryTaskCoordinator()
  const manager = new AuditWorkspaceManager({ storePath: root, coordinator })
  await manager.initialize()
  const traces = new AiTraceStore({ storePath: root })
  await traces.ready
  const Manga = { findAll: async () => [{ coverPath: path.join(root, 'cover/used.jpg') }] }
  const recovery = new PageRecoveryManager({ storePath: root, Manga, getSetting: () => ({ library: root }) })
  const logger = createAppLogger({ storePath: root, runtime: 'web' })
  const service = createRuntimeDataCleanup({ storePath: root, getSetting: () => setting,
    saveSetting: async () => fs.writeFile(path.join(root, 'setting.json'), JSON.stringify(setting)),
    Manga, manager, recovery, traces, appLogger: logger, coordinator })
  const put = async (relative, value, old = false) => {
    const target = path.join(root, relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, typeof value === 'string' ? value : JSON.stringify(value))
    if (old) { const date = new Date(Date.now() - 40 * 86400000); await fs.utimes(target, date, date) }
    return target
  }
  t.after(async () => { await traces.close(); await logger.close(); await fs.rm(root, { recursive: true, force: true }) })
  return { root, service, setting, coordinator, manager, recovery, traces, put }
}

test('summary is read only and policy cleanup removes expired artifacts while retaining current data', async t => {
  const f = await fixture(t)
  await f.put('audit/page-recovery/jobs/old/state.json', { status: 'completed', remainingMissingPages: [] }, true)
  await f.put('audit/page-recovery/jobs/pending/state.json', { status: 'awaiting-confirmation', remainingMissingPages: [2] }, true)
  await f.put('audit/jobs/anomaly/old/report.json', { reportId: 'old' }, true)
  await f.put('audit/jobs/anomaly/current/report.json', { reportId: 'current' }, true)
  await f.manager.setChannelState('anomaly', { latestReportId: 'anomaly:current', latestCompletedJobId: 'current', latestReportPath: path.join(f.root, 'audit/jobs/anomaly/current/report.json') })
  await f.put('audit/executions/recovery/action-audit.jsonl', '{"status":"recovery-required"}\n', true)
  await f.put('audit/backups/recovery/database.sqlite', 'recover')
  await f.put('audit/executions/done/action-audit.jsonl', '{"status":"verified"}\n', true)
  await f.put('audit/backups/done/database.sqlite', 'obsolete')
  await f.put('cover/used.jpg', 'used')
  await f.put('cover/orphan.jpg', 'orphan')
  const summary = await f.service.getSummary()
  assert.ok(summary.reclaimableBytes > 0)
  await fs.access(path.join(f.root, 'cover/orphan.jpg'))
  for (const category of ['pageRecovery', 'audit', 'auditBackups', 'covers']) await f.service.cleanCategory(category)
  for (const target of ['cover/used.jpg', 'audit/page-recovery/jobs/pending/state.json', 'audit/jobs/anomaly/current/report.json', 'audit/backups/recovery/database.sqlite']) await fs.access(path.join(f.root, target))
  for (const target of ['cover/orphan.jpg', 'audit/page-recovery/jobs/old', 'audit/jobs/anomaly/old', 'audit/backups/done']) await assert.rejects(fs.access(path.join(f.root, target)), { code: 'ENOENT' })
})

test('page recovery cleanup uses the recovery id time when state mtime was refreshed', async t => {
  const f = await fixture(t)
  const recoveryId = '2026-10-01T00-00-00-000Z_old'
  await f.put(`audit/page-recovery/jobs/${recoveryId}/state.json`, { status: 'completed', remainingMissingPages: [] })
  await f.service.savePolicy({ ...f.service.getPolicy(), pageRecoveryDays: 3 })

  const summary = await f.service.getSummary()
  assert.ok(summary.categories.find(item => item.key === 'pageRecovery').reclaimableBytes > 0)

  await f.service.cleanCategory('pageRecovery')
  await assert.rejects(fs.access(path.join(f.root, 'audit/page-recovery/jobs', recoveryId)), { code: 'ENOENT' })
})

test('audit history cleanup uses report creation time when report mtime was refreshed', async t => {
  const f = await fixture(t)
  await f.put('audit/jobs/anomaly/refreshed/report.json', {
    reportType: 'anomaly', reportId: 'anomaly:refreshed', jobId: 'refreshed',
    createdAt: new Date(Date.now() - 40 * 86400000).toISOString()
  })
  await f.service.savePolicy({ ...f.service.getPolicy(), auditDays: 3 })

  const summary = await f.service.getSummary()
  assert.ok(summary.categories.find(item => item.key === 'audit').reclaimableBytes > 0)

  await f.service.cleanCategory('audit')
  await assert.rejects(fs.access(path.join(f.root, 'audit/jobs/anomaly/refreshed')), { code: 'ENOENT' })
})

test('a newer completed audit batch makes the previous batch immediately reclaimable', async t => {
  const f = await fixture(t)
  await f.put('audit/jobs/dedupe/old/report.json', { reportId: 'dedupe:old', reportType: 'dedupe', jobId: 'old' })
  await f.put('audit/jobs/dedupe/new/report.json', { reportId: 'dedupe:new', reportType: 'dedupe', jobId: 'new' })
  await f.put('audit/jobs/dedupe/incomplete/log.jsonl', 'still within retention')
  await f.manager.setChannelState('dedupe', {
    status: 'completed', latestJobId: 'new', latestCompletedJobId: 'new', latestReportId: 'dedupe:new',
    latestReportPath: path.join(f.root, 'audit/jobs/dedupe/new/report.json')
  })
  await f.service.savePolicy({ ...f.service.getPolicy(), auditDays: 365 })

  const summary = await f.service.getSummary()
  const audit = summary.categories.find(item => item.key === 'audit')
  assert.equal(audit.reclaimableBytes, await fs.stat(path.join(f.root, 'audit/jobs/dedupe/old/report.json')).then(stat => stat.size))

  await f.service.cleanCategory('audit')
  await assert.rejects(fs.access(path.join(f.root, 'audit/jobs/dedupe/old')), { code: 'ENOENT' })
  await fs.access(path.join(f.root, 'audit/jobs/dedupe/new/report.json'))
  await fs.access(path.join(f.root, 'audit/jobs/dedupe/incomplete/log.jsonl'))
})

test('policy saves only cleanup parameters and applies log size immediately', async t => {
  const f = await fixture(t)
  const policy = await f.service.savePolicy({ pageRecoveryDays: 2, aiTraceDays: 2, auditDays: 4, auditBackupDays: 1, logRetentionDays: 7, logMaxBytes: 1024 })
  assert.equal(policy.logMaxBytes, 1024)
  assert.equal(f.setting.theme, 'dark')
  assert.deepEqual(f.setting.runtimeData, policy)
  await assert.rejects(f.service.savePolicy({ ...policy, aiTraceDays: -1 }), /INVALID_RUNTIME_DATA_POLICY/)
})

test('force clear ignores days, resets runtime task histories, and preserves application data and referenced covers', async t => {
  const f = await fixture(t)
  for (const target of ['database.sqlite', 'metadata.sqlite', 'collectionList.json', 'tag-translation.json', 'setting.json', 'cover/used.jpg']) await f.put(target, 'keep')
  await f.put('cover/orphan.jpg', 'remove')
  await f.put('audit/page-recovery/jobs/current/state.json', { status: 'awaiting-confirmation' })
  await f.put('audit/backups/current/database.sqlite', 'backup')
  await f.put('audit/executions/current/action-audit.jsonl', '{"status":"recovery-required"}\n')
  await f.put('logs/desktop.jsonl', 'desktop-log')
  await f.put('logs/web.jsonl', 'web-log')
  f.traces.run('recent', { status: 'completed' })
  await f.traces.queue
  f.coordinator.beginAudit('busy')
  await assert.rejects(f.service.forceClear(), /RUNTIME_DATA_BUSY/)
  f.coordinator.endAudit('busy')
  await f.service.forceClear()
  for (const target of ['database.sqlite', 'metadata.sqlite', 'collectionList.json', 'tag-translation.json', 'setting.json', 'cover/used.jpg']) await fs.access(path.join(f.root, target))
  assert.equal(f.traces.runs.size, 0)
  assert.equal((await f.service.getSummary()).reclaimableBytes, 0)
  for (const target of ['cover/orphan.jpg', 'audit/backups/current', 'audit/page-recovery/jobs/current', 'logs/desktop.jsonl']) await assert.rejects(fs.access(path.join(f.root, target)), { code: 'ENOENT' })
  assert.equal(await fs.readFile(path.join(f.root, 'logs/web.jsonl'), 'utf8'), '')
})

test('force-clearing audit history resets report channel references', async t => {
  const f = await fixture(t)
  await f.put('audit/jobs/anomaly/current/report.json', { reportId: 'anomaly:current' })
  await f.manager.setChannelState('anomaly', { latestReportId: 'anomaly:current', latestCompletedJobId: 'current', latestReportPath: path.join(f.root, 'audit/jobs/anomaly/current/report.json') })
  await f.manager.setChannelState('execution', { latestJobId: 'execution-to-keep' })
  await f.service.cleanCategory('audit', true)
  for (const type of ['anomaly', 'dedupe']) {
    const persisted = JSON.parse(await fs.readFile(f.manager.repository.getChannelStatePath(type), 'utf8'))
    assert.equal(f.manager.getChannelState(type).latestReportId, null)
    assert.equal(persisted.latestReportId, null)
    assert.equal(persisted.status, 'idle')
  }
  assert.equal(f.manager.getChannelState('execution').latestJobId, 'execution-to-keep')
  await assert.rejects(fs.access(path.join(f.root, 'audit/jobs/anomaly/current')), { code: 'ENOENT' })
})

test('cleanup expires an execution directory even when execution never created a backup', async t => {
  const f = await fixture(t)
  await f.put('audit/executions/failed-start/log.jsonl', '{"status":"failed-before-executor"}\n', true)
  await f.service.savePolicy({ ...f.service.getPolicy(), auditBackupDays: 14 })
  const summary = await f.service.getSummary()
  assert.ok(summary.categories.find(item => item.key === 'auditBackups').reclaimableBytes > 0)
  await f.service.cleanCategory('auditBackups')
  await assert.rejects(fs.access(path.join(f.root, 'audit/executions/failed-start')), { code: 'ENOENT' })
})

test('backup cleanup uses the last execution event time when the log file mtime was refreshed', async t => {
  const f = await fixture(t)
  const at = new Date(Date.now() - 40 * 86400000).toISOString()
  await f.put('audit/executions/copied/action-audit.jsonl', `${JSON.stringify({ at, status: 'verified' })}\n`)
  await f.put('audit/backups/copied/database.sqlite', 'obsolete')
  await f.service.savePolicy({ ...f.service.getPolicy(), auditBackupDays: 3 })

  const summary = await f.service.getSummary()
  assert.ok(summary.categories.find(item => item.key === 'auditBackups').reclaimableBytes > 0)

  await f.service.cleanCategory('auditBackups')
  await assert.rejects(fs.access(path.join(f.root, 'audit/executions/copied')), { code: 'ENOENT' })
  await assert.rejects(fs.access(path.join(f.root, 'audit/backups/copied')), { code: 'ENOENT' })
})
