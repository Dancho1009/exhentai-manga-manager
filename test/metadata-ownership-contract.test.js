const test = require('node:test')
const assert = require('node:assert/strict')

const effectiveRating = (manga, metadata) => manga.rating !== null
  ? manga.rating
  : metadata?.rating ?? null

const applyMangaPatch = (manga, patch) => Object.hasOwn(patch, 'rating')
  ? { ...manga, rating: patch.rating }
  : { ...manga, ...patch }

test('metadataKey is the source association and may be missing', () => {
  const manga = { id: 'manga-a', hash: 'content-a', metadataKey: null, title: 'local snapshot' }
  const metadata = { sourceKey: 'exhentai:1001:abc123', title: 'upstream title' }

  assert.equal(manga.metadataKey, null)
  assert.notEqual(manga.hash, metadata.sourceKey)
  assert.equal(manga.title, 'local snapshot')
})

test('same hash with different source keys remains two independent source associations', () => {
  const mangas = [
    { id: 'manga-a', hash: 'same-content', metadataKey: 'exhentai:1001:abc123' },
    { id: 'manga-b', hash: 'same-content', metadataKey: 'ehentai:1001:abc123' }
  ]

  assert.equal(mangas[0].hash, mangas[1].hash)
  assert.notEqual(mangas[0].metadataKey, mangas[1].metadataKey)
})

test('different local hashes can share one source key', () => {
  const mangas = [
    { id: 'manga-a', hash: 'content-a', metadataKey: 'exhentai:1001:abc123' },
    { id: 'manga-b', hash: 'content-b', metadataKey: 'exhentai:1001:abc123' }
  ]

  assert.notEqual(mangas[0].hash, mangas[1].hash)
  assert.equal(mangas[0].metadataKey, mangas[1].metadataKey)
})

test('local rating takes precedence over metadata rating, including zero', () => {
  assert.equal(effectiveRating({ rating: 0 }, { rating: 4.5 }), 0)
  assert.equal(effectiveRating({ rating: 3 }, { rating: 4.5 }), 3)
  assert.equal(effectiveRating({ rating: null }, { rating: 4.5 }), 4.5)
})

test('a local rating remains effective when the Metadata row is absent', () => {
  assert.equal(effectiveRating({ rating: 2.5 }, null), 2.5)
})

test('clearing a local rating restores the metadata rating', () => {
  const manga = { rating: 2.5 }
  const cleared = applyMangaPatch(manga, { rating: null })

  assert.equal(cleared.rating, null)
  assert.equal(effectiveRating(cleared, { rating: 4 }), 4)
})

test('a patch without rating does not change the local rating', () => {
  const manga = { rating: 2.5, title: 'old' }
  const updated = applyMangaPatch(manga, { title: 'new' })

  assert.equal(updated.rating, 2.5)
  assert.equal(updated.title, 'new')
})
