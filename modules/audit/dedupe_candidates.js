const { stableId, normalizePath, extractFilenameIdentity, parseTags } = require('./utils.js')
const { summarizeBook, groupBy, scoreKeeper } = require('./dedupe_analyzer.js')
const { resolveBookIdentity } = require('./dedupe_identity.js')

const { DEDUPE_REPORT_RULES_VERSION, normalizeTitle, familyTitleOf, parseTitleParts, parseBookSemantics, chineseOrdinal, isWholeIssue, isCompiledWork } = require('./dedupe_title.js')
const { bookCoverageRelation } = require('./part_coverage.js')
const { compareBookEvidence, contentProof } = require('./dedupe_comparison.js')

const SAFE_ANCILLARY_PATH = /^(?:\.ehviewer|\.thumb|meta\.json|(?:\.drive_sync\/)?\.id_[^/]+)$/i
const unsafeAncillaryKey = inspection => (inspection.ancillary || []).filter(entry => !SAFE_ANCILLARY_PATH.test(entry.path))
  .map(entry => `${entry.path}:${entry.sha256}`).sort().join('|')
const CLUSTER_STRONG_SOURCES = new Set(['archive-sha256', 'image-content', 'image-set', 'source', 'title-author', 'publication-issue', 'ai-semantic'])
const EDITION_RELATIONS = new Set(['same_work_same_part', 'same_work_different_edition'])
const SAME_WORK_RELATIONS = new Set(['same_work_same_part', 'same_work_different_edition', 'same_work_left_contains_right',
  'same_work_right_contains_left', 'same_work_partial_overlap'])
const COVERAGE_SCOPES = new Set(['left_contains_right', 'right_contains_left', 'overlap'])
const reverseCoverageScope = scope => scope === 'left_contains_right' ? 'right_contains_left'
  : scope === 'right_contains_left' ? 'left_contains_right' : scope
const comparablePageCounts = ({ leftPageCount, rightPageCount }) =>
  Math.max(leftPageCount, rightPageCount) / Math.min(leftPageCount, rightPageCount) <= 1.16
const scopeOf = (left, right) => bookCoverageRelation(left.reviewSemantic, right.reviewSemantic)
const distinctEmbeddedIssues = (left, right) => {
  const leftIssues = left.semantic.publications.filter(item => item.kind === 'embedded')
  const rightIssues = right.semantic.publications.filter(item => item.kind === 'embedded')
  return leftIssues.some(a => rightIssues.some(b => a.nameKey === b.nameKey &&
    (a.issue || a.date) && (b.issue || b.date) && (a.issue || a.date) !== (b.issue || b.date)))
}
const familyKeysOf = item => [...new Set([...(item.reviewSemantic.familyTitles || []),
  ...[item.aiSemantic?.familyTitle, item.aiSemantic?.workTitle, ...(item.aiSemantic?.titleAliases || [])].filter(Boolean)
    .flatMap(value => value.split(/[|｜]/)).map(value => familyTitleOf(parseTitleParts(value).familyTitle || value))]
  .map(normalizeTitle).filter(Boolean))]
const creatorKeysOf = item => {
  const tags = parseTags(item.effective.tags)
  return [...new Set([...(item.semantic?.artists || []), ...(tags.artist || []), ...(tags.group || [])].map(normalizeTitle).filter(Boolean))]
}
const sharedFamily = (left, right) => {
  const rightFamilies = new Set(familyKeysOf(right))
  return familyKeysOf(left).some(title => rightFamilies.has(title))
}
const sharedCreator = (left, right) => {
  const rightCreators = new Set(creatorKeysOf(right))
  return creatorKeysOf(left).some(creator => rightCreators.has(creator))
}

const contentRelationOf = comparison => !comparison?.verified ? 'unknown' : !comparison.matchedCount ? 'no-exact-pages'
  : comparison.multisetEqual ? 'equal-pages'
    : comparison.onlyLeft.length === 0 ? 'right_contains_left'
      : comparison.onlyRight.length === 0 ? 'left_contains_right' : 'overlap'

const hasBodyPageOverlap = (left, right, specificPages, repeatedPages) => {
  const comparison = compareBookEvidence(left.inspection, right.inspection)
  const { matched, leftPageCount, rightPageCount } = comparison
  const leftRepeats = repeatedPages.get(left), rightRepeats = repeatedPages.get(right)
  const bothShort = leftPageCount < 12 && rightPageCount < 12
  const leftShort = leftPageCount < 12 && leftPageCount < rightPageCount
  const rightShort = rightPageCount < 12 && rightPageCount < leftPageCount
  const leftIssue = isWholeIssue(left), rightIssue = isWholeIssue(right)
  const issueAndStory = leftIssue !== rightIssue
  const beforeTail = (index, count) => index < count - 8
  const interior = (index, count) => index >= 2 && beforeTail(index, count)
  const hasSpecificPages = specificPages >= 2
  const interiorMatches = []
  const distinctMatches = []
  let first = null, previous = null, length = 0
  for (const match of matched) {
    const digest = left.inspection.images[match.leftIndex].sha256
    if (leftRepeats?.has(digest) || rightRepeats?.has(digest)) continue
    if (previous && match.leftIndex === previous.leftIndex + 1 && match.rightIndex === previous.rightIndex + 1) length++
    else { first = match; length = 1 }
    const interiorRun = beforeTail(first.leftIndex, leftPageCount) && beforeTail(first.rightIndex, rightPageCount)
    if (length >= 5 && interiorRun) return true
    previous = match
    if (!hasSpecificPages) continue
    if (bothShort && length >= 2 && length >= Math.min(leftPageCount, rightPageCount) / 2) return true
    if (length >= 5 &&
        (leftShort || rightIssue && !leftIssue || beforeTail(first.leftIndex, leftPageCount)) &&
        (rightShort || leftIssue && !rightIssue || beforeTail(first.rightIndex, rightPageCount))) return true
    distinctMatches.push(match)
    if ((leftShort || interior(match.leftIndex, leftPageCount)) && (rightShort || interior(match.rightIndex, rightPageCount))) {
      interiorMatches.push(match)
      if (interiorMatches.length === 2 && !issueAndStory) return true
    }
  }
  if (!interiorMatches.length) return false
  const offset = match => match.rightIndex - match.leftIndex
  if (issueAndStory) {
    const [issue, story] = leftIssue ? [left, right] : [right, left]
    const sameIssue = issue.reviewSemantic.publications.some(a => a.kind === 'whole-issue' &&
      story.reviewSemantic.publications.some(b => b.kind === 'embedded' && a.nameKey === b.nameKey &&
        (a.issue || a.date) === (b.issue || b.date)))
    if (!sameIssue) return false
    const issueMatches = groupBy(distinctMatches.filter(match => leftIssue
      ? interior(match.leftIndex, leftPageCount) : interior(match.rightIndex, rightPageCount)), offset)
    return interiorMatches.some(match => (issueMatches.get(offset(match))?.length || 0) >= 2)
  }
  const aligned = distinctMatches.filter(match => offset(match) === offset(interiorMatches[0]))
  if (aligned.length < 3 || isCompiledWork(left) === isCompiledWork(right)) return false
  return sharedCreator(left, right)
}

