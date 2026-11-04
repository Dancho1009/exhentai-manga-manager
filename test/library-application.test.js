const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createLibraryApplication } = require('../modules/library_application.js')

test('shared library save persists stable path identity and rejects paths outside the library', async () => {
  const mangaUpdates = []
  const metadataUpdates = []
  const rows = [{ id: 'book-1', hash: 'hash-1', metadataKey: 'exhentai:1:token', filepath: '/library/old.cbz', title: 'Old', rating: 4 }]
  const Manga = {
    rawAttributes: { id: {}, hash: {}, metadataKey: {}, filepath: {}, relativePath: {}, libraryKey: {}, title: {}, rating: {} },
    findByPk: async id => rows.find(row => row.id === id),
    update: async (values, options) => mangaUpdates.push({ values, options }),
    findAll: async () => rows
  }
  const Metadata = {
    rawAttributes: { sourceKey: {}, hash: {}, title: {}, rating: {} },
    update: async (values, options) => metadataUpdates.push({ values, options })
  }
  const runtime = {
    libraryKey: 'fixture',
    paths: { libraryPath: '/library', storePath: '/data', tempPath: '/tmp', coverPath: '/data/cover', viewerPath: '/data/viewer', sevenZipPath: '/usr/bin/7zz' },
    capabilities: { canMutateLibrary: true },
    toLocalPath: value => value
  }
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => Metadata,
    getSetting: () => ({ library: '/library' }), coordinator: { runMutation: (_name, task) => task() },
    books: { invalidateTagCatalog: () => {}, getEffectiveBookById: async id => rows.find(row => row.id === id) } })

  await app.saveBook({ id: 'book-1', filepath: path.posix.join('/library', 'updated.cbz'), title: 'Updated' })
  assert.equal(mangaUpdates[0].values.relativePath, 'updated.cbz')
  assert.equal(mangaUpdates[0].values.libraryKey, 'fixture')
  assert.equal(Object.hasOwn(mangaUpdates[0].values, 'title'), false)
  assert.equal(Object.hasOwn(mangaUpdates[0].values, 'rating'), false)
  assert.deepEqual(metadataUpdates, [{ values: { title: 'Updated' }, options: { where: { sourceKey: 'exhentai:1:token' } } }])
  await assert.rejects(app.saveBook({ id: 'book-1', filepath: '/outside/book.cbz' }), error => error.message === 'LIBRARY_PATH_OUTSIDE_LIBRARY')
})

test('ordinary save treats rating omission, null, and zero as explicit Manga patches', async () => {
  const mangaUpdates = []
  const metadataUpdates = []
  const row = { id: 'book-1', metadataKey: 'exhentai:1:token', filepath: '/library/book.cbz', rating: 4 }
  const Manga = {
    rawAttributes: { id: {}, metadataKey: {}, filepath: {}, rating: {}, title: {} },
    findByPk: async () => ({ ...row }),
    update: async (values, options) => mangaUpdates.push({ values, options })
  }
  const Metadata = { update: async (values, options) => metadataUpdates.push({ values, options }) }
  const runtime = { libraryKey: 'fixture', paths: { libraryPath: '/library', storePath: '/data', tempPath: '/tmp', coverPath: '/data/cover', viewerPath: '/data/viewer', sevenZipPath: '/usr/bin/7zz' }, capabilities: { canMutateLibrary: true }, toLocalPath: value => value }
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => Metadata, getSetting: () => ({ library: '/library' }), books: { invalidateTagCatalog: () => {}, getEffectiveBookById: async id => ({ ...row, id }) }, coordinator: { runMutation: (_name, task) => task() } })

  await app.saveBook({ id: 'book-1', title: 'Title only' })
  await app.saveBook({ id: 'book-1', rating: null })
  await app.saveBook({ id: 'book-1', rating: 0 })

  assert.equal(mangaUpdates.length, 2)
  assert.equal(mangaUpdates[0].values.rating, null)
  assert.equal(mangaUpdates[1].values.rating, 0)
  assert.deepEqual(metadataUpdates, [{ values: { title: 'Title only' }, options: { where: { sourceKey: 'exhentai:1:token' } } }])
})

