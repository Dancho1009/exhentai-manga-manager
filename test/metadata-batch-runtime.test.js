const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { getRandomValues } = require('node:crypto')
const { reactive } = require('vue')
const { createLibraryApplication } = require('../modules/library_application.js')
const { createTaskRegistry } = require('../modules/task_registry.js')

const flush = async () => {
  for (let index = 0; index < 30; index++) await Promise.resolve()
}
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const page = name => ({ operation: 'getPage', request: { url: `https://github.com/${name}` } })
const response = value => ({ ok: true, status: 200, text: async () => value })
const metadataResult = (statuses = ['available'], gdataStatus = 'available') => ({
  sites: Object.fromEntries(statuses.map((status, index) => [index, { status }])),
  gdata: { status: gdataStatus, metadata: { title: 'Fetched &amp; saved', title_jpn: '', tags: ['language:english'], filecount: '2', posted: '123', rating: '4' } }
})
const completedBatch = results => ({ status: 'completed', results })

// Load the real application with provider/cache seams replaced. No DB or network
// is opened, including the availability cache used by E-Hentai single methods.
const metadataApp = ({ fetchImpl = async () => response('page'), ehentai = {}, nhentai = {}, ...options } = {}) => {
  const filename = path.resolve(__dirname, '../modules/metadata_application.js')
  const localRequire = createRequire(filename)
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, URL, setTimeout, clearTimeout,
    require: name => {
      if (name === './ehentai_availability_cache.js') return { EhentaiAvailabilityCache: { open: async () => ({ close: async () => {} }) } }
      if (name === './ehentai.js') return { buildCookie: () => '', ...ehentai }
      if (name === './nhentai.js') return nhentai
      return localRequire(name)
    }
  }, { filename })
  return module.exports.createMetadataApplication({ getSetting: () => ({}), storePath: '/unused', fetchImpl, ...options })
}

const libraryApp = metadata => {
  const library = createLibraryApplication({
    runtime: { paths: { libraryPath: path.resolve(__dirname), storePath: '/unused' } },
    Manga: {}, getMetadata: () => ({}), getSetting: () => ({}), metadata,
    books: {}, coordinator: { runMutation: (_name, task) => task() }
  })
  const operation = library.operation.bind(library)
  library.operation = async (name, args = []) => name === 'refresh-metadata' ? args[0] : operation(name, args)
  return library
}

const searchDialog = (operation, { books = [], server = 'exhentai', cancelRuntimeTask = async () => ({ status: 'not-found' }) } = {}) => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/components/SearchDialog.vue'), 'utf8')
    .split('<script setup>')[1].split('</script>')[0].replace(/^import .*$/gm, '')
  const saved = []
  const refreshed = []
  const messages = []
  const progress = []
  const cancellations = []
  const controls = {}
  const invokeOperation = async (name, args) => {
    if (name === 'refresh-metadata') {
      refreshed.push(structuredClone(args[0]))
      return args[0]
    }
    return operation(name, args)
  }
  const store = {
    setting: { value: { defaultScraper: server } }, bookList: { value: books }, serviceAvailable: { value: true },
    categoryOption: { value: ['Doujinshi'] }, tag2cat: { value: {} }, cookie: { value: '' },
    returnTrimFileName: book => book.title || 'Search title',
    printMessage: (type, text) => messages.push({ type, text }),
    saveBook: async book => { saved.push(structuredClone(book)) },
    runWithTaskMessage: async ({ task, onClose }) => { controls.close = onClose; return task() }
  }
  vm.runInNewContext(source, {
    runtimeApi: { library: { operation: invokeOperation }, cancelRuntimeTask: async operationId => { cancellations.push(operationId); return cancelRuntimeTask(operationId) }, setProgressBar: value => progress.push(value) },
    ref: value => ({ value }), useI18n: () => ({ t: key => key }),
    useAppStore: () => store, storeToRefs: value => value,
    _: require('lodash'), he: require('he'), crypto: { getRandomValues }, setTimeout,
    console: { error: () => {}, log: () => {} },
    DOMParser: class {
      parseFromString(html) {
        return { querySelectorAll: () => JSON.parse(html).map(item => ({
          querySelector: selector => selector === '.glink' ? { innerHTML: item.title } : { getAttribute: () => item.url }
        })) }
      }
    },
    defineExpose: value => { controls.api = value }
  })
  return { ...controls, controls, saved, refreshed, messages, progress, cancellations, store }
}