const collectDuplicateCandidates = wrappedBooks => {
  const buckets = new Map()
  const add = (key, kind, item) => {
    if (!key) return
    const id = `${kind}:${key}`
    if (!buckets.has(id)) buckets.set(id, { kind, items: [] })
    buckets.get(id).items.push(item)
  }
  for (const wrapped of wrappedBooks) {
    wrapped.semantic = parseBookSemantics(wrapped)
    // AI requests use semantic. Only local comparisons read the additional title ordinals.
    wrapped.reviewSemantic = wrapped.semantic.titleParts.some(part => chineseOrdinal.test(part.body))
      ? parseBookSemantics(wrapped, true) : wrapped.semantic
    const identity = resolveBookIdentity(wrapped, wrapped.inspection?.ehviewer || wrapped.manifest?.ehviewer)
    add(normalizePath(wrapped.raw.filepath), 'database-path', wrapped)
    add(wrapped.archiveSha256, 'archive-sha256', wrapped)
    add(wrapped.manifest?.orderedCandidate, 'manifest-order', wrapped)
    add(wrapped.manifest?.multisetCandidate, 'manifest-set', wrapped)
    add(wrapped.manifest?.sizeCandidate, 'page-sizes', wrapped)
    add(identity.key, 'source', wrapped)
    const filenameIdentity = extractFilenameIdentity(wrapped.raw.filepath)
    if (filenameIdentity) add(`${filenameIdentity.namespace}:${filenameIdentity.id}`, 'filename-id', wrapped)
    add(wrapped.raw.hash, 'sample-hash', wrapped)
    if (wrapped.raw.coverHash && (wrapped.manifest?.pageCount || wrapped.raw.pageCount)) add(`${wrapped.manifest?.pageCount || wrapped.raw.pageCount}:${wrapped.raw.coverHash}`, 'cover-pages', wrapped)
    add(wrapped.inspection?.pageCount ? wrapped.inspection.imageSignature : null, 'image-content', wrapped)
    add(wrapped.inspection?.pageCount ? wrapped.inspection.imageMultisetSignature : null, 'image-set', wrapped)
    const canonicalPart = wrapped.reviewSemantic.titleParts.find(part => part.origin === 'title_jpn') ||
      wrapped.reviewSemantic.titleParts.find(part => part.origin === 'title') ||
      wrapped.reviewSemantic.titleParts.find(part => part.origin === 'filename')
    if (canonicalPart && !canonicalPart.publications.some(publication => publication.kind === 'whole-issue')) {
      for (const artist of wrapped.semantic.artists) add(`${normalizeTitle(artist)}:${canonicalPart.key}`, 'title-author', wrapped)
    }
    for (const publication of wrapped.semantic.publications.filter(item => item.kind === 'whole-issue')) {
      add(`${publication.nameKey}:${publication.issue || publication.date}`, 'publication-issue', wrapped)
    }
  }
  // An inverted page index discovers contained editions without an all-library
  // pairwise comparison. Pages shared by three or more distinct contents cannot
  // establish partial overlap on their own (e.g. a translation group's credits).
  // A consecutive interior run still identifies a story reprinted in several books.
  const byPage = new Map()
  const overlaps = new Map()
  const repeatedPages = new Map()
  for (const book of wrappedBooks) {
    const counts = new Map()
    for (const page of book.inspection?.images || []) counts.set(page.sha256, (counts.get(page.sha256) || 0) + 1)
    for (const [digest, count] of counts) {
      if (!byPage.has(digest)) byPage.set(digest, [])
      byPage.get(digest).push({ book, count })
      if (count > 1) {
        if (!repeatedPages.has(book)) repeatedPages.set(book, new Set())
        repeatedPages.get(book).add(digest)
      }
    }
  }
  for (const peers of byPage.values()) {
    if (peers.length < 2) continue
    const distinctContents = new Set(peers.map(({ book }) => book.inspection.imageMultisetSignature ||
      book.inspection.imageSignature || String(book.raw.id))).size
    for (let a = 0; a < peers.length; a++) for (let b = a + 1; b < peers.length; b++) {
      const left = peers[a], right = peers[b]
      const key = JSON.stringify([String(left.book.raw.id), String(right.book.raw.id)].sort())
      const pair = overlaps.get(key) || { items: [left.book, right.book], count: 0, specificPages: 0 }
      pair.count += Math.min(left.count, right.count)
      if (distinctContents === 2 && left.count === 1 && right.count === 1) pair.specificPages++
      overlaps.set(key, pair)
    }
  }
  for (const pair of overlaps.values()) {
    const [a, b] = pair.items.map(item => item.inspection.pageCount)
    if (pair.count < 2 || pair.count === a && pair.count === b) continue
    const contained = a !== b && pair.count === Math.min(a, b)
    if (!contained && (pair.specificPages < 2 && pair.count < 5 ||
      !hasBodyPageOverlap(...pair.items, pair.specificPages, repeatedPages))) continue
    buckets.set('page-overlap:' + pair.items.map(item => item.raw.id).sort().join(':'),
      { kind: contained ? 'page-coverage' : 'page-overlap', items: pair.items })
  }
  return [...buckets.values()].map(bucket => ({ ...bucket, items: [...new Map(bucket.items.map(item => [String(item.raw.id), item])).values()] })).filter(bucket => bucket.items.length > 1)
}

