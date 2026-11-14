const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ValidationError, UniqueConstraintError } = require('sequelize')
const AdmZip = require('adm-zip')
const { createLibraryApplication } = require('../modules/library_application.js')
const { prepareMangaModel, prepareMetadataModel, ensureMangaPathFields } = require('../modules/database.js')
const { createTaskRegistry } = require('../modules/task_registry.js')
const { LibraryTaskCoordinator } = require('../modules/audit/task_coordinator.js')
const { getBookFilelist } = require('../fileLoader/index.js')

const addScanBook = async (fixture, name) => {
  const filepath = path.join(fixture.paths.libraryPath, name)
  await fs.promises.mkdir(filepath, { recursive: true })
  await fs.promises.writeFile(path.join(filepath, '01.png'), fixture.image)
  return filepath
}

const addScanZipBook = async (fixture, name, entries = {}, extension = 'zip') => {
  const archive = new AdmZip()
  archive.addFile('01.png', fixture.image)
  for (const [entryName, content] of Object.entries(entries)) archive.addFile(entryName, Buffer.from(content))
  const filepath = path.join(fixture.paths.libraryPath, `${name}.${extension}`)
  await fs.promises.writeFile(filepath, archive.toBuffer())
  return filepath
}

const createScanFixture = async (t, count, scanConcurrency) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-scan-batches-'))
  const paths = { libraryPath: path.join(root, 'Library'), storePath: path.join(root, 'store'),
    tempPath: path.join(root, 'tmp'), coverPath: path.join(root, 'store', 'cover'), viewerPath: path.join(root, 'viewer'),
    sevenZipPath: process.platform === 'win32' ? path.resolve(__dirname, '../resources/extraResources/7z.exe') : '/usr/bin/7zz' }
  await fs.promises.mkdir(paths.storePath)
  await Promise.all([paths.libraryPath, paths.tempPath, paths.coverPath]
    .map(directory => fs.promises.mkdir(directory)))
  const Manga = prepareMangaModel(path.join(paths.storePath, 'database.sqlite'))
  const Metadata = prepareMetadataModel(path.join(paths.storePath, 'metadata.sqlite'))
  await Promise.all([Manga.sync(), Metadata.sync()])
  const sql = [], writes = [], logs = [], progress = [], changes = []
  const collections = [{ name: 'Favourites', list: [] }]
  Manga.sequelize.addHook('afterQuery', (options, query) => {
    sql.push({ statement: query.sql, transactionId: options.transaction?.id || null })
  })
  Manga.addHook('beforeCreate', (book, options) => {
    writes.push({ relativePath: book.relativePath, transactionId: options.transaction?.id || null })
  })
  const logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [level,
    (_module, event, _message, details) => logs.push({ level, event, ...details })]))
  const taskRegistry = createTaskRegistry()
  const app = createLibraryApplication({
    runtime: { libraryKey: 'fixture', paths, capabilities: { canMutateLibrary: true } },
    Manga, getMetadata: () => Metadata,
    getSetting: () => ({ library: paths.libraryPath, scanConcurrency }),
    getCollections: () => collections,
    saveCollections: async value => collections.splice(0, collections.length, ...value),
    coordinator: new LibraryTaskCoordinator(), logger, taskRegistry,
    onProgress: value => progress.push(value), onLibraryChanged: value => changes.push(value)
  })
  t.after(async () => {
    t.mock.restoreAll()
    await app.close()
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  const image = await require('sharp')({ create: { width: 1, height: 1, channels: 3, background: '#ffffff' } }).png().toBuffer()
  const fixture = { root, paths, Manga, Metadata, app, image, sql, writes, logs, progress, taskRegistry, collections, changes }
  for (let index = 0; index < count; index += 1) await addScanBook(fixture, `book-${String(index).padStart(3, '0')}`)
  return fixture
}

test('scan progress logs keep counters only in progress', async t => {
  const fixture = await createScanFixture(t, 2, 1)
  await fixture.app.load({ scan: true, mode: 'deep' })
  const entries = fixture.logs.filter(entry => entry.event === 'scan.progress')
  assert.ok(entries.length > 0)
  for (const entry of entries) {
    assert.ok(entry.progress.completed > 0)
    assert.equal(entry.details?.completed, undefined)
    assert.equal(entry.details?.total, undefined)
  }
})

test('cover replacement and completed scans reclaim unreferenced cover files', async t => {
  const fixture = await createScanFixture(t, 1, 1)
  await fixture.app.load({ scan: true, mode: 'deep' })
  const book = await fixture.Manga.findOne({ raw: true })
  const replacement = path.join(fixture.paths.coverPath, 'replacement.jpg')
  await fs.promises.writeFile(replacement, fixture.image)
  await fixture.app.saveBook({ id: book.id, coverPath: replacement })
  assert.equal(fs.existsSync(book.coverPath), false)
  const orphan = path.join(fixture.paths.coverPath, 'orphan.jpg')
  await fs.promises.writeFile(orphan, fixture.image)
  await fixture.app.load({ scan: true, mode: 'deep' })
  assert.equal(fs.existsSync(orphan), false)
  assert.equal(fs.existsSync(replacement), true)
})

const assertScanSql = (fixture, expectedWrites, expectedCommits) => {
  const writes = fixture.sql.filter(query => /^(INSERT|UPDATE)\b/i.test(query.statement))
  const begins = fixture.sql.filter(query => /^BEGIN\b/i.test(query.statement))
  const commits = fixture.sql.filter(query => /^COMMIT\b/i.test(query.statement))
  assert.equal(writes.length, expectedWrites)
  assert.equal(begins.length, expectedCommits)
  assert.equal(commits.length, expectedCommits)
  assert.ok(writes.every(query => query.transactionId))
  assert.ok(fixture.sql.filter(query => /^SELECT\b/i.test(query.statement)).every(query => !query.transactionId))
  assert.equal(fixture.sql.filter(query => /^(ROLLBACK|SAVEPOINT)\b/i.test(query.statement)).length, 0)
  assert.deepEqual(commits.map(query => query.transactionId), begins.map(query => query.transactionId))
  assert.ok(writes.every(query => begins.some(begin => begin.transactionId === query.transactionId)))
  return begins.map(begin => writes.filter(query => query.transactionId === begin.transactionId).length)
}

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

test('shared library operation reads raw Manga and Metadata records without mutation coordination', async () => {
  const calls = []
  const manga = { id: 'book-1', metadataKey: 'exhentai:1:token', hash: 'hash-1', title: 'Local title' }
  const metadata = { sourceKey: 'exhentai:1:token', title: 'Source title' }
  const Manga = { findByPk: async (id, options) => { calls.push(['manga', id, options]); return manga } }
  const Metadata = { findByPk: async (key, options) => { calls.push(['metadata', key, options]); return metadata } }
  const coordinator = {
    runMutation: async () => { throw new Error('MUTATION_COORDINATOR_MUST_NOT_RUN') },
    getState: () => ({})
  }
  const app = createLibraryApplication({
    runtime: { libraryKey: 'fixture', paths: { libraryPath: '/library', storePath: '/data', tempPath: '/tmp', coverPath: '/data/cover', viewerPath: '/data/viewer', sevenZipPath: '/usr/bin/7zz' }, capabilities: { canMutateLibrary: true } },
    Manga, getMetadata: () => Metadata, getSetting: () => ({ library: '/library' }), coordinator
  })

  assert.deepEqual(await app.operation('get-book-records', ['book-1']), { manga, metadata })
  assert.deepEqual(calls, [
    ['manga', 'book-1', { raw: true }],
    ['metadata', 'exhentai:1:token', { raw: true }]
  ])
})

test('shared library save stores an absolute cover as a store-relative path', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-canonical-save-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const library = path.join(root, 'Library')
  const storePath = path.join(root, 'Store')
  const coverPath = path.join(storePath, 'cover', 'book.webp')
  const filepath = path.join(library, 'nested', 'book.cbz')
  const updates = []
  const row = { id: 'book-1', filepath: path.join(root, 'old-library', 'book.cbz'), relativePath: 'old.cbz', libraryKey: 'fixture' }
  const Manga = {
    findByPk: async () => row,
    update: async (values, options) => updates.push({ values, options })
  }
  const runtime = {
    libraryKey: 'fixture',
    paths: { libraryPath: library, storePath, tempPath: path.join(root, 'tmp'), coverPath: path.join(storePath, 'cover'), viewerPath: path.join(storePath, 'viewer'), sevenZipPath: path.join(root, 'missing-7z') },
    capabilities: { canMutateLibrary: true }
  }
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => ({}), getSetting: () => ({ library }),
    books: { invalidateTagCatalog: () => {}, getEffectiveBookById: async id => ({ ...row, id, filepath, coverPath }) },
    coordinator: { runMutation: (_name, task) => task() } })

  await app.saveBook({ id: row.id, filepath, coverPath })

  assert.deepEqual(updates[0].values, {
    filepath,
    relativePath: 'nested/book.cbz',
    libraryKey: 'fixture',
    coverPath: 'cover/book.webp'
  })
})

