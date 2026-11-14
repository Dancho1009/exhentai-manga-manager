const path = require('path')
const { normalizeAnomalyReview } = require('./review_validator.js')
const {
  backupExecutionState,
  ensureExpectedFile,
  snapshotMetadataRows,
  restoreMetadataRows,
  createExecutionContext
} = require('./execution_common.js')
const { prepareEhviewerRepair, prepareNhentaiMetaRepair, getBookFileSnapshot } = require('./ehviewer_repair.js')
const { inspectEhviewerIdentity } = require('./archive_inspector.js')
const { buildSourceConfirmation, saveSourceConfirmations } = require('./source_confirmation.js')
const { invalidateAuditCacheEntries } = require('./cache.js')
const { mergeEffectiveBook } = require('../book_detail.js')
const { getAnomalyAction } = require('./review_validator.js')
const { metadataFingerprint, extractMetadataSourceKey, isAutomaticSourceReplacementBlocked, resolveBoundSource } = require('./utils.js')

const isSourceFileAction = action => ['repair-ehviewer', 'repair-nhentai-meta'].includes(action.type)

const selectMetadataFields = value => Object.fromEntries(
  ['title', 'title_jpn', 'tags', 'filecount', 'posted', 'filesize', 'category', 'rating']
    .filter(key => value?.[key] !== undefined)
    .map(key => [key, value[key]])
)

const selectLocalScanFields = value => Object.fromEntries(
  ['pageCount', 'bundleSize', 'mtime']
    .filter(key => value?.[key] !== undefined)
    .map(key => [key, value[key]])
)

// Keep approval validation consistent with the audit snapshot merge rule:
// an existing Metadata row is authoritative even when its URL is empty.
const normalizeApprovalUrl = value => {
  const url = typeof value === 'string' ? value.trim() : ''
  return url || null
}

const createStaleUrlError = ({ action, book, metadata, effectiveUrl }) => {
  const error = new Error(`APPROVAL_STALE_URL: ${action.bookId}`)
  error.code = 'APPROVAL_STALE_URL'
  error.auditContext = {
    bookId: action.bookId,
    repairKind: action.repairKind || null,
    actionCurrentUrl: normalizeApprovalUrl(action.currentUrl),
    mangaUrl: normalizeApprovalUrl(book?.url),
    metadataUrl: normalizeApprovalUrl(metadata?.url),
    effectiveUrl
  }
  return error
}

