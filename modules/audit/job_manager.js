const path = require('path')
const { EventEmitter } = require('events')
const { Worker } = require('worker_threads')
const { nanoid } = require('nanoid')
const {
  AuditReportRepository,
  REPORT_TASK_TYPES,
  TASK_TYPES,
  WORKSPACE_SCHEMA_VERSION,
  createIdleState,
  normalizeTaskType
} = require('./report_repository.js')
const { normalizeReview, buildSafeAnomalyReview } = require('./review_validator.js')
const { clearAuditCacheDatabase } = require('./cache.js')
const { beijingLogTimestamp } = require('../log_time.js')

const ACTIVE_STATUSES = new Set(['running', 'cancelling'])
const TERMINAL_PHASES = new Set(['idle', 'cancelling', 'cancelled', 'completed', 'failed', 'interrupted'])

const sanitizeOptions = (taskType, options = {}) => {
  if (taskType === 'anomaly') {
    return {
      forceLocal: Boolean(options.forceLocal),
      workflow: options.workflow === 'standard' ? 'standard' : 'legacy',
      onlinePolicy: ['conflicts', 'urls', 'ehviewer'].includes(options.onlinePolicy) ? options.onlinePolicy : 'none',
      onlineBookCount: Array.isArray(options.onlineBookIds) ? options.onlineBookIds.length : Number(options.onlineBookCount || 0),
      forceOnline: Boolean(options.forceOnline)
    }
  }
  if (taskType === 'dedupe') return {
    scanMode: options.scanMode === 'full' ? 'full' : 'daily',
    forceRecompute: Boolean(options.forceRecompute || options.forceContent),
    scope: options.baseReport ? 'groups' : options.scope || 'library',
    aiRunId: options.aiRunId ? String(options.aiRunId) : null,
    aiSource: options.aiSource ? String(options.aiSource) : null,
    aiPartial: options.aiPartial === true,
    semanticPairCount: Array.isArray(options.semanticPairs) ? options.semanticPairs.length : 0,
    coveragePairCount: Array.isArray(options.coveragePairs) ? options.coveragePairs.length : 0
  }
  if (taskType === 'execution') {
    return {
      sourceTaskType: REPORT_TASK_TYPES.includes(options.sourceTaskType) ? options.sourceTaskType : null,
      reportId: String(options.reportId || '') || null
    }
  }
  return null
}

class AuditWorkspaceManager extends EventEmitter {
  constructor({ storePath, coordinator, logger, taskRegistry, getPathContext }) {
    super()
    this.repository = new AuditReportRepository(storePath, getPathContext)
    this.storePath = this.repository.storePath
    this.jobsPath = this.repository.jobsPath
    this.coordinator = coordinator
    this.logger = logger
    this.taskRegistry = taskRegistry
    this.states = Object.fromEntries(TASK_TYPES.map(taskType => [taskType, createIdleState(taskType)]))
    this.activeTask = null
    this.worker = null
    this.executionController = null
    this.activePromise = null
    this.stateWriteQueue = Promise.resolve()
    this.pendingProgress = null
    this.progressFlushTimer = null
    this.progressFlushInFlight = Promise.resolve()
    this.progressIntervalMs = 100
    this.clearingRecords = false
  }

  async initialize() {
    await this.repository.initialize()
    for (const taskType of TASK_TYPES) {
      const state = await this.repository.loadChannelState(taskType)
      const sanitizedOptions = sanitizeOptions(taskType, state.options || {})
      let needsSave = state.schemaVersion !== WORKSPACE_SCHEMA_VERSION || JSON.stringify(state.options || null) !== JSON.stringify(sanitizedOptions)
      state.options = sanitizedOptions
      if (ACTIVE_STATUSES.has(state.status)) {
        state.latestJobId = state.activeJobId || state.latestJobId
        state.status = 'interrupted'
        state.phase = 'interrupted'
        state.activeJobId = null
        state.error = state.error || 'Application exited before the task completed'
        needsSave = true
      }
      if (needsSave) {
        this.states[taskType] = await this.repository.saveChannelState(taskType, state)
      } else {
        this.states[taskType] = state
      }
    }
    await this.restoreResolvedAnomaliesFromLatestExecution()
  }