test('Manga reads resolve canonical library identity and store-relative covers at the runtime boundary', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-canonical-read-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const library = path.join(root, 'Library')
  const storePath = path.join(root, 'Store')
  const Manga = prepareMangaModel(path.join(storePath, 'database.sqlite'))
  await fs.promises.mkdir(library, { recursive: true })
  await fs.promises.mkdir(storePath, { recursive: true })
  await Manga.sync()
  await Manga.create({ id: 'book-1', filepath: path.join(root, 'old-library', 'stale.cbz'), relativePath: 'nested/book.cbz', libraryKey: 'fixture', coverPath: 'cover/book.webp' })
  await ensureMangaPathFields(Manga, { libraryRoot: library, storePath, libraryKey: 'fixture' })

  const book = await Manga.findByPk('book-1', { raw: true })
  const [persisted] = await Manga.sequelize.query('SELECT filepath, relativePath, libraryKey, coverPath FROM Mangas WHERE id = \'book-1\'')
  assert.equal(book.filepath, path.join(library, 'nested', 'book.cbz'))
  assert.equal(book.coverPath, path.join(storePath, 'cover', 'book.webp'))
  assert.deepEqual(persisted[0], {
    filepath: path.join(library, 'nested', 'book.cbz'), relativePath: 'nested/book.cbz', libraryKey: 'fixture', coverPath: 'cover/book.webp'
  })
  await Manga.sequelize.close()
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

test('source refresh links an untagged Manga and marks it tagged', async () => {
  const events = []
  const row = { id: 'book-1', metadataKey: null, url: null, status: 'non-tag', filepath: '/library/book.cbz', rating: null }
  const Manga = {
    findByPk: async () => ({ ...row }),
    update: async (values, options) => {
      events.push(['manga', values, options])
      Object.assign(row, values)
    }
  }
  const Metadata = {
    upsert: async (values, options) => events.push(['metadata', values, options])
  }
  const runtime = { libraryKey: 'fixture', paths: { libraryPath: '/library', storePath: '/data', tempPath: '/tmp', coverPath: '/data/cover', viewerPath: '/data/viewer', sevenZipPath: '/usr/bin/7zz' }, capabilities: { canMutateLibrary: true } }
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => Metadata, getSetting: () => ({ library: '/library' }), books: { invalidateTagCatalog: () => {}, getEffectiveBookById: async id => ({ ...row, id }) }, coordinator: { runMutation: (_name, task) => task() } })

  await app.operation('refresh-metadata', [{
    bookId: 'book-1',
    url: 'https://exhentai.org/g/3705598/dad8014f71/',
    metadata: { title: 'Fresh', rating: 4.5, tags: { artist: ['croriin'] } }
  }])

  assert.equal(events[0][0], 'metadata')
  assert.deepEqual(events[1][1], {
    metadataKey: 'exhentai:3705598:dad8014f71',
    url: 'https://exhentai.org/g/3705598/dad8014f71/',
    status: 'tagged',
    rating: 4.5
  })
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
  const rows = [{ id: 'book-1', hash: 'hash-1', filepath: path.join(library, 'stale.cbz'), relativePath: 'book.cbz', libraryKey: 'fixture' }]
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
  assert.deepEqual(destroyed, [{ where: { id: 'book-1' } }])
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
  const app = createLibraryApplication({ runtime, Manga, getMetadata: () => ({ findAll: async () => [] }), getSetting: () => ({ library: root, scanConcurrency: 1 }),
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

test('library scan derives canonical identity from a discovered filepath before cover generation', async t => {
  const fixture = await createScanFixture(t, 0, 1)
  await addScanBook(fixture, 'discovered-book')

  const books = await fixture.app.load({ scan: true, mode: 'deep' })

  assert.equal(books.length, 1)
  assert.equal(books[0].relativePath, 'discovered-book')
  assert.equal(books[0].libraryKey, 'fixture')
  await fs.promises.access(books[0].coverPath)
})

test('registered book repair resolves its canonical path despite a stale physical filepath', async t => {
  const fixture = await createScanFixture(t, 1, 1)
  const [book] = await fixture.app.load({ scan: true, mode: 'deep' })
  await fixture.Manga.sequelize.query('UPDATE Mangas SET filepath = :filepath WHERE id = :id', {
    replacements: { filepath: path.join(fixture.root, 'old-library', 'missing-book'), id: book.id }
  })

  const repaired = await fixture.app.patchBook({ bookId: book.id })

  assert.equal(repaired.filepath, path.join(fixture.paths.libraryPath, 'book-000'))
  assert.equal(repaired.relativePath, 'book-000')
  assert.equal(repaired.libraryKey, 'fixture')
  await fs.promises.access(repaired.coverPath)
  const [persisted] = await fixture.Manga.sequelize.query('SELECT coverPath FROM Mangas WHERE id = :id', {
    replacements: { id: book.id }
  })
  assert.equal(path.isAbsolute(persisted[0].coverPath), false)
  assert.ok(persisted[0].coverPath.startsWith('cover/'))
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

test('scan batches use one real SQLite transaction per configured round', async t => {
  for (const [count, scanConcurrency, commits] of [[26, 25, 2], [200, 1, 200], [200, 25, 8], [200, 50, 4]]) {
    await t.test(`${count} books, concurrency ${scanConcurrency}, ${commits} commits`, async t => {
      const fixture = await createScanFixture(t, count, scanConcurrency)
      const input = await getBookFilelist(fixture.paths.libraryPath)
      const inputPaths = new Set(input.map(file => path.resolve(file.filepath)))
      const preparationOrder = []
      const stat = fs.promises.stat.bind(fs.promises)
      t.mock.method(fs.promises, 'stat', async filepath => {
        if (inputPaths.has(path.resolve(filepath)) && !preparationOrder.includes(filepath)) preparationOrder.push(filepath)
        return stat(filepath)
      })
      let active = 0, peak = 0, transactionOpen = false
      const boundaryViolations = []
      const mkdtemp = fs.promises.mkdtemp.bind(fs.promises)
      const rm = fs.promises.rm.bind(fs.promises)
      t.mock.method(fs.promises, 'mkdtemp', async prefix => {
        if (prefix.startsWith(fixture.paths.tempPath)) {
          if (transactionOpen) boundaryViolations.push('cover preparation inside transaction')
          active += 1
          peak = Math.max(peak, active)
        }
        return mkdtemp(prefix)
      })
      t.mock.method(fs.promises, 'rm', async (target, options) => {
        await rm(target, options)
        if (target.startsWith(path.join(fixture.paths.tempPath, 'cover-'))) {
          if (transactionOpen) boundaryViolations.push('temporary cleanup inside transaction')
          active -= 1
        }
      })
      fixture.Manga.sequelize.addHook('afterQuery', (_options, query) => {
        if (/^BEGIN\b/i.test(query.sql)) {
          if (active) boundaryViolations.push('transaction started before preparations finished')
          transactionOpen = true
        }
        if (/^SELECT\b/i.test(query.sql) && transactionOpen) boundaryViolations.push('query during write transaction')
        if (/^COMMIT\b/i.test(query.sql)) transactionOpen = false
      })

      const books = await fixture.app.load({ scan: true, mode: 'deep' })

      const batchWrites = assertScanSql(fixture, count, commits)
      assert.deepEqual(batchWrites, Array.from({ length: commits }, (_value, index) => Math.min(scanConcurrency, count - index * scanConcurrency)))
      assert.equal(peak, Math.min(count, scanConcurrency))
      assert.equal(active, 0)
      assert.deepEqual(boundaryViolations, [])
      assert.deepEqual(fixture.writes.map(write => write.relativePath), preparationOrder.map(filepath => path.basename(filepath)))
      assert.equal(books.length, count)
      assert.equal(new Set(books.map(book => book.id)).size, count)
      assert.equal(fixture.logs.find(entry => entry.event === 'scan.finish').details.added, count)
      assert.ok(fixture.progress.some(value => value.phase === 'persisting'))
      assert.deepEqual(await fs.promises.readdir(fixture.paths.tempPath), [])
      for (const book of books) await fs.promises.access(book.coverPath)
      t.diagnostic(JSON.stringify({ books: count, scanConcurrency, writes: count, commits, batchWrites, peakPreparationConcurrency: peak, outsideTransactionWrites: 0 }))
    })
  }
})

test('scan batches preserve input order and wait for preparation, commit, and the outer transaction promise', async t => {
  const fixture = await createScanFixture(t, 4, 2)
  const input = (await getBookFilelist(fixture.paths.libraryPath)).map(file => file.filepath)
  const started = new Set()
  let releaseSlow, markFastPrepared, allowCommit, markReadyToCommit, allowOuter, markCommitted
  const slow = new Promise(resolve => { releaseSlow = resolve })
  const fastPrepared = new Promise(resolve => { markFastPrepared = resolve })
  const commitGate = new Promise(resolve => { allowCommit = resolve })
  const readyToCommit = new Promise(resolve => { markReadyToCommit = resolve })
  const outerGate = new Promise(resolve => { allowOuter = resolve })
  const committed = new Promise(resolve => { markCommitted = resolve })
  const stat = fs.promises.stat.bind(fs.promises)
  const rm = fs.promises.rm.bind(fs.promises)
  let slowUsed = false, prepared = 0, transactionCalls = 0
  t.mock.method(fs.promises, 'stat', async filepath => {
    if (input.includes(filepath)) started.add(filepath)
    if (input.includes(filepath) && !slowUsed) {
      slowUsed = true
      await slow
    }
    return stat(filepath)
  })
  t.mock.method(fs.promises, 'rm', async (target, options) => {
    await rm(target, options)
    if (target.startsWith(path.join(fixture.paths.tempPath, 'cover-'))) {
      prepared += 1
      if (prepared === 1) markFastPrepared()
    }
  })
  const transaction = fixture.Manga.sequelize.transaction.bind(fixture.Manga.sequelize)
  t.mock.method(fixture.Manga.sequelize, 'transaction', async callback => {
    transactionCalls += 1
    const first = transactionCalls === 1
    const result = await transaction(async tx => {
      const value = await callback(tx)
      if (first) {
        markReadyToCommit()
        await commitGate
      }
      return value
    })
    if (first) {
      markCommitted()
      await outerGate
    }
    return result
  })
  const scan = fixture.app.load({ scan: true, mode: 'deep' })
  try {
    await fastPrepared
    assert.equal(started.size, 2)
    assert.equal(transactionCalls, 0)
    releaseSlow()
    const reachedCommit = await Promise.race([readyToCommit.then(() => true), scan.then(() => false)])
    assert.equal(reachedCommit, true, 'scan must use the real transaction contract')
    assert.equal(prepared, 2)
    assert.equal(started.size, 2)
    assert.equal(fixture.sql.filter(query => /^COMMIT\b/i.test(query.statement)).length, 0)
    assert.equal(fixture.taskRegistry.snapshot().tasks[0].completed, 0)
    assert.deepEqual(fixture.progress.at(-1), { phase: 'persisting', completed: 0, total: 4 })
    allowCommit()
    await committed
    assert.equal(fixture.sql.filter(query => /^COMMIT\b/i.test(query.statement)).length, 1)
    assert.equal(fixture.taskRegistry.snapshot().tasks[0].completed, 0)
    assert.equal(fixture.progress.at(-1).completed, 0)
    assert.equal(started.size, 2)
    allowOuter()
    await scan
    assert.deepEqual(assertScanSql(fixture, 4, 2), [2, 2])
    assert.deepEqual(fixture.writes.map(write => write.relativePath), [...started].map(filepath => path.basename(filepath)))
    assert.deepEqual(fixture.taskRegistry.snapshot().tasks, [])
    assert.equal(fixture.progress.at(-1).completed, 4)
  } finally {
    releaseSlow()
    allowCommit()
    allowOuter()
    await scan
  }
})

test('scan batches avoid transactions for empty and unchanged rounds and retain quick/deep behavior', async t => {
  const empty = await createScanFixture(t, 0, 25)
  assert.deepEqual(await empty.app.load({ scan: true, mode: 'deep' }), [])
  assert.deepEqual(assertScanSql(empty, 0, 0), [])

  const fixture = await createScanFixture(t, 3, 2)
  await fixture.app.load({ scan: true, mode: 'deep' })
  assert.deepEqual(assertScanSql(fixture, 3, 2), [2, 1])
  const before = await fixture.Manga.findAll({ raw: true, order: [['id', 'ASC']] })
  for (const mode of ['quick', 'deep']) {
    fixture.sql.length = 0
    await fixture.app.load({ scan: true, mode })
    assert.deepEqual(assertScanSql(fixture, 0, 0), [])
    assert.deepEqual(await fixture.Manga.findAll({ raw: true, order: [['id', 'ASC']] }), before)
  }
  const changed = before[0]
  await fs.promises.writeFile(path.join(changed.filepath, '02.png'), fixture.image)
  const mtime = new Date(new Date(changed.mtime).getTime() + 60000)
  await fs.promises.utimes(changed.filepath, mtime, mtime)
  fixture.sql.length = 0
  await fixture.app.load({ scan: true, mode: 'quick' })
  assert.deepEqual(assertScanSql(fixture, 0, 0), [])
  fixture.sql.length = 0
  await fixture.app.load({ scan: true, mode: 'deep' })
  assert.deepEqual(assertScanSql(fixture, 1, 1), [1])
  const refreshed = await fixture.Manga.findByPk(changed.id, { raw: true })
  assert.equal(refreshed.pageCount, 2)
  assert.equal(refreshed.id, changed.id)
  fixture.sql.length = 0
  const rebuilt = await fixture.app.rebuild()
  assert.deepEqual(assertScanSql(fixture, 3, 2), [2, 1])
  assert.equal(rebuilt.length, 3)
  assert.ok(rebuilt.every(book => !before.some(previous => previous.id === book.id)))
})

test('scan batches settle mixed unchanged, write, and failed preparations while preserving moves', async t => {
  const fixture = await createScanFixture(t, 4, 3)
  await fixture.app.load({ scan: true, mode: 'deep' })
  const before = await fixture.Manga.findAll({ raw: true, order: [['relativePath', 'ASC']] })
  const [unchanged, changed, broken, moved] = before
  await fs.promises.writeFile(path.join(changed.filepath, '02.png'), fixture.image)
  await fs.promises.writeFile(path.join(broken.filepath, '01.png'), 'invalid image')
  for (const book of [changed, broken]) {
    const mtime = new Date(new Date(book.mtime).getTime() + 60000)
    await fs.promises.utimes(book.filepath, mtime, mtime)
  }
  const destination = path.join(fixture.paths.libraryPath, 'relocated', path.basename(moved.filepath))
  await fs.promises.mkdir(path.dirname(destination))
  await fs.promises.rename(moved.filepath, destination)
  await fs.promises.utimes(destination, new Date(moved.mtime), new Date(moved.mtime))
  const zip = new (require('adm-zip'))()
  zip.addFile('01.png', fixture.image)
  const addedPath = path.join(fixture.paths.libraryPath, 'new-book.zip')
  await fs.promises.writeFile(addedPath, zip.toBuffer())
  const input = await getBookFilelist(fixture.paths.libraryPath)
  const writePaths = new Set([changed.filepath, destination, addedPath].map(filepath => path.resolve(filepath)))
  const inputPaths = new Set(input.map(file => path.resolve(file.filepath)))
  const preparationOrder = []
  const stat = fs.promises.stat.bind(fs.promises)
  t.mock.method(fs.promises, 'stat', async filepath => {
    const normalized = path.resolve(filepath)
    if (inputPaths.has(normalized) && !preparationOrder.includes(normalized)) preparationOrder.push(normalized)
    return stat(filepath)
  })
  fixture.sql.length = 0
  fixture.logs.length = 0
  fixture.Manga.sequelize.addHook('afterQuery', async (_options, query) => {
    if (/^BEGIN\b/i.test(query.sql)) assert.deepEqual(await fs.promises.readdir(fixture.paths.tempPath), [])
  })

  await fixture.app.load({ scan: true, mode: 'deep' })

  let expectedCommits = 0
  for (let index = 0; index < preparationOrder.length; index += 3) {
    if (preparationOrder.slice(index, index + 3).some(filepath => writePaths.has(filepath))) expectedCommits += 1
  }
  assertScanSql(fixture, 3, expectedCommits)
  const after = await fixture.Manga.findAll({ raw: true })
  assert.equal(after.length, 5)
  const added = after.find(book => book.type === 'zip')
  assert.equal(added.pageCount, 1)
  await fs.promises.access(added.coverPath)
  assert.deepEqual(after.find(book => book.id === unchanged.id), unchanged)
  assert.deepEqual(after.find(book => book.id === broken.id), broken)
  assert.equal(after.find(book => book.id === changed.id).pageCount, 2)
  const movedAfter = after.find(book => book.id === moved.id)
  assert.equal(movedAfter.filepath, destination)
  assert.equal(movedAfter.relativePath, `relocated/${path.basename(moved.filepath)}`)
  for (const field of ['id', 'coverPath', 'metadataKey', 'status', 'mark', 'hiddenBook', 'readCount']) assert.deepEqual(movedAfter[field], moved[field])
  const finish = fixture.logs.find(entry => entry.event === 'scan.finish')
  assert.deepEqual(Object.fromEntries(['completed', 'added', 'updated', 'moved', 'removed', 'failed'].map(key => [key, finish.details[key]])),
    { completed: 5, added: 1, updated: 1, moved: 1, removed: 0, failed: 1 })
  assert.equal(fixture.logs.filter(entry => entry.event === 'scan.item_failed').length, 1)
  assert.deepEqual(await fs.promises.readdir(fixture.paths.tempPath), [])
  assert.deepEqual(fixture.taskRegistry.snapshot().tasks, [])
})

test('scan cancellation finishes the current round and keeps unscanned registrations', async t => {
  const fixture = await createScanFixture(t, 4, 2)
  await fixture.app.load({ scan: true, mode: 'deep' })
  const before = await fixture.Manga.findAll({ raw: true, order: [['relativePath', 'ASC']] })
  const stale = before.at(-1)
  await fs.promises.rm(stale.filepath, { recursive: true, force: true })
  fixture.collections[0].list = [stale.id]
  for (const book of before.slice(0, -1)) {
    await fs.promises.writeFile(path.join(book.filepath, '02.png'), fixture.image)
    const mtime = new Date(new Date(book.mtime).getTime() + 60000)
    await fs.promises.utimes(book.filepath, mtime, mtime)
  }
  fixture.logs.length = 0

  let cancelResult
  let sawNonCancellableCancellation = false
  fixture.taskRegistry.onChange(snapshot => {
    const task = snapshot.tasks[0]
    if (task?.status === 'cancelling' && task.cancellable === false) sawNonCancellableCancellation = true
  })
  const scanUpdate = fixture.Manga.update.bind(fixture.Manga)
  t.mock.method(fixture.Manga, 'update', async (...args) => {
    const result = await scanUpdate(...args)
    const task = fixture.taskRegistry.snapshot().tasks[0]
    if (task?.task === 'scan' && task.status === 'running' && !cancelResult) cancelResult = fixture.taskRegistry.requestCancel(task.operationId)
    return result
  })
  const books = await fixture.app.load({ scan: true, mode: 'deep' })

  assert.deepEqual(cancelResult, { status: 'cancelling' })
  assert.equal(sawNonCancellableCancellation, true)
  assert.equal(books.length, 4)
  assert.ok(fixture.logs.some(entry => entry.event === 'scan.cancelled'))
  assert.equal(fixture.logs.some(entry => entry.event === 'scan.finish'), false)
  assert.equal(fixture.taskRegistry.snapshot().tasks.length, 0)
  assert.ok((await fixture.Manga.findByPk(stale.id, { raw: true })))
  assert.equal(fixture.collections[0].list.includes(stale.id), true)
  assert.ok(fixture.logs.find(entry => entry.event === 'scan.cancelled').details.completed < 4)
})

test('batch patch cancellation finishes the current book and skips later books', async t => {
  const fixture = await createScanFixture(t, 2, 2)
  await fixture.app.load({ scan: true, mode: 'deep' })
  let cancelResult
  const patchUpdate = fixture.Manga.update.bind(fixture.Manga)
  t.mock.method(fixture.Manga, 'update', async (...args) => {
    const result = await patchUpdate(...args)
    const task = fixture.taskRegistry.snapshot().tasks[0]
    if (task?.task === 'patch-local-metadata' && task.status === 'running' && !cancelResult) cancelResult = fixture.taskRegistry.requestCancel(task.operationId)
    return result
  })
  const result = await fixture.app.patch()

  assert.deepEqual(cancelResult, { status: 'cancelling' })
  assert.equal(result.length, 2)
  assert.ok(fixture.logs.some(entry => entry.event === 'patch.cancelled'))
  assert.equal(fixture.taskRegistry.snapshot().tasks.length, 0)
})

test('rebuild cancellation before reset preserves the existing library and uses one task', async t => {
  const fixture = await createScanFixture(t, 2, 2)
  await fixture.app.load({ scan: true, mode: 'deep' })
  const before = await fixture.Manga.findAll({ raw: true })
  fixture.logs.length = 0
  let cancelResult
  fixture.taskRegistry.onChange(snapshot => {
    const task = snapshot.tasks[0]
    if (task?.task === 'rebuild' && task.status === 'running' && !cancelResult) cancelResult = fixture.taskRegistry.requestCancel(task.operationId)
  })

  const rebuilt = await fixture.app.rebuild()

  assert.deepEqual(cancelResult, { status: 'cancelling' })
  assert.equal(rebuilt.length, 2)
  assert.equal((await fixture.Manga.findAll({ raw: true })).length, before.length)
  assert.equal(fixture.logs.some(entry => entry.event === 'rebuild.start'), true)
  assert.equal(fixture.logs.some(entry => entry.event === 'rebuild.cancelled'), true)
  assert.equal(fixture.logs.some(entry => entry.event.startsWith('scan.')), false)
  assert.equal(new Set(fixture.logs.map(entry => entry.operationId)).size, 1)
  assert.equal(fixture.taskRegistry.snapshot().tasks.length, 0)
})

test('scan batches commit legal statements around real SQLite constraints and model validation failures', async t => {
  for (const failure of ['primary-key', 'not-null', 'model-validation']) {
    await t.test(failure, async t => {
      const fixture = await createScanFixture(t, 3, 25)
      let index = 0, firstId
      const attemptedPaths = [], errors = []
      fixture.Manga.addHook('beforeValidate', book => {
        index += 1
        attemptedPaths.push(book.relativePath)
        if (index === 1) firstId = book.id
        if (index === 2 && failure === 'primary-key') book.setDataValue('id', firstId)
        if (index === 2 && failure === 'model-validation') book.setDataValue('id', null)
      })
      fixture.Manga.addHook('beforeCreate', book => {
        // Create hooks run after model validation, so this reaches SQLite's NOT NULL constraint.
        if (index === 2 && failure === 'not-null') book.setDataValue('id', null)
      })
      const create = fixture.Manga.create.bind(fixture.Manga)
      t.mock.method(fixture.Manga, 'create', async (...args) => {
        try { return await create(...args) } catch (error) { errors.push(error); throw error }
      })
      const finishTask = t.mock.method(fixture.taskRegistry, 'finish')

      const books = await fixture.app.load({ scan: true, mode: 'deep' })

      assert.equal(errors.length, 1)
      assert.ok(errors[0] instanceof ValidationError)
      assert.equal(errors[0] instanceof UniqueConstraintError, failure !== 'model-validation')
      if (failure !== 'model-validation') assert.equal(errors[0].parent.code, 'SQLITE_CONSTRAINT')
      const attemptedInserts = failure === 'model-validation' ? 2 : 3
      assert.deepEqual(assertScanSql(fixture, attemptedInserts, 1), [attemptedInserts])
      assert.deepEqual(books.map(book => book.relativePath).sort(), [attemptedPaths[0], attemptedPaths[2]].sort())
      assert.equal(new Set(books.map(book => book.id)).size, 2)
      const finish = fixture.logs.find(entry => entry.event === 'scan.finish')
      for (const result of [finish.details, finishTask.mock.calls[0].result]) {
        assert.deepEqual(Object.fromEntries(['completed', 'added', 'updated', 'moved', 'removed', 'failed'].map(key => [key, result[key]])),
          { completed: 3, added: 2, updated: 0, moved: 0, removed: 0, failed: 1 })
      }
      assert.equal(fixture.logs.filter(entry => entry.event === 'scan.item_failed').length, 1)
      assert.equal(finishTask.mock.callCount(), 1)
      assert.deepEqual(fixture.taskRegistry.snapshot().tasks, [])
      assert.deepEqual(await fs.promises.readdir(fixture.paths.tempPath), [])
      for (const book of books) await fs.promises.access(book.coverPath)
      t.diagnostic(JSON.stringify({ failure, errorType: errors[0].name, sqliteCode: errors[0].parent?.code,
        attemptedInserts, persisted: books.length, commits: 1, rollbacks: 0, savepoints: 0 }))
    })
  }
})

test('scan batches roll back callback errors and report only earlier committed rounds', async t => {
  for (const failedRound of [1, 2]) {
    await t.test(`round ${failedRound} callback fails`, async t => {
      const fixture = await createScanFixture(t, 6, 2)
      await fixture.Manga.create({ id: 'stale', filepath: path.join(fixture.paths.libraryPath, 'missing-book'),
        relativePath: 'missing-book', libraryKey: 'fixture', type: 'folder' })
      fixture.collections[0].list.push('stale')
      fixture.sql.length = 0
      fixture.writes.length = 0
      let written = 0, prepared = 0
      const error = Object.assign(new Error('fixture callback failed'), { code: 'FIXTURE_CALLBACK_FAILED' })
      fixture.Manga.addHook('afterCreate', () => {
        written += 1
        if (written === failedRound * 2) throw error
      })
      const mkdtemp = fs.promises.mkdtemp.bind(fs.promises)
      t.mock.method(fs.promises, 'mkdtemp', async prefix => {
        if (prefix.startsWith(fixture.paths.tempPath)) prepared += 1
        return mkdtemp(prefix)
      })
      const finishTask = t.mock.method(fixture.taskRegistry, 'finish')

      await assert.rejects(fixture.app.load({ scan: true, mode: 'deep' }), value => value === error)

      const committed = (failedRound - 1) * 2
      const rows = await fixture.Manga.findAll({ raw: true })
      assert.equal(rows.length, committed + 1)
      assert.ok(rows.some(book => book.id === 'stale'))
      assert.deepEqual(rows.filter(book => book.id !== 'stale').map(book => book.relativePath).sort(),
        fixture.writes.slice(0, committed).map(book => book.relativePath).sort())
      assert.equal(prepared, failedRound * 2)
      assert.equal(fixture.sql.filter(query => /^BEGIN\b/i.test(query.statement)).length, failedRound)
      assert.equal(fixture.sql.filter(query => /^COMMIT\b/i.test(query.statement)).length, failedRound - 1)
      assert.equal(fixture.sql.filter(query => /^ROLLBACK\b/i.test(query.statement)).length, 1)
      assert.equal(fixture.sql.filter(query => /^(DELETE|SAVEPOINT)\b/i.test(query.statement)).length, 0)
      assert.deepEqual(fixture.collections[0].list, ['stale'])
      assert.deepEqual(fixture.changes, [])
      assert.equal(fixture.logs.filter(entry => entry.event === 'scan.finish').length, 0)
      assert.equal(fixture.logs.filter(entry => entry.event === 'scan.item_failed').length, 0)
      const failed = fixture.logs.filter(entry => entry.event === 'scan.failed')
      assert.equal(failed.length, 1)
      assert.equal(finishTask.mock.callCount(), 1)
      const terminal = finishTask.mock.calls[0].result
      assert.equal(terminal.status, 'failed')
      assert.equal(terminal.completed, committed)
      assert.deepEqual(fixture.taskRegistry.snapshot().tasks, [])
      assert.deepEqual(await fs.promises.readdir(fixture.paths.tempPath), [])
      const counts = { completed: committed, total: 6, added: committed, updated: 0, moved: 0, removed: 0, failed: 0 }
      for (const result of [failed[0].details, terminal]) {
        assert.equal(result.errorCode, error.code)
        assert.deepEqual(Object.fromEntries(Object.keys(counts).map(key => [key, result[key]])), counts)
      }
      t.diagnostic(JSON.stringify({ failure: 'callback', failedRound, persistedNew: committed,
        commits: failedRound - 1, rollbacks: 1, prepared, staleRetained: true, nextRoundStarted: false }))
    })
  }
})

test('scan batches expose queryInterface COMMIT failure and the actual SQLite dependency cleanup', async t => {
  const fixture = await createScanFixture(t, 6, 2)
  await fixture.Manga.create({ id: 'stale', filepath: path.join(fixture.paths.libraryPath, 'missing-book'),
    relativePath: 'missing-book', libraryKey: 'fixture', type: 'folder' })
  fixture.collections[0].list.push('stale')
  fixture.sql.length = 0
  fixture.writes.length = 0
  const manager = fixture.Manga.sequelize.connectionManager
  const destroyConnection = t.mock.method(manager, 'destroyConnection')
  const queryInterface = fixture.Manga.sequelize.getQueryInterface()
  const commitTransaction = queryInterface.commitTransaction.bind(queryInterface)
  const error = Object.assign(new Error('fixture commit failed'), { code: 'FIXTURE_COMMIT_FAILED' })
  let calls = 0, failedTransaction, prepared = 0
  t.mock.method(queryInterface, 'commitTransaction', async (transaction, options) => {
    calls += 1
    if (calls === 2) {
      failedTransaction = transaction
      throw error
    }
    return commitTransaction(transaction, options)
  })
  const mkdtemp = fs.promises.mkdtemp.bind(fs.promises)
  t.mock.method(fs.promises, 'mkdtemp', async prefix => {
    if (prefix.startsWith(fixture.paths.tempPath)) prepared += 1
    return mkdtemp(prefix)
  })
  const finishTask = t.mock.method(fixture.taskRegistry, 'finish')
  try {
    await assert.rejects(fixture.app.load({ scan: true, mode: 'deep' }), value => value === error)

    assert.equal(calls, 2)
    assert.equal(destroyConnection.mock.callCount(), 1)
    assert.equal(destroyConnection.mock.calls[0].arguments[0], failedTransaction.connection)
    assert.equal(failedTransaction.finished, 'commit')
    assert.equal(failedTransaction.connection.uuid, undefined)
    // This SQLite dialect uses its own connection map, outside the generic pool.
    assert.equal(manager.connections[failedTransaction.id], failedTransaction.connection)
    const pending = await new Promise((resolve, reject) => {
      failedTransaction.connection.get('SELECT COUNT(*) AS count FROM Mangas', (error, row) => error ? reject(error) : resolve(row.count))
    })
    assert.equal(pending, 5)
    const persisted = await fixture.Manga.findAll({ raw: true })
    assert.equal(persisted.length, 3)
    assert.ok(persisted.some(book => book.id === 'stale'))
    assert.equal(prepared, 4)
    assert.equal(fixture.sql.filter(query => /^BEGIN\b/i.test(query.statement)).length, 2)
    assert.equal(fixture.sql.filter(query => /^COMMIT\b/i.test(query.statement)).length, 1)
    assert.equal(fixture.sql.filter(query => /^(ROLLBACK|DELETE|SAVEPOINT)\b/i.test(query.statement)).length, 0)
    assert.equal(fixture.logs.filter(entry => entry.event === 'scan.finish').length, 0)
    assert.equal(fixture.logs.filter(entry => entry.event === 'scan.item_failed').length, 0)
    const failed = fixture.logs.filter(entry => entry.event === 'scan.failed')
    assert.equal(failed.length, 1)
    assert.equal(finishTask.mock.callCount(), 1)
    assert.equal(finishTask.mock.calls[0].result.status, 'failed')
    assert.deepEqual(fixture.taskRegistry.snapshot().tasks, [])
    assert.deepEqual(fixture.collections[0].list, ['stale'])
    assert.deepEqual(fixture.changes, [])
    assert.deepEqual(await fs.promises.readdir(fixture.paths.tempPath), [])
    const counts = { completed: 2, total: 6, added: 2, updated: 0, moved: 0, removed: 0, failed: 0 }
    for (const result of [failed[0].details, finishTask.mock.calls[0].result]) {
      assert.equal(result.errorCode, error.code)
      assert.deepEqual(Object.fromEntries(Object.keys(counts).map(key => [key, result[key]])), counts)
    }
    t.diagnostic(JSON.stringify({ failure: 'commit', commitCalls: calls, actualCommits: 1,
      rollbacks: 0, persistedNew: 2, prepared, destroyConnectionCalls: 1,
      sqliteConnectionStillOpenAfterForceCleanup: true, pendingRowsOnFailedConnection: pending }))
  } finally {
    // Close the fault-injected SQLite connection and release its uncommitted writes.
    if (failedTransaction) {
      await new Promise((resolve, reject) => failedTransaction.connection.close(error => error ? reject(error) : resolve()))
      delete manager.connections[failedTransaction.id]
    }
  }
  assert.equal(await fixture.Manga.count(), 3)
  assert.deepEqual(Object.keys(manager.connections), ['default'])
})

test('scan batches preserve existing associations, edits, reading state, and covers through item failures', async t => {
  const fixture = await createScanFixture(t, 4, 25)
  await fixture.app.load({ scan: true, mode: 'deep' })
  const seed = await fixture.Manga.findAll({ raw: true, order: [['relativePath', 'ASC']] })
  for (const [index, book] of seed.entries()) {
    await fixture.app.saveBook({ id: book.id, url: `https://exhentai.org/g/${index + 1}/abcdef/`,
      title: `Edited title ${index}`, title_jpn: `編集 ${index}`, tags: { artist: [`fixture-${index}`] },
      filecount: 100 + index, posted: 1700000000 + index, filesize: 900000 + index, category: 'Manga',
      rating: index, status: 'tagged', mark: true, hiddenBook: true, readCount: 30 + index })
    fixture.collections[0].list.push(book.id)
  }
  const before = await fixture.Manga.findAll({ raw: true, order: [['relativePath', 'ASC']] })
  const metadataBefore = await fixture.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] })
  const effectiveBefore = await fixture.app.load()
  const [readFailure, writeFailure, moved, updated] = before
  await fs.promises.writeFile(path.join(readFailure.filepath, '01.png'), 'invalid image')
  for (const book of [writeFailure, updated]) await fs.promises.writeFile(path.join(book.filepath, '02.png'), fixture.image)
  for (const book of [readFailure, writeFailure, updated]) {
    const mtime = new Date(new Date(book.mtime).getTime() + 60000)
    await fs.promises.utimes(book.filepath, mtime, mtime)
  }
  const destination = path.join(fixture.paths.libraryPath, 'relocated', path.basename(moved.filepath))
  await fs.promises.mkdir(path.dirname(destination))
  await fs.promises.rename(moved.filepath, destination)
  await fs.promises.utimes(destination, new Date(moved.mtime), new Date(moved.mtime))
  await addScanBook(fixture, 'new-book')
  fixture.Manga.addHook('beforeBulkUpdate', options => {
    if (options.where.id === writeFailure.id) {
      options.attributes.id = updated.id
      options.fields.push('id')
    }
  })
  const update = fixture.Manga.update.bind(fixture.Manga)
  const errors = []
  t.mock.method(fixture.Manga, 'update', async (...args) => {
    try { return await update(...args) } catch (error) { errors.push(error); throw error }
  })
  fixture.sql.length = 0
  fixture.logs.length = 0
  const finishTask = t.mock.method(fixture.taskRegistry, 'finish')

  const effectiveAfter = await fixture.app.load({ scan: true, mode: 'deep' })

  assertScanSql(fixture, 4, 1)
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof UniqueConstraintError)
  const after = await fixture.Manga.findAll({ raw: true })
  assert.equal(after.length, 5)
  assert.equal(new Set(after.map(book => book.id)).size, 5)
  const preserved = ['id', 'metadataKey', 'title', 'title_jpn', 'tags', 'filecount', 'posted', 'filesize',
    'category', 'rating', 'url', 'status', 'date', 'mark', 'hiddenBook', 'readCount', 'createdAt']
  for (const previous of before) {
    const current = after.find(book => book.id === previous.id)
    for (const field of preserved) assert.deepEqual(current[field], previous[field], field)
    await fs.promises.access(current.coverPath)
    if (current.coverPath !== previous.coverPath) await assert.rejects(fs.promises.access(previous.coverPath), { code: 'ENOENT' })
  }
  for (const previous of effectiveBefore) {
    const current = effectiveAfter.find(book => book.id === previous.id)
    for (const field of preserved) assert.deepEqual(current[field], previous[field], field)
  }
  assert.deepEqual(after.find(book => book.id === readFailure.id), readFailure)
  assert.deepEqual(after.find(book => book.id === writeFailure.id), writeFailure)
  assert.equal(after.find(book => book.id === moved.id).coverPath, moved.coverPath)
  assert.equal(after.find(book => book.id === moved.id).filepath, destination)
  assert.equal(after.find(book => book.id === updated.id).pageCount, 2)
  assert.notEqual(after.find(book => book.id === updated.id).coverPath, updated.coverPath)
  assert.deepEqual(await fixture.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] }), metadataBefore)
  assert.deepEqual(fixture.collections[0].list, before.map(book => book.id))
  const finish = fixture.logs.find(entry => entry.event === 'scan.finish')
  for (const result of [finish.details, finishTask.mock.calls[0].result]) {
    assert.deepEqual(Object.fromEntries(['completed', 'added', 'updated', 'moved', 'removed', 'failed'].map(key => [key, result[key]])),
      { completed: 5, added: 1, updated: 1, moved: 1, removed: 0, failed: 2 })
  }
  assert.equal(fixture.logs.filter(entry => entry.event === 'scan.item_failed').length, 2)
  assert.deepEqual(await fs.promises.readdir(fixture.paths.tempPath), [])
  assert.deepEqual(fixture.taskRegistry.snapshot().tasks, [])
  t.diagnostic(JSON.stringify({ failure: 'read and update constraint', persistedNew: 1, updated: 1, moved: 1,
    failed: 2, preservedExisting: 4, preservedMetadata: metadataBefore.length, commits: 1, temporaryDirectories: 0 }))
})