const REPAIR_ERROR_MESSAGES = {
  AUTOMATIC_CROSS_SOURCE_REPAIR: '旧审批试图自动覆盖非 EH/EX 来源，请重新检查或人工选择来源',
  NHENTAI_API_KEY_MISSING: '请先在设置中填写 nHentai API Key，未修改元数据',
  NHENTAI_METADATA_UNAVAILABLE: 'nHentai 元数据获取失败，未修改 URL 或元数据',
  NHENTAI_METADATA_INVALID: 'nHentai 返回的元数据与所选来源不一致，未修改数据库',
  CURRENT_GALLERY_IS_AVAILABLE_OR_UNCERTAIN: '当前 Gallery 已恢复可访问或状态不确定，原审批已失效',
  CURRENT_SITE_IS_AVAILABLE: '当前站点已恢复访问，不再需要切换域名',
  CURRENT_SITE_AVAILABILITY_UNCERTAIN: '当前站点只是网络错误或状态不确定，不能据此切换域名',
  GALLERY_VERSION_GDATA_UNAVAILABLE: '无法重新取得版本链元数据，未执行 Gallery 版本升级',
  GALLERY_VERSION_RELATION_CHANGED: 'Gallery 版本关系已经变化，原审批已失效',
  REPAIR_GDATA_UNAVAILABLE: '候选 Gallery 网页可访问，但 gdata 元数据获取失败，未修改 URL',
  REPAIR_CANDIDATE_UNAVAILABLE: '候选 Gallery 当前不可访问，原审批已失效',
  REPAIR_CANDIDATE_NETWORK_ERROR: '候选 Gallery 网络请求失败，未修改元数据，可稍后重试',
  REPAIR_CANDIDATE_SERVICE_UNAVAILABLE: '候选站点暂时不可用或请求受限，未修改元数据，可稍后重试',
  REPAIR_CANDIDATE_STATUS_UNKNOWN: '候选 Gallery 返回页面无法识别，未修改元数据，不代表已下架',
  REPAIR_CANDIDATE_AUTH_REQUIRED: '候选站点需要登录，请检查 Cookie，未修改元数据',
  REPAIR_CANDIDATE_IP_BANNED: '候选站点限制了当前 IP，未修改元数据',
  REPAIR_CANDIDATE_COPYRIGHT: '候选 Gallery 两站均提示版权下架，未执行换源',
  REPAIR_CANDIDATE_GEO_BLOCKED: '候选 Gallery 存在地区限制，未执行换源',
  REPAIR_CANDIDATE_NOT_FOUND: '候选 Gallery 两站均未找到，未执行换源',
  INVALID_REPAIR_CANDIDATE_URL: '候选 Gallery URL 无效',
  APPROVAL_STALE_SOURCE: '当前来源绑定已变化，原来源文件修复审批已失效',
  APPROVAL_STALE_URL: '当前元数据 URL 已变化，原审批已失效，请重新检查后再执行',
  APPROVAL_STALE_SIZE: '文件大小已变化，原审批已失效',
  APPROVAL_STALE_MTIME: '文件修改时间已变化，原审批已失效',
  APPROVAL_FILE_MISSING: '文件已不存在，原审批已失效',
  BOOK_MISSING: '数据库记录已不存在，原审批已失效',
  LOCAL_SCAN_PAGE_COUNT_CHANGED: '文件页数已经变化，原本地扫描修复审批已失效',
  LOCAL_SCAN_REPAIR_INVALID: '本地扫描修复数据无效，未修改数据库',
  ORPHAN_METADATA_MISSING: '孤立元数据记录已不存在，原审批已失效',
  ORPHAN_METADATA_NO_LONGER_ORPHAN: '元数据已重新关联 Manga，原删除审批已失效',
  ORPHAN_METADATA_CHANGED: '孤立元数据内容已变化，原删除审批已失效',
  STALE_METADATA_ACTION: '旧审批只包含 hash，当前 schema 要求重新生成 sourceKey 审批'
}

const SKIPPABLE_APPROVAL_ERRORS = new Set(Object.keys(REPAIR_ERROR_MESSAGES))

const getErrorCode = error => {
  const messageCode = String(error?.message || '').match(/^([A-Z][A-Z0-9_]+)(?::|$)/)?.[1]
  if (error?.code === 'ENOENT') return 'APPROVAL_FILE_MISSING'
  return SKIPPABLE_APPROVAL_ERRORS.has(error?.code)
    ? error.code
    : SKIPPABLE_APPROVAL_ERRORS.has(messageCode) ? messageCode : null
}

const createSkippedApproval = ({ anomaly, action, error, index, total }) => {
  const code = getErrorCode(error)
  if (!code) return null
  const filename = path.basename(action.filepath || '') || String(action.bookId || anomaly.id)
  const detail = error?.auditContext?.detail || null
  const detailText = formatRepairDetail(detail)
  return {
    anomalyId: String(anomaly.id),
    bookId: action.bookId ? String(action.bookId) : null,
    filepath: action.filepath || null,
    code,
    detail,
    logMessage: error?.auditLogMessage || `审批预检跳过 ${index}/${total}：${filename}；${REPAIR_ERROR_MESSAGES[code] || code}${detailText}`
  }
}

const formatRepairDetail = detail => {
  if (!detail) return ''
  if (detail.sites) return '；' + Object.entries(detail.sites).map(([site, value]) =>
    `${site === 'ehentai' ? 'E-Hentai' : 'ExHentai'}=${value.status || 'unchecked'}${value.httpStatus ? ` (HTTP ${value.httpStatus})` : ''}${value.claimant ? `，版权方=${value.claimant}` : ''}${value.region ? `，地区=${value.region}` : ''}${value.error ? `，${value.error}` : ''}`
  ).join('；')
  if (detail.metadataError) return `；${detail.metadataError}`
  if (detail.gdataStatus) return `；gdata=${detail.gdataStatus}${detail.gdataError ? ` (${detail.gdataError})` : ''}`
  if (detail.currentSiteStatus) return `；${detail.currentSite}=${detail.currentSiteStatus}，${detail.targetSite}=${detail.targetSiteStatus}`
  if (detail.versionStatus) return `；version=${detail.versionStatus}`
  if (detail.currentGdataStatus) return `；current-gdata=${detail.currentGdataStatus}，candidate-gdata=${detail.candidateGdataStatus}`
  if (detail.actualPageCount !== undefined) return `；page-count=${detail.actualPageCount}，expected=${detail.expectedPageCount}`
  if (detail.inspectionError) return `；inspection=${detail.inspectionError}`
  return ''
}

