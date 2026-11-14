const unavailable = name => {
  const error = new Error(`Audit runtime method is unavailable: ${name}`)
  error.code = 'RUNTIME_UNAVAILABLE'
  return Promise.reject(error)
}

const bindMethod = (source, name) => typeof source?.[name] === 'function'
  ? source[name].bind(source)
  : (..._args) => unavailable(name)

const createNamespace = (source, names) => names.reduce((namespace, name) => {
  namespace[name] = bindMethod(source, name)
  return namespace
}, {})

const createIpcMethod = (ipc, name, channel = name) => (...args) => {
  if (typeof ipc?.invoke !== 'function') return unavailable(`library.${name}`)
  return ipc.invoke(channel, ...args)
}

// Prefer the explicit preload surface. The IPC fallback exists only for
// audit/book-detail profiles that have not migrated to appApi yet.
const createSourceMethod = (source, ipc, name, channel = name) => typeof source?.[name] === 'function'
  ? source[name].bind(source)
  : createIpcMethod(ipc, name, channel)

const createIpcListener = (ipc, channel, map = value => value) => listener => {
  if (typeof ipc?.on !== 'function') return () => {}
  const handler = (event, value) => listener(map(value, event))
  ipc.on(channel, handler)
  return () => {
    if (typeof ipc.removeListener === 'function') ipc.removeListener(channel, handler)
  }
}

const libraryIpcChannels = {
  'force-gene-book-list': 'force-gene-book-list',
  'patch-local-metadata': 'patch-local-metadata',
  'patch-local-metadata-by-book': 'patch-local-metadata-by-book',
  'refresh-metadata': 'refresh-metadata',
  'metadata-refresh-batch': 'metadata-refresh-batch',
  'get-ehviewer-data': 'get-ehviewer-data',
  'nhentai-search': 'nhentai-search',
  'nhentai-metadata': 'nhentai-metadata',
  'nhentai-comments': 'nhentai-comments',
  'ehentai:get-availability': 'ehentai:get-availability',
  'ehentai:get-metadata': 'ehentai:get-metadata',
  'ehentai:get-page': 'ehentai:get-page',
  'get-ex-webpage': 'get-ex-webpage',
  'post-data-ex': 'post-data-ex',
  'get-folder-tree': 'get-folder-tree',
  'get-book-records': 'get-book-records',
  'delete-local-book': 'delete-local-book',
  'move-local-book': 'move-local-book',
  'use-new-cover': 'use-new-cover',
  'delete-image': 'delete-image',
  'update-tag-translation': 'update-tag-translation',
  'load-tag-translation': 'load-tag-translation'
}

const createDesktopLibrary = (source, ipc) => {
  if (source?.library) return source.library
  return {
    getBootstrap: createIpcMethod(ipc, 'getBootstrap', 'book-detail:get-bootstrap'),
    load: createIpcMethod(ipc, 'load', 'load-book-list'),
    saveSetting: createIpcMethod(ipc, 'saveSetting', 'save-setting'),
    getCollections: createIpcMethod(ipc, 'getCollections', 'load-collection-list'),
    saveCollections: createIpcMethod(ipc, 'saveCollections', 'save-collection-list'),
    getBook: createIpcMethod(ipc, 'getBook', 'book-detail:get-book'),
    searchBooks: createIpcMethod(ipc, 'searchBooks', 'book-detail:search-books'),
    getTagCatalog: createIpcMethod(ipc, 'getTagCatalog', 'book-detail:get-tag-catalog'),
    saveBook: createIpcMethod(ipc, 'saveBook', 'save-book'),
    incrementReadCount: createIpcMethod(ipc, 'incrementReadCount', 'increment-read-count'),
    getReader: createIpcMethod(ipc, 'getReader', 'load-manga-image-list'),
    closeReader: createIpcMethod(ipc, 'closeReader', 'release-sendimagelock'),
    onReaderImage: createIpcListener(ipc, 'manga-image'),
    onReaderThumbnail: createIpcListener(ipc, 'manga-thumbnail-image'),
    onReaderError: createIpcListener(ipc, 'manga-load-error'),
    openAudit: createIpcMethod(ipc, 'openAudit', 'audit:open-window'),
    operation: (name, args = []) => {
      const channel = libraryIpcChannels[name]
      if (!channel) return unavailable(`library.operation.${name}`)
      return createIpcMethod(ipc, name, channel)(...args)
    },
    onBookChanged: createIpcListener(ipc, 'book-detail:book-changed'),
    onSettingChanged: createIpcListener(ipc, 'book-detail:setting-changed'),
    onTranslationChanged: createIpcListener(ipc, 'book-detail:translation-changed'),
    onMessage: createIpcListener(ipc, 'send-message', value => typeof value === 'string' ? value : value?.message),
    onAction: createIpcListener(ipc, 'send-action')
  }
}