test('scan prefetches ehviewer and nhentai source identities and matches existing Metadata', async t => {
  const fixture = await createScanFixture(t, 0, 4)
  const ehviewerHit = await addScanBook(fixture, 'ehviewer-hit')
  const ehviewerMiss = await addScanBook(fixture, 'ehviewer-miss')
  const namespaceCandidate = await addScanBook(fixture, 'ehviewer-namespace')
  await addScanBook(fixture, 'nhentai-987654')
  await fs.promises.writeFile(path.join(ehviewerHit, '.ehviewer'), 'VERSION2\nFixture hit\n12345\nAbCdEf\n')
  await fs.promises.writeFile(path.join(ehviewerMiss, '.ehviewer'), 'VERSION2\nFixture miss\n54321\nGhIjKl\n')
  await fs.promises.writeFile(path.join(namespaceCandidate, '.ehviewer'), 'VERSION2\nFixture namespace\n777\nToken\n')
  await fixture.Metadata.bulkCreate([
    { sourceKey: 'exhentai:12345:abcdef', title: 'Existing ExHentai', tags: { artist: ['fixture'] } },
    { sourceKey: 'ehentai:12345:abcdef', title: 'Existing E-Hentai', tags: { artist: ['fixture'] } },
    { sourceKey: 'nhentai:987654', title: 'Existing nHentai', tags: { parody: ['fixture'] } },
    { sourceKey: 'ehentai:777:token', title: 'Different namespace', tags: { character: ['fixture'] } }
  ])
  const metadataBefore = await fixture.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] })
  const findAll = fixture.Metadata.findAll.bind(fixture.Metadata)
  const metadataFindAllCalls = []
  t.mock.method(fixture.Metadata, 'findAll', async (...args) => {
    metadataFindAllCalls.push(args[0])
    return findAll(...args)
  })
  fixture.sql.length = 0

  await fixture.app.load({ scan: true, mode: 'deep' })

  assert.deepEqual(metadataFindAllCalls.filter(options => options?.attributes?.length === 1 && options.attributes[0] === 'sourceKey'), [
    { attributes: ['sourceKey'], raw: true }
  ])
  assert.deepEqual(assertScanSql(fixture, 4, 1), [4])
  const books = await fixture.Manga.findAll({ raw: true })
  const byRelativePath = new Map(books.map(book => [book.relativePath, book]))
  assert.deepEqual({ url: byRelativePath.get('ehviewer-hit').url,
    metadataKey: byRelativePath.get('ehviewer-hit').metadataKey, status: byRelativePath.get('ehviewer-hit').status },
  { url: 'https://exhentai.org/g/12345/AbCdEf/', metadataKey: 'exhentai:12345:abcdef', status: 'tagged' })
  assert.deepEqual({ url: byRelativePath.get('ehviewer-miss').url,
    metadataKey: byRelativePath.get('ehviewer-miss').metadataKey, status: byRelativePath.get('ehviewer-miss').status },
  { url: 'https://exhentai.org/g/54321/GhIjKl/', metadataKey: null, status: 'non-tag' })
  assert.deepEqual({ url: byRelativePath.get('nhentai-987654').url,
    metadataKey: byRelativePath.get('nhentai-987654').metadataKey, status: byRelativePath.get('nhentai-987654').status },
  { url: 'https://nhentai.net/g/987654/', metadataKey: 'nhentai:987654', status: 'tagged' })
  assert.deepEqual({ url: byRelativePath.get('ehviewer-namespace').url,
    metadataKey: byRelativePath.get('ehviewer-namespace').metadataKey, status: byRelativePath.get('ehviewer-namespace').status },
  { url: 'https://e-hentai.org/g/777/Token/', metadataKey: 'ehentai:777:token', status: 'tagged' })
  assert.deepEqual(await findAll({ raw: true, order: [['sourceKey', 'ASC']] }), metadataBefore)
})

