const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { Worker } = require('node:worker_threads')
const { createEventBus } = require('../modules/event_bus.js')
const fetch = require('node-fetch')
const { HttpsProxyAgent } = require('https-proxy-agent')
const { createAppRuntime, resolveStoragePath, discoverStorageRoots } = require('../modules/runtime/app_runtime.js')
const { normalizeSettingPathRefs, resolveSettingPaths } = require('../modules/runtime/path_refs.js')
const { createWebSafeStorage } = require('../modules/runtime/web_safe_storage.js')
const { createAppService } = require('../modules/app_service.js')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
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
const { createAppLogger } = require('../modules/app_logger.js')
const { createTaskRegistry } = require('../modules/task_registry.js')
const { createAiLogger } = require('../modules/ai_logger.js')
const { createRuntimeDataCleanup } = require('../modules/runtime/data_cleanup.js')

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
    const storePath = path.resolve(options.dataDir || options.storePath || '/data')
    const storageRoots = options.storageRoots
      ? options.storageRoots.map(value => path.resolve(value))
      : options.storageRoot
        ? [path.resolve(options.storageRoot)]
        : options.storePath
          ? [storePath]
          : await discoverStorageRoots({ mountInfo: options.mountInfo })
    if (!storageRoots.length) throw new Error('NO_STORAGE_MOUNT')
    const activeStorageRoots = storageRoots
    const storageRoot = activeStorageRoots[0]
    const settingPath = path.join(storePath, 'setting.json')
    const savedSetting = await readJson(settingPath, {})
    const resolvedSetting = resolveSettingPaths(savedSetting, storePath)
    const savedPath = (key, fallback) => resolvedSetting[key] === undefined ? fallback : resolvedSetting[key]
    const libraryPath = await resolveStoragePath(savedPath('library', options.libraryDir || options.libraryPath || storageRoot), { storageRoots: activeStorageRoots })
    const metadataDefaultDirectory = options.metadataDirectory || (options.metadataPath
      ? path.dirname(options.metadataPath)
      : options.storePath ? storePath : storageRoot)
    const metadataDirectory = await resolveStoragePath(savedPath('metadataPath', metadataDefaultDirectory), { storageRoots: activeStorageRoots })
    const quarantinePath = await resolveStoragePath(savedPath('defaultQuarantineRoot', storageRoot), { storageRoots: activeStorageRoots })
    const platform = createAppRuntime({ mode: 'web', ...options, dataDir: storePath, storePath, storageRoot, storageRoots: activeStorageRoots,
      libraryDir: libraryPath, metadataDirectory, metadataPath: path.join(metadataDirectory, 'metadata.sqlite'), quarantinePath })
    await platform.ensureDirectories()
    const { databasePath, sevenZipPath, tempPath } = platform.paths
    const appLogger = createAppLogger({ storePath, runtime: 'web', level: options.logLevel })
    runtime.appLogger = appLogger
    const taskRegistry = createTaskRegistry()
    appLogger.info('runtime', 'start', '启动 Web 运行时')
    let metadataSqliteFile = path.join(metadataDirectory, 'metadata.sqlite')
    const setting = { language: 'zh-CN', theme: 'dark exhentai', pageSize: 42, loadOnStart: false,
      showComment: true, requireGap: 3000, thumbnailColumn: 10, showTranslation: false, directEnter: 'detail',
      advancedSearch: true, defaultExpandTree: true, displayTitle: 'japaneseTitle', keepReadingProgress: true,
      matchConcurrency: 1, scanConcurrency: 1, nhentaiSearchResultLimit: 5,
      ...savedSetting, library: libraryPath, metadataPath: metadataDirectory }
    setting.ai = normalizeAiConfig(setting.ai)
    setting.defaultQuarantineRoot = quarantinePath
    let collectionList = await readJson(path.join(storePath, 'collectionList.json'), [])
    let tagTranslation = await readJson(path.join(storePath, 'tag-translation.json'), {})
    const persistSetting = () => atomicWriteJson(settingPath, normalizeSettingPathRefs(setting, storePath))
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
    let Metadata = prepareMetadataModel(metadataSqliteFile)
    await Promise.all([Manga.sync(), Metadata.sync()])
    Manga.setPathContext?.({ libraryRoot: libraryPath, storePath, libraryKey: platform.libraryKey })
    const coordinator = new LibraryTaskCoordinator()
    const manager = new AuditWorkspaceManager({ storePath, coordinator, logger: appLogger, taskRegistry,
      getPathContext: () => ({ library: setting.library || libraryPath, libraryKey: platform.libraryKey, metadataPath: metadataSqliteFile, quarantineRoot: setting.defaultQuarantineRoot || platform.paths.quarantinePath }) })
    const dedupe = new DedupeReviewService({ manager, previewRoot: path.join(tempPath, 'dedupe-preview'), sevenZipPath })
    const books = createBookDetailService({ Manga, getMetadata: () => Metadata })
    const recovery = new PageRecoveryManager({ storePath, Manga, getSetting: () => setting, sevenZipPath })
    const safeStorage = await createWebSafeStorage({ storePath, key: options.credentialKey || process.env.CREDENTIAL_ENCRYPTION_KEY })
    const credentials = new AiCredentialStore({ storePath, safeStorage })
    const fetchImpl = options.fetchImpl || ((url, request) => fetch(url, { ...request, ...(setting.proxy ? { agent: new HttpsProxyAgent(setting.proxy) } : {}) }))
    const oauth = new AiOAuthManager({ storePath, safeStorage, fetchImpl,
      openExternal: async url => { runtime.loginUrl = url } })
    const aiLogger = createAiLogger({ appLogger })
    const traces = new AiTraceStore({ storePath })
    const aiService = createAiService({ getConfig: () => setting.ai, getApiKey: () => credentials.get(),
      getOAuthCredential: (provider, request) => oauth.getCredential(provider, request), fetchImpl, traceStore: traces, logger: aiLogger })
    const aiReview = new AiReviewService({ storePath, coordinator, aiService, getConfig: () => setting.ai,
      loadBooks: () => loadAiBooks({ library: setting.library, storePath, libraryKey: platform.libraryKey, databasePath, metadataPath: metadataSqliteFile }), getDedupeReport: () => manager.getReport('dedupe'), traceStore: traces, logger: aiLogger })
    const service = createAppService({ runtime: platform, setting, collectionList, Manga, getMetadata: () => Metadata,
      getMetadataPath: () => metadataSqliteFile,
      libraryTaskCoordinator: coordinator, auditWorkspaceManager: manager, dedupeReviewService: dedupe,
      aiReviewService: aiReview, pageRecoveryManager: recovery, bookDetailService: books,
      logger: appLogger, taskRegistry,
      getCollectionList: () => collectionList,
      saveCollectionList: persistCollections,
      onLibraryChanged: value => events.emit('library:changed', value || {}),
      onBookChanged: value => events.emit('book:changed', value) })
    const metadata = createMetadataApplication({ getSetting: () => setting, storePath, fetchImpl, logger: appLogger, taskRegistry })
    const library = createLibraryApplication({ runtime: platform, Manga, getMetadata: () => Metadata,
      getSetting: () => setting, getCollections: () => collectionList, saveCollections: persistCollections,
      getTranslation: () => tagTranslation, saveTranslation: persistTranslation,
      metadata, coordinator, books, logger: appLogger, taskRegistry,
      onBookChanged: value => events.emit('book:changed', value),
      onLibraryChanged: value => events.emit('library:changed', value || {}) })
    const runtimeData = createRuntimeDataCleanup({ storePath, getSetting: () => setting, saveSetting: persistSetting,
      Manga, manager, recovery, traces, appLogger, coordinator, taskRegistry })
    const importSqlite = async ({ sqlitePath, bookList }) => {
      const files = await runtime.listMetadataFiles()
      const source = files.files.find(file => file.path === sqlitePath)
      if (!source) throw Object.assign(new Error('INVALID_METADATA_FILE'), { code: 'INVALID_METADATA_FILE', status: 400 })
      const pendingBooks = (Array.isArray(bookList) ? bookList : [])
        .filter(book => book.status !== 'tagged')
        .map(book => Object.fromEntries(['id', 'status', 'filepath', 'type', 'title', 'coverHash']
          .filter(key => book[key] !== undefined).map(key => [key, book[key]])))
      const operationId = randomUUID()
      let worker
      let stopRequested = false
      let status = 'failed'
      taskRegistry.begin({ operationId, module: 'library', task: 'import-sqlite', phase: 'matching', total: pendingBooks.length,
        onCancel: () => { stopRequested = true; worker?.postMessage({ type: 'cancel' }) } })
      appLogger.info('library', 'import.start', '开始导入 SQLite 元数据', { operationId, taskType: 'import-sqlite' })
      try {
        const matches = []
        let completedCount = 0
        if (pendingBooks.length > 0) {
          const workerResult = await new Promise((resolve, reject) => {
            worker = new Worker(path.join(__dirname, '..', 'modules', 'import_sqlite_worker.js'), {
              workerData: { workerId: 0, sqlitePath: source.path, bookList: pendingBooks, tempPath: platform.paths.tempPath, sevenZipPath: platform.paths.sevenZipPath }
            })
            let settled = false
            worker.on('message', message => {
              if (message.type === 'matched') matches.push({ bookId: message.bookId, metadata: message.metadata })
              if (message.type === 'progress') {
                completedCount = message.completedCount
                taskRegistry.progress(operationId, { phase: 'matching', completed: completedCount, total: pendingBooks.length })
              }
              if (message.type === 'error' && !settled) {
                settled = true
                reject(new Error(message.error))
              }
              if (message.type === 'done' && !settled) {
                settled = true
                completedCount = message.completedCount
                resolve(message)
              }
            })
            worker.on('error', error => {
              if (!settled) {
                settled = true
                reject(error)
              }
            })
            worker.on('exit', code => {
              if (!settled && code !== 0) {
                settled = true
                reject(new Error(`Import worker exited with code ${code}`))
              }
            })
          })
          status = workerResult.status
        } else {
          completedCount = 0
          status = 'completed'
        }
        taskRegistry.progress(operationId, { phase: 'saving', cancellable: false, completed: completedCount, total: pendingBooks.length })
        for (const match of matches) {
          const book = (Array.isArray(bookList) ? bookList : []).find(item => item.id === match.bookId)
          if (!book) continue
          Object.assign(book, match.metadata, { status: 'tagged' })
          await library.saveBook({ id: match.bookId, ...match.metadata, status: 'tagged' })
        }
        status = stopRequested ? 'cancelled' : status
        const result = { status, matchedCount: matches.length, completedCount, total: pendingBooks.length, bookList }
        appLogger[status === 'cancelled' ? 'warn' : 'info']('library', status === 'cancelled' ? 'import.cancelled' : 'import.finish', status === 'cancelled' ? 'SQLite 元数据导入已停止' : 'SQLite 元数据导入完成', {
          operationId, taskType: 'import-sqlite', details: { completed: completedCount, total: pendingBooks.length, matchedCount: matches.length }
        })
        return result
      } catch (error) {
        appLogger.error('library', 'import.failed', 'SQLite 元数据导入失败', { operationId, taskType: 'import-sqlite', details: { errorCode: error.code || 'IMPORT_SQLITE_FAILED' } })
        throw error
      } finally {
        taskRegistry.finish(operationId, { status })
        await worker?.terminate()
      }
    }
    const ai = createAiApplication({ getSetting: () => setting, persistSetting, credentials, oauth, service: aiService,
      review: aiReview, traceStore: traces, coordinator, startDedupe: request => service.startDedupe(request) })
    manager.on('state', value => events.emit('audit:state', value))
    appLogger.onEntry(value => events.emit('runtime:log', value))
    taskRegistry.onChange(value => events.emit('runtime:state', value))
    aiReview.on('state', value => events.emit('ai:state', value))
    oauth.on('state', value => events.emit('ai:auth-state', value))
    traces.on('event', value => {
      events.emit('ai-trace:events', [value])
      events.emit('ai:trace', [value])
    })
    await Promise.all([manager.initialize(), aiReview.initialize(), traces.ready])
    appLogger.info('runtime', 'ready', 'Web 运行时已就绪')
    Object.assign(runtime, { platform, service, manager, coordinator, books, library, metadata, ai, aiReview, oauth, traces, appLogger, taskRegistry, runtimeData, setting, tagTranslation,
      persistSetting, persistCollections, Manga, Metadata, recovery, storePath, storageRoot, storageRoots: activeStorageRoots,
      libraryPath, metadataDirectory, databasePath, metadataPath: metadataSqliteFile, quarantinePath, initialized: true })
    runtime.switchMetadataDirectory = async directory => {
      const nextMetadataFile = path.join(directory, 'metadata.sqlite')
      if (nextMetadataFile === metadataSqliteFile) return false
      const previousMetadata = Metadata
      const nextMetadata = prepareMetadataModel(nextMetadataFile)
      await nextMetadata.sync()
      await previousMetadata.sequelize.close()
      Metadata = nextMetadata
      metadataSqliteFile = nextMetadataFile
      runtime.Metadata = Metadata
      runtime.metadataDirectory = directory
      runtime.metadataPath = nextMetadataFile
      runtime.books.invalidateTagCatalog()
      return true
    }
    runtime.getCurrentStoragePaths = () => ({
      library: runtime.setting.library,
      metadataPath: runtime.setting.metadataPath,
      defaultQuarantineRoot: runtime.setting.defaultQuarantineRoot,
      metadataFile: metadataSqliteFile
    })
    runtime.listStorageDirectories = async requestedPath => {
      const rootDirectory = path.parse(storageRoot).root
      const currentPath = requestedPath === '/' ? rootDirectory : path.resolve(requestedPath || rootDirectory)
      if (currentPath === path.parse(currentPath).root) {
        const directories = activeStorageRoots.map(root => ({ name: path.basename(root), path: root }))
          .sort((left, right) => left.name.localeCompare(right.name))
        return { path: currentPath, parent: null, directories }
      }
      await resolveStoragePath(currentPath, { storageRoots: activeStorageRoots })
      let entries
      try {
        entries = await fs.readdir(currentPath, { withFileTypes: true })
      } catch (error) {
        if (['EACCES', 'EPERM', 'ENOTDIR', 'ENOENT'].includes(error.code)) {
          throw Object.assign(new Error('INVALID_STORAGE_PATH'), { code: 'INVALID_STORAGE_PATH' })
        }
        throw error
      }
      const directories = entries
        .filter(entry => entry.isDirectory())
        .map(entry => ({ name: entry.name, path: path.join(currentPath, entry.name) }))
        .sort((left, right) => left.name.localeCompare(right.name))
      const currentRoot = activeStorageRoots.find(root => currentPath === root || currentPath.startsWith(`${root}${path.sep}`))
      return { path: currentPath, parent: currentPath === currentRoot ? path.parse(currentRoot).root : path.dirname(currentPath), directories }
    }
    runtime.listMetadataFiles = async () => {
      const currentPath = runtime.metadataDirectory
      const entries = await fs.readdir(currentPath, { withFileTypes: true })
      const files = entries
        .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.sqlite')
        .map(entry => ({ name: entry.name, path: path.join(currentPath, entry.name) }))
        .sort((left, right) => left.name.localeCompare(right.name))
      return { path: currentPath, files }
    }
    runtime.exportMetadata = async () => {
      const name = `metadata-backup-${Date.now()}.sqlite`
      const target = path.join(runtime.metadataDirectory, name)
      await fs.copyFile(runtime.metadataPath, target)
      return { name, path: target }
    }
    runtime.importMetadata = async sourcePath => {
      const files = await runtime.listMetadataFiles()
      const source = files.files.find(file => file.path === sourcePath)
      if (!source) throw Object.assign(new Error('INVALID_METADATA_FILE'), { code: 'INVALID_METADATA_FILE', status: 400 })
      if (source.path !== runtime.metadataPath) {
        await coordinator.runMutation('import-metadata', async () => {
          await Metadata.sequelize.close()
          await fs.copyFile(source.path, runtime.metadataPath)
          Metadata = prepareMetadataModel(runtime.metadataPath)
          await Metadata.sync()
          runtime.Metadata = Metadata
          books.invalidateTagCatalog()
        })
      }
      return { status: 'completed', name: source.name }
    }
    runtime.importSqlite = ({ sqlitePath, bookList }) => coordinator.runMutation('import-sqlite', () => importSqlite({ sqlitePath, bookList }))
    return runtime
  })()
  runtime.close = async () => {
    await runtime.ready
    runtime.appLogger.info('runtime', 'shutdown.start', '开始关闭 Web 运行时')
    await Promise.all([runtime.manager.interruptForExit(), runtime.aiReview.interruptForExit()])
    await runtime.library.close()
    runtime.oauth.dispose()
    await runtime.traces.close()
    await runtime.service.close()
    runtime.appLogger.info('runtime', 'shutdown.finish', 'Web 运行时已关闭')
    await runtime.appLogger.close()
    events.removeAllListeners()
  }
  return runtime
}

module.exports = { createWebRuntime }
