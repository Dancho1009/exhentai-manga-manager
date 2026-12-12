const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { parseTitleParts, parseBookSemantics, normalizeTitle, isWholeIssue, isCompiledWork, DEDUPE_REPORT_RULES_VERSION } = require('../modules/audit/dedupe_title.js')
const { bookCoverageRelation } = require('../modules/audit/part_coverage.js')
const { buildDuplicateGroups, buildDuplicateClassification } = require('../modules/audit/dedupe_candidates.js')
const { AuditReportRepository } = require('../modules/audit/report_repository.js')
const { AuditWorkspaceManager } = require('../modules/audit/job_manager.js')
const { LibraryTaskCoordinator } = require('../modules/audit/task_coordinator.js')
const { createFixture, scan } = require('./fixtures/dedupe-fixture.cjs')
const lovelyAina = require('./fixtures/lovely-aina.cjs')

const book = (id, title, extra = {}) => ({ raw: { id, title, filepath: `C:/fixture/${id}.zip`, type: 'zip', url: '', hash: null, bundleSize: 100 },
  effective: { title, url: '', tags: { artist: ['same-artist'] } }, ...extra })
const inspectedBook = (id, title, pageCount, extra = {}) => book(id, title, {
  inspection: { formatVersion: 2, pageCount, imageSignature: `pages-${id}`, imageMultisetSignature: `set-${id}`,
    ancillarySignature: 'empty', ancillary: [], images: Array.from({ length: pageCount }, (_, index) => ({ sha256: `${id}-${index}` })) }, ...extra
})