test('gap separates actual fetches, including the boundary between two batches', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const starts = []
  const app = metadataApp({ fetchImpl: async () => { starts.push(Date.now()); return response('page') } })
  const first = app.refreshBatch([page('one'), page('two')], { operationId: 'gap', gap: 100 })
  await flush()
  assert.deepEqual(starts, [0])
  t.mock.timers.tick(99)
  await flush()
  assert.deepEqual(starts, [0])
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(starts, [0, 100])
  t.mock.timers.tick(100)
  await first
  const second = app.refreshBatch([page('three')], { operationId: 'gap', gap: 100 })
  await flush()
  assert.deepEqual(starts, [0, 100, 200])
  t.mock.timers.tick(100)
  await second
})

test('cancelling during the first request permits completion and prevents the next request', async () => {
  const gate = deferred()
  const registry = createTaskRegistry()
  let calls = 0
  const app = metadataApp({ taskRegistry: registry, fetchImpl: async () => { calls++; await gate.promise; return response('done') } })
  const pending = app.refreshBatch([page('one'), page('two')], { operationId: 'cancel-me' })
  await flush()
  try {
    assert.equal(registry.snapshot().tasks[0].operationId, 'cancel-me')
    assert.deepEqual(registry.requestCancel('cancel-me'), { status: 'cancelling' })
  } finally {
    gate.resolve()
  }
  const results = (await pending).results
  assert.equal(calls, 1)
    assert.equal(results.length, 1)
    assert.equal(results[0].value, 'done')
  assert.equal(registry.snapshot().tasks.length, 0)
})

test('metadata batch returns a terminal status and stops through TaskRegistry', async () => {
  const gate = deferred()
  const registry = createTaskRegistry()
  const app = metadataApp({ taskRegistry: registry, fetchImpl: async () => { await gate.promise; return response('done') } })
  const pending = app.refreshBatch([page('one'), page('two')], { operationId: 'contract-stop' })
  await flush()
  const request = registry.requestCancel('contract-stop')
  gate.resolve()
  const result = await pending

  assert.deepEqual(request, { status: 'cancelling' })
  assert.equal(result.status, 'cancelled')
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].value, 'done')
  assert.deepEqual(registry.snapshot().tasks, [])
})

for (const status of ['auth-required', 'ip-banned']) {
  test(`${status} stops when the original E-Hentai application condition fails`, async () => {
    let calls = 0
    const app = metadataApp({ ehentai: { getGalleryMetadata: async () => { calls++; return metadataResult([status]) } } })
    const batch = await app.refreshBatch([{ operation: 'ehentaiMetadata', request: {} }, { operation: 'ehentaiMetadata', request: {} }])
    const results = batch.results
    assert.equal(calls, 1)
    assert.equal(batch.status, 'failed')
    assert.equal(results.length, 1)
    assert.equal(results[0].value.sites[0].status, status)
  })
}

test('available E-Hentai pages preserve success despite another site requiring authentication', async () => {
  let calls = 0
  const app = metadataApp({ ehentai: { getGalleryMetadata: async () => { calls++; return metadataResult(['available', 'auth-required']) } } })
  await app.refreshBatch([{ operation: 'ehentaiMetadata' }, { operation: 'ehentaiMetadata' }])
  assert.equal(calls, 2)
})

for (const operation of ['searchNhentai', 'nhentaiMetadata']) {
  test(`${operation} preserves missing-key code and stops`, async () => {
    let calls = 0
    const missingKey = async () => { calls++; throw new Error('NHENTAI_API_KEY_MISSING') }
    const app = metadataApp({ nhentai: { searchNhentai: missingKey, getNhentaiMetadata: missingKey } })
    const batch = await app.refreshBatch([{ operation }, { operation }])
    const results = batch.results
    assert.equal(calls, 1)
    assert.equal(batch.status, 'failed')
    assert.equal(results[0].errorCode, 'NHENTAI_API_KEY_MISSING')
  })
}