test('source refresh writes Metadata first and leaves it on Manga-link failure', async () => {
  const events = []
  const row = { id: 'book-1', metadataKey: 'exhentai:1:old', filepath: '/library/book.cbz', url: 'old-url', rating: 2 }
  const Manga = {
    rawAttributes: { id: {}, metadataKey: {}, filepath: {}, url: {}, rating: {} },
    findByPk: async () => ({ ...row }),
    update: async (values, options) => {
      events.push(['manga', values, options])
      if (values.metadataKey === 'exhentai:2:newtoken') throw new Error('MANGA_LINK_FAILED')
    }
  }
  const Metadata = {
    upsert: async (values, options) => events.push(['metadata', values, options])
  }
  const runtime = { libraryKey: 'fixture', paths: { libraryPath: '/library', storePath: '/data', tempPath: '/tmp', coverPath: '/data/cover', viewerPath: '/data/viewer', sevenZipPath: '/usr/bin/7zz' }, capabilities: { canMutateLibrary: true } }
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => Metadata, getSetting: () => ({ library: '/library' }), books: { invalidateTagCatalog: () => {}, getEffectiveBookById: async id => ({ ...row, id }) }, coordinator: { runMutation: (_name, task) => task() } })

  await assert.rejects(app.operation('refresh-metadata', [{ bookId: 'book-1', url: 'https://exhentai.org/g/2/newtoken/', metadata: { title: 'Fresh', rating: 4.5, tags: { artist: ['a'] } } }]), /MANGA_LINK_FAILED/)

  assert.equal(events[0][0], 'metadata')
  assert.deepEqual(events[0][1], { sourceKey: 'exhentai:2:newtoken', title: 'Fresh', rating: 4.5, tags: { artist: ['a'] }, url: 'https://exhentai.org/g/2/newtoken/' })
  assert.equal(events[1][0], 'manga')
})

test('reset patch clears only current metadata association and URL', async () => {
  const updates = []
  const row = { id: 'book-1', metadataKey: 'exhentai:1:token', url: 'https://exhentai.org/g/1/token/', rating: 0, filepath: '/library/book.cbz', readCount: 8 }
  const Manga = {
    rawAttributes: { id: {}, metadataKey: {}, url: {}, rating: {}, filepath: {}, readCount: {} },
    findByPk: async () => ({ ...row }),
    update: async (values, options) => updates.push({ values, options })
  }
  const metadataCalls = []
  const Metadata = { update: async (...args) => metadataCalls.push(args), destroy: async (...args) => metadataCalls.push(args) }
  const runtime = { libraryKey: 'fixture', paths: { libraryPath: '/library', storePath: '/data', tempPath: '/tmp', coverPath: '/data/cover', viewerPath: '/data/viewer', sevenZipPath: '/usr/bin/7zz' }, capabilities: { canMutateLibrary: true } }
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => Metadata, getSetting: () => ({ library: '/library' }), books: { invalidateTagCatalog: () => {}, getEffectiveBookById: async id => ({ ...row, id }) }, coordinator: { runMutation: (_name, task) => task() } })

  await app.saveBook({ id: 'book-1', metadataKey: null, url: null })

  assert.deepEqual(updates[0].values, { metadataKey: null, url: null })
  assert.deepEqual(metadataCalls, [])
})

