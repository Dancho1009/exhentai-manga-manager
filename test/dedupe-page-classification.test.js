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

test('independently identified close editions with sparse overlap remain manual version review', () => {
  for (const matches of [1, 2, 10, 11]) {
    const indexes = Array.from({ length: matches }, (_, index) => index + 8)
    const [a, b] = pagePairs(indexes, indexes)
    const books = [book('a', 'Original Title', 46, a, 'Original credit'), book('b', 'Translated Title', 53, b, 'Translated credit')]
    for (const ordered of [books, [...books].reverse()]) {
      const result = buildDuplicateClassification(ordered, { semanticPairs: [edition] })
      const [group] = result.groups
      assert.equal(group.kind, matches <= 10 ? 'version-review' : 'coverage-review', String(matches))
      assert.equal(group.eligible, false)
      assert.deepEqual(group.equivalenceClasses, [])
      assert.equal(group.relations[0].matchedPages, matches)
      assert.deepEqual([group.relations[0].leftUniquePages, group.relations[0].rightUniquePages], [46 - matches, 53 - matches])
    }
  }
})

test('actual inclusion, explicit chapter overlap and substantially different lengths retain coverage', () => {
  for (const [titles, counts, indexes] of [
    [['Original', 'Translated'], [19, 37], Array.from({ length: 9 }, (_, i) => i + 2)],
    [['Story Ch.1-4', 'Story Ch.3-6'], [46, 53], [5, 6]],
    [['Original', 'Translated'], [7, 8], [0, 1, 2, 3, 4, 5, 6]]
  ]) {
    const [a, b] = pagePairs(indexes, indexes)
    const result = buildDuplicateClassification([
      book('a', titles[0], counts[0], a), book('b', titles[1], counts[1], b)
    ], { semanticPairs: [edition] })
    assert.equal(result.groups[0].kind, 'coverage-review')
  }
})

test('an edition at the exact 16 percent page count difference remains a version review', () => {
  for (const [rightPages, expectedKind] of [[29, 'version-review'], [30, 'coverage-review']]) {
    const [a, b] = pagePairs([4, 5, 6], [4, 5, 6])
    const result = buildDuplicateClassification([
      book('a', 'Original Title', 25, a), book('b', 'Translated Title', rightPages, b)
    ], { semanticPairs: [edition] })
    assert.equal(result.groups[0].kind, expectedKind, String(rightPages))
  }
})

test('verified zero-page AI containment requires an independently supported range or larger collection', () => {
  for (const [titles, counts, expectedKind] of [
    [['Story (COMIC ExE 23)', 'Story (Reprint)'], [20, 21], 'candidate-review'],
    [['Story Collection', 'Story'], [130, 31], 'coverage-review'],
    [['Story Ch.1-4', 'Story Ch.2'], [41, 31], 'coverage-review']
  ]) {
    const result = buildDuplicateClassification([book('a', titles[0], counts[0]), book('b', titles[1], counts[1])],
      { coveragePairs: [contains] })
    assert.equal(result.groups[0]?.kind, expectedKind)
    assert.equal(result.coverageRelations.length, Number(expectedKind === 'coverage-review'))
    assert.equal(result.groups[0].relations[0].matchedPages, 0)
    assert.equal(result.groups[0].eligible, false)
    if (expectedKind === 'candidate-review') {
      const [relation] = result.groups[0].relations
      assert.deepEqual(relation.sources, ['ai-semantic'])
      assert.equal(relation.declaredRelation, 'unknown')
      assert.equal(relation.aiRelation, undefined)
    }
  }
  const unrelated = buildDuplicateClassification([book('a', 'First', 20), book('b', 'Unrelated', 21)],
    { coveragePairs: [contains] })
  assert.deepEqual(unrelated.groups, [])
})

test('reversed AI containment cannot overwrite a same-source collection or an explicit local range', () => {
  for (const titles of [['Story', 'Story Collection'], ['Story Ch.2', 'Story Ch.1-4']]) {
    const a = book('a', titles[0], 31)
    const b = book('b', titles[1], 130)
    a.raw.url = b.raw.url = 'https://exhentai.org/g/12345/token/'
    for (const proposal of [contains, { leftId: 'b', rightId: 'a', relation: 'same_work_right_contains_left' }]) {
      const { coverageRelations } = buildDuplicateClassification([a, b], { coveragePairs: [proposal] })
      assert.equal(coverageRelations.length, 1)
      const [relation] = coverageRelations
      assert.equal(relation.declaredRelation, 'right_contains_left')
      assert.equal(relation.contentRelation, 'no-exact-pages')
      assert.deepEqual(relation.sources, ['source'])
      assert.equal(relation.aiRelations, undefined)
    }
  }
})

test('two equivalent bonus archives can share a version group with a near-length reprint at zero page overlap', () => {
  const [aPages, cPages] = pagePairs(Array.from({ length: 192 }, (_, index) => index), Array.from({ length: 192 }, (_, index) => index))
  const a = book('a', 'Story + Bonus Leaflet', 192, aPages)
  const b = book('b', 'Story | 作品 [Digital]', 191)
  const c = book('c', 'Story + Bonus Leaflet', 192, cPages)
  a.raw.url = c.raw.url = 'https://exhentai.org/g/12345/token/'
  const result = buildDuplicateClassification([a, b, c], {
    semanticPairs: [edition], coveragePairs: [{ leftId: 'c', rightId: 'b', relation: 'same_work_left_contains_right' }]
  })
  assert.deepEqual(result.coverageRelations, [])
  assert.deepEqual(result.groups.map(group => [group.kind, group.items.map(item => item.id)]),
    [['version-review', ['a', 'b', 'c']]])
  assert.deepEqual(result.groups[0].equivalenceClasses.map(entry => [entry.eligible, entry.memberIds]), [[true, ['a', 'c']]])
})
