const path = require('path')
const { extractMetadataSourceIdentity, isSameMetadataSource, normalizePath } = require('./utils.js')
const { relativeLibraryPath } = require('../runtime/app_runtime.js')
const { MANUAL_SOURCE_ANOMALY_TYPES } = require('./manual_source_action.js')
const { getBatchSafeActionIds } = require('./action_policy.js')
const { isEligiblePair, findEquivalentKeeperId, planDedupeOperations } = require('./dedupe_execution_plan.js')

const SUPPORTED_ANOMALY_ACTIONS = new Set(['repair-url', 'repair-ehviewer', 'repair-nhentai-meta', 'repair-local-scan', 'delete-orphan-metadata'])

const normalizeId = value => String(value ?? '').trim()

const ensureMatchingReport = (report, review, taskType) => {
  if (!report?.reportId) throw new Error('AUDIT_REPORT_MISSING')
  if (review?.reportId !== report.reportId) throw new Error(`${taskType.toUpperCase()}_REVIEW_MISMATCH`)
}

const getRepairKind = anomaly => {
  if (anomaly?.action?.repairKind) return anomaly.action.repairKind
  const current = extractMetadataSourceIdentity(anomaly?.action?.currentUrl)
  const candidate = extractMetadataSourceIdentity(anomaly?.action?.newUrl)
  return isSameMetadataSource(current, candidate)
    ? 'same-identity-domain-switch'
    : 'identity-replacement'
}

const getAnomalyAction = (anomaly, review = {}) => {
  const manualAction = review?.manualActions?.[normalizeId(anomaly?.id)]
  return manualAction?.type ? manualAction : anomaly?.action || null
}

const normalizeManualActions = (report, review = {}) => {
  const anomalies = new Map((report?.anomalies || []).map(item => [normalizeId(item.id), item]))
  const manualActions = {}
  const rawActions = review.manualActions && typeof review.manualActions === 'object' ? review.manualActions : {}
  for (const [rawId, rawAction] of Object.entries(rawActions)) {
    const id = normalizeId(rawId)
    const anomaly = anomalies.get(id)
    if (!anomaly || !MANUAL_SOURCE_ANOMALY_TYPES.has(anomaly.type)) throw new Error(`MANUAL_SOURCE_ANOMALY_MISSING: ${id}`)
    if (!rawAction || rawAction.type !== 'repair-url' || rawAction.repairKind !== 'manual-source-selection' ||
      !['current', 'ehviewer'].includes(rawAction.source) || String(rawAction.anomalyId) !== id) {
      throw new Error(`INVALID_MANUAL_SOURCE_ACTION: ${id}`)
    }
    const expectedIdentity = rawAction.source === 'current'
      ? extractMetadataSourceIdentity(anomaly.evidence?.currentUrl || anomaly.evidence?.url)
      : extractMetadataSourceIdentity(`https://exhentai.org/g/${anomaly.evidence?.ehviewer?.gid || ''}/${anomaly.evidence?.ehviewer?.token || ''}/`)
    const actionIdentity = extractMetadataSourceIdentity(rawAction.newUrl)
    const actionCurrentIdentity = extractMetadataSourceIdentity(rawAction.currentUrl)
    if (!isSameMetadataSource(expectedIdentity, actionIdentity) ||
      (rawAction.source === 'current' && !isSameMetadataSource(actionCurrentIdentity, expectedIdentity))) {
      throw new Error(`INVALID_MANUAL_SOURCE_TARGET: ${id}`)
    }
    manualActions[id] = {
      ...rawAction,
      anomalyId: id,
      bookId: rawAction.bookId ? String(rawAction.bookId) : anomaly.bookId ? String(anomaly.bookId) : null,
      filepath: rawAction.filepath || anomaly.filepath || null
    }
  }
  return manualActions
}