  async restoreResolvedAnomaliesFromLatestExecution() {
    const execution = this.states.execution
    const anomaly = this.states.anomaly
    if (execution.status !== 'completed' || execution.options?.sourceTaskType !== 'anomaly') return
    if (!execution.latestJobId || execution.options?.reportId !== anomaly.latestReportId) return
    if (anomaly.resolvedReportId === anomaly.latestReportId && (anomaly.resolvedAnomalyIds || []).length > 0) return
    const entries = await this.repository.getExecutionActionLog(execution.latestJobId)
    const verified = [...entries].reverse().find(entry => entry.status === 'verified' && entry.taskType === 'anomaly')
    if (!verified) return
    const anomalyIds = [...new Set(entries
      .filter(entry => entry.status === 'prepared' && ['repair-url', 'repair-ehviewer', 'repair-nhentai-meta', 'repair-local-scan'].includes(entry.type) && entry.anomalyId)
      .map(entry => String(entry.anomalyId)))]
    if (anomalyIds.length === 0 || anomalyIds.length !== Number(verified.repairedCount || 0)) return
    await this.setChannelState('anomaly', {
      resolvedReportId: anomaly.latestReportId,
      resolvedAnomalyIds: anomalyIds
    })
  }

  getState() {
    return {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      activeTask: this.activeTask ? { ...this.activeTask } : null,
      channels: Object.fromEntries(TASK_TYPES.map(taskType => [taskType, { ...this.states[taskType] }])),
      lock: this.coordinator.getState()
    }
  }

  getChannelState(taskType) {
    return { ...this.states[normalizeTaskType(taskType)] }
  }

  setChannelState(taskType, patch) {
    normalizeTaskType(taskType)
    const operation = this.stateWriteQueue.then(async () => {
      const current = this.states[taskType]
      const nextPatch = { ...patch }
      if (patch.phase && patch.phase !== current.phase) {
        nextPatch.phaseStartedAt = new Date().toISOString()
        nextPatch.phaseStartCompleted = Math.max(0, Number(patch.phaseCompleted ?? patch.completed ?? 0) || 0)
        if (!Object.prototype.hasOwnProperty.call(patch, 'currentItem')) nextPatch.currentItem = null
        if (!Object.prototype.hasOwnProperty.call(patch, 'currentItems')) nextPatch.currentItems = []
      }
      if (patch.phase && !TERMINAL_PHASES.has(patch.phase)) nextPatch.lastWorkPhase = patch.phase
      const next = await this.repository.saveChannelState(taskType, { ...current, ...nextPatch })
      this.states[taskType] = next
      const state = this.getState()
      this.emit('state', state)
      return state
    })
    this.stateWriteQueue = operation.catch(() => {})
    return operation
  }

  queueProgress(taskType, patch) {
    this.pendingProgress = { taskType, patch: { ...(this.pendingProgress?.taskType === taskType ? this.pendingProgress.patch : {}), ...patch } }
    if (!this.progressFlushTimer) {
      this.progressFlushTimer = setTimeout(() => {
        this.progressFlushTimer = null
        void this.flushPendingProgress().catch(error => console.error('Flush audit progress failed because', error))
      }, this.progressIntervalMs)
    }
    return Promise.resolve()
  }

  flushPendingProgress() {
    const pending = this.pendingProgress
    this.pendingProgress = null
    if (!pending) return this.progressFlushInFlight
    const operation = this.progressFlushInFlight
      .catch(() => {})
      .then(() => this.setChannelState(pending.taskType, pending.patch))
    this.progressFlushInFlight = operation
    return operation
  }

  async flushProgress() {
    if (this.progressFlushTimer) {
      clearTimeout(this.progressFlushTimer)
      this.progressFlushTimer = null
    }
    await this.flushPendingProgress()
  }

