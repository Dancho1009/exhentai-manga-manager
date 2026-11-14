const aiMethods = [
  'saveConfig', 'testConnection', 'listModels', 'getAuthState', 'refreshUsage',
  'importOAuthJson', 'startLogin', 'reopenLogin', 'completeLogin', 'cancelLogin', 'logout', 'getResults', 'start',
  'discoverAndQueue', 'cancel', 'verifyCandidates'
]
const pageRecoveryMethods = [
  'fetch', 'searchNhentai', 'getNhentaiPageCount', 'searchJmComic', 'getJmComicPageCount',
  'getState', 'getLatest', 'listLatest', 'apply', 'applyBatch', 'cancel', 'cleanup'
]
// Both transports return the same DTOs. The HTTP boundary turns server errors
// into the code/message shape consumed by the shared Vue components.
export const createWebRuntime = ({
  baseUrl = '/api/v1', fetchImpl = globalThis.fetch.bind(globalThis),
  EventSourceImpl = globalThis.EventSource, browser = globalThis.window
} = {}) => {
  // Each open page owns its preview files and reader session.
  const clientId = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
  let authChecked = false
  let authPromise
  let bookDetailContextSerial = 0
  const parseResponse = async response => {
    if (response.status === 204) return null
    const value = await response.json()
    return value?.ok === true && Object.hasOwn(value, 'data') ? value.data : value
  }
  const login = async () => {
    if (!browser?.prompt) throw Object.assign(new Error('AUTH_REQUIRED'), { code: 'AUTH_REQUIRED', status: 401 })
    let message = '请输入 Web 访问密码'
    while (true) {
      const token = String(browser.prompt(message, '') || '')
      if (!token) throw Object.assign(new Error('AUTH_REQUIRED'), { code: 'AUTH_REQUIRED', status: 401 })
      const response = await fetchImpl(`${baseUrl}/auth/login`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })
      const value = await parseResponse(response)
      if (response.status === 401) {
        message = `${value.error.message}\n请重新输入 Web 访问密码`
        continue
      }
      if (!response.ok) {
        const detail = value?.error
        throw Object.assign(new Error(detail?.message || response.statusText), { code: detail?.code || 'AUTH_REQUIRED', status: response.status })
      }
      return
    }
  }
  const ensureSession = async () => {
    if (authChecked || !browser?.prompt) return
    if (!authPromise) authPromise = (async () => {
      const response = await fetchImpl(`${baseUrl}/auth/status`, { credentials: 'same-origin' })
      const status = await parseResponse(response)
      if (!response.ok) throw Object.assign(new Error('AUTH_STATUS_FAILED'), { code: 'AUTH_STATUS_FAILED', status: response.status })
      if (status?.required && !status.authenticated) await login()
      authChecked = true
    })().finally(() => { authPromise = undefined })
    return authPromise
  }
  const request = async (route, method = 'GET', body) => {
    await ensureSession()
    const send = () => fetchImpl(`${baseUrl}${route}`, {
      method, credentials: 'same-origin',
      headers: { 'X-Client-Id': clientId, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    let response = await send()
    if (response.status === 401 && browser?.prompt) {
      authChecked = false
      await ensureSession()
      response = await send()
    }
    const value = await parseResponse(response)
    if (!response.ok) {
      const detail = value?.error
      throw Object.assign(new Error(detail?.message || value?.message || response.statusText), {
        code: detail?.code || detail || 'HTTP_ERROR', status: response.status, details: detail?.details
      })
    }
    return value
  }
  const post = (route, value = {}) => request(route, 'POST', value)
  const getQuery = (route, value = {}) => {
    const query = new URLSearchParams(Object.entries(value).filter(([, item]) => item !== undefined && item !== null).map(([key, item]) => [key, String(item)]))
    return request(`${route}${query.toString() ? `?${query}` : ''}`)
  }
  const listeners = new Map()
  let events
  let eventsConnected = false
  const emit = (channel, payload) => {
    for (const listener of listeners.get(channel) || []) listener(payload)
  }
  const subscribe = (channel, listener) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set())
    listeners.get(channel).add(listener)
    const openEvents = () => {
      if (events || ![...listeners.values()].some(items => items.size)) return
      events = new EventSourceImpl(`${baseUrl}/events`, { withCredentials: true })
      for (const name of ['runtime:log', 'runtime:state', 'audit:state', 'ai:state', 'ai:auth-state', 'ai-trace:events', 'ai:trace', 'library:changed', 'book:changed', 'setting:changed', 'translation:changed']) {
        events.addEventListener(name, event => emit(name, JSON.parse(event.data)))
      }
      // The server sends current state on each connection, including reconnects.
      events.addEventListener('open', () => {
        emit('connection', 'connected')
        if (!eventsConnected) {
          eventsConnected = true
          return
        }
        Promise.all([request('/audit/state'), request('/ai/state'), request('/library/bootstrap')])
          .then(([state, aiState, library]) => {
            emit('audit:state', state)
            emit('ai:state', aiState)
            emit('library:changed', library)
          })
          .catch(error => emit('connection-error', error))
      })
      events.addEventListener('error', () => emit('connection', 'reconnecting'))
    }
    if (browser?.prompt) void ensureSession().then(openEvents).catch(error => emit('connection-error', error))
    else openEvents()
    return () => {
      listeners.get(channel).delete(listener)
      if ([...listeners.values()].every(items => items.size === 0)) {
        events?.close()
        events = undefined
      }
    }
  }
  const openPage = (page, selection = {}) => {
    const querySelection = { ...selection }
    if (page === '/book-detail.html' && Array.isArray(selection.navigationIds) && selection.navigationIds.length > 0 && browser?.localStorage) {
      const contextKey = `${clientId}-${Date.now().toString(36)}-${++bookDetailContextSerial}`
      browser.localStorage.setItem(`emm:book-detail:${contextKey}`, selection.navigationIds.join(','))
      delete querySelection.navigationIds
      querySelection.navigationContext = contextKey
    }
    const query = new URLSearchParams(Object.entries(querySelection).filter(([, value]) => value != null).map(([key, value]) => [key, String(value)]))
    browser.open(`${page}?${query}`, '_blank', 'noopener')
    return Promise.resolve()
  }
  const desktopOnly = name => Promise.reject(Object.assign(new Error(`此操作仅在桌面版可用：${name}`), { code: 'DESKTOP_ONLY' }))
  const api = {
    runtime: 'web',
    capabilities: { nativeFilePicker: false, showFile: false },
    pathSeparator: '/',
    getRuntime: () => request('/runtime'),
    storage: {
      listDirectories: value => getQuery('/storage/directories', { path: value }),
      listMetadataFiles: () => request('/storage/metadata-files')
    },
    loadSetting: async () => {
      const setting = await request('/settings')
      api.pathSeparator = setting.pathSeparator || '/'
      return setting
    },
    getLocale: () => request('/locale'),
    getWorkspaceState: () => request('/audit/state'),
    getReport: taskType => request(`/audit/reports/${encodeURIComponent(taskType)}`),
    getReview: taskType => request(`/audit/reviews/${encodeURIComponent(taskType)}`),
    getRuntimeState: () => request('/runtime/state'),
    getRuntimeLogs: (limit = 400, filter = {}) => getQuery('/runtime/logs', { limit, module: filter.module, level: filter.level }),
    runtimeData: {
      getSummary: () => request('/runtime/data/summary'),
      getPolicy: () => request('/runtime/data/policy'),
      savePolicy: policy => request('/runtime/data/policy', 'PUT', policy),
      cleanCategory: (category, force = false) => post('/runtime/data/clean', { category, force }),
      forceClear: () => post('/runtime/data/force-clear')
    },
    cancelRuntimeTask: operationId => request(`/runtime/tasks/${encodeURIComponent(operationId)}/cancel`, 'POST'),
    getBookPreview: bookId => request(`/audit/books/${encodeURIComponent(bookId)}/preview`),
    buildManualSourceAction: value => post('/audit/manual-source-action', value),
    openBookDetail: value => openPage('/book-detail.html', value),
    startAnomaly: value => post('/audit/tasks/anomaly', value),
    startDedupe: value => post('/audit/tasks/dedupe', value),
    getDedupeComparison: value => getQuery('/audit/dedupe/comparison', value),
    getDedupePreview: value => getQuery('/audit/dedupe/preview', value),
    cleanupDedupePreview: () => post('/audit/preview/cleanup'),
    getDedupeHistory: () => request('/audit/history'),
    cancelActive: () => post('/audit/tasks/cancel'),
    clearInspectionRecords: () => post('/audit/clear'),
    saveReview: (taskType, review) => request(`/audit/reviews/${encodeURIComponent(taskType)}`, 'PUT', review),
    prepareSafeActions: () => post('/audit/prepare-safe-actions'),
    getExecutionPreview: value => post('/audit/execution/preview', value),
    executeApproved: value => post('/audit/execution', value),
    showFile: filepath => Promise.resolve(browser.prompt('服务器文件路径（可复制）', filepath)),
    openLocalBook: filepath => Promise.resolve(browser.prompt('服务器文件路径（可复制）', filepath)),
    selectFolder: title => Promise.resolve(browser.prompt(`${title || '选择路径'}（服务器路径）`, '')),
    selectFile: title => Promise.resolve(browser.prompt(`${title || '选择文件'}（服务器路径）`, '')),
    getDefaultMangaReader: () => Promise.resolve(''),
    enableLanBrowsing: () => desktopOnly('enable-LAN-browsing'),
    exportDatabase: () => post('/storage/export-metadata'),
    importDatabase: sqlitePath => post('/storage/import-metadata', { sqlitePath }),
    importSqlite: (bookList, sqlitePath) => post('/storage/import-sqlite', { bookList, sqlitePath }),
    openUrl: url => { browser.open(url, '_blank', 'noopener,noreferrer'); return Promise.resolve() },
    copyTextToClipboard: value => {
      if (browser.navigator.clipboard) return browser.navigator.clipboard.writeText(value)
      const input = browser.document.createElement('textarea')
      input.value = value
      browser.document.body.appendChild(input)
      input.select()
      const copied = browser.document.execCommand('copy')
      input.remove()
      if (!copied) browser.prompt('复制以下内容', value)
      return Promise.resolve()
    },
    readTextFromClipboard: () => browser.navigator.clipboard
      ? browser.navigator.clipboard.readText() : Promise.resolve(browser.prompt('粘贴剪贴板内容', '') || ''),
    copyImageToClipboard: async value => {
      const blob = await (await browser.fetch(value)).blob()
      const image = await browser.createImageBitmap(blob)
      const canvas = browser.document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      canvas.getContext('2d').drawImage(image, 0, 0)
      image.close()
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      return browser.navigator.clipboard.write([new browser.ClipboardItem({ 'image/png': png })])
    },
    updateWindowTitle: value => {
      browser.document.title = value ? `${value} | exhentai-manga-manager` : 'exhentai-manga-manager'
    },
    switchFullscreen: () => browser.document.fullscreenElement
      ? browser.document.exitFullscreen() : browser.document.documentElement.requestFullscreen(),
    selectQuarantine: defaultPath => Promise.resolve(browser.prompt('隔离目录（服务器路径）', defaultPath || '')),
    onState: listener => subscribe('audit:state', listener),
    onRuntimeState: listener => subscribe('runtime:state', listener),
    // A { type: 'snapshot', entries } payload replaces history; a log record appends.
    onRuntimeLog: listener => subscribe('runtime:log', listener),
    onLibraryChanged: listener => subscribe('library:changed', listener),
    onConnectionState: listener => subscribe('connection', listener),
    setProgressBar: value => value,
    library: {
      getBootstrap: () => request('/library/bootstrap'),
      load: request => {
        const loadRequest = typeof request === 'boolean'
          ? { scan: request, mode: request ? 'deep' : 'quick' }
          : request || { scan: false }
        return post('/library/load', loadRequest)
      },
      saveSetting: setting => request('/settings', 'PUT', setting),
      getCollections: () => request('/collections'),
      saveCollections: collections => request('/collections', 'PUT', { collections }),
      getBook: bookId => request(`/library/books/${encodeURIComponent(bookId)}`),
      searchBooks: value => post('/library/search', value),
      getTagCatalog: () => request('/library/tags'),
      saveBook: book => post('/library/save', { book }),
      incrementReadCount: bookId => post('/library/read-count', { bookId }),
      getReader: async value => {
        const bookId = typeof value === 'object' ? value?.id : value
        try {
          const result = await post('/library/reader', { bookId })
          for (const image of result.images || []) emit('manga-image', image)
          for (const thumbnail of result.thumbnails || []) emit('manga-thumbnail-image', thumbnail)
          return result
        } catch (error) {
          emit('manga-load-error', { message: error.message })
          throw error
        }
      },
      closeReader: () => post('/library/reader/close'),
      operation: (name, args) => post(`/library/operation/${encodeURIComponent(name)}`, { args }),
      onBookChanged: listener => subscribe('book:changed', listener),
      onSettingChanged: listener => subscribe('setting:changed', listener),
      onTranslationChanged: listener => subscribe('translation:changed', listener),
      onReaderImage: listener => subscribe('manga-image', listener),
      onReaderThumbnail: listener => subscribe('manga-thumbnail-image', listener),
      onReaderError: listener => subscribe('manga-load-error', listener),
      onMessage: () => () => {},
      onAction: () => () => {},
      openAudit: () => openPage('/audit.html')
    },
    ai: {
      getConfig: () => request('/ai/config'),
      getState: () => request('/ai/state'),
      ...Object.fromEntries(aiMethods.map(name => [name, value => post(`/ai/${name}`, value)])),
      discover: value => post('/ai/discover', value),
      discoverAndQueue: value => post('/ai/discover', value),
      startLogin: value => post('/ai/oauth/start', value),
      openUsagePage: () => api.openUrl('https://chatgpt.com/settings/usage'),
      onState: listener => subscribe('ai:state', listener),
      onAuthState: listener => subscribe('ai:auth-state', listener)
    },
    aiTrace: {
      bootstrap: async () => ({ setting: await api.loadSetting(), locale: await api.getLocale(), selection: Object.fromEntries(new URLSearchParams(browser.location.search)) }),
      getRun: runId => request(`/ai/traces/${encodeURIComponent(runId)}`),
      snapshot: value => post('/ai-trace/snapshot', value),
      readText: value => post('/ai-trace/readText', value),
      export: value => {
        const link = browser.document.createElement('a')
        link.href = `${baseUrl}/ai-trace/export?${new URLSearchParams(value)}`
        link.download = ''
        link.click()
        return Promise.resolve()
      },
      open: selection => openPage('/ai-inspector.html', selection),
      onEvents: listener => subscribe('ai:trace', listener),
      onSelect: () => () => {}
    },
    pageRecovery: Object.fromEntries(pageRecoveryMethods.map(name => [name, value => post(`/audit/page-recovery/${name}`,
      ['getState', 'cancel', 'cleanup'].includes(name) ? { recoveryId: value } : value)]))
  }
  return api
}
