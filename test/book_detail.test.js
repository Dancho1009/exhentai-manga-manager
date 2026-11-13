const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')

const {
  MAX_NAVIGATION_ITEMS,
  createBookDetailService,
  createBookDetailWindowRegistry,
  normalizeBookDetailContext,
  mergeEffectiveBook,
  matchesBookSearch
} = require('../modules/book_detail.js')

const createFakeDetailWindow = id => {
  let destroyed = false
  const messages = []
  return {
    id,
    messages,
    webContents: {
      send: (channel, payload) => messages.push({ channel, payload })
    },
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true }
  }
}

test('normalizes and deduplicates book detail navigation context', () => {
  const context = normalizeBookDetailContext({
    bookId: ' 42 ',
    navigationIds: ['1', '42', '1', '', null, '3']
  })
  assert.deepEqual(context, { bookId: '42', navigationIds: ['1', '42', '3'] })
})

test('rejects invalid book detail ids and caps navigation size', () => {
  assert.throws(() => normalizeBookDetailContext({ bookId: '' }), /INVALID_BOOK_ID/)
  const navigationIds = Array.from({ length: MAX_NAVIGATION_ITEMS + 50 }, (_, index) => String(index + 1))
  const context = normalizeBookDetailContext({ bookId: '1', navigationIds })
  assert.equal(context.navigationIds.length, MAX_NAVIGATION_ITEMS)
  const inserted = normalizeBookDetailContext({ bookId: 'missing', navigationIds })
  assert.equal(inserted.navigationIds.length, MAX_NAVIGATION_ITEMS)
  assert.equal(inserted.navigationIds[0], 'missing')
})

test('book detail window registry keeps contexts isolated across windows', () => {
  const registry = createBookDetailWindowRegistry()
  const firstWindow = createFakeDetailWindow(1)
  const secondWindow = createFakeDetailWindow(2)
  const firstContext = normalizeBookDetailContext({ bookId: 'book-1', navigationIds: ['book-1', 'book-2'] })
  const secondContext = normalizeBookDetailContext({ bookId: 'book-2', navigationIds: ['book-2', 'book-3'] })
  registry.register(firstWindow, firstContext)
  registry.register(secondWindow, secondContext)

  assert.equal(registry.size, 2)
  assert.equal(registry.getBySender(firstWindow.webContents).context.bookId, 'book-1')
  assert.equal(registry.getBySender(secondWindow.webContents).context.bookId, 'book-2')
  assert.equal(registry.findByBookId('book-2').window, secondWindow)

  const navigated = normalizeBookDetailContext({ bookId: 'book-3', navigationIds: ['book-1', 'book-3'] })
  registry.updateContextBySender(firstWindow.webContents, navigated)
  assert.equal(registry.getBySender(firstWindow.webContents).context.bookId, 'book-3')
  assert.equal(registry.getBySender(secondWindow.webContents).context.bookId, 'book-2')
})

test('book detail window registry broadcasts to every window except the source', () => {
  const registry = createBookDetailWindowRegistry()
  const firstWindow = createFakeDetailWindow(1)
  const secondWindow = createFakeDetailWindow(2)
  registry.register(firstWindow, { bookId: 'book-1', navigationIds: ['book-1'] })
  registry.register(secondWindow, { bookId: 'book-2', navigationIds: ['book-2'] })

  registry.broadcast('book-detail:book-changed', { bookId: 'book-2' }, { excludeSender: firstWindow.webContents })
  assert.deepEqual(firstWindow.messages, [])
  assert.deepEqual(secondWindow.messages, [{ channel: 'book-detail:book-changed', payload: { bookId: 'book-2' } }])

  secondWindow.destroy()
  assert.equal(registry.size, 1)
  registry.destroyAll()
  assert.equal(firstWindow.isDestroyed(), true)
  assert.equal(registry.size, 0)
})

test('reads effective source fields through metadataKey and keeps Manga-local fields', () => {
  const manga = {
    id: '7', hash: 'same-content', metadataKey: 'exhentai:3865827:token', filepath: 'book.zip',
    coverPath: 'cover.webp', title: 'legacy snapshot', tags: { legacy: ['tag'] },
    url: 'https://exhentai.org/g/3865827/token/', rating: null, status: 'tagged', mark: true, readCount: 2
  }
  const metadata = {
    sourceKey: 'exhentai:3865827:token', hash: 'different-compatibility-hash', title: 'source title',
    title_jpn: '源标题', tags: { artist: ['source-artist'] }, filecount: 12, posted: 123,
    filesize: 456, category: 'Manga', url: 'https://exhentai.org/g/3865827/token/?page=2', rating: 4.5,
    status: 'metadata-status', mark: false
  }

  const result = mergeEffectiveBook({ manga, metadata })

  assert.equal(result.title, 'source title')
  assert.equal(result.title_jpn, '源标题')
  assert.deepEqual(result.tags, { artist: ['source-artist'] })
  assert.equal(result.filecount, 12)
  assert.equal(result.category, 'Manga')
  assert.equal(result.url, manga.url)
  assert.equal(result.rating, 4.5)
  assert.equal(result.status, manga.status)
  assert.equal(result.mark, manga.mark)
  assert.equal(result.metadataKey, metadata.sourceKey)
  assert.equal(result.hash, manga.hash)
  assert.equal(result.filepath, manga.filepath)
  assert.equal(result.coverPath, manga.coverPath)
})

