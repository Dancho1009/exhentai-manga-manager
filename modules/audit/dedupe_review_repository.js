const path = require('path')
const { readJson, atomicWriteJson, stableId } = require('./utils.js')

const getHistoryPath = storePath => path.join(storePath, 'dedupe-review-history.json')
const loadDedupeDecisions = async (storePath, report) => {
  const history = await readJson(getHistoryPath(storePath), {})
  return Object.fromEntries((report.groups || []).flatMap(group => {
    // A previous two-book coverage group now has a pair ID. Its decision can
    // follow the pair when the members and direct evidence still match.
    const legacyPairId = group.reviewShape === 'direct-pair' && group.items.length === 2
      ? stableId('dedupe-group', group.items.map(item => item.id).sort()) : null
    const previous = history[group.id] || (legacyPairId ? history[legacyPairId] : null)
    if (previous?.evidenceRevision === group.evidenceRevision) return [[group.id, previous]]
    // Preserve a choice when members and direct relations are unchanged.
    if (previous) {
      for (const version of [11, 10, 9, 8, 7, 6, 5]) {
        const itemEvidence = group.items.map(item => [item.id,
          ...(version >= 8 ? [item.libraryKey || 'default', item.relativePath || item.filepath] : [item.filepath]), item.archiveSha256, item.contentProof,
          item.folderFingerprint, item.size, item.mtimeMs, item.sourceEvidence.fingerprint, item.metadataFingerprint,
          item.nestedBookIds.slice().sort()])
        const legacyRelations = group.relations.map(({ leftId, rightId, declaredRelation, contentRelation, matchedPages, leftPages, rightPages, sources }) =>
          [leftId, rightId, declaredRelation, contentRelation, matchedPages, leftPages, rightPages, sources])
        const priorRevision = stableId(version, itemEvidence, version >= 8
          ? group.relations.map(({ leftId, rightId, declaredRelation, contentRelation, aiRelation, versionEvidenceUncertain, aiRelations, matchedPages, leftPages, rightPages, sources }) =>
            [leftId, rightId, declaredRelation, contentRelation, aiRelation, versionEvidenceUncertain, aiRelations, matchedPages, leftPages, rightPages, sources])
          : legacyRelations)
        if (previous.evidenceRevision === priorRevision) return [[group.id, { ...previous, evidenceRevision: group.evidenceRevision }]]
        // The first portable-path R8 reports preceded AI relation evidence.
        if (version === 8 && previous.evidenceRevision === stableId(version, itemEvidence, legacyRelations)) {
          return [[group.id, { ...previous, evidenceRevision: group.evidenceRevision }]]
        }
      }
    }
    // Version 5 adds direct relation evidence. Unchanged pre-existing duplicate
    // groups keep their review decision when no coverage edge joined them.
    if (!previous || group.relations?.some(relation => relation.category === 'coverage')) return []
    const previousRevision = stableId(4, group.items.map(item => [item.id, item.filepath, item.archiveSha256, item.contentProof,
      item.folderFingerprint, item.size, item.mtimeMs, item.sourceEvidence.fingerprint, item.metadataFingerprint,
      item.nestedBookIds.slice().sort()]))
    return previous.evidenceRevision === previousRevision
      ? [[group.id, { ...previous, evidenceRevision: group.evidenceRevision }]] : []
  }))
}
const saveDedupeDecisions = async (storePath, decisions, groupIds = []) => {
  const history = await readJson(getHistoryPath(storePath), {})
  for (const id of groupIds) delete history[id]
  for (const [id, decision] of Object.entries(decisions || {})) history[id] = decision
  await atomicWriteJson(getHistoryPath(storePath), history)
}
module.exports = { loadDedupeDecisions, saveDedupeDecisions }