  async appendLog(taskType, jobId, message, level = 'info') {
    const entry = { at: beijingLogTimestamp(), taskType, jobId, level, message }
    await this.repository.appendJobLog(taskType, jobId, entry)
  }

  logSummary(taskType, jobId, event, message, level = 'info', details = {}) {
    if (!this.logger) return
    const method = level === 'warn' || level === 'warning' ? 'warn' : level === 'error' ? 'error' : 'info'
    this.logger[method]('audit', event, message, { operationId: jobId, taskType, details })
  }

  ensureIdle() {
    if (this.activeTask || this.worker || this.activePromise || this.clearingRecords) throw new Error('AUDIT_ALREADY_RUNNING')
  }

  async clearInspectionRecords() {
    this.ensureIdle()
    this.clearingRecords = true
    try {
      await this.flushProgress()
      await this.stateWriteQueue.catch(() => {})
      await clearAuditCacheDatabase(this.storePath)
      await this.repository.clearInspectionRecords()
      for (const taskType of TASK_TYPES) {
        this.states[taskType] = await this.repository.saveChannelState(taskType, createIdleState(taskType))
      }
      const state = this.getState()
      this.emit('state', state)
      return state
    } finally {
      this.clearingRecords = false
    }
  }

  async startAnomaly(options) {
    return await this.startWorker('anomaly', 'anomaly_worker.js', options)
  }

  async startDedupe(options) {
    if (options.candidatePairs?.length) {
      const candidatePairs = options.candidatePairs.map(({ leftId, rightId, relation }) => ({ leftId: String(leftId), rightId: String(rightId), relation }))
      const bookIds = new Set(candidatePairs.flatMap(pair => [pair.leftId, pair.rightId]))
      const previous = await this.getReport('dedupe')
      const baseReport = previous && previous.dedupeVersion === 2 && !previous.stale && !previous.outdatedRules && !previous.legacy ? previous : null
      // Include every review item that shares a book with the refreshed cases.
      let expanded
      do {
        expanded = false
        for (const group of baseReport?.groups || []) if (group.items.some(item => bookIds.has(String(item.id)))) {
          for (const item of group.items) if (!bookIds.has(String(item.id))) { bookIds.add(String(item.id)); expanded = true }
        }
      } while (expanded)
      options = previous?.outdatedRules && !previous.stale
        ? { ...options, candidatePairs, bookIds: undefined, baseReport: null, aiCandidatePairs: previous.aiCandidatePairs, scanMode: 'full', scope: 'library' }
        : { ...options, candidatePairs, bookIds: [...bookIds], baseReport, scanMode: 'full', scope: 'candidates' }
    }
    if (options.groupIds?.length) {
      const baseReport = await this.getReport('dedupe')
      if (baseReport?.reportId !== options.reportId || baseReport?.dedupeVersion !== 2 || baseReport.stale || baseReport.outdatedRules || baseReport.legacy) throw new Error('DEDUPE_REVIEW_MISMATCH')
      const ids = new Set(options.groupIds.map(String))
      if ([...ids].some(id => !baseReport.groups.some(group => group.id === id))) throw new Error('DUPLICATE_GROUP_MISSING')
      const bookIds = new Set(baseReport.groups.filter(group => ids.has(group.id)).flatMap(group => group.items.map(item => String(item.id))))
      let expanded
      do {
        expanded = false
        for (const group of baseReport.groups) if (group.items.some(item => bookIds.has(String(item.id)))) {
          if (!ids.has(group.id)) { ids.add(group.id); expanded = true }
          for (const item of group.items) if (!bookIds.has(String(item.id))) { bookIds.add(String(item.id)); expanded = true }
        }
      } while (expanded)
      options = { ...options, baseReport, groupIds: [...ids], bookIds: [...bookIds], scanMode: 'full' }
    }
    if (!options.baseReport && !options.semanticPairs?.length && !options.coveragePairs?.length) {
      const previous = await this.getReport('dedupe')
      if (previous && !previous.stale && !previous.legacy) {
        options = { ...options, aiCandidatePairs: previous.aiCandidatePairs }
      }
    }
    return await this.startWorker('dedupe', 'dedupe_worker.js', options)
  }

