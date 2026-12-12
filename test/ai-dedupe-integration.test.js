const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const path = require('node:path')
const { createFixture, scan, archive } = require('./fixtures/dedupe-fixture.cjs')
const { AuditCache } = require('../modules/audit/cache.js')
const { buildDuplicateClassification } = require('../modules/audit/dedupe_candidates.js')
const { AuditWorkspaceManager } = require('../modules/audit/job_manager.js')
const { LibraryTaskCoordinator } = require('../modules/audit/task_coordinator.js')
const { loadAiBooks, bookSnapshotKey, legacyBookSnapshotKey } = require('../modules/audit/ai_snapshot.js')
const { AI_PROMPT_VERSION } = require('../modules/audit/ai_relation_contract.js')
const { DEDUPE_RULES_VERSION } = require('../modules/audit/dedupe_title.js')
const { atomicWriteJson, stableId } = require('../modules/audit/utils.js')

const semanticPair = { leftId: 'a', rightId: 'b', relation: 'same_work_different_edition' }
const semanticBooks = [
  { id: 'a', title: 'A summer journey', hash: null, metadataKey: 'exhentai:100:a', tags: {}, url: 'https://exhentai.org/g/100/a/', entries: { '01.jpg': 'original page' } },
  { id: 'b', title: 'ある夏の旅', hash: null, metadataKey: 'exhentai:200:b', tags: {}, url: 'https://exhentai.org/g/200/b/', entries: { 'front.png': 'translated first page', 'last.png': 'extra ending page in the translated edition' } }
]
const fixtureFor = async (t, descriptors) => {
  const fixture = await createFixture(descriptors)
  t.after(fixture.cleanup)
  return fixture
}
const memberIds = group => group.items.map(item => item.id).sort()
const findPair = (report, ids) => report.groups.find(group => JSON.stringify(memberIds(group)) === JSON.stringify([...ids].sort()))

test('a full local rebuild uses cached unrelated findings to keep ambiguous links as direct pairs', async t => {
  const exactEdition = archive({ '01.jpg': 'first story' })
  const fixture = await fixtureFor(t, [
    { id: 'a', title: '(C95) [Artist] Winter Journey', buffer: exactEdition },
    { id: 'b', title: '(C96) [Artist] Summer Letter', entries: { '01.jpg': 'second story' } },
    { id: 'c', title: '[Artist] Download Card', entries: { '01.jpg': 'download card illustration' } },
    { id: 'd', title: 'Archive copy', url: '', tags: {}, buffer: exactEdition }
  ].map((book, index) => ({ hash: null, url: `https://exhentai.org/g/${100 + index}/${String(index).repeat(10)}/`, ...book })))
  await fixture.Metadata.update({ title_jpn: '[Artist] Download Card' }, { where: {} })
  const manager = new AuditWorkspaceManager({ storePath: fixture.root, coordinator: new LibraryTaskCoordinator(), getPathContext: () => ({ library: fixture.library }) })
  await manager.initialize()
  const run = async options => {
    await manager.startDedupe({ library: fixture.library, databasePath: fixture.databasePath, metadataPath: fixture.metadataPath,
      auditStorePath: fixture.auditStorePath, scanMode: 'full', ...options })
    while (manager.getState().activeTask) await once(manager, 'state')
    assert.equal(manager.getState().channels.dedupe.status, 'completed')
    return await manager.getReport('dedupe')
  }
  const semanticPairs = [
    { leftId: 'a', rightId: 'c', relation: 'same_work_same_part' },
    { leftId: 'b', rightId: 'c', relation: 'same_work_different_edition' }
  ]
  const previous = await run({ semanticPairs, aiRunId: 'discovery-previous' })
  assert.ok(previous.groups.some(group => ['a', 'b', 'c'].every(id => memberIds(group).includes(id))))
  const reportPath = manager.getState().channels.dedupe.latestReportPath
  await manager.repository.writeReport(reportPath, { ...previous, dedupeRulesVersion: 11 })
  assert.equal((await manager.getReport('dedupe')).outdatedRules, true)

  const books = await loadAiBooks({ ...fixture, storePath: fixture.root })
  const findings = [['a', 'b'], ['a', 'd'], ['a', 'c']].map(([leftId, rightId]) => {
    const members = books.filter(book => book.id === leftId || book.id === rightId)
    const snapshotKeys = Object.fromEntries(members.map(book => [book.id, bookSnapshotKey(book)]))
    if (rightId === 'c') snapshotKeys.c = 'outdated book snapshot'
    return { id: `unrelated-${leftId}-${rightId}`, task: 'discovery', runId: 'discovery-previous',
      status: 'completed', promptVersion: AI_PROMPT_VERSION, rulesVersion: DEDUPE_RULES_VERSION,
      books: members, snapshotKeys, relations: [{ leftId, rightId, relation: 'unrelated' }] }
  })
  await atomicWriteJson(path.join(fixture.auditStorePath, 'ai', 'results.json'), findings)

  const report = await run()
  assert.ok(report.groups.every(group => !['a', 'b'].every(id => memberIds(group).includes(id))))
  for (const { leftId, rightId, relation } of semanticPairs) {
    const pair = findPair(report, [leftId, rightId])
    assert.equal(pair?.reviewShape, 'direct-pair')
    assert.equal(pair.relations[0].aiRelation, relation)
  }
  const exactCopy = findPair(report, ['a', 'd'])
  assert.deepEqual(exactCopy?.equivalenceClasses.map(group => group.memberIds), [['a', 'd']])
  assert.equal(exactCopy.eligible, true)
  assert.equal(report.aiCandidatePairs.semantic.length, 2)
  assert.equal(report.options.aiRunId, null)
})