const auditMethods = [
  'loadSetting', 'getLocale', 'getWorkspaceState', 'getReport', 'getReview',
  'getBookPreview', 'buildManualSourceAction', 'openBookDetail', 'startAnomaly', 'startDedupe',
  'getDedupeComparison', 'getDedupePreview', 'cleanupDedupePreview', 'getDedupeHistory',
  'cancelActive', 'clearInspectionRecords', 'saveReview', 'prepareSafeActions',
  'getExecutionPreview', 'executeApproved', 'showFile', 'openUrl', 'selectQuarantine'
]
const auditIpcChannels = {
  loadSetting: 'load-setting',
  getLocale: 'get-locale',
  getWorkspaceState: 'audit:get-workspace-state',
  getReport: 'audit:get-report',
  getReview: 'audit:get-review',
  getBookPreview: 'audit:get-book-preview',
  buildManualSourceAction: 'audit:build-manual-source-action',
  openBookDetail: 'book-detail:open-window',
  startAnomaly: 'audit:start-anomaly',
  startDedupe: 'audit:start-dedupe',
  getDedupeComparison: 'audit:dedupe-comparison',
  getDedupePreview: 'audit:dedupe-preview',
  cleanupDedupePreview: 'audit:dedupe-preview-cleanup',
  getDedupeHistory: 'audit:dedupe-history',
  cancelActive: 'audit:cancel-active',
  clearInspectionRecords: 'audit:clear-inspection-records',
  saveReview: 'audit:save-review',
  prepareSafeActions: 'audit:prepare-safe-actions',
  getExecutionPreview: 'audit:get-execution-preview',
  executeApproved: 'audit:execute-approved',
  showFile: 'show-file',
  openUrl: 'open-url',
  selectQuarantine: 'audit:select-quarantine'
}
const aiMethods = [
  'getConfig', 'saveConfig', 'testConnection', 'listModels', 'getAuthState', 'refreshUsage',
  'openUsagePage', 'importOAuthJson', 'startLogin', 'reopenLogin', 'cancelLogin', 'logout',
  'getState', 'getResults', 'start', 'discoverAndQueue', 'cancel', 'verifyCandidates'
]
const pageRecoveryMethods = [
  'fetch', 'searchNhentai', 'getNhentaiPageCount', 'searchJmComic', 'getJmComicPageCount',
  'getState', 'getLatest', 'listLatest', 'apply', 'applyBatch', 'cancel', 'cleanup'
]
const aiTraceMethods = ['bootstrap', 'snapshot', 'open', 'readText', 'export']

export const hasDesktopRuntime = (host = globalThis.window) => Boolean(host?.appApi || host?.auditApi || host?.aiTraceApi || host?.ipcRenderer)

