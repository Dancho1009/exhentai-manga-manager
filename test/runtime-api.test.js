const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')

const loadModule = async file => import(`data:text/javascript;base64,${Buffer.from(await fs.readFile(path.join(__dirname, '..', 'src', 'runtime', file))).toString('base64')}`)

test('desktop data directory methods use the named runtime surface', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const calls = []
  const api = createDesktopRuntime({ getDataDirectory: async () => ({ dataDir: 'D:\\EMM\\data' }), migrateDataDirectory: async target => { calls.push(target); return { restarting: true } } })
  assert.deepEqual(await api.getDataDirectory(), { dataDir: 'D:\\EMM\\data' })
  assert.deepEqual(await api.migrateDataDirectory('E:\\EMM-data'), { restarting: true })
  assert.deepEqual(calls, ['E:\\EMM-data'])
})

test('desktop library operation exposes raw book record lookup through its allowlist', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const calls = []
  const api = createDesktopRuntime({
    ipcRenderer: { invoke: async (channel, ...args) => { calls.push({ channel, args }); return { manga: { id: 'book-1' }, metadata: null } } }
  })
  assert.deepEqual(await api.library.operation('get-book-records', ['book-1']), { manga: { id: 'book-1' }, metadata: null })
  assert.deepEqual(calls, [{ channel: 'get-book-records', args: ['book-1'] }])
})

test('web login re-prompts after a wrong password while requests and SSE share the same session', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const prompts = [], requests = [], sources = []
  const tokens = ['wrong', 'correct']
  let authenticated = false
  const reply = (status, data) => ({ ok: status === 200, status, json: async () => data })
  class Events {
    constructor(url) { assert.equal(authenticated, true); sources.push(url) }
    addEventListener() {}
    close() {}
  }
  const api = createWebRuntime({
    browser: { prompt: (message, value) => { prompts.push({ message, value }); return tokens.shift() } },
    EventSourceImpl: Events,
    fetchImpl: async (url, options) => {
      requests.push(url)
      if (url.endsWith('/auth/status')) return reply(200, { required: true, authenticated })
      if (url.endsWith('/auth/login')) {
        assert.equal(options.credentials, 'same-origin')
        if (JSON.parse(options.body).token === 'wrong') return reply(401, { error: { code: 'AUTH_REQUIRED', message: '访问密码不正确。' } })
        authenticated = true
        return reply(200, { authenticated: true })
      }
      assert.equal(authenticated, true)
      return reply(200, { route: url })
    }
  })
  const unsubscribe = api.onState(() => {})
  const results = await Promise.all([api.getRuntimeState(), api.getRuntimeLogs()])
  assert.deepEqual(results.map(value => value.route), ['/api/v1/runtime/state', '/api/v1/runtime/logs?limit=400'])
  assert.deepEqual(prompts, [
    { message: '请输入 Web 访问密码', value: '' },
    { message: '访问密码不正确。\n请重新输入 Web 访问密码', value: '' }
  ])
  assert.equal(requests.filter(url => url.endsWith('/auth/status')).length, 1)
  assert.equal(requests.filter(url => url.endsWith('/auth/login')).length, 2)
  assert.deepEqual(sources, ['/api/v1/events'])
  unsubscribe()
})

test('web login stops when the user cancels or leaves the password empty', async t => {
  const { createWebRuntime } = await loadModule('web.js')
  for (const tokens of [[null], [''], ['wrong', null], ['wrong', '']]) {
    await t.test(JSON.stringify(tokens), async () => {
      const inputs = [...tokens], requests = []
      let prompts = 0
      const api = createWebRuntime({
        browser: { prompt: () => { prompts++; return inputs.shift() } },
        fetchImpl: async url => {
          requests.push(url)
          return url.endsWith('/auth/status')
            ? { ok: true, status: 200, json: async () => ({ required: true, authenticated: false }) }
            : { ok: false, status: 401, json: async () => ({ error: { code: 'AUTH_REQUIRED', message: '访问密码不正确。' } }) }
        }
      })
      await assert.rejects(api.getRuntimeState(), { code: 'AUTH_REQUIRED', status: 401 })
      assert.equal(prompts, tokens.length)
      assert.deepEqual(requests, ['/api/v1/auth/status', ...tokens.slice(1).map(() => '/api/v1/auth/login')])
    })
  }
})