test('whole issues and compiled works cannot enter ordinary or historical coverage candidates', () => {
  for (const options of [{}, { coveragePairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' }] }]) {
    const issue = inspectedBook('a', 'COMIC ExE 60', 150)
    const compiled = inspectedBook('b', 'A collected work', 130)
    issue.raw.hash = compiled.raw.hash = 'shared-sample'
    compiled.inspection.images[0].sha256 = issue.inspection.images[0].sha256
    compiled.inspection.images[1].sha256 = issue.inspection.images[1].sha256
    const result = buildDuplicateClassification([issue, compiled], options)
    assert.deepEqual(result.groups, [])
    assert.deepEqual(result.coverageRelations, [])
  }
})

test('named disjoint parts reject ordinary page coverage and historical AI coverage but retain exact conflicts', () => {
  for (const options of [{}, { coveragePairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' }] }]) {
    const first = inspectedBook('a', 'Work 前編', 2), last = inspectedBook('b', 'Work 後編', 3)
    last.inspection.images.splice(0, 2, ...first.inspection.images)
    first.raw.hash = last.raw.hash = 'shared-sample'
    const result = buildDuplicateClassification([first, last], options)
    assert.deepEqual(result.groups, [])
    assert.deepEqual(result.coverageRelations, [])
    last.archiveSha256 = first.archiveSha256 = 'identical-archive'
    const exact = buildDuplicateClassification([first, last], options)
    assert.equal(exact.groups.length, 1)
    assert.equal(exact.groups[0].relations[0].metadataConflict, true)
    assert.equal(exact.groups[0].eligible, false)
  }
})

test('zero matching pages in a same-work short story and compiled edition stay a suspected coverage review', () => {
  const result = buildDuplicateClassification([inspectedBook('a', 'Work', 35), inspectedBook('b', 'Work', 195)])
  assert.equal(result.groups.length, 1)
  assert.equal(result.groups[0].kind, 'coverage-review')
  assert.equal(result.groups[0].eligible, false)
  const relation = result.groups[0].relations[0]
  assert.equal(relation.relation, 'right_contains_left')
  assert.equal(relation.contentRelation, 'no-exact-pages')
  assert.equal(relation.matchedPages, 0)
  assert.equal(relation.verified, true)
  assert.deepEqual([relation.leftUniquePages, relation.rightUniquePages], [35, 195])
  assert.deepEqual(result.groups[0].equivalenceClasses, [])
})

test('zero-page suspected coverage requires pair work evidence beyond weak collisions or one-book aliases', () => {
  for (const hint of ['sample-hash', 'filename-id', 'ai-alias', 'disjoint']) {
    const short = inspectedBook('a', hint === 'disjoint' ? 'Work 前編' : 'Unrelated short', 35)
    const compiled = inspectedBook('b', hint === 'disjoint' ? 'Work 後編' : 'Different compiled work', 195)
    short.raw.hash = compiled.raw.hash = 'shared-sample'
    if (hint === 'filename-id') {
      short.raw.filepath = 'C:/fixture/a [12345].zip'; compiled.raw.filepath = 'C:/fixture/b [12345].zip'
    }
    if (hint === 'ai-alias') {
      short.aiSemantic = compiled.aiSemantic = { workTitle: 'Shared alias' }
      short.effective.tags = { artist: ['first'] }; compiled.effective.tags = { artist: ['second'] }
    }
    assert.deepEqual(buildDuplicateClassification([short, compiled]).coverageRelations, [], hint)
  }
  const short = inspectedBook('a', 'Original', 35), compiled = inspectedBook('b', 'Translation', 195)
  const result = buildDuplicateClassification([short, compiled], { semanticPairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_different_edition' }] })
  assert.equal(result.groups[0].kind, 'coverage-review')
  assert.equal(result.coverageRelations[0].aiRelations[0], 'same_work_different_edition')
})

test('real strong pair edges assemble a work cluster across bilingual families and retain all direct relations', () => {
  const result = buildDuplicateClassification([
    book('a', 'Original 1-3 | 作品 総集編'), book('b', '作品 2'), book('c', '作品 2 [Digital]'), book('d', '作品 3')
  ], { semanticPairs: [{ leftId: 'b', rightId: 'c', relation: 'same_work_different_edition' }], coveragePairs: [
    { leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' },
    { leftId: 'a', rightId: 'd', relation: 'same_work_left_contains_right' }
  ] })
  assert.deepEqual(result.groups.map(group => group.items.map(item => item.id)), [['a', 'b', 'c', 'd']])
  assert.equal(result.groups[0].reviewShape, 'coverage-cluster')
  assert.ok(result.groups[0].relations.some(pair => pair.leftId === 'b' && pair.rightId === 'c' && pair.aiRelation === 'same_work_different_edition'))
  assert.ok(result.groups[0].relations.some(pair => pair.leftId === 'a' && pair.rightId === 'd'))
})

test('unknown or different-part AI edges do not bridge a coverage work cluster', () => {
  for (const relation of [undefined, 'unknown', 'same_series_different_part']) {
    const result = buildDuplicateClassification([book('a', 'Work Ch.1-3'), book('b', 'Work Ch.2'), book('c', 'Work Ch.2-4')], {
      coveragePairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' }],
      semanticPairs: [{ leftId: 'b', rightId: 'c', relation }]
    })
    assert.deepEqual(result.groups.map(group => group.items.map(item => item.id)), [['a', 'b']], relation)
    assert.deepEqual(result.coverageRelations.map(pair => [pair.leftId, pair.rightId]), [['a', 'b']], relation)
  }
})

test('non-same-work AI hints do not suppress independent page source or title-author coverage evidence', () => {
  for (const evidence of ['pages', 'source', 'title-author']) {
    const left = inspectedBook('a', 'Work Ch.2', 24), right = inspectedBook('b', 'Work Ch.2-4', 36)
    if (evidence === 'pages') right.inspection.images.splice(0, 24, ...left.inspection.images)
    if (evidence === 'source') left.effective.url = right.effective.url = 'https://exhentai.org/g/100/aaaaaaaaaa/'
    if (evidence === 'title-author') {
      left.effective.title_jpn = right.effective.title_jpn = 'Work'
    }
    const result = buildDuplicateClassification([left, right], { semanticPairs: [{ leftId: 'a', rightId: 'b', relation: 'unknown' }] })
    assert.equal(result.groups.length, 1, evidence)
    assert.equal(result.groups[0].kind, 'coverage-review', evidence)
    assert.equal(result.coverageRelations.length, 1, evidence)
    assert.ok(result.coverageRelations[0].sources.some(source => source !== 'ai-semantic'), evidence)
    assert.ok(!result.coverageRelations[0].sources.includes('ai-semantic'), evidence)
  }
})

test('removing a strong work cluster rebuilds the remaining weak component from its accepted edges', () => {
  const books = [['a', 24], ['b', 35], ['c', 35], ['d', 36], ['e', 37]].map(([id, count]) =>
    inspectedBook(id, 'Work', count, { effective: { title: 'Work', url: '', tags: ['b', 'd', 'e'].includes(id) ? { artist: ['creator'] } : {} } }))
  for (const item of books) item.raw.pageCount = item.inspection.pageCount
  books[0].raw.hash = books[1].raw.hash = 'sample-a-b'
  books[1].raw.coverHash = books[2].raw.coverHash = 'cover-b-c'
  const result = buildDuplicateClassification(books)
  assert.deepEqual(result.groups.map(group => [group.items.map(item => item.id), group.reviewShape]).sort(), [
    [['a', 'b'], 'direct-pair'], [['b', 'c'], 'direct-pair'], [['b', 'd', 'e'], 'whole-book']
  ])
  assert.ok(result.groups.every(group => group.reasons.length && group.relations.length))
  assert.deepEqual(result.groups.find(group => group.items.length === 3).relations.map(pair => [pair.leftId, pair.rightId]),
    [['b', 'd'], ['b', 'e'], ['d', 'e']])
})

test('pure shared-hash coverage keeps coverage kind and every coverage source reason', () => {
  const first = book('a', 'Work 1-3'), second = book('b', 'Work 2')
  first.raw.hash = second.raw.hash = 'shared-sample'
  const result = buildDuplicateClassification([first, second], { coveragePairs: [
    { leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' }
  ] })
  assert.equal(result.groups[0].kind, 'coverage-review')
  assert.deepEqual(result.groups[0].reasons.map(reason => reason.code).sort(), ['ai-semantic', 'sample-hash'])
})

test('a short story magazine qualifier is published-in information, never a work volume or implied chapter one', () => {
  const title = '[ぐすたふ] 君は輝く月花のように (コミックメガストア Vol.13) [中国翻訳]'
  const semantic = parseBookSemantics(book('a', title))
  assert.equal(semantic.chapter, null)
  assert.equal(semantic.volume, null)
  assert.equal(semantic.publications[0].kind, 'embedded')
  assert.equal(semantic.publications[0].issue, '13')
  assert.deepEqual(semantic.languages, ['chinese'])
  const later = parseTitleParts('[ぐすたふ] 君は輝く月花のように 第3話 (コミックメガストア Vol.16) [中国翻訳]')
  assert.deepEqual(later.chapter, { start: 3, end: null })
  assert.equal(later.volume, null)
  assert.equal(later.publications[0].issue, '16')
  assert.notEqual(later.key, semantic.titles[0])
})

test('chapter notation and zero padding normalize while real volumes, ranges and dates stay distinct', () => {
  const variants = ['Title Ch.01', 'Title Chapter 1', 'Title 第1話', 'Title 第1话']
  assert.equal(new Set(variants.map(title => parseTitleParts(title).key)).size, 1)
  assert.notEqual(parseTitleParts('Title 第1話').key, parseTitleParts('Title 第2話').key)
  assert.notEqual(parseTitleParts('Title 第1話').key, parseTitleParts('Title 第1卷').key)
  assert.notEqual(parseTitleParts('Title').key, parseTitleParts('Title Ch.1').key)
  assert.deepEqual(parseTitleParts('Title Ch.1–3').chapter, { start: 1, end: 3 })
  assert.deepEqual(parseTitleParts('Title Vol.2').volume, { start: 2, end: null })
  assert.equal(parseTitleParts('Title 2023-08').chapter, null)
})

test('title identity keeps meaningful plus and exclamation marks', () => {
  assert.notEqual(parseTitleParts('Connect+').key, parseTitleParts('Connect').key)
  assert.notEqual(parseTitleParts('Papakatsu!!').key, parseTitleParts('Papakatsu!').key)
  assert.equal(parseTitleParts('Title 1+2+3話').chapterCoverage.kind, 'list')
})

test('filled heart runs retain the actual heart count across glyphs and variation selectors', () => {
  assert.equal(normalizeTitle('Kyockcho ❤❤'), 'kyockcho♥♥')
  assert.equal(normalizeTitle('Kyockcho ❤️♥️'), 'kyockcho♥♥')
  assert.notEqual(parseTitleParts('Kyockcho ❤❤').key, parseTitleParts('Kyockcho ❤❤❤').key)
  assert.equal(parseTitleParts('Title ♡').key, parseTitleParts('Title').key)
})

test('terminal heart counts supply local named parts before removing numeric work ordinals', () => {
  for (const [title, slot] of [['Work❤❤ (COMIC BAVEL 2020-02) [Digital]', '2'],
    ['Work❤️♥️ (Complete Edition)', '2'], ['Work❤❤❤ [Chinese]', '3'], ['Work❤❤ | 作品♥♥', '2']]) {
    const part = parseTitleParts(title)
    assert.deepEqual(part.namedPart, { axis: 'heart-count', slot }, title)
    assert.equal(part.chapter, null)
    assert.equal(part.volume, null)
    assert.equal(part.partCoverage, null)
  }
  assert.equal(parseTitleParts('Work❤❤').body, 'Work❤❤')
  assert.equal(parseTitleParts('Work❤❤').key, 'work♥♥|unmarked')
  assert.equal(parseTitleParts('Work❤❤ (Complete Edition)').familyTitle, 'Work❤❤')
  for (const title of ['Work❤', 'Work♡♡', 'Work💗💗', 'Work!!', 'Work★★', 'Work❤❤ Afterword',
    'Work❤❤ Ch.2', 'Work❤❤ 2', 'Work (❤❤)', 'Work [❤❤]']) {
    assert.equal(parseTitleParts(title).namedPart, null, title)
  }
  assert.deepEqual(parseTitleParts('Work❤❤ [前編]').namedPart, { axis: 'zenkou', slot: 'first' })
  assert.equal(bookCoverageRelation(parseTitleParts('Work❤❤'), parseTitleParts('Work❤❤❤')), 'disjoint')
  assert.equal(bookCoverageRelation(parseTitleParts('Work❤❤'), parseTitleParts('Work')), 'unknown')
})

test('local heart count survives unmarked translations and AI aliases while same-axis conflicts stay explicit', () => {
  for (const item of lovelyAina.books) {
    const wrapped = book(item.id, item.title, { raw: { ...book(item.id, '').raw, filepath: `C:/fixture/${item.relativePath}` },
      effective: { title: item.title, title_jpn: item.title_jpn, tags: { artist: ['Kyockcho'] } },
      aiSemantic: { ...item.aiSemantic, workTitle: 'Wrong❤❤❤❤', titleAliases: ['Wrong❤❤❤❤'] } })
    const semantic = parseBookSemantics(wrapped)
    assert.deepEqual(semantic.namedPart, { axis: 'heart-count', slot: item.slot }, item.id)
    assert.equal(semantic.ordinalConflict, false)
    assert.equal(semantic.chapter, null)
    assert.equal(semantic.volume, null)
  }
  const filenameOnly = book('filename', 'Unmarked', { raw: { ...book('filename', '').raw, filepath: 'C:/fixture/Work❤❤.zip' } })
  assert.deepEqual(parseBookSemantics(filenameOnly).namedPart, { axis: 'heart-count', slot: '2' })
  const conflict = parseBookSemantics(book('1', 'Work❤❤', { effective: { title: 'Work❤❤', title_jpn: '作品❤❤❤', tags: {} } }))
  assert.equal(conflict.namedPart, null)
  assert.equal(conflict.ordinalConflict, true)
  const bilingualConflict = parseTitleParts('Work❤❤ | 作品❤❤❤')
  assert.equal(bilingualConflict.namedPart, null)
  assert.equal(bilingualConflict.ordinalConflict, true)
})

test('an internally conflicting bilingual heart count cannot be restored by another local title', () => {
  const semantic = parseBookSemantics(book('1', 'Work❤❤', {
    effective: { title: 'Work❤❤', title_jpn: '作品❤❤ | Work❤❤❤', tags: { artist: ['Creator'] } }
  }))
  assert.equal(semantic.namedPart, null)
  assert.equal(semantic.ordinalConflict, true)
  assert.equal(bookCoverageRelation(semantic, parseTitleParts('Work❤❤❤')), 'unknown')
  const numericConflict = parseBookSemantics(book('1', 'Work❤❤', {
    effective: { title: 'Work❤❤', title_jpn: '作品 Ch.1 Ch.2', tags: {} }
  }))
  assert.deepEqual(numericConflict.namedPart, { axis: 'heart-count', slot: '2' })
  assert.equal(numericConflict.ordinalConflict, true)
})

test('Lovely Aina old edition and coverage pairs retain same-count editions without heart-part bridges', () => {
  const books = lovelyAina.books.map(item => inspectedBook(item.id, item.title, item.pageCount, {
    raw: { ...book(item.id, '').raw, filepath: `C:/fixture/${item.relativePath}` },
    effective: { title: item.title, title_jpn: item.title_jpn, tags: { artist: ['Kyockcho'] } }, aiSemantic: item.aiSemantic
  }))
  const result = buildDuplicateClassification(books, { semanticPairs: lovelyAina.semanticPairs,
    coveragePairs: [{ leftId: books[0].raw.id, rightId: books[2].raw.id, relation: 'same_work_left_contains_right' }] })
  assert.deepEqual(result.groups.map(group => group.items.map(item => item.id).sort()).sort(), [
    ['0933906c-4056-4446-a154-3d4a9c42edf0', '8f0d1bf5-f86d-40b2-b32f-a240c04a8ba4'],
    ['a545b9ce-25d7-407b-81e8-674e07f8c00f', 'aed549f5-42a7-40a5-954a-814d1ea498dd']
  ])
  assert.equal(result.groups.flatMap(group => group.relations).length, 2)
  assert.ok(result.groups.flatMap(group => group.relations).every(pair => pair.matchedPages === 0 && pair.aiRelation === 'same_work_different_edition'))
  assert.deepEqual(result.coverageRelations, [])
})

test('strong archive and page equality retain cross-heart metadata conflicts for manual review', () => {
  for (const proof of ['archive', 'pages']) {
    const left = inspectedBook('a', 'Work❤❤', 2), right = inspectedBook('b', 'Work❤❤❤', 2)
    if (proof === 'archive') left.archiveSha256 = right.archiveSha256 = 'identical-archive'
    else right.inspection = structuredClone(left.inspection)
    const result = buildDuplicateClassification([left, right], { semanticPairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_different_edition' }] })
    assert.equal(result.groups.length, 1, proof)
    assert.equal(result.groups[0].relations[0].metadataConflict, true, proof)
    assert.equal(result.groups[0].eligible, false, proof)
    assert.ok(result.groups[0].equivalenceClasses.every(item => !item.eligible), proof)
  }
})

test('named work parts compare aliases on their own axis without guessing chapter numbers', () => {
  const first = parseTitleParts('[Enokido] Nen Ichi Ouse [Zen Pen]')
  assert.deepEqual(first.namedPart, { axis: 'zenkou', slot: 'first' })
  assert.equal(first.body, 'Nen Ichi Ouse')
  assert.equal(first.chapter, null)
  assert.equal(first.partCoverage, null)
  for (const label of ['前編', '前篇', 'ZenPen']) {
    assert.equal(bookCoverageRelation(first, parseTitleParts(`Nen Ichi Ouse ${label}`)), 'equal')
    assert.equal(first.key, parseTitleParts(`Nen Ichi Ouse ${label}`).key)
    assert.equal(first.key, parseTitleParts(`Nen Ichi Ouse ${label} [Chinese]`).key)
  }
  assert.equal(bookCoverageRelation(first, parseTitleParts('Nen Ichi Ouse [Kouhen]')), 'disjoint')
  assert.equal(bookCoverageRelation(first, parseTitleParts('Nen Ichi Ouse Ch.1')), 'unknown')
  assert.equal(bookCoverageRelation(first, parseTitleParts('Nen Ichi Ouse 上巻')), 'unknown')
  for (const [label, axis, slot] of [['中篇', 'zenkou', 'middle'], ['Chuuhen', 'zenkou', 'middle'], ['後編', 'zenkou', 'last'],
    ['上巻', 'jouge', 'first'], ['Joukan', 'jouge', 'first'], ['中巻', 'jouge', 'middle'], ['下巻', 'jouge', 'last'], ['Gekan', 'jouge', 'last']]) {
    assert.deepEqual(parseTitleParts(`Work [${label}]`).namedPart, { axis, slot }, label)
  }
  const same = parseBookSemantics(book('named', 'Work 前編', { effective: { title: 'Work 前編', title_jpn: '作品 前篇', tags: {} } }))
  assert.deepEqual(same.namedPart, { axis: 'zenkou', slot: 'first' })
  assert.equal(same.ordinalConflict, false)
  const conflicting = parseBookSemantics(book('named', 'Work 前編', { effective: { title: 'Work 前編', title_jpn: '作品 後編', tags: {} } }))
  assert.equal(conflicting.namedPart, null)
  assert.equal(conflicting.ordinalConflict, true)
})

test('compact suffixes and collection ranges preserve the complete neutral coverage', () => {
  for (const [title, familyTitle, partCoverage] of [
    ['援助交配10', '援助交配', { kind: 'single', value: 10 }],
    ['こうげき!1-6', 'こうげき!', { kind: 'list', values: [1, 2, 3, 4, 5, 6] }],
    ['Enjo Kouhai Soushuuhen 1+ 5-11', 'Enjo Kouhai', { kind: 'list', values: [1, 5, 6, 7, 8, 9, 10, 11] }],
    ['援助交配総集編1+ 5-11', '援助交配', { kind: 'list', values: [1, 5, 6, 7, 8, 9, 10, 11] }],
    ['作品その2.5', '作品', { kind: 'single', value: 2.5 }],
    ['作品199', '作品', { kind: 'single', value: 199 }],
    ['Title (2)', 'Title', { kind: 'single', value: 2 }],
    ['Title (1-3)', 'Title', { kind: 'list', values: [1, 2, 3] }],
    ['Title II', 'Title', { kind: 'single', value: 2 }],
    ['Title Ⅵ', 'Title', { kind: 'single', value: 6 }]
  ]) {
    const parsed = parseTitleParts(title)
    assert.deepEqual(parsed.partCoverage, partCoverage, title)
    assert.equal(parsed.familyTitle, familyTitle, title)
  }
  assert.notEqual(parseTitleParts('Title (2)').key, parseTitleParts('Title (3)').key)
})

test('subtitle separators cannot turn ranges, time modifiers or percentages into a single part', () => {
  assert.deepEqual(parseTitleParts('作品5〜時間停止編〜').partCoverage, { kind: 'single', value: 5 })
  assert.deepEqual(parseTitleParts('Title 2 - Subtitle').partCoverage, { kind: 'single', value: 2 })
  for (const title of ['Title 15年~', 'Title 50%~', '作品15年〜後日談〜', '作品50%〜後日談〜', 'Title 2023-08',
    '作品200', '作品2023', 'Title (2023)', 'Title (2023-08-01)', 'Title 2023-08-01', 'Title (1920x1080)',
    ...['年', 'ヶ月', '日', '時', '分', '秒', '枚', '円', '万', '%', '％'].map(unit => `作品15${unit}`)]) {
    assert.equal(parseTitleParts(title).partCoverage, null, title)
  }
})

test('explicit shaa-me and 話目 ordinals become chapters', () => {
  for (const title of ['Title 2-sha-me', 'Title 2 sha-me', 'Title 2shame', 'Title 2話目']) {
    const parsed = parseTitleParts(title)
    assert.deepEqual(parsed.chapter, { start: 2, end: null }, title)
    assert.equal(parsed.body, 'Title', title)
  }
})

test('family titles remove collection completeness markers and preserve bilingual slash titles', () => {
  for (const marker of ['総集編', '総集篇', '总集编', 'Soushuuhen', '合本版', '合集', 'Complete Edition', 'Collection', 'Incomplete', '(全)']) {
    assert.equal(parseTitleParts(`Work ${marker}`).familyTitle, 'Work', marker)
  }
  const semantic = parseBookSemantics(book('1', 'Fate/stay night | 命运之夜 Collection', {
    effective: { title: 'Fate/stay night | 命运之夜 Collection', title_jpn: 'フェイト 総集編', tags: {} }
  }))
  assert.equal(semantic.familyTitle, 'フェイト')
  assert.deepEqual(semantic.familyTitles, ['フェイト', 'fatestaynight', '命运之夜'])
})

test('bilingual collection family aliases survive a list or range in the first translation', () => {
  for (const [title, familyTitle, familyTitles] of [
    ['Enjo Kouhai Soushuuhen 1+ 5-11 | 援助交配 総集編', 'Enjo Kouhai', ['enjokouhai', '援助交配']],
    ['Work 1+ 5-11 ｜ 作品 総集編', 'Work', ['work', '作品']],
    ['Fate/stay night 1-3 | 命运之夜 Collection | Fate/stay night 総集編', 'Fate/stay night', ['fatestaynight', '命运之夜']]
  ]) {
    const semantic = parseBookSemantics(book('1', title))
    assert.deepEqual(semantic.familyTitles, familyTitles, title)
    assert.equal(semantic.familyTitle, familyTitle, 'The existing preferred family-title field stays canonical')
  }
})

test('confirmed publication aliases support hash issues and year-number issues with separators', () => {
  for (const [left, right] of [['異世快楽天 #2', 'Isekai Rakuten #02'], ['Weekly 快楽天 #3', 'Weekly Kairakuten #03'],
    ['Angel 倶楽部 #4', 'Angel Club #04'], ['サイベリア plus #5', 'Cyberia Plus #05'],
    ['二次元ドリームマガジン #6', '2D Comic Magazine #06'], ['別冊コミックアンリアル #7', 'Bessatsu Comic Unreal #07'],
    ['快楽天 #8', 'COMIC Kairakuten #08']]) {
    const a = parseTitleParts(left), b = parseTitleParts(right)
    assert.equal(a.publications[0]?.kind, 'whole-issue', left)
    assert.equal(a.key, b.key, right)
  }
  assert.equal(parseTitleParts('コミックゼロス #55').publications[0]?.issue, '55')
  assert.equal(parseTitleParts('BugBug 2023 No.12').publications[0]?.issue, '2023-12')
  assert.equal(parseTitleParts('BugBug 2023 #12').publications[0]?.issue, '2023-12')
  assert.equal(parseTitleParts('別冊コミック #9').publications[0]?.issue, '9')
  for (const title of ['COMIC ExE60', 'Obscure Press 60', 'Title 60 (COMIC ExE)']) {
    assert.deepEqual(parseTitleParts(title).publications, [], title)
  }
})

test('shared whole-issue role accepts wrapped and summary books with explicit AI publication override', () => {
  const wrapped = book('issue', 'COMIC ExE 60')
  const summary = { title: 'COMIC ExE 60', tags: {}, semantic: parseBookSemantics(wrapped) }
  assert.equal(isWholeIssue(wrapped), true)
  assert.equal(isWholeIssue(summary), true)
  assert.equal(isWholeIssue({ ...wrapped, aiSemantic: { publication: null } }), false)
  assert.equal(isWholeIssue({ ...summary, aiSemantic: { publication: null } }), false)
  assert.equal(isWholeIssue({ title: 'Unknown', aiSemantic: { publication: { kind: 'whole-issue' } } }), true)
})

test('compiled work role uses positive page-count precedence and explicit collection evidence', () => {
  for (const value of [{ declaredPageCount: 120 }, { pageCount: 120 }, { actualPageCount: 0, declaredPageCount: 120 },
    { actualPageCount: null, declaredPageCount: 0, pageCount: 120 }, { tags: { other: ['tankoubon'] } },
    { tags: { misc: ['anthology'] } }, { tags: { other: ['compilation'] } }, { title: 'Work 総集編' },
    { title: 'Work Ch.1-3' }, { title: 'Work 1+3+5' }]) {
    assert.equal(isCompiledWork({ title: 'Work', tags: {}, ...value }), true, JSON.stringify(value))
  }
  assert.equal(isCompiledWork({ title: 'Work', actualPageCount: 30, declaredPageCount: 200, tags: {} }), false)
  assert.equal(isCompiledWork({ title: 'Work', actualPageCount: 119, tags: {} }), false)
  const wrapped = book('compiled', 'Work', { effective: { title: 'Work', filecount: 120, tags: {} }, raw: { ...book('compiled', '').raw, pageCount: 5 } })
  assert.equal(isCompiledWork(wrapped), true)
  assert.equal(isCompiledWork({ ...wrapped, inspection: { pageCount: 30 } }), false)
  assert.equal(isCompiledWork({ ...wrapped, manifest: { pageCount: 120 } }), true)
  const issue = { title: 'COMIC ExE 60', declaredPageCount: 200, tags: {} }
  assert.equal(isCompiledWork(issue), false)
  assert.equal(isCompiledWork({ ...issue, aiSemantic: { publication: null } }), true)
  assert.equal(isCompiledWork(issue, { wholeIssue: false }), true)
})

test('decimal ranges and enumerated chapters preserve their actual coverage', () => {
  assert.deepEqual(parseTitleParts('Title #1-1.5').chapter, { start: 1, end: 1.5 })
  assert.deepEqual(parseTitleParts('Title #1-1.5').chapterCoverage, { kind: 'range', start: 1, end: 1.5 })
  assert.deepEqual(parseTitleParts('Title 1+2+3話').chapterCoverage, { kind: 'list', values: [1, 2, 3] })
  assert.equal(parseTitleParts('Title 1+2+3話').chapter, null)
  assert.notEqual(parseTitleParts('Title 1+2+3話').key, parseTitleParts('Title 1-3話').key)
  assert.deepEqual(parseBookSemantics(book('list', 'Title 1+2+3話')).chapterCoverage, { kind: 'list', values: [1, 2, 3] })
})

test('bare work part numbers become neutral coverage while magazine issues stay publications', () => {
  const collection = parseTitleParts('异世界精灵发情的魔眼 1-6 + 5.5 总集编')
  const chapter = parseTitleParts('异世界精灵发情的魔眼5〜时间停止编〜')
  const volume = parseTitleParts('ボクの理想の异世界生活 11 [中国翻译] [DL版]')
  assert.equal(collection.familyTitle, '异世界精灵发情的魔眼')
  assert.deepEqual(collection.partCoverage, { kind: 'list', values: [1, 2, 3, 4, 5, 5.5, 6] })
  assert.equal(chapter.familyTitle, '异世界精灵发情的魔眼')
  assert.deepEqual(chapter.partCoverage, { kind: 'single', value: 5 })
  assert.equal(volume.familyTitle, 'ボクの理想の异世界生活')
  assert.deepEqual(volume.partCoverage, { kind: 'single', value: 11 })
})

test('a chapter collection enters the review group without becoming an equivalent copy', () => {
  const classification = buildDuplicateClassification([
    book('a', 'Title Ch.1-3'), book('b', 'Title Ch.2'), book('c', 'Title Ch.2 [Digital]')
  ], { semanticPairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' },
    { leftId: 'b', rightId: 'c', relation: 'same_work_different_edition' }] })
  assert.deepEqual(classification.groups.map(group => group.items.map(item => item.id).sort()).sort(), [['a', 'b', 'c']])
  assert.equal(classification.groups[0].reviewShape, 'coverage-cluster')
  assert.deepEqual(classification.coverageRelations.map(pair => [pair.leftId, pair.rightId, pair.relation]),
    [['a', 'b', 'left_contains_right']])
  assert.ok(classification.groups.every(group => group.equivalenceClasses.every(entry => !entry.memberIds.includes('a'))))
})

test('same-work coverage chains enter one coverage cluster while keeping pair evidence', () => {
  const classification = buildDuplicateClassification([
    book('a', 'Title 1-3'), book('b', 'Title 2'), book('c', 'Title 2-4')
  ], { coveragePairs: [
    { leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' },
    { leftId: 'c', rightId: 'b', relation: 'same_work_left_contains_right' }
  ] })
  assert.deepEqual(classification.groups.map(group => group.items.map(item => item.id).sort()), [['a', 'b', 'c']])
  assert.equal(classification.groups[0].reviewShape, 'coverage-cluster')
  assert.deepEqual(classification.groups[0].relations.map(relation => [relation.leftId, relation.rightId]).sort(), [['a', 'b'], ['b', 'c']])
  assert.ok(classification.groups[0].equivalenceClasses.every(entry => !entry.memberIds.includes('a') || entry.memberIds.length < 3))
})

test('AI edition relation remains a human review relation with one-sided version evidence', () => {
  const classification = buildDuplicateClassification([
    book('a', 'Title [无修正]'), book('b', 'Title')
  ], { semanticPairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_different_edition' }] })
  const relation = classification.groups[0].relations.find(pair => pair.leftId === 'a' && pair.rightId === 'b')
  assert.equal(relation.aiRelation, 'same_work_different_edition')
  assert.equal(relation.versionEvidenceUncertain, true)
  assert.equal(classification.groups[0].actionable, true)
})

test('an unnumbered middle book does not make incompatible chapters equivalent', () => {
  const books = [book('a', 'Title Ch.1-3'), book('b', 'Title'), book('c', 'Title Ch.2')]
  for (const item of books) item.raw.hash = 'shared-sample'
  const classified = buildDuplicateClassification(books)
  assert.ok(classified.groups.every(group => group.items.length === 2))
  assert.ok(classified.groups.some(group => ['a', 'b'].every(id => group.items.some(item => item.id === id))))
  assert.ok(classified.coverageRelations.some(pair => pair.leftId === 'a' && pair.rightId === 'c'))
  assert.ok(classified.groups.every(group => group.equivalenceClasses.every(entry => !['a', 'c'].every(id => entry.memberIds.includes(id)))))
})

test('bare magazine issue numbers remain publication sources rather than story numbers', () => {
  const title = '[Napo] Koi no Rank Match - Make Love Rank match!! | 恋之排位决斗战 (COMIC ExE 60) [Chinese] [软蒲汉化组] [Digital]'
  const parsed = parseTitleParts(title)
  assert.equal(parsed.chapter, null)
  assert.equal(parsed.volume, null)
  assert.deepEqual(parsed.publications.map(({ kind, name, issue, date }) => ({ kind, name, issue, date })),
    [{ kind: 'embedded', name: 'COMIC ExE', issue: '60', date: null }])
  assert.deepEqual(parsed.qualifiers, [])
  assert.equal(parsed.key, parseTitleParts(title.replace('COMIC ExE 60', 'COMIC ExE Vol.060')).key)
  for (const value of ['COMIC ExE 60', 'COMIC ExE Vol.060', 'COMIC ExE 第60号', 'ＣＯＭＩＣ ＥｘＥ ６０']) {
    const whole = parseTitleParts(value)
    assert.equal(whole.publications[0].kind, 'whole-issue')
    assert.equal(whole.publications[0].issue, '60')
    assert.equal(whole.volume, null)
  }
  assert.equal(parseTitleParts('COMIC ExE 2023-09').publications[0].date, '2023-09', 'A marked month keeps date precedence')
  for (const value of ['Story 60', 'Title (Obscure Press 60)', 'Title (COMIC ExE60)', 'Title 60 (COMIC ExE)']) {
    assert.deepEqual(parseTitleParts(value).publications, [], 'Unsupported bare issue remains unknown: ' + value)
  }
})

test('whole magazines with bare issues match same-issue editions and exclude other issues', () => {
  const groups = buildDuplicateGroups([book('a', 'COMIC ExE 60'), book('b', 'COMIC ExE Vol.060'), book('c', 'COMIC ExE 61')])
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].items.map(item => item.id), ['a', 'b'])
  assert.ok(groups[0].reasons.some(reason => reason.code === 'publication-issue'))
})

test('unknown parenthetical context is preserved and cannot supply work ordinals', () => {
  const parsed = parseTitleParts('Title (Unrecognized Publisher Vol.13)')
  assert.equal(parsed.volume, null)
  assert.deepEqual(parsed.qualifiers, ['Unrecognized Publisher Vol.13'])
  assert.notEqual(parsed.key, parseTitleParts('Title').key)
  assert.notEqual(parseTitleParts('Title (Subtitle A)').key, parseTitleParts('Title (Subtitle B)').key)
  const conflict = parseBookSemantics({ ...book('a', 'Title Ch.2'), raw: { ...book('a', '').raw, filepath: 'C:/fixture/Title Ch.3.zip' } })
  assert.equal(conflict.ordinalConflict, true)
})

test('different chapters and magazine issues do not enter a series-linked review group', () => {
  assert.deepEqual(buildDuplicateGroups([book('a', 'Title Ch.1'), book('b', 'Title Ch.2'), book('c', 'Title Ch.3')]), [])
  const groups = buildDuplicateGroups([book('a', 'Dascomi Vol.35 [Colorized]'), book('b', 'ダスコミ Vol.35 [DL版]'),
    book('c', 'Dascomi Vol.38'), book('d', 'Dascomi Vol.42')])
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].items.map(item => item.id), ['a', 'b'])
  assert.equal(groups[0].kind, 'version-review')
  assert.equal(groups[0].eligible, false)
  assert.ok(groups[0].reasons.some(reason => reason.code === 'publication-issue'))
  assert.ok(groups[0].reasons.every(reason => reason.code !== 'series-author'))
  assert.ok(groups[0].items[0].semantic.versions.includes('colorized'))
})

test('same chapter and work title survive notation and published-in differences without joining the next chapter', () => {
  const groups = buildDuplicateGroups([book('a', '[作者] Title Ch.01 (COMIC Test Vol.13)'),
    book('b', '[作者] Title 第1話 (COMIC Test Vol.99)'), book('c', '[作者] Title 第2話 (COMIC Test Vol.100)')])
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].items.map(item => item.id), ['a', 'b'])
  assert.equal(groups[0].reasons.some(reason => reason.code === 'title-author'), true)
  const dates = ['COMIC Test 2023年8月号', 'COMIC Test 2023-08', 'COMIC Test 2023年9月号'].map((title, index) => book(String(index), title))
  assert.deepEqual(buildDuplicateGroups(dates)[0].items.map(item => item.id), ['0', '1'])
})

test('local title-author matching uses one canonical title part', () => {
  const makeBook = (id, titleJpn, title) => book(id, title, {
    effective: { title, title_jpn: titleJpn, url: '', tags: { artist: ['same-artist'] } }
  })
  const differentCanonicalTitles = buildDuplicateGroups([
    makeBook('a', 'Original A', 'Shared English Alias'),
    makeBook('b', 'Original B', 'Shared English Alias')
  ])
  assert.equal(differentCanonicalTitles.length, 0)

  const sameCanonicalTitle = buildDuplicateGroups([
    makeBook('a', 'Original', 'English A'),
    makeBook('b', 'Original', 'English B')
  ])
  assert.equal(sameCanonicalTitle.length, 1)
  assert.ok(sameCanonicalTitle[0].reasons.some(reason => reason.code === 'title-author'))
})

test('whole publication issues use publication matching instead of title-author matching', () => {
  const groups = buildDuplicateGroups([
    book('a', 'COMIC ExE 60'),
    book('b', 'COMIC ExE Vol.060')
  ])
  assert.equal(groups.length, 1)
  assert.ok(groups[0].reasons.some(reason => reason.code === 'publication-issue'))
  assert.ok(groups[0].reasons.every(reason => reason.code !== 'title-author'))
})

test('cross-source title-only collisions are filtered while same-source candidates remain', () => {
  const sourceBook = (id, url) => book(id, 'Shared Work', {
    effective: { title: 'Shared Work', url, tags: { artist: ['same-artist'] } }
  })
  const crossSource = buildDuplicateGroups([
    sourceBook('a', 'https://exhentai.org/g/101/aaaa/'),
    sourceBook('b', 'https://exhentai.org/g/102/bbbb/')
  ])
  assert.equal(crossSource.length, 0)

  const sameSource = buildDuplicateGroups([
    sourceBook('a', 'https://exhentai.org/g/101/aaaa/'),
    sourceBook('b', 'https://exhentai.org/g/101/aaaa/')
  ])
  assert.equal(sameSource.length, 1)
  assert.ok(sameSource[0].reasons.some(reason => reason.code === 'title-author'))
})

test('AI same-work relations survive the cross-source title-only filter', () => {
  const sourceBook = (id, title, url) => book(id, title, {
    effective: { title, url, tags: { artist: ['same-artist'] } }
  })
  const groups = buildDuplicateGroups([
    sourceBook('a', 'Shared Work', 'https://exhentai.org/g/101/aaaa/'),
    sourceBook('b', 'Shared Work', 'https://exhentai.org/g/102/bbbb/')
  ], { semanticPairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_same_part' }] })
  assert.equal(groups.length, 1)
  assert.ok(groups[0].relations[0].sources.includes('ai-semantic'))
})

test('local chapter coverage survives the cross-source title-only filter', () => {
  const sourceBook = (id, title, url) => book(id, title, {
    effective: { title, title_jpn: 'Shared Work', url, tags: { artist: ['same-artist'] } }
  })
  const groups = buildDuplicateGroups([
    sourceBook('a', 'Shared Work 1-3', 'https://exhentai.org/g/101/aaaa/'),
    sourceBook('b', 'Shared Work 2', 'https://exhentai.org/g/102/bbbb/')
  ])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].reviewShape, 'direct-pair')
  assert.equal(groups[0].kind, 'coverage-review')
  assert.equal(groups[0].relations[0].declaredRelation, 'left_contains_right')
})

test('AI coverage relations survive the cross-source title-only filter', () => {
  const sourceBook = (id, url) => book(id, 'Shared Work', {
    effective: { title: 'Shared Work', url, tags: { artist: ['same-artist'] } }
  })
  const groups = buildDuplicateGroups([
    sourceBook('a', 'https://exhentai.org/g/101/aaaa/'),
    sourceBook('b', 'https://exhentai.org/g/102/bbbb/')
  ], { coveragePairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' }] })
  assert.equal(groups.length, 1)
  assert.equal(groups[0].kind, 'coverage-review')
  assert.equal(groups[0].relations[0].sources.includes('ai-semantic'), true)
})

test('different embedded publication issues do not use shared title as whole-book fallback', () => {
  const issueBook = (id, title) => book(id, title, {
    effective: { title, url: '', tags: { artist: ['same-artist'] } }
  })
  const differentIssues = buildDuplicateGroups([
    issueBook('a', 'Shared Work (COMIC Test Vol.1)'),
    issueBook('b', 'Shared Work (COMIC Test Vol.2)')
  ])
  assert.equal(differentIssues.length, 1)
  assert.equal(differentIssues[0].reviewShape, 'direct-pair')

  const sameIssue = buildDuplicateGroups([
    issueBook('a', 'Shared Work (COMIC Test Vol.1)'),
    issueBook('b', 'Shared Work (COMIC Test Vol.1)')
  ])
  assert.equal(sameIssue.length, 1)
})

test('local review distinguishes explicit Chinese chapter and volume numbers with identical covers', () => {
  for (const [unit, leftNumber, rightNumber] of [['话', '二', '三'], ['話', '十', '十一'], ['章', '十九', '二十'], ['卷', '一', '二'], ['巻', '二十一', '二十二']]) {
    const left = inspectedBook('a', `Work 第${leftNumber}${unit}`, 23)
    const right = inspectedBook('b', `Work 第${rightNumber}${unit}`, 23)
    for (const item of [left, right]) Object.assign(item.raw, { coverHash: 'shared-cover', pageCount: 23 })
    assert.deepEqual(buildDuplicateGroups([left, right]), [], unit)
  }
})

test('the Zandoro cover and end page cannot resolve inconsistent bilingual chapter numbers across issues', () => {
  const chapters = [[30, '第二话', 2], [32, '第三话', 3]]
  const books = chapters.map(([issue, chapter, japaneseChapter], index) => {
    const title = `[Zandoro] Succubus Massage Ch.2 (Cyberia Plus Vol. ${issue}) | 魅魔按摩店【${chapter}】`
    const wrapped = inspectedBook(String(index), title, 23, { effective: { title, tags: { artist: ['zandoro'] },
      title_jpn: `[ざんどろ] サキュバスマッサージ【第${japaneseChapter}話】 (サイベリアplus Vol. ${issue})` } })
    Object.assign(wrapped.raw, { pageCount: 23, coverHash: 'shared cover' })
    for (const i of [0, 22]) wrapped.inspection.images[i].sha256 = `shared-${i}`
    return wrapped
  })
  assert.deepEqual(buildDuplicateGroups(books), [])
  const [second, third] = books
  delete third.effective.title_jpn
  third.inspection.images.forEach((image, index) => { image.sha256 = `third-${index}` })
  assert.deepEqual(buildDuplicateGroups(books), [])
  third.inspection = second.inspection
  assert.equal(buildDuplicateGroups(books).length, 1)
})

test('local Chinese ordinals match Arabic editions without changing the single-book or relation inputs', () => {
  const { summarizeBook } = require('../modules/audit/dedupe_analyzer.js')
  const { bookSnapshotKey } = require('../modules/audit/ai_snapshot.js')
  const { buildRelationRequest } = require('../modules/audit/ai_relation_contract.js')
  const books = [book('a', 'Shared Work 第十二章'), book('b', 'Shared Work 第12章')]
  const summaries = books.map(b => summarizeBook({ ...b, semantic: parseBookSemantics(b) }))
  const requests = books => ['normalize', 'dedupe'].map(task => buildRelationRequest({ task, books,
    pairs: task === 'normalize' ? [] : [{ leftId: 'a', rightId: 'b' }] }))
  const [group] = buildDuplicateGroups(books)
  assert.ok(group)
  assert.equal(group.relations[0].declaredRelation, 'equal')
  assert.deepEqual(group.items.map(bookSnapshotKey), summaries.map(bookSnapshotKey))
  assert.deepEqual(requests(group.items), requests(summaries))
})

test('embedded issue differences remain candidates with exact content or AI same-work evidence', () => {
  const issueBook = (id, title, extra = {}) => book(id, title, {
    effective: { title, url: '', tags: { artist: ['same-artist'] } }, ...extra
  })
  const inspection = { pageCount: 2, imageSignature: 'ordered', imageMultisetSignature: 'set', ancillarySignature: 'ancillary',
    images: [{ sha256: 'first', size: 10 }, { sha256: 'second', size: 20 }], ancillary: [], ehviewer: { status: 'missing' } }
  const exact = buildDuplicateGroups([
    issueBook('a', 'Shared Work (COMIC Test Vol.1)', { inspection }),
    issueBook('b', 'Shared Work (COMIC Test Vol.2)', { inspection })
  ])
  assert.equal(exact.length, 1)

  const ai = buildDuplicateGroups([
    issueBook('a', 'Shared Work (COMIC Test Vol.1)'),
    issueBook('b', 'Shared Work (COMIC Test Vol.2)')
  ], { semanticPairs: [{ leftId: 'a', rightId: 'b', relation: 'same_work_same_part' }] })
  assert.equal(ai.length, 1)
  assert.equal(ai[0].relations[0].sources.includes('ai-semantic'), true)
})

test('actual content and archive copies remain candidates despite contradictory title numbers', () => {
  const inspection = { pageCount: 2, imageSignature: 'ordered', imageMultisetSignature: 'set', ancillarySignature: 'ancillary',
    images: [{ sha256: 'first', size: 10 }, { sha256: 'second', size: 20 }], ancillary: [], ehviewer: { status: 'missing' } }
  const groups = buildDuplicateGroups([book('a', 'Title Ch.1', { inspection }), book('b', 'Title Ch.2', { inspection })])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].kind, 'content-review')
  assert.ok(groups[0].reasons.some(reason => reason.code === 'image-content'))
  assert.equal(buildDuplicateGroups([book('a', 'Dascomi Vol.35', { archiveSha256: 'same' }), book('b', 'Dascomi Vol.38', { archiveSha256: 'same' })])[0].kind, 'exact-archive')
})

test('daily worker verifies same-issue editions without artist overlap and excludes other chapters and issues', async t => {
  const titles = ['Dascomi Vol.35 [Colorized]', 'ダスコミ Vol.35 [DL版]', 'Dascomi Vol.38', 'Title Ch.1', 'Title Ch.2']
  const fixture = await createFixture(titles.map((title, index) => ({ id: String(index), title, tags: {}, metadataKey: `exhentai:${350 + index}:fixture${index}`, url: `https://exhentai.org/g/${350 + index}/fixture${index}/`, hash: null,
    entries: { '01.jpg': 'different'.repeat(index + 1) } })))
  t.after(fixture.cleanup)
  const report = await scan(fixture)
  assert.equal(report.dedupeRulesVersion, DEDUPE_REPORT_RULES_VERSION)
  assert.equal(report.groups.length, 1)
  assert.deepEqual(report.groups[0].items.map(item => item.id), ['0', '1'])
  assert.ok(report.groups[0].items.every(item => item.contentProof))
})

test('old candidate reports are read-only and cannot be used as scoped verification bases', async t => {
  const fixture = await createFixture([{ id: 'a' }, { id: 'b' }]); t.after(fixture.cleanup)
  const repository = new AuditReportRepository(fixture.root, () => ({ library: fixture.library }))
  await repository.initialize()
  const report = await scan(fixture, {}, 'rules-current')
  const reportPath = path.join(fixture.auditStorePath, 'jobs', 'dedupe', report.jobId, 'report.json')
  const state = { latestCompletedJobId: report.jobId, latestReportId: report.reportId, latestReportPath: reportPath }
  assert.equal((await repository.getReport('dedupe', state)).executable, true)
  const oldRevision = require('../modules/audit/utils.js').stableId(report.groups[0].items.map(item => [item.id, item.filepath, item.archiveSha256, item.contentProof, item.folderFingerprint, item.size, item.mtimeMs, item.sourceEvidence.fingerprint, item.metadataFingerprint, item.nestedBookIds.slice().sort()]))
  assert.notEqual(oldRevision, report.groups[0].evidenceRevision)
  const oldReport = { ...report }; delete oldReport.dedupeRulesVersion
  await repository.writeReport(reportPath, oldReport)
  const outdated = await new AuditReportRepository(fixture.root, () => ({ library: fixture.library })).getReport('dedupe', state)
  assert.equal(outdated.outdatedRules, true)
  assert.equal(outdated.executable, false)
  const decision = { disposition: 'duplicate', evidenceRevision: report.groups[0].evidenceRevision,
    keepIds: ['a'], quarantineToKeep: { b: 'a' }, reason: '', confirmedConflictCodes: [] }
  assert.throws(() => require('../modules/audit/review_validator.js').normalizeDedupeReview(outdated,
    { reportId: report.reportId, decisions: { [report.groups[0].id]: decision } }), /DEDUPE_REPORT_NOT_EXECUTABLE/)
  const manager = new AuditWorkspaceManager({ storePath: fixture.root, coordinator: new LibraryTaskCoordinator() })
  manager.getReport = async () => outdated
  await assert.rejects(manager.startDedupe({ reportId: report.reportId, groupIds: [report.groups[0].id] }), /DEDUPE_REVIEW_MISMATCH/)
})

test('daily and full workers retain repacked byte copies with missing old hashes and differing title numbers', async t => {
  const fixture = await createFixture([
    { id: 'a', title: 'Title Ch.1', url: '', hash: null, entries: { '01.jpg': 'first page', '02.jpg': 'last page' } },
    { id: 'b', title: 'Title Ch.2', url: '', hash: null, comment: 'repacked edition', entries: { 'renamed/001.jpg': 'first page', 'renamed/002.jpg': 'last page' } }
  ]); t.after(fixture.cleanup)
  for (const scanMode of ['daily', 'full']) {
    const report = await scan(fixture, { scanMode })
    assert.equal(report.groups.length, 1)
    assert.deepEqual(report.groups[0].items.map(item => item.id), ['a', 'b'])
    assert.ok(report.groups[0].items.every(item => item.contentProof))
    assert.equal(report.groups[0].kind, 'content-review')
    assert.ok(report.groups[0].reasons.every(reason => reason.code !== 'series-author'))
  }
})