test('deep scan refreshes an existing URL-only non-tag source association', async t => {
  const fixture = await createScanFixture(t, 0, 1)
  const bookPath = await addScanBook(fixture, 'ehviewer-existing-url')
  await fs.promises.writeFile(path.join(bookPath, '.ehviewer'), 'VERSION2\nFixture\n777\nToken\n')

  await fixture.app.load({ scan: true, mode: 'deep' })
  const before = (await fixture.Manga.findAll({ raw: true }))[0]
  assert.deepEqual({ url: before.url, metadataKey: before.metadataKey, status: before.status },
    { url: 'https://exhentai.org/g/777/Token/', metadataKey: null, status: 'non-tag' })

  fixture.sql.length = 0
  await fixture.app.load({ scan: true, mode: 'deep' })
  assert.deepEqual(assertScanSql(fixture, 0, 0), [])

  await fixture.Metadata.create({ sourceKey: 'ehentai:777:token', title: 'Existing E-Hentai metadata' })
  fixture.sql.length = 0

  await fixture.app.load({ scan: true, mode: 'deep' })

  assert.deepEqual(assertScanSql(fixture, 1, 1), [1])
  const after = (await fixture.Manga.findAll({ raw: true }))[0]
  assert.deepEqual({ url: after.url, metadataKey: after.metadataKey, status: after.status },
    { url: 'https://e-hentai.org/g/777/Token/', metadataKey: 'ehentai:777:token', status: 'tagged' })
})

