const { contextBridge, ipcRenderer, webFrame } = require('electron')

contextBridge.exposeInMainWorld('aiApi', {
  traceSnapshot: request => ipcRenderer.invoke('ai-trace:snapshot', request),
  openTrace: request => ipcRenderer.invoke('ai-trace:open', request),
  getConfig: () => ipcRenderer.invoke('ai:get-config'),
  saveConfig: request => ipcRenderer.invoke('ai:save-config', request),
  testConnection: request => ipcRenderer.invoke('ai:test-connection', request),
  listModels: request => ipcRenderer.invoke('ai:list-models', request),
  getAuthState: request => ipcRenderer.invoke('ai:get-auth-state', request),
  refreshUsage: request => ipcRenderer.invoke('ai:refresh-usage', request),
  openUsagePage: request => ipcRenderer.invoke('ai:open-usage-page', request),
  importOAuthJson: request => ipcRenderer.invoke('ai:import-oauth-json', request),
  startLogin: request => ipcRenderer.invoke('ai:start-login', request),
  reopenLogin: () => ipcRenderer.invoke('ai:reopen-login'),
  cancelLogin: () => ipcRenderer.invoke('ai:cancel-login'),
  logout: request => ipcRenderer.invoke('ai:logout', request),
  onAuthState: listener => {
    const wrapped = (_event, value) => listener(value)
    ipcRenderer.on('ai:auth-state', wrapped)
    return () => ipcRenderer.removeListener('ai:auth-state', wrapped)
  },
  getState: () => ipcRenderer.invoke('ai:get-state'),
  getResults: request => ipcRenderer.invoke('ai:get-results', request),
  start: request => ipcRenderer.invoke('ai:start', request),
  cancel: () => ipcRenderer.invoke('ai:cancel'),
  verifyCandidates: request => ipcRenderer.invoke('ai:verify-candidates', request),
  onState: listener => {
    const wrapped = (_event, value) => listener(value)
    ipcRenderer.on('ai:state', wrapped)
    return () => ipcRenderer.removeListener('ai:state', wrapped)
  }
})

