const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {
  pathIdentityKey, relativeStorePath, resolveStorePath, resolveStoragePath, discoverStorageRoots
} = require('../modules/runtime/app_runtime.js')
const { ensureMangaPathFields } = require('../modules/database.js')

test('store-relative paths use slash separators for Windows drive roots', () => {
  const storePath = String.raw`C:\app\data`
  const absolutePath = String.raw`C:\app\data\cover\nested\abc.webp`

  assert.equal(relativeStorePath(absolutePath, storePath), 'cover/nested/abc.webp')
  assert.equal(resolveStorePath(storePath, 'cover/nested/abc.webp'), String.raw`C:\app\data\cover\nested\abc.webp`)
})

test('store-relative paths support UNC roots', () => {
  const storePath = String.raw`\\server\share\data`
  const absolutePath = String.raw`\\server\share\data\audit\jobs\state.json`

  assert.equal(relativeStorePath(absolutePath, storePath), 'audit/jobs/state.json')
  assert.equal(resolveStorePath(storePath, 'audit/jobs/state.json'), String.raw`\\server\share\data\audit\jobs\state.json`)
})

test('store-relative paths support Linux roots and nested values', () => {
  const storePath = '/data'
  const absolutePath = '/data/audit/page-recovery/jobs/recovery-1/state.json'

  assert.equal(relativeStorePath(absolutePath, storePath), 'audit/page-recovery/jobs/recovery-1/state.json')
  assert.equal(resolveStorePath(storePath, 'audit/page-recovery/jobs/recovery-1/state.json'), absolutePath)
})

test('store-relative resolver rejects absolute values and parent traversal', () => {
  const storePath = '/data'

  for (const value of ['/outside/file', String.raw`C:\outside\file`, String.raw`\\server\share\file`]) {
    assert.throws(() => resolveStorePath(storePath, value), /INVALID_STORE_RELATIVE_PATH/)
  }
  for (const value of ['../outside/file', 'audit/../outside/file', String.raw`audit\..\outside\file`]) {
    assert.throws(() => resolveStorePath(storePath, value), /INVALID_STORE_RELATIVE_PATH/)
  }
  assert.equal(relativeStorePath('/outside/file', storePath), null)
})

test('storage path resolver accepts the storage root and descendants', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-storage-root-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const storageRoot = path.join(root, 'storage')
  await fs.mkdir(storageRoot)

  assert.equal(await resolveStoragePath(storageRoot, { storageRoot }), storageRoot)
  assert.equal(await resolveStoragePath(path.join(storageRoot, 'Library'), { storageRoot }), path.join(storageRoot, 'Library'))
  await assert.rejects(resolveStoragePath(path.join(root, 'other'), { storageRoot }), /INVALID_STORAGE_PATH/)
  await assert.rejects(resolveStoragePath(`${storageRoot}${path.sep}..${path.sep}other`, { storageRoot }), /INVALID_STORAGE_PATH/)
  await assert.rejects(resolveStoragePath('', { storageRoot }), /INVALID_STORAGE_PATH/)
  await assert.rejects(resolveStoragePath(null, { storageRoot }), /INVALID_STORAGE_PATH/)
  await assert.rejects(resolveStoragePath(path.parse(storageRoot).root, { storageRoot }), /INVALID_STORAGE_PATH/)
})

test('desktop and web runtimes expose logs paths below custom storePath and create them', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-runtime-logs-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const mode of ['desktop', 'web']) {
    const storePath = path.join(root, mode, 'store')
    const runtime = require('../modules/runtime/app_runtime.js').createAppRuntime({ mode, storePath })

    assert.equal(runtime.paths.logsPath, path.join(storePath, 'logs'))
    await runtime.ensureDirectories()
    assert.equal((await fs.stat(runtime.paths.logsPath)).isDirectory(), true)
  }
})

test('storage path resolver accepts descendants of arbitrary mounted roots', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-mounted-roots-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const first = path.join(root, 'volume3', 'homes', 'reader')
  const second = path.join(root, 'mnt', 'other')
  await fs.mkdir(path.join(first, 'Library'), { recursive: true })
  await fs.mkdir(second, { recursive: true })

  assert.equal(await resolveStoragePath(path.join(first, 'Library'), { storageRoots: [first, second] }), path.join(first, 'Library'))
  assert.equal(await resolveStoragePath(second, { storageRoots: [first, second] }), second)
  await assert.rejects(resolveStoragePath(path.join(root, 'data'), { storageRoots: [first, second] }), /INVALID_STORAGE_PATH/)
})