test('bound source marker repair survives an ordinary deep scan without changing saved bindings or Metadata', async t => {
  const { executeApprovedActions } = require('../modules/audit/action_executor.js')
  const { getBookFileSnapshot } = require('../modules/audit/ehviewer_repair.js')
  const { inspectBookHealth } = require('../modules/audit/archive_inspector.js')
  for (const format of ['folder', 'zip', 'cbz']) {
    for (const provider of ['nhentai', 'ehentai']) {
      await t.test(`${provider} ${format}`, async t => {
        const fixture = await createScanFixture(t, 0, 1)
        const nhentai = provider === 'nhentai'
        const originalName = nhentai ? '.ehviewer' : 'meta.json'
        const originalContent = nhentai ? 'VERSION2\n00000000\n123456\nabcdef1234\n1\n-1\n-1\n1\n' : '{"id":582321,"title":"keep original"}\n'
        const filepath = format === 'folder'
          ? await addScanBook(fixture, 'bound-book')
          : await addScanZipBook(fixture, 'bound-book', { [originalName]: originalContent }, format)
        if (format === 'folder') await fs.promises.writeFile(path.join(filepath, originalName), originalContent)
        await fixture.app.load({ scan: true, mode: 'deep' })
        const book = (await fixture.Manga.findAll({ raw: true }))[0]
        const binding = {
          metadataKey: nhentai ? 'nhentai:582321' : 'ehentai:123456:abcdef1234',
          url: nhentai ? 'https://exhentai.org/g/123456/abcdef1234/' : 'https://nhentai.net/g/582321/',
          status: 'tagged'
        }
        await fixture.Metadata.bulkCreate([
          { sourceKey: 'nhentai:582321', title: 'Saved NH metadata', url: 'https://nhentai.net/g/582321/', tags: { artist: ['nh'] } },
          { sourceKey: 'ehentai:123456:abcdef1234', title: 'Saved EH metadata', url: 'https://e-hentai.org/g/123456/abcdef1234/', tags: { artist: ['eh'] } },
          { sourceKey: 'exhentai:123456:abcdef1234', title: 'Old EX metadata' }
        ])
        await fixture.Manga.update(binding, { where: { id: book.id } })
        const metadataBefore = await fixture.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] })
        const snapshot = await getBookFileSnapshot({ filepath, type: book.type })
        const action = {
          type: nhentai ? 'repair-nhentai-meta' : 'repair-ehviewer',
          repairKind: nhentai ? 'nhentai-meta-sync-from-current-source' : 'ehviewer-create-from-current-source',
          bookId: book.id, filepath, bookType: book.type, currentUrl: binding.url,
          expectedSize: snapshot.bundleSize, expectedMtimeMs: snapshot.mtimeMs,
          entryPath: nhentai ? 'meta.json' : '.ehviewer', targetExists: false,
          identity: nhentai ? { id: '582321' } : { gid: '123456', token: 'abcdef1234' }, pages: 1
        }
        const reportId = 'anomaly:bound-marker-scan'
        const executionDir = path.join(fixture.root, 'audit', 'executions', 'bound-marker-scan')
        await fs.promises.mkdir(executionDir, { recursive: true })
        const result = await executeApprovedActions({
          taskType: 'anomaly', anomalyReport: { reportId, executable: true, anomalies: [{ id: 'marker', action }] },
          anomalyReview: { reportId, actionIds: ['marker'] }, executionId: 'bound-marker-scan', executionDir,
          auditStorePath: path.join(fixture.root, 'audit'), library: fixture.paths.libraryPath,
          Manga: fixture.Manga, Metadata: fixture.Metadata,
          databasePath: path.join(fixture.paths.storePath, 'database.sqlite'), metadataPath: path.join(fixture.paths.storePath, 'metadata.sqlite'),
          collectionList: [], rendererState: {},
          verifyRepairAction: async () => { throw new Error('FILE_REPAIR_MUST_NOT_USE_NETWORK') }
        })
        assert.equal(result.repairedCount, 1)
        const repaired = await fixture.Manga.findByPk(book.id, { raw: true })
        assert.deepEqual({ metadataKey: repaired.metadataKey, url: repaired.url, status: repaired.status }, binding)
        await fixture.app.load({ scan: true, mode: 'deep' })
        const scanned = await fixture.Manga.findByPk(book.id, { raw: true })
        assert.deepEqual({ metadataKey: scanned.metadataKey, url: scanned.url, status: scanned.status }, binding)
        assert.deepEqual(await fixture.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] }), metadataBefore)
        const health = await inspectBookHealth({ filepath, type: book.type })
        assert.equal(health.metaJson.status, 'parsed')
        assert.equal(health.metaJson.id, '582321')
        assert.equal(health.ehviewer.status, 'parsed')
        assert.equal(health.ehviewer.gid, '123456')
        assert.equal(health.ehviewer.token, 'abcdef1234')
        const originalAfter = format === 'folder' ? await fs.promises.readFile(path.join(filepath, originalName), 'utf8')
          : new AdmZip(filepath).getEntry(originalName).getData().toString('utf8')
        assert.equal(originalAfter, originalContent)
      })
    }
  }
})