test('metadata task failure remains failed when a stop request arrives during the failing request', async () => {
  const gate = deferred()
  const registry = createTaskRegistry()
  const app = metadataApp({
    taskRegistry: registry,
    nhentai: { searchNhentai: async () => { await gate.promise; throw new Error('NHENTAI_API_KEY_MISSING') } }
  })
  const pending = app.refreshBatch([{ operation: 'searchNhentai' }], { operationId: 'failure-wins' })
  await flush()
  assert.deepEqual(registry.requestCancel('failure-wins'), { status: 'cancelling' })
  gate.resolve()
  const result = await pending
  assert.equal(result.status, 'failed')
  assert.equal(result.results[0].errorCode, 'NHENTAI_API_KEY_MISSING')
  assert.deepEqual(registry.snapshot().tasks, [])
})

test('ordinary partial failures and service-unavailable continue with controlled error codes', async () => {
  const app = metadataApp({
    ehentai: { getGalleryMetadata: async () => metadataResult(['service-unavailable'], 'service-unavailable') },
    getEhviewerData: async () => { throw Object.assign(new Error('private-result'), { code: 'private-request' }) }
  })
  const results = (await app.refreshBatch([{ operation: 'getEhviewerData' }, { operation: 'ehentaiMetadata' }, page('success')])).results
  assert.equal(results.length, 3)
  assert.equal(results[0].errorCode, 'METADATA_FETCH_FAILED')
  assert.equal(results[2].value, 'page')
})

test('single-request transport still retries once for network/429/503 and never for 403', async () => {
  for (const failure of ['network', 429, 503, 403]) {
    let calls = 0
    const app = metadataApp({ fetchImpl: async () => {
      calls++
      if (failure === 'network') throw new Error('offline')
      return { ok: false, status: failure }
    } })
    await assert.rejects(app.getPage(page('one').request))
    assert.equal(calls, failure === 403 ? 1 : 2)
  }
})

test('library forwards plain batch options to the metadata batch', async () => {
  const calls = []
  const app = libraryApp({ refreshBatch: async (...args) => calls.push(args) })
  await app.operation('metadata-refresh-batch', [[page('one')], { operationId: 'forwarded', gap: 42 }])
  assert.equal(calls[0][1].operationId, 'forwarded')
  assert.equal(calls[0][1].gap, 42)
  assert.equal(typeof calls[0][1].getEhviewerData, 'function')
})

test('desktop IPC and HTTP allowlist forward the batch options', async () => {
  const calls = []
  const library = { operation: async (name, args) => { calls.push({ name, args }); return { cancelled: true } } }
  const desktopSource = fs.readFileSync(path.resolve(__dirname, '../index.js'), 'utf8')
  const handlers = new Map()
  vm.runInNewContext(desktopSource.slice(desktopSource.indexOf("ipcMain.handle('metadata-refresh-batch'"), desktopSource.indexOf('\nconst handlePatchLocalMetadataByBook')), {
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, desktopLibrary: library
  })
  const options = { operationId: 'transport-id', gap: 100 }
  await handlers.get('metadata-refresh-batch')({}, [page('one')], options)
  assert.equal(calls[0].args[1], options)

  const serverSource = fs.readFileSync(path.resolve(__dirname, '../server/index.js'), 'utf8')
  let httpOperation
  vm.runInNewContext(serverSource.slice(serverSource.indexOf('  const libraryOperationNames ='), serverSource.indexOf("  get('/audit/state'")), {
    post: (_route, handler) => { httpOperation = handler }, runtime: { library },
    fail: code => { throw new Error(code) }
  })
  await httpOperation({ params: { name: 'metadata-refresh-batch' }, body: { args: [[page('two')], options] } })
  assert.equal(calls[1].args[1], options)
  await httpOperation({ params: { name: 'refresh-metadata' }, body: { args: [{ bookId: 'book-1', url: 'https://exhentai.org/g/1/token/' }] } })
  assert.equal(calls[2].name, 'refresh-metadata')
  await assert.rejects(httpOperation({ params: { name: 'arbitrary-operation' } }), /UNKNOWN_LIBRARY_OPERATION/)
})