test('an unrelated result blocks a weak link while preserving a cluster with explicit chapter containment', () => {
  const books = Object.entries({ a: 'Book Ch.1-4', b: 'Book Ch.1-3', c: 'Book Ch.2', d: 'Book' }).map(([id, title]) => ({
    raw: { id, filepath: `${id}.zip`, type: 'zip' }, effective: { title, tags: { artist: ['Artist'] } }
  }))
  const coveragePairs = [['a', 'b'], ['a', 'c'], ['b', 'c']].map(([leftId, rightId]) =>
    ({ leftId, rightId, relation: 'same_work_left_contains_right' }))
  const semanticPairs = [{ leftId: 'b', rightId: 'd', relation: 'same_work_different_edition' }]
  const report = buildDuplicateClassification(books, { coveragePairs, semanticPairs, unrelatedPairs: [{ leftId: 'a', rightId: 'd' }] })
  assert.deepEqual(report.groups.map(memberIds).sort(), [['a', 'b', 'c'], ['b', 'd']])
  const cluster = findPair(report, ['a', 'b', 'c'])
  assert.equal(cluster.reviewShape, 'coverage-cluster')
  assert.equal(cluster.relations.length, 3)
  const pair = findPair(report, ['b', 'd'])
  assert.equal(pair.reviewShape, 'direct-pair')
  assert.equal(pair.relations[0].aiRelation, 'same_work_different_edition')
})