test('reads complete Manga and Metadata rows through metadataKey without hash lookup', async () => {
  const manga = {
    id: 'book-1', metadataKey: 'source-1', hash: 'local-hash', title: 'legacy title',
    tags: '{"legacy":["local"]}', filepath: 'Library/book-1.cbz'
  }
  const metadata = {
    sourceKey: 'source-1', title: 'source title', hash: 'metadata-hash',
    tags: '{"artist":["source"]}', url: 'https://example.test/source-1'
  }
  const mangaCalls = []
  const metadataCalls = []
  const Manga = {
    findByPk: async (id, options) => { mangaCalls.push([id, options]); return manga },
    findAll: async () => []
  }
  const Metadata = {
    findByPk: async (key, options) => { metadataCalls.push([key, options]); return metadata },
    findAll: async () => []
  }
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  assert.deepEqual(await service.getBookRecordsById('book-1'), { manga, metadata })
  assert.deepEqual(mangaCalls, [['book-1', { raw: true }]])
  assert.deepEqual(metadataCalls, [['source-1', { raw: true }]])
})

test('returns only the local row when metadataKey or Manga is missing', async () => {
  const manga = { id: 'book-1', metadataKey: null, hash: 'local-hash' }
  let metadataCalls = 0
  const Manga = {
    findByPk: async id => id === 'book-1' ? manga : null,
    findAll: async () => []
  }
  const Metadata = {
    findByPk: async () => { metadataCalls += 1; return null },
    findAll: async () => []
  }
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  assert.deepEqual(await service.getBookRecordsById('book-1'), { manga, metadata: null })
  assert.equal(metadataCalls, 0)
  assert.equal(await service.getBookRecordsById('missing'), null)
})

test('returns null metadata when metadataKey has no matching Metadata row', async () => {
  const manga = { id: 'book-2', metadataKey: 'missing-source', hash: 'local-hash' }
  const metadataCalls = []
  const Manga = {
    findByPk: async () => manga,
    findAll: async () => []
  }
  const Metadata = {
    findByPk: async key => { metadataCalls.push(key); return null },
    findAll: async () => []
  }
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  assert.deepEqual(await service.getBookRecordsById('book-2'), { manga, metadata: null })
  assert.deepEqual(metadataCalls, ['missing-source'])
})

test('clears source fields when metadataKey or Metadata is missing without legacy fallback', () => {
  const manga = {
    id: '7', hash: 'same-content', metadataKey: null, filepath: 'book.zip', coverPath: 'cover.webp',
    title: 'legacy title', title_jpn: 'legacy japanese', tags: { legacy: ['tag'] }, filecount: 8,
    posted: 1, filesize: 2, category: 'legacy', url: 'local-url', rating: null, status: 'tagged'
  }

  const withoutKey = mergeEffectiveBook({ manga, metadata: null })
  const withMissingMetadata = mergeEffectiveBook({ manga: { ...manga, metadataKey: 'exhentai:1:missing' }, metadata: null })

  assert.equal(withoutKey.title, null)
  assert.equal(withoutKey.title_jpn, null)
  assert.deepEqual(withoutKey.tags, {})
  assert.equal(withoutKey.filecount, null)
  assert.equal(withoutKey.category, null)
  assert.equal(withoutKey.url, 'local-url')
  assert.equal(withoutKey.rating, null)
  assert.equal(withoutKey.status, 'tagged')
  assert.equal(withMissingMetadata.title, null)
  assert.deepEqual(withMissingMetadata.tags, {})
})