  async startWorker(taskType, workerFilename, options) {
    normalizeTaskType(taskType, REPORT_TASK_TYPES)
    this.ensureIdle()
    const jobId = `${new Date().toISOString().replace(/[:.]/g, '-')}_${nanoid(8)}`
    this.coordinator.beginAudit(jobId)
    this.activeTask = { type: taskType, jobId }
    let worker
    try {
      const jobDir = await this.repository.createJob(taskType, jobId)
      await this.setChannelState(taskType, {
        activeJobId: jobId,
        status: 'running',
        phase: 'starting',
        completed: 0,
        total: 0,
        phaseCompleted: 0,
        phaseTotal: 0,
        currentItem: null,
        currentItems: [],
        error: null,
        options: sanitizeOptions(taskType, options),
        startedAt: new Date().toISOString(),
        completedAt: null
      })
      const startMessage = taskType === 'anomaly' ? '启动异常检查' : '启动重复检查'
      await this.appendLog(taskType, jobId, startMessage)
      this.logSummary(taskType, jobId, 'audit.task.start', startMessage, 'info', { phase: 'starting' })
      worker = new Worker(path.join(__dirname, workerFilename), {
        workerData: { jobId, jobDir, options }
      })
    } catch (error) {
      this.activeTask = null
      this.worker = null
      this.coordinator.endAudit(jobId)
      try {
        await this.setChannelState(taskType, {
          activeJobId: null,
          latestJobId: jobId,
          status: 'failed',
          phase: 'failed',
          error: error.stack || error.message,
          completedAt: new Date().toISOString()
        })
      } catch (stateError) {
        console.error(`Persist ${taskType} startup failure failed because`, stateError)
        this.emit('state', this.getState())
      }
        this.logSummary(taskType, jobId, 'audit.task.failed', '审计任务启动失败', 'error', { status: 'failed', errorCode: error.code || 'AUDIT_START_FAILED' })
      throw error
    }
    this.worker = worker
    this.bindWorker(worker, taskType, jobId)
    return this.getState()
  }