test('local worker hydrates only canonical metadata AI keys and keeps semantic values out of reports', async t => {
  const fixture = await fixtureFor(t, ['a', 'b', 'c'].map((id, index) => ({
    id, title: `Unrelated local title ${id}`, hash: null, tags: {}, url: '', entries: { '01.jpg': id.repeat(index + 5) }
  })))
  await fixture.Manga.update({ bundleSize: 999 }, { where: {} })
  const options = { scanMode: 'full', semanticPairs: [
    { leftId: 'a', rightId: 'b', relation: 'same_work_different_edition' },
    { leftId: 'b', rightId: 'c', relation: 'same_work_different_edition' }
  ] }
  const baseline = await scan(fixture, options, 'before-hydration')
  assert.equal(baseline.groups.length, 2)
  const books = await loadAiBooks({ ...fixture, storePath: fixture.root })
  assert.ok(books.every(book => book.size === 999 && book.mtimeMs === null && book.actualPageCount === null))
  const cache = await AuditCache.open(fixture.auditStorePath)
  const value = { workTitle: 'Shared normalized family', familyTitle: 'Shared normalized family', titleAliases: [] }
  for (const book of books.slice(0, 2)) await cache.putAiResult(stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION), { kind: 'book-semantic', version: 3, value })
  const last = books[2]
  const inspected = baseline.groups.flatMap(group => group.items).find(item => item.id === last.id)
  await cache.putAiResult(stableId('ai-semantic-v4', bookSnapshotKey(inspected), AI_PROMPT_VERSION), { kind: 'book-semantic', version: 3, value })
  await cache.putAiResult(stableId('ai-semantic-v3', legacyBookSnapshotKey(last), AI_PROMPT_VERSION, 3), { kind: 'book-semantic', version: 3, value })
  await cache.close()
  const misses = await scan(fixture, options, 'physical-and-legacy-misses')
  assert.equal(misses.groups.length, 2, 'physical inspection and legacy keys must not hydrate the last member')
  const canonical = await AuditCache.open(fixture.auditStorePath)
  await canonical.putAiResult(stableId('ai-semantic-v4', bookSnapshotKey(last), AI_PROMPT_VERSION), { kind: 'book-semantic', version: 3, value })
  await canonical.db.exec(`CREATE TRIGGER forbid_ai_update BEFORE UPDATE ON ai_results BEGIN SELECT RAISE(FAIL, 'AI cache is read only'); END;
    CREATE TRIGGER forbid_ai_insert BEFORE INSERT ON ai_results BEGIN SELECT RAISE(FAIL, 'AI cache is read only'); END;`)
  await canonical.close()
  const hydrated = await scan(fixture, options, 'canonical-hydration')
  assert.deepEqual(hydrated.groups.map(memberIds), [['a', 'b', 'c']])
  assert.equal(hydrated.groups[0].reviewShape, 'whole-book')
  assert.ok(hydrated.groups[0].items.every(item => item.evidenceRef && item.contentProof && item.aiSemantic === undefined))
})

test('AI semantic discovery creates a locally verified manual group without inventing content equivalence', async t => {
  const fixture = await fixtureFor(t, semanticBooks)
  const original = await scan(fixture, { scanMode: 'full' }, 'ai-baseline')
  assert.deepEqual(original.groups, [], 'this pair must be absent from every existing deterministic candidate path')

  const imported = await scan(fixture, { scanMode: 'daily', bookIds: ['a', 'b'], candidatePairs: [semanticPair], baseReport: original, groupIds: [] }, 'ai-import')
  assert.equal(imported.options.scope, 'candidates')
  assert.equal(imported.groups.length, 1)
  const group = imported.groups[0]
  assert.deepEqual(memberIds(group), ['a', 'b'])
  assert.equal(group.kind, 'candidate-review')
  assert.ok(group.reasons.some(reason => reason.code === 'ai-semantic'))
  assert.equal(group.verification.status, 'verified')
  assert.ok(group.items.every(item => item.contentProof && item.evidenceRef), 'the imported pair must be inspected locally')
  assert.deepEqual(group.equivalenceClasses, [])
  assert.equal(group.eligible, false)
  assert.equal(group.potentialBytes, 0)
  assert.equal(imported.summary.eligibleDuplicateGroups, 0)
})