test('mount discovery returns non-virtual container mount points except application data', async () => {
  const mountInfo = [
    '1 0 0:1 / / rw,relatime - overlay overlay rw',
    '2 1 0:2 /@syno/docker/Reader/data /data rw,nodev - btrfs /dev/mapper/cachedev rw',
    '3 1 0:2 /@syno/homes/reader /volume3/homes/reader rw,nodev - btrfs /dev/mapper/cachedev rw',
    String.raw`4 1 0:2 /@syno/media /mnt/other\040root rw,nodev - ext4 /dev/sdb rw`,
    '5 1 0:3 / /proc rw,nosuid - proc proc rw',
    '6 1 0:2 /@syno/@docker/containers/id/hosts /etc/hosts rw,nodev - btrfs /dev/mapper/cachedev rw'
  ].join('\n')

  assert.deepEqual(await discoverStorageRoots({ mountInfo }), ['/mnt/other root', '/volume3/homes/reader'])
})

test('storage path resolver rejects symlinks that escape the storage root', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-storage-symlink-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const storageRoot = path.join(root, 'storage')
  const outside = path.join(root, 'outside')
  await fs.mkdir(storageRoot)
  await fs.mkdir(outside)
  await fs.symlink(outside, path.join(storageRoot, 'escape'), 'junction')
  await assert.rejects(resolveStoragePath(path.join(storageRoot, 'escape', 'book'), { storageRoot }), /INVALID_STORAGE_PATH/)

  const inside = path.join(storageRoot, 'actual')
  await fs.mkdir(inside)
  await fs.symlink(inside, path.join(storageRoot, 'alias'), 'junction')
  assert.equal(await resolveStoragePath(path.join(storageRoot, 'alias', 'book'), { storageRoot }), path.join(storageRoot, 'alias', 'book'))
})

test('web runtime reads saved storage paths before creating its models', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-storage-runtime-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  const library = path.join(storageRoot, 'Library')
  const metadata = path.join(storageRoot, 'Metadata')
  const quarantine = path.join(storageRoot, 'Quarantine')
  await fs.mkdir(storageRoot, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'setting.json'), JSON.stringify({ library, metadataPath: metadata, defaultQuarantineRoot: quarantine }))

  const { createWebRuntime } = require('../server/runtime.js')
  const runtime = createWebRuntime({ dataDir, storageRoot, sevenZipPath: path.join(root, 'missing-7z.exe') })
  await runtime.ready
  try {
    assert.equal(runtime.setting.library, library)
    assert.equal(runtime.setting.metadataPath, metadata)
    assert.equal(runtime.setting.defaultQuarantineRoot, quarantine)
    assert.equal(runtime.platform.paths.libraryPath, library)
    assert.equal(runtime.platform.paths.metadataPath, path.join(metadata, 'metadata.sqlite'))
    for (const directory of [library, metadata, quarantine]) assert.equal((await fs.stat(directory)).isDirectory(), true)
  } finally {
    await runtime.close()
  }
})

test('web runtime lists SQLite files from the mapped metadata directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-metadata-files-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  const metadata = path.join(storageRoot, 'Metadata')
  await fs.mkdir(metadata, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'setting.json'), JSON.stringify({ metadataPath: metadata }))
  await Promise.all([
    fs.writeFile(path.join(metadata, 'api_dump.sqlite'), ''),
    fs.writeFile(path.join(metadata, 'metadata.sqlite'), ''),
    fs.writeFile(path.join(metadata, 'notes.txt'), ''),
    fs.mkdir(path.join(metadata, 'nested'))
  ])

  const { createWebRuntime } = require('../server/runtime.js')
  const runtime = createWebRuntime({ dataDir, storageRoot, sevenZipPath: path.join(root, 'missing-7z.exe') })
  await runtime.ready
  try {
    assert.deepEqual(await runtime.listMetadataFiles(), {
      path: metadata,
      files: [
        { name: 'api_dump.sqlite', path: path.join(metadata, 'api_dump.sqlite') },
        { name: 'metadata.sqlite', path: path.join(metadata, 'metadata.sqlite') }
      ]
    })
  } finally {
    await runtime.close()
  }
})