test('book detail service resolves same hash and different source keys independently', async () => {
  const mangas = [
    { id: 'a', hash: 'same', metadataKey: 'exhentai:1:aaa', filepath: 'a.zip', url: 'url-a', rating: null, tags: {} },
    { id: 'b', hash: 'same', metadataKey: 'ehentai:1:aaa', filepath: 'b.zip', url: 'url-b', rating: null, tags: {} },
    { id: 'c', hash: 'other', metadataKey: 'exhentai:1:aaa', filepath: 'c.zip', url: 'url-c', rating: null, tags: {} }
  ]
  const metadata = [
    { sourceKey: 'exhentai:1:aaa', title: 'Ex title', tags: { artist: ['ex'] }, rating: 4 },
    { sourceKey: 'ehentai:1:aaa', title: 'E title', tags: { artist: ['eh'] }, rating: 3 }
  ]
  const Manga = {
    findByPk: async id => mangas.find(row => row.id === id) ? { toJSON: () => ({ ...mangas.find(row => row.id === id) }) } : null,
    findAll: async () => mangas
  }
  const Metadata = {
    findByPk: async sourceKey => metadata.find(row => row.sourceKey === sourceKey) ? { toJSON: () => ({ ...metadata.find(row => row.sourceKey === sourceKey) }) } : null,
    findAll: async () => metadata
  }
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  const result = await service.getEffectiveBooks()

  assert.deepEqual(result.map(book => [book.id, book.title, book.rating]), [
    ['a', 'Ex title', 4], ['b', 'E title', 3], ['c', 'Ex title', 4]
  ])
  assert.equal((await service.getEffectiveBookById('b')).title, 'E title')
})