test('frontend manual E-Hentai metadata persists reactive tags through IPC', async () => {
  const books = reactive([{
    id: 1,
    url: 'https://exhentai.org/g/1/abc/',
    title: 'Find me',
    tags: {}
  }])
  const dialog = searchDialog(async name => {
    assert.equal(name, 'ehentai:get-metadata')
    return metadataResult()
  }, { books })

  await dialog.controls.api.getBookInfo(books[0])

  assert.equal(dialog.refreshed.length, 1)
  assert.equal(dialog.refreshed[0].bookId, 1)
  assert.equal(dialog.refreshed[0].url, 'https://exhentai.org/g/1/abc/')
  assert.deepEqual(dialog.refreshed[0].metadata.tags, { language: ['english'] })
})

test('frontend close cancels an in-flight first batch, saves its successful item, and sends no second batch', async () => {
  const gate = deferred()
  let calls = 0
  const registry = createTaskRegistry()
  const app = metadataApp({ taskRegistry: registry, ehentai: { getGalleryMetadata: async () => { calls++; await gate.promise; return metadataResult() } } })
  const library = libraryApp(app)
  const operations = []
  const books = [1, 2].map(id => ({ id, url: `https://exhentai.org/g/${id}/abc/`, hash: 'aa' }))
  const dialog = searchDialog((name, args) => { operations.push(name); return library.operation(name, args) }, { books, cancelRuntimeTask: operationId => registry.requestCancel(operationId) })
  const pending = dialog.controls.api.getBooksMetadata(books, 0)
  await flush()
  await dialog.controls.close()
  gate.resolve()
  await pending
  assert.equal(calls, 1)
  assert.equal(operations.filter(name => name === 'metadata-refresh-batch').length, 1)
  assert.equal(dialog.cancellations.length, 1)
  assert.deepEqual(dialog.refreshed.map(book => book.bookId), [1])
  assert.equal(dialog.refreshed[0].metadata.title, 'Fetched & saved')
  assert.ok(dialog.messages.some(item => item.text === 'c.metadataBatchStopped'))
  assert.equal(dialog.progress.at(-1), -1)
})

for (const status of ['auth-required', 'ip-banned']) {
  test(`frontend ${status} reuses the failure stop and preserves earlier success`, async () => {
    let calls = 0
    const app = metadataApp({ ehentai: { getGalleryMetadata: async () => ++calls === 1 ? metadataResult() : metadataResult([status]) } })
    const library = libraryApp(app)
    const books = [1, 2, 3].map(id => ({ id, url: `https://exhentai.org/g/${id}/abc/`, hash: 'aa' }))
    const dialog = searchDialog((...args) => library.operation(...args), { books })
    await dialog.controls.api.getBooksMetadata(books, 0)
    assert.equal(calls, 2)
    assert.deepEqual(dialog.refreshed.map(book => book.bookId), [1])
    assert.equal(dialog.store.serviceAvailable.value, false)
    if (status === 'ip-banned') assert.ok(dialog.messages.some(item => item.text === 'c.ipBanned'))
  })
}

test('frontend missing nhentai key stops between batches and displays the existing message', async () => {
  const app = metadataApp({ nhentai: { searchNhentai: async () => { throw new Error('NHENTAI_API_KEY_MISSING') } } })
  const library = libraryApp(app)
  const operations = []
  const books = [{ id: 1, hash: 'aa' }, { id: 2, hash: 'bb' }]
  const dialog = searchDialog((name, args) => { operations.push(name); return library.operation(name, args) }, { books, server: 'nhentai' })
  await dialog.controls.api.getBooksMetadata(books, 0)
  assert.equal(operations.filter(name => name === 'metadata-refresh-batch').length, 1)
  assert.equal(dialog.store.serviceAvailable.value, false)
  assert.ok(dialog.messages.some(item => item.text === 'c.nhentaiMissingApiKey'))
})

