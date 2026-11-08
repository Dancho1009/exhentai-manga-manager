const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createServer } = require('../server/index.js')

test('web API exposes runtime and audit state without Electron', async t => {
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-web-'))
  const { app, runtime, close } = createServer({ storePath, staticRoot: path.join(storePath, 'missing-dist') })
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance))
  })
  t.after(async () => {
    await close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(storePath, { recursive: true, force: true })
  })
  await runtime.ready
  const base = `http://127.0.0.1:${server.address().port}`
  const health = await fetch(`${base}/api/v1/health`)
  assert.equal(health.status, 200)
  const healthValue = await health.json()
  assert.equal(healthValue.status, 'ok')
  assert.deepEqual(healthValue.data, { status: 'ok' })
  const state = await fetch(`${base}/api/v1/audit/state`)
  assert.equal(state.status, 200)
  assert.equal((await state.json()).channels.anomaly.status, 'idle')
  for (const route of [
    '/api/v1/runtime', '/api/v1/settings', '/api/v1/collections', '/api/v1/library/bootstrap',
    '/api/v1/books', '/api/v1/runtime/state', '/api/v1/runtime/logs', '/api/v1/audit/reports/dedupe', '/api/v1/audit/reviews/dedupe',
    '/api/v1/ai/config', '/api/v1/ai/state'
  ]) {
    const response = await fetch(`${base}${route}`)
    assert.equal(response.status, 200, route)
    assert.equal((await response.json()).ok, true, route)
  }
  assert.equal((await fetch(`${base}/api/v1/audit/logs`)).status, 404)
  const trace = await fetch(`${base}/api/v1/ai/traces/missing-run`)
  assert.equal(trace.status, 200)
  assert.equal((await trace.json()).ok, true)
  const disabledDiscovery = await fetch(`${base}/api/v1/ai/discover`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  })
  assert.equal(disabledDiscovery.status, 409)
  assert.equal((await disabledDiscovery.json()).error.code, 'AI_DISABLED')
  const invalidStart = await fetch(`${base}/api/v1/audit/tasks/unknown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(invalidStart.status, 400)
})

test('web runtime task cancellation routes directly to the registry', async t => {
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-runtime-cancel-api-'))
  const instance = createServer({ storePath, staticRoot: path.join(storePath, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(storePath, { recursive: true, force: true })
  })

  let cancelCalls = 0
  instance.runtime.taskRegistry.begin({
    operationId: 'cancel-api-1',
    module: 'library',
    task: 'scan',
    phase: 'scan',
    total: 2,
    onCancel: () => { cancelCalls += 1 }
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const response = await fetch(`${base}/api/v1/runtime/tasks/cancel-api-1/cancel`, { method: 'POST' })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, { status: 'cancelling' })
  assert.equal(cancelCalls, 1)
  assert.equal(instance.runtime.taskRegistry.snapshot().tasks[0].status, 'cancelling')
  assert.ok((await instance.runtime.appLogger.getRecent(100)).some(entry => entry.details?.route === '/api/v1/runtime/tasks/:operationId/cancel'))

  const invalid = await fetch(`${base}/api/v1/runtime/tasks/${'x'.repeat(257)}/cancel`, { method: 'POST' })
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error.code, 'INVALID_TASK_OPERATION_ID')
})

test('storage directory API lists immediate directories under the storage root', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-storage-api-'))
  const dataRoot = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  await fs.promises.mkdir(path.join(storageRoot, 'Other'), { recursive: true })
  await fs.promises.mkdir(path.join(storageRoot, 'EhViewer', 'Library'), { recursive: true })
  await fs.promises.mkdir(path.join(storageRoot, 'EhViewer', 'Metadata'), { recursive: true })
  await fs.promises.writeFile(path.join(storageRoot, 'ignored.txt'), 'file')
  const instance = createServer({ dataDir: dataRoot, storageRoot, staticRoot: path.join(root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const rootResponse = await fetch(`${base}/storage/directories?path=${encodeURIComponent(storageRoot)}`)
  assert.equal(rootResponse.status, 200)
  assert.deepEqual((await rootResponse.json()).data, {
    path: storageRoot,
    parent: path.parse(storageRoot).root,
    directories: [
      { name: 'EhViewer', path: path.join(storageRoot, 'EhViewer') },
      { name: 'Other', path: path.join(storageRoot, 'Other') }
    ]
  })

  const childResponse = await fetch(`${base}/storage/directories?path=${encodeURIComponent(path.join(storageRoot, 'EhViewer'))}`)
  assert.equal(childResponse.status, 200)
  assert.deepEqual((await childResponse.json()).data, {
    path: path.join(storageRoot, 'EhViewer'),
    parent: storageRoot,
    directories: [
      { name: 'Library', path: path.join(storageRoot, 'EhViewer', 'Library') },
      { name: 'Metadata', path: path.join(storageRoot, 'EhViewer', 'Metadata') }
    ]
  })
})

test('storage directory API lists arbitrary mounted roots from the container root', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-arbitrary-storage-api-'))
  const dataRoot = path.join(root, 'data')
  const first = path.join(root, 'volume3', 'homes', 'reader')
  const second = path.join(root, 'mnt', 'other')
  await fs.promises.mkdir(dataRoot, { recursive: true })
  await fs.promises.mkdir(path.join(first, 'Library'), { recursive: true })
  await fs.promises.mkdir(second, { recursive: true })
  const instance = createServer({ dataRoot, dataDir: dataRoot, storageRoots: [first, second], staticRoot: path.join(root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${server.address().port}/api/v1/storage/directories?path=`
  const rootResponse = await fetch(`${base}${encodeURIComponent('/')}`)
  assert.equal(rootResponse.status, 200)
  assert.deepEqual((await rootResponse.json()).data, {
    path: path.parse(first).root,
    parent: null,
    directories: [
      { name: path.basename(second), path: second },
      { name: path.basename(first), path: first }
    ]
  })

  const childResponse = await fetch(`${base}${encodeURIComponent(first)}`)
  assert.equal(childResponse.status, 200)
  assert.deepEqual((await childResponse.json()).data, {
    path: first,
    parent: path.parse(first).root,
    directories: [{ name: 'Library', path: path.join(first, 'Library') }]
  })
})