const normalizeAnomalyReview = (report, review = {}) => {
  ensureMatchingReport(report, review, 'anomaly')
  const actionIds = [...new Set((review.actionIds || []).map(normalizeId).filter(Boolean))]
  const manualActions = normalizeManualActions(report, review)
  if (actionIds.length > 0 && report.executable === false) throw new Error('ANOMALY_REPORT_NOT_EXECUTABLE')

  const actions = new Map((report.anomalies || [])
    .map(item => [normalizeId(item.id), item]))
  for (const actionId of actionIds) {
    const anomaly = actions.get(actionId)
    const action = getAnomalyAction(anomaly, { manualActions })
    if (!anomaly || !action) throw new Error(`ANOMALY_ACTION_MISSING: ${actionId}`)
    if (!SUPPORTED_ANOMALY_ACTIONS.has(action.type)) {
      throw new Error(`UNSUPPORTED_ANOMALY_ACTION: ${action.type}`)
    }
    if (action.type === 'delete-orphan-metadata' && (
      anomaly.type !== 'orphan-metadata' ||
      !normalizeId(action.sourceKey) ||
      normalizeId(action.sourceKey) !== normalizeId(anomaly.sourceKey) ||
      Object.hasOwn(action, 'metadataHash') ||
      !String(action.expectedFingerprint || '').trim()
    )) {
      throw new Error(`INVALID_ORPHAN_METADATA_ACTION: ${actionId}`)
    }
  }

  const selectedActions = actionIds.map(id => ({ anomaly: actions.get(id), action: getAnomalyAction(actions.get(id), { manualActions }) }))
  const fileActions = new Map(selectedActions
    .filter(({ action }) => ['repair-ehviewer', 'repair-nhentai-meta'].includes(action.type))
    .map(({ anomaly, action }) => [String(action.bookId || anomaly.bookId), action]))
  for (const { anomaly, action } of selectedActions) {
    if (action.type !== 'repair-url') continue
    const fileAction = fileActions.get(String(action.bookId || anomaly.bookId))
    if (!fileAction) continue
    const target = { provider: fileAction.type === 'repair-ehviewer' ? 'ehentai' : 'nhentai',
      id: String(fileAction.identity.gid || fileAction.identity.id), token: fileAction.identity.token || null }
    if (!isSameMetadataSource(target, extractMetadataSourceIdentity(action.newUrl))) {
      throw new Error('SOURCE_FILE_REPAIR_CONFLICT: 同一本书的来源文件修复与换源目标不同，请只选择其中一种操作')
    }
  }

  return {
    reportId: report.reportId,
    actionIds,
    manualActions
  }
}

const buildSafeAnomalyReview = (report, review = {}) => {
  ensureMatchingReport(report, review, 'anomaly')
  return normalizeAnomalyReview(report, {
    ...review,
    actionIds: getBatchSafeActionIds(report)
  })
}

