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
  ], { semanticPairs: [{ leftId: 'a', rightId: 'b' }, { leftId: 'b', rightId: 'c' }] })
  assert.deepEqual(classification.groups.map(group => group.items.map(item => item.id).sort()).sort(), [['a', 'b'], ['b', 'c']])
  assert.deepEqual(classification.coverageRelations.map(pair => [pair.leftId, pair.rightId, pair.relation]),
    [['a', 'b', 'left_contains_right']])
  assert.ok(classification.groups.every(group => group.equivalenceClasses.every(entry => !entry.memberIds.includes('a'))))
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