test('web runtime imports a selected SQLite file from the mapped metadata directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-metadata-import-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  const metadata = path.join(storageRoot, 'Metadata')
  const bookPath = path.join(storageRoot, 'Library', 'Book')
  const sqlitePath = path.join(metadata, 'api_dump.sqlite')
  await fs.mkdir(bookPath, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(metadata, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'setting.json'), JSON.stringify({ library: path.join(storageRoot, 'Library'), metadataPath: metadata }))
  await fs.writeFile(path.join(bookPath, '.ehviewer'), 'VERSION2\nFixture title\n123456\nabcdef1234\n')

  const sqlite3 = require('sqlite3')
  const { open } = require('sqlite')
  const database = await open({ filename: sqlitePath, driver: sqlite3.Database })
  await database.exec('CREATE TABLE gallery (gid TEXT, token TEXT, title TEXT, title_jpn TEXT, torrents TEXT, thumb TEXT, language TEXT, filecount INTEGER, rating REAL, posted INTEGER, filesize INTEGER, category TEXT)')
  await database.run('INSERT INTO gallery(gid, token, title, title_jpn, filecount, rating, posted, filesize, category) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['123456', 'abcdef1234', 'Imported title', 'Imported JP', 12, 4.5, 100, 2048, 'Manga'])
  await database.close()

  const { createWebRuntime } = require('../server/runtime.js')
  const runtime = createWebRuntime({ dataDir, storageRoot, sevenZipPath: path.join(root, 'missing-7z.exe') })
  await runtime.ready
  try {
    const saved = []
    runtime.library.saveBook = async patch => { saved.push(patch); return patch }
    const result = await runtime.importSqlite({
      sqlitePath,
      bookList: [{ id: 'book-1', status: 'non-tag', filepath: bookPath, type: 'folder', title: 'local-name', coverHash: 'local-hash' }]
    })
    assert.equal(result.status, 'completed')
    assert.equal(result.matchedCount, 1)
    assert.equal(saved.length, 1)
    assert.deepEqual(saved[0], {
      id: 'book-1', title: 'Imported title', title_jpn: 'Imported JP', filecount: 12, rating: 4.5, posted: 100,
      filesize: 2048, category: 'Manga', url: 'https://exhentai.org/g/123456/abcdef1234/', status: 'tagged',
      tags: { language: undefined, parody: undefined, character: undefined, group: undefined, artist: undefined,
        male: undefined, female: undefined, mixed: undefined, other: undefined, cosplayer: undefined, rest: undefined }
    })
  } finally {
    await runtime.close()
  }
})

test('web runtime exports the active metadata database into the mapped metadata directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-metadata-export-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  const metadata = path.join(storageRoot, 'Metadata')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(metadata, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'setting.json'), JSON.stringify({ metadataPath: metadata }))

  const { createWebRuntime } = require('../server/runtime.js')
  const runtime = createWebRuntime({ dataDir, storageRoot, sevenZipPath: path.join(root, 'missing-7z.exe') })
  await runtime.ready
  try {
    const result = await runtime.exportMetadata()
    assert.match(result.name, /^metadata-backup-\d+\.sqlite$/)
    assert.equal(result.path, path.join(metadata, result.name))
    assert.equal((await fs.stat(result.path)).isFile(), true)
  } finally {
    await runtime.close()
  }
})

test('web runtime restores metadata from a selected SQLite file in the mapped directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-metadata-restore-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  const metadata = path.join(storageRoot, 'Metadata')
  const sourcePath = path.join(metadata, 'metadata-backup.sqlite')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(metadata, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'setting.json'), JSON.stringify({ metadataPath: metadata }))
  const sqlite3 = require('sqlite3')
  const { open } = require('sqlite')
  const source = await open({ filename: sourcePath, driver: sqlite3.Database })
  await source.exec('CREATE TABLE restore_marker (value TEXT)')
  await source.run('INSERT INTO restore_marker(value) VALUES (?)', ['restored'])
  await source.close()

  const { createWebRuntime } = require('../server/runtime.js')
  const runtime = createWebRuntime({ dataDir, storageRoot, sevenZipPath: path.join(root, 'missing-7z.exe') })
  await runtime.ready
  try {
    const result = await runtime.importMetadata(sourcePath)
    assert.deepEqual(result, { status: 'completed', name: 'metadata-backup.sqlite' })
    const restored = await open({ filename: runtime.metadataPath, driver: sqlite3.Database })
    assert.deepEqual(await restored.get('SELECT value FROM restore_marker'), { value: 'restored' })
    await restored.close()
  } finally {
    await runtime.close()
  }
})