const normalizeDedupeReview = (report, review = {}) => {
  ensureMatchingReport(report, review, 'dedupe')
  const groups = new Map((report.groups || []).map(group => [normalizeId(group.id), group]))
  const selections = {}
  const decisions = {}
  const retained = new Set()
  const quarantineOwners = new Map()
  const register = (group, keepId, quarantineIds) => {
    if (report.executable === false) throw new Error('DEDUPE_REPORT_NOT_EXECUTABLE')
    const itemIds = new Set(group.items.map(item => normalizeId(item.id)))
    if ((keepId && !itemIds.has(keepId)) || !quarantineIds.length || quarantineIds.includes(keepId) || quarantineIds.some(id => !itemIds.has(id))) throw new Error('INVALID_DUPLICATE_SELECTION: ' + group.id)
    if (keepId && quarantineOwners.has(keepId)) throw new Error('OVERLAPPING_DUPLICATE_SELECTION: ' + keepId)
    if (keepId) retained.add(keepId)
    for (const bookId of quarantineIds) {
      if (retained.has(bookId) || quarantineOwners.has(bookId)) throw new Error('OVERLAPPING_DUPLICATE_SELECTION: ' + bookId)
      quarantineOwners.set(bookId, group.id)
    }
  }
  for (const [rawGroupId, value] of Object.entries(review.decisions || {})) {
    const groupId = normalizeId(rawGroupId)
    const group = groups.get(groupId)
    if (!group) throw new Error('DUPLICATE_GROUP_MISSING: ' + groupId)
    if (!['duplicate', 'different-version', 'not-duplicate', 'deferred'].includes(value?.disposition)) throw new Error('INVALID_DUPLICATE_DECISION: ' + groupId)
    if (group.evidenceRevision && value.evidenceRevision !== group.evidenceRevision) throw new Error('DUPLICATE_EVIDENCE_CHANGED: ' + groupId)
    const keepIds = [...new Set((value.keepIds || []).map(normalizeId))]
    const itemIds = new Set(group.items.map(item => normalizeId(item.id)))
    if (keepIds.some(id => !itemIds.has(id))) throw new Error('INVALID_DUPLICATE_SELECTION: ' + groupId)
    const checkboxSelection = value.disposition === 'duplicate' && value.selectionMode === 'checkbox'
    const quarantineIds = checkboxSelection
      ? group.items.map(item => normalizeId(item.id)).filter(id => !keepIds.includes(id))
      : value.disposition === 'duplicate' ? Object.keys(value.quarantineToKeep || {}).map(normalizeId) : []
    if (value.disposition === 'duplicate' && (!quarantineIds.length || checkboxSelection && !keepIds.length)) throw new Error('INVALID_DUPLICATE_SELECTION: ' + groupId)
    const quarantineToKeep = checkboxSelection
      ? Object.fromEntries(quarantineIds.flatMap(id => {
          const keeper = findEquivalentKeeperId(group, id, keepIds)
          return keeper ? [[id, keeper]] : []
        }))
      : value.disposition === 'duplicate' ? Object.fromEntries(Object.entries(value.quarantineToKeep || {}).map(([id, keep]) => [normalizeId(id), normalizeId(keep)])) : {}
    if (checkboxSelection) for (const keepId of keepIds) {
      if (quarantineOwners.has(keepId)) throw new Error('OVERLAPPING_DUPLICATE_SELECTION: ' + keepId)
      retained.add(keepId)
    }
    for (const id of quarantineIds) {
      const keepId = quarantineToKeep[id] || null
      if (keepIds.includes(id) || !itemIds.has(id) || keepId && !keepIds.includes(keepId) || !checkboxSelection && !keepId) throw new Error('INVALID_DUPLICATE_SELECTION: ' + groupId)
      register(group, keepId, [id])
      if (!checkboxSelection && report.dedupeVersion >= 2 && !isEligiblePair(group, id, keepId)) {
        if (!String(value.reason || '').trim() || !value.confirmedConflictCodes?.includes('manual-differences')) throw new Error('DUPLICATE_DIFFERENCES_NOT_CONFIRMED: ' + groupId)
      }
    }
    decisions[groupId] = { disposition: value.disposition, selectionMode: checkboxSelection ? 'checkbox' : undefined,
      evidenceRevision: group.evidenceRevision || null, keepIds, quarantineIds, quarantineToKeep,
      reason: String(value.reason || '').trim(), confirmedConflictCodes: [...new Set((value.confirmedConflictCodes || []).map(String))], updatedAt: value.updatedAt || new Date().toISOString() }
  }
  for (const [rawGroupId, value] of Object.entries(review.selections || {})) {
    const groupId = normalizeId(rawGroupId)
    if (decisions[groupId]) continue
    if (report.dedupeVersion >= 2) throw new Error('DUPLICATE_REVIEW_REQUIRES_EVIDENCE_REVISION: ' + groupId)
    const group = groups.get(groupId)
    if (!group) throw new Error('DUPLICATE_GROUP_MISSING: ' + groupId)
    const keepId = normalizeId(value?.keepId)
    const quarantineIds = [...new Set((value?.quarantineIds || []).map(normalizeId).filter(Boolean))]
    register(group, keepId, quarantineIds)
    selections[groupId] = { keepId, quarantineIds }
  }
  return { reportId: report.reportId, selections, decisions, quarantineRoot: String(review.quarantineRoot || '').trim() }
}

