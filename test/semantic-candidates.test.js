const test = require('node:test')
const assert = require('node:assert/strict')
const { collectSemanticCandidates, iterateSemanticCandidateChunks } = require('../modules/audit/semantic_candidates.js')
const { parseBookSemantics } = require('../modules/audit/dedupe_title.js')
const lovelyAina = require('./fixtures/lovely-aina.cjs')
const book = (id, title, extra = {}) => ({ id, title, tags: { artist: ['Creator'] }, ...extra })
const ids = result => result.pairs.map(pair => [pair.leftId, pair.rightId])

test('semantic recall consumes all cleaned bilingual family titles', () => {
  const result = collectSemanticCandidates([
    book('a', 'Original Ch.1-3 | 作品 総集編', { semantic: { familyTitles: ['original', '作品'] } }),
    book('b', '作品 第2話')
  ])
  assert.deepEqual(ids(result), [['a', 'b']])
})

test('semantic recall rejects same-axis named parts while preserving matching and cross-axis parts', () => {
  const result = collectSemanticCandidates([book('a', 'Work 前編'), book('b', 'Work 後編'), book('c', 'Work ZenPen'), book('d', 'Work 上巻')])
  assert.deepEqual(ids(result), [['a', 'c'], ['a', 'd'], ['b', 'd'], ['c', 'd']])
  const semantic = collectSemanticCandidates([book('a', 'Work', { semantic: { namedPart: { axis: 'zenkou', slot: 'first' } } }),
    book('b', 'Work', { semantic: { namedPart: { axis: 'zenkou', slot: 'last' } } })])
  assert.deepEqual(semantic.pairs, [])
})

test('Lovely Aina semantic recall preserves same-heart editions despite old unmarked and wrong AI aliases', () => {
  const books = lovelyAina.books.map(item => {
    const effective = { title: item.title, title_jpn: item.title_jpn, tags: { artist: ['Kyockcho'] } }
    return { ...item, ...effective,
      semantic: parseBookSemantics({ raw: { filepath: `C:/fixture/${item.relativePath}` }, effective }) }
  })
  const expected = [
    ['0933906c-4056-4446-a154-3d4a9c42edf0', '8f0d1bf5-f86d-40b2-b32f-a240c04a8ba4'],
    ['a545b9ce-25d7-407b-81e8-674e07f8c00f', 'aed549f5-42a7-40a5-954a-814d1ea498dd']
  ]
  assert.deepEqual(ids(collectSemanticCandidates(books)).sort(), expected)
  assert.deepEqual(ids(collectSemanticCandidates(books.map(book => ({ ...book,
    aiSemantic: { ...book.aiSemantic, workTitle: 'One shared unmarked alias', familyTitle: 'One shared unmarked alias',
      titleAliases: ['Lovely Aina-chan', 'Wrong❤❤❤❤'] }
  })))).sort(), expected)
  const unknown = collectSemanticCandidates([book('a', 'Work❤❤', { aiSemantic: { workTitle: 'Work' } }), book('b', 'Work')])
  assert.deepEqual(ids(unknown), [['a', 'b']])
})

test('semantic recall retains explicit null and internally conflicting heart counts as unknown', () => {
  const effective = { title: 'Work❤❤', title_jpn: '作品❤❤ | Work❤❤❤', tags: { artist: ['Creator'] } }
  const semantic = parseBookSemantics({ raw: { filepath: 'C:/fixture/1.zip' }, effective })
  const peer = book('b', 'Work❤❤❤', { aiSemantic: { workTitle: 'Shared Work' } })
  for (const summary of [
    book('a', effective.title, { ...effective, semantic, aiSemantic: { workTitle: 'Shared Work' } }),
    book('a', effective.title, { ...effective, aiSemantic: { workTitle: 'Shared Work' } }),
    book('a', 'Work❤❤', { semantic: { namedPart: null }, aiSemantic: { workTitle: 'Shared Work' } })
  ]) {
    assert.deepEqual(ids(collectSemanticCandidates([summary, peer])), [['a', 'b']])
  }
  const numericConflict = book('a', 'Work❤❤', { title_jpn: '作品 Ch.1 Ch.2', aiSemantic: { workTitle: 'Shared Work' } })
  assert.deepEqual(collectSemanticCandidates([numericConflict, peer]).pairs, [])
})