test('scan uses root nhentai meta.json as source identity', async t => {
  const fixture = await createScanFixture(t, 0, 3)
  const hitPath = await addScanZipBook(fixture, 'nhentai-meta-hit', { 'meta.json': JSON.stringify({ id: 547214 }) }, 'cbz')
  const missPath = await addScanZipBook(fixture, 'nhentai-meta-miss', { 'meta.json': JSON.stringify({ id: 999999 }) })
  const exPath = await addScanZipBook(fixture, 'nhentai-meta-with-ehviewer', {
    'meta.json': JSON.stringify({ id: 111111 }),
    '.ehviewer': 'VERSION2\nFixture\n12345\nAbCdEf\n'
  })
  await fixture.Metadata.create({ sourceKey: 'nhentai:547214', title: 'Existing nHentai metadata' })
  const metadataBefore = await fixture.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] })
  fixture.sql.length = 0

  await fixture.app.load({ scan: true, mode: 'deep' })

  assert.deepEqual(assertScanSql(fixture, 3, 1), [3])
  const books = await fixture.Manga.findAll({ raw: true })
  const byFilename = new Map(books.map(book => [path.basename(book.filepath), book]))
  assert.deepEqual({ url: byFilename.get(path.basename(hitPath)).url,
    metadataKey: byFilename.get(path.basename(hitPath)).metadataKey, status: byFilename.get(path.basename(hitPath)).status },
  { url: 'https://nhentai.net/g/547214/', metadataKey: 'nhentai:547214', status: 'tagged' })
  assert.deepEqual({ url: byFilename.get(path.basename(missPath)).url,
    metadataKey: byFilename.get(path.basename(missPath)).metadataKey, status: byFilename.get(path.basename(missPath)).status },
  { url: 'https://nhentai.net/g/999999/', metadataKey: null, status: 'non-tag' })
  assert.deepEqual({ url: byFilename.get(path.basename(exPath)).url,
    metadataKey: byFilename.get(path.basename(exPath)).metadataKey, status: byFilename.get(path.basename(exPath)).status },
  { url: 'https://exhentai.org/g/12345/AbCdEf/', metadataKey: null, status: 'non-tag' })
  assert.deepEqual(await fixture.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] }), metadataBefore)
})