const getDedupeActions = (report, review) => {
  const actions = Object.entries(review.selections || {}).map(([groupId, value]) => ({ groupId, ...value }))
  for (const [groupId, decision] of Object.entries(review.decisions || {})) {
    const byKeeper = new Map()
    for (const id of decision.quarantineIds || Object.keys(decision.quarantineToKeep || {})) {
      const keepId = decision.quarantineToKeep?.[id] || null
      if (!byKeeper.has(keepId)) byKeeper.set(keepId, [])
      byKeeper.get(keepId).push(id)
    }
    for (const [keepId, quarantineIds] of byKeeper) actions.push({ groupId, keepId, quarantineIds })
  }
  return actions.map(action => {
    const group = report.groups.find(group => String(group.id) === action.groupId)
    return { ...action, group, keep: group.items.find(item => String(item.id) === action.keepId) || null,
      quarantineItems: group.items.filter(item => action.quarantineIds.includes(String(item.id))) }
  })
}

const getComparisonReference = (group, item, keep, decision) => {
  if (keep) return keep
  const retained = group.items.filter(book => decision?.keepIds?.includes(normalizeId(book.id)))
  if (retained.length === 1) return retained[0]
  const related = (group.relations || []).filter(relation => relation.verified && Number(relation.matchedPages || 0) > 0 &&
    (normalizeId(relation.leftId) === normalizeId(item.id) || normalizeId(relation.rightId) === normalizeId(item.id)))
    .sort((left, right) => Number(right.matchedPages || 0) - Number(left.matchedPages || 0))
  for (const relation of related) {
    const otherId = normalizeId(relation.leftId) === normalizeId(item.id) ? normalizeId(relation.rightId) : normalizeId(relation.leftId)
    const reference = retained.find(book => normalizeId(book.id) === otherId)
    if (reference) return reference
  }
  return null
}

const normalizeReview = (taskType, report, review) => {
  if (taskType === 'anomaly') return normalizeAnomalyReview(report, review)
  if (taskType === 'dedupe') return normalizeDedupeReview(report, review)
  throw new Error(`INVALID_AUDIT_TASK_TYPE: ${taskType}`)
}

const assertQuarantineRoot = (library, quarantineRoot) => {
  if (!quarantineRoot || !path.isAbsolute(quarantineRoot)) throw new Error('QUARANTINE_PATH_INVALID')
  const normalizedLibrary = normalizePath(library)
  const normalizedQuarantine = normalizePath(quarantineRoot)
  if (normalizedQuarantine === normalizedLibrary || normalizedQuarantine.startsWith(`${normalizedLibrary}${path.sep}`)) {
    throw new Error('QUARANTINE_MUST_BE_OUTSIDE_LIBRARY')
  }
  return path.resolve(quarantineRoot)
}