const call = channel => (...args) => ipcRenderer.invoke(channel, ...args)
const listen = (channel, map = value => value) => listener => {
  const wrapped = (_event, value) => listener(map(value))
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.removeListener(channel, wrapped)
}
const libraryChannels = {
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
const libraryOperation = (name, args = []) => {
  const channel = libraryChannels[name]
  if (!channel) return Promise.reject(Object.assign(new Error(`Unsupported library operation: ${name}`), { code: 'LIBRARY_OPERATION_UNAVAILABLE' }))
  return ipcRenderer.invoke(channel, ...args)
}

// Main-window IPC is exposed through named domain methods. The renderer
// adapter consumes this allowlisted surface instead of arbitrary channels.
contextBridge.exposeInMainWorld('appApi', {
  pathSeparator: '\\',
  aiTrace: {
    bootstrap: call('ai-trace:bootstrap'),
    snapshot: call('ai-trace:snapshot'),
    open: call('ai-trace:open'),
    readText: call('ai-trace:read-text'),
    export: call('ai-trace:export'),
    onEvents: listen('ai-trace:events'),
    onSelect: listen('ai-trace:select')
  },
  loadSetting: call('load-setting'),
  getLocale: call('get-locale'),
  getWorkspaceState: call('audit:get-workspace-state'),
  getReport: call('audit:get-report'),
  getReview: call('audit:get-review'),
  getRuntimeState: call('runtime:get-state'),
  getDataDirectory: call('runtime:get-data-directory'),
  migrateDataDirectory: call('runtime:migrate-data-directory'),
  getRuntimeLogs: call('runtime:get-logs'),
  getRuntimeDataSummary: call('runtime:data-summary'),
  getRuntimeDataPolicy: call('runtime:data-policy'),
  saveRuntimeDataPolicy: call('runtime:data-save-policy'),
  cleanRuntimeDataCategory: call('runtime:data-clean-category'),
  forceClearRuntimeData: call('runtime:data-force-clear'),
  cancelRuntimeTask: call('runtime:cancel-task'),
  getBookPreview: call('audit:get-book-preview'),
  buildManualSourceAction: call('audit:build-manual-source-action'),
  openBookDetail: call('book-detail:open-window'),
  startAnomaly: call('audit:start-anomaly'),
  startDedupe: call('audit:start-dedupe'),
  getDedupeComparison: call('audit:dedupe-comparison'),
  getDedupePreview: call('audit:dedupe-preview'),
  cleanupDedupePreview: call('audit:dedupe-preview-cleanup'),
  getDedupeHistory: call('audit:dedupe-history'),
  cancelActive: call('audit:cancel-active'),
  clearInspectionRecords: call('audit:clear-inspection-records'),
  saveReview: (taskType, review) => ipcRenderer.invoke('audit:save-review', { taskType, review }),
  prepareSafeActions: call('audit:prepare-safe-actions'),
  getExecutionPreview: call('audit:get-execution-preview'),
  executeApproved: call('audit:execute-approved'),
  showFile: call('show-file'),
  openUrl: call('open-url'),
  selectQuarantine: call('audit:select-quarantine'),
  onState: listen('audit:lock-state', value => ({ lock: value })),
  onRuntimeState: listen('runtime:state'),
  onRuntimeLog: listen('runtime:log'),
  onLibraryChanged: listener => {
    const offAudit = listen('audit:library-changed')(listener)
    const offBookDetail = listen('book-detail:library-changed')(listener)
    return () => { offAudit(); offBookDetail() }
  },
  library: {
    getBootstrap: call('book-detail:get-bootstrap'),
    load: call('load-book-list'),
    saveSetting: call('save-setting'),
    getCollections: call('load-collection-list'),
    saveCollections: call('save-collection-list'),
    getBook: call('book-detail:get-book'),
    searchBooks: call('book-detail:search-books'),
    getTagCatalog: call('book-detail:get-tag-catalog'),
    saveBook: call('save-book'),
    incrementReadCount: call('increment-read-count'),
    getReader: call('load-manga-image-list'),
    closeReader: call('release-sendimagelock'),
    openAudit: call('audit:open-window'),
    operation: libraryOperation,
    onBookChanged: listen('book-detail:book-changed'),
    onSettingChanged: listen('book-detail:setting-changed'),
    onTranslationChanged: listen('book-detail:translation-changed'),
    onReaderImage: listen('manga-image'),
    onReaderThumbnail: listen('manga-thumbnail-image'),
    onReaderError: listen('manga-load-error'),
    onMessage: listen('send-message', value => typeof value === 'string' ? value : value?.message),
    onAction: listen('send-action')
  },
  openLocalBook: call('open-local-book'),
  copyTextToClipboard: call('copy-text-to-clipboard'),
  readTextFromClipboard: call('read-text-from-clipboard'),
  copyImageToClipboard: call('copy-image-to-clipboard'),
  updateWindowTitle: call('update-window-title'),
  switchFullscreen: call('switch-fullscreen'),
  setProgressBar: call('set-progress-bar'),
  selectFolder: call('select-folder'),
  selectFile: call('select-file'),
  getDefaultMangaReader: call('get-default-manga-reader'),
  enableLanBrowsing: call('enable-LAN-browsing'),
  exportDatabase: call('export-database'),
  importDatabase: call('import-database'),
  importSqlite: call('import-sqlite')
})

contextBridge.exposeInMainWorld('electronFunction', {
  'get-zoom-level': () => webFrame.getZoomLevel(),
  'set-zoom-level': (level) => webFrame.setZoomLevel(level),
  'insert-css': (css) => webFrame.insertCSS(css, { cssOrigin: 'user' }),
})