test('explicit null AI publication keeps a local magazine title eligible as a compiled work', () => {
  const result = collectSemanticCandidates([
    book('a', 'COMIC ExE 60', { actualPageCount: 195, aiSemantic: { publication: null, workTitle: 'Work' } }),
    book('b', 'Work', { actualPageCount: 35 })
  ])
  assert.deepEqual(ids(result), [['a', 'b']])
})

test('semantic discovery recalls missing ordinals without restoring series links to deterministic dedupe', () => {
  const books = [book('a', 'Title'), book('b', 'Title Ch.1'), book('c', 'Title 第2話')]
  const dedupe = collectSemanticCandidates(books)
  assert.deepEqual(ids(dedupe), [['a', 'b'], ['a', 'c']])
  assert.ok(dedupe.pairs.every(pair => pair.reasons.includes('work-ordinal-unmarked')))
  assert.deepEqual(ids(collectSemanticCandidates(books, { task: 'series' })), [['a', 'b'], ['a', 'c'], ['b', 'c']])
  assert.equal(books[0].semantic, undefined)
})

test('AI discovery requests overlapping and contained chapters but skips disjoint chapters', () => {
  const books = [book('a', 'Title Ch.1-3'), book('b', 'Title Ch.2'), book('c', 'Title Ch.4'),
    book('d', 'Title 1+2+3話')]
  const found = collectSemanticCandidates(books)
  assert.ok(ids(found).some(pair => pair.join(':') === 'a:b'))
  assert.ok(ids(found).some(pair => pair.join(':') === 'a:d'))
  assert.ok(!ids(found).some(pair => pair.join(':') === 'a:c'))
})

test('neutral part coverage recalls collection containment and excludes disjoint bare parts', () => {
  const collection = book('collection', '异世界精灵发情的魔眼 1-6 + 5.5 总集编')
  const chapter = book('chapter', '异世界精灵发情的魔眼5〜时间停止编〜')
  const part11 = book('part11', 'ボクの理想の异世界生活 11 [中国翻译]')
  const part5 = book('part5', 'ボクの理想の异世界生活 5 [中国翻译]')
  const contained = collectSemanticCandidates([collection, chapter])
  assert.deepEqual(ids(contained), [['chapter', 'collection']])
  assert.ok(contained.pairs[0].reasons.includes('work-part-containment'))
  assert.deepEqual(ids(collectSemanticCandidates([part11, part5])), [])
  assert.deepEqual(ids(collectSemanticCandidates([
    { ...part11, aiSemantic: { workTitle: 'ボクの理想の异世界生活', partCoverage: null } },
    { ...part5, aiSemantic: { workTitle: 'ボクの理想の异世界生活', partCoverage: null } }
  ])), [])
})

test('bilingual aliases and normalized creator/work names recall across scripts', () => {
  const books = [book('a', '[Alice] Moon Flower 第1話 | 月花 第1話', { tags: { artist: ['Alice'] } }),
    book('b', '[アリス] 月花 Ch.1', { tags: { artist: ['アリス'] } })]
  assert.deepEqual(ids(collectSemanticCandidates(books)), [['a', 'b']])
  const unrelatedSpelling = [book('a', 'Moonlit Blossom', { tags: { artist: ['Alice'] },
    aiSemantic: { workTitle: '月花', titleAliases: ['Moonlit Blossom'], authors: ['アリス'] } }),
  book('b', '月花', { tags: { artist: ['アリス'] }, aiSemantic: { workTitle: '月花', titleAliases: ['Moon Flower'], authors: ['アリス'] } })]
  const result = collectSemanticCandidates(unrelatedSpelling)
  assert.deepEqual(ids(result), [['a', 'b']])
  assert.ok(result.pairs[0].reasons.includes('author-or-author-alias'))
  assert.deepEqual(collectSemanticCandidates([book('a', 'Moonlit Blossom'), book('b', '月花')]).pairs, [])
})

test('AI canonical series names discover different titles in an independent series pipeline', () => {
  const books = [book('a', 'Moonlit Beginning', { aiSemantic: { seriesTitle: 'Moon Flower' } }),
    book('b', '夜明け', { aiSemantic: { seriesTitle: 'Moon Flower' } })]
  assert.deepEqual(collectSemanticCandidates(books).pairs, [])
  assert.deepEqual(ids(collectSemanticCandidates(books, { task: 'series' })), [['a', 'b']])
})