test('web login propagates network and server errors without another password prompt', async t => {
  const { createWebRuntime } = await loadModule('web.js')
  for (const failure of ['network', 'server']) {
    await t.test(failure, async () => {
      const networkError = new Error('connection lost')
      let prompts = 0, loginRequests = 0
      const api = createWebRuntime({
        browser: { prompt: () => { prompts++; return 'password' } },
        fetchImpl: async url => {
          if (url.endsWith('/auth/status')) return { ok: true, status: 200, json: async () => ({ required: true, authenticated: false }) }
          loginRequests++
          if (failure === 'network') throw networkError
          return { ok: false, status: 500, json: async () => ({ error: { code: 'SERVER_ERROR', message: '服务器错误' } }) }
        }
      })
      await assert.rejects(api.getRuntimeState(), failure === 'network' ? networkError : { code: 'SERVER_ERROR', status: 500, message: '服务器错误' })
      assert.equal(prompts, 1)
      assert.equal(loginRequests, 1)
    })
  }
})

test('web runtime reads actual API values and sends review edits through PUT', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const report = { reportId: 'real-report', groups: [{ id: 'group-1' }] }
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => report }
  } })
  assert.deepEqual(await api.getReport('dedupe'), report)
  assert.equal(requests[0].url, '/api/v1/audit/reports/dedupe')
  const review = { reportId: report.reportId, decisions: { 'group-1': { disposition: 'different-version' } } }
  await api.saveReview('dedupe', review)
  assert.equal(requests[1].method, 'PUT')
  assert.deepEqual(JSON.parse(requests[1].body), review)
  assert.equal(requests[1].credentials, 'same-origin')
})

test('runtime data adapter maps summary, policy, category cleanup and force clear', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ totalBytes: 10, reclaimableBytes: 2, categories: [] }) }
  } })
  await api.runtimeData.getSummary()
  await api.runtimeData.getPolicy()
  await api.runtimeData.savePolicy({ aiTraceDays: 3 })
  await api.runtimeData.cleanCategory('aiTrace', true)
  await api.runtimeData.forceClear()
  assert.deepEqual(requests.map(request => [request.url, request.method || 'GET']), [
    ['/api/v1/runtime/data/summary', 'GET'], ['/api/v1/runtime/data/policy', 'GET'],
    ['/api/v1/runtime/data/policy', 'PUT'], ['/api/v1/runtime/data/clean', 'POST'], ['/api/v1/runtime/data/force-clear', 'POST']
  ])
  assert.deepEqual(JSON.parse(requests[2].body), { aiTraceDays: 3 })
  assert.deepEqual(JSON.parse(requests[3].body), { category: 'aiTrace', force: true })
})

test('web library operation posts the raw book record lookup contract', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const result = { manga: { id: 'book-1' }, metadata: { sourceKey: 'source-1' } }
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => result }
  } })
  assert.deepEqual(await api.library.operation('get-book-records', ['book-1']), result)
  assert.equal(requests[0].url, '/api/v1/library/operation/get-book-records')
  assert.equal(requests[0].method, 'POST')
  assert.deepEqual(JSON.parse(requests[0].body), { args: ['book-1'] })
})

test('web runtime sends the quarantine root through the existing settings API', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ defaultQuarantineRoot: 'D:/DedupeReview' }) }
  } })
  const setting = { defaultQuarantineRoot: 'D:/DedupeReview' }
  await api.library.saveSetting(setting)
  assert.equal(requests[0].url, '/api/v1/settings')
  assert.equal(requests[0].method, 'PUT')
  assert.deepEqual(JSON.parse(requests[0].body), setting)
})

