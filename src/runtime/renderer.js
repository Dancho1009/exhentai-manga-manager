// The existing main view and reader share the same actions in both hosts.
// Only platform actions (clipboard, windows and fullscreen) stay in the adapter.
const libraryOperations = new Set([
  'force-gene-book-list', 'patch-local-metadata', 'patch-local-metadata-by-book',
  'refresh-metadata', 'metadata-refresh-batch',
  'get-ehviewer-data', 'nhentai-search', 'nhentai-metadata', 'nhentai-comments',
  'ehentai:get-availability', 'ehentai:get-metadata', 'ehentai:get-page',
  'get-ex-webpage', 'post-data-ex', 'get-folder-tree', 'delete-local-book',
  'get-book-records',
  'move-local-book', 'use-new-cover', 'delete-image', 'update-tag-translation', 'load-tag-translation'
])

const createDesktopRendererIpc = api => {
  const invoke = async (channel, ...args) => {
    const [value] = args
    switch (channel) {
      case 'load-setting': return api.loadSetting(...args)
      case 'save-setting': return api.library.saveSetting(value)
      case 'get-locale': return api.getLocale(...args)
      case 'runtime:get-state': return api.getRuntimeState(...args)
      case 'runtime:get-logs': return api.getRuntimeLogs(...args)
      case 'runtime:cancel-task': return api.cancelRuntimeTask(...args)
      case 'runtime:get-data-directory': return api.getDataDirectory(...args)
      case 'runtime:migrate-data-directory': return api.migrateDataDirectory(value)
      case 'load-book-list': return api.library.load(value)
      case 'load-collection-list': return api.library.getCollections(...args)
      case 'save-collection-list': return api.library.saveCollections(value)
      case 'save-book': return api.library.saveBook(value)
      case 'increment-read-count': return api.library.incrementReadCount(value)
      case 'audit:open-window': return api.library.openAudit(...args)
      case 'book-detail:open-window': return api.openBookDetail(value)
      case 'open-url': return api.openUrl(value)
      case 'show-file': return api.showFile(value)
      case 'select-folder': return api.selectFolder(value)
      case 'select-file': return api.selectFile(value)
      case 'copy-text-to-clipboard': return api.copyTextToClipboard(value)
      case 'read-text-from-clipboard': return api.readTextFromClipboard(...args)
      case 'copy-image-to-clipboard': return api.copyImageToClipboard(value)
      case 'update-window-title': return api.updateWindowTitle(value)
      case 'switch-fullscreen': return api.switchFullscreen(...args)
      case 'set-progress-bar': return api.setProgressBar(value)
      case 'load-manga-image-list': return api.library.getReader(value)
      case 'release-sendimagelock': return api.library.closeReader(...args)
      default:
        if (libraryOperations.has(channel)) return api.library.operation(channel, args)
        throw Object.assign(new Error(`Unsupported desktop renderer action: ${channel}`), { code: 'RUNTIME_UNAVAILABLE' })
    }
  }
  const subscribe = (source, map = value => value) => listener => {
    const off = source(value => listener(undefined, map(value)))
    return typeof off === 'function' ? off : () => {}
  }
  const on = (channel, listener) => {
    switch (channel) {
      case 'runtime:state': return subscribe(api.onRuntimeState)(listener)
      case 'runtime:log': return subscribe(api.onRuntimeLog)(listener)
      case 'audit:lock-state':
      case 'book-detail:lock-state': return subscribe(api.onState, value => value?.lock ?? value)(listener)
      case 'audit:library-changed':
      case 'book-detail:library-changed': return subscribe(api.onLibraryChanged)(listener)
      case 'book-detail:book-changed': return subscribe(api.library.onBookChanged)(listener)
      case 'book-detail:setting-changed': return subscribe(api.library.onSettingChanged)(listener)
      case 'book-detail:translation-changed': return subscribe(api.library.onTranslationChanged)(listener)
      case 'send-message': return subscribe(api.library.onMessage)(listener)
      case 'send-action': return subscribe(api.library.onAction)(listener)
      case 'manga-image': return subscribe(api.library.onReaderImage)(listener)
      case 'manga-thumbnail-image': return subscribe(api.library.onReaderThumbnail)(listener)
      case 'manga-load-error': return subscribe(api.library.onReaderError)(listener)
      case 'ai-trace:events': return subscribe(api.aiTrace.onEvents)(listener)
      default: throw Object.assign(new Error(`Unsupported desktop renderer event: ${channel}`), { code: 'RUNTIME_UNAVAILABLE' })
    }
  }
  return {
    invoke,
    on,
    sendSync: name => {
      if (name === 'get-path-sep') return api.pathSeparator
      throw new Error(`Unsupported synchronous action: ${name}`)
    }
  }
}