test('shared delete operation keeps desktop trash policy at the adapter boundary', async () => {
  const library = path.join(process.cwd(), 'fixture-library')
  const filepath = path.join(library, 'book.cbz')
  const rows = [{ id: 'book-1', hash: 'hash-1', filepath }]
  const removed = []
  const destroyed = []
  const savedCollections = []
  const Manga = {
    findAll: async () => rows,
    destroy: async options => destroyed.push(options)
  }
  const runtime = {
    libraryKey: 'fixture',
    paths: { libraryPath: library, storePath: path.join(process.cwd(), 'fixture-data'), tempPath: path.join(process.cwd(), 'fixture-tmp'), coverPath: path.join(process.cwd(), 'fixture-cover'), viewerPath: path.join(process.cwd(), 'fixture-viewer'), sevenZipPath: '/usr/bin/7zz' },
    capabilities: { canMutateLibrary: true }
  }
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => ({ upsert: async () => {} }),
    getSetting: () => ({ library }), getCollections: () => [{ name: 'Saved', list: ['book-1', 'keep'] }],
    saveCollections: async value => savedCollections.push(value), removePath: async target => removed.push(target),
    coordinator: { runMutation: (_name, task) => task() }, books: { invalidateTagCatalog: () => {} } })

  const result = await app.operation('delete-local-book', [filepath])
  assert.deepEqual(result, { success: true, bookIds: ['book-1'] })
  assert.deepEqual(removed, [filepath])
  assert.deepEqual(destroyed, [{ where: { filepath } }])
  assert.deepEqual(savedCollections, [[{ name: 'Saved', list: ['keep'] }]])
})

test('shared library exposes the same detail read surface to desktop and web adapters', async () => {
  const books = {
    getEffectiveBookById: async id => ({ id }),
    searchEffectiveBooks: async request => [request],
    getTagCatalog: async () => ({ artist: ['example'] }),
    invalidateTagCatalog: () => {}
  }
  const library = path.join(process.cwd(), 'fixture-library')
  const runtime = { libraryKey: 'fixture', paths: { libraryPath: library, storePath: path.join(process.cwd(), 'fixture-data'), tempPath: path.join(process.cwd(), 'fixture-tmp'), coverPath: path.join(process.cwd(), 'fixture-cover'), viewerPath: path.join(process.cwd(), 'fixture-viewer'), sevenZipPath: '/usr/bin/7zz' }, capabilities: { canMutateLibrary: true } }
  const app = createLibraryApplication({ runtime, Manga: {}, getMetadata: () => ({}), getSetting: () => ({ library }), books, coordinator: { runMutation: (_name, task) => task() } })

  assert.deepEqual(await app.getBook('book-1'), { id: 'book-1' })
  assert.deepEqual(await app.searchBooks({ tag: 'example' }), [{ tag: 'example' }])
  assert.deepEqual(await app.getTagCatalog(), { artist: ['example'] })
})

test('shared bootstrap carries collections-independent translation and lock state', async () => {
  const library = path.join(process.cwd(), 'fixture-library')
  const setting = { language: 'zh-CN', theme: 'dark' }
  const translation = { artist: { _name: 'Artist' } }
  const lock = { locked: false, name: null }
  const runtime = { libraryKey: 'fixture', paths: { libraryPath: library, storePath: path.join(process.cwd(), 'fixture-data'), tempPath: path.join(process.cwd(), 'fixture-tmp'), coverPath: path.join(process.cwd(), 'fixture-cover'), viewerPath: path.join(process.cwd(), 'fixture-viewer'), sevenZipPath: '/usr/bin/7zz' }, capabilities: { canMutateLibrary: true } }
  const app = createLibraryApplication({ runtime, Manga: {}, getMetadata: () => ({}), getSetting: () => setting,
    getTranslation: () => translation, coordinator: { runMutation: (_name, task) => task(), getState: () => lock }, books: { invalidateTagCatalog: () => {} } })

  assert.deepEqual(await app.getBootstrap(), { setting, locale: 'zh-CN', translation, lock })
})