test('web runtime lists storage directories through the server API', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ path: '/storage', parent: null, directories: [] }) }
  } })
  assert.deepEqual(await api.storage.listDirectories('/storage'), { path: '/storage', parent: null, directories: [] })
  assert.equal(requests[0].url, '/api/v1/storage/directories?path=%2Fstorage')
  assert.equal(requests[0].method, 'GET')
  assert.equal(requests[0].credentials, 'same-origin')
})

test('web runtime lists mapped metadata files through the server API', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ path: '/storage/Metadata', files: [{ name: 'api_dump.sqlite', path: '/storage/Metadata/api_dump.sqlite' }] }) }
  } })
  assert.deepEqual(await api.storage.listMetadataFiles(), {
    path: '/storage/Metadata',
    files: [{ name: 'api_dump.sqlite', path: '/storage/Metadata/api_dump.sqlite' }]
  })
  assert.equal(requests[0].url, '/api/v1/storage/metadata-files')
  assert.equal(requests[0].method, 'GET')
})

test('web runtime imports a selected mapped SQLite file through the server API', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ status: 'completed', matchedCount: 1, bookList: [] }) }
  } })
  const books = [{ id: 'book-1', status: 'non-tag' }]
  const sqlitePath = '/storage/Metadata/api_dump.sqlite'
  assert.deepEqual(await api.importSqlite(books, sqlitePath), { status: 'completed', matchedCount: 1, bookList: [] })
  assert.equal(requests[0].url, '/api/v1/storage/import-sqlite')
  assert.equal(requests[0].method, 'POST')
  assert.deepEqual(JSON.parse(requests[0].body), { bookList: books, sqlitePath })
})

test('web runtime exports metadata through the mapped storage API', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ name: 'metadata-backup-1.sqlite', path: '/storage/Metadata/metadata-backup-1.sqlite' }) }
  } })
  assert.deepEqual(await api.exportDatabase(), { name: 'metadata-backup-1.sqlite', path: '/storage/Metadata/metadata-backup-1.sqlite' })
  assert.equal(requests[0].url, '/api/v1/storage/export-metadata')
  assert.equal(requests[0].method, 'POST')
})

test('web runtime restores metadata from a selected mapped SQLite file through the server API', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ status: 'completed' }) }
  } })
  const sqlitePath = '/storage/Metadata/metadata-backup-1.sqlite'
  assert.deepEqual(await api.importDatabase(sqlitePath), { status: 'completed' })
  assert.equal(requests[0].url, '/api/v1/storage/import-metadata')
  assert.equal(requests[0].method, 'POST')
  assert.deepEqual(JSON.parse(requests[0].body), { sqlitePath })
})

test('web book detail opens with a short URL and restores navigation ids from same-origin storage', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const values = new Map()
  let openedUrl
  const browser = {
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value))
    },
    open: url => { openedUrl = url }
  }
  const api = createWebRuntime({ browser })
  const navigationIds = Array.from({ length: 500 }, (_, index) => `book-${index}`)
  await api.openBookDetail({ bookId: 'book-42', navigationIds })
  const parsed = new URL(openedUrl, 'http://localhost')
  const contextKey = parsed.searchParams.get('navigationContext')
  assert.ok(contextKey)
  assert.equal(parsed.searchParams.get('bookId'), 'book-42')
  assert.equal(parsed.searchParams.has('navigationIds'), false)
  assert.ok(openedUrl.length < 1000)
  assert.equal(values.get(`emm:book-detail:${contextKey}`), navigationIds.join(','))
})

test('runtime storage adapter preserves view setting key/value behavior', async () => {
  const { createRuntimeStorage } = await loadModule('storage.js')
  const values = new Map()
  const storage = createRuntimeStorage({
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  })
  storage.set('bookListViewMode', 'list')
  assert.equal(storage.get('bookListViewMode'), 'list')
  storage.set('viewerImageWidth', 0.8)
  assert.equal(storage.get('viewerImageWidth'), '0.8')
  storage.remove('bookListViewMode')
  assert.equal(storage.get('bookListViewMode'), null)
})