test('frontend applies and saves direct hentag/nhentai results while partial failures continue', async () => {
  const hentag = { title: 'Hentag', language: 11, parodies: [], characters: [], circles: [], artists: [], maleTags: [], femaleTags: [], otherTags: [], category: 1, createdAt: 1000 }
  const app = metadataApp({ fetchImpl: async () => response(JSON.stringify(hentag)), nhentai: { getNhentaiMetadata: async () => ({ title: 'Nhentai', tags: {}, filecount: '3' }) }, ehentai: { getGalleryMetadata: async () => metadataResult(['service-unavailable'], 'service-unavailable') } })
  const library = libraryApp(app)
  const books = [{ id: 1, url: 'https://hentag.com/vault/1' }, { id: 2, url: 'https://exhentai.org/g/2/abc/' }, { id: 3, url: 'https://nhentai.net/g/3/' }]
  const dialog = searchDialog((...args) => library.operation(...args), { books })
  await dialog.controls.api.getBooksMetadata(books, 0)
  assert.deepEqual(dialog.saved.map(book => book.id), [1, 3])
  assert.equal(dialog.saved[1].filecount, 3)
  assert.equal(dialog.store.serviceAvailable.value, true)
})

test('frontend close during a search request prevents the second metadata batch', async () => {
  const gate = deferred()
  let calls = 0
  const registry = createTaskRegistry()
  const app = metadataApp({ taskRegistry: registry, fetchImpl: async () => {
    calls++
    await gate.promise
    return response(JSON.stringify([{ title: 'Found', url: 'https://exhentai.org/g/1/abc/' }]))
  } })
  const library = libraryApp(app)
  const operations = []
  const books = [{ id: 1, hash: 'aa' }, { id: 2, hash: 'bb' }]
  const dialog = searchDialog((name, args) => { operations.push(name); return library.operation(name, args) }, { books, cancelRuntimeTask: operationId => registry.requestCancel(operationId) })
  const pending = dialog.controls.api.getBooksMetadata(books, 0)
  await flush()
  dialog.controls.close()
  gate.resolve()
  await pending
  assert.equal(calls, 1)
  assert.equal(operations.filter(name => name === 'metadata-refresh-batch').length, 1)
  assert.equal(dialog.saved.length, 0)
})

test('frontend close during the second batch saves its one completed metadata request', async () => {
  const gate = deferred()
  let calls = 0
  const registry = createTaskRegistry()
  const app = metadataApp({ taskRegistry: registry,
    fetchImpl: async () => response(JSON.stringify([{ title: 'Found', url: 'https://exhentai.org/g/1/abc/' }])),
    ehentai: { getGalleryMetadata: async () => { calls++; await gate.promise; return metadataResult() } }
  })
  const library = libraryApp(app)
  const books = [{ id: 1, hash: 'aa' }, { id: 2, hash: 'bb' }]
  const dialog = searchDialog((...args) => library.operation(...args), { books, cancelRuntimeTask: operationId => registry.requestCancel(operationId) })
  const pending = dialog.controls.api.getBooksMetadata(books, 0)
  await flush()
  assert.equal(calls, 1)
  dialog.controls.close()
  gate.resolve()
  await pending
  assert.equal(calls, 1)
  assert.deepEqual(dialog.refreshed.map(book => book.bookId), [1])
})

test('frontend saves first-batch success before a later batch transport failure', async () => {
  let calls = 0
  const books = [{ id: 1, hash: 'aa', url: 'https://exhentai.org/g/1/abc/' }, { id: 2, hash: 'bb' }]
  const dialog = searchDialog(async () => {
    if (++calls === 1) return completedBatch([{ index: 0, value: metadataResult() }, { index: 1, value: JSON.stringify([{ title: 'Found', url: 'https://exhentai.org/g/2/abc/' }]) }])
    throw new Error('TRANSPORT_FAILED')
  }, { books })
  await assert.rejects(dialog.controls.api.getBooksMetadata(books, 0), /TRANSPORT_FAILED/)
  assert.deepEqual(dialog.refreshed.map(book => book.bookId), [1])
  assert.equal(dialog.progress.at(-1), -1)
})