const buildExecutionPreview = ({ taskType, report, review, library, collectionList = [], registeredBooks = [] }) => {
  const normalizedReview = normalizeReview(taskType, report, review)
  if (taskType === 'anomaly') {
    const selected = new Set(normalizedReview.actionIds)
    const anomalies = (report.anomalies || [])
      .map(item => ({ ...item, action: getAnomalyAction(item, normalizedReview) }))
      .filter(item => item.action && selected.has(normalizeId(item.id)))
    const sameIdentityCount = anomalies.filter(item => getRepairKind(item) === 'same-identity-domain-switch').length
    const versionUpgradeCount = anomalies.filter(item => getRepairKind(item) === 'gallery-version-upgrade').length
    const sourceRecoveryCount = anomalies.filter(item => getRepairKind(item) === 'source-recovery').length
    const manualSourceCount = anomalies.filter(item => getRepairKind(item) === 'manual-source-selection').length
    const ehviewerRebuildCount = anomalies.filter(item => item.action?.type === 'repair-ehviewer').length
    const nhentaiMetaRepairCount = anomalies.filter(item => item.action?.type === 'repair-nhentai-meta').length
    const localScanCount = anomalies.filter(item => item.action?.type === 'repair-local-scan').length
    const orphanMetadataCount = anomalies.filter(item => item.action?.type === 'delete-orphan-metadata').length
    const identityReplacementCount = anomalies.length - sameIdentityCount - versionUpgradeCount - sourceRecoveryCount - manualSourceCount - ehviewerRebuildCount - nhentaiMetaRepairCount - localScanCount - orphanMetadataCount
    if (anomalies.length === 0) throw new Error('NO_APPROVED_ACTIONS')
    return {
      valid: true,
      taskType,
      reportId: report.reportId,
      selectedCount: anomalies.length,
      sameIdentityCount,
      versionUpgradeCount,
      sourceRecoveryCount,
      manualSourceCount,
      ehviewerRebuildCount,
      nhentaiMetaRepairCount,
      localScanCount,
      orphanMetadataCount,
      identityReplacementCount
    }
  }

  const actions = getDedupeActions(report, normalizedReview)
  const planned = planDedupeOperations(actions, registeredBooks)
  const selectedGroups = [...new Set(actions.map(action => action.groupId))]
  if (selectedGroups.length === 0) throw new Error('NO_APPROVED_ACTIONS')
  const quarantineRoot = assertQuarantineRoot(library, normalizedReview.quarantineRoot)
  const quarantineFileCount = planned.filter(row => ['move', 'split-folder'].includes(row.mode)).length
  const recordOnlyCount = planned.length - quarantineFileCount
  const potentialBytes = planned.filter(row => ['move', 'split-folder'].includes(row.mode))
    .reduce((sum, row) => sum + Number(row.item.transferBytes ?? row.item.size ?? 0), 0)
  return {
    valid: true,
    taskType,
    reportId: report.reportId,
    selectedGroupCount: selectedGroups.length,
    quarantineFileCount,
    recordOnlyCount,
    potentialBytes,
    manualReviewGroupCount: new Set(planned.filter(row => !row.equivalent).map(row => row.groupId)).size,
    quarantineRoot,
    files: planned.map(({ groupId, item, keep, group, mode, equivalent, nestedPaths = [], physicalOwnerId }) => {
      const reference = getComparisonReference(group, item, keep, normalizedReview.decisions[groupId])
      return {
        groupId, bookId: item.id, keepId: keep?.id || null, keepTitle: keep?.title || null, keepPath: keep?.filepath || null,
        referenceId: reference?.id || null, referenceTitle: reference?.title || null,
        title: item.title, source: item.filepath, mode, equivalent, physicalOwnerId: physicalOwnerId || null, nestedPaths,
        relativeTarget: relativeLibraryPath(item.filepath, library),
        target: ['record-only', 'shared-move'].includes(mode) ? null : path.join(quarantineRoot, '{executionId}', path.relative(library, item.filepath)),
        size: item.transferBytes ?? item.size, kind: group.kind,
        reason: normalizedReview.decisions[groupId]?.reason || '', uncoveredEntries: item.uncoveredEntries || [],
        collectionTitles: collectionList.filter(collection => (collection.list || []).some(value => [item.id, item.hash].includes(value))).map(collection => collection.title || collection.id),
        collectionAction: equivalent ? 'remap' : 'remove',
        ...(keep ? {
          mergedReadCount: equivalent ? Math.max(Number(keep.readCount || 0), Number(item.readCount || 0)) : Number(keep.readCount || 0),
          mergedMark: equivalent ? Boolean(keep.mark || item.mark) : Boolean(keep.mark),
          mergedHidden: equivalent ? Boolean(keep.hiddenBook && item.hiddenBook) : Boolean(keep.hiddenBook)
        } : {})
      }
    })
  }
}

module.exports = {
  SUPPORTED_ANOMALY_ACTIONS,
  normalizeAnomalyReview,
  buildSafeAnomalyReview,
  normalizeDedupeReview,
  getDedupeActions,
  normalizeReview,
  getAnomalyAction,
  getRepairKind,
  assertQuarantineRoot,
  buildExecutionPreview
}