test('primary views use the shared runtime storage boundary', async () => {
  for (const file of ['App.vue', 'utils.js', path.join('components', 'InternalViewer.vue'), path.join('components', 'FolderTree.vue'), path.join('components', 'Setting.vue')]) {
    const source = await fs.readFile(path.join(__dirname, '..', 'src', file), 'utf8')
    assert.match(source, /\bruntimeStorage\./, file)
    assert.doesNotMatch(source, /\blocalStorage\./, file)
  }
})

test('web runtime surfaces API errors instead of reporting an empty workspace', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const api = createWebRuntime({ fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: { code: 'AUDIT_BUSY', message: 'task running' } }) }) })
  await assert.rejects(api.getWorkspaceState(), error => error.code === 'AUDIT_BUSY' && error.status === 409 && error.message === 'task running')
})

test('web runtime uses the documented GET contracts for dedupe evidence', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  } })
  await api.getDedupeComparison({ reportId: 'report-1', groupId: 'group-1', leftId: 'left', rightId: 'right' })
  await api.getDedupePreview({ reportId: 'report-1', groupId: 'group-1', textPath: 'notes/a.txt' })
  assert.equal(requests[0].url, '/api/v1/audit/dedupe/comparison?reportId=report-1&groupId=group-1&leftId=left&rightId=right')
  assert.equal(requests[1].url, '/api/v1/audit/dedupe/preview?reportId=report-1&groupId=group-1&textPath=notes%2Fa.txt')
  assert.equal(requests[0].method, 'GET')
  assert.equal(requests[1].method, 'GET')
})

test('web SSE shares one connection and releases it when all views unsubscribe', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const sources = []
  class Events {
    constructor(url) { this.url = url; this.listeners = new Map(); this.closed = false; sources.push(this) }
    addEventListener(name, listener) { this.listeners.set(name, listener) }
    dispatch(name, value) { this.listeners.get(name)({ data: JSON.stringify(value) }) }
    close() { this.closed = true }
  }
  const api = createWebRuntime({ EventSourceImpl: Events })
  const states = [], logs = []
  const removeState = api.onState(value => states.push(value))
  const removeLog = api.onRuntimeLog(value => logs.push(value))
  assert.equal(sources.length, 1)
  assert.equal(sources[0].url, '/api/v1/events')
  sources[0].dispatch('audit:state', { activeTask: 'dedupe' })
  sources[0].dispatch('runtime:log', { message: 'reading' })
  assert.deepEqual(states, [{ activeTask: 'dedupe' }])
  assert.deepEqual(logs, [{ message: 'reading' }])
  removeState()
  assert.equal(sources[0].closed, false)
  removeLog()
  assert.equal(sources[0].closed, true)
  const removeAgain = api.onState(() => {})
  assert.equal(sources.length, 2)
  removeAgain()
})

test('web SSE refreshes audit, AI, and library snapshots after a reconnect', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const sources = []
  const requests = []
  class Events {
    constructor() { this.listeners = new Map(); this.closed = false; sources.push(this) }
    addEventListener(name, listener) { this.listeners.set(name, listener) }
    open() { this.listeners.get('open')?.() }
    close() { this.closed = true }
  }
  const api = createWebRuntime({ EventSourceImpl: Events, fetchImpl: async url => {
    requests.push(url)
    return { ok: true, status: 200, json: async () => url.endsWith('/audit/state') ? { refreshed: 'audit' }
      : url.endsWith('/ai/state') ? { refreshed: 'ai' } : { refreshed: 'library' } }
  } })
  const states = [], aiStates = [], libraryChanges = []
  api.onState(value => states.push(value))
  api.ai.onState(value => aiStates.push(value))
  api.onLibraryChanged(value => libraryChanges.push(value))
  sources[0].open()
  sources[0].open()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests.sort(), ['/api/v1/ai/state', '/api/v1/audit/state', '/api/v1/library/bootstrap'])
  assert.deepEqual(states, [{ refreshed: 'audit' }])
  assert.deepEqual(aiStates, [{ refreshed: 'ai' }])
  assert.deepEqual(libraryChanges, [{ refreshed: 'library' }])
})

