const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createServer } = require('../server/index.js')
const { normalizeSettingPathRefs } = require('../modules/runtime/path_refs.js')

test('Web bound source marker approvals execute locally and preserve actual files and database bindings', { timeout: 30000 }, async t => {
  const AdmZip = require('adm-zip')
  const { getBookFileSnapshot } = require('../modules/audit/ehviewer_repair.js')
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-web-bound-markers-'))
  const library = path.join(storePath, 'Library')
  await fs.promises.mkdir(library)
  await fs.promises.writeFile(path.join(storePath, 'setting.json'), JSON.stringify({ library }))
  const instance = createServer({ storePath, staticRoot: path.join(storePath, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(storePath, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const request = async (route, method = 'GET', body) => {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const value = await response.json()
    assert.ok(response.ok, JSON.stringify(value))
    return value.data
  }
  const waitForChannel = async (channel, jobId) => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const state = (await request('/audit/state')).channels[channel]
      if (state.latestJobId === jobId && ['completed', 'failed', 'interrupted'].includes(state.status)) {
        assert.equal(state.status, 'completed', state.error)
        return state
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail(`${channel} ${jobId} did not terminate`)
  }
  const cases = [
    { id: 'nh-bound', type: 'zip', metadataKey: 'nhentai:582321', url: 'https://exhentai.org/g/123456/abcdef1234/', status: 'tagged', nhentai: true },
    { id: 'eh-bound', type: 'folder', metadataKey: 'ehentai:123456:abcdef1234', url: 'https://nhentai.net/g/582321/', status: 'tagged', nhentai: false },
    { id: 'nh-url-only', type: 'folder', metadataKey: null, url: 'https://nhentai.net/g/777777/', status: 'non-tag', nhentai: true },
    { id: 'eh-metadata-missing', type: 'zip', metadataKey: 'exhentai:654321:abcdef1234', url: null, status: 'tagged', nhentai: false }
  ]
  const image = await fs.promises.readFile(path.join(__dirname, '..', 'public', 'icon.png'))
  for (const book of cases) {
    book.filepath = path.join(library, book.id + (book.type === 'zip' ? '.zip' : ''))
    book.originalName = book.nhentai ? '.ehviewer' : 'meta.json'
    book.originalContent = book.nhentai ? 'VERSION2\n00000000\n123456\nabcdef1234\n1\n-1\n-1\n1\n' : '{"id":582321,"title":"keep original"}\n'
    if (book.type === 'folder') {
      await fs.promises.mkdir(book.filepath)
      await fs.promises.writeFile(path.join(book.filepath, '001.png'), image)
      await fs.promises.writeFile(path.join(book.filepath, book.originalName), book.originalContent)
    } else {
      const zip = new AdmZip()
      zip.addFile('001.png', image)
      zip.addFile(book.originalName, Buffer.from(book.originalContent))
      await fs.promises.writeFile(book.filepath, zip.toBuffer())
    }
    const snapshot = await getBookFileSnapshot(book)
    await instance.runtime.Manga.create({ ...book, title: book.id, hash: book.id, pageCount: 1,
      bundleSize: snapshot.bundleSize, mtime: snapshot.mtime, libraryKey: instance.runtime.platform.libraryKey,
      relativePath: path.relative(library, book.filepath) })
  }
  await instance.runtime.Metadata.bulkCreate([
    { sourceKey: 'nhentai:582321', title: 'Saved NH', url: 'https://nhentai.net/g/582321/', tags: { artist: ['nh'] } },
    { sourceKey: 'ehentai:123456:abcdef1234', title: 'Saved EH', url: 'https://e-hentai.org/g/123456/abcdef1234/', tags: { artist: ['eh'] } }
  ])
  const metadataBefore = await instance.runtime.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] })
  const scan = async () => {
    const started = await request('/audit/tasks/anomaly', 'POST', { onlinePolicy: 'none', forceLocal: true })
    await waitForChannel('anomaly', started.jobId)
    return request('/audit/reports/anomaly')
  }
  const report = await scan()
  const markers = report.anomalies.filter(item => item.action && ['repair-nhentai-meta', 'repair-ehviewer'].includes(item.action.type))
  assert.deepEqual(markers.map(item => item.bookId).sort(), cases.map(book => book.id).sort())
  for (const item of markers) {
    const book = cases.find(book => book.id === item.bookId)
    assert.equal(item.action.type, book.nhentai ? 'repair-nhentai-meta' : 'repair-ehviewer')
    assert.equal(item.action.repairKind, book.nhentai ? 'nhentai-meta-sync-from-current-source' : 'ehviewer-create-from-current-source')
    assert.equal(item.action.entryPath, book.nhentai ? 'meta.json' : '.ehviewer')
    if (book.nhentai) assert.equal(item.action.targetExists, false)
    assert.deepEqual(item.action.identity, book.nhentai ? { id: book.id === 'nh-url-only' ? '777777' : '582321' }
      : { gid: book.id === 'eh-metadata-missing' ? '654321' : '123456', token: 'abcdef1234' })
  }
  await request('/audit/reviews/anomaly', 'PUT', { reportId: report.reportId, actionIds: markers.map(item => item.id) })
  const approval = { taskType: 'anomaly', reportId: report.reportId }
  const preview = await request('/audit/execution/preview', 'POST', approval)
  assert.equal(preview.selectedCount, 4)
  assert.equal(preview.nhentaiMetaRepairCount, 2)
  assert.equal(preview.ehviewerRebuildCount, 2)
  assert.equal(preview.identityReplacementCount, 0)
  assert.equal(preview.orphanMetadataCount, 0)
  const result = await request('/audit/execution', 'POST', approval)
  const executionId = (await request('/audit/state')).channels.execution.latestJobId
  assert.ok(executionId)
  const terminal = await waitForChannel('execution', executionId)
  assert.equal(terminal.options.reportId, report.reportId)
  assert.equal(terminal.summary.repairedCount, 4)
  assert.equal(result.repairedCount, 4)
  assert.equal(result.skippedCount, 0)
  for (const book of cases) {
    const readEntry = async name => book.type === 'folder' ? fs.promises.readFile(path.join(book.filepath, name), 'utf8')
      : new AdmZip(book.filepath).getEntry(name).getData().toString('utf8')
    assert.equal(await readEntry(book.originalName), book.originalContent)
    if (book.nhentai) {
      const content = await readEntry('meta.json')
      assert.deepEqual(JSON.parse(content), { id: book.id === 'nh-url-only' ? 777777 : 582321 })
      assert.ok(content.endsWith('\n'))
    } else assert.equal(await readEntry('.ehviewer'), `VERSION2\n00000000\n${book.id === 'eh-metadata-missing' ? '654321' : '123456'}\nabcdef1234\n1\n-1\n-1\n1\n`)
    const row = await instance.runtime.Manga.findByPk(book.id, { raw: true })
    assert.deepEqual({ metadataKey: row.metadataKey, url: row.url, status: row.status },
      { metadataKey: book.metadataKey, url: book.url, status: book.status }, book.id)
  }
  assert.deepEqual(await instance.runtime.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] }), metadataBefore)
  const rechecked = await scan()
  assert.deepEqual(rechecked.anomalies.filter(item => /^(nhentai-meta|ehviewer-)/.test(item.type)), [])
  assert.ok(rechecked.anomalies.some(item => item.bookId === 'eh-metadata-missing' && item.type === 'metadata-missing'))
  assert.deepEqual(await instance.runtime.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] }), metadataBefore)
})

