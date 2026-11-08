const path = require('path')
const { randomUUID } = require('node:crypto')
const { createAppRuntime } = require('./runtime/app_runtime.js')
const { prepareMangaModel, prepareMetadataModel, ensureMangaPathFields } = require('./database.js')
const { createBookDetailService } = require('./book_detail.js')
const { LibraryTaskCoordinator } = require('./audit/task_coordinator.js')
const { AuditWorkspaceManager } = require('./audit/job_manager.js')
const { DedupeReviewService } = require('./audit/dedupe_review_service.js')
const { PageRecoveryManager } = require('./audit/page_recovery.js')
const { buildExecutionPreview } = require('./audit/review_validator.js')
const { executeApprovedActions } = require('./audit/action_executor.js')
const { returnTrimFileName } = require('./search_title.js')
const { buildManualSourceAction: buildManualSourceActionFromEvidence, verifyNhentaiSourceAction } = require('./audit/manual_source_action.js')
const { getBookFileSnapshot } = require('./audit/ehviewer_repair.js')
const { invalidateAuditCacheEntries } = require('./audit/cache.js')
const { inspectBookHealth } = require('./audit/archive_inspector.js')
const { extractMetadataSourceIdentity, atomicWriteJson } = require('./audit/utils.js')
const { EhentaiAvailabilityCache } = require('./ehentai_availability_cache.js')
const { isConclusiveSiteUnavailable, getGalleryVersionRelation } = require('./audit/online_decision.js')
const { checkRepairCandidate, describeAvailabilityFailure } = require('./audit/repair_availability.js')
const { searchNhentai, getNhentaiGalleryPageCount } = require('./nhentai.js')
const { searchJmComic, getJmComicInfo } = require('./jmcomic.js')
const { checkGallerySites, getGdata: getEhentaiGdata, extractGalleryIdentity: extractEhentaiIdentity,
  getSiteFromUrl: getEhentaiSiteFromUrl, isIdentityWebAvailable, hasUncertainSiteStatus,
  getGalleryMetadata: getEhentaiGalleryMetadata, toManagerMetadata: toEhentaiManagerMetadata } = require('./ehentai.js')

const normalizeAuditBookIds = values => Array.isArray(values)
  ? [...new Set(values.filter(value => typeof value === 'string' || typeof value === 'number')
    .map(value => String(value).trim()).filter(value => value && value.length <= 128))].slice(0, 20000)
  : []