const createRepairValidationError = ({ anomaly, action, prepared, index, total }) => {
  const code = prepared?.error || 'REPAIR_AVAILABILITY_CHANGED'
  const filename = path.basename(action.filepath || '') || String(action.bookId || anomaly.id)
  const detail = prepared?.detail || null
  const detailText = formatRepairDetail(detail)
  const error = new Error(`${code}: ${filename} (${index}/${total})${detailText}`)
  error.code = code
  error.auditContext = {
    anomalyId: anomaly.id,
    bookId: action.bookId,
    filepath: action.filepath,
    currentUrl: action.currentUrl || null,
    newUrl: action.newUrl || null,
    index,
    total,
    detail
  }
  error.auditLogMessage = `审批预检失败 ${index}/${total}：${filename}；${REPAIR_ERROR_MESSAGES[code] || code}${detailText}`
  return error
}

const executeApprovedAnomalies = async ({
  anomalyReport,
  anomalyReview,
  executionId,
  executionDir,
  auditStorePath,
  Manga,
  Metadata,
  databasePath,
  metadataPath,
  collectionList,
  rendererState,
  verifyRepairAction,
  sevenZipPath,
  library,
  libraryKey = 'default',
  setProgress = async () => {},
  appendLog = async () => {},
  isCancelled = () => false
}) => {
  const review = normalizeAnomalyReview(anomalyReport, anomalyReview)
  const approvedIds = new Set(review.actionIds)
  const approvedAnomalies = (anomalyReport.anomalies || [])
    .map(item => ({ ...item, action: getAnomalyAction(item, review) }))
    .filter(item => item.action && approvedIds.has(String(item.id)))
  if (approvedAnomalies.length === 0) throw new Error('NO_APPROVED_ACTIONS')

  const context = createExecutionContext({ executionDir, auditStorePath, executionId, isCancelled, library, libraryKey })
  const { backupDir, writeActionLog, assertNotCancelled } = context
  const preparedRepairs = []
  const preparedFileRepairs = []
  const skippedItems = []
  const affectedSourceKeys = new Set()
  const sourceSnapshots = new Map()
  let databaseCommitted = false
  let metadataCommitted = false

  try {
    await setProgress({ phase: 'validating-approvals', completed: 0, total: approvedAnomalies.length, phaseCompleted: 0, phaseTotal: approvedAnomalies.length })
    let completed = 0
    for (const anomaly of approvedAnomalies) {
      assertNotCancelled()
      const action = anomaly.action
      const currentItem = {
        id: action.bookId ? String(action.bookId) : null,
        title: path.basename(action.filepath || '') || action.expectedTitle || action.sourceKey || String(action.bookId || ''),
        filepath: action.filepath || null
      }
      await setProgress({ phase: 'validating-approvals', completed, total: approvedAnomalies.length, phaseCompleted: completed, phaseTotal: approvedAnomalies.length, currentItem })
      try {
        if (action.type === 'delete-orphan-metadata') {
          const sourceKey = String(action.sourceKey || '')
          if (!sourceKey) throw Object.assign(new Error('STALE_METADATA_ACTION'), { code: 'STALE_METADATA_ACTION' })
          const metadata = await Metadata.findByPk(sourceKey, { raw: true })
          if (!metadata) throw new Error(`ORPHAN_METADATA_MISSING: ${sourceKey}`)
          const mangaReferences = await Manga.count({ where: { metadataKey: sourceKey } })
          if (mangaReferences > 0) throw new Error(`ORPHAN_METADATA_NO_LONGER_ORPHAN: ${sourceKey}`)
          if (metadataFingerprint(metadata) !== action.expectedFingerprint) {
            throw new Error(`ORPHAN_METADATA_CHANGED: ${sourceKey}`)
          }
          affectedSourceKeys.add(sourceKey)
          preparedRepairs.push({ anomaly, action, book: null, metadata, prepared: { valid: true } })
        } else {
          await ensureExpectedFile({ filepath: action.filepath, size: action.expectedSize, mtimeMs: action.expectedMtimeMs, bookType: action.bookType })
          const book = await Manga.findByPk(action.bookId, { raw: true })
          if (!book) throw new Error(`BOOK_MISSING: ${action.bookId}`)
          const metadata = book.metadataKey ? await Metadata.findByPk(book.metadataKey, { raw: true }) : null
          const effectiveBook = mergeEffectiveBook({ manga: book, metadata })
          if (action.type !== 'repair-local-scan' && !isSourceFileAction(action)) {
            const effectiveUrl = normalizeApprovalUrl(effectiveBook.url)
            const approvedUrl = normalizeApprovalUrl(action.currentUrl)
            if (approvedUrl !== effectiveUrl) throw createStaleUrlError({ action, book, metadata, effectiveUrl })
          }
          if (isAutomaticSourceReplacementBlocked(action)) throw new Error('AUTOMATIC_CROSS_SOURCE_REPAIR')
          if (isSourceFileAction(action)) {
            const source = resolveBoundSource(book)
            const expected = action.identity
            const matches = action.type === 'repair-nhentai-meta'
              ? source?.provider === 'nhentai' && source.id === String(expected.id)
              : source?.provider === 'ehentai' && source.id === String(expected.gid) && source.token === expected.token
            if (!matches) throw new Error('APPROVAL_STALE_SOURCE: ' + action.bookId)
          }
          const prepared = isSourceFileAction(action)
            ? { valid: true, identity: action.identity }
            : await verifyRepairAction?.(action)
          if (!prepared?.valid) {
            throw createRepairValidationError({ anomaly, action, prepared, index: completed + 1, total: approvedAnomalies.length })
          }
          if (action.type !== 'repair-local-scan' && !isSourceFileAction(action)) {
            const targetSourceKey = extractMetadataSourceKey(prepared.newUrl || action.newUrl)
            if (targetSourceKey) affectedSourceKeys.add(targetSourceKey)
          }
          let sourceConfirmation = null
          if (action.repairKind === 'manual-source-selection') {
            await ensureExpectedFile({ filepath: action.filepath, size: action.expectedSize, mtimeMs: action.expectedMtimeMs, bookType: action.bookType || book.type })
            if (!sourceSnapshots.has(book.id)) {
              const ehviewer = await inspectEhviewerIdentity(book, { sevenZipPath })
              const stat = await getBookFileSnapshot(book)
              sourceSnapshots.set(book.id, { ehviewer, stat: { size: stat.bundleSize, mtimeMs: stat.mtimeMs } })
            }
            sourceConfirmation = buildSourceConfirmation({
              book: { ...book, url: prepared.newUrl || action.newUrl }, ...sourceSnapshots.get(book.id), executionId
            })
          }
          if (book.metadataKey && action.type === 'repair-url') affectedSourceKeys.add(book.metadataKey)
          preparedRepairs.push({ anomaly, action, book, prepared, sourceConfirmation })
        }
      } catch (error) {
        if (error?.message === 'AUDIT_CANCELLED') throw error
        const skipped = createSkippedApproval({ anomaly, action, error, index: completed + 1, total: approvedAnomalies.length })
        if (!skipped) throw error
        skippedItems.push(skipped)
        try {
          await appendLog(skipped.logMessage, 'warning')
        } catch {}
        await writeActionLog({
          status: 'skipped',
          type: action.type,
          repairKind: action.repairKind || null,
          anomalyId: skipped.anomalyId,
          bookId: skipped.bookId,
          filepath: skipped.filepath,
          code: skipped.code,
          detail: skipped.detail
        }).catch(() => {})
      }
      completed += 1
      await setProgress({ phase: 'validating-approvals', completed, total: approvedAnomalies.length, phaseCompleted: completed, phaseTotal: approvedAnomalies.length, currentItem })
    }

    assertNotCancelled()
    if (preparedRepairs.length === 0) {
      await setProgress({ phase: 'verified', completed: approvedAnomalies.length, total: approvedAnomalies.length, phaseCompleted: approvedAnomalies.length, phaseTotal: approvedAnomalies.length, currentItem: null })
      await writeActionLog({ status: 'verified', taskType: 'anomaly', repairedCount: 0, skippedCount: skippedItems.length }).catch(() => {})
      return {
        success: true,
        taskType: 'anomaly',
        backupDir: null,
        rendererState,
        collectionList,
        movedCount: 0,
        repairedCount: 0,
        skippedCount: skippedItems.length,
        skippedItems,
        repairedAnomalyIds: []
      }
    }

    await setProgress({ phase: 'preparing-execution', completed: 0, total: preparedRepairs.length, phaseCompleted: 0, phaseTotal: preparedRepairs.length, currentItem: null })
    const changes = {
      database: preparedRepairs.some(item => item.action.type !== 'delete-orphan-metadata'),
      metadata: preparedRepairs.some(item => ['repair-url', 'delete-orphan-metadata'].includes(item.action.type))
    }
    await backupExecutionState({ backupDir, databasePath, metadataPath, rendererState, changes })
    const originalMetadataRows = await snapshotMetadataRows(Metadata, affectedSourceKeys)

    for (const repair of preparedRepairs.filter(item => isSourceFileAction(item.action))) {
      assertNotCancelled()
      const prepare = repair.action.type === 'repair-ehviewer' ? prepareEhviewerRepair : prepareNhentaiMetaRepair
      const fileRepair = await prepare({ action: repair.action, backupDir })
      repair.fileRepair = fileRepair
      preparedFileRepairs.push(fileRepair)
    }

    // Scan actions carry the inspection snapshot; file repairs must write the final snapshot last.
    preparedRepairs.sort((left, right) => Number(right.action.type === 'repair-local-scan') - Number(left.action.type === 'repair-local-scan'))
    const mangaTransaction = await Manga.sequelize.transaction()
    const metadataTransaction = await Metadata.sequelize.transaction()
    try {
      completed = 0
      for (const repair of preparedRepairs) {
        assertNotCancelled()
        const currentItem = {
          id: repair.action.bookId ? String(repair.action.bookId) : null,
          title: path.basename(repair.action.filepath || '') || repair.action.expectedTitle || repair.action.sourceKey || String(repair.action.bookId || ''),
          filepath: repair.action.filepath || null
        }
        await setProgress({ phase: 'writing-metadata', completed, total: preparedRepairs.length, phaseCompleted: completed, phaseTotal: preparedRepairs.length, currentItem })
        let nextValues
        if (repair.action.type === 'delete-orphan-metadata') {
          const deleted = await Metadata.destroy({ where: { sourceKey: repair.action.sourceKey }, transaction: metadataTransaction })
          if (deleted !== 1) throw new Error(`ORPHAN_METADATA_MISSING: ${repair.action.sourceKey}`)
          nextValues = { sourceKey: repair.action.sourceKey }
        } else {
          const book = await Manga.findByPk(repair.action.bookId, { transaction: mangaTransaction })
          if (!book) throw new Error(`BOOK_MISSING: ${repair.action.bookId}`)
          if (isSourceFileAction(repair.action)) {
            await repair.fileRepair.apply()
            const fileSnapshot = await repair.fileRepair.snapshot()
            nextValues = { bundleSize: fileSnapshot.bundleSize, mtime: fileSnapshot.mtime }
            await book.update(nextValues, { transaction: mangaTransaction })
          } else if (repair.action.type === 'repair-local-scan') {
            nextValues = selectLocalScanFields(repair.prepared.localUpdates || repair.action.updates || {})
            if (Object.keys(nextValues).length === 0) throw new Error('LOCAL_SCAN_REPAIR_INVALID')
            await book.update(nextValues, { transaction: mangaTransaction })
          } else {
            const url = repair.prepared.newUrl || repair.action.newUrl
            const sourceKey = extractMetadataSourceKey(url)
            if (!sourceKey) throw new Error('INVALID_METADATA_SOURCE_URL')
            const metadataValues = selectMetadataFields(repair.prepared.metadata || {})
            await Metadata.upsert({ sourceKey, ...metadataValues, url }, { transaction: metadataTransaction })
            nextValues = { metadataKey: sourceKey, url }
            await book.update(nextValues, { transaction: mangaTransaction })
          }
        }
        completed += 1
        await setProgress({ phase: 'writing-metadata', completed, total: preparedRepairs.length, phaseCompleted: completed, phaseTotal: preparedRepairs.length, currentItem })
        await writeActionLog({
          status: 'prepared',
          type: repair.action.type,
          anomalyId: repair.anomaly.id,
          bookId: repair.action.bookId ? String(repair.action.bookId) : null,
          ...(repair.action.bookId ? { filepath: repair.action.filepath } : {}),
          repairKind: repair.action.repairKind || null,
          ...(repair.sourceConfirmation ? { sourceConfirmation: repair.sourceConfirmation } : {}),
          ...(repair.action.type === 'delete-orphan-metadata'
            ? { sourceKey: repair.action.sourceKey }
            : isSourceFileAction(repair.action)
            ? {
                filepath: repair.action.filepath,
                entryPath: repair.action.entryPath,
                id: repair.action.identity?.id,
                gid: repair.action.identity?.gid,
                token: repair.action.identity?.token,
                backupPath: repair.fileRepair.backupPath
              }
            : repair.action.type === 'repair-local-scan'
              ? { updates: nextValues }
              : { oldUrl: repair.action.currentUrl, newUrl: nextValues.url })
        })
      }

      await metadataTransaction.commit()
      metadataCommitted = true
      await mangaTransaction.commit()
      databaseCommitted = true
    } catch (error) {
      if (!metadataTransaction.finished) await metadataTransaction.rollback().catch(() => {})
      if (!mangaTransaction.finished) await mangaTransaction.rollback().catch(() => {})
      if (changes.metadata && metadataCommitted && !databaseCommitted) {
        try {
          await restoreMetadataRows(Metadata, affectedSourceKeys, originalMetadataRows)
          metadataCommitted = false
        } catch (restoreError) {
          await writeActionLog({ status: 'recovery-required', target: 'metadata.sqlite', error: restoreError.stack || restoreError.message })
          const recoveryError = new Error(`AUDIT_RECOVERY_REQUIRED: ${backupDir}`)
          recoveryError.cause = error
          throw recoveryError
        }
      }
      for (const fileRepair of [...preparedFileRepairs].reverse()) {
        await fileRepair.rollback().catch(async restoreError => {
          await writeActionLog({ status: 'recovery-required', target: fileRepair.targetPath, error: restoreError.stack || restoreError.message })
          const recoveryError = new Error(`AUDIT_RECOVERY_REQUIRED: ${backupDir}`)
          recoveryError.cause = error
          throw recoveryError
        })
      }
      throw error
    }

    for (const fileRepair of preparedFileRepairs) {
      await fileRepair.finalize().catch(async error => {
        await writeActionLog({ status: 'cleanup-pending', target: fileRepair.targetPath, error: error.stack || error.message }).catch(() => {})
      })
    }
    await saveSourceConfirmations(auditStorePath, preparedRepairs.map(item => item.sourceConfirmation).filter(Boolean)).catch(async error => {
      await appendLog(`元数据已更新，但人工来源确认记录保存失败：${error.message}；下次检查将从成功执行日志恢复`, 'warning')
    })
    await invalidateAuditCacheEntries(
      auditStorePath,
      preparedRepairs.filter(item => isSourceFileAction(item.action) || item.action.type === 'repair-local-scan').map(item => ({
        ...item.book,
        filepath: item.action.filepath
      }))
    ).catch(async error => {
      await writeActionLog({ status: 'cache-invalidation-pending', error: error.stack || error.message }).catch(() => {})
    })

    await setProgress({ phase: 'verified', completed: approvedAnomalies.length, total: approvedAnomalies.length, phaseCompleted: approvedAnomalies.length, phaseTotal: approvedAnomalies.length, currentItem: null })
    await writeActionLog({ status: 'verified', taskType: 'anomaly', repairedCount: preparedRepairs.length, skippedCount: skippedItems.length }).catch(() => {})
    return {
      success: true,
      taskType: 'anomaly',
      backupDir,
      rendererState,
      collectionList,
      movedCount: 0,
      repairedCount: preparedRepairs.length,
      skippedCount: skippedItems.length,
      skippedItems,
      repairedAnomalyIds: preparedRepairs.map(item => String(item.anomaly.id))
    }
  } catch (error) {
    for (const fileRepair of [...preparedFileRepairs].reverse()) {
      await fileRepair.rollback().catch(() => {})
    }
    await writeActionLog({ status: 'failed', taskType: 'anomaly', error: error.stack || error.message }).catch(() => {})
    throw error
  }
}

module.exports = { executeApprovedAnomalies }