test('runtime data policy survives a later general settings save', async t => {
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-runtime-policy-settings-'))
  const instance = createServer({ storePath, staticRoot: path.join(storePath, 'missing-dist') })
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(storePath, { recursive: true, force: true })
  })
  await instance.runtime.ready
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const read = async route => (await (await fetch(base + route)).json()).data
  const oldSettings = await read('/settings')
  const policy = await read('/runtime/data/policy')
  policy.aiTraceDays = 1
  oldSettings.runtimeData = { ...policy, aiTraceDays: 3 }
  const saved = await fetch(`${base}/runtime/data/policy`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(policy) })
  assert.equal(saved.status, 200)
  const general = await fetch(`${base}/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(oldSettings) })
  assert.equal(general.status, 200)
  assert.equal((await read('/runtime/data/policy')).aiTraceDays, 1)
})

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
  const recordsBefore = await fetch(`${base}/library/operation/get-book-records`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ args: ['persisted-book'] })
  })
  assert.equal(recordsBefore.status, 200)
  assert.deepEqual((await recordsBefore.json()).data, {
    manga: await instance.runtime.Manga.findByPk('persisted-book', { raw: true }),
    metadata: await instance.runtime.Metadata.findByPk('persisted-source', { raw: true })
  })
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
  const recordsAfter = await fetch(`${base}/library/operation/get-book-records`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ args: ['persisted-book'] })
  })
  assert.equal(recordsAfter.status, 200)
  assert.equal((await recordsAfter.json()).data.metadata.title, 'New metadata')
  const persisted = JSON.parse(await fs.promises.readFile(path.join(dataRoot, 'setting.json'), 'utf8'))
  assert.deepEqual(Object.fromEntries(Object.keys(selectedPaths).map(key => [key, persisted[key]])), normalizeSettingPathRefs(selectedPaths, dataRoot))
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

test('web runtime reads canonical Manga paths without rewriting the physical filepath cache', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-web-canonical-start-'))
  const library = path.join(root, 'Library')
  const stale = path.join(root, 'old-library', 'book.cbz')
  const current = path.join(library, 'book.cbz')
  await fs.promises.mkdir(library, { recursive: true })
  await fs.promises.writeFile(path.join(root, 'setting.json'), JSON.stringify({ library }))
  const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
  const seedManga = prepareMangaModel(path.join(root, 'database.sqlite'))
  await seedManga.sync()
  await seedManga.create({ id: 'canonical-start', filepath: stale, relativePath: 'book.cbz', libraryKey: 'default', type: 'zip', status: 'non-tag' })
  await seedManga.sequelize.close()
  const seedMetadata = prepareMetadataModel(path.join(root, 'metadata.sqlite'))
  await seedMetadata.sync()
  await seedMetadata.sequelize.close()

  const instance = createServer({ storePath: root, libraryPath: library, staticRoot: path.join(root, 'missing-dist') })
  await instance.runtime.ready
  t.after(async () => {
    await instance.close()
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  const books = await instance.runtime.library.load({ scan: false })
  assert.equal(books.find(book => book.id === 'canonical-start').filepath, current)
  const [row] = await instance.runtime.Manga.sequelize.query('SELECT filepath, relativePath, libraryKey FROM Mangas WHERE id = \'canonical-start\'')
  assert.deepEqual(row[0], { filepath: stale, relativePath: 'book.cbz', libraryKey: 'default' })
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
  assert.equal(protectedStorage.headers.get('www-authenticate'), null)
  const wrong = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) })
  assert.equal(wrong.status, 401)
  assert.equal(wrong.headers.get('www-authenticate'), null)
  assert.equal(wrong.headers.get('set-cookie'), null)
  assert.deepEqual((await wrong.json()).error, { code: 'AUTH_REQUIRED', message: '访问密码不正确。' })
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

test('web API resolves store-relative Manga covers before creating asset URLs', async t => {
  const storePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-web-relative-cover-'))
  const library = path.join(storePath, 'Library')
  await fs.promises.mkdir(library, { recursive: true })
  const cover = path.join(storePath, 'cover', 'canonical.png')
  await fs.promises.mkdir(path.dirname(cover), { recursive: true })
  await fs.promises.copyFile(path.join(__dirname, '..', 'public', 'icon.png'), cover)
  const instance = createServer({ storePath, libraryPath: library, staticRoot: path.join(storePath, 'missing-dist') })
  await instance.runtime.ready
  await instance.runtime.Manga.create({ id: 'canonical-cover', title: 'Canonical cover', filepath: path.join(storePath, 'old-library', 'stale.cbz'),
    relativePath: 'nested/book.cbz', libraryKey: instance.runtime.platform.libraryKey, coverPath: 'cover/canonical.png', type: 'folder', status: 'non-tag' })
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(storePath, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/api/v1`
  const books = await fetch(`${base}/books`)
  assert.equal(books.status, 200)
  const book = (await books.json()).data.find(item => item.id === 'canonical-cover')
  assert.match(book.coverPath, /^\/api\/v1\/assets\//)
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${book.coverPath}`)).status, 200)
  assert.equal((await fetch(`${base}/books/canonical-cover/cover`)).status, 200)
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
  assert.equal(instance.runtime.platform.paths.libraryPath, fixture.library)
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