test('desktop adapter preserves preload events and review signatures', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const calls = []
  let removed = false
  const api = createDesktopRuntime({ saveReview: (...args) => { calls.push(args); return { saved: true } }, cancelRuntimeTask: async () => ({ status: 'not-found' }), onState: () => () => { removed = true } })
  const review = { decisions: {} }
  assert.deepEqual(await api.saveReview('dedupe', review), { saved: true })
  assert.deepEqual(calls, [['dedupe', review]])
  api.onState(() => {})()
  assert.equal(removed, true)
})

test('desktop bound source marker approvals preserve IPC arguments and nhentaiMetaRepairCount', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const { buildExecutionPreview } = require('../modules/audit/review_validator.js')
  const request = { taskType: 'anomaly', reportId: 'anomaly:bound-markers' }
  const report = { reportId: request.reportId, executable: true, anomalies: [{ id: 'nh-marker', action: {
    type: 'repair-nhentai-meta', repairKind: 'nhentai-meta-sync-from-current-source',
    bookId: 'nh-book', entryPath: 'meta.json', targetExists: false, identity: { id: '582321' }
  } }] }
  const review = { reportId: request.reportId, actionIds: ['nh-marker'] }
  const preview = buildExecutionPreview({ taskType: 'anomaly', report, review })
  assert.equal(preview.selectedCount, 1)
  assert.equal(preview.nhentaiMetaRepairCount, 1)
  assert.equal(preview.identityReplacementCount, 0)
  assert.equal(preview.orphanMetadataCount, 0)
  const execution = { success: true, taskType: 'anomaly', repairedCount: 1, nhentaiMetaRepairCount: 1 }
  for (const transport of ['preload', 'ipc']) {
    const calls = []
    const api = createDesktopRuntime(transport === 'ipc' ? { ipcRenderer: {
      invoke: async (channel, ...args) => {
        calls.push([channel, ...args])
        return channel === 'audit:get-execution-preview' ? preview : execution
      }
    } } : {
      getExecutionPreview: async (...args) => { calls.push(['audit:get-execution-preview', ...args]); return preview },
      executeApproved: async (...args) => { calls.push(['audit:execute-approved', ...args]); return execution }
    })
    assert.deepEqual(await api.getExecutionPreview(request), preview, transport)
    const result = await api.executeApproved(request)
    assert.deepEqual(result, execution, transport)
    assert.equal(result.nhentaiMetaRepairCount, 1, transport)
    assert.deepEqual(calls, [['audit:get-execution-preview', request], ['audit:execute-approved', request]], transport)
  }
})

test('desktop adapter initializes for the book-detail preload without app api', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const api = createDesktopRuntime({ ipcRenderer: { sendSync: () => '\\' } })

  assert.equal(api.runtime, 'desktop')
  assert.equal(api.pathSeparator, '\\')
  assert.equal(typeof api.cancelRuntimeTask, 'function')
})

test('desktop main-window adapter maps lock-state IPC when audit preload is absent', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const listeners = new Map()
  const ipc = {
    on: (channel, listener) => listeners.set(channel, listener),
    removeListener: channel => listeners.delete(channel),
    sendSync: () => '\\'
  }
  const api = createDesktopRuntime({ ipcRenderer: ipc, cancelRuntimeTask: async () => ({ status: 'not-found' }) })
  const states = []
  const unsubscribe = api.onState(value => states.push(value))
  listeners.get('audit:lock-state')({}, { auditRunning: true })
  assert.deepEqual(states, [{ lock: { auditRunning: true } }])
  unsubscribe()
  assert.equal(listeners.has('audit:lock-state'), false)
})