test('single book detail resolves canonical SQLite paths and preserves persisted relative covers', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-detail-canonical-paths-'))
  const library = path.join(root, 'Library')
  const storePath = path.join(root, 'Store')
  await fs.promises.mkdir(storePath)
  const Manga = prepareMangaModel(path.join(storePath, 'database.sqlite'))
  const Metadata = prepareMetadataModel(path.join(storePath, 'metadata.sqlite'))
  t.after(async () => {
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  await Promise.all([Manga.sync(), Metadata.sync()])
  const staleFilepath = path.join(root, 'old-library', 'stale.cbz')
  await Manga.create({
    id: 'book-1',
    filepath: staleFilepath,
    relativePath: 'nested/book.cbz',
    libraryKey: 'fixture',
    coverPath: 'cover/book.webp'
  })
  Manga.setPathContext({ libraryRoot: library, storePath, libraryKey: 'fixture' })
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  const detail = await service.getEffectiveBookById('book-1')
  const [listed] = await service.getEffectiveBooks()

  assert.equal(detail.filepath, path.join(library, 'nested', 'book.cbz'))
  assert.equal(detail.coverPath, path.join(storePath, 'cover', 'book.webp'))
  assert.equal(detail.relativePath, 'nested/book.cbz')
  assert.equal(detail.libraryKey, 'fixture')
  assert.equal(listed.filepath, detail.filepath)
  assert.equal(listed.coverPath, detail.coverPath)
  const [persisted] = await Manga.sequelize.query('SELECT filepath, relativePath, libraryKey, coverPath FROM Mangas WHERE id = \'book-1\'')
  assert.deepEqual(persisted[0], {
    filepath: staleFilepath,
    relativePath: 'nested/book.cbz',
    libraryKey: 'fixture',
    coverPath: 'cover/book.webp'
  })
})

test('single book detail rejects invalid canonical SQLite references instead of returning a stale filepath', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-detail-invalid-reference-'))
  const Manga = prepareMangaModel(path.join(root, 'database.sqlite'))
  t.after(async () => {
    await Manga.sequelize.close()
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  await Manga.sync()
  const staleFilepath = path.join(root, 'old-library', 'stale.cbz')
  const cases = [
    { id: 'missing-relative', relativePath: null, libraryKey: 'fixture', error: /INVALID_LIBRARY_RELATIVE_PATH/ },
    { id: 'wrong-library', relativePath: 'nested/book.cbz', libraryKey: 'other', error: /INVALID_LIBRARY_BOOK_REFERENCE/ }
  ]
  await Manga.bulkCreate(cases.map(({ error, ...reference }) => ({ ...reference, filepath: staleFilepath })))
  const offlineRows = await Manga.findAll({ raw: true })
  assert.equal(offlineRows.length, 2)
  assert.equal(offlineRows.every(row => row.filepath === staleFilepath), true)
  Manga.setPathContext({ libraryRoot: path.join(root, 'Library'), libraryKey: 'fixture' })
  const service = createBookDetailService({ Manga, getMetadata: () => null })

  for (const reference of cases) {
    await t.test(reference.id, async () => {
      await assert.rejects(service.getEffectiveBookById(reference.id), reference.error)
      await assert.rejects(Manga.findByPk(reference.id), reference.error)
    })
  }
})

test('effective reads do not select Manga or Metadata legacy source columns', async () => {
  const mangaCalls = []
  const metadataCalls = []
  const Manga = {
    findAll: async options => { mangaCalls.push(options); return [] },
    findByPk: async (_id, options = {}) => { mangaCalls.push(options); return null }
  }
  const Metadata = {
    findAll: async options => { metadataCalls.push(options); return [] },
    findByPk: async (_key, options = {}) => { metadataCalls.push(options); return null }
  }
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  await service.getEffectiveBooks()
  await service.getEffectiveBookById('missing')

  const legacyMangaColumns = new Set(['title', 'title_jpn', 'tags', 'filecount', 'posted', 'filesize', 'category'])
  const legacyMetadataColumns = new Set(['hash', 'status', 'mark'])
  assert.equal(mangaCalls.every(call => Array.isArray(call.attributes) && call.attributes.every(column => !legacyMangaColumns.has(column))), true)
  assert.equal(metadataCalls.every(call => Array.isArray(call.attributes) && call.attributes.every(column => !legacyMetadataColumns.has(column))), true)
})

test('tag catalog contains effective tags from referenced Metadata and Manga rows only', async () => {
  const mangas = [
    { id: 'a', metadataKey: 'exhentai:1:aaa', tags: { local: ['ignored'] }, rating: null },
    { id: 'b', metadataKey: null, tags: { local: ['kept'] }, rating: null }
  ]
  const Metadata = {
    findAll: async () => [{ sourceKey: 'exhentai:1:aaa', tags: { source: ['kept-source'] } }, { sourceKey: 'orphan', tags: { orphan: ['ignored'] } }]
  }
  const Manga = { findAll: async () => mangas, findByPk: async () => null }
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  assert.deepEqual(await service.getTagCatalog(), { source: ['kept-source'] })
})

test('book detail service normalizes SQLite JSON tag strings at its boundary', async () => {
  const Manga = {
    findAll: async () => [{ id: '7', hash: 'abc', metadataKey: 'source-1', filepath: 'book.zip', tags: '{"legacy":["ignored"]}', rating: null }],
    findByPk: async () => null
  }
  const Metadata = {
    findAll: async () => [{ sourceKey: 'source-1', tags: '{"language":["chinese"]}' }],
    findByPk: async () => null
  }
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  assert.deepEqual((await service.getEffectiveBooks())[0].tags, { language: ['chinese'] })
  assert.deepEqual(await service.getTagCatalog(), { language: ['chinese'] })
})

test('matches the local detail-window filters used by cards and tags', () => {
  const book = {
    category: 'Doujinshi',
    status: 'tagged',
    readCount: 3,
    pageCount: 20,
    filecount: 30,
    tags: { artist: ['alice'], female: ['glasses'] }
  }
  assert.equal(matchesBookSearch(book, { tag: 'alice', cat: 'artist' }), true)
  assert.equal(matchesBookSearch(book, { tag: 'glasses' }), true)
  assert.equal(matchesBookSearch(book, { tag: 'cat:Doujinshi' }), true)
  assert.equal(matchesBookSearch(book, { tag: 'tagged' }), true)
  assert.equal(matchesBookSearch(book, { readCount: 3 }), true)
  assert.equal(matchesBookSearch(book, { pageDiff: true }), true)
  assert.equal(matchesBookSearch(book, { tag: 'bob', cat: 'artist' }), false)
})

test('searches effective metadata without leaking conflicting shared hash data', async () => {
  const mangas = [
    { id: '1', hash: 'shared', metadataKey: 'exhentai:10001:aaa', filepath: '10001-a.zip', title: 'legacy-a', tags: {}, rating: null },
    { id: '2', hash: 'shared', metadataKey: 'ehentai:20002:bbb', filepath: '20002-b.zip', title: 'legacy-b', tags: { artist: ['local-b'] }, rating: null },
    { id: '3', hash: 'clean', metadataKey: 'exhentai:30003:ccc', filepath: '30003-c.zip', title: 'legacy-c', tags: {}, rating: null }
  ]
  const metadata = [
    { sourceKey: 'exhentai:10001:aaa', title: 'ex-title', tags: { artist: ['ex-artist'] } },
    { sourceKey: 'ehentai:20002:bbb', title: 'e-title', tags: { artist: ['e-artist'] } },
    { sourceKey: 'exhentai:30003:ccc', title: 'merged-c', tags: { artist: ['target-artist'] } }
  ]
  const Manga = {
    findAll: async () => mangas,
    findByPk: async id => ({ toJSON: () => mangas.find(row => row.id === id) })
  }
  const Metadata = {
    findAll: async () => metadata,
    findByPk: async sourceKey => ({ toJSON: () => metadata.find(row => row.sourceKey === sourceKey) })
  }
  const service = createBookDetailService({ Manga, getMetadata: () => Metadata })

  const result = await service.searchEffectiveBooks({ tag: 'target-artist', cat: 'artist' })
  assert.deepEqual(result.map(book => book.id), ['3'])
  assert.equal(result[0].title, 'merged-c')

  assert.deepEqual((await service.searchEffectiveBooks({ tag: 'ex-artist', cat: 'artist' })).map(book => book.id), ['1'])
  assert.deepEqual((await service.searchEffectiveBooks({ tag: 'e-artist', cat: 'artist' })).map(book => book.id), ['2'])
})