test('shared translation operations map metadata and notify the desktop adapter', async () => {
  const library = path.join(process.cwd(), 'fixture-library')
  const saved = []
  const runtime = { libraryKey: 'fixture', paths: { libraryPath: library, storePath: path.join(process.cwd(), 'fixture-data'), tempPath: path.join(process.cwd(), 'fixture-tmp'), coverPath: path.join(process.cwd(), 'fixture-cover'), viewerPath: path.join(process.cwd(), 'fixture-viewer'), sevenZipPath: '/usr/bin/7zz' }, capabilities: { canMutateLibrary: true } }
  const app = createLibraryApplication({ runtime, Manga: {}, getMetadata: () => ({}), getSetting: () => ({ library }),
    metadata: { loadTagTranslation: async () => [{ namespace: 'artist', frontMatters: { name: 'Artist' }, data: { foo: { name: 'Foo', intro: 'Intro' } } }] },
    saveTranslation: async value => { saved.push(value); return value }, coordinator: { runMutation: (_name, task) => task() }, books: { invalidateTagCatalog: () => {} } })

  assert.deepEqual(await app.operation('load-tag-translation'), { artist: { _name: 'Artist', foo: { name: 'Foo', intro: 'Intro' } } })
  assert.deepEqual(saved, [{ artist: { _name: 'Artist', foo: { name: 'Foo', intro: 'Intro' } } }])
  const next = { artist: { _name: 'Artist' } }
  assert.deepEqual(await app.operation('update-tag-translation', [next]), next)
  assert.deepEqual(saved.at(-1), next)
})

test('library scan skips per-file stat in quick mode and keeps it in deep mode', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-library-scan-'))
  const filepath = path.join(root, 'book.zip')
  await fs.promises.writeFile(filepath, 'fixture')
  const initialStat = await fs.promises.stat(filepath)
  const rows = [{ id: 'book-1', filepath, type: 'zip', mtime: initialStat.mtime.toISOString(), bundleSize: initialStat.size }]
  const Manga = { findAll: async () => rows, destroy: async () => {} }
  const runtime = {
    libraryKey: 'fixture',
    paths: { libraryPath: root, storePath: root, tempPath: path.join(root, 'tmp'), coverPath: path.join(root, 'cover'), viewerPath: path.join(root, 'viewer'), sevenZipPath: path.join(root, 'missing-7z') },
    capabilities: { canMutateLibrary: true }
  }
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => ({}), getSetting: () => ({ library: root, scanConcurrency: 1 }),
    coordinator: { runMutation: (_name, task) => task() }, books: { invalidateTagCatalog: () => {}, getEffectiveBooks: async () => rows } })
  const originalStat = fs.promises.stat.bind(fs.promises)
  let fileStatCalls = 0
  t.mock.method(fs.promises, 'stat', async (...args) => {
    if (args[0] === filepath) fileStatCalls += 1
    return originalStat(...args)
  })
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))

  const quickResult = await app.load({ scan: true, mode: 'quick' })
  assert.equal(fileStatCalls, 0)
  assert.equal(quickResult[0].id, 'book-1')

  const deepResult = await app.load({ scan: true, mode: 'deep' })
  assert.equal(fileStatCalls, 1)
  assert.equal(deepResult[0].id, 'book-1')
})

test('read count broadcasts an updated book instead of a deletion-shaped partial event', async () => {
  const events = []
  const book = { id: 'book-1', readCount: 4, filepath: '/library/book.zip' }
  const runtime = {
    libraryKey: 'fixture',
    paths: { libraryPath: '/library', storePath: '/data', tempPath: '/tmp', coverPath: '/data/cover', viewerPath: '/data/viewer', sevenZipPath: '/usr/bin/7zz' },
    capabilities: { canMutateLibrary: true }
  }
  const app = createLibraryApplication({
    runtime,
    Manga: { increment: async () => {} },
    getMetadata: () => ({}),
    getSetting: () => ({ library: '/library' }),
    books: { getEffectiveBookById: async () => book, invalidateTagCatalog: () => {} },
    onBookChanged: async value => events.push(value),
    coordinator: { runMutation: (_name, task) => task(), getState: () => ({}) }
  })

  assert.equal(await app.readCount({ bookId: book.id }), true)
  assert.deepEqual(events, [{ bookId: book.id, book }])
})