const serializePageRecoveryResult = value => JSON.parse(JSON.stringify(value ?? null))
const isPageRecoveryResolved = result => Array.isArray(result.session.remainingMissingPages)
  ? result.session.remainingMissingPages.length === 0 : Number(result.health?.imageSequence?.gapCount || 0) === 0
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// Application operations are shared by Electron IPC and the HTTP server.
const createAppService = (options = {}) => {
  const runtime = options.runtime || createAppRuntime(options)
  const getSetting = options.getSetting || (() => options.setting || {})
  const Manga = options.Manga || prepareMangaModel(runtime.paths.databasePath)
  const initialMetadata = options.Metadata || (options.getMetadata ? null : prepareMetadataModel(runtime.paths.metadataPath))
  const getMetadata = options.getMetadata || (() => initialMetadata)
  const getMetadataPath = options.getMetadataPath || (() => runtime.paths.metadataPath)
  const getDatabaseReady = options.getDatabaseReady || (() => options.databaseReady || Promise.resolve())
  let collections = options.collectionList || []
  const getCollectionList = options.getCollectionList || (() => collections)
  const saveCollectionList = options.saveCollectionList || (async list => {
    await atomicWriteJson(path.join(runtime.paths.storePath, 'collectionList.json'), list)
    collections = list
  })
  const libraryTaskCoordinator = options.libraryTaskCoordinator || new LibraryTaskCoordinator()
  const auditWorkspaceManager = options.auditWorkspaceManager || new AuditWorkspaceManager({
    storePath: runtime.paths.storePath,
    coordinator: libraryTaskCoordinator,
    logger: options.logger,
    taskRegistry: options.taskRegistry
  })
  const dedupeReviewService = options.dedupeReviewService || new DedupeReviewService({ manager: auditWorkspaceManager,
    previewRoot: path.join(runtime.paths.tempPath, 'dedupe-preview'), sevenZipPath: runtime.paths.sevenZipPath })
  const aiReviewService = options.aiReviewService
  const bookDetailService = options.bookDetailService || createBookDetailService({ Manga, getMetadata })
  const pageRecoveryManager = options.pageRecoveryManager || new PageRecoveryManager({ storePath: runtime.paths.storePath,
    Manga, getSetting, sevenZipPath: runtime.paths.sevenZipPath })
  const notifyBookChanged = options.onBookChanged || (() => {})
  const notifyLibraryChanged = options.onLibraryChanged || (() => {})
  const logger = options.logger
  const taskRegistry = options.taskRegistry
  const getMainRendererState = options.getRendererState || (async () => ({ recentRead: [], viewerReadingProgress: [] }))
  const assertWritable = () => {
    if (runtime.capabilities?.canMutateLibrary === false) throw Object.assign(new Error('LIBRARY_READ_ONLY'), { code: 'LIBRARY_READ_ONLY', status: 403 })
  }
  const getAuditWorkerOptions = () => ({ library: getSetting().library || runtime.paths.libraryPath,
    databasePath: runtime.paths.databasePath, metadataPath: getMetadataPath(), auditStorePath: runtime.paths.auditPath,
    excludeFile: getSetting().excludeFile, sevenZipPath: runtime.paths.sevenZipPath })
  const withEhentaiAvailabilityCache = async task => {
    const cache = await EhentaiAvailabilityCache.open(runtime.paths.auditPath)
    try { return await task(cache) } finally { await cache.close() }
  }
  const runRecoveryOperation = async ({ name, task, total = 1, cancellable = true }, operation) => {
    const operationId = randomUUID()
    const startedAt = Date.now()
    let stopRequested = false
    let progress = { phase: 'starting', completed: 0, total }
    logger?.info('audit', `page-recovery.${name}.start`, '开始页面恢复操作', { operationId, taskType: task, progress: { phase: 'starting', total }, details: { operation: name } })
    taskRegistry?.begin({ operationId, module: 'audit', task, phase: 'starting', total, onCancel: cancellable ? () => { stopRequested = true } : undefined })
    try {
      const result = await operation(operationId, {
        shouldStop: () => stopRequested,
        onProgress: patch => {
          progress = { ...progress, ...patch }
          taskRegistry?.progress(operationId, patch)
        }
      })
      const durationMs = Date.now() - startedAt
      const counts = name === 'apply-batch'
        ? { completedCount: result.completedCount, failedCount: result.failedCount, skippedCount: result.skippedCount, awaitingCount: result.awaitingCount }
        : { completedCount: ['cancelled', 'failed'].includes(result.status) ? progress.completed : 1, failedCount: result.status === 'failed' ? 1 : 0, skippedCount: 0, awaitingCount: result.status === 'cancelled' && result.session?.status === 'awaiting-confirmation' ? 1 : 0 }
      const status = result.status === 'cancelled' ? 'cancelled' : result.status === 'failed' || counts.failedCount === total ? 'failed' : 'completed'
      const partial = counts.failedCount + counts.skippedCount + counts.awaitingCount > 0
      const phase = status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : partial ? 'partial' : 'completed'
      const level = status === 'failed' ? 'error' : status === 'cancelled' || partial ? 'warn' : 'info'
      const message = status === 'failed' ? '页面恢复操作失败' : status === 'cancelled' ? '页面恢复操作已停止' : partial ? '页面恢复操作结束，存在未完成项目' : '页面恢复操作完成'
      const errorCode = result.error?.code
      taskRegistry?.progress(operationId, { cancellable: false, phase, completed: progress.completed, total: progress.total })
      logger?.[level]('audit', `page-recovery.${name}.${status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : 'finish'}`, message, {
        operationId, taskType: task, progress: { phase, completed: progress.completed, total: progress.total }, details: { operation: name, total: progress.total, ...counts, ...(errorCode ? { errorCode } : {}), durationMs }
      })
      taskRegistry?.finish(operationId, { status, phase, completed: progress.completed, total: progress.total, current: null, ...counts, ...(errorCode ? { errorCode } : {}), durationMs })
      return result
    } catch (error) {
      const durationMs = Date.now() - startedAt
      logger?.error('audit', `page-recovery.${name}.failed`, '页面恢复操作失败', { operationId, taskType: task, details: { operation: name, errorCode: error.code || 'PAGE_RECOVERY_FAILED', durationMs } })
      taskRegistry?.finish(operationId, { status: 'failed', durationMs, errorCode: error.code || 'PAGE_RECOVERY_FAILED' })
      throw error
    }
  }

  const persistPageRecoveryApplication = async applied => {
    const session = applied.session
    const snapshot = await getBookFileSnapshot({ filepath: session.filepath, type: session.bookType })
    await Manga.update({
      pageCount: applied.health.pageCount,
      bundleSize: snapshot.bundleSize,
      mtime: snapshot.mtime
    }, { where: { id: session.bookId } })
    await invalidateAuditCacheEntries(path.join(runtime.paths.storePath, 'audit'), [session.filepath])
    return { ...applied, snapshot }
  }

  const getBookPreview = async (bookId) => {
    const setting = getSetting()
    await getDatabaseReady()
    const normalizedBookId = String(bookId || '').trim()
    if (!normalizedBookId || normalizedBookId.length > 128) return null
    const effective = await bookDetailService.getEffectiveBookById(normalizedBookId)
    if (!effective) return null
    return {
      id: effective.id,
      title: effective.title || '',
      title_jpn: effective.title_jpn || '',
      searchTitle: returnTrimFileName({ filepath: effective.filepath, type: effective.type }, setting),
      filecount: Number.isFinite(Number(effective.filecount)) ? Number(effective.filecount) : null,
      coverPath: effective.coverPath || null,
      url: effective.url || '',
      posted: effective.posted ?? null,
      mtime: effective.mtime || null
    }
  }

  const buildManualSourceAction = async (request = {}) => {
    await getDatabaseReady()
    const report = await auditWorkspaceManager.getReport('anomaly')
    if (!report || report.executable === false || String(request.reportId || '') !== report.reportId) {
      throw new Error('ANOMALY_REVIEW_MISMATCH')
    }
    const anomaly = (report.anomalies || []).find(item => String(item.id) === String(request.anomalyId || ''))
    if (!anomaly?.bookId || !anomaly.filepath) throw new Error('MANUAL_SOURCE_ANOMALY_MISSING')
    const book = await Manga.findByPk(anomaly.bookId, { raw: true })
    if (!book || book.filepath !== anomaly.filepath) throw new Error('MANUAL_SOURCE_BOOK_CHANGED')
    const actual = await getBookFileSnapshot({ filepath: book.filepath, type: book.type })
    return buildManualSourceActionFromEvidence({
      anomaly,
      source: request.source,
      actual: { filepath: book.filepath, ...actual }
    })
  }

  const fetchRecovery = async (request = {}) => {
    return runRecoveryOperation({ name: 'fetch', task: 'page-recovery-fetch' }, async (_operationId, control) => {
      try {
        await getDatabaseReady()
        const report = await auditWorkspaceManager.getReport('anomaly')
        if (!report || String(request.reportId || '') !== String(report.reportId || '')) throw new Error('PAGE_RECOVERY_REVIEW_MISMATCH')
        const result = await pageRecoveryManager.fetchSelectedPages({
          report,
          anomalyId: request.anomalyId,
          source: request.source,
          sourceUrl: request.sourceUrl,
          nhentaiId: request.nhentaiId,
          jmcomicId: request.jmcomicId,
          sourceOffset: request.sourceOffset,
          pageNumbers: request.pageNumbers,
          includeBoundaryPages: request.includeBoundaryPages === true
        }, control)
        return serializePageRecoveryResult(result)
      } catch (error) {
        if (!control.shouldStop()) throw error
        return {
          status: 'failed',
          session: null,
          error: { code: error.code || 'PAGE_RECOVERY_FAILED', message: String(error.message || error) },
          stopRequested: true
        }
      }
    })
  }

  const getRecoveryState = async ({ recoveryId }) => {
    return serializePageRecoveryResult(await pageRecoveryManager.getSession(recoveryId))
  }

  const getLatestRecovery = async (request = {}) => {
    await getDatabaseReady()
    return serializePageRecoveryResult(await pageRecoveryManager.getLatestSession(request))
  }

  const listLatestRecovery = async (request = {}) => {
    await getDatabaseReady()
    return serializePageRecoveryResult(await pageRecoveryManager.listLatestSessionSummaries(request))
  }

  const cancelRecovery = async ({ recoveryId }) => {
    return serializePageRecoveryResult(await pageRecoveryManager.cancel(recoveryId))
  }

  const cleanupRecovery = async ({ recoveryId }) => {
    return serializePageRecoveryResult(await pageRecoveryManager.cleanup(recoveryId))
  }

  const applyRecovery = async (request = {}) => {
    return runRecoveryOperation({ name: 'apply', task: 'page-recovery-apply', cancellable: false }, async () => {
      assertWritable()
      await getDatabaseReady()
      const report = await auditWorkspaceManager.getReport('anomaly')
      const canContinuePageRecovery = report?.staleReason === 'page-recovery'
      if (!report || (report.stale && !canContinuePageRecovery) || String(request.reportId || '') !== String(report.reportId || '')) throw new Error('PAGE_RECOVERY_REVIEW_MISMATCH')
      const result = await libraryTaskCoordinator.runMutation('page-recovery', async () => {
        const applied = await pageRecoveryManager.apply({
          report,
          recoveryId: request.recoveryId,
          candidateIds: request.candidateIds,
          confirmPageMapping: request.confirmPageMapping === true
        })
        return await persistPageRecoveryApplication(applied)
      })
      const resolved = isPageRecoveryResolved(result)
      if (resolved) await auditWorkspaceManager.markAnomaliesResolved(report.reportId, [String(result.session.anomalyId)])
      await auditWorkspaceManager.markReportsStale('page-recovery')
      bookDetailService.invalidateTagCatalog()
      await notifyBookChanged({ bookId: result.session.bookId })
      await notifyLibraryChanged()
      return serializePageRecoveryResult({ ...result, resolved })
    })
  }

  const applyRecoveryBatch = async (request = {}) => {
    assertWritable()
    await getDatabaseReady()
    const report = await auditWorkspaceManager.getReport('anomaly')
    const canContinuePageRecovery = report?.staleReason === 'page-recovery'
    if (!report || (report.stale && !canContinuePageRecovery) || String(request.reportId || '') !== String(report.reportId || '')) throw new Error('PAGE_RECOVERY_REVIEW_MISMATCH')
    const anomalyIds = [...new Set((Array.isArray(request.anomalyIds) ? request.anomalyIds : [])
      .map(value => String(value || '').trim())
      .filter(Boolean))].slice(0, 2000)
    if (!anomalyIds.length) throw new Error('PAGE_RECOVERY_BATCH_SELECTION_EMPTY')
    return runRecoveryOperation({ name: 'apply-batch', task: 'page-recovery-batch', total: anomalyIds.length }, async (operationId, control) => {
      const batch = await libraryTaskCoordinator.runMutation('page-recovery-batch', async () => {
        const summaries = await pageRecoveryManager.listLatestSessionSummaries({
          reportId: report.reportId,
          anomalyIds
        })
        const summaryByAnomalyId = new Map((summaries || []).map(item => [String(item.anomalyId), item]))
        const results = []
        for (const [index, anomalyId] of anomalyIds.entries()) {
          if (control.shouldStop()) break
          try {
            const summary = summaryByAnomalyId.get(anomalyId)
            const session = summary
              ? await pageRecoveryManager.getLatestSession({ reportId: report.reportId, anomalyId, recoveryId: summary.recoveryId })
              : null
            if (!session) {
              results.push({ anomalyId, status: 'skipped', reason: 'PAGE_RECOVERY_SESSION_MISSING' })
              continue
            }
            if (session.status !== 'awaiting-confirmation') {
              results.push({ anomalyId, recoveryId: session.recoveryId, status: 'skipped', reason: 'PAGE_RECOVERY_SESSION_NOT_READY' })
              continue
            }
            if (session.batchWriteBackSupported !== true) {
              results.push({ anomalyId, recoveryId: session.recoveryId, status: 'skipped', reason: session.batchWriteBackReason || 'PAGE_RECOVERY_BATCH_MAPPING_UNCERTAIN' })
              continue
            }
            const candidateIds = (session.candidates || [])
              .filter(candidate => candidate.status === 'downloaded')
              .map(candidate => candidate.id)
            if (!candidateIds.length) {
              results.push({ anomalyId, recoveryId: session.recoveryId, status: 'skipped', reason: 'PAGE_RECOVERY_CANDIDATE_SELECTION_EMPTY' })
              continue
            }
            const applied = await pageRecoveryManager.apply({
              report,
              recoveryId: session.recoveryId,
              candidateIds,
              confirmPageMapping: false
            })
            const persisted = await persistPageRecoveryApplication(applied)
            const resolved = isPageRecoveryResolved(persisted)
            await notifyBookChanged({ bookId: persisted.session.bookId })
            results.push({
              anomalyId,
              recoveryId: persisted.session.recoveryId,
              bookId: persisted.session.bookId,
              status: resolved ? 'completed' : 'awaiting-confirmation',
              resolved,
              pageCount: persisted.health.pageCount,
              remainingMissingPages: persisted.session.remainingMissingPages || []
            })
          } catch (error) {
            results.push({ anomalyId, status: 'failed', reason: String(error?.message || error) })
          } finally {
            control.onProgress({ phase: 'apply', completed: results.length, total: anomalyIds.length, current: anomalyId, cancellable: true })
          }
        }
        const stopRequested = control.shouldStop()
        control.onProgress({ phase: stopRequested ? 'stopping' : 'finalizing', completed: results.length, total: anomalyIds.length, current: null, cancellable: false })
        return results
      })

      const completed = batch.filter(item => item.status === 'completed')
      const awaiting = batch.filter(item => item.status === 'awaiting-confirmation')
      const resolvedIds = completed.filter(item => item.resolved).map(item => String(item.anomalyId))
      if (resolvedIds.length) await auditWorkspaceManager.markAnomaliesResolved(report.reportId, resolvedIds)
      if (completed.length || awaiting.length) {
        await auditWorkspaceManager.markReportsStale('page-recovery')
        bookDetailService.invalidateTagCatalog()
        await notifyLibraryChanged()
      }
      const failedCount = batch.filter(item => item.status === 'failed').length
      const status = control.shouldStop() ? 'cancelled' : failedCount === anomalyIds.length ? 'failed' : 'completed'
      const result = serializePageRecoveryResult({
        results: batch,
        status,
        completedCount: completed.length,
        appliedCount: completed.length + awaiting.length,
        awaitingCount: awaiting.length,
        skippedCount: batch.filter(item => item.status === 'skipped').length,
        failedCount
      })
      return result
    })
  }

  const startAnomaly = async (request = {}) => {
    const setting = getSetting()
    await getDatabaseReady()
    const onlinePolicy = request.workflow === 'standard'
      ? (['conflicts', 'urls', 'ehviewer'].includes(request.onlinePolicy) ? request.onlinePolicy : 'conflicts')
      : (['conflicts', 'urls', 'ehviewer'].includes(request.onlinePolicy) ? request.onlinePolicy : 'none')
    return await auditWorkspaceManager.startAnomaly({
      ...getAuditWorkerOptions(),
      workflow: request.workflow === 'standard' ? 'standard' : 'legacy',
      forceLocal: Boolean(request.forceLocal),
      onlinePolicy,
      onlineBookIds: normalizeAuditBookIds(request.onlineBookIds),
      forceOnline: Boolean(request.forceOnline),
      ehentaiSetting: {
        proxy: setting.proxy,
        requireGap: setting.requireGap,
        igneous: setting.igneous,
        ipb_pass_hash: setting.ipb_pass_hash,
        ipb_member_id: setting.ipb_member_id,
        star: setting.star
      }
    })
  }

  const startDedupe = async (request = {}) => {
    await getDatabaseReady()
    const requestedPairs = Array.isArray(request.semanticPairs)
      ? request.semanticPairs
        .filter(pair => pair && pair.leftId != null && pair.rightId != null && String(pair.leftId) !== String(pair.rightId))
        .map(pair => ({ leftId: String(pair.leftId), rightId: String(pair.rightId), ...(pair.relation ? { relation: String(pair.relation) } : {}) }))
      : request.aiRunId ? await aiReviewService.getValidCandidatePairs({ runId: String(request.aiRunId) }) : []
    const coveragePairs = Array.isArray(request.coveragePairs)
      ? request.coveragePairs.filter(pair => pair && pair.leftId != null && pair.rightId != null && String(pair.leftId) !== String(pair.rightId))
        .map(pair => ({ leftId: String(pair.leftId), rightId: String(pair.rightId), relation: String(pair.relation || '') }))
      : request.aiRunId ? await aiReviewService.getValidCoveragePairs({ runId: String(request.aiRunId) }) : []
    return await auditWorkspaceManager.startDedupe({
      ...getAuditWorkerOptions(),
      scanMode: request.scanMode === 'full' ? 'full' : 'daily',
      forceRecompute: Boolean(request.forceRecompute || request.forceContent),
      semanticPairs: requestedPairs,
      coveragePairs,
      aiRunId: request.aiRunId ? String(request.aiRunId) : null,
      aiSource: request.aiSource || (request.aiRunId ? 'ai-discovery' : null),
      aiPartial: request.aiPartial === true,
      candidatePairs: Array.isArray(request.candidatePairs) ? request.candidatePairs : undefined,
      groupIds: normalizeAuditBookIds(request.groupIds),
      reportId: String(request.reportId || '')
    })
  }

  const clearInspectionRecords = async () => {
    if (aiReviewService?.running) throw new Error('AI_ALREADY_RUNNING')
    const state = await auditWorkspaceManager.clearInspectionRecords()
    await aiReviewService?.clear()
    return state
  }

  const prepareSafeActions = async () => {
    const setting = getSetting()
    await getDatabaseReady()
    const review = await auditWorkspaceManager.prepareSafeAnomalyActions()
    const report = await auditWorkspaceManager.getReport('anomaly')
    const preview = buildExecutionPreview({ taskType: 'anomaly', report, review, library: setting.library })
    return { review, preview }
  }

  const getExecutionPreview = async (request = {}) => {
    await getDatabaseReady()
    const setting = getSetting()
    const collectionList = getCollectionList()
    const taskType = ['anomaly', 'dedupe'].includes(request.taskType) ? request.taskType : null
    if (!taskType) throw new Error(`INVALID_AUDIT_TASK_TYPE: ${request.taskType}`)
    const [report, review] = await Promise.all([
      auditWorkspaceManager.getReport(taskType),
      auditWorkspaceManager.getReview(taskType)
    ])
    if (request.reportId !== report?.reportId) throw new Error(`${taskType.toUpperCase()}_REVIEW_MISMATCH`)
    const registeredBooks = taskType === 'dedupe' ? await Manga.findAll({ attributes: ['id', 'filepath'], raw: true }) : []
    const preview = buildExecutionPreview({ taskType, report, review, library: setting.library, collectionList, registeredBooks })
    return taskType === 'dedupe' ? await dedupeReviewService.enrichExecutionPreview(preview) : preview
  }

  const executeApproved = async (request = {}) => {
    assertWritable()
    await getDatabaseReady()
    const setting = getSetting()
    const Metadata = getMetadata()
    const collectionList = getCollectionList()
    const taskType = ['anomaly', 'dedupe'].includes(request.taskType) ? request.taskType : null
    if (!taskType) throw new Error(`INVALID_AUDIT_TASK_TYPE: ${request.taskType}`)
    const reportId = String(request.reportId || '')
    if (!reportId) throw new Error('AUDIT_REPORT_MISSING')
    const rendererState = await getMainRendererState()
    const result = await auditWorkspaceManager.runExecution(async execution => {
      const [report, review] = await Promise.all([
        auditWorkspaceManager.getReport(taskType),
        auditWorkspaceManager.getReview(taskType)
      ])
      if (report?.reportId !== reportId || review?.reportId !== reportId) throw new Error(`${taskType.toUpperCase()}_REVIEW_MISMATCH`)
      return await executeApprovedActions({
        taskType,
        anomalyReport: taskType === 'anomaly' ? report : null,
        anomalyReview: taskType === 'anomaly' ? review : null,
        dedupeReport: taskType === 'dedupe' ? report : null,
        dedupeReview: taskType === 'dedupe' ? review : null,
        executionId: execution.executionId,
        executionDir: execution.executionDir,
        auditStorePath: path.join(runtime.paths.storePath, 'audit'),
        sevenZipPath: runtime.paths.sevenZipPath,
        Manga,
        Metadata,
        databasePath: runtime.paths.databasePath,
        metadataPath: getMetadataPath(),
        collectionList,
        saveCollectionList: saveCollectionList,
        library: setting.library,
        rendererState,
        setProgress: execution.setProgress,
        appendLog: execution.appendLog,
        isCancelled: execution.isCancelled,
        verifyRepairAction: async action => {
          if (action.type === 'repair-local-scan') {
            const expectedPageCount = Number(action.expectedPageCount)
            const updates = action.updates && typeof action.updates === 'object' ? action.updates : null
            if (!updates || !Number.isFinite(Number(updates.bundleSize)) || !updates.mtime ||
              (action.expectedPageCount !== null && action.expectedPageCount !== undefined && !Number.isFinite(expectedPageCount))) {
              return { valid: false, error: 'LOCAL_SCAN_REPAIR_INVALID' }
            }
            try {
              const health = await inspectBookHealth(
                { filepath: action.filepath, type: action.bookType },
                { sevenZipPath: runtime.paths.sevenZipPath }
              )
              if (action.expectedPageCount !== null && action.expectedPageCount !== undefined && health.pageCount !== expectedPageCount) {
                return {
                  valid: false,
                  error: 'LOCAL_SCAN_PAGE_COUNT_CHANGED',
                  detail: { expectedPageCount, actualPageCount: health.pageCount }
                }
              }
              return {
                valid: true,
                localUpdates: {
                  ...updates,
                  ...(action.expectedPageCount !== null && action.expectedPageCount !== undefined
                    ? { pageCount: health.pageCount }
                    : {})
                }
              }
            } catch (error) {
              return {
                valid: false,
                error: 'LOCAL_SCAN_REPAIR_INVALID',
                detail: { inspectionError: error.message }
              }
            }
          }
          if (action.type === 'repair-url' && extractMetadataSourceIdentity(action.newUrl)?.provider === 'nhentai') {
            return await verifyNhentaiSourceAction({ action, setting, storePath: runtime.paths.storePath })
          }
          return await withEhentaiAvailabilityCache(async cache => {
          if (action.type === 'repair-ehviewer') {
            const currentIdentity = extractEhentaiIdentity(action.currentUrl)
            if (!currentIdentity || currentIdentity.gid !== String(action.identity?.gid) || currentIdentity.token !== String(action.identity?.token || '').toLowerCase()) {
              return { valid: false, error: 'EHVIEWER_RECOVERY_IDENTITY_CHANGED' }
            }
            let currentGdata = await getEhentaiGdata({ ...currentIdentity, setting })
            if (['network-error', 'service-unavailable', 'unknown'].includes(currentGdata.status)) {
              await wait(1000)
              currentGdata = await getEhentaiGdata({ ...currentIdentity, setting })
            }
            if (currentGdata.status !== 'available') {
              return {
                valid: false,
                error: 'EHVIEWER_RECOVERY_GDATA_UNAVAILABLE',
                detail: { gdataStatus: currentGdata.status, gdataError: currentGdata.error || null }
              }
            }
            return { valid: true, identity: currentIdentity }
          }
          const candidateIdentity = extractEhentaiIdentity(action.newUrl)
          if (!candidateIdentity) return { valid: false, error: 'INVALID_REPAIR_CANDIDATE_URL' }
          const candidateCheck = await checkRepairCandidate({ url: action.newUrl, setting, cache })
          if (!candidateCheck.valid) return candidateCheck
          const candidate = candidateCheck.candidate
          const currentIdentity = extractEhentaiIdentity(action.currentUrl)
          const identityChanged = currentIdentity && (
            currentIdentity.gid !== candidateIdentity.gid || currentIdentity.token !== candidateIdentity.token
          )
          let verifiedCandidateGdata = null
          if (currentIdentity && !identityChanged) {
            const currentSite = getEhentaiSiteFromUrl(action.currentUrl)
            const targetSite = getEhentaiSiteFromUrl(action.newUrl)
            const currentSiteStatus = candidate.sites?.[currentSite]?.status
            const targetSiteStatus = candidate.sites?.[targetSite]?.status
            if (action.repairKind !== 'manual-source-selection' && currentSiteStatus === 'available') {
              return {
                valid: false,
                error: 'CURRENT_SITE_IS_AVAILABLE',
                detail: { currentSite, currentSiteStatus, targetSite, targetSiteStatus }
              }
            }
            if (action.repairKind !== 'manual-source-selection' && !isConclusiveSiteUnavailable(currentSiteStatus)) {
              return {
                valid: false,
                error: 'CURRENT_SITE_AVAILABILITY_UNCERTAIN',
                detail: { currentSite, currentSiteStatus, targetSite, targetSiteStatus }
              }
            }
            if (action.repairKind !== 'manual-source-selection' && targetSiteStatus !== 'available') {
              return describeAvailabilityFailure(candidate, [targetSite])
            }
          } else if (identityChanged && action.repairKind === 'gallery-version-upgrade') {
            const fetchVersionGdata = async identity => {
              let result = await getEhentaiGdata({ ...identity, setting })
              if (['network-error', 'service-unavailable', 'unknown'].includes(result.status)) {
                await wait(1000)
                result = await getEhentaiGdata({ ...identity, setting })
              }
              return result
            }
            const [currentGdata, candidateGdata] = await Promise.all([
              fetchVersionGdata(currentIdentity),
              fetchVersionGdata(candidateIdentity)
            ])
            if (currentGdata.status !== 'available' || candidateGdata.status !== 'available') {
              return {
                valid: false,
                error: 'GALLERY_VERSION_GDATA_UNAVAILABLE',
                detail: { currentGdataStatus: currentGdata.status, candidateGdataStatus: candidateGdata.status }
              }
            }
            const versionRelation = getGalleryVersionRelation({
              currentMetadata: currentGdata.metadata,
              candidateMetadata: candidateGdata.metadata,
              currentIdentity,
              candidateIdentity
            })
            if (versionRelation.status !== 'candidate-latest') {
              return { valid: false, error: 'GALLERY_VERSION_RELATION_CHANGED', detail: { versionStatus: versionRelation.status } }
            }
            verifiedCandidateGdata = candidateGdata
          } else if (identityChanged && action.repairKind !== 'manual-source-selection') {
            const current = await checkGallerySites({
              ...currentIdentity,
              preferredSite: getEhentaiSiteFromUrl(action.currentUrl) || 'exhentai',
              strategy: 'both',
              force: true,
              setting,
              cache
            })
            if (isIdentityWebAvailable(current) || hasUncertainSiteStatus(current)) {
              return { valid: false, error: 'CURRENT_GALLERY_IS_AVAILABLE_OR_UNCERTAIN' }
            }
          }
          let metadataResult = verifiedCandidateGdata
            ? { ...candidate, gdata: verifiedCandidateGdata }
            : await getEhentaiGalleryMetadata({
                 ...candidateIdentity,
                 preferredSite: candidate.preferredSite,
                 forceAvailability: false,
                 forceGdata: true,
                 setting,
                 cache
              })
          if (['network-error', 'service-unavailable', 'unknown'].includes(metadataResult.gdata.status)) {
            await wait(1000)
            metadataResult = await getEhentaiGalleryMetadata({
               ...candidateIdentity,
               preferredSite: candidate.preferredSite,
               forceAvailability: false,
               forceGdata: true,
               setting,
               cache
            })
          }
          if (metadataResult.gdata.status !== 'available') {
            return {
              valid: false,
              error: 'REPAIR_GDATA_UNAVAILABLE',
              detail: {
                gdataStatus: metadataResult.gdata.status,
                gdataError: metadataResult.gdata.error || null
              }
            }
          }
          return {
            valid: true,
            newUrl: metadataResult.preferredUrl,
            metadata: toEhentaiManagerMetadata(metadataResult.gdata.metadata)
          }
          })
        }
      })
    }, { sourceTaskType: taskType, reportId })
    const libraryChanged = taskType !== 'anomaly' || Number(result.repairedCount || 0) > 0
    if (taskType === 'anomaly') {
      await auditWorkspaceManager.markAnomaliesResolved(reportId, result.repairedAnomalyIds || [])
      await auditWorkspaceManager.saveReview('anomaly', { reportId, actionIds: [] })
    } else {
      const dedupeReview = await auditWorkspaceManager.getReview('dedupe')
      await auditWorkspaceManager.saveReview('dedupe', { reportId, selections: {},
        decisions: Object.fromEntries(Object.entries(dedupeReview?.decisions || {}).filter(([, decision]) => decision.disposition !== 'duplicate')),
        quarantineRoot: dedupeReview?.quarantineRoot || '' })
    }
    if (libraryChanged) {
      await auditWorkspaceManager.markReportsStale(`${taskType}-execution:${result.taskType || taskType}`)
      bookDetailService.invalidateTagCatalog()
      await notifyLibraryChanged({ rendererState: result.rendererState })
    }
    return result
  }

  return {
    runtime, Manga, get Metadata() { return getMetadata() }, libraryTaskCoordinator, auditWorkspaceManager,
    dedupeReviewService, pageRecoveryManager, bookDetailService, aiReviewService,
    getRuntime: () => runtime, getSetting, getAuditWorkerOptions,
    initialize: async () => {
      await runtime.ensureDirectories()
      await getDatabaseReady()
      if (!options.Manga) {
        await Promise.all([Manga.sync(), getMetadata().sync()])
        await ensureMangaPathFields(Manga, { libraryRoot: runtime.paths.libraryPath, libraryKey: runtime.libraryKey, toLocalPath: runtime.toLocalPath })
      }
      await auditWorkspaceManager.initialize()
    },
    close: async () => {
      await Promise.all([...new Set([Manga.sequelize, getMetadata()?.sequelize])].filter(Boolean).map(database => database.close()))
    },
    getWorkspaceState: () => auditWorkspaceManager.getState(),
    getReport: taskType => auditWorkspaceManager.getReport(taskType),
    getReview: taskType => auditWorkspaceManager.getReview(taskType),
    getLogs: limit => auditWorkspaceManager.getLogs(Math.min(1000, Math.max(20, Number(limit) || 400))),
    saveReview: (taskType, review) => auditWorkspaceManager.saveReview(taskType, review || {}),
    cancelActive: () => auditWorkspaceManager.cancelActive(),
    getDedupeComparison: request => dedupeReviewService.getComparison(request || {}),
    getDedupePreview: (ownerId, request) => dedupeReviewService.preview(ownerId, request || {}),
    cleanupDedupePreview: ownerId => dedupeReviewService.cleanup(ownerId),
    getDedupeHistory: () => dedupeReviewService.getHistory(),
    getBookPreview, buildManualSourceAction, startAnomaly, startDedupe, clearInspectionRecords,
    prepareSafeActions, getExecutionPreview, executeApproved,
    pageRecovery: {
      fetch: fetchRecovery, getState: getRecoveryState, getLatest: getLatestRecovery,
      listLatest: listLatestRecovery, cancel: cancelRecovery, cleanup: cleanupRecovery,
      apply: applyRecovery, applyBatch: applyRecoveryBatch,
      searchNhentai: request => searchNhentai({ ...request, setting: getSetting() }),
      getNhentaiPageCount: request => getNhentaiGalleryPageCount({ ...request, setting: getSetting() }),
      searchJmComic: request => searchJmComic({ ...request, setting: getSetting() }),
      getJmComicPageCount: request => getJmComicInfo({ ...request, setting: getSetting() })
    }
  }
}

module.exports = { createAppService, normalizeAuditBookIds }
