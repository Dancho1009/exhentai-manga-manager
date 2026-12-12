const test = require('node:test')
const assert = require('node:assert/strict')
const { buildDuplicateClassification } = require('../modules/audit/dedupe_candidates.js')
const { stableId } = require('../modules/audit/utils.js')

const book = (id, title, pageCount, shared = [], artist = 'Author') => {
  const pages = Array.from({ length: pageCount }, (_, index) => `${id}-${index}`)
  for (const [index, digest] of shared) pages[index] = digest
  return {
    raw: { id, filepath: `C:/fixture/${id}.zip`, type: 'zip', bundleSize: 100 },
    effective: { title, tags: { artist: [artist] } },
    inspection: { formatVersion: 2, pageCount, imageSignature: stableId(pages),
      imageMultisetSignature: stableId([...pages].sort()), ancillarySignature: 'empty',
      images: pages.map(sha256 => ({ sha256 })), ancillary: [] }
  }
}
const edition = { leftId: 'a', rightId: 'b', relation: 'same_work_different_edition' }
const contains = { leftId: 'a', rightId: 'b', relation: 'same_work_left_contains_right' }
const pagePairs = (left, right) => [left, right].map(indexes => indexes.map((index, i) => [index, `shared-${i}`]))

test('shared head and tail pages create no overlap between different works by one author', () => {
  const [a, b] = pagePairs([0, 23], [0, 25])
  const result = buildDuplicateClassification([book('a', 'Morning Story', 24, a), book('b', 'Evening Story', 26, b)])
  assert.deepEqual(result.coverageRelations, [])
  assert.deepEqual(result.groups, [])
})

test('an alternating run of duplicated separators cannot link books with different body pages', () => {
  const pages = Array.from({ length: 6 }, (_, index) => [index + 4, `separator-${index % 2}`])
  const result = buildDuplicateClassification([book('a', 'Morning Story', 24, pages), book('b', 'Evening Story', 26, pages)])
  assert.deepEqual(result.coverageRelations, [])
})

test('separators repeated in either book cannot become distinct body evidence', () => {
  const a = [[4, 'separator-x'], [5, 'separator-y']]
  const b = [...a, [8, 'separator-x'], [9, 'separator-y']]
  const books = [book('a', 'Morning Story', 24, a), book('b', 'Evening Story', 26, b)]
  for (const order of [books, [...books].reverse()]) {
    assert.deepEqual(buildDuplicateClassification(order).coverageRelations, [])
  }
})

test('a shared credit page and a repeated interior separator cannot bridge a real work group', () => {
  const a = [[8, 'body-a'], [9, 'body-b']]
  const b = [[9, 'body-a'], [10, 'body-b'], [4, 'separator'], [24, 'credit']]
  const c = [[4, 'separator'], [5, 'separator'], [27, 'credit']]
  const books = [book('a', 'Original Story', 24, a), book('b', 'Expanded Story', 25, b), book('c', 'Different Story', 28, c)]
  books[1].raw.hash = books[2].raw.hash = 'shared-sample'
  const result = buildDuplicateClassification(books)
  assert.deepEqual(result.coverageRelations.map(pair => [pair.leftId, pair.rightId]), [['a', 'b']])
  assert.ok(result.groups.every(group => group.items.length === 2))
})

test('short works use the long book positions and matching pages retain their full count', () => {
  for (const [leftCount, rightCount, leftIndexes, rightIndexes] of [
    [129, 7, [117, 118, 119, 120, 121], [0, 1, 2, 3, 4]],
    [56, 8, [13, 15, 17, 18], [0, 2, 4, 5]],
    [10, 35, [0, 1, 4], [2, 3, 6]]
  ]) {
    const [a, b] = pagePairs(leftIndexes, rightIndexes)
    const result = buildDuplicateClassification([book('a', 'First Story', leftCount, a), book('b', 'Second Story', rightCount, b)])
    assert.equal(result.coverageRelations[0]?.matchedPages, leftIndexes.length, `${leftCount}/${rightCount}`)
  }
})

test('sparse pages from a magazine chapter must align and match the issue', () => {
  for (const [leftIndexes, rightIndexes, issue, expected] of [
    [[87, 102], [8, 23], '2020-06', 2],
    [[87, 103], [8, 23], '2020-06', undefined],
    [[87, 102], [8, 23], '2020-07', undefined],
    [[87, 102], [6, 4], '2020-07', undefined],
    [[87, 102], [6, 4], '2020-06', undefined]
  ]) {
    const [a, b] = pagePairs(leftIndexes, rightIndexes)
    const result = buildDuplicateClassification([
      book('a', 'COMIC BAVEL 2020-06', 385, a),
      book('b', `Complete story (COMIC BAVEL ${issue})`, 25, b)
    ])
    assert.equal(result.coverageRelations[0]?.matchedPages, expected, `${issue} ${rightIndexes}`)
  }
})

test('a consecutive story excerpt and a fully contained story retain page evidence from their issue', () => {
  for (const [rightPages, matches, relation] of [[25, 5, 'overlap'], [5, 5, 'left_contains_right']]) {
    const [a, b] = pagePairs([87, 88, 89, 90, 91], [0, 1, 2, 3, 4])
    const result = buildDuplicateClassification([
      book('a', 'COMIC BAVEL 2020-06', 385, a), book('b', 'Unmarked story', rightPages, b)
    ])
    assert.equal(result.coverageRelations[0]?.matchedPages, matches)
    assert.equal(result.coverageRelations[0]?.declaredRelation, relation)
  }
})

test('ordered sparse matches at the end of a collection preserve a story with a body anchor', () => {
  const [a, b] = pagePairs([10, 18, 19], [155, 163, 164])
  const result = buildDuplicateClassification([book('a', 'Story 6', 20, a), book('b', 'Story Collection', 165, b)])
  assert.equal(result.coverageRelations[0]?.matchedPages, 3)
})