test('desktop runtime exposes shared library operations through preload IPC', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const calls = []
  const ipc = {
    sendSync: channel => channel === 'get-path-sep' ? '\\' : null,
    invoke: async (channel, ...args) => { calls.push([channel, args]); return true }
  }
  const api = createDesktopRuntime({ ipcRenderer: ipc, cancelRuntimeTask: async () => ({ status: 'not-found' }) })
  assert.equal(api.pathSeparator, '\\')
  await api.library.saveBook({ id: 'book-a' })
  await api.library.operation('get-ex-webpage', [{ url: 'https://e-hentai.org/' }])
  await api.library.operation('refresh-metadata', [{ bookId: 'book-a', url: 'https://exhentai.org/g/1/token/' }])
  await api.openLocalBook('C:\\library\\book.cbz')
  await api.library.openAudit()
  assert.deepEqual(calls, [
    ['save-book', [{ id: 'book-a' }]],
    ['get-ex-webpage', [{ url: 'https://e-hentai.org/' }]],
    ['refresh-metadata', [{ bookId: 'book-a', url: 'https://exhentai.org/g/1/token/' }]],
    ['open-local-book', ['C:\\library\\book.cbz']],
    ['audit:open-window', []]
  ])
})

test('desktop runtime prefers the explicit app API for main-window actions', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const calls = []
  const api = createDesktopRuntime({
    pathSeparator: '\\',
    cancelRuntimeTask: async () => ({ status: 'not-found' }),
    loadSetting: () => ({ language: 'zh-CN' }),
    aiTrace: {
      open: request => { calls.push(['aiTrace.open', request]); return { ok: true } }
    },
    library: {
      saveBook: book => { calls.push(['saveBook', book]); return true },
      operation: (name, args) => { calls.push(['operation', name, args]); return true }
    },
    openLocalBook: filepath => { calls.push(['openLocalBook', filepath]); return true },
    selectFolder: prompt => { calls.push(['selectFolder', prompt]); return 'C:\\library' },
    onLibraryChanged: listener => { calls.push(['onLibraryChanged']); listener({ bookId: 'book-a' }); return () => calls.push(['offLibraryChanged']) }
  })
  assert.equal(api.pathSeparator, '\\')
  assert.deepEqual(await api.loadSetting(), { language: 'zh-CN' })
  assert.deepEqual(await api.aiTrace.open({ runId: 'fixture' }), { ok: true })
  assert.equal(await api.library.saveBook({ id: 'book-a' }), true)
  assert.equal(await api.library.operation('delete-local-book', ['/tmp/book.cbz']), true)
  assert.equal(await api.openLocalBook('C:\\library\\book.cbz'), true)
  assert.equal(await api.selectFolder('Library'), 'C:\\library')
  const changes = []
  const unsubscribe = api.onLibraryChanged(value => changes.push(value))
  unsubscribe()
  assert.deepEqual(changes, [{ bookId: 'book-a' }])
  assert.deepEqual(calls, [
    ['aiTrace.open', { runId: 'fixture' }],
    ['saveBook', { id: 'book-a' }],
    ['operation', 'delete-local-book', ['/tmp/book.cbz']],
    ['openLocalBook', 'C:\\library\\book.cbz'],
    ['selectFolder', 'Library'],
    ['onLibraryChanged'],
    ['offLibraryChanged']
  ])
})

test('desktop main-window adapter maps audit bootstrap methods through generic IPC', async () => {
  const { createDesktopRuntime } = await loadModule('desktop.js')
  const calls = []
  const ipc = {
    invoke: async (channel, ...args) => { calls.push([channel, args]); return channel === 'load-setting' ? { language: 'zh-CN' } : 'zh-CN' },
    sendSync: () => '\\'
  }
  const api = createDesktopRuntime({ ipcRenderer: ipc, cancelRuntimeTask: async () => ({ status: 'not-found' }) })
  assert.deepEqual(await api.loadSetting(), { language: 'zh-CN' })
  assert.equal(await api.getLocale(), 'zh-CN')
  await api.getWorkspaceState()
  await api.openBookDetail({ bookId: 'book-a' })
  await api.showFile('C:\\library\\book-a.cbz')
  await api.openUrl('https://example.invalid/')
  assert.deepEqual(calls, [
    ['load-setting', []],
    ['get-locale', []],
    ['audit:get-workspace-state', []],
    ['book-detail:open-window', [{ bookId: 'book-a' }]],
    ['show-file', ['C:\\library\\book-a.cbz']],
    ['open-url', ['https://example.invalid/']]
  ])
})