test('storage directory API rejects paths outside storage and non-directories', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-storage-api-invalid-'))
  const dataRoot = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  const outside = path.join(root, 'outside')
  await fs.promises.mkdir(storageRoot, { recursive: true })
  await fs.promises.mkdir(outside, { recursive: true })
  await fs.promises.writeFile(path.join(storageRoot, 'book.zip'), 'file')
  await fs.promises.symlink(outside, path.join(storageRoot, 'escape'), 'junction')
  const instance = createServer({ dataDir: dataRoot, storageRoot, staticRoot: path.join(root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${server.address().port}/api/v1/storage/directories?path=`
  for (const value of [
    path.join(root, 'data'),
    path.join(storageRoot, '..', 'outside'),
    path.join(storageRoot, 'book.zip'),
    path.join(storageRoot, 'missing'),
    path.join(storageRoot, 'escape')
  ]) {
    const response = await fetch(`${base}${encodeURIComponent(value)}`)
    assert.equal(response.status, 400, value)
    assert.equal((await response.json()).error.code, 'INVALID_STORAGE_PATH', value)
  }
})

test('web settings follows desktop path behavior without a container restart', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-settings-storage-'))
  const dataRoot = path.join(root, 'data')
  const storageRoot = path.join(root, 'storage')
  const selectedPaths = {
    library: path.join(storageRoot, 'Library'),
    metadataPath: path.join(storageRoot, 'Metadata'),
    defaultQuarantineRoot: path.join(storageRoot, 'Quarantine')
  }
  await fs.promises.mkdir(storageRoot, { recursive: true })
  await fs.promises.mkdir(selectedPaths.library, { recursive: true })
  await fs.promises.mkdir(selectedPaths.metadataPath, { recursive: true })
  await fs.promises.mkdir(selectedPaths.defaultQuarantineRoot, { recursive: true })
  const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
  const seedManga = prepareMangaModel(path.join(dataRoot, 'database.sqlite'))
  await seedManga.sync()
  await seedManga.create({
    id: 'persisted-book', metadataKey: 'persisted-source', title: 'Persisted book',
    filepath: path.join(root, 'old-library', 'persisted.cbz'), relativePath: 'persisted.cbz',
    libraryKey: 'default', status: 'tagged', tags: { artist: ['fixture'] }
  })
  await seedManga.sequelize.close()
  const initialMetadata = prepareMetadataModel(path.join(storageRoot, 'metadata.sqlite'))
  await initialMetadata.sync()
  await initialMetadata.create({ sourceKey: 'persisted-source', title: 'Old metadata', status: 'complete' })
  await initialMetadata.sequelize.close()
  const seedMetadata = prepareMetadataModel(path.join(selectedPaths.metadataPath, 'metadata.sqlite'))
  await seedMetadata.sync()
  await seedMetadata.create({ sourceKey: 'persisted-source', title: 'New metadata', status: 'complete' })
  await seedMetadata.sequelize.close()
  const bookFolder = path.join(selectedPaths.library, 'new-book')
  await fs.promises.mkdir(bookFolder, { recursive: true })
  await fs.promises.writeFile(path.join(bookFolder, '01.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  const instance = createServer({ dataDir: dataRoot, storageRoot, staticRoot: path.join(root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const before = await fetch(`${base}/books`)
  assert.equal(before.status, 200)
  assert.equal((await before.json()).data[0].title, 'Old metadata')
  const update = await fetch(`${base}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(selectedPaths)
  })
  assert.equal(update.status, 200)
  const updateValue = await update.json()
  assert.equal(updateValue.data.restartRequired, undefined)
  assert.deepEqual(Object.fromEntries(Object.keys(selectedPaths).map(key => [key, updateValue.data[key]])), selectedPaths)
  assert.equal(instance.runtime.libraryPath, selectedPaths.library)
  assert.equal(instance.runtime.metadataDirectory, selectedPaths.metadataPath)
  assert.equal(instance.runtime.metadataPath, path.join(selectedPaths.metadataPath, 'metadata.sqlite'))
  assert.equal(instance.runtime.quarantinePath, selectedPaths.defaultQuarantineRoot)
  assert.equal(instance.runtime.service.getAuditWorkerOptions().metadataPath, path.join(selectedPaths.metadataPath, 'metadata.sqlite'))
  const runtimeResponse = await fetch(`${base}/runtime`)
  assert.equal(runtimeResponse.status, 200)
  const runtimePaths = (await runtimeResponse.json()).data.paths
  assert.equal(runtimePaths.libraryPath, selectedPaths.library)
  assert.equal(runtimePaths.metadataDirectory, selectedPaths.metadataPath)
  assert.equal(runtimePaths.metadataPath, path.join(selectedPaths.metadataPath, 'metadata.sqlite'))
  assert.equal(runtimePaths.quarantinePath, selectedPaths.defaultQuarantineRoot)
  const afterMetadata = await fetch(`${base}/books`)
  assert.equal(afterMetadata.status, 200)
  assert.equal((await afterMetadata.json()).data[0].title, 'New metadata')
  const persisted = JSON.parse(await fs.promises.readFile(path.join(dataRoot, 'setting.json'), 'utf8'))
  assert.deepEqual(Object.fromEntries(Object.keys(selectedPaths).map(key => [key, persisted[key]])), selectedPaths)
  const beforeScan = await instance.runtime.library.load({ scan: false })
  assert.equal(beforeScan.length, 1)
  const afterScan = await instance.runtime.library.load({ scan: true, mode: 'quick' })
  assert.equal(afterScan.length, 1)
  assert.equal(afterScan[0].filepath, path.join(bookFolder))

  const invalid = await fetch(`${base}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ library: path.join(root, 'outside') })
  })
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error.code, 'INVALID_STORAGE_PATH')
})

test('web auth supports a browser cookie session in addition to API bearer auth', async t => {
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-web-auth-'))
  const instance = createServer({ storePath, authToken: 'cookie-password', staticRoot: path.join(storePath, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(storePath, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const status = await fetch(`${base}/auth/status`)
  const statusValue = await status.json()
  assert.equal(statusValue.required, true)
  assert.equal(statusValue.authenticated, false)
  assert.deepEqual(statusValue.data, { required: true, authenticated: false })
  const protectedStorage = await fetch(`${base}/storage/directories?path=${encodeURIComponent(storePath)}`)
  assert.equal(protectedStorage.status, 401)
  const wrong = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) })
  assert.equal(wrong.status, 401)
  const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'cookie-password' }) })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')
  assert.match(cookie, /^manga_auth=[a-f0-9]{64}; Path=\//)
  const authenticated = await fetch(`${base}/audit/state`, { headers: { cookie } })
  assert.equal(authenticated.status, 200)
})

test('web OAuth start uses the public callback and keeps callback validation on the server', async t => {
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-web-oauth-'))
  const instance = createServer({ storePath, staticRoot: path.join(storePath, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(storePath, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const started = await fetch(`${base}/ai/oauth/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  })
  assert.equal(started.status, 200)
  const state = (await started.json()).data
  assert.equal(state.loginPending, true)
  const authorization = new URL(state.loginUrl)
  const callback = new URL(authorization.searchParams.get('redirect_uri'))
  assert.equal(callback.pathname, '/api/v1/ai/oauth/callback')
  callback.search = new URLSearchParams({ state: 'wrong-state', code: 'fixture-code' }).toString()
  const rejected = await fetch(callback)
  assert.equal(rejected.status, 400)
  assert.equal((await rejected.json()).error.code, 'AI_OAUTH_CALLBACK_INVALID')
  const cancelled = await fetch(`${base}/ai/cancelLogin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(cancelled.status, 200)
  assert.equal((await cancelled.json()).data.loginPending, false)
})

test('books endpoint returns the complete library without a search filter', async t => {
  const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
  const fixture = await createFixture([{ id: 'left' }, { id: 'right' }])
  const instance = createServer({ storePath: fixture.root, libraryPath: fixture.library, staticRoot: path.join(fixture.root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fixture.cleanup()
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const all = await fetch(`${base}/books`)
  assert.equal(all.status, 200)
  assert.deepEqual((await all.json()).data.map(book => book.id).sort(), ['left', 'right'])
  const filtered = await fetch(`${base}/books?tag=fixture-artist`)
  assert.equal(filtered.status, 200)
  assert.deepEqual((await filtered.json()).data.map(book => book.id).sort(), ['left', 'right'])
})

test('web reader exposes extracted images through authenticated asset URLs', async t => {
  const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
  const image = fs.readFileSync(path.join(__dirname, '..', 'public', 'icon.png'))
  const fixture = await createFixture([{ id: 'reader', entries: { '001.png': image } }])
  const instance = createServer({ storePath: fixture.root, libraryPath: fixture.library, staticRoot: path.join(fixture.root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fixture.cleanup()
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const opened = await fetch(`${base}/library/reader`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bookId: 'reader' })
  })
  assert.equal(opened.status, 200)
  const result = (await opened.json()).data
  assert.match(result.images[0].filepath, /^\/api\/v1\/assets\//)
  assert.match(result.thumbnails[0].thumbnailPath, /^\/api\/v1\/assets\//)
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${result.images[0].filepath}`)).status, 200)
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${result.thumbnails[0].thumbnailPath}`)).status, 200)
  const closed = await fetch(`${base}/library/reader/close`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(closed.status, 200)
})

test('library scan returns through the direct operation endpoint', async t => {
  const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
  const fixture = await createFixture([{ id: 'left' }, { id: 'right' }])
  const instance = createServer({ storePath: fixture.root, libraryPath: fixture.library, staticRoot: path.join(fixture.root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fixture.cleanup()
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const result = await fetch(`${base}/library/load`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scan: true, mode: 'quick' })
  })
  assert.equal(result.status, 200)
  assert.deepEqual((await result.json()).data.map(book => book.id).sort(), ['left', 'right'])
  const oldTaskRoute = await fetch(`${base}/library/tasks/load`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ args: [{ scan: true }] })
  })
  assert.equal(oldTaskRoute.status, 404)
})

test('HTTP library load commits 26 new books in two configured scan rounds and finishes progress', async t => {
  const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
  const fixture = await createFixture([])
  const names = Array.from({ length: 26 }, (_, index) => `scan-${String(index + 1).padStart(2, '0')}`)
  const image = path.join(__dirname, '..', 'public', 'icon.png')
  for (const name of names) {
    const folder = path.join(fixture.library, name)
    await fs.promises.mkdir(folder)
    await fs.promises.copyFile(image, path.join(folder, '01.png'))
  }
  const instance = createServer({ storePath: fixture.root, staticRoot: path.join(fixture.root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fixture.cleanup()
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const setting = await fetch(`${base}/settings`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ library: fixture.library, scanConcurrency: 25 })
  })
  assert.equal(setting.status, 200)
  assert.equal((await setting.json()).data.scanConcurrency, 25)

  const sql = [], logs = [], states = []
  const collectSql = (options, query) => sql.push({ statement: query.sql.trim(), transactionId: options.transaction?.id || null })
  const collectLog = entry => logs.push(entry)
  const collectState = state => states.push(state)
  const { Manga, events } = instance.runtime
  Manga.sequelize.addHook('afterQuery', 'http-concurrent-scan', collectSql)
  events.on('runtime:log', collectLog)
  events.on('runtime:state', collectState)
  let result
  try {
    result = await fetch(`${base}/library/load`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scan: true, mode: 'deep' })
    })
  } finally {
    Manga.sequelize.removeHook('afterQuery', 'http-concurrent-scan')
    events.off('runtime:log', collectLog)
    events.off('runtime:state', collectState)
  }
  assert.equal(result.status, 200)
  const books = (await result.json()).data
  assert.equal(books.length, 26)
  assert.equal(new Set(books.map(book => book.id)).size, 26)
  assert.deepEqual(books.map(book => book.relativePath).sort(), names)
  const persisted = await Manga.findAll({ raw: true })
  assert.deepEqual(persisted.map(book => book.id).sort(), books.map(book => book.id).sort())
  for (const book of persisted) {
    assert.equal(book.filepath, path.join(fixture.library, book.relativePath))
    assert.equal(book.type, 'folder')
    assert.equal(book.pageCount, 1)
    assert.equal(book.bundleSize, fs.statSync(image).size)
    assert.equal(book.exist, 1)
    await fs.promises.access(book.coverPath)
  }

  const writes = sql.filter(query => /^(INSERT|UPDATE)\b/i.test(query.statement))
  const begins = sql.filter(query => /^BEGIN\b/i.test(query.statement))
  const commits = sql.filter(query => /^COMMIT\b/i.test(query.statement))
  const outsideTransactionWrites = writes.filter(query => !query.transactionId).length
  const transactionWriteCounts = commits.map(commit => writes.filter(query => query.transactionId === commit.transactionId).length)
  assert.equal(writes.length, 26)
  assert.ok(writes.every(query => /^INSERT\b/i.test(query.statement)))
  assert.equal(outsideTransactionWrites, 0)
  assert.equal(begins.length, 2)
  assert.equal(commits.length, 2)
  assert.deepEqual(commits.map(query => query.transactionId), begins.map(query => query.transactionId))
  assert.deepEqual(transactionWriteCounts, [25, 1])
  assert.equal(sql.filter(query => /^(ROLLBACK|SAVEPOINT)\b/i.test(query.statement)).length, 0)

  const scans = logs.filter(entry => entry.module === 'library' && entry.event.startsWith('scan.'))
  assert.equal(scans[0].event, 'scan.start')
  assert.deepEqual(scans[0].details, { mode: 'deep', concurrency: 25 })
  assert.ok(scans.every(entry => entry.operationId === scans[0].operationId))
  assert.equal(scans.filter(entry => entry.event === 'scan.discovered').length, 1)
  assert.equal(scans.find(entry => entry.event === 'scan.discovered').progress.total, 26)
  assert.ok(scans.every(entry => ['scan.start', 'scan.discovered', 'scan.progress', 'scan.finish'].includes(entry.event)))
  const progress = scans.filter(entry => entry.event === 'scan.progress').map(entry => entry.progress)
  assert.ok(progress.length > 0)
  for (let index = 0; index < progress.length; index += 1) {
    assert.equal(progress[index].phase, 'persisting')
    assert.equal(progress[index].total, 26)
    assert.ok(progress[index].completed > (progress[index - 1]?.completed || 0))
    assert.ok(progress[index].completed <= 26)
  }
  assert.equal(progress.at(-1).completed, 26)
  const finish = scans.at(-1)
  assert.equal(finish.event, 'scan.finish')
  assert.equal(scans.filter(entry => entry.event === 'scan.finish').length, 1)
  assert.deepEqual(finish.progress, { phase: 'completed', completed: 26, total: 26 })
  assert.deepEqual({ ...finish.details, durationMs: 0 }, { completed: 26, added: 26, updated: 0, moved: 0, removed: 0, failed: 0, durationMs: 0 })
  const active = states.flatMap(state => state.tasks).filter(task => task.operationId === finish.operationId)
  assert.ok(active.length > 0)
  assert.ok(active.every(task => task.task === 'scan' && task.status === 'running'))
  for (let index = 1; index < active.length; index += 1) assert.ok(active[index].completed >= active[index - 1].completed)
  assert.deepEqual(states.at(-1).tasks, [])
  assert.deepEqual((await (await fetch(`${base}/runtime/state`)).json()).data.tasks, [])
  const recentLogs = (await (await fetch(`${base}/runtime/logs`)).json()).data
  assert.deepEqual(recentLogs.filter(entry => entry.operationId === finish.operationId), scans)
  t.diagnostic(JSON.stringify({ books: books.length, concurrency: 25, writes: writes.length, outsideTransactionWrites,
    commits: commits.length, transactionWriteCounts, progress, finish, activeStates: active.length, remainingTasks: 0 }))
})

test('runtime SSE sends runtime log and state events and runtime queries return them', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-runtime-events-'))
  const instance = createServer({ storePath: root, staticRoot: path.join(root, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const response = await fetch(`${base}/events`)
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let content = ''
  const read = async () => {
    const result = await reader.read()
    if (!result.done) content += decoder.decode(result.value, { stream: true })
    return result.done
  }
  await read()
  instance.runtime.appLogger.info('runtime', 'test', 'SSE 测试日志')
  instance.runtime.taskRegistry.begin({ operationId: 'sse-task', module: 'library', task: 'scan', phase: 'scan', total: 1 })
  instance.runtime.taskRegistry.finish('sse-task', { status: 'completed' })
  for (let attempt = 0; attempt < 20 && (!content.includes('event: runtime:log') || !content.includes('event: runtime:state')); attempt += 1) {
    await read()
  }
  await reader.cancel()
  assert.match(content, /event: runtime:log/)
  assert.match(content, /SSE 测试日志/)
  assert.match(content, /event: runtime:state/)
  assert.equal((await (await fetch(`${base}/runtime/state`)).json()).data.tasks.length, 0)
  assert.ok((await (await fetch(`${base}/runtime/logs`)).json()).data.some(entry => entry.event === 'test'))
  instance.runtime.appLogger.error('runtime', 'filtered-error', '筛选错误日志')
  instance.runtime.appLogger.error('audit', 'other-module-error', '其他模块日志')
  const filtered = (await (await fetch(`${base}/runtime/logs?module=runtime&level=error`)).json()).data
  assert.deepEqual(filtered.map(entry => entry.event), ['filtered-error'])
})

test('read-only runtime blocks library mutations while keeping read APIs available', async t => {
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-web-readonly-'))
  const instance = createServer({ storePath, env: { ...process.env, READ_ONLY: 'true' }, staticRoot: path.join(storePath, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(storePath, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const read = await fetch(`${base}/books`)
  assert.equal(read.status, 200)
  const mutation = await fetch(`${base}/library/load`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scan: true })
  })
  assert.equal(mutation.status, 403)
  assert.equal((await mutation.json()).error.code, 'LIBRARY_READ_ONLY')
})

test('HTTP review survives restart and recheck, and authenticated SSE returns real task events', async t => {
  const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
  const fixture = await createFixture([{ id: 'left' }, { id: 'right' }])
  const options = { storePath: fixture.root, libraryPath: fixture.library, authToken: 'fixture-password', staticRoot: path.join(fixture.root, 'no-dist') }
  let instance, listener
  const start = async () => {
    instance = createServer(options)
    await instance.runtime.ready
    listener = await new Promise(resolve => { const server = instance.app.listen(0, '127.0.0.1', () => resolve(server)) })
    return `http://127.0.0.1:${listener.address().port}/api/v1`
  }
  const stop = async () => {
    await instance.close()
    listener.closeAllConnections()
    await new Promise(resolve => listener.close(resolve))
  }
  t.after(async () => { await stop(); await fixture.cleanup() })
  let base = await start()
  const request = async (route, method = 'GET', body) => {
    const response = await fetch(base + route, { method, headers: { Authorization: 'Bearer fixture-password', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const value = await response.json()
    assert.ok(response.ok, JSON.stringify(value))
    return value
  }
  assert.equal((await fetch(base + '/audit/state')).status, 401)
  const abort = new AbortController()
  const events = await fetch(base + '/events', { headers: { Authorization: 'Bearer fixture-password' }, signal: abort.signal })
  const reader = events.body.getReader()
  const initial = new TextDecoder().decode((await reader.read()).value)
  assert.match(initial, /event: audit:state/)
  assert.match(initial, /event: ai:state/)
  await reader.cancel()
  abort.abort()
  const scan = async () => {
    const completion = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { instance.runtime.events.off('audit:state', changed); reject(new Error('fixture scan timed out')) }, 15000)
      const changed = state => {
        if (['completed', 'failed'].includes(state.channels.dedupe.status)) {
          clearTimeout(timer); instance.runtime.events.off('audit:state', changed); resolve(state.channels.dedupe)
        }
      }
      instance.runtime.events.on('audit:state', changed)
    })
    const started = await request('/audit/tasks/dedupe', 'POST', { scanMode: 'full' })
    assert.equal(typeof started.jobId, 'string')
    assert.ok(started.jobId.length > 0)
    assert.equal((await completion).status, 'completed')
    return request('/audit/reports/dedupe')
  }
  const report = await scan()
  assert.equal(report.groups.length, 1)
  const group = report.groups[0]
  await request('/audit/reviews/dedupe', 'PUT', { reportId: report.reportId, decisions: {
    [group.id]: { disposition: 'different-version', keepIds: group.items.map(item => item.id), evidenceRevision: group.evidenceRevision }
  } })
  await stop()
  base = await start()
  assert.equal((await request('/audit/reviews/dedupe')).decisions[group.id].disposition, 'different-version')
  const nextReport = await scan()
  assert.equal(nextReport.groups.length, 1)
  assert.equal((await request('/audit/reviews/dedupe')).decisions[group.id].disposition, 'different-version')
})