export const createDesktopRuntime = (source = globalThis.window?.appApi || globalThis.window?.auditApi) => {
  const api = source || {}
  const ipc = api.ipcRenderer || globalThis.window?.ipcRenderer
  const ai = api.ai || globalThis.window?.aiApi
  const aiTrace = globalThis.window?.aiTraceApi || api.aiTrace
  const audit = createNamespace(api, auditMethods)
  for (const name of auditMethods) {
    if (typeof api[name] !== 'function') audit[name] = createIpcMethod(ipc, name, auditIpcChannels[name])
  }
  return {
    runtime: 'desktop',
    capabilities: { nativeFilePicker: true, showFile: true },
    pathSeparator: api.pathSeparator || (typeof ipc?.sendSync === 'function' ? ipc.sendSync('get-path-sep') : '\\'),
    ...audit,
    getRuntimeState: typeof api.getRuntimeState === 'function' ? api.getRuntimeState.bind(api) : createIpcMethod(ipc, 'getRuntimeState', 'runtime:get-state'),
    getRuntimeLogs: typeof api.getRuntimeLogs === 'function' ? api.getRuntimeLogs.bind(api) : createIpcMethod(ipc, 'getRuntimeLogs', 'runtime:get-logs'),
    runtimeData: {
      getSummary: createSourceMethod(api, ipc, 'getRuntimeDataSummary', 'runtime:data-summary'),
      getPolicy: createSourceMethod(api, ipc, 'getRuntimeDataPolicy', 'runtime:data-policy'),
      savePolicy: createSourceMethod(api, ipc, 'saveRuntimeDataPolicy', 'runtime:data-save-policy'),
      cleanCategory: (category, force = false) => createSourceMethod(api, ipc, 'cleanRuntimeDataCategory', 'runtime:data-clean-category')(category, force),
      forceClear: createSourceMethod(api, ipc, 'forceClearRuntimeData', 'runtime:data-force-clear')
    },
    cancelRuntimeTask: bindMethod(api, 'cancelRuntimeTask'),
    getDataDirectory: createSourceMethod(api, ipc, 'getDataDirectory', 'runtime:get-data-directory'),
    migrateDataDirectory: createSourceMethod(api, ipc, 'migrateDataDirectory', 'runtime:migrate-data-directory'),
    onRuntimeState: typeof api.onRuntimeState === 'function' ? api.onRuntimeState : createIpcListener(ipc, 'runtime:state'),
    onRuntimeLog: typeof api.onRuntimeLog === 'function' ? api.onRuntimeLog : createIpcListener(ipc, 'runtime:log'),
    library: createDesktopLibrary(api, ipc),
    openLocalBook: createSourceMethod(api, ipc, 'openLocalBook', 'open-local-book'),
    copyTextToClipboard: createSourceMethod(api, ipc, 'copyTextToClipboard', 'copy-text-to-clipboard'),
    readTextFromClipboard: createSourceMethod(api, ipc, 'readTextFromClipboard', 'read-text-from-clipboard'),
    copyImageToClipboard: createSourceMethod(api, ipc, 'copyImageToClipboard', 'copy-image-to-clipboard'),
    updateWindowTitle: createSourceMethod(api, ipc, 'updateWindowTitle', 'update-window-title'),
    switchFullscreen: createSourceMethod(api, ipc, 'switchFullscreen', 'switch-fullscreen'),
    setProgressBar: createSourceMethod(api, ipc, 'setProgressBar', 'set-progress-bar'),
    ai: {
      ...createNamespace(ai, aiMethods),
      onAuthState: listener => ai?.onAuthState ? ai.onAuthState(listener) : () => {},
      onState: listener => ai?.onState ? ai.onState(listener) : () => {}
    },
    aiTrace: {
      ...createNamespace(aiTrace, aiTraceMethods),
      onEvents: listener => aiTrace?.onEvents ? aiTrace.onEvents(listener) : () => {},
      onSelect: listener => aiTrace?.onSelect ? aiTrace.onSelect(listener) : () => {}
    },
    pageRecovery: createNamespace(api.pageRecovery, pageRecoveryMethods),
    onState: listener => typeof api.onState === 'function'
      ? api.onState(listener)
      : createIpcListener(ipc, 'audit:lock-state')(value => listener({ lock: value })),
    onLibraryChanged: listener => {
      if (typeof api.onLibraryChanged === 'function') return api.onLibraryChanged(listener)
      const offAudit = createIpcListener(ipc, 'audit:library-changed')(listener)
      const offBookDetail = createIpcListener(ipc, 'book-detail:library-changed')(listener)
      return () => { offAudit(); offBookDetail() }
    },
    selectFolder: createSourceMethod(api, ipc, 'selectFolder', 'select-folder'),
    selectFile: createSourceMethod(api, ipc, 'selectFile', 'select-file'),
    getDefaultMangaReader: createSourceMethod(api, ipc, 'getDefaultMangaReader', 'get-default-manga-reader'),
    enableLanBrowsing: createSourceMethod(api, ipc, 'enableLanBrowsing', 'enable-LAN-browsing'),
    exportDatabase: createSourceMethod(api, ipc, 'exportDatabase', 'export-database'),
    importDatabase: createSourceMethod(api, ipc, 'importDatabase', 'import-database'),
    importSqlite: createSourceMethod(api, ipc, 'importSqlite', 'import-sqlite')
  }
}