test('frontend empty nhentai metadata and malformed hentag results remain partial failures', async () => {
  const books = [{ id: 1, url: 'https://hentag.com/vault/1' }, { id: 2, url: 'https://nhentai.net/g/2/' }, { id: 3, url: 'https://exhentai.org/g/3/abc/' }]
  const dialog = searchDialog(async () => completedBatch([{ index: 0, value: 'invalid-json' }, { index: 1, value: null }, { index: 2, value: metadataResult() }]), { books })
  await dialog.controls.api.getBooksMetadata(books, 0)
  assert.deepEqual(dialog.refreshed.map(book => book.bookId), [3])
  assert.equal(dialog.store.serviceAvailable.value, true)
})

test('frontend malformed search results do not discard successful results from other books', async () => {
  let calls = 0
  const books = [{ id: 1, hash: 'aa' }, { id: 2, hash: 'bb' }]
  const dialog = searchDialog(async () => completedBatch(++calls === 1
    ? [{ index: 0, value: 'invalid-json' }, { index: 1, value: JSON.stringify({ works: [{ id: 2, title: 'Found', locations: ['https://exhentai.org/g/2/abc/'] }] }) }]
    : [{ index: 0, value: metadataResult() }]), { books, server: 'hentag' })
  await dialog.controls.api.getBooksMetadata(books, 0)
  assert.deepEqual(dialog.refreshed.map(book => book.bookId), [2])
  assert.equal(dialog.store.serviceAvailable.value, true)
})

for (const server of ['.ehviewer', 'hentag', 'nhentai', 'e-hentai', 'exhentai', 'e-search', 'exsearch']) {
  test(`frontend ${server} reads search results, fetches metadata, and saves through the shared batch`, async () => {
    const calls = []
    const books = [{ id: 1, hash: 'aabb', filepath: '/fixture/book', title: 'Find me' }]
    const dialog = searchDialog(async (name, args) => {
      calls.push({ name, args })
      const requests = args[0]
      if (calls.length === 1) {
        const value = server === '.ehviewer' ? { gid: '1', token: 'abc' }
          : server === 'nhentai' ? [{ type: 'nhentai', url: 'https://nhentai.net/g/1/' }]
            : server === 'hentag' ? JSON.stringify({ works: [{ id: 1, title: 'Found', locations: ['https://exhentai.org/g/1/abc/'] }] })
              : JSON.stringify([{ title: 'Found', url: 'https://exhentai.org/g/1/abc/' }])
        return completedBatch([{ index: 0, value }])
      }
      return completedBatch(requests.map((_request, index) => ({ index, value: server === 'nhentai' ? { title: 'Found', tags: {} } : metadataResult() })))
    }, { books, server })
    await dialog.controls.api.getBooksMetadata(books, 0)
    assert.equal(calls.length, 2)
    const persisted = server === 'nhentai' ? dialog.saved : dialog.refreshed
    const persistedIds = server === 'nhentai' ? persisted.map(book => book.id) : persisted.map(book => book.bookId)
    assert.deepEqual(persistedIds, [1])
    assert.match(persisted[0].url, server === 'nhentai' ? /nhentai.net/ : /exhentai.org/)
    if (server === 'e-hentai' || server === 'exhentai') assert.match(calls[0].args[0][0].request.url, /f_shash=AABB/)
    if (server === 'e-search' || server === 'exsearch') assert.match(calls[0].args[0][0].request.url, /f_search=Find%20me/)
    assert.equal(calls[0].args[1]?.gap, 0)
    assert.match(calls[0].args[1]?.operationId, /^[0-9a-f]{32}$/)
    assert.notEqual(calls[0].args[1]?.operationId, calls[1].args[1]?.operationId)
  })
}