test('published-in issues do not become work ordinals or connect unrelated story chapters', () => {
  const books = [book('a', '[ぐすたふ] 君は輝く月花のように (コミックメガストア Vol.13)'),
    book('b', '[ぐすたふ] 君は輝く月花のように 第3話 (コミックメガストア Vol.16)'),
    book('c', '[ぐすたふ] 君は輝く月花のように 第4話 (コミックメガストア Vol.19)')]
  assert.deepEqual(ids(collectSemanticCandidates(books)), [['a', 'b'], ['a', 'c']])
  assert.equal(collectSemanticCandidates(books, { task: 'series' }).pairs.length, 3)
})

test('same-issue magazine editions remain candidates while different issues never become work-series candidates', () => {
  const books = [book('a', 'Dascomi Vol.35 [Chinese] [Colorized]'), book('b', 'ダスコミ Vol.35 [DL版]'), book('c', 'Dascomi Vol.38')]
  const dedupe = collectSemanticCandidates(books)
  assert.deepEqual(ids(dedupe), [['a', 'b']])
  assert.ok(dedupe.pairs[0].reasons.includes('same-publication-issue'))
  assert.deepEqual(collectSemanticCandidates(books, { task: 'series' }).pairs, [])
  const unknownMagazine = [book('d', 'Obscure Press Vol.1', { aiSemantic: { publication: { kind: 'whole-issue', name: 'Obscure Press', issue: '1', date: null } } }),
    book('e', 'Obscure Press Vol.2', { aiSemantic: { publication: { kind: 'whole-issue', name: 'Obscure Press', issue: '2', date: null } } })]
  assert.deepEqual(collectSemanticCandidates(unknownMagazine, { task: 'series' }).pairs, [])
})

test('candidate iteration covers more than ten thousand pairs without request or comparison cutoffs', () => {
  const books = Array.from({ length: 145 }, (_, index) => book(String(index).padStart(3, '0'), 'Same Title',
    { aiSemantic: { workTitle: 'Same Title', seriesTitle: 'Same Title', titleAliases: ['Another Alias'] } }))
  const full = collectSemanticCandidates(books, { maxPairs: 3, task: 'series' })
  assert.equal(full.pairs.length, 10440)
  assert.equal(full.truncated, false)
  assert.equal(new Set(full.pairs.map(pair => JSON.stringify([pair.leftId, pair.rightId]))).size, 10440)
  assert.ok(full.pairs.every(pair => pair.reasons.includes('series-title') && pair.reasons.includes('work-title-alias')))
  assert.deepEqual(full, collectSemanticCandidates([...books].reverse(), { task: 'series', maxPairs: 0 }))
  const chunks = [...iterateSemanticCandidateChunks(books, { chunkSize: 113, task: 'series' })]
  assert.ok(chunks.every(chunk => chunk.length <= 113))
  assert.deepEqual(chunks.flat(), full.pairs)
  const distinctChapters = Array.from({ length: 145 }, (_, index) => book(String(index), `Title Ch.${index}`))
  const rejectedChunks = [...iterateSemanticCandidateChunks(distinctChapters)]
  assert.ok(rejectedChunks.length > 0, 'Rejected combinations yield control without truncating the scan')
  const rejected = collectSemanticCandidates(distinctChapters, { maxPairs: 1 })
  assert.equal(rejected.pairs.length, 0)
  assert.equal(rejected.truncated, false)
  assert.deepEqual(collectSemanticCandidates([book('a', 'Single')]), { pairs: [], truncated: false })
})

test('no candidate relation marks content eligible or mutates original evidence', () => {
  const books = [book('a', 'Title', { semantic: { chapter: null }, contentProof: 'proof-a' }), book('b', 'Title', { contentProof: 'proof-b' })]
  const before = JSON.stringify(books)
  const result = collectSemanticCandidates(books)
  assert.equal(result.pairs.length, 1)
  assert.deepEqual(Object.keys(result.pairs[0]).sort(), ['leftId', 'reasons', 'rightId'])
  assert.equal(JSON.stringify(books), before)
})