  bindWorker(worker, taskType, jobId) {
    let terminalHandling = false
    let lastPhase = 'starting'
    const finalize = async (outcome, payload = {}) => {
      if (terminalHandling) return
      terminalHandling = true
      try {
        await this.flushProgress()
        if (outcome === 'completed') {
          const reportState = await this.repository.activateReport(taskType, jobId, payload.reportPath, payload.summary)
          await this.setChannelState(taskType, {
            ...reportState,
            activeJobId: null,
            latestJobId: jobId,
            status: 'completed',
            phase: 'completed',
            completed: payload.completed ?? this.states[taskType].total,
            total: payload.total ?? this.states[taskType].total,
            phaseCompleted: payload.phaseCompleted ?? this.states[taskType].phaseTotal,
            phaseTotal: payload.phaseTotal ?? this.states[taskType].phaseTotal,
            currentItem: null,
            currentItems: [],
            completedAt: new Date().toISOString(),
            error: null
          })
          await this.appendLog(taskType, jobId, '检查完成')
          this.logSummary(taskType, jobId, 'audit.task.finish', '检查完成', 'info', { status: 'completed' })
        } else if (outcome === 'cancelled') {
          await this.setChannelState(taskType, {
            activeJobId: null,
            latestJobId: jobId,
            status: 'interrupted',
            phase: 'cancelled',
            currentItem: null,
            currentItems: [],
            completedAt: new Date().toISOString(),
            error: null
          })
          await this.appendLog(taskType, jobId, '检查已停止', 'warning')
          this.logSummary(taskType, jobId, 'audit.task.cancelled', '检查已停止', 'warn', { status: 'cancelled' })
        } else {
          const error = payload.error instanceof Error ? payload.error.stack || payload.error.message : String(payload.error || 'Audit worker failed')
          await this.setChannelState(taskType, {
            activeJobId: null,
            latestJobId: jobId,
            status: 'failed',
            phase: 'failed',
            currentItem: null,
            currentItems: [],
            error,
            completedAt: new Date().toISOString()
          })
          await this.appendLog(taskType, jobId, error, 'error')
          this.logSummary(taskType, jobId, 'audit.task.failed', '审计任务失败', 'error', { status: 'failed', errorCode: error })
        }
      } catch (error) {
        console.error(`Finalize ${taskType} audit failed because`, error)
        try {
          await this.setChannelState(taskType, {
            activeJobId: null,
            latestJobId: jobId,
            status: 'failed',
            phase: 'failed',
            error: error.stack || error.message,
            completedAt: new Date().toISOString()
          })
        } catch (stateError) {
          console.error(`Persist ${taskType} audit failure state failed because`, stateError)
        }
      } finally {
        this.finishActive(jobId)
      }
    }
    const handleMessage = async message => {
      if (terminalHandling || this.activeTask?.jobId !== jobId) return
      if (message.type === 'progress') {
        if (message.phase && message.phase !== lastPhase) {
          lastPhase = message.phase
          this.logSummary(taskType, jobId, 'audit.phase.change', `审计阶段：${message.phase}`, 'info', { phase: message.phase })
        }
        await this.queueProgress(taskType, {
          phase: message.phase,
          completed: message.completed ?? message.overallCompleted ?? 0,
          total: message.total ?? message.overallTotal ?? 0,
          phaseCompleted: message.phaseCompleted ?? message.completed ?? 0,
          phaseTotal: message.phaseTotal ?? message.total ?? 0,
          currentItem: message.currentItem || null,
          currentItems: Array.isArray(message.currentItems) ? message.currentItems : message.currentItem ? [message.currentItem] : []
        })
      } else if (message.type === 'log') {
        await this.appendLog(taskType, jobId, message.message, message.level || 'info')
      } else if (message.type === 'completed') {
        await finalize('completed', message)
      } else if (message.type === 'cancelled') {
        await finalize('cancelled')
      } else if (message.type === 'failed') {
        await finalize('failed', { error: message.error })
      }
    }
    worker.on('message', message => {
      void handleMessage(message).catch(error => finalize('failed', { error }))
    })
    worker.on('error', error => {
      void finalize('failed', { error })
    })
    worker.on('exit', code => {
      if (!terminalHandling) {
        const error = code === 0
          ? 'Audit worker exited without a terminal message'
          : `Audit worker exited with code ${code}`
        void finalize('failed', { error })
      }
    })
  }

  finishActive(jobId) {
    if (this.activeTask?.jobId !== jobId) return
    this.worker = null
    this.executionController = null
    this.activePromise = null
    this.activeTask = null
    this.coordinator.endAudit(jobId)
    this.emit('state', this.getState())
  }

