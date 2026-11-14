const fs = require('node:fs/promises')
const path = require('node:path')
const { createIdleState, TASK_TYPES } = require('../audit/report_repository.js')
const { resolveStorePath } = require('./app_runtime.js')

const DEFAULT_POLICY = { pageRecoveryDays: 7, aiTraceDays: 3, auditDays: 30, auditBackupDays: 7, logRetentionDays: 14, logMaxBytes: 50 * 1024 * 1024 }
const labels = { pageRecovery: '页面恢复', aiTrace: 'AI trace', audit: '审核历史', auditBackups: '审核变更备份', covers: '封面', logs: '日志' }
const missing = error => error.code === 'ENOENT' ? null : Promise.reject(error)
const readJson = async filename => { const value = await fs.readFile(filename, 'utf8').catch(missing); return value === null ? null : JSON.parse(value) }
const entries = async directory => await fs.readdir(directory, { withFileTypes: true }).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))
const sizeOf = async target => {
  const stat = await fs.stat(target).catch(missing)
  if (!stat) return 0
  if (!stat.isDirectory()) return stat.size
  let bytes = 0
  for (const entry of await entries(target)) bytes += await sizeOf(path.join(target, entry.name))
  return bytes
}

const createRuntimeDataCleanup = ({ storePath, getSetting, saveSetting, Manga, manager, recovery, traces, appLogger, coordinator, taskRegistry }) => {
  const auditPath = path.join(storePath, 'audit')
  const getPolicy = () => ({ ...DEFAULT_POLICY, ...getSetting().runtimeData })
  const busy = () => Boolean(coordinator.getState().auditRunning || coordinator.getState().mutationCount || taskRegistry?.snapshot().tasks.length)
  const assertIdle = () => { if (busy()) throw Object.assign(new Error('RUNTIME_DATA_BUSY'), { code: 'RUNTIME_DATA_BUSY', status: 409 }) }
  const savePolicy = async value => {
    const policy = Object.fromEntries(Object.keys(DEFAULT_POLICY).map(key => [key, value[key]]))
    for (const [key, number] of Object.entries(policy)) {
      if (!Number.isSafeInteger(number) || number < (key === 'logMaxBytes' ? 1 : 0)) throw Object.assign(new Error('INVALID_RUNTIME_DATA_POLICY'), { code: 'INVALID_RUNTIME_DATA_POLICY', status: 400 })
    }
    getSetting().runtimeData = policy
    await saveSetting()
    appLogger.setMaxBytes(policy.logMaxBytes)
    return policy
  }
  const roots = {
    pageRecovery: [path.join(auditPath, 'page-recovery')], aiTrace: [traces.root],
    audit: [path.join(auditPath, 'jobs'), path.join(auditPath, 'channels')],
    auditBackups: [path.join(auditPath, 'backups'), path.join(auditPath, 'executions')],
    covers: [path.join(storePath, 'cover')], logs: [path.join(storePath, 'logs')]
  }
  const collect = async (category, force = false) => {
    const policy = getPolicy()
    const targets = []
    const expired = async (filename, days) => {
      const stat = await fs.stat(filename).catch(missing)
      return stat && stat.mtimeMs < Date.now() - days * 86400000
    }
    if (category === 'pageRecovery') {
      const jobs = path.join(auditPath, 'page-recovery', 'jobs')
      for (const entry of await entries(jobs)) {
        if (!entry.isDirectory()) continue
        const directory = path.join(jobs, entry.name)
        if (force) { targets.push(directory); continue }
        const state = await readJson(path.join(directory, 'state.json'))
        const statePath = path.join(directory, 'state.json')
        const recoveryMatch = entry.name.match(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z/)
        const recoveryTimestamp = recoveryMatch ? Date.parse(`${recoveryMatch[1]}:${recoveryMatch[2]}:${recoveryMatch[3]}.${recoveryMatch[4]}Z`) : NaN
        const stateTimestamp = Number(state?.appliedAt) || Number(state?.failedAt) || recoveryTimestamp
        const expiredByPolicy = Number.isFinite(stateTimestamp)
          ? stateTimestamp < Date.now() - policy.pageRecoveryDays * 86400000
          : await expired(statePath, policy.pageRecoveryDays)
        if (state && ['completed', 'failed', 'cancelled'].includes(state.status) && !state.remainingMissingPages?.length && expiredByPolicy) targets.push(directory)
      }
    } else if (category === 'aiTrace') {
      await traces.queue
      for (const entry of await entries(traces.root)) {
        if (!entry.isDirectory()) continue
        const run = traces.runs.get(entry.name)
        const ended = run && !['running', 'cancelling', 'queued'].includes(run.status)
        const date = Number(run?.recordedAt) || Date.parse(run?.completedAt || run?.startedAt)
        if (force || (ended && date < Date.now() - policy.aiTraceDays * 86400000)) targets.push(path.join(traces.root, entry.name))
      }
    } else if (category === 'audit') {
      for (const type of ['anomaly', 'dedupe']) {
        const state = manager.getChannelState(type)
        const references = new Set([state.activeJobId, state.latestJobId, state.latestCompletedJobId, state.latestReportId?.replace(`${type}:`, '')].filter(Boolean))
        const root = path.join(auditPath, 'jobs', type)
        for (const entry of await entries(root)) {
          if (!entry.isDirectory()) continue
          const directory = path.join(root, entry.name)
          const reportPath = path.join(directory, 'report.json')
          const hasReport = await fs.stat(reportPath).catch(missing)
          const superseded = Boolean(state.latestCompletedJobId && hasReport)
          let timestamp = NaN
          if (hasReport) timestamp = Date.parse((await readJson(reportPath))?.createdAt || '')
          else {
            const log = await fs.readFile(path.join(directory, 'log.jsonl'), 'utf8').catch(missing)
            const entries = log?.split('\n').filter(Boolean).filter(line => line.trimStart().startsWith('{')).map(line => JSON.parse(line))
            timestamp = Date.parse(entries?.at(-1)?.at || '')
          }
          const timestampPath = hasReport ? reportPath : directory
          const expiredByPolicy = superseded || (Number.isFinite(timestamp)
            ? timestamp < Date.now() - policy.auditDays * 86400000
            : await expired(timestampPath, policy.auditDays))
          if (force || (!references.has(entry.name) && expiredByPolicy)) targets.push(directory)
        }
      }
    } else if (category === 'auditBackups') {
      const executions = path.join(auditPath, 'executions')
      const backups = path.join(auditPath, 'backups')
      const ids = new Set([...(await entries(executions)), ...(await entries(backups))].filter(entry => entry.isDirectory()).map(entry => entry.name))
      const state = manager.getChannelState('execution')
      for (const id of ids) {
        const directory = path.join(executions, id)
        if (force) { targets.push(directory, path.join(backups, id)); continue }
        const actionLogPath = path.join(directory, 'action-audit.jsonl')
        const jobLogPath = path.join(directory, 'log.jsonl')
        const logPath = await fs.stat(actionLogPath).catch(missing) ? actionLogPath : jobLogPath
        const log = await fs.readFile(logPath, 'utf8').catch(missing)
        const logEntries = log?.split('\n').filter(Boolean).map(line => JSON.parse(line))
        const requiresRecovery = logEntries?.some(entry => ['recovery-required', 'rollback-failed'].includes(entry.status))
        const backupPath = path.join(backups, id)
        const timestampPath = log !== null ? logPath : await fs.stat(backupPath).catch(missing) ? backupPath : directory
        const logTimestamp = Date.parse(logEntries?.at(-1)?.at || '')
        const expiredByPolicy = Number.isFinite(logTimestamp)
          ? logTimestamp < Date.now() - policy.auditBackupDays * 86400000
          : await expired(timestampPath, policy.auditBackupDays)
        if (state.activeJobId !== id && !requiresRecovery && expiredByPolicy) targets.push(directory, backupPath)
      }
    } else if (category === 'covers') {
      const used = new Set((await Manga.findAll({ attributes: ['coverPath'], raw: true })).filter(book => book.coverPath)
        .map(book => path.resolve(path.isAbsolute(book.coverPath) ? book.coverPath : resolveStorePath(storePath, book.coverPath))))
      for (const entry of await entries(roots.covers[0])) {
        const target = path.join(roots.covers[0], entry.name)
        if (entry.isFile() && !used.has(path.resolve(target))) targets.push(target)
      }
    } else if (category === 'logs') {
      for (const entry of await entries(roots.logs[0])) {
        const target = path.join(roots.logs[0], entry.name)
        if (!entry.isFile() || !/^(desktop|web)\.jsonl(?:\.\d+)?$/.test(entry.name)) continue
        if (force) { targets.push(target); continue }
        if (!/\.\d+$/.test(entry.name)) continue
        const log = await fs.readFile(target, 'utf8').catch(missing)
        const entries = log?.split('\n').filter(Boolean).filter(line => line.trimStart().startsWith('{')).map(line => JSON.parse(line))
        const timestamp = Date.parse(entries?.at(-1)?.at || '')
        const expiredByPolicy = Number.isFinite(timestamp)
          ? timestamp < Date.now() - policy.logRetentionDays * 86400000
          : await expired(target, policy.logRetentionDays)
        if (force || expiredByPolicy) targets.push(target)
      }
    } else throw Object.assign(new Error('INVALID_RUNTIME_DATA_CATEGORY'), { code: 'INVALID_RUNTIME_DATA_CATEGORY', status: 400 })
    return targets
  }
  const getSummary = async () => {
    await appLogger.close()
    const categories = []
    for (const [key, directories] of Object.entries(roots)) {
      let bytes = 0, reclaimableBytes = 0
      for (const directory of directories) bytes += await sizeOf(directory)
      for (const target of await collect(key)) reclaimableBytes += await sizeOf(target)
      categories.push({ key, label: labels[key], bytes, reclaimableBytes })
    }
    return { totalBytes: categories.reduce((sum, item) => sum + item.bytes, 0), reclaimableBytes: categories.reduce((sum, item) => sum + item.reclaimableBytes, 0), status: busy() ? 'busy' : 'idle', categories }
  }
  const removeCategory = async (category, force = false) => {
    const targets = await collect(category, force)
    if (category === 'aiTrace') await traces.removeRuns(targets.map(target => path.basename(target)))
    else if (category === 'logs') {
      await appLogger.clean({ retentionDays: getPolicy().logRetentionDays, force })
      const otherRuntime = appLogger.runtime === 'web' ? 'desktop' : 'web'
      for (const target of targets) if (path.basename(target).startsWith(`${otherRuntime}.jsonl`)) await fs.rm(target, { force: true })
    } else {
      for (const target of targets) await fs.rm(target, { recursive: true, force: true })
      if (category === 'pageRecovery') for (const target of targets) recovery.sessions.delete(path.basename(target))
      if (category === 'audit') {
        manager.repository.reportCache.clear()
        if (force) for (const type of ['anomaly', 'dedupe']) await manager.setChannelState(type, createIdleState(type))
      }
    }
  }
  const cleanCategory = async (category, force = false) => {
    assertIdle()
    await removeCategory(category, force)
    return getSummary()
  }
  const forceClear = async () => {
    assertIdle()
    for (const category of Object.keys(roots)) await removeCategory(category, true)
    for (const type of TASK_TYPES) await manager.setChannelState(type, createIdleState(type))
    return getSummary()
  }
  appLogger.setMaxBytes(getPolicy().logMaxBytes)
  return { getPolicy, savePolicy, getSummary, cleanCategory, forceClear }
}

module.exports = { createRuntimeDataCleanup, DEFAULT_POLICY }