test('validated AI ordinals override obsolete local values and explicit null remains unknown', () => {
  const books = [book('a', 'Moon Vol.13', { semantic: { chapter: { start: 1, end: null }, volume: { start: 13, end: null } },
    aiSemantic: { workTitle: '月花', chapter: { start: 3, end: null }, volume: null, publication: null } }),
  book('b', '月花 第3話', { semantic: { volume: { start: 16, end: null } },
    aiSemantic: { workTitle: '月花', chapter: { start: 3, end: null }, volume: null, publication: null } }),
  book('c', 'Another translation', { aiSemantic: { workTitle: '月花', chapter: null, volume: null, publication: null } }),
  book('d', 'A different part', { aiSemantic: { workTitle: '月花', chapter: { start: 4, end: null }, volume: null, publication: null } })]
  const before = JSON.stringify(books)
  const pairs = ids(collectSemanticCandidates(books))
  assert.deepEqual(pairs, [['a', 'b'], ['a', 'c'], ['b', 'c'], ['c', 'd']])
  assert.equal(JSON.stringify(books), before)
})

test('AI publication semantics replace local magazine guesses instead of merging incompatible meanings', () => {
  const publication = (kind, issue) => ({ kind, name: 'Obscure Press', issue, date: null })
  const books = [book('a', 'Dascomi Vol.35', { aiSemantic: { workTitle: 'A story', chapter: { start: 3, end: null }, volume: null, publication: publication('embedded', '35') } }),
    book('b', 'A story 第3話', { aiSemantic: { workTitle: 'A story', chapter: { start: 3, end: null }, volume: null, publication: null } })]
  assert.deepEqual(ids(collectSemanticCandidates(books)), [['a', 'b']])
  const withoutPublication = books.map(value => ({ ...value, aiSemantic: { ...value.aiSemantic, publication: null } }))
  assert.deepEqual(ids(collectSemanticCandidates(withoutPublication)), [['a', 'b']])
  const wholeIssues = [book('a', 'Obscure Press Vol.1', { aiSemantic: { publication: publication('whole-issue', '035') } }),
    book('b', 'Obscure Press Vol.2', { aiSemantic: { publication: publication('whole-issue', '35') } }),
    book('c', 'Obscure Press Vol.3', { aiSemantic: { publication: publication('whole-issue', '38') } })]
  assert.deepEqual(ids(collectSemanticCandidates(wholeIssues)), [['a', 'b']], 'work volumes cannot reject editions of the same whole issue')
  assert.deepEqual(collectSemanticCandidates(wholeIssues, { task: 'series' }).pairs, [])
})

test('AI whole-issue publications with unknown periods never create a work candidate from their name', () => {
  const books = ['a', 'b'].map(id => book(id, 'Obscure Press', { aiSemantic: { workTitle: 'Obscure Press',
    seriesTitle: 'Obscure Press', publication: { kind: 'whole-issue', name: 'Obscure Press', issue: null, date: null } } }))
  assert.deepEqual(collectSemanticCandidates(books).pairs, [])
  assert.deepEqual(collectSemanticCandidates(books, { task: 'series' }).pairs, [])
})

test('normalized work names are consumed as structured names without another local ordinal parse', () => {
  const books = [book('a', 'An obscure original name', { aiSemantic: { workTitle: 'Ch.1', chapter: null, volume: null } }),
    book('b', 'An unrelated translated spelling', { aiSemantic: { workTitle: 'Ch.1', chapter: null, volume: null } })]
  assert.deepEqual(ids(collectSemanticCandidates(books)), [['a', 'b']])
})

test('AI magazine date periods and issue labels do not share a duplicate bucket merely because their text matches', () => {
  const books = [book('a', 'Obscure issue range', { aiSemantic: { publication: { kind: 'whole-issue', name: 'Obscure Press', issue: '2026-10', date: null } } }),
    book('b', 'Obscure calendar issue', { aiSemantic: { publication: { kind: 'whole-issue', name: 'Obscure Press', issue: null, date: '2026-10' } } })]
  assert.deepEqual(collectSemanticCandidates(books).pairs, [])
})

test('AI original-title aliases retain chapter-stripped retrieval without replacing structured ordinals', () => {
  const books = [book('a', 'An original romanized name', { aiSemantic: { workTitle: 'A separate canonical title',
    titleAliases: ['Moon Flower Ch.3'], chapter: null, volume: null, publication: null } }),
  book('b', 'Moon Flower Ch.3')]
  assert.deepEqual(ids(collectSemanticCandidates(books)), [['a', 'b']])
  assert.ok(collectSemanticCandidates(books).pairs[0].reasons.includes('work-ordinal-unmarked'))
})