export const createRendererBridge = ({ runtime, browser = globalThis.window } = {}) => {
  const runtimeStatus = {
    getRuntimeState: runtime.getRuntimeState,
    getRuntimeLogs: runtime.getRuntimeLogs,
    cancelRuntimeTask: runtime.cancelRuntimeTask,
    onRuntimeState: runtime.onRuntimeState,
    onRuntimeLog: runtime.onRuntimeLog
  }
  if (runtime.runtime === 'desktop') {
    return {
      ...runtimeStatus,
      ipcRenderer: browser.ipcRenderer || createDesktopRendererIpc(browser.appApi || runtime),
      bookDetailApi: browser.bookDetailApi,
      electronFunction: browser.electronFunction
    }
  }
  const { library } = runtime
  const localListeners = new Map()
  const emit = (name, payload) => {
    for (const listener of localListeners.get(name) || []) listener(undefined, payload)
  }
  const on = (name, listener) => {
    const handler = value => listener(undefined, value)
    switch (name) {
      case 'runtime:state': return runtime.onRuntimeState(handler)
      case 'runtime:log': return runtime.onRuntimeLog(handler)
      case 'audit:lock-state':
      case 'book-detail:lock-state': return runtime.onState(value => handler(value.lock))
      case 'audit:library-changed':
      case 'book-detail:library-changed': return runtime.onLibraryChanged(handler)
      case 'book-detail:book-changed': return library.onBookChanged(handler)
      case 'book-detail:setting-changed': return library.onSettingChanged(handler)
      case 'book-detail:translation-changed': return library.onTranslationChanged(handler)
      case 'send-message': return library.onMessage(value => handler(typeof value === 'string' ? value : value.message))
      case 'send-action': return library.onAction(handler)
      default:
        if (!localListeners.has(name)) localListeners.set(name, new Set())
        localListeners.get(name).add(listener)
        return () => localListeners.get(name).delete(listener)
    }
  }
  const invoke = async (name, ...args) => {
    const [value] = args
    switch (name) {
      case 'load-setting': return runtime.loadSetting()
      case 'save-setting': return library.saveSetting(value)
      case 'get-locale': return runtime.getLocale()
      case 'runtime:get-state': return runtime.getRuntimeState(...args)
      case 'runtime:get-logs': return runtime.getRuntimeLogs(...args)
      case 'runtime:cancel-task': return runtime.cancelRuntimeTask(...args)
      case 'load-book-list': return library.load(value)
      case 'load-collection-list': return library.getCollections()
      case 'save-collection-list': return library.saveCollections(value)
      case 'save-book': return library.saveBook(value)
      case 'increment-read-count': return library.incrementReadCount(value)
      case 'audit:open-window': return library.openAudit()
      case 'book-detail:open-window': return runtime.openBookDetail(value)
      case 'open-url': return runtime.openUrl(value)
      case 'show-file': return runtime.showFile(value)
      case 'select-folder':
      case 'select-file': return browser.prompt(`${value || '选择路径'}（服务器路径）`, '')
      case 'copy-text-to-clipboard': {
        if (browser.navigator.clipboard) return browser.navigator.clipboard.writeText(value)
        const input = browser.document.createElement('textarea')
        input.value = value
        browser.document.body.appendChild(input)
        input.select()
        const copied = browser.document.execCommand('copy')
        input.remove()
        if (!copied) browser.prompt('复制以下内容', value)
        return
      }
      case 'read-text-from-clipboard': return browser.navigator.clipboard
        ? browser.navigator.clipboard.readText() : browser.prompt('粘贴剪贴板内容', '') || ''
      case 'copy-image-to-clipboard': {
        const blob = await (await browser.fetch(value)).blob()
        const image = await browser.createImageBitmap(blob)
        const canvas = browser.document.createElement('canvas')
        canvas.width = image.width
        canvas.height = image.height
        canvas.getContext('2d').drawImage(image, 0, 0)
        image.close()
        const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
        return browser.navigator.clipboard.write([new browser.ClipboardItem({ 'image/png': png })])
      }
      case 'update-window-title':
        browser.document.title = value ? `${value} | exhentai-manga-manager` : 'exhentai-manga-manager'
        return
      case 'switch-fullscreen': return browser.document.fullscreenElement
        ? browser.document.exitFullscreen() : browser.document.documentElement.requestFullscreen()
      case 'set-progress-bar': return runtime.setProgressBar(value)
      case 'load-manga-image-list': {
        const result = await library.getReader(value.id)
        for (const image of result.images) emit('manga-image', image)
        for (const thumbnail of result.thumbnails || []) emit('manga-thumbnail-image', thumbnail)
        return result.images
      }
      case 'release-sendimagelock': return library.closeReader()
      default:
        if (libraryOperations.has(name)) return library.operation(name, args)
        throw Object.assign(new Error(`此操作仅在桌面版可用：${name}`), { code: 'DESKTOP_ONLY' })
    }
  }
  const query = new URLSearchParams(browser.location.search)
  const navigationContext = query.get('navigationContext')
  const storedNavigationIds = navigationContext && browser.localStorage
    ? browser.localStorage.getItem(`emm:book-detail:${navigationContext}`)
    : null
  let context = {
    bookId: query.get('bookId'),
    navigationIds: (query.get('navigationIds') || storedNavigationIds || '').split(',').filter(Boolean)
  }
  const bookDetailApi = {
    getBootstrap: () => library.getBootstrap(),
    getContext: async () => context,
    getBook: library.getBook,
    getTagCatalog: library.getTagCatalog,
    searchBooks: library.searchBooks,
    navigate: async next => {
      context = next
      const url = new URL(browser.location.href)
      url.searchParams.set('bookId', next.bookId)
      if (navigationContext) url.searchParams.delete('navigationIds')
      else url.searchParams.set('navigationIds', (next.navigationIds || []).join(','))
      browser.history.replaceState(null, '', url)
      return context
    },
    closeWindow: async () => browser.close(),
    ...Object.fromEntries(Object.entries({ onOpen: 'book-detail:open', onBookChanged: 'book-detail:book-changed',
      onLibraryChanged: 'book-detail:library-changed', onLockState: 'book-detail:lock-state',
      onSettingChanged: 'book-detail:setting-changed', onTranslationChanged: 'book-detail:translation-changed',
      onMessage: 'send-message' }).map(([method, channel]) => [method, listener => on(channel, (_event, value) => listener(value))]))
  }
  let zoomLevel = 0
  const electronFunction = {
    'get-zoom-level': () => zoomLevel,
    'set-zoom-level': value => { zoomLevel = value; browser.document.documentElement.style.zoom = String(1.2 ** value) },
    'insert-css': css => { const style = browser.document.createElement('style'); style.textContent = css; browser.document.head.appendChild(style) }
  }
  return { ...runtimeStatus, ipcRenderer: { invoke, on, sendSync: name => {
    if (name === 'get-path-sep') return runtime.pathSeparator
    throw new Error(`Unsupported synchronous action: ${name}`)
  } }, bookDetailApi, electronFunction }
}