test('renderer bridge uses the explicit app API when the generic IPC bridge is absent', async () => {
  const { createRendererBridge } = await loadModule('renderer.js')
  const calls = []
  const appApi = {
    pathSeparator: '\\',
    loadSetting: () => ({ language: 'zh-CN' }),
    library: {
      operation: (name, args) => { calls.push([name, args]); return true }
    }
  }
  const { ipcRenderer } = createRendererBridge({ runtime: { runtime: 'desktop' }, browser: { appApi } })
  assert.deepEqual(await ipcRenderer.invoke('load-setting'), { language: 'zh-CN' })
  assert.equal(await ipcRenderer.invoke('load-tag-translation'), true)
  assert.equal(await ipcRenderer.invoke('get-book-records', 'book-1'), true)
  assert.deepEqual(calls, [['load-tag-translation', []], ['get-book-records', ['book-1']]])
  assert.equal(ipcRenderer.sendSync('get-path-sep'), '\\')
  await assert.rejects(ipcRenderer.invoke('unsupported-channel'), /Unsupported desktop renderer action/)
})

test('web library and recovery requests preserve their server contracts and one client owner', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => url.endsWith('/settings') ? { pathSeparator: '\\' } : { ok: true } }
  } })
  await api.loadSetting()
  assert.equal(api.pathSeparator, '\\')
  await api.library.load(true)
  await api.library.getReader('book-a')
  await api.library.operation('get-ex-webpage', [{ url: 'https://e-hentai.org/' }])
  await api.pageRecovery.cleanup('recovery-a')
  assert.equal(requests[1].url, '/api/v1/library/load')
  assert.deepEqual(JSON.parse(requests[1].body), { scan: true, mode: 'deep' })
  assert.deepEqual(JSON.parse(requests[2].body), { bookId: 'book-a' })
  assert.deepEqual(JSON.parse(requests[3].body), { args: [{ url: 'https://e-hentai.org/' }] })
  assert.deepEqual(JSON.parse(requests[4].body), { recoveryId: 'recovery-a' })
  assert.equal(requests[4].url, '/api/v1/audit/page-recovery/cleanup')
  assert.equal(new Set(requests.map(request => request.headers['X-Client-Id'])).size, 1)
})

test('web library load forwards the explicit quick scan mode to the direct library operation', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  } })
  await api.library.load({ scan: true, mode: 'quick' })
  assert.equal(requests[0].url, '/api/v1/library/load')
  assert.deepEqual(JSON.parse(requests[0].body), { scan: true, mode: 'quick' })
})