  async runExecution(task, descriptor = {}) {
    this.ensureIdle()
    const taskType = 'execution'
    const sourceTaskType = normalizeTaskType(descriptor.sourceTaskType, REPORT_TASK_TYPES)
    const reportId = String(descriptor.reportId || '')
    if (!reportId) throw new Error('AUDIT_REPORT_MISSING')
    const jobId = `${new Date().toISOString().replace(/[:.]/g, '-')}_${nanoid(8)}`
    this.coordinator.beginAudit(jobId)
    this.activeTask = { type: taskType, jobId, sourceTaskType }
    this.executionController = new AbortController()
    let jobDir
    try {
      jobDir = await this.repository.createJob(taskType, jobId)
      await this.setChannelState(taskType, {
        activeJobId: jobId,
        status: 'running',
        phase: 'validating-approvals',
        completed: 0,
        total: 0,
        phaseCompleted: 0,
        phaseTotal: 0,
        currentItem: null,
        currentItems: [],
        error: null,
        options: sanitizeOptions(taskType, { sourceTaskType, reportId }),
        startedAt: new Date().toISOString(),
        completedAt: null
      })
      const startMessage = sourceTaskType === 'anomaly' ? '开始执行异常修复' : '开始执行重复隔离'
      await this.appendLog(taskType, jobId, startMessage)
      this.logSummary(taskType, jobId, 'audit.task.start', startMessage, 'info', { phase: 'execution' })
    } catch (error) {
      this.executionController = null
      this.activeTask = null
      this.coordinator.endAudit(jobId)
      try {
        await this.setChannelState(taskType, {
          activeJobId: null,
          latestJobId: jobId,
          status: 'failed',
          phase: 'failed',
          error: error.stack || error.message,
          completedAt: new Date().toISOString()
        })
      } catch (stateError) {
        console.error('Persist execution startup failure failed because', stateError)
        this.emit('state', this.getState())
      }
      this.logSummary(taskType, jobId, 'audit.task.failed', '审计执行启动失败', 'error', { status: 'failed', errorCode: error.code || 'AUDIT_EXECUTION_START_FAILED' })
      throw error
    }
    let lastExecutionPhase = 'validating-approvals'
    const operation = (async () => {
      try {
        const result = await task({
          executionId: jobId,
          executionDir: jobDir,
          isCancelled: () => this.executionController?.signal.aborted === true,
          setProgress: patch => {
            if (patch.phase && patch.phase !== lastExecutionPhase) {
              lastExecutionPhase = patch.phase
              this.logSummary(taskType, jobId, 'audit.phase.change', `审计阶段：${patch.phase}`, 'info', { phase: patch.phase })
            }
            return this.setChannelState(taskType, patch)
          },
          appendLog: (message, level) => this.appendLog(taskType, jobId, message, level)
        })
        await this.setChannelState(taskType, {
          activeJobId: null,
          latestJobId: jobId,
          status: 'completed',
          phase: 'verified',
          currentItem: null,
          currentItems: [],
          completedAt: new Date().toISOString(),
          error: null,
          summary: result
        })
        const completionMessage = sourceTaskType === 'anomaly' && Number(result.skippedCount || 0) > 0
          ? `执行完成：修复 ${Number(result.repairedCount || 0)} 项，跳过 ${Number(result.skippedCount || 0)} 项审批失效或验证失败的异常`
          : '执行完成'
        await this.appendLog(taskType, jobId, completionMessage, Number(result.skippedCount || 0) > 0 ? 'warning' : 'info')
        this.logSummary(taskType, jobId, 'audit.task.finish', completionMessage, Number(result.skippedCount || 0) > 0 ? 'warn' : 'info', {
          status: 'completed', repairedCount: result.repairedCount, skippedCount: result.skippedCount
        })
        return result
      } catch (error) {
        const cancelled = error?.message === 'AUDIT_CANCELLED'
        await this.setChannelState(taskType, {
          activeJobId: null,
          latestJobId: jobId,
          status: cancelled ? 'interrupted' : 'failed',
          phase: cancelled ? 'cancelled' : 'failed',
          currentItem: null,
          currentItems: [],
          error: cancelled ? null : error.stack || error.message,
          completedAt: new Date().toISOString()
        })
        if (cancelled) {
          await this.appendLog(taskType, jobId, '执行已停止', 'warning')
          this.logSummary(taskType, jobId, 'audit.task.cancelled', '执行已停止', 'warn', { status: 'cancelled' })
        } else if (!error?.auditLogWritten) {
          await this.appendLog(taskType, jobId, error?.auditLogMessage || error.stack || error.message, 'error')
          this.logSummary(taskType, jobId, 'audit.task.failed', '审计执行失败', 'error', { status: 'failed', errorCode: error?.code || 'AUDIT_EXECUTION_FAILED' })
        }
        throw error
      } finally {
        this.finishActive(jobId)
      }
    })()
    this.activePromise = operation
    return await operation
  }

  async cancelActive() {
    if (!this.activeTask) return this.getState()
    const { type } = this.activeTask
    if (this.states[type].status !== 'running') return this.getState()
    await this.flushProgress()
    await this.setChannelState(type, { status: 'cancelling', phase: 'cancelling' })
    if (this.worker) this.worker.postMessage({ type: 'cancel' })
    if (this.executionController) this.executionController.abort()
    return this.getState()
  }

