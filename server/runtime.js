const fs = require('node:fs/promises')
const path = require('node:path')
const { createEventBus } = require('../modules/event_bus.js')
const fetch = require('node-fetch')
const { HttpsProxyAgent } = require('https-proxy-agent')
const { createAppRuntime } = require('../modules/runtime/app_runtime.js')
const { createWebSafeStorage } = require('../modules/runtime/web_safe_storage.js')
const { createAppService } = require('../modules/app_service.js')
const { prepareMangaModel, prepareMetadataModel, ensureMangaPathFields } = require('../modules/database.js')
const { LibraryTaskCoordinator } = require('../modules/audit/task_coordinator.js')
const { AuditWorkspaceManager } = require('../modules/audit/job_manager.js')
const { DedupeReviewService } = require('../modules/audit/dedupe_review_service.js')
const { createBookDetailService } = require('../modules/book_detail.js')
const { PageRecoveryManager } = require('../modules/audit/page_recovery.js')
const { createAiService, normalizeAiConfig } = require('../modules/ai_service.js')
const { AiCredentialStore } = require('../modules/ai_credentials.js')
const { AiOAuthManager } = require('../modules/ai_oauth.js')
const { AiReviewService } = require('../modules/audit/ai_review_service.js')
const { AiTraceStore } = require('../modules/ai_trace_store.js')
const { createAiApplication } = require('../modules/ai_application.js')
const { createLibraryApplication } = require('../modules/library_application.js')
const { createMetadataApplication } = require('../modules/metadata_application.js')
const { loadAiBooks } = require('../modules/audit/ai_snapshot.js')
const { atomicWriteJson } = require('../modules/audit/utils.js')