test('scan falls back to NH metadata for new ZIP and CBZ books after EX/EH miss', async t => {
  for (const extension of ['zip', 'cbz']) await t.test(extension, async t => {
    const fixture = await createScanFixture(t, 0, 1)
    const filepath = await addScanZipBook(fixture, 'dual-source', {
      '.ehviewer': 'VERSION2\n00000000\n3298355\n58a7236056\n',
      'meta.json': JSON.stringify({ id: 603448 })
    }, extension)
    const archiveBefore = await fs.promises.readFile(filepath)
    await fixture.Metadata.create({ sourceKey: 'nhentai:603448', title: 'Saved NH title' })
    const metadataBefore = await fixture.Metadata.findAll({ raw: true })
    const findAll = t.mock.method(fixture.Metadata, 'findAll')
    fixture.sql.length = 0

    const books = await fixture.app.load({ scan: true, mode: 'deep' })

    const saved = (await fixture.Manga.findAll({ raw: true }))[0]
    assert.deepEqual({ url: saved.url, metadataKey: saved.metadataKey, status: saved.status },
      { url: 'https://nhentai.net/g/603448/', metadataKey: 'nhentai:603448', status: 'tagged' })
    assert.equal(books.find(book => book.id === saved.id).title, 'Saved NH title')
    assert.equal(findAll.mock.calls.filter(call => call.arguments[0]?.attributes?.length === 1 &&
      call.arguments[0].attributes[0] === 'sourceKey').length, 1)
    assert.deepEqual(assertScanSql(fixture, 1, 1), [1])
    assert.deepEqual(await fixture.Metadata.findAll({ raw: true }), metadataBefore)
    assert.deepEqual(await fs.promises.readFile(filepath), archiveBefore)
  })
})

test('scan falls back to NH metadata for unchanged URL-only non-tag records in deep mode', async t => {
  const fixture = await createScanFixture(t, 0, 1)
  const filepath = await addScanZipBook(fixture, 'dual-source-existing', {
    '.ehviewer': 'VERSION2\n00000000\n3298355\n58a7236056\n',
    'meta.json': JSON.stringify({ id: 603448 })
  })
  await fixture.Metadata.create({ sourceKey: 'nhentai:603448', title: 'Persistent NH title' })
  await fixture.app.load({ scan: true, mode: 'deep' })
  const before = (await fixture.Manga.findAll({ raw: true }))[0]
  const archiveBefore = await fs.promises.readFile(filepath)
  const metadataBefore = await fixture.Metadata.findAll({ raw: true })
  const oldSource = { url: 'https://exhentai.org/g/3298355/58a7236056/', metadataKey: null, status: 'non-tag' }
  await fixture.Manga.update(oldSource, { where: { id: before.id } })
  fixture.sql.length = 0

  await fixture.app.load({ scan: true, mode: 'quick' })
  assert.deepEqual(assertScanSql(fixture, 0, 0), [])
  const quick = await fixture.Manga.findByPk(before.id, { raw: true })
  assert.deepEqual({ url: quick.url, metadataKey: quick.metadataKey, status: quick.status }, oldSource)
  fixture.sql.length = 0

  await fixture.app.load({ scan: true, mode: 'deep' })

  const after = await fixture.Manga.findByPk(before.id, { raw: true })
  assert.deepEqual({ url: after.url, metadataKey: after.metadataKey, status: after.status },
    { url: 'https://nhentai.net/g/603448/', metadataKey: 'nhentai:603448', status: 'tagged' })
  assert.deepEqual(assertScanSql(fixture, 1, 1), [1])
  for (const field of ['id', 'mtime', 'bundleSize', 'coverPath', 'pageCount']) assert.equal(after[field], before[field])
  const reloaded = await fixture.app.load({ scan: false })
  assert.equal(reloaded.find(book => book.id === before.id).title, 'Persistent NH title')
  fixture.sql.length = 0
  await fixture.app.load({ scan: true, mode: 'deep' })
  assert.deepEqual(assertScanSql(fixture, 0, 0), [])
  assert.deepEqual(await fixture.Metadata.findAll({ raw: true }), metadataBefore)
  assert.deepEqual(await fs.promises.readFile(filepath), archiveBefore)
})