test('AI targeted import preserves unrelated existing groups and daily scans can retain the semantic relationship', async t => {
  const exactBuffer = archive({ '001.jpg': 'unrelated exact duplicate content' })
  const fixture = await fixtureFor(t, [
    ...semanticBooks,
    { id: 'c', title: 'Unrelated duplicate one', hash: null, tags: {}, url: '', buffer: exactBuffer },
    { id: 'd', title: 'Unrelated duplicate two', hash: null, tags: {}, url: '', buffer: exactBuffer }
  ])
  const original = await scan(fixture, { scanMode: 'full' }, 'ai-existing-group')
  assert.equal(original.groups.length, 1)
  const unaffected = findPair(original, ['c', 'd'])
  assert.ok(unaffected)
  assert.deepEqual(unaffected.equivalenceClasses.map(item => item.memberIds.sort()), [['c', 'd']])

  const imported = await scan(fixture, { scanMode: 'daily', bookIds: ['a', 'b'], candidatePairs: [semanticPair], baseReport: original, groupIds: [] }, 'ai-targeted-import')
  assert.equal(imported.groups.length, 2)
  assert.deepEqual(findPair(imported, ['c', 'd']), unaffected, 'unselected groups retain their existing evidence and review identity')
  assert.deepEqual(findPair(imported, ['a', 'b']).equivalenceClasses, [])
  assert.equal(imported.aiCandidatePairs.semantic.length, 1)

  const replayed = await scan(fixture, { scanMode: 'daily', aiCandidatePairs: imported.aiCandidatePairs }, 'ai-replayed-daily')
  const replayedPair = findPair(replayed, ['a', 'b'])
  assert.ok(replayedPair, 'a local daily check must retain a previous AI relation without a new AI request')
  assert.equal(replayedPair.verification.status, 'verified')
  assert.ok(replayedPair.items.every(item => item.contentProof && item.evidenceRef))

  const scoped = await scan(fixture, { scanMode: 'full', baseReport: imported, groupIds: [findPair(imported, ['a', 'b']).id] }, 'ai-replayed-scoped')
  assert.ok(findPair(scoped, ['a', 'b']), 'verifying one group must retain its unchanged AI relation')
  assert.deepEqual(findPair(scoped, ['c', 'd']), unaffected)

  const nextScan = await scan(fixture, { scanMode: 'daily', semanticPairs: [semanticPair] }, 'ai-following-daily')
  const retained = findPair(nextScan, ['a', 'b'])
  assert.ok(retained, 'the explicit semantic pair must survive the next library scan')
  assert.ok(retained.reasons.some(reason => reason.code === 'ai-semantic'))
  assert.equal(retained.verification.status, 'verified')
  assert.deepEqual(retained.equivalenceClasses, [])
  assert.equal(retained.eligible, false)
  assert.deepEqual(findPair(nextScan, ['c', 'd']).equivalenceClasses.map(item => item.memberIds.sort()), [['c', 'd']])
})

test('full local verification combines connected same-work coverage into one review cluster without inferring equivalence', async t => {
  const fixture = await fixtureFor(t, [
    { id: 'a', title: 'Title Ch.1-3', hash: null, metadataKey: 'exhentai:301:a', url: 'https://exhentai.org/g/301/a/', entries: { '01.jpg': 'one', '02.jpg': 'two', '03.jpg': 'three' } },
    { id: 'b', title: 'Title Ch.2', hash: null, metadataKey: 'exhentai:302:b', url: 'https://exhentai.org/g/302/b/', entries: { '01.jpg': 'two', '02.jpg': 'three' } },
    { id: 'c', title: 'Title Ch.2 [Digital]', hash: null, metadataKey: 'exhentai:303:c', url: 'https://exhentai.org/g/303/c/', entries: { '01.jpg': 'other', '02.jpg': 'other ending' } }
  ])
  const report = await scan(fixture, { scanMode: 'full', semanticPairs: [
    { leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' },
    { leftId: 'b', rightId: 'c', relation: 'same_work_different_edition' }],
  coveragePairs: [{ leftId: 'a', rightId: 'c', relation: 'same_work_left_contains_right' }] }, 'scope-separated')
  assert.deepEqual(report.groups.map(group => memberIds(group)).sort(), [['a', 'b', 'c']])
  assert.ok(report.coverageRelations.some(pair => pair.leftId === 'a' && pair.rightId === 'b' && pair.relation === 'left_contains_right'))
  assert.ok(report.coverageRelations.some(pair => pair.leftId === 'a' && pair.rightId === 'c' && pair.relation === 'left_contains_right'))
  assert.equal(report.groups[0].reviewShape, 'coverage-cluster')
  assert.equal(report.groups[0].relations.length, 3)
  assert.ok(report.groups.every(group => group.equivalenceClasses.every(entry => !entry.memberIds.includes('a'))))
  assert.equal(report.summary.duplicateGroups, 1)
  assert.equal(report.summary.coverageRelations, 2)
})