  async interruptForExit(timeoutMs = 5000) {
    if (!this.activeTask) return
    const task = this.activeTask
    if (this.worker) this.worker.postMessage({ type: 'cancel' })
    if (this.executionController) this.executionController.abort()
    await this.flushProgress()
    await Promise.race([
      this.worker
        ? new Promise(resolve => this.worker.once('exit', resolve))
        : this.activePromise?.catch(() => {}) || Promise.resolve(),
      new Promise(resolve => setTimeout(resolve, timeoutMs))
    ])
    if (this.worker) await this.worker.terminate().catch(() => {})
    if (this.activeTask?.jobId === task.jobId) {
      await this.setChannelState(task.type, {
        activeJobId: null,
        latestJobId: task.jobId,
        status: 'interrupted',
        phase: 'interrupted',
        completedAt: new Date().toISOString()
      })
      this.logSummary(task.type, task.jobId, 'audit.task.cancelled', '应用退出，中断审计任务', 'warn', { status: 'interrupted' })
      this.finishActive(task.jobId)
    }
  }

  async getReport(taskType) {
    normalizeTaskType(taskType, REPORT_TASK_TYPES)
    return await this.repository.getReport(taskType, this.states[taskType])
  }

  async getReview(taskType) {
    normalizeTaskType(taskType, REPORT_TASK_TYPES)
    return await this.repository.getReview(taskType, this.states[taskType])
  }

  async saveReview(taskType, review) {
    normalizeTaskType(taskType, REPORT_TASK_TYPES)
    const report = await this.getReport(taskType)
    const normalized = normalizeReview(taskType, report, review)
    return await this.repository.saveReview(taskType, this.states[taskType], normalized)
  }

  async prepareSafeAnomalyActions() {
    const report = await this.getReport('anomaly')
    if (!report) throw new Error('AUDIT_REPORT_MISSING')
    const review = await this.getReview('anomaly')
    const normalized = buildSafeAnomalyReview(report, review || { reportId: report.reportId })
    return await this.repository.saveReview('anomaly', this.states.anomaly, normalized)
  }

  async markAnomaliesResolved(reportId, anomalyIds) {
    const state = this.states.anomaly
    if (!reportId || state.latestReportId !== reportId) throw new Error('ANOMALY_REVIEW_MISMATCH')
    const resolved = new Set(state.resolvedReportId === reportId ? state.resolvedAnomalyIds || [] : [])
    for (const anomalyId of anomalyIds || []) resolved.add(String(anomalyId))
    await this.setChannelState('anomaly', {
      resolvedReportId: reportId,
      resolvedAnomalyIds: [...resolved]
    })
    return await this.getReport('anomaly')
  }

  async markReportsStale(reason = 'library-changed') {
    const staleAt = new Date().toISOString()
    for (const taskType of REPORT_TASK_TYPES) {
      if (!this.states[taskType].latestReportId) continue
      await this.setChannelState(taskType, { staleAt, staleReason: reason })
    }
    return this.getState()
  }

  async getLogs(limit = 400) {
    const perJobLimit = Math.max(20, Math.min(1000, Number(limit) || 400))
    const requests = []
    for (const taskType of TASK_TYPES) {
      const state = this.states[taskType]
      const jobIds = [...new Set([state.activeJobId, state.latestJobId, state.latestCompletedJobId].filter(Boolean))]
      for (const jobId of jobIds) requests.push(this.repository.getJobLogs(taskType, jobId, perJobLimit))
    }
    return (await Promise.all(requests))
      .flat()
      .sort((left, right) => (Date.parse(left.at) || 0) - (Date.parse(right.at) || 0))
      .slice(-perJobLimit)
  }
}

module.exports = {
  AuditWorkspaceManager,
  AuditJobManager: AuditWorkspaceManager,
  ACTIVE_STATUSES
}