test('renderer bridge preserves messages, runtime snapshots, menu actions and reader URLs', async () => {
  const { createRendererBridge } = await loadModule('renderer.js')
  const listeners = {}, operations = []
  const page = { id: 'book-a_1', index: 1, total: 1, filepath: '/api/v1/assets/page', relativePath: '001.jpg', width: 600, height: 900 }
  const thumb = { ...page, thumbId: 'thumb_book-a_1', thumbnailPath: '/api/v1/assets/thumb' }
  const runtime = {
    runtime: 'web', pathSeparator: '/',
    onRuntimeState: listener => { listeners.state = listener; return () => { delete listeners.state } },
    setProgressBar: async value => { operations.push(['native-progress', value]) },
    library: {
      onMessage: listener => { listeners.message = listener },
      onAction: listener => { listeners.action = listener; return () => { delete listeners.action } },
      getReader: async bookId => { assert.equal(bookId, 'book-a'); return { bookId, images: [page], thumbnails: [thumb] } },
      operation: async (name, args) => { operations.push([name, args]); return true },
      closeReader: async () => true
    }
  }
  const { ipcRenderer } = createRendererBridge({ runtime, browser: { location: { search: '' } } })
  const messages = [], actions = [], states = [], pages = [], thumbnails = []
  ipcRenderer.on('send-message', (_event, value) => messages.push(value))
  const removeAction = ipcRenderer.on('send-action', (_event, value) => actions.push(value))
  const removeState = ipcRenderer.on('runtime:state', (_event, value) => states.push(value))
  ipcRenderer.on('manga-image', (_event, value) => pages.push(value))
  ipcRenderer.on('manga-thumbnail-image', (_event, value) => thumbnails.push(value))
  listeners.message({ at: '2026-10-29', message: 'scan complete' })
  const state = { tasks: [{ operationId: 'import', module: 'library', task: 'import', status: 'running', phase: 'import', completed: 3, total: 10 }] }
  listeners.state(state)
  listeners.state({ tasks: [] })
  listeners.action({ action: 'setting' })
  assert.deepEqual(messages, ['scan complete'])
  assert.deepEqual(states, [state, { tasks: [] }])
  assert.deepEqual(actions, [{ action: 'setting' }], 'Runtime progress never becomes a menu action')
  await ipcRenderer.invoke('set-progress-bar', 0.3)
  assert.deepEqual(actions, [{ action: 'setting' }], 'Native progress does not emit a frontend progress alias')
  removeAction()
  removeState()
  assert.equal(listeners.action, undefined)
  assert.equal(listeners.state, undefined)
  assert.deepEqual(await ipcRenderer.invoke('load-manga-image-list', { id: 'book-a' }), [page])
  assert.deepEqual(pages, [page])
  assert.deepEqual(thumbnails, [thumb])
  await ipcRenderer.invoke('load-tag-translation')
  assert.deepEqual(operations, [['native-progress', 0.3], ['load-tag-translation', []]])
})

test('web book detail renderer restores stored navigation ids without putting them back in the URL', async () => {
  const { createRendererBridge } = await loadModule('renderer.js')
  const values = new Map([['emm:book-detail:context-1', 'book-a,book-b,book-c']])
  let replacedUrl
  const runtime = { runtime: 'web', pathSeparator: '/', library: {} }
  const browser = {
    location: { search: '?bookId=book-b&navigationContext=context-1', href: 'http://localhost/book-detail.html?bookId=book-b&navigationContext=context-1' },
    localStorage: { getItem: key => values.get(key) ?? null },
    history: { replaceState: (_state, _title, url) => { replacedUrl = String(url) } },
    close: () => {}
  }
  const { bookDetailApi } = createRendererBridge({ runtime, browser })
  assert.deepEqual(await bookDetailApi.getContext(), { bookId: 'book-b', navigationIds: ['book-a', 'book-b', 'book-c'] })
  await bookDetailApi.navigate({ bookId: 'book-c', navigationIds: ['book-a', 'book-b', 'book-c'] })
  const parsed = new URL(replacedUrl, 'http://localhost')
  assert.equal(parsed.searchParams.get('bookId'), 'book-c')
  assert.equal(parsed.searchParams.get('navigationContext'), 'context-1')
  assert.equal(parsed.searchParams.has('navigationIds'), false)
})

test('web runtime sends a runtime task cancel request through the shared API', async () => {
  const { createWebRuntime } = await loadModule('web.js')
  const requests = []
  const api = createWebRuntime({ fetchImpl: async (url, options) => {
    requests.push({ url, ...options })
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { status: 'cancelling' } }) }
  } })
  assert.deepEqual(await api.cancelRuntimeTask('scan-1'), { status: 'cancelling' })
  assert.equal(requests[0].url, '/api/v1/runtime/tasks/scan-1/cancel')
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].body, undefined)
})