test('web runtime uses the storage root for missing path settings', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-storage-defaults-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  await fs.mkdir(storageRoot, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })

  const { createWebRuntime } = require('../server/runtime.js')
  const runtime = createWebRuntime({ dataDir, storageRoot, sevenZipPath: path.join(root, 'missing-7z.exe') })
  await runtime.ready
  try {
    assert.equal(runtime.setting.library, storageRoot)
    assert.equal(runtime.setting.metadataPath, storageRoot)
    assert.equal(runtime.setting.defaultQuarantineRoot, storageRoot)
    assert.equal(runtime.platform.paths.metadataPath, path.join(storageRoot, 'metadata.sqlite'))
  } finally {
    await runtime.close()
  }
})

test('web runtime uses an arbitrary container mount as the default storage root', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-arbitrary-mount-runtime-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const mounted = path.join(root, 'volume3', 'homes', 'reader')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(mounted, { recursive: true })
  const { createWebRuntime } = require('../server/runtime.js')
  const runtime = createWebRuntime({ dataDir, storageRoots: [mounted], sevenZipPath: path.join(root, 'missing-7z.exe') })
  await runtime.ready
  try {
    assert.deepEqual(runtime.storageRoots, [mounted])
    assert.equal(runtime.setting.library, mounted)
    assert.deepEqual(await runtime.listStorageDirectories(path.parse(mounted).root), {
      path: path.parse(mounted).root,
      parent: null,
      directories: [{ name: path.basename(mounted), path: mounted }]
    })
  } finally {
    await runtime.close()
  }
})

test('web runtime requires a storage mount when none is configured', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-no-storage-mount-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  await fs.mkdir(dataDir, { recursive: true })
  const runtime = require('../server/runtime.js').createWebRuntime({
    dataDir,
    mountInfo: '1 0 0:1 / / rw,relatime - overlay overlay rw\n2 1 0:2 /host/data /data rw,nodev - ext4 /dev/sda rw',
    sevenZipPath: path.join(root, 'missing-7z.exe')
  })
  await assert.rejects(runtime.ready, /NO_STORAGE_MOUNT/)
})

test('web runtime rejects explicit empty storage settings instead of applying defaults', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-storage-invalid-settings-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  await fs.mkdir(storageRoot, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })

  const { createWebRuntime } = require('../server/runtime.js')
  for (const key of ['library', 'metadataPath', 'defaultQuarantineRoot']) {
    for (const value of ['', null, false]) {
      await fs.writeFile(path.join(dataDir, 'setting.json'), JSON.stringify({ [key]: value }))
      const runtime = createWebRuntime({ dataDir, storageRoot, sevenZipPath: path.join(root, 'missing-7z.exe') })
      await assert.rejects(runtime.ready, /INVALID_STORAGE_PATH/)
    }
  }
})

test('web runtime preserves a saved quarantine root', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-runtime-quarantine-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  const savedRoot = path.join(storageRoot, 'saved-quarantine')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(storageRoot, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'setting.json'), JSON.stringify({ defaultQuarantineRoot: savedRoot }))

  const { createWebRuntime } = require('../server/runtime.js')
  const runtime = createWebRuntime({
    dataDir,
    storageRoot,
    databasePath: path.join(root, 'database.sqlite'),
    sevenZipPath: path.join(root, 'missing-7z.exe')
  })
  await runtime.ready
  try {
    assert.equal(runtime.setting.defaultQuarantineRoot, savedRoot)
  } finally {
    await runtime.close()
  }
})

test('Windows library path identity ignores server and share casing', () => {
  const upper = String.raw`\\DANCHO_NAS\HOME\备份\EhViewer\Library\EhViewer\book.zip`
  const lower = String.raw`\\Dancho_NAS\home\备份\EhViewer\Library\EhViewer\book.zip`
  assert.equal(pathIdentityKey(upper), pathIdentityKey(lower))
  assert.notEqual(pathIdentityKey('/library/Book.zip'), pathIdentityKey('/library/book.zip'))
})

test('path migration does not rewrite a Windows path that differs only by casing', async () => {
  const libraryRoot = String.raw`\\Dancho_NAS\home\备份\EhViewer\Library`
  const row = {
    id: 'book-1',
    filepath: String.raw`\\DANCHO_NAS\HOME\备份\EhViewer\Library\EhViewer\book.zip`,
    relativePath: 'EhViewer/book.zip',
    libraryKey: 'default'
  }
  const updates = []
  const Manga = {
    ensurePathSchema: async () => {},
    findAll: async () => [row],
    update: async values => updates.push(values)
  }

  assert.equal(await ensureMangaPathFields(Manga, { libraryRoot }), 0)
  assert.deepEqual(updates, [])
  assert.equal(path.win32.normalize(row.filepath), path.win32.normalize(String.raw`\\DANCHO_NAS\HOME\备份\EhViewer\Library\EhViewer\book.zip`))
})