const keeper = members => {
  const ordered = [...members].sort((a, b) =>
    Number(Boolean(b.inspection)) - Number(Boolean(a.inspection)) ||
    Number(resolveBookIdentity(b, b.inspection?.ehviewer || b.manifest?.ehviewer).status === 'known') - Number(resolveBookIdentity(a, a.inspection?.ehviewer || a.manifest?.ehviewer).status === 'known') ||
    scoreKeeper(b) - scoreKeeper(a) || a.raw.filepath.localeCompare(b.raw.filepath))
  const selected = ordered[0]
  return { id: String(selected.raw.id), reasons: [selected.inspection ? 'readable-content' : 'archive-verified',
    ...(selected.raw.mark ? ['marked'] : []), ...(Number(selected.raw.readCount) > 0 ? ['read-history'] : []),
    ...(selected.effective.status === 'tagged' ? ['metadata-complete'] : []), 'stable-path'] }
}

const buildDuplicateClassification = (wrappedBooks, { semanticPairs = [], coveragePairs = [], unrelatedPairs = [] } = {}) => {
  const candidates = collectDuplicateCandidates(wrappedBooks)
  const byId = new Map(wrappedBooks.map(item => [String(item.raw.id), item]))
  for (const { leftId, rightId, relation } of semanticPairs) {
    const left = byId.get(String(leftId)), right = byId.get(String(rightId))
    if (left && right && left !== right && SAME_WORK_RELATIONS.has(relation)) candidates.push({ kind: 'ai-semantic', relation, items: [left, right] })
  }
  const parent = new Map(wrappedBooks.map(item => [String(item.raw.id), String(item.raw.id)]))
  const find = id => { const p = parent.get(id); if (p !== id) parent.set(id, find(p)); return parent.get(id) }
  const candidateEdges = [], accepted = [], coverage = new Map(), metadataConflicts = new Set()
  const versionPairs = new Set()
  const keyById = (leftId, rightId) => JSON.stringify([leftId, rightId].sort())
  const pairKey = (left, right) => keyById(String(left.raw.id), String(right.raw.id))
  const semanticPairKeys = new Set(semanticPairs.filter(pair => SAME_WORK_RELATIONS.has(pair.relation))
    .map(pair => JSON.stringify([String(pair.leftId), String(pair.rightId)].sort())))
  const coveragePairKeys = new Set(coveragePairs.map(pair => JSON.stringify([String(pair.leftId), String(pair.rightId)].sort())))
  const sameWorkPairKeys = new Set([...semanticPairKeys, ...coveragePairs.filter(pair => SAME_WORK_RELATIONS.has(pair.relation))
    .map(pair => JSON.stringify([String(pair.leftId), String(pair.rightId)].sort()))])
  const editionPairs = semanticPairs.filter(pair => EDITION_RELATIONS.has(pair.relation)).flatMap(pair => {
    const left = byId.get(String(pair.leftId)), right = byId.get(String(pair.rightId))
    return left && right && left !== right ? [{ items: [left, right], relation: pair.relation }] : []
  })
  const editionPairKeys = new Set(editionPairs.map(pair => pairKey(...pair.items)))
  const exactProof = (left, right) => Boolean(
    left.archiveSha256 && left.archiveSha256 === right.archiveSha256 ||
    left.inspection?.pageCount > 0 && left.inspection.pageCount === right.inspection?.pageCount &&
      left.inspection.imageSignature && left.inspection.imageSignature === right.inspection.imageSignature &&
      left.inspection.ancillarySignature === right.inspection.ancillarySignature &&
      (!contentProof(left.inspection) || contentProof(left.inspection) === contentProof(right.inspection)))
  const sameWholeContent = (left, right) => exactProof(left, right) ||
    normalizePath(left.raw.filepath) === normalizePath(right.raw.filepath) ||
    left.inspection?.pageCount > 0 && left.inspection.pageCount === right.inspection?.pageCount &&
      left.inspection.imageMultisetSignature && left.inspection.imageMultisetSignature === right.inspection.imageMultisetSignature
  const unrelatedIds = []
  for (const pair of unrelatedPairs) {
    const leftId = String(pair.leftId), rightId = String(pair.rightId)
    const left = byId.get(leftId), right = byId.get(rightId)
    if (left && right && left !== right && !sameWholeContent(left, right)) unrelatedIds.push([leftId, rightId])
  }
  const unrelatedPairKeys = new Set(unrelatedIds.map(ids => keyById(...ids)))
  const unrelated = (left, right) => unrelatedPairKeys.has(pairKey(left, right))
  const addCoverage = (left, right, scope, source, aiRelation = null) => {
    const [a, b] = String(left.raw.id) < String(right.raw.id) ? [left, right] : [right, left]
    const key = pairKey(left, right)
    const normalized = a === left ? scope : reverseCoverageScope(scope)
    const comparison = a.inspection && b.inspection ? compareBookEvidence(a.inspection, b.inspection) : null
    const localScope = scopeOf(a, b)
    const pageScope = comparison?.verified && comparison.leftPageCount !== comparison.rightPageCount &&
      comparison.matchedCount === Math.min(comparison.leftPageCount, comparison.rightPageCount)
      ? comparison.coverage.left === 1 ? 'right_contains_left' : 'left_contains_right' : null
    const declaredRelation = COVERAGE_SCOPES.has(localScope) ? localScope : normalized
    const contentRelation = contentRelationOf(comparison)
    const previous = coverage.get(key)
    const aiRelations = [...new Set([...(previous?.aiRelations || []), ...(aiRelation ? [aiRelation] : [])])]
    coverage.set(key, { leftId: String(a.raw.id), rightId: String(b.raw.id),
      leftTitle: a.effective.title || String(a.raw.id), rightTitle: b.effective.title || String(b.raw.id),
      relation: declaredRelation, declaredRelation, contentRelation, category: 'coverage',
      sources: [...new Set([...(previous?.sources || []), source])],
      ...(aiRelations.length ? { aiRelations } : {}),
      metadataConflict: Boolean(previous?.metadataConflict || pageScope && ['left_contains_right', 'right_contains_left'].includes(localScope) && pageScope !== localScope),
      verified: comparison?.verified || false, matchedPages: comparison?.matchedCount || 0,
      leftPages: comparison?.leftPageCount || 0, rightPages: comparison?.rightPageCount || 0,
      leftUniquePages: comparison?.onlyLeft.length ?? null, rightUniquePages: comparison?.onlyRight.length ?? null,
      ancillaryDifferences: comparison?.ancillary.filter(entry => entry.status !== 'same').length ?? null })
  }
  for (const bucket of candidates) {
    for (let a = 0; a < bucket.items.length; a++) for (let b = a + 1; b < bucket.items.length; b++) {
      const left = bucket.items[a], right = bucket.items[b]
      const scope = scopeOf(left, right)
      const exact = exactProof(left, right)
      const comparison = left.inspection && right.inspection ? compareBookEvidence(left.inspection, right.inspection) : null
      const containedPages = comparison?.verified && comparison.leftPageCount !== comparison.rightPageCount &&
        comparison.matchedCount >= 2 && comparison.matchedCount === Math.min(comparison.leftPageCount, comparison.rightPageCount)
      const key = pairKey(left, right)
      const leftWholeIssue = isWholeIssue(left), rightWholeIssue = isWholeIssue(right)
      const containerMismatch = leftWholeIssue && isCompiledWork(right) || rightWholeIssue && isCompiledWork(left)
      if (!exact && (containerMismatch || scope === 'disjoint')) continue
      if (!exact && bucket.kind === 'cover-pages' && (left.reviewSemantic.ordinalConflict || right.reviewSemantic.ordinalConflict) &&
        distinctEmbeddedIssues(left, right)) continue
      let sparseEdition = false
      if (!exact && !leftWholeIssue && !rightWholeIssue && !COVERAGE_SCOPES.has(scope) && !coveragePairKeys.has(key) &&
          comparison?.verified && comparison.onlyLeft.length && comparison.onlyRight.length &&
          comparison.matchedCount >= 1 && comparison.matchedCount <= 10 && comparablePageCounts(comparison) && !unrelated(left, right)) {
        const leftIdentity = resolveBookIdentity(left, left.inspection.ehviewer || left.manifest?.ehviewer)
        const rightIdentity = resolveBookIdentity(right, right.inspection.ehviewer || right.manifest?.ehviewer)
        const rightTitles = new Set(right.reviewSemantic.titles)
        sparseEdition = editionPairKeys.has(key) ||
          leftIdentity.status === 'known' && rightIdentity.status === 'known' && leftIdentity.key === rightIdentity.key ||
          left.reviewSemantic.titles.some(title => rightTitles.has(title)) && sharedCreator(left, right)
      }
      if (bucket.kind === 'title-author' && !exact && !containedPages && !sparseEdition && !coverage.has(key) && !coveragePairKeys.has(key) &&
        !COVERAGE_SCOPES.has(scope)) {
        const leftIdentity = resolveBookIdentity(left, left.inspection?.ehviewer || left.manifest?.ehviewer)
        const rightIdentity = resolveBookIdentity(right, right.inspection?.ehviewer || right.manifest?.ehviewer)
        if (leftIdentity.status === 'known' && rightIdentity.status === 'known' &&
          leftIdentity.key !== rightIdentity.key && !semanticPairKeys.has(key)) continue
      }
      if (!exact && containedPages) {
        addCoverage(left, right, COVERAGE_SCOPES.has(scope) ? scope :
          comparison.coverage.left === 1 ? 'right_contains_left' : 'left_contains_right', bucket.kind, bucket.relation || null)
        continue
      }
      if (!exact && (COVERAGE_SCOPES.has(scope) || bucket.kind === 'page-overlap' && !sparseEdition)) {
        addCoverage(left, right, COVERAGE_SCOPES.has(scope) ? scope : 'overlap', bucket.kind, bucket.relation || null)
        continue
      }
      if (unrelatedPairKeys.has(key)) continue
      if (sparseEdition) versionPairs.add(key)
      if (!coverage.has(key) && !exact && !leftWholeIssue && !rightWholeIssue && comparison?.verified && comparison.matchedCount === 0) {
        const leftIdentity = resolveBookIdentity(left, left.inspection?.ehviewer || left.manifest?.ehviewer)
        const rightIdentity = resolveBookIdentity(right, right.inspection?.ehviewer || right.manifest?.ehviewer)
        const sameWorkEvidence = bucket.kind === 'title-author' ||
          leftIdentity.status === 'known' && rightIdentity.status === 'known' && leftIdentity.key === rightIdentity.key ||
          sameWorkPairKeys.has(key) ||
          sharedFamily(left, right) && sharedCreator(left, right)
        const [smaller, larger] = comparison.leftPageCount <= comparison.rightPageCount ? [left, right] : [right, left]
        const smallPages = Math.min(comparison.leftPageCount, comparison.rightPageCount)
        const largePages = Math.max(comparison.leftPageCount, comparison.rightPageCount)
        const singleVsCompiled = smallPages > 0 && largePages / smallPages >= 2 &&
          isCompiledWork(larger) && !isCompiledWork(smaller) && smallPages < 80
        if (sameWorkEvidence && singleVsCompiled) {
          addCoverage(larger, smaller, 'left_contains_right', bucket.kind, bucket.relation || null)
          continue
        }
      }
      if (exact && (containerMismatch || !['equal', 'unknown'].includes(scope))) metadataConflicts.add(key)
      candidateEdges.push({ kind: bucket.kind, relation: bucket.relation || null, items: [left, right] })
    }
  }
  for (const pair of coveragePairs) {
    const left = byId.get(String(pair.leftId)), right = byId.get(String(pair.rightId))
    if (!left || !right || left === right) continue
    const localScope = scopeOf(left, right)
    if (localScope === 'disjoint' || isWholeIssue(left) && isCompiledWork(right) || isWholeIssue(right) && isCompiledWork(left)) continue
    const scope = { same_work_left_contains_right: 'left_contains_right', same_work_right_contains_left: 'right_contains_left',
      same_work_partial_overlap: 'overlap' }[pair.relation]
    const key = pairKey(left, right)
    if (!scope || unrelated(left, right) && !coverage.has(key) || exactProof(left, right)) continue
    const existing = coverage.get(key)
    const reversedScope = reverseCoverageScope(scope)
    if (scope !== reversedScope && (localScope === reversedScope ||
      existing?.declaredRelation === (String(left.raw.id) < String(right.raw.id) ? reversedScope : scope) &&
        existing.sources.some(source => source !== 'ai-semantic'))) continue
    const comparison = left.inspection && right.inspection ? compareBookEvidence(left.inspection, right.inspection) : null
    if (comparison?.verified && comparison.matchedCount === 0 && comparablePageCounts(comparison) && !COVERAGE_SCOPES.has(localScope)) {
      const edition = editionPairs.find(({ items: [a, b] }) =>
        a === left && sameWholeContent(right, b) || b === left && sameWholeContent(right, a) ||
        a === right && sameWholeContent(left, b) || b === right && sameWholeContent(left, a))
      if (edition) {
        versionPairs.add(pairKey(...edition.items))
        continue
      }
      if (!isCompiledWork(left) && !isCompiledWork(right) && !isWholeIssue(left) && !isWholeIssue(right)) {
        const rightFamilies = new Set(right.reviewSemantic.familyTitles)
        if (left.reviewSemantic.familyTitles.some(title => rightFamilies.has(title)) && sharedCreator(left, right)) {
          candidateEdges.push({ kind: 'ai-semantic', items: [left, right] })
        }
        continue
      }
    }
    addCoverage(left, right, scope, 'ai-semantic', pair.relation)
  }
  const sameWholeBook = (left, right) => {
    if (sameWholeContent(left, right)) return true
    if (coverage.has(pairKey(left, right)) || unrelatedPairKeys.has(pairKey(left, right))) return false
    const leftIdentity = resolveBookIdentity(left, left.inspection?.ehviewer || left.manifest?.ehviewer)
    const rightIdentity = resolveBookIdentity(right, right.inspection?.ehviewer || right.manifest?.ehviewer)
    if (leftIdentity.status === 'known' && leftIdentity.key === rightIdentity.key) return true
    const publications = [left, right].map(book => (book.semantic?.publications || []).filter(item => item.kind === 'whole-issue'))
    if (publications.some(items => items.length)) return publications.every(items => items.length) && publications[0].some(a =>
      publications[1].some(b => a.nameKey === b.nameKey && (a.issue || a.date) && (a.issue || a.date) === (b.issue || b.date)))
    if (distinctEmbeddedIssues(left, right) && !semanticPairKeys.has(pairKey(left, right))) return false
    if (!['equal', 'unknown'].includes(scopeOf(left, right))) return false
    const rightTitles = new Set(right.reviewSemantic.titles)
    return left.reviewSemantic.titles.some(title => rightTitles.has(title))
  }
  const distinctWholeIssues = (left, right) => {
    const leftIssues = (left.semantic?.publications || []).filter(item => item.kind === 'whole-issue')
    const rightIssues = (right.semantic?.publications || []).filter(item => item.kind === 'whole-issue')
    return leftIssues.length > 0 && rightIssues.length > 0 && !leftIssues.some(a =>
      rightIssues.some(b => a.nameKey === b.nameKey && (a.issue || a.date) && (a.issue || a.date) === (b.issue || b.date)))
  }
  // Work clusters use actual strong edges independently of the whole-book selections.
  const workParent = new Map(wrappedBooks.map(item => [String(item.raw.id), String(item.raw.id)]))
  const workFind = id => {
    const parentId = workParent.get(id)
    if (parentId !== id) workParent.set(id, workFind(parentId))
    return workParent.get(id)
  }
  const workUnion = (left, right) => {
    const leftRoot = workFind(String(left.raw.id)), rightRoot = workFind(String(right.raw.id))
    if (leftRoot === rightRoot) return true
    if (unrelatedIds.some(([a, b]) => {
      const aRoot = workFind(a), bRoot = workFind(b)
      return aRoot === leftRoot && bRoot === rightRoot || aRoot === rightRoot && bRoot === leftRoot
    })) return false
    workParent.set(rightRoot, leftRoot)
    return true
  }
  const weakWorkEdges = []
  for (const edge of candidateEdges) {
    const [left, right] = edge.items
    if (!versionPairs.has(pairKey(left, right)) &&
      (!CLUSTER_STRONG_SOURCES.has(edge.kind) || edge.kind === 'ai-semantic' && !SAME_WORK_RELATIONS.has(edge.relation) ||
        isWholeIssue(left) || isWholeIssue(right) || scopeOf(left, right) === 'disjoint' || !sharedFamily(left, right))) continue
    if (sameWholeContent(left, right)) workUnion(left, right)
    else weakWorkEdges.push(edge.items)
  }
  for (const relation of coverage.values()) {
    const left = byId.get(relation.leftId), right = byId.get(relation.rightId)
    if (isWholeIssue(left) || isWholeIssue(right)) continue
    const contained = relation.matchedPages >= 2 &&
      ['left_contains_right', 'right_contains_left'].includes(relation.contentRelation)
    const sharesFamily = sharedFamily(left, right)
    if (contained || relation.sources.includes('page-overlap') || sharesFamily && COVERAGE_SCOPES.has(scopeOf(left, right))) {
      workUnion(left, right)
    } else if (sharesFamily) weakWorkEdges.push([left, right])
  }
  const separatePairs = new Set()
  if (unrelatedIds.length) {
    // Keep both weak links to a common neighbor available as direct relations.
    const linkedRoots = new Map()
    const weakPairs = [...weakWorkEdges, ...candidateEdges.filter(edge =>
      !sameWholeContent(...edge.items) && sameWholeBook(...edge.items)).map(edge => edge.items)]
    for (const [left, right] of weakPairs) {
      const a = workFind(String(left.raw.id)), b = workFind(String(right.raw.id))
      if (a === b) continue
      if (!linkedRoots.has(a)) linkedRoots.set(a, new Set())
      if (!linkedRoots.has(b)) linkedRoots.set(b, new Set())
      linkedRoots.get(a).add(b)
      linkedRoots.get(b).add(a)
    }
    const separateRoots = new Set()
    for (const [leftId, rightId] of unrelatedIds) {
      const a = workFind(leftId), b = workFind(rightId)
      for (const neighbor of linkedRoots.get(a) || []) if (linkedRoots.get(b)?.has(neighbor)) {
        separateRoots.add(keyById(a, neighbor))
        separateRoots.add(keyById(b, neighbor))
      }
    }
    for (const [left, right] of weakPairs) {
      const a = workFind(String(left.raw.id)), b = workFind(String(right.raw.id))
      if (separateRoots.has(keyById(a, b))) separatePairs.add(pairKey(left, right))
    }
  }
  for (const edge of weakWorkEdges) {
    const key = pairKey(...edge)
    if (!separatePairs.has(key) && !workUnion(...edge)) separatePairs.add(key)
  }
  // Whole-book selections first require pairwise compatibility. Work clusters
  // below retain separate direct relations and independent equivalence subsets.
  const members = new Map(wrappedBooks.map(item => [String(item.raw.id), [item]]))
  const pairCandidates = new Map()
  const rememberPair = edge => {
    if (distinctWholeIssues(...edge.items)) return
    const key = pairKey(...edge.items)
    if (!pairCandidates.has(key)) pairCandidates.set(key, { items: edge.items, aiRelation: edge.relation || null })
  }
  candidateEdges.sort((a, b) => Number(exactProof(...b.items)) - Number(exactProof(...a.items)) ||
    Number(scopeOf(...b.items) === 'equal') - Number(scopeOf(...a.items) === 'equal'))
  for (const edge of candidateEdges) {
    const [left, right] = edge.items, leftRoot = find(String(left.raw.id)), rightRoot = find(String(right.raw.id))
    if (!sameWholeBook(left, right) || separatePairs.has(pairKey(left, right))) { rememberPair(edge); continue }
    if (leftRoot !== rightRoot) {
      if (members.get(leftRoot).some(a => members.get(rightRoot).some(b => !sameWholeBook(a, b)))) {
        rememberPair(edge)
        continue
      }
      parent.set(rightRoot, leftRoot)
      members.set(leftRoot, [...members.get(leftRoot), ...members.get(rightRoot)])
      members.delete(rightRoot)
    }
    accepted.push(edge)
  }
  const primaryIds = new Set(accepted.flatMap(edge => edge.items.map(item => String(item.raw.id))))
  const workClusters = [...groupBy(wrappedBooks, item => workFind(String(item.raw.id))).values()]
    .filter(members => members.length >= 3).map(members => {
      const ids = new Set(members.map(item => String(item.raw.id)))
      return { members, reviewShape: [...coverage.values()].some(relation => ids.has(relation.leftId) && ids.has(relation.rightId))
        ? 'coverage-cluster' : 'whole-book' }
    })
  const clusteredIds = new Set(workClusters.flatMap(component => component.members.map(item => String(item.raw.id))))
  // Removing a work cluster can remove a bridge from an earlier selection.
  // Rebuild the remaining components using only the accepted edges still present.
  for (const item of wrappedBooks) if (!clusteredIds.has(String(item.raw.id))) parent.set(String(item.raw.id), String(item.raw.id))
  for (const edge of accepted) {
    if (edge.items.some(item => clusteredIds.has(String(item.raw.id)))) continue
    const [leftRoot, rightRoot] = edge.items.map(item => find(String(item.raw.id)))
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot)
  }
  const wholeComponents = [...groupBy(wrappedBooks.filter(item => primaryIds.has(String(item.raw.id)) && !clusteredIds.has(String(item.raw.id))),
    item => find(String(item.raw.id))).values()].filter(items => items.length > 1).map(items => ({ members: items, reviewShape: 'whole-book' }))
  const components = [...wholeComponents, ...workClusters]
  const componentOf = new Map(components.flatMap((component, index) => component.members.map(item => [String(item.raw.id), index])))
  const pairs = new Map()
  for (const relation of coverage.values()) pairs.set(JSON.stringify([relation.leftId, relation.rightId]),
    { members: [byId.get(relation.leftId), byId.get(relation.rightId)], reviewShape: 'direct-pair' })
  for (const edge of accepted) {
    const [left, right] = edge.items
    if (clusteredIds.has(String(left.raw.id)) || clusteredIds.has(String(right.raw.id))) pairs.set(pairKey(left, right),
      { members: [left, right], reviewShape: 'direct-pair' })
  }
  for (const [key, candidate] of pairCandidates) if (!pairs.has(key)) pairs.set(key,
    { members: candidate.items, reviewShape: 'direct-pair' })
  for (const [key, pair] of pairs) {
    const [leftId, rightId] = JSON.parse(key)
    if (componentOf.has(leftId) && componentOf.get(leftId) === componentOf.get(rightId)) continue
    components.push(pair)
  }
  const groups = []
  for (const component of components) {
    const members = [...component.members].sort((a, b) => String(a.raw.id).localeCompare(String(b.raw.id)))
    const memberIds = new Set(members.map(item => String(item.raw.id)))
    const scopedEdges = component.reviewShape === 'whole-book' && !clusteredIds.has(String(members[0].raw.id)) ? accepted : candidateEdges
    const reasons = scopedEdges.filter(bucket => bucket.items.every(item => memberIds.has(String(item.raw.id))))
      .map(bucket => ({ code: bucket.kind, memberIds: bucket.items.map(item => String(item.raw.id)) }))
    const coverageRelations = [...coverage.values()].filter(relation => memberIds.has(relation.leftId) && memberIds.has(relation.rightId))
    reasons.push(...coverageRelations.flatMap(relation => (relation.sources.length ? relation.sources : ['coverage'])
      .map(code => ({ code, memberIds: [relation.leftId, relation.rightId] }))))
    const direct = new Map(coverageRelations.map(relation => [JSON.stringify([relation.leftId, relation.rightId]), relation]))
    for (const edge of scopedEdges.filter(edge => edge.items.every(item => memberIds.has(String(item.raw.id))))) {
      const [a, b] = [...edge.items].sort((left, right) => String(left.raw.id).localeCompare(String(right.raw.id)))
      const leftId = String(a.raw.id), rightId = String(b.raw.id), key = JSON.stringify([leftId, rightId])
      const previous = direct.get(key)
      if (previous) {
        previous.sources = [...new Set([...previous.sources, edge.kind])]
        if (edge.relation) previous.aiRelation = edge.relation
        if (edge.relation === 'same_work_different_edition') previous.versionEvidenceUncertain = Boolean(
          Boolean(a.semantic?.versions?.length) !== Boolean(b.semantic?.versions?.length))
        continue
      }
      const comparison = a.inspection && b.inspection ? compareBookEvidence(a.inspection, b.inspection) : null
      const declaredRelation = scopeOf(a, b)
      const versionEvidenceUncertain = edge.relation === 'same_work_different_edition' &&
        Boolean(a.semantic?.versions?.length) !== Boolean(b.semantic?.versions?.length)
      direct.set(key, { leftId, rightId,
        leftTitle: a.effective.title || leftId, rightTitle: b.effective.title || rightId,
        relation: declaredRelation, declaredRelation, contentRelation: contentRelationOf(comparison), category: 'duplicate',
        ...(edge.relation ? { aiRelation: edge.relation } : {}),
        ...(versionEvidenceUncertain ? { versionEvidenceUncertain: true } : {}),
        sources: [edge.kind], metadataConflict: metadataConflicts.has(key), verified: comparison?.verified || false,
        matchedPages: comparison?.matchedCount || 0, leftPages: comparison?.leftPageCount || 0, rightPages: comparison?.rightPageCount || 0,
        leftUniquePages: comparison?.onlyLeft.length ?? null, rightUniquePages: comparison?.onlyRight.length ?? null,
        ancillaryDifferences: comparison?.ancillary.filter(entry => entry.status !== 'same').length ?? null })
    }
    const relations = [...direct.values()].sort((a, b) => a.leftId.localeCompare(b.leftId) || a.rightId.localeCompare(b.rightId))
    const scopeConflicts = [...metadataConflicts].filter(key => JSON.parse(key).every(id => memberIds.has(id)))
    const pathConflict = [...groupBy(members, item => normalizePath(item.raw.filepath)).values()].some(items => items.length > 1)
    const items = members.map(summarizeBook)
    const classes = []
    const assigned = new Set()
    const summariesById = new Map(items.map(item => [item.id, item]))
    const isEligibleSubset = (peers, summaries, exact, identityConsistent) => {
      const conflict = summaries.some(item => ['conflict', 'invalid', 'ambiguous'].includes(item.sourceEvidence.status))
      const peerIds = new Set(summaries.map(item => item.id))
      const scopeConflict = scopeConflicts.some(key => JSON.parse(key).every(id => peerIds.has(id)))
      return !pathConflict && !scopeConflict && peers.every(item => item.inspection?.pageCount > 0) &&
        !summaries.some(item => item.uncoveredEntries.length || item.nestedBookIds.length) && (exact ? !conflict : identityConsistent)
    }
    // Same-source content equivalence can connect several exact archive classes.
    // A source subset that would split a valid exact class waits for that class.
    const contentBuckets = groupBy(members.filter(item => item.inspection?.pageCount > 0), item => `${item.inspection.imageSignature}:${unsafeAncillaryKey(item.inspection)}`)
    for (const subset of contentBuckets.values()) for (let a = 0; a < subset.length; a++) for (let b = a + 1; b < subset.length; b++) {
      if (['equal', 'unknown'].includes(scopeOf(subset[a], subset[b]))) continue
      const key = pairKey(subset[a], subset[b])
      if (!metadataConflicts.has(key)) {
        metadataConflicts.add(key)
        scopeConflicts.push(key)
      }
      const relation = direct.get(key)
      if (relation) relation.metadataConflict = true
    }
    const sourceContentBuckets = [...contentBuckets.values()].flatMap(subset => [...groupBy(subset, item => {
      const source = summariesById.get(String(item.raw.id)).sourceEvidence
      return source.status === 'known' ? source.key : null
    }).values()])
    const exactBuckets = groupBy(members.filter(item => item.archiveSha256), item => item.archiveSha256)
    const eligibleExactBuckets = [...exactBuckets.values()].filter(peers => peers.length > 1 &&
      isEligibleSubset(peers, peers.map(item => summariesById.get(String(item.raw.id))), true, false))
    const sourceBucketsBeforeExact = sourceContentBuckets.filter(subset => {
      const ids = new Set(subset.map(item => String(item.raw.id)))
      return isEligibleSubset(subset, subset.map(item => summariesById.get(String(item.raw.id))), false, true) &&
        !eligibleExactBuckets.some(exact => exact.some(item => ids.has(String(item.raw.id))) &&
        !exact.every(item => ids.has(String(item.raw.id))))
    })
    for (const subset of [...sourceBucketsBeforeExact, ...eligibleExactBuckets, ...sourceContentBuckets, ...exactBuckets.values(), ...contentBuckets.values()]) {
      const peers = subset.filter(item => !assigned.has(String(item.raw.id)))
      if (peers.length < 2) continue
      const summaries = peers.map(item => summariesById.get(String(item.raw.id)))
      const exact = peers.every(item => item.archiveSha256 && item.archiveSha256 === peers[0].archiveSha256)
      const identityConsistent = summaries.every(item => item.sourceEvidence.status === 'known') && new Set(summaries.map(item => item.sourceEvidence.key)).size === 1
      const eligible = isEligibleSubset(peers, summaries, exact, identityConsistent)
      const suggestion = keeper(peers)
      classes.push({ id: stableId('equivalence', summaries.map(item => item.id).sort()), memberIds: summaries.map(item => item.id),
        kind: exact ? 'exact-archive' : identityConsistent ? 'strict-content' : 'content-review', eligible,
        suggestedKeepId: suggestion.id, keepReasons: suggestion.reasons })
      peers.forEach(item => assigned.add(String(item.raw.id)))
    }
    const allImages = members.every(item => item.inspection?.pageCount > 0)
    const orderedEqual = allImages && new Set(members.map(item => item.inspection.imageSignature)).size === 1
    const setEqual = allImages && new Set(members.map(item => item.inspection.imageMultisetSignature)).size === 1
    const allExact = members.every(item => item.archiveSha256 && item.archiveSha256 === members[0].archiveSha256)
    const allEquivalent = classes.length === 1 && classes[0].memberIds.length === members.length
    const kinds = new Set(reasons.map(reason => reason.code))
    const hasVersionPair = [...direct.keys()].some(key => versionPairs.has(key))
    let kind = pathConflict ? 'duplicate-database-path' : allExact ? 'exact-archive' : allEquivalent ? classes[0].kind : coverageRelations.length ? 'coverage-review' : orderedEqual ? 'content-review' : setEqual ? 'page-order-review' : hasVersionPair || kinds.has('source') || kinds.has('title-author') || kinds.has('publication-issue') || kinds.has('filename-id') ? 'version-review' : 'candidate-review'
    if (!coverageRelations.length && !hasVersionPair && kinds.size === 1 && kinds.has('sample-hash')) kind = 'shared-hash-review'
    const eligible = classes.some(item => item.eligible)
    const potentialBytes = classes.filter(item => item.eligible).reduce((sum, group) => sum + items.filter(item => group.memberIds.includes(item.id) && item.id !== group.suggestedKeepId).reduce((bytes, item) => bytes + Number(item.transferBytes || 0), 0), 0)
    const evidenceRevision = stableId(DEDUPE_REPORT_RULES_VERSION, items.map(item => [item.id, item.libraryKey || 'default', item.relativePath || item.filepath, item.archiveSha256, item.contentProof, item.folderFingerprint, item.size, item.mtimeMs, item.sourceEvidence.fingerprint, item.metadataFingerprint, item.nestedBookIds.slice().sort()]),
      relations.map(({ leftId, rightId, declaredRelation, contentRelation, aiRelation, versionEvidenceUncertain, matchedPages, leftPages, rightPages, sources, aiRelations }) =>
        [leftId, rightId, declaredRelation, contentRelation, aiRelation, versionEvidenceUncertain, aiRelations, matchedPages, leftPages, rightPages, sources]))
    groups.push({ id: stableId(component.reviewShape === 'whole-book' ? 'dedupe-group' : 'dedupe-pair', items.map(item => item.id).sort()),
      reviewShape: component.reviewShape, kind, eligible, actionable: true,
      severity: eligible ? 'medium' : 'high', items, equivalenceClasses: classes, reasons, relations, evidenceRevision,
      suggestedKeepId: classes.find(item => item.eligible)?.suggestedKeepId || keeper(members).id, potentialBytes,
      verification: { status: members.every(item => item.inspection) ? 'verified' : members.some(item => item.inspection || item.archiveSha256) ? 'partial' : 'unverified', checkedAt: new Date().toISOString(),
        missingEvidence: items.filter(item => !item.contentProof).map(item => item.id), fromCache: members.every(item => item.inspection?.fromCache) },
      conflicts: [...items.filter(item => item.sourceEvidence.status !== 'known').map(item => ({ field: 'source', bookId: item.id, status: item.sourceEvidence.status })),
        ...scopeConflicts.map(key => ({ field: 'chapter-coverage', memberIds: JSON.parse(key), status: 'metadata-conflict' }))],
      evidence: { sha256: allExact ? members[0].archiveSha256 : null, imageCount: orderedEqual ? members[0].inspection.pageCount : null, identities: items.map(item => item.sourceEvidence), reasons },
      reviewReason: eligible ? null : kind })
  }
  return { groups: groups.sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.potentialBytes - a.potentialBytes || a.id.localeCompare(b.id)),
    coverageRelations: [...coverage.values()].sort((a, b) => a.leftId.localeCompare(b.leftId) || a.rightId.localeCompare(b.rightId)) }
}

const buildDuplicateGroups = (wrappedBooks, options) => buildDuplicateClassification(wrappedBooks, options).groups

module.exports = { normalizeTitle, parseBookSemantics, collectDuplicateCandidates, buildDuplicateGroups, buildDuplicateClassification }