const readJson = async (filename, fallback) => {
  const text = await fs.readFile(filename, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  return text === null ? fallback : JSON.parse(text)
}

const createWebRuntime = (options = {}) => {
  const events = createEventBus()
  const runtime = { events, initialized: false }
  runtime.ready = (async () => {
    const platform = createAppRuntime({ mode: 'web', ...options })
    await platform.ensureDirectories()
    const { storePath, databasePath, metadataPath, libraryPath, sevenZipPath, tempPath } = platform.paths
    const settingPath = path.join(storePath, 'setting.json')
    const setting = { language: 'zh-CN', theme: 'dark exhentai', pageSize: 42, loadOnStart: false,
      showComment: true, requireGap: 3000, thumbnailColumn: 10, showTranslation: false, directEnter: 'detail',
      advancedSearch: true, defaultExpandTree: true, displayTitle: 'japaneseTitle', keepReadingProgress: true,
      matchConcurrency: 1, scanConcurrency: 1, nhentaiSearchResultLimit: 5,
      ...await readJson(settingPath, {}), library: libraryPath, metadataPath: path.dirname(metadataPath) }
    setting.ai = normalizeAiConfig(setting.ai)
    setting.defaultQuarantineRoot = setting.defaultQuarantineRoot || options.quarantineRoot || process.env.QUARANTINE_DIR || path.join(path.dirname(libraryPath), 'quarantine')
    let collectionList = await readJson(path.join(storePath, 'collectionList.json'), [])
    let tagTranslation = await readJson(path.join(storePath, 'tag-translation.json'), {})
    const persistSetting = () => atomicWriteJson(settingPath, setting)
    const persistCollections = async value => {
      collectionList = Array.isArray(value) ? value : []
      await atomicWriteJson(path.join(storePath, 'collectionList.json'), collectionList)
      return collectionList
    }
    const persistTranslation = async value => {
      tagTranslation = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      runtime.tagTranslation = tagTranslation
      await atomicWriteJson(path.join(storePath, 'tag-translation.json'), tagTranslation)
      events.emit('translation:changed', tagTranslation)
      return tagTranslation
    }
    const Manga = prepareMangaModel(databasePath)
    const Metadata = prepareMetadataModel(metadataPath)
    await Promise.all([Manga.sync(), Metadata.sync()])
    await ensureMangaPathFields(Manga, { libraryRoot: libraryPath, libraryKey: platform.libraryKey, toLocalPath: platform.toLocalPath })
    const coordinator = new LibraryTaskCoordinator()
    const manager = new AuditWorkspaceManager({ storePath, coordinator })
    const dedupe = new DedupeReviewService({ manager, previewRoot: path.join(tempPath, 'dedupe-preview'), sevenZipPath })
    const books = createBookDetailService({ Manga, getMetadata: () => Metadata })
    const recovery = new PageRecoveryManager({ storePath, Manga, getSetting: () => setting, sevenZipPath })
    const safeStorage = await createWebSafeStorage({ storePath, key: options.credentialKey || process.env.CREDENTIAL_ENCRYPTION_KEY })
    const credentials = new AiCredentialStore({ storePath, safeStorage })
    const fetchImpl = options.fetchImpl || ((url, request) => fetch(url, { ...request, ...(setting.proxy ? { agent: new HttpsProxyAgent(setting.proxy) } : {}) }))
    const oauth = new AiOAuthManager({ storePath, safeStorage, fetchImpl,
      openExternal: async url => { runtime.loginUrl = url } })
    const traces = new AiTraceStore({ storePath })
    const aiService = createAiService({ getConfig: () => setting.ai, getApiKey: () => credentials.get(),
      getOAuthCredential: (provider, request) => oauth.getCredential(provider, request), fetchImpl, traceStore: traces })
    const aiReview = new AiReviewService({ storePath, coordinator, aiService, getConfig: () => setting.ai,
      loadBooks: () => loadAiBooks({ databasePath, metadataPath }), getDedupeReport: () => manager.getReport('dedupe'), traceStore: traces })
    const service = createAppService({ runtime: platform, setting, collectionList, Manga, Metadata,
      libraryTaskCoordinator: coordinator, auditWorkspaceManager: manager, dedupeReviewService: dedupe,
      aiReviewService: aiReview, pageRecoveryManager: recovery, bookDetailService: books,
      getCollectionList: () => collectionList,
      saveCollectionList: persistCollections,
      onLibraryChanged: value => events.emit('library:changed', value || {}),
      onBookChanged: value => events.emit('book:changed', value) })
    const metadata = createMetadataApplication({ getSetting: () => setting, storePath, fetchImpl })
    const library = createLibraryApplication({ runtime: platform, Manga, getMetadata: () => Metadata,
      getSetting: () => setting, getCollections: () => collectionList, saveCollections: persistCollections,
      getTranslation: () => tagTranslation, saveTranslation: persistTranslation,
      metadata, coordinator, books, onProgress: value => events.emit('library:progress', value),
      onLog: value => events.emit('library:message', value),
      onBookChanged: value => events.emit('book:changed', value),
      onLibraryChanged: value => events.emit('library:changed', value || {}) })
    const ai = createAiApplication({ getSetting: () => setting, persistSetting, credentials, oauth, service: aiService,
      review: aiReview, traceStore: traces, coordinator, startDedupe: request => service.startDedupe(request) })
    manager.on('state', value => events.emit('audit:state', value))
    manager.on('log', value => events.emit('audit:log', value))
    aiReview.on('state', value => events.emit('ai:state', value))
    oauth.on('state', value => events.emit('ai:auth-state', value))
    traces.on('event', value => {
      events.emit('ai-trace:events', [value])
      events.emit('ai:trace', [value])
    })
    await Promise.all([manager.initialize(), aiReview.initialize(), traces.ready])
    Object.assign(runtime, { platform, service, manager, coordinator, books, library, metadata, ai, aiReview, oauth, traces, setting, tagTranslation,
      persistSetting, persistCollections, Manga, Metadata, recovery, storePath, libraryPath, databasePath, metadataPath, initialized: true })
    return runtime
  })()
  runtime.close = async () => {
    await runtime.ready
    await Promise.all([runtime.manager.interruptForExit(), runtime.aiReview.interruptForExit()])
    await runtime.library.close()
    runtime.oauth.dispose()
    await runtime.traces.close()
    await runtime.service.close()
    events.removeAllListeners()
  }
  return runtime
}

module.exports = { createWebRuntime }