test('scan preserves EX/EH priority and unmatched URLs when NH files coexist', async t => {
  for (const { name, keys, meta, url, metadataKey } of [
    { name: 'EX before EH and NH', keys: ['exhentai:12345:abcdef', 'ehentai:12345:abcdef', 'nhentai:603448'],
      meta: '{"id":603448}', url: 'https://exhentai.org/g/12345/AbCdEf/', metadataKey: 'exhentai:12345:abcdef' },
    { name: 'EH before NH', keys: ['ehentai:12345:abcdef', 'nhentai:603448'],
      meta: '{"id":603448}', url: 'https://e-hentai.org/g/12345/AbCdEf/', metadataKey: 'ehentai:12345:abcdef' },
    { name: 'all candidates miss', keys: [], meta: '{"id":603448}' },
    { name: 'invalid NH JSON', keys: ['nhentai:603448'], meta: '{broken' },
    { name: 'invalid NH ID', keys: ['nhentai:603448'], meta: '{"id":-1}' },
    { name: 'missing NH file', keys: ['nhentai:603448'] }
  ]) await t.test(name, async t => {
    const fixture = await createScanFixture(t, 0, 1)
    const filepath = await addScanZipBook(fixture, 'source-priority', {
      '.ehviewer': 'VERSION2\n00000000\n12345\nAbCdEf\n',
      ...(meta === undefined ? {} : { 'meta.json': meta })
    })
    await fixture.Metadata.bulkCreate(keys.map(sourceKey => ({ sourceKey, title: sourceKey })))
    await fixture.app.load({ scan: true, mode: 'deep' })
    const book = (await fixture.Manga.findAll({ raw: true }))[0]
    assert.deepEqual({ url: book.url, metadataKey: book.metadataKey, status: book.status },
      { url: url || 'https://exhentai.org/g/12345/AbCdEf/', metadataKey: metadataKey || null,
        status: metadataKey ? 'tagged' : 'non-tag' })
    assert.equal(book.filepath, filepath)
    assert.equal(fixture.logs.filter(entry => entry.event === 'scan.item_failed').length, 0)
  })
})

test('scan falls back after ehviewer read errors and leaves invalid or absent sources untagged', async t => {
  const fixture = await createScanFixture(t, 0, 3)
  const fallback = await addScanBook(fixture, 'nhentai-24680')
  const invalid = await addScanBook(fixture, 'invalid-source')
  await addScanBook(fixture, 'plain-book')
  const fallbackEhviewer = path.join(fallback, '.ehviewer')
  await fs.promises.writeFile(fallbackEhviewer, 'VERSION2\nFixture fallback\n24680\nAbCdEf\n')
  await fs.promises.writeFile(path.join(invalid, '.ehviewer'), 'VERSION2\nFixture invalid\nnot-a-gid\nnot-a-token\n')
  await fixture.Metadata.create({ sourceKey: 'nhentai:24680', title: 'Fallback metadata' })
  const readFile = fs.promises.readFile.bind(fs.promises)
  t.mock.method(fs.promises, 'readFile', async filepath => {
    if (path.resolve(String(filepath)) === path.resolve(fallbackEhviewer)) {
      throw Object.assign(new Error('EHVIEWER_READ_FAILED'), { code: 'EIO' })
    }
    return readFile(filepath)
  })
  fixture.sql.length = 0

  await fixture.app.load({ scan: true, mode: 'deep' })

  assert.deepEqual(assertScanSql(fixture, 3, 1), [3])
  const books = await fixture.Manga.findAll({ raw: true })
  const byRelativePath = new Map(books.map(book => [book.relativePath, book]))
  assert.deepEqual({ url: byRelativePath.get('nhentai-24680').url,
    metadataKey: byRelativePath.get('nhentai-24680').metadataKey, status: byRelativePath.get('nhentai-24680').status },
  { url: 'https://nhentai.net/g/24680/', metadataKey: 'nhentai:24680', status: 'tagged' })
  for (const relativePath of ['invalid-source', 'plain-book']) {
    assert.deepEqual({ url: byRelativePath.get(relativePath).url,
      metadataKey: byRelativePath.get(relativePath).metadataKey, status: byRelativePath.get(relativePath).status },
    { url: null, metadataKey: null, status: 'non-tag' })
  }
})

test('scan does not probe ehviewer metadata again for an unchanged old record', async t => {
  const fixture = await createScanFixture(t, 1, 1)
  await fixture.app.load({ scan: true, mode: 'deep' })
  const book = (await fixture.Manga.findAll({ raw: true }))[0]
  const ehviewerPath = path.join(book.filepath, '.ehviewer')
  await fs.promises.writeFile(ehviewerPath, 'VERSION2\nFixture\n12345\nAbCdEf\n')
  const changedTime = new Date(new Date(book.mtime).getTime() + 60000)
  await fs.promises.utimes(book.filepath, changedTime, changedTime)
  const readFile = fs.promises.readFile.bind(fs.promises)
  let ehviewerReads = 0
  t.mock.method(fs.promises, 'readFile', async filepath => {
    if (path.resolve(String(filepath)) === path.resolve(ehviewerPath)) ehviewerReads += 1
    return readFile(filepath)
  })
  await fixture.app.load({ scan: true, mode: 'quick' })
  assert.equal(ehviewerReads, 0)
  await fixture.Metadata.create({ sourceKey: 'exhentai:12345:abcdef' })

  await fixture.app.load({ scan: true, mode: 'deep' })
  assert.equal(ehviewerReads, 1)
  await fixture.app.load({ scan: true, mode: 'deep' })
  assert.equal(ehviewerReads, 1)
})

test('scan preserves partial existing source associations while prefetching new source identities', async t => {
  const fixture = await createScanFixture(t, 3, 3)
  const initialPath = path.join(fixture.paths.libraryPath, 'book-000', '.ehviewer')
  await fs.promises.writeFile(initialPath, 'VERSION2\nFixture\n12345\nAbCdEf\n')
  await fixture.Metadata.create({ sourceKey: 'exhentai:12345:abcdef' })
  await fixture.app.load({ scan: true, mode: 'deep' })
  const initial = await fixture.Manga.findAll({ raw: true })
  const partialUrl = initial.find(book => book.relativePath === 'book-001')
  const partialKey = initial.find(book => book.relativePath === 'book-002')
  await fixture.Manga.update({ url: 'https://exhentai.org/g/7/oldtoken/', metadataKey: null, status: 'tagged' }, { where: { id: partialUrl.id } })
  await fixture.Manga.update({ url: null, metadataKey: 'exhentai:8:oldtoken', status: 'tagged' }, { where: { id: partialKey.id } })
  await fs.promises.writeFile(path.join(partialUrl.filepath, '.ehviewer'), 'VERSION2\nFixture\n54321\nGhIjKl\n')
  await fs.promises.writeFile(path.join(partialKey.filepath, '.ehviewer'), 'VERSION2\nFixture\n65432\nMnOpQr\n')
  const changedTime = new Date(new Date(partialUrl.mtime).getTime() + 60000)
  await Promise.all([partialUrl, partialKey].map(book => fs.promises.utimes(book.filepath, changedTime, changedTime)))

  await fixture.app.load({ scan: true, mode: 'deep' })

  const after = await fixture.Manga.findAll({ raw: true })
  const afterByPath = new Map(after.map(book => [book.relativePath, book]))
  assert.deepEqual({ url: afterByPath.get('book-000').url,
    metadataKey: afterByPath.get('book-000').metadataKey, status: afterByPath.get('book-000').status },
  { url: 'https://exhentai.org/g/12345/AbCdEf/', metadataKey: 'exhentai:12345:abcdef', status: 'tagged' })
  assert.deepEqual({ url: afterByPath.get('book-001').url,
    metadataKey: afterByPath.get('book-001').metadataKey, status: afterByPath.get('book-001').status },
  { url: 'https://exhentai.org/g/7/oldtoken/', metadataKey: null, status: 'tagged' })
  assert.deepEqual({ url: afterByPath.get('book-002').url,
    metadataKey: afterByPath.get('book-002').metadataKey, status: afterByPath.get('book-002').status },
  { url: null, metadataKey: 'exhentai:8:oldtoken', status: 'tagged' })
})
