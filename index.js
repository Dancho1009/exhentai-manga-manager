const { app, BrowserWindow, ipcMain, session, safeStorage, dialog, shell, screen, Menu, clipboard, nativeImage, Tray } = require('electron')
// Acquire the profile lock before opening databases, logs, caches or the LAN server.
if (!app.requestSingleInstanceLock()) {
  app.quit()
  return
}

// Resolve the fixed profile pointer and finish any in-place format upgrade
// before importing a business service.
const { CURRENT_FORMAT_VERSION, resolveDesktopBootstrap, resolveDesktopDataDir, ensureDesktopStoreReady, requestedCleanupDir, normalRelaunchArgs } = require('./modules/runtime/desktop_bootstrap.js')
const { getRootPath: bootstrapRootPath } = require('./modules/utils.js')
const appReadyPromise = app.whenReady()
let pendingSecondInstance = false
let pendingActivate = false
const earlySecondInstance = () => { pendingSecondInstance = true }
const earlyActivate = () => { pendingActivate = true }
app.on('second-instance', earlySecondInstance)
app.on('activate', earlyActivate)
let resolveReadySetting, rejectReadySetting
const readySetting = new Promise((resolve, reject) => { resolveReadySetting = resolve; rejectReadySetting = reject })
let desktopCleanupDir = null
let desktopCleanupPromptShown = false
appReadyPromise.then(async () => {
  const startupSetting = await readySetting.catch(() => null)
  if (!startupSetting?.proxy) return
  await session.defaultSession.setProxy({ mode: 'fixed_servers', proxyRules: startupSetting.proxy })
})
const initializeDesktop = async () => {
  let formatWindow = null
  const closeFormatWindow = async () => {
    if (!formatWindow || formatWindow.isDestroyed()) return
    await new Promise(resolve => {
      formatWindow.once('closed', resolve)
      formatWindow.setClosable(true)
      formatWindow.close()
      if (formatWindow.isDestroyed()) resolve()
    })
    formatWindow = null
  }
  const reportBootstrapProgress = event => {
    if (['copy', 'convert'].includes(event.phase) && event.completed !== event.total && event.completed % 100 !== 0) return
    const detail = event.message || `${event.completed || 0}/${event.total || 0}`
    console.log(`[desktop-bootstrap] ${event.phase}: ${detail}`)
    if (formatWindow && !formatWindow.isDestroyed()) {
      formatWindow.webContents.send('data-migration:progress', event)
      formatWindow.setProgressBar(event.phase === 'copy' && event.bytesTotal ? event.bytesCompleted / event.bytesTotal : event.total ? event.completed / event.total : 2)
    }
  }
  let desktopBootstrap, selectedBootstrap
  try {
    const profileDir = app.getPath('userData')
    const rootDir = bootstrapRootPath()
    selectedBootstrap = resolveDesktopDataDir({ profileDir, rootDir })
    if (selectedBootstrap.formatVersion !== CURRENT_FORMAT_VERSION && selectedBootstrap.formatVersion <= CURRENT_FORMAT_VERSION) {
      await appReadyPromise
      const { createFormatUpgradeWindow } = require('./modules/runtime/desktop_migration.js')
      formatWindow = await createFormatUpgradeWindow(BrowserWindow)
      formatWindow.setProgressBar(2)
    }
    desktopBootstrap = await resolveDesktopBootstrap({ profileDir, rootDir, selectedBootstrap, onProgress: reportBootstrapProgress })
    desktopBootstrap = await ensureDesktopStoreReady(desktopBootstrap, reportBootstrapProgress)
  } catch (error) {
    if (formatWindow && !formatWindow.isDestroyed()) {
      reportBootstrapProgress({ phase: 'failure', completed: 0, total: 0, bytesCompleted: 0, bytesTotal: 0, message: error.message })
      await closeFormatWindow()
    }
    const { handleBootstrapFailure } = require('./modules/runtime/desktop_migration.js')
    rejectReadySetting(error)
    await handleBootstrapFailure({ app, dialog, error, profileDir: app.getPath('userData') })
    return
  }
  if (desktopBootstrap.migration) {
    const { runDesktopMigration } = require('./modules/runtime/desktop_migration.js')
    rejectReadySetting(new Error('DESKTOP_DATA_MIGRATION_REQUIRED'))
    await appReadyPromise
    await closeFormatWindow()
    await runDesktopMigration({ app, BrowserWindow, ipcMain, dialog, bootstrap: desktopBootstrap })
    return
  }
  await closeFormatWindow()
  desktopCleanupDir = requestedCleanupDir(process.argv.slice(1))
  desktopCleanupPromptShown = false
  const { promptDesktopCleanup } = require('./modules/runtime/desktop_migration.js')

// Keep this origin stable: reading progress and UI preferences live in localStorage.
const DEV_SERVER_URL = 'http://localhost:15374'

const path = require('path')
const fs = require('fs')
const { brotliDecompress } = require('zlib')
const { promisify } = require('util')
const _ = require('lodash')
const { nanoid } = require('nanoid')
const sharp = require('sharp')
const { exec } = require('child_process')
const { Worker } = require('worker_threads')
const { createHash } = require('crypto')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const windowStateKeeper = require('electron-window-state')
const express = require('express')

const { prepareMangaModel, prepareMetadataModel } = require('./modules/database')
const {
  createBookDetailService,
  createBookDetailWindowRegistry,
  normalizeBookId,
  normalizeBookDetailContext
} = require('./modules/book_detail.js')
const { prepareTemplate } = require('./modules/prepare_menu.js')
const { getRootPath } = require('./modules/utils.js')
const { searchNhentai, getNhentaiGalleryPageCount } = require('./modules/nhentai.js')
const { searchJmComic, getJmComicInfo, setJmComicBrowserFetchers } = require('./modules/jmcomic.js')
const { createAppService } = require('./modules/app_service.js')
const { createAppRuntime } = require('./modules/runtime/app_runtime.js')
const { normalizeSettingPathRefs } = require('./modules/runtime/path_refs.js')
const { createLibraryApplication } = require('./modules/library_application.js')
const { createMetadataApplication } = require('./modules/metadata_application.js')
const { createAiApplication } = require('./modules/ai_application.js')
const { LibraryTaskCoordinator } = require('./modules/audit/task_coordinator.js')
const { AuditWorkspaceManager } = require('./modules/audit/job_manager.js')
const { DedupeReviewService } = require('./modules/audit/dedupe_review_service.js')
const { createAiService, normalizeAiConfig } = require('./modules/ai_service.js')
const { AiCredentialStore } = require('./modules/ai_credentials.js')
const { AiOAuthManager } = require('./modules/ai_oauth.js')
const { AiReviewService } = require('./modules/audit/ai_review_service.js')
const { AiTraceStore } = require('./modules/ai_trace_store.js')
const { createAiLogger } = require('./modules/ai_logger.js')
const { createAppLogger } = require('./modules/app_logger.js')
const { createTaskRegistry } = require('./modules/task_registry.js')
const { createWindowMessenger, safeSend } = require('./modules/electron_window_messenger.js')
const { loadAiBooks } = require('./modules/audit/ai_snapshot.js')
const { extractMetadataSourceIdentity, atomicWriteJson } = require('./modules/audit/utils.js')
const { PageRecoveryManager } = require('./modules/audit/page_recovery.js')
const { getBookFilelist, geneCover, getImageListByBook, deleteImageFromBook } = require('./fileLoader/index.js')
const { returnTrimFileName } = require('./modules/search_title.js')
const { getEhviewerDataFromArchive } = require('./fileLoader/archive.js')
const { getEhviewerDataFromZip } = require('./fileLoader/zip.js')
const { readEhviewerFile } = require('./fileLoader/ehviewer.js')
const {
  STORE_PATH, isPortable,
  TEMP_PATH, COVER_PATH, VIEWER_PATH,
  prepareSetting, prepareCollectionList, preparePath,
  _mange_reader,
  normalizeMatchConcurrency: normalizeMatchConcurrencyFromSetting,
  normalizeScanConcurrency: normalizeScanConcurrencyFromSetting
} = require('./modules/init_folder_setting.js')
const { findSameFile } = require('./fileLoader/folder.js')
const { removeLibraryPath } = require('./modules/file_deletion.js')
const { createRuntimeDataCleanup } = require('./modules/runtime/data_cleanup.js')

const normalizeConcurrency = (value) => {
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) && number >= 1 ? number : 1
}

const normalizeMatchConcurrency = (value) => {
  return typeof normalizeMatchConcurrencyFromSetting === 'function'
    ? normalizeMatchConcurrencyFromSetting(value)
    : normalizeConcurrency(value)
}

const normalizeScanConcurrency = (value) => {
  return typeof normalizeScanConcurrencyFromSetting === 'function'
    ? normalizeScanConcurrencyFromSetting(value)
    : normalizeConcurrency(value)
}

preparePath()
let setting = prepareSetting()
resolveReadySetting(setting)
setting.ai = normalizeAiConfig(setting.ai)
let settingsWriteQueue = Promise.resolve()
const persistSetting = () => {
  const operation = settingsWriteQueue.then(() => atomicWriteJson(path.join(STORE_PATH, 'setting.json'), normalizeSettingPathRefs(setting, STORE_PATH)))
  settingsWriteQueue = operation.catch(() => {})
  return operation
}
let collectionList = prepareCollectionList()
let tagTranslation

const Manga = prepareMangaModel(path.join(STORE_PATH, './database.sqlite'))
let metadataSqliteFile
if (setting.metadataPath) {
  metadataSqliteFile = path.join(setting.metadataPath, './metadata.sqlite')
} else {
  metadataSqliteFile = path.join(STORE_PATH, './metadata.sqlite')
}
let Metadata = prepareMetadataModel(metadataSqliteFile)
// Keep every desktop module on one path contract. The same runtime object is
// passed to the shared application service and its native adapters so archive
// workers, recovery, and library operations cannot drift to different 7z paths.
const desktopRuntime = createAppRuntime({ mode: 'desktop', storePath: STORE_PATH, rootPath: getRootPath(),
  libraryDir: setting.library, metadataPath: metadataSqliteFile, tempPath: TEMP_PATH })
const appLogger = createAppLogger({ storePath: STORE_PATH, runtime: 'desktop' })
const taskRegistry = createTaskRegistry()
appLogger.info('runtime', 'start', '启动桌面运行时')
const bookDetailService = createBookDetailService({ Manga, getMetadata: () => Metadata })
const libraryTaskCoordinator = new LibraryTaskCoordinator()
const auditWorkspaceManager = new AuditWorkspaceManager({ storePath: STORE_PATH, coordinator: libraryTaskCoordinator, logger: appLogger, taskRegistry,
  getPathContext: () => ({ library: setting.library || desktopRuntime.paths.libraryPath, libraryKey: desktopRuntime.libraryKey, metadataPath: metadataSqliteFile, quarantineRoot: setting.defaultQuarantineRoot }) })
const dedupeReviewService = new DedupeReviewService({ manager: auditWorkspaceManager,
  previewRoot: path.join(TEMP_PATH, 'dedupe-preview'), sevenZipPath: desktopRuntime.paths.sevenZipPath })
const aiCredentials = new AiCredentialStore({ storePath: STORE_PATH, safeStorage })
let aiNetworkSession, aiNetworkProxy
const aiFetch = async (url, options) => {
  aiNetworkSession ||= session.fromPartition('ai-service')
  const proxy = setting.proxy || ''
  if (aiNetworkProxy !== proxy) {
    await aiNetworkSession.setProxy(proxy ? { mode: 'fixed_servers', proxyRules: proxy } : { mode: 'direct' })
    aiNetworkProxy = proxy
  }
  return aiNetworkSession.fetch(url, { ...options, credentials: 'omit' })
}
const aiOAuth = new AiOAuthManager({ storePath: STORE_PATH, safeStorage, fetchImpl: aiFetch,
  openExternal: url => shell.openExternal(url), appName: app.getName() })
const aiTraceStore = new AiTraceStore({ storePath: STORE_PATH })
const aiVerificationObserved = new Map()
const aiLogger = createAiLogger({ appLogger })
const aiService = createAiService({ getConfig: () => setting.ai, getApiKey: () => aiCredentials.get(),
  getOAuthCredential: (provider, options) => aiOAuth.getCredential(provider, options), fetchImpl: aiFetch, traceStore: aiTraceStore, logger: aiLogger
})
const aiReviewService = new AiReviewService({ storePath: STORE_PATH, coordinator: libraryTaskCoordinator,
  aiService, getConfig: () => normalizeAiConfig(setting.ai), traceStore: aiTraceStore, logger: aiLogger,
  loadBooks: async () => { await databaseReady; return loadAiBooks({ library: setting.library, storePath: STORE_PATH, libraryKey: desktopRuntime.libraryKey, databasePath: path.join(STORE_PATH, 'database.sqlite'), metadataPath: metadataSqliteFile }) },
  getDedupeReport: () => auditWorkspaceManager.getReport('dedupe')
})
const pageRecoveryManager = new PageRecoveryManager({
  storePath: STORE_PATH,
  Manga,
  getSetting: () => setting,
  sevenZipPath: desktopRuntime.paths.sevenZipPath
})
const runtimeDataCleanup = createRuntimeDataCleanup({ storePath: STORE_PATH, getSetting: () => setting, saveSetting: persistSetting,
  Manga, manager: auditWorkspaceManager, recovery: pageRecoveryManager, traces: aiTraceStore, appLogger,
  coordinator: libraryTaskCoordinator, taskRegistry })
const desktopMetadata = createMetadataApplication({ getSetting: () => setting, storePath: STORE_PATH, logger: appLogger, taskRegistry })
const sendAuditState = state => {
  auditMessenger?.send('audit:state', state)
  safeSend(mainWindow, 'audit:lock-state', state.lock)
  bookDetailWindowRegistry?.broadcast('book-detail:lock-state', state.lock)
  const channel = state.channels?.dedupe
  const runId = channel?.options?.aiRunId
  if (runId && aiTraceStore.runs.has(runId)) {
    const signature = [channel.activeJobId, channel.latestJobId, channel.status, channel.phase, channel.completed, channel.total].join(':')
    if (aiVerificationObserved.get(runId) === signature) return
    aiVerificationObserved.set(runId, signature)
    const previous = aiTraceStore.runs.get(runId)
    const active = ['running', 'cancelling'].includes(channel.status)
    aiTraceStore.run(runId, { status: active ? 'running' : channel.status,
      phase: active ? 'verifying' : channel.status === 'completed' ? 'queue_ready' : 'verifying',
      verificationPhase: channel.phase, verifiedCount: channel.completed, verificationTotal: channel.total,
      localCacheHits: channel.performance?.cacheHits, error: channel.status === 'failed' ? channel.error : null })
    if (!active && channel.status === 'completed' && previous.verificationReportId !== channel.latestJobId) {
      aiTraceStore.run(runId, { verificationReportId: channel.latestJobId })
      void auditWorkspaceManager.getReport('dedupe').then(report => {
        if (report?.options?.aiRunId === runId) aiTraceStore.run(runId, { queueGroups: report.summary?.duplicateGroups || 0,
          queueEligible: report.summary?.eligibleDuplicateGroups || 0, excludedItems: report.summary?.excludedItems || 0 })
      }).catch(error => console.error('AI queue detail:', error.code || 'AI_TRACE_REPORT_FAILED'))
    }
  }
}
auditWorkspaceManager.on('state', sendAuditState)
aiReviewService.on('state', state => {
  safeSend(mainWindow, 'ai:state', state)
  auditMessenger?.send('ai:state', state)
  sendAuditState(auditWorkspaceManager.getState())
})
aiOAuth.on('state', state => {
  safeSend(mainWindow, 'ai:auth-state', state)
  auditMessenger?.send('ai:auth-state', state)
})
const getColumns = async (sequelize, tableName) => {
  const query = `PRAGMA table_info(${tableName})`
  const [results] = await sequelize.query(query)
  return results.map(column => column.name)
}
const databaseReady = (async () => {
  const columns = await getColumns(Manga.sequelize, 'Mangas')
  if (['hiddenBook', 'readCount'].some(c => !columns.includes(c))) {
    await Manga.sync({ alter: true })
  } else {
    await Manga.sync()
  }
  await Metadata.sync()
  Manga.setPathContext?.({ libraryRoot: setting.library, storePath: STORE_PATH, libraryKey: desktopRuntime.libraryKey })
})()

process
  .on('unhandledRejection', (reason, promise) => {
    appLogger.error('runtime', 'unhandled_rejection', '未处理的 Promise 拒绝', {
      details: { reason: String(reason?.message || reason), promise: String(promise) }
    })
  })
  .on('uncaughtException', err => {
    appLogger.error('runtime', 'uncaught_exception', '未捕获异常', { details: { errorCode: err?.code || err?.message || String(err) } })
    appLogger.close().then(() => app.exit(1), () => app.exit(1))
  })

const sendMessageToWebContents = (message, targetWebContents = null) => {
  console.log(message)
  const recipient = targetWebContents && !targetWebContents.isDestroyed()
    ? targetWebContents
    : isWindowAvailable(mainWindow)
      ? mainWindow.webContents
      : null
  if (recipient) recipient.send('send-message', message)
}

let mainWindow
let revealMainWindowOnReady = false
const revealMainWindow = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.setSkipTaskbar(false)
  mainWindow.show()
  mainWindow.focus()
}
let auditWindow
let aiInspectorWindow
let aiInspectorSelection = {}
let auditMessenger
auditMessenger = createWindowMessenger({ getWindow: () => auditWindow })
const sendRuntimeLog = entry => {
  safeSend(mainWindow, 'runtime:log', entry)
  auditMessenger?.send('runtime:log', entry)
}
const sendRuntimeState = state => {
  safeSend(mainWindow, 'runtime:state', state)
  auditMessenger?.send('runtime:state', state)
}
appLogger.onEntry(sendRuntimeLog)
taskRegistry.onChange(sendRuntimeState)
const traceUpdates = new Map()
let traceUpdateTimer
aiTraceStore.on('event', event => {
  traceUpdates.set(`${event.runId}/${event.batch?.batchId || 'run'}`, event)
  if (traceUpdateTimer) return
  traceUpdateTimer = setTimeout(() => {
    traceUpdateTimer = null
    const updates = [...traceUpdates.values()].sort((left, right) => left.seq - right.seq)
    traceUpdates.clear()
    safeSend(mainWindow, 'ai-trace:events', updates)
    auditMessenger?.send('ai-trace:events', updates)
    safeSend(aiInspectorWindow, 'ai-trace:events', updates)
  }, 250)
  traceUpdateTimer.unref()
})
aiTraceStore.on('storage-error', code => {
  safeSend(mainWindow, 'ai-trace:events', [{ error: code }])
  auditMessenger?.send('ai-trace:events', [{ error: code }])
  safeSend(aiInspectorWindow, 'ai-trace:events', [{ error: code }])
})
let jmComicBrowserWindow
let bookDetailWindowRegistry
let tray
let screenWidth
const viewerSessions = new Map()
let appIsQuitting = false

const isWindowAvailable = win => Boolean(win && !win.isDestroyed())
bookDetailWindowRegistry = createBookDetailWindowRegistry({ isWindowAvailable })

const notifyBookChanged = async ({ bookId, type = 'updated', sourceWebContents = null }) => {
  const normalizedBookId = normalizeBookId(bookId)
  if (!normalizedBookId) return null
  const book = type === 'deleted' ? null : await bookDetailService.getEffectiveBookById(normalizedBookId)
  const payload = { type: book ? 'updated' : 'deleted', bookId: normalizedBookId, book }

  if (isWindowAvailable(mainWindow) && mainWindow.webContents !== sourceWebContents) {
    safeSend(mainWindow, 'book-detail:book-changed', payload)
  }
  bookDetailWindowRegistry.broadcast('book-detail:book-changed', payload, { excludeSender: sourceWebContents })
  return payload
}

const notifyLibraryChanged = ({ sourceWebContents = null } = {}) => {
  const payload = { changedAt: Date.now() }
  if (isWindowAvailable(mainWindow) && mainWindow.webContents !== sourceWebContents) {
    safeSend(mainWindow, 'book-detail:library-changed', payload)
  }
  bookDetailWindowRegistry.broadcast('book-detail:library-changed', payload)
}

const openExternalHttpUrl = async value => {
  const parsedUrl = new URL(String(value || ''))
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('UNSUPPORTED_URL_PROTOCOL')
  await shell.openExternal(parsedUrl.toString())
  return true
}

const getThemeBackgroundColor = theme => {
  const classes = new Set(String(theme || '').split(/\s+/).filter(Boolean))
  if (classes.has('exhentai')) return '#34353b'
  if (classes.has('e-hentai')) return '#e2e0d2'
  if (classes.has('nhentai')) return '#0d0d0d'
  return classes.has('light') ? '#ffffff' : '#141414'
}

const createTray = () => {
  if (tray) return
  const iconPath = path.join(__dirname, 'public/icon.png')
  tray = new Tray(iconPath)
  tray.setToolTip('exhentai-manga-manager')
  tray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
        mainWindow.minimize()
      } else if (mainWindow.isMinimized()) {
        mainWindow.restore()
        mainWindow.setSkipTaskbar(false)
        mainWindow.focus()
      } else {
        mainWindow.show()
        mainWindow.setSkipTaskbar(false)
        mainWindow.focus()
      }
    }
  })
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'show window',
      click: () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) {
            mainWindow.restore()
          } else {
            mainWindow.show()
          }
          mainWindow.setSkipTaskbar(false)
          mainWindow.focus()
        }
      }
    },
    {
      label: 'exit',
      click: async () => {
        appIsQuitting = true
        await Promise.allSettled([auditWorkspaceManager.interruptForExit(), aiReviewService.interruptForExit()])
        await aiTraceStore.close()
        closeJmComicBrowserWindow()
        if (auditWindow && !auditWindow.isDestroyed()) auditWindow.destroy()
        if (aiInspectorWindow && !aiInspectorWindow.isDestroyed()) aiInspectorWindow.destroy()
        bookDetailWindowRegistry.destroyAll()
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy()
        app.quit()
      }
    }
  ])
  tray.setContextMenu(contextMenu)
}

const createWindow = () => {
  const mainWindowState = windowStateKeeper({
    defaultWidth: 1560,
    defaultHeight: 1000
  })
  const win = new BrowserWindow({
    'x': mainWindowState.x,
    'y': mainWindowState.y,
    'width': mainWindowState.width,
    'height': mainWindowState.height,
    title: `${require('./package.json').name} ${require('./package.json').version}`,
    backgroundColor: getThemeBackgroundColor(setting.theme),
    webPreferences: {
      webSecurity: app.isPackaged ? true : false,
      preload: path.join(__dirname, 'preload.js')
    },
    show: false
  })
  const startupQuery = {
    theme: setting.theme || 'light e-hentai',
    language: !setting.language || setting.language === 'default' ? app.getLocale() : setting.language
  }
  if (app.isPackaged) {
    win.loadFile('dist/index.html', { query: startupQuery })
  } else {
    win.loadURL(`${DEV_SERVER_URL}/?${new URLSearchParams(startupQuery)}`)
  }
  mainWindowState.manage(win)
  win.setMenuBarVisibility(false)
  win.setAutoHideMenuBar(true)
  const menu = Menu.buildFromTemplate(prepareTemplate(win))
  Menu.setApplicationMenu(menu)
  win.webContents.on('did-finish-load', () => {
    const name = require('./package.json').name
    const version = require('./package.json').version
    win.setTitle(name + ' ' + version)
  })
  win.once('ready-to-show', () => {
    if (revealMainWindowOnReady) {
      revealMainWindowOnReady = false
      revealMainWindow()
    } else if (setting.minimizeOnStart) {
      if (setting.minimizeToTray) {
        createTray()
        win.hide()
        win.setSkipTaskbar(true)
      } else {
        win.minimize()
      }
    }
    if (!desktopCleanupPromptShown && desktopCleanupDir) {
      desktopCleanupPromptShown = true
      void promptDesktopCleanup({ dialog, window: win, cleanupDir: desktopCleanupDir })
    }
  })
  win.on('close', event => {
    if (appIsQuitting) return
    event.preventDefault()
    if (setting.closeToTray) {
      createTray()
      win.hide()
      win.setSkipTaskbar(true)
    } else {
      app.quit()
    }
  })
  win.on('minimize', (event) => {
    if (setting.minimizeToTray) {
      event.preventDefault()
      createTray()
      win.hide()
      win.setSkipTaskbar(true)
    }
  })
  win.on('restore', () => {
    win.show()
    win.setSkipTaskbar(false)
  })
  win.on('show', () => {
    win.setSkipTaskbar(false)
  })
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
  // The HTML loading screen can paint while the renderer's modules are loading.
  // Keep the user's minimized/tray startup preference, but do not hide normal starts.
  if (!setting.minimizeOnStart || revealMainWindowOnReady) win.show()
  return win
}

const createAuditWindow = () => {
  if (auditWindow && !auditWindow.isDestroyed()) {
    auditWindow.show()
    auditWindow.focus()
    return auditWindow
  }
  const auditWindowState = windowStateKeeper({
    defaultWidth: 1320,
    defaultHeight: 860,
    file: 'audit-window-state.json'
  })
  const win = new BrowserWindow({
    x: auditWindowState.x,
    y: auditWindowState.y,
    width: auditWindowState.width,
    height: auditWindowState.height,
    minWidth: 760,
    minHeight: 600,
    webPreferences: {
      webSecurity: app.isPackaged,
      preload: path.join(__dirname, 'audit-preload.js')
    },
    show: false
  })
  auditWindow = win
  auditMessenger.markLoading()
  auditWindowState.manage(win)
  win.setMenuBarVisibility(false)
  win.setAutoHideMenuBar(true)
  if (app.isPackaged) win.loadFile('dist/audit.html')
  else win.loadURL(`${DEV_SERVER_URL}/audit.html`)
  win.once('ready-to-show', () => win.show())
  win.webContents.on('did-start-loading', () => auditMessenger.markLoading())
  win.webContents.on('render-process-gone', () => auditMessenger.markLoading())
  win.webContents.on('destroyed', () => auditMessenger.markLoading())
  win.webContents.on('did-finish-load', () => {
    win.setTitle('exhentai-manga-manager | Library Audit')
    auditMessenger.markReady()
    auditMessenger.send('audit:state', auditWorkspaceManager.getState())
  })
  let closePromptOpen = false
  win.on('close', event => {
    if (appIsQuitting || !auditWorkspaceManager.getState().activeTask) return
    event.preventDefault()
    if (closePromptOpen) return
    closePromptOpen = true
    dialog.showMessageBox(win, {
      type: 'question',
      title: '任务仍在进行',
      message: '审计任务仍在后台运行。隐藏窗口并继续任务吗？',
      buttons: ['隐藏并继续', '返回'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    }).then(result => {
      if (result.response === 0 && !win.isDestroyed()) win.hide()
    }).finally(() => {
      closePromptOpen = false
    })
  })
  win.on('closed', () => {
    if (auditWindow === win) auditWindow = null
    auditMessenger.dispose()
  })
  return win
}

const createAiInspectorWindow = selection => {
  aiInspectorSelection = selection || {}
  if (aiInspectorWindow && !aiInspectorWindow.isDestroyed()) {
    aiInspectorWindow.show()
    aiInspectorWindow.focus()
    safeSend(aiInspectorWindow, 'ai-trace:select', aiInspectorSelection)
    return
  }
  const state = windowStateKeeper({ defaultWidth: 1380, defaultHeight: 900, file: 'ai-inspector-window-state.json' })
  const win = new BrowserWindow({ x: state.x, y: state.y, width: state.width, height: state.height, minWidth: 800, minHeight: 600,
    show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'ai-inspector-preload.js') } })
  aiInspectorWindow = win
  state.manage(win)
  win.setMenuBarVisibility(false)
  if (app.isPackaged) win.loadFile('dist/ai-inspector.html')
  else win.loadURL(`${DEV_SERVER_URL}/ai-inspector.html`)
  win.once('ready-to-show', () => win.show())
  win.on('closed', () => { if (aiInspectorWindow === win) aiInspectorWindow = null })
}

const focusBookDetailWindow = win => {
  if (!isWindowAvailable(win)) return false
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  return true
}

const sendBookDetailContext = win => {
  const entry = bookDetailWindowRegistry.getByWindow(win)
  if (!entry) return false
  return safeSend(win, 'book-detail:open', entry.context)
}

const bookDetailOpenRequests = new Map()

const openBookDetailWindow = async request => {
  const context = normalizeBookDetailContext(request)
  const existing = bookDetailWindowRegistry.findByBookId(context.bookId)
  if (existing) {
    existing.context = context
    focusBookDetailWindow(existing.window)
    sendBookDetailContext(existing.window)
    return { success: true, reused: true, windowId: existing.window.id, context }
  }
  if (bookDetailOpenRequests.has(context.bookId)) return await bookDetailOpenRequests.get(context.bookId)

  const operation = (async () => {
    await databaseReady
    const book = await bookDetailService.getEffectiveBookById(context.bookId)
    if (!book) throw new Error('BOOK_NOT_FOUND')
    const reopened = bookDetailWindowRegistry.findByBookId(context.bookId)
    if (reopened) {
      reopened.context = context
      focusBookDetailWindow(reopened.window)
      sendBookDetailContext(reopened.window)
      return { success: true, reused: true, windowId: reopened.window.id, context }
    }
    const detailWindow = createBookDetailWindow(context)
    return { success: true, reused: false, windowId: detailWindow.id, context }
  })().finally(() => bookDetailOpenRequests.delete(context.bookId))
  bookDetailOpenRequests.set(context.bookId, operation)
  return await operation
}

const getCascadedBookDetailPosition = (windowState, windowIndex) => {
  if (!Number.isInteger(windowState.x) || !Number.isInteger(windowState.y)) return {}
  const offset = (windowIndex % 8) * 28
  const desiredBounds = {
    x: windowState.x + offset,
    y: windowState.y + offset,
    width: windowState.width,
    height: windowState.height
  }
  const workArea = screen.getDisplayMatching(desiredBounds).workArea
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - desiredBounds.width)
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - desiredBounds.height)
  return {
    x: Math.min(Math.max(desiredBounds.x, workArea.x), maxX),
    y: Math.min(Math.max(desiredBounds.y, workArea.y), maxY)
  }
}

const createBookDetailWindow = context => {
  const detailWindowState = windowStateKeeper({
    defaultWidth: 1280,
    defaultHeight: 860,
    file: 'book-detail-window-state.json'
  })
  const position = getCascadedBookDetailPosition(detailWindowState, bookDetailWindowRegistry.size)
  const win = new BrowserWindow({
    ...position,
    width: detailWindowState.width,
    height: detailWindowState.height,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: getThemeBackgroundColor(setting.theme),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: app.isPackaged,
      preload: path.join(__dirname, 'book-detail-preload.js')
    },
    show: false
  })
  bookDetailWindowRegistry.register(win, context)
  detailWindowState.manage(win)
  win.setMenuBarVisibility(false)
  win.setAutoHideMenuBar(true)
  if (app.isPackaged) win.loadFile('dist/book-detail.html')
  else win.loadURL(`${DEV_SERVER_URL}/book-detail.html`)
  win.once('ready-to-show', () => win.show())
  win.webContents.on('did-finish-load', () => {
    win.setTitle('exhentai-manga-manager | Book Detail')
    sendBookDetailContext(win)
    safeSend(win, 'book-detail:lock-state', libraryTaskCoordinator.getState())
  })
  win.on('closed', () => {
    bookDetailWindowRegistry.unregister(win)
  })
  return win
}

app.commandLine.appendSwitch('js-flags', '--max-old-space-size=65536')
// app.disableHardwareAcceleration()
appReadyPromise.then(async () => {
  await auditWorkspaceManager.initialize()
  await aiReviewService.initialize()
  await clearFolder(VIEWER_PATH)
  appLogger.info('runtime', 'ready', '桌面运行时已就绪')
  const primaryDisplay = screen.getPrimaryDisplay()
  screenWidth = Math.floor(primaryDisplay.workAreaSize.width * primaryDisplay.scaleFactor)
  mainWindow = createWindow()
  if (pendingActivate && mainWindow && !mainWindow.isDestroyed()) revealMainWindow()
})
app.removeListener('activate', earlyActivate)
app.on('activate', () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.removeListener('second-instance', earlySecondInstance)
app.on('second-instance', () => {
  revealMainWindowOnReady = true
  revealMainWindow()
})
if (pendingSecondInstance) revealMainWindowOnReady = true

app.on('before-quit', event => {
  aiOAuth.dispose()
  if (appIsQuitting) {
    closeJmComicBrowserWindow()
    return
  }
  event.preventDefault()
  appIsQuitting = true
  appLogger.info('runtime', 'shutdown.start', '开始关闭桌面运行时')
  Promise.allSettled([auditWorkspaceManager.interruptForExit(), aiReviewService.interruptForExit()]).then(async () => {
    await aiTraceStore.close()
    appLogger.info('runtime', 'shutdown.finish', '桌面运行时已关闭')
    await appLogger.close()
  }).finally(() => {
    closeJmComicBrowserWindow()
    app.quit()
  })
})

process.on('exit', () => {
  app.quit()
})

// base function
const loadBookListFromBrFile = async () => {
  try {
    const buffer = await fs.promises.readFile(path.join(STORE_PATH, 'bookList.json.br'))
    const decodeBuffer = await promisify(brotliDecompress)(buffer)
    return JSON.parse(decodeBuffer.toString())
  } catch {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(STORE_PATH, 'bookList.json'), { encoding: 'utf-8' }))
    } catch {
      return []
    }
  }
}

const loadLegecyBookListFromFile = async () => {
  const bookList = await loadBookListFromBrFile()
  try {
    shell.trashItem(path.join(STORE_PATH, 'bookList.json.br'))
    shell.trashItem(path.join(STORE_PATH, 'bookList.json'))
  } catch {
    console.log('Remove Legecy BookList Failed')
  }
  return bookList
}

const loadBookListFromDatabase = async () => {
  let bookList = await desktopLibrary.load({ scan: false, mode: 'quick' })
  if (_.isEmpty(bookList)) {
    const legacyBookList = await loadLegecyBookListFromFile()
    if (!_.isEmpty(legacyBookList)) {
      await saveBookListToDatabase(legacyBookList)
      bookList = await desktopLibrary.load({ scan: false, mode: 'quick' })
    }
  }
  setProgressBar(-1)
  return bookList
}

const saveBookListToDatabase = async (data) => {
  console.log('Empty Exist BookList and Saved New BookList')
  const localFields = ['id', 'coverPath', 'hash', 'filepath', 'type', 'pageCount', 'bundleSize', 'mtime', 'coverHash', 'status', 'date', 'rating', 'url', 'mark', 'hiddenBook', 'readCount', 'exist', 'createdAt', 'updatedAt', 'relativePath', 'libraryKey']
  const localRows = data.map(book => Object.fromEntries(localFields
    .filter(key => Object.hasOwn(book, key))
    .map(key => [key, book[key]])))
  await Manga.destroy({ truncate: true })
  await Manga.bulkCreate(localRows)
}

const prepareImportSqliteCopy = async (sourcePath) => {
  const tempDir = path.join(TEMP_PATH, `import_sqlite_${nanoid(8)}`)
  const sqlitePath = path.join(tempDir, path.basename(sourcePath))
  await fs.promises.mkdir(tempDir, { recursive: true })
  await fs.promises.copyFile(sourcePath, sqlitePath)
  return { tempDir, sqlitePath }
}

const prepareImportSqliteIndexes = async (sqlitePath) => {
  const db = await open({
    filename: sqlitePath,
    driver: sqlite3.Database
  })

  try {
    await db.exec('CREATE INDEX IF NOT EXISTS idx_gallery_gid_token ON gallery(gid, token)')
  } finally {
    await db.close()
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

const JM_COMIC_BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const JM_COMIC_BROWSER_TIMEOUT = 45000

const getJmComicBrowserWindow = () => {
  if (jmComicBrowserWindow && !jmComicBrowserWindow.isDestroyed()) return jmComicBrowserWindow
  jmComicBrowserWindow = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    title: '禁漫天堂验证',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false
    }
  })
  jmComicBrowserWindow.setMenuBarVisibility(false)
  jmComicBrowserWindow.webContents.setUserAgent(JM_COMIC_BROWSER_USER_AGENT)
  jmComicBrowserWindow.on('closed', () => {
    jmComicBrowserWindow = null
  })
  return jmComicBrowserWindow
}

const closeJmComicBrowserWindow = () => {
  if (jmComicBrowserWindow && !jmComicBrowserWindow.isDestroyed()) jmComicBrowserWindow.destroy()
  jmComicBrowserWindow = null
}

const readJmComicBrowserPage = async ({ url, referer = null } = {}) => {
  const win = getJmComicBrowserWindow()
  if (!win || win.isDestroyed()) throw new Error('JMCOMIC_BROWSER_UNAVAILABLE')
  const extraHeaders = referer ? `Referer: ${referer}\r\n` : undefined
  try {
    await win.loadURL(url, extraHeaders ? { extraHeaders } : undefined)
  } catch (error) {
    if (win.isDestroyed()) throw new Error('JMCOMIC_BROWSER_UNAVAILABLE')
    console.log(`JMComic browser navigation failed for ${url}: ${error}`)
  }

  const deadline = Date.now() + JM_COMIC_BROWSER_TIMEOUT
  let shownForVerification = false
  while (Date.now() < deadline) {
    if (win.isDestroyed()) throw new Error('JMCOMIC_BROWSER_UNAVAILABLE')
    const state = await win.webContents.executeJavaScript(`(() => {
      const html = document.documentElement?.outerHTML || ''
      const text = document.body?.innerText || ''
      const challenge = /Just a moment|Verify you are human|Performing security verification|Checking your browser/i.test(text) || /challenges\\.cloudflare\\.com|challenge-platform/i.test(html)
      return { html, text, challenge, url: location.href }
    })()`, true)
    if (!state.challenge && state.html) {
      win.hide()
      return { body: state.html, finalUrl: state.url || url, status: 200 }
    }
    if (!shownForVerification && Date.now() + 40000 < deadline) {
      shownForVerification = true
      win.show()
      win.focus()
    }
    await wait(500)
  }
  if (win && !win.isDestroyed()) win.hide()
  throw new Error('JMCOMIC_BROWSER_CHALLENGE')
}

const fetchJmComicBrowserBinary = async ({ imageUrl, referer = null } = {}) => {
  const headers = {
    Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'User-Agent': JM_COMIC_BROWSER_USER_AGENT,
    ...(referer ? { Referer: referer } : {})
  }
  const response = await session.defaultSession.fetch(imageUrl, {
    headers,
    redirect: 'follow'
  })
  const buffer = Buffer.from(await response.arrayBuffer())
  return {
    buffer,
    status: response.status,
    contentType: response.headers.get('content-type') || ''
  }
}

setJmComicBrowserFetchers({
  fetchText: readJmComicBrowserPage,
  fetchBinary: fetchJmComicBrowserBinary
})

const rmWithRetry = async (targetPath, options, retryCount = 20) => {
  const retryableErrors = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY'])
  for (let attempt = 0; attempt <= retryCount; attempt++) {
    try {
      await fs.promises.rm(targetPath, options)
      return
    } catch (error) {
      if (attempt >= retryCount || !retryableErrors.has(error?.code)) throw error
      await wait(Math.min(250 * (attempt + 1), 2000))
    }
  }
}

const cleanupScanTempFolder = async (tempPath) => {
  try {
    await rmWithRetry(tempPath, { recursive: true, force: true })
  } catch (error) {
    console.log(`Cleanup scan temp folder ${tempPath} failed because ${error}`)
  }
}

const splitImportBooks = (items, workerCount) => {
  const chunks = Array.from({ length: workerCount }, () => [])
  items.forEach((item, index) => {
    chunks[index % workerCount].push(item)
  })
  return chunks.filter(chunk => chunk.length > 0)
}

const runImportSqliteWorkers = async ({ sqlitePath, bookList }) => {
  const bookById = new Map(bookList.map(book => [book.id, book]))
  const importBookList = bookList
    .filter(book => book.status !== 'tagged')
    .map(book => _.pick(book, ['id', 'status', 'filepath', 'type', 'title', 'coverHash']))

  const total = importBookList.length
  const operationId = nanoid()
  const startedAt = Date.now()
  let status = 'failed'
  let stopRequested = false
  let workers = []
  const requestStop = () => {
    stopRequested = true
    workers.forEach(worker => worker.postMessage({ type: 'cancel' }))
  }
  taskRegistry.begin({ operationId, module: 'library', task: 'import-sqlite', phase: 'preparing', total, onCancel: requestStop })
  appLogger.info('library', 'import.start', '开始导入 SQLite 元数据', { operationId, taskType: 'import-sqlite' })
  try {
    let result = { status: 'completed', matchedCount: 0, completedCount: 0, total }
    if (total === 0) {
      setProgressBar(1)
    } else {
      const concurrency = Math.min(normalizeMatchConcurrency(setting.matchConcurrency), total)
      const chunks = splitImportBooks(importBookList, concurrency)
      const importCopy = await prepareImportSqliteCopy(sqlitePath)

      try {
        if (!stopRequested) {
          taskRegistry.progress(operationId, { phase: 'indexing' })
          await prepareImportSqliteIndexes(importCopy.sqlitePath)
        }
        if (!stopRequested) {
          taskRegistry.progress(operationId, { phase: 'matching' })
          result = await new Promise((resolve, reject) => {
          let settled = false
          let doneWorkerCount = 0
          const workerResult = {
            status: 'completed',
            matchedCount: 0,
            completedCount: 0,
            total
          }
          let saveQueue = Promise.resolve()
          let settling = false
          let failure = null
          let savingStarted = false
          const workerProgress = new Map()
          const workerDone = new Map()
          let lastProgressSentAt = 0
          workers = chunks.map((chunk, workerId) => {
            workerProgress.set(workerId, 0)
            workerDone.set(workerId, false)
            return new Worker(path.join(__dirname, 'modules/import_sqlite_worker.js'), {
              workerData: {
                workerId,
                sqlitePath: importCopy.sqlitePath,
                bookList: chunk,
                tempPath: TEMP_PATH,
                sevenZipPath: desktopRuntime.paths.sevenZipPath
              }
            })
          })

          const terminateWorkers = () => {
            workers.forEach(worker => worker.terminate().catch(() => {}))
          }

          let resolveWorkersExited
          let exitedWorkerCount = 0
          const workersExited = new Promise(resolve => {
            resolveWorkersExited = resolve
          })

          const settleAfterResources = () => {
            if (settling || (!failure && doneWorkerCount < workers.length)) return
            settling = true
            const saved = saveQueue.catch(error => {
              if (!failure) failure = error instanceof Error ? error : new Error(String(error))
            })
            Promise.all([workersExited, saved]).then(() => {
              settled = true
              if (failure) {
                reject(failure)
                return
              }
              workerResult.status = stopRequested ? 'cancelled' : 'completed'
              resolve(workerResult)
            })
          }

          const requestFailure = (error, terminateWorker = false) => {
            if (settled) return
            if (!failure) failure = error instanceof Error ? error : new Error(String(error))
            if (terminateWorker) terminateWorkers()
            settleAfterResources()
          }

          const enqueueSave = (bookId, metadata) => {
            if (failure) return
            saveQueue = saveQueue.then(async () => {
              const book = bookById.get(bookId)
              if (!book) return
              _.assign(book, metadata, { status: 'tagged' })
              await desktopLibrary.saveBook({ id: bookId, ...metadata, status: 'tagged' })
            })
            saveQueue.catch(error => requestFailure(error))
          }

          const postImportProgress = (force = false) => {
            const completedCount = Array.from(workerProgress.values()).reduce((sum, count) => sum + count, 0)
            workerResult.completedCount = completedCount
            taskRegistry.progress(operationId, { completed: completedCount, total })
            const now = Date.now()
            if (!force && now - lastProgressSentAt < 100) return
            lastProgressSentAt = now
            setProgressBar(total ? completedCount / total : 1)
          }

          const finishAfterSaves = () => {
            if (savingStarted || failure) return
            savingStarted = true
            taskRegistry.progress(operationId, { phase: 'saving', cancellable: false, completed: workerResult.completedCount, total })
            settleAfterResources()
          }

          workers.forEach((worker, workerId) => {
            worker.on('message', message => {
              if (settled || failure) return
              switch (message.type) {
                case 'matched':
                  enqueueSave(message.bookId, message.metadata)
                  break
                case 'progress':
                  workerProgress.set(message.workerId ?? workerId, message.completedCount)
                  postImportProgress(message.completedCount >= chunks[workerId].length)
                  break
                case 'done':
                  workerResult.matchedCount += message.matchedCount
                  doneWorkerCount += 1
                  workerDone.set(workerId, true)
                  workerProgress.set(message.workerId ?? workerId, message.completedCount)
                  postImportProgress(doneWorkerCount >= workers.length)
                  if (doneWorkerCount >= workers.length) finishAfterSaves()
                  break
                case 'error':
                  requestFailure(new Error(message.error), true)
                  break
              }
            })

            worker.on('error', error => requestFailure(error))
            worker.on('exit', code => {
              if (settled) return
              exitedWorkerCount += 1
              if (!failure && code !== 0) failure = new Error(`Import worker ${workerId} exited with code ${code}`)
              if (!failure && !workerDone.get(workerId)) failure = new Error(`Import worker ${workerId} exited before completing`)
              if (exitedWorkerCount >= workers.length) resolveWorkersExited()
              settleAfterResources()
            })
          })
          })
        }
        if (stopRequested) result.status = 'cancelled'
      } finally {
        taskRegistry.progress(operationId, { phase: 'cleanup', cancellable: false, completed: result.completedCount, total })
        await rmWithRetry(importCopy.tempDir, { recursive: true, force: true })
      }
    }
    const event = result.status === 'cancelled' ? 'import.cancelled' : 'import.finish'
    const message = result.status === 'cancelled' ? 'SQLite 元数据导入已停止' : 'SQLite 元数据导入完成'
    appLogger[result.status === 'cancelled' ? 'warn' : 'info']('library', event, message, {
      operationId, taskType: 'import-sqlite',
      details: { completed: result.completedCount, total, matchedCount: result.matchedCount, durationMs: Date.now() - startedAt }
    })
    status = result.status
    return result
  } catch (error) {
    appLogger.error('library', 'import.failed', 'SQLite 元数据导入失败', {
      operationId, taskType: 'import-sqlite', details: { errorCode: error.code || 'IMPORT_SQLITE_FAILED', durationMs: Date.now() - startedAt }
    })
    throw error
  } finally {
    taskRegistry.finish(operationId, { status })
  }
}

const setProgressBar = (progress, targetWindow = mainWindow) => {
  if (!isWindowAvailable(targetWindow)) return
  targetWindow.setProgressBar(progress)
}

const clearFolder = async (Folder) => {
  try {
    await fs.promises.rm(Folder, { recursive: true, force: true })
    await fs.promises.mkdir(Folder, { recursive: true })
  } catch (err) {
    console.log(err)
  }
}

const runWithConcurrency = async (items, concurrencyLimit, task) => {
  const workerCount = Math.min(normalizeScanConcurrency(concurrencyLimit), items.length)
  let nextIndex = 0
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      await task(items[index], index)
    }
  })
  const results = await Promise.allSettled(workers)
  const rejected = results.find(result => result.status === 'rejected')
  if (rejected) throw rejected.reason
}

const createSerialQueue = () => {
  let queue = Promise.resolve()
  return (task) => {
    const result = queue.then(task)
    queue = result.catch(() => {})
    return result
  }
}

const createScanProgressPoster = (totalCount) => {
  const intervalMs = 100
  let completedCount = 0
  let lastSentAt = 0

  return () => {
    completedCount += 1
    const now = Date.now()
    const force = completedCount >= totalCount
    if (!force && completedCount < totalCount && now - lastSentAt < intervalMs) return
    lastSentAt = now
    setProgressBar(totalCount ? completedCount / totalCount : 1)
  }
}

const withScanTempFolder = async (task) => {
  const tempPath = path.join(TEMP_PATH, `scan_${nanoid(8)}`)
  await fs.promises.mkdir(tempPath, { recursive: true })
  try {
    return await task(tempPath)
  } finally {
    await cleanupScanTempFolder(tempPath)
  }
}

const createBookFromCoverData = (filepath, type, coverData) => {
  const { targetFilePath, targetHash, coverPath, pageCount, bundleSize, mtime, coverHash } = coverData
  if (!targetFilePath || !coverPath) return null

  const hash = targetHash || createHash('sha1').update(fs.readFileSync(targetFilePath)).digest('hex')
  return {
    title: path.basename(filepath),
    coverPath,
    hash,
    filepath,
    type,
    id: nanoid(),
    pageCount,
    bundleSize,
    mtime: mtime.toJSON(),
    coverHash,
    status: 'non-tag',
    date: Date.now()
  }
}


// library and metadata
const selectLANManga = (list, hash, mangaId) => {
  const matches = list.filter(item => item.hash === hash)
  if (matches.length > 1 && !mangaId) return { book: null, ambiguous: true }
  return { book: matches.find(item => !mangaId || String(item.id) === String(mangaId)) || null, ambiguous: false }
}

const findLANManga = async (hash, mangaId) => {
  const matches = await Manga.findAll({ where: { hash }, raw: true })
  if (matches.length > 1 && !mangaId) return { book: null, ambiguous: true }
  return { book: matches.find(item => !mangaId || String(item.id) === String(mangaId)) || null, ambiguous: false }
}

const sendLANManga = (res, selection, missingMessage = 'Manga not found') => {
  if (selection.ambiguous) {
    res.status(409).send('Manga hash is ambiguous; mangaId is required')
    return false
  }
  if (!selection.book) {
    res.status(404).send(missingMessage)
    return false
  }
  return true
}

const handleLoadBookList = async scan => {
  if (scan) {
    sendMessageToWebContents('Start loading library')
    await clearFolder(TEMP_PATH)

    const bookList = await Manga.findAll({ raw: true })
    bookList.forEach(b => b.exist = false)

    let list = await getBookFilelist(setting.library)
    if (!_.isEmpty(setting.excludeFile)) {
      let excludeRe
      try {
        excludeRe = new RegExp(setting.excludeFile)
        list = _.filter(list, file => !excludeRe.test(file.filepath))
      } catch {
        console.log('Illegal regular expressions')
      }
    }
    const listLength = list.length
    sendMessageToWebContents(`Load ${listLength} book from library`)
    const saveQueue = createSerialQueue()
    const bookListQueue = createSerialQueue()
    const postScanProgress = createScanProgressPoster(listLength)

    const scanOneBook = async (bookFile, index) => {
      try {
        const { filepath, type } = bookFile
        const foundData = await bookListQueue(() => Promise.resolve(bookList.find(b => b.filepath === filepath)))
        if (foundData === undefined) {
          /*
          * check whether the file is the relocated only
          * return the existing data if and only if there is one match
          * */
          const existingManga = await findSameFile(filepath, type, Manga)
          if (existingManga) {
            await bookListQueue(async () => {
              // the file is relocated only, so no need to regenerate the cover
              const foundPrevBook = bookList.find(b => b.id === existingManga.id)
              if (!foundPrevBook) return
              // this is necessary otherwise it will be deleted in the next step
              foundPrevBook.exist = true
              // update the Mangas table in database.sqlite
              const newCoverPath = path.join(COVER_PATH, path.basename(foundPrevBook.coverPath))
              foundPrevBook.coverPath = newCoverPath
              await saveQueue(() => Manga.update(
                { filepath: filepath, coverPath: newCoverPath },
                { where: { id: existingManga.id } }
              ))
            })
          } else {
            // this is the new file, so generate the cover
            const newBook = await withScanTempFolder(async (tempPath) => {
              const coverData = await geneCover(filepath, type, { tempPath, coverPath: COVER_PATH, sevenZipPath: desktopRuntime.paths.sevenZipPath })
              return createBookFromCoverData(filepath, type, coverData)
            })
            if (newBook) {
              newBook.exist = true
              await bookListQueue(async () => {
                bookList.push(newBook)
                await saveQueue(() => Manga.create(newBook))
              })
            }
          }
        } else {
          await bookListQueue(async () => {
            foundData.exist = true
            if (isPortable) {
              const newCoverPath = path.join(COVER_PATH, path.basename(foundData.coverPath))
              if (foundData.coverPath !== newCoverPath) {
                foundData.coverPath = newCoverPath
                await saveQueue(() => Manga.update({ coverPath: newCoverPath }, { where: { id: foundData.id } }))
              }
            }
          })
        }
      } catch (e) {
        sendMessageToWebContents(`Load ${bookFile.filepath} failed because ${e}, ${index + 1} of ${listLength}`)
      } finally {
        postScanProgress()
      }
    }

    await runWithConcurrency(list, setting.scanConcurrency, scanOneBook)
    await clearFolder(TEMP_PATH)

    const existData = bookList.filter(b => b.exist === true)
    try {
      const coverList = await fs.promises.readdir(COVER_PATH)
      const existCoverList = existData.map(b => b.coverPath)
      const removeCoverList = _.difference(coverList.map(p => path.join(COVER_PATH, p)), existCoverList)
      for (const coverPath of removeCoverList) {
        await fs.promises.rm(coverPath)
      }
    } catch (err) {
      console.log(err)
    }
    const removeData = bookList.filter(b => b.exist === false)
    for (const book of removeData) {
      await Manga.destroy({ where: { id: book.id } })
    }
    setProgressBar(-1)
  }
  return await loadBookListFromDatabase()
}

ipcMain.handle('load-book-list', async (event, request) => {
  await databaseReady
  const loadRequest = typeof request === 'boolean'
    ? { scan: request, mode: request ? 'deep' : 'quick' }
    : request && typeof request === 'object' && !Array.isArray(request) ? request : { scan: false }
  const result = await desktopLibrary.load(loadRequest)
  bookDetailService.invalidateTagCatalog()
  if (loadRequest.scan === true) setProgressBar(-1)
  if (loadRequest.scan === true) notifyLibraryChanged({ sourceWebContents: event.sender })
  return result
})

const handleForceGeneBookList = async () => {
  await Manga.destroy({ truncate: true })
  await clearFolder(TEMP_PATH)
  await clearFolder(COVER_PATH)
  sendMessageToWebContents('Start loading library')
  let list = await getBookFilelist(setting.library)
  if (!_.isEmpty(setting.excludeFile)) {
    let excludeRe
    try {
      excludeRe = new RegExp(setting.excludeFile)
      list = _.filter(list, file => !excludeRe.test(file.filepath))
    } catch {
      console.log('Illegal regular expressions')
    }
  }
  const listLength = list.length
  sendMessageToWebContents(`Load ${listLength} book from library`)
  const saveQueue = createSerialQueue()
  const postScanProgress = createScanProgressPoster(listLength)

  const rebuildOneBook = async (bookFile, index) => {
    try {
      const { filepath, type } = bookFile
      const newBook = await withScanTempFolder(async (tempPath) => {
        const coverData = await geneCover(filepath, type, { tempPath, coverPath: COVER_PATH, sevenZipPath: desktopRuntime.paths.sevenZipPath })
        return createBookFromCoverData(filepath, type, coverData)
      })
      if (newBook) {
        await saveQueue(() => Manga.create(newBook))
      }
    } catch (e) {
      sendMessageToWebContents(`Load ${bookFile.filepath} failed because ${e}, ${index + 1} of ${listLength}`)
    } finally {
      postScanProgress()
    }
  }

  await runWithConcurrency(list, setting.scanConcurrency, rebuildOneBook)
  await clearFolder(TEMP_PATH)

  setProgressBar(-1)
  return await loadBookListFromDatabase()
}

ipcMain.handle('force-gene-book-list', async event => {
  const result = await desktopLibrary.rebuild()
  bookDetailService.invalidateTagCatalog()
  setProgressBar(-1)
  notifyLibraryChanged({ sourceWebContents: event.sender })
  return result
})

const handlePatchLocalMetadata = async () => {
  const bookList = await loadBookListFromDatabase()
  const bookListLength = bookList.length
  await clearFolder(TEMP_PATH)
  await clearFolder(COVER_PATH)

  for (let i = 0; i < bookListLength; i++) {
    try {
      const book = bookList[i]
      let { filepath, type } = book
      if (!type) type = 'archive'
      const { targetFilePath, targetHash, coverPath, pageCount, bundleSize, mtime, coverHash } = await geneCover(filepath, type, {
        tempPath: TEMP_PATH, coverPath: COVER_PATH, sevenZipPath: desktopRuntime.paths.sevenZipPath
      })
      if (targetFilePath && coverPath) {
        const hash = targetHash || createHash('sha1').update(fs.readFileSync(targetFilePath)).digest('hex')
        _.assign(book, { type, coverPath, hash, pageCount, bundleSize, mtime: mtime.toJSON(), coverHash })
        await Manga.update({ type, coverPath, hash, pageCount, bundleSize, mtime: mtime.toJSON(), coverHash }, { where: { id: book.id } })
      }
      if ((i + 1) % 50 === 0) await clearFolder(TEMP_PATH)
      setProgressBar(i / bookListLength)
    } catch (e) {
      sendMessageToWebContents(`Patch ${bookList[i].filepath} failed because ${e}`)
    }
  }

  await clearFolder(TEMP_PATH)
  setProgressBar(-1)
  return bookList
}

ipcMain.handle('patch-local-metadata', async event => {
  const result = await desktopLibrary.patch()
  bookDetailService.invalidateTagCatalog()
  setProgressBar(-1)
  notifyLibraryChanged({ sourceWebContents: event.sender })
  return result
})

ipcMain.handle('metadata-refresh-batch', async (_event, requests = [], options = {}) => {
  return desktopLibrary.operation('metadata-refresh-batch', [requests, options])
})

const handlePatchLocalMetadataByBook = async (book, targetWebContents = null) => {
  let { filepath, type } = book
  if (!type) type = 'archive'
  try {
    const { targetFilePath, targetHash, coverPath, pageCount, bundleSize, mtime, coverHash } = await geneCover(filepath, type, {
      tempPath: TEMP_PATH, coverPath: COVER_PATH, sevenZipPath: desktopRuntime.paths.sevenZipPath
    })
    if (targetFilePath && coverPath) {
      const hash = targetHash || createHash('sha1').update(fs.readFileSync(targetFilePath)).digest('hex')
      await clearFolder(TEMP_PATH)
      return Promise.resolve({ coverPath, hash, pageCount, bundleSize, mtime: mtime.toJSON(), coverHash })
    }
  } catch (e) {
    sendMessageToWebContents(`Patch ${book.filepath} failed because ${e}`, targetWebContents)
    await clearFolder(TEMP_PATH)
    return Promise.reject()
  }
}

async function getEhviewerDataManually(dir) {
  try {
    const filePath = path.join(dir, '.ehviewer')
    if (fs.existsSync(filePath)) {
      return await readEhviewerFile(filePath)
    }
    return null
  } catch (error) {
    console.error('Failed to read .ehviewer file:', error)
    return null
  }
}

async function resolveBookTypeFromPath(filepath) {
  try {
    const stat = await fs.promises.stat(filepath)
    if (stat.isDirectory()) return 'folder'
  } catch (error) {
    console.error('Failed to resolve book type from path:', error)
    return null
  }

  const ext = path.extname(filepath).toLowerCase()
  if (['.zip', '.cbz'].includes(ext)) return 'zip'
  if (['.rar', '.cbr', '.7z', '.cb7'].includes(ext)) return 'archive'
  return null
}

async function getEhviewerDataByPath(filepath, type) {
  let resolvedType = type
  if (!resolvedType) {
    resolvedType = await resolveBookTypeFromPath(filepath)
  }

  switch (resolvedType) {
    case 'folder':
      return await getEhviewerDataManually(filepath)
    case 'zip':
      return await getEhviewerDataFromZip(filepath)
    case 'archive':
    return await getEhviewerDataFromArchive(filepath, TEMP_PATH, { sevenZipPath: desktopRuntime.paths.sevenZipPath })
    default:
      return null
  }
}

ipcMain.handle('get-ehviewer-data', async (event, targetPath) => {
  return await desktopLibrary.operation('get-ehviewer-data', [targetPath])
})

ipcMain.handle('patch-local-metadata-by-book', async (event, book) => {
  return await desktopLibrary.patchBook({ bookId: book?.id })
})

ipcMain.handle('refresh-metadata', async (_event, request = {}) => {
  return await desktopLibrary.operation('refresh-metadata', [request])
})

ipcMain.handle('nhentai-search', async (event, { title, filepath }) => {
  return await desktopMetadata.searchNhentai({ title, filepath })
})

ipcMain.handle('nhentai-metadata', async (event, { id, url, filepath, title }) => {
  return await desktopMetadata.nhentaiMetadata({ id, url, filepath, title })
})

ipcMain.handle('nhentai-comments', async (event, { id, url, filepath, title, page, perPage }) => {
  return await desktopMetadata.nhentaiComments({ id, url, filepath, title, page, perPage })
})

ipcMain.handle('audit:nhentai-recovery-search', async (event, { title, filepath }) => {
  return await searchNhentai({ title, filepath, setting })
})

ipcMain.handle('audit:nhentai-recovery-page-count', async (event, request = {}) => {
  return await getNhentaiGalleryPageCount({ ...request, setting })
})

ipcMain.handle('audit:jmcomic-recovery-search', async (event, { title, filepath }) => {
  return await searchJmComic({ title, filepath, setting })
})

ipcMain.handle('audit:jmcomic-recovery-page-count', async (event, request = {}) => {
  return await getJmComicInfo({ ...request, setting })
})

ipcMain.handle('ehentai:get-availability', async (event, request = {}) => {
  return await desktopMetadata.ehentaiAvailability(request)
})

ipcMain.handle('ehentai:get-metadata', async (event, request = {}) => {
  return await desktopMetadata.ehentaiMetadata(request)
})

ipcMain.handle('ehentai:get-page', async (event, request = {}) => {
  return await desktopMetadata.ehentaiPage(request)
})

ipcMain.handle('get-ex-webpage', async (event, request = {}) => {
  try {
    return await desktopMetadata.getPage(request)
  } catch (error) {
    sendMessageToWebContents(`Get ex page failed because ${error}`, event.sender)
  }
})

ipcMain.handle('post-data-ex', async (event, request = {}) => {
  try {
    return await desktopMetadata.postData(request)
  } catch (error) {
    sendMessageToWebContents(`Get ex data failed because ${error}`, event.sender)
  }
})

ipcMain.handle('save-book', async (event, book) => {
  await desktopLibrary.saveBook(book)
  const changed = await notifyBookChanged({ bookId: book?.id, sourceWebContents: event.sender })
  return changed?.book || null
})

ipcMain.handle('increment-read-count', async (event, bookId) => {
  const result = await desktopLibrary.readCount({ bookId })
  if (!result) return false
  await notifyBookChanged({ bookId, sourceWebContents: event.sender })
  return true
})

// home
ipcMain.handle('get-folder-tree', async (event, filePathList) => {
  return desktopLibrary.getFolderTree(filePathList)
})

ipcMain.handle('load-collection-list', async () => {
  return desktopLibrary.getCollections()
})

const saveCollectionListToFile = async list => {
  collectionList = list
  const targetPath = path.join(STORE_PATH, 'collectionList.json')
  const tempPath = path.join(STORE_PATH, 'collectionList.json.tmp')
  await fs.promises.writeFile(tempPath, JSON.stringify(list, null, '  '), { encoding: 'utf-8' })
  return await fs.promises.rename(tempPath, targetPath)
}

const removeBookFromCollections = async book => {
  const references = new Set([book?.id, book?.hash].filter(Boolean))
  if (!references.size) return false
  let changed = false
  const nextCollectionList = collectionList.map(collection => {
    const previousList = Array.isArray(collection.list) ? collection.list : []
    const nextList = previousList.filter(value => !references.has(value))
    if (nextList.length === previousList.length) return collection
    changed = true
    return { ...collection, list: nextList }
  })
  if (changed) await saveCollectionListToFile(nextCollectionList)
  return changed
}

ipcMain.handle('save-collection-list', async (event, list) => {
  return await desktopLibrary.saveCollections(list)
})

// detail
ipcMain.handle('book-detail:open-window', async (event, request = {}) => {
  return await openBookDetailWindow(request)
})

ipcMain.handle('book-detail:get-bootstrap', async () => ({
  ...(await desktopLibrary.getBootstrap()),
  locale: app.getLocale()
}))

ipcMain.handle('book-detail:get-context', async event => {
  return bookDetailWindowRegistry.getBySender(event.sender)?.context || null
})

ipcMain.handle('book-detail:get-book', async (event, bookId) => {
  await databaseReady
  const book = await desktopLibrary.getBook(bookId)
  const detailEntry = bookDetailWindowRegistry.getBySender(event.sender)
  if (book && detailEntry) {
    const title = String(book.title_jpn || book.title || path.basename(book.filepath || '') || 'Book Detail')
    detailEntry.window.setTitle(`${title.slice(0, 100)} | exhentai-manga-manager`)
  }
  return book
})

ipcMain.handle('book-detail:get-tag-catalog', async () => {
  await databaseReady
  return await desktopLibrary.getTagCatalog()
})

ipcMain.handle('get-book-records', async (_event, bookId) => {
  await databaseReady
  return desktopLibrary.operation('get-book-records', [bookId])
})

ipcMain.handle('book-detail:search-books', async (event, request = {}) => {
  await databaseReady
  return await desktopLibrary.searchBooks(request)
})

ipcMain.handle('book-detail:navigate', async (event, request = {}) => {
  const context = normalizeBookDetailContext(request)
  if (!bookDetailWindowRegistry.updateContextBySender(event.sender, context)) {
    throw new Error('BOOK_DETAIL_WINDOW_NOT_FOUND')
  }
  return context
})

ipcMain.handle('book-detail:close-window', async event => {
  const detailEntry = bookDetailWindowRegistry.getBySender(event.sender)
  if (!detailEntry) return false
  detailEntry.window.close()
  return true
})

ipcMain.handle('open-url', async (event, url) => {
  return await openExternalHttpUrl(url)
})

ipcMain.handle('show-file', async (event, filepath) => {
  shell.showItemInFolder(filepath)
})

ipcMain.handle('use-new-cover', async (event, filepath) => {
  return await desktopLibrary.operation('use-new-cover', [filepath])
})

ipcMain.handle('open-local-book', async (event, filepath) => {
  if (setting.imageExplorer) {
    exec(`${setting.imageExplorer} "${filepath}"`)
  } else {
    shell.openPath(filepath)
  }
})

ipcMain.handle('get-default-manga-reader', async (event, arg) => {
  return _mange_reader
})

ipcMain.handle('delete-local-book', async (event, filepath) => {
  try {
    const result = await desktopLibrary.operation('delete-local-book', [filepath])
    if (result?.success) {
      for (const bookId of result.bookIds || []) await notifyBookChanged({ bookId, type: 'deleted', sourceWebContents: event.sender })
      bookDetailService.invalidateTagCatalog()
      notifyLibraryChanged({ sourceWebContents: event.sender })
    }
    return result
  } catch (error) {
    sendMessageToWebContents(`Delete ${filepath} failed because ${error}`, event.sender)
    return { success: false, error: error.code || error.message || String(error) }
  }
})

ipcMain.handle('move-local-book', async (event, oldPath, folderArr) => {
  return await desktopLibrary.operation('move-local-book', [oldPath, folderArr])
})

// viewer
const isViewerSessionActive = session => (
  viewerSessions.get(session.senderId) === session &&
  !session.cancelled &&
  !session.sender.isDestroyed()
)

const releaseViewerSession = async (senderId, expectedSession = viewerSessions.get(senderId)) => {
  const session = expectedSession
  if (!session) return
  const operationId = nanoid()
  const startedAt = Date.now()
  appLogger.info('reader', 'release.start', '开始关闭阅读器', { operationId })
  session.cancelled = true
  if (viewerSessions.get(senderId) === session) viewerSessions.delete(senderId)
  if (!session.sender.isDestroyed() && session.destroyedHandler) {
    session.sender.removeListener('destroyed', session.destroyedHandler)
  }
  if (session.loadPromise) await session.loadPromise.catch(() => {})
  if (session.producer) await session.producer.catch(() => {})
  await rmWithRetry(session.tempPath, { recursive: true, force: true }).then(() => {
    appLogger.info('reader', 'release.finish', '阅读器已关闭', {
      operationId, details: { durationMs: Date.now() - startedAt }
    })
  }).catch(error => {
    appLogger.error('reader', 'release.failed', '阅读器关闭失败', {
      operationId, details: { errorCode: error.code || 'READER_RELEASE_FAILED', durationMs: Date.now() - startedAt }
    })
    console.log(`Cleanup viewer session ${session.tempPath} failed because ${error}`)
  })
}

const streamViewerImages = async (session, book, list) => {
  const { type, id: bookId } = book
  const thumbnailWidth = _.isFinite(screenWidth / setting.thumbnailColumn)
    ? Math.floor(screenWidth / setting.thumbnailColumn)
    : 384
  const widthLimit = _.isNumber(setting.widthLimit) ? Math.ceil(setting.widthLimit) : screenWidth
  const thumbnailTasks = new Set()

  const scheduleThumbnail = async task => {
    const promise = task().catch(error => console.log(`Generate viewer thumbnail failed because ${error}`))
    thumbnailTasks.add(promise)
    promise.finally(() => thumbnailTasks.delete(promise))
    if (thumbnailTasks.size >= 4) await Promise.race(thumbnailTasks)
  }

  for (let index = 1; index <= list.length; index++) {
    if (!isViewerSessionActive(session)) break
    let imageFilepath = list[index - 1].absolutePath
    const extname = path.extname(imageFilepath)
    if (imageFilepath.search(/[%#]/) >= 0 || type === 'folder') {
      const newFilepath = path.join(session.tempPath, `rename_${nanoid(8)}${extname}`)
      await fs.promises.copyFile(imageFilepath, newFilepath)
      imageFilepath = newFilepath
    }
    let { width, height } = await sharp(imageFilepath, { failOnError: false }).metadata()
    if (widthLimit !== 0 && width > widthLimit) {
      height = Math.floor(height * (widthLimit / width))
      width = widthLimit
      if (extname !== '.gif') {
        const resizedFilepath = path.join(session.tempPath, `resized_${nanoid(8)}.jpg`)
        await sharp(imageFilepath, { failOnError: false })
          .resize({ width })
          .toFile(resizedFilepath)
        imageFilepath = resizedFilepath
      }
    }
    if (!isViewerSessionActive(session)) break
    session.sender.send('manga-image', {
      id: `${bookId}_${index}`,
      index,
      relativePath: list[index - 1].relativePath,
      filepath: imageFilepath,
      width, height,
      total: list.length
    })
    if (setting.viewerType !== 'comicread') {
      const thumbnailSource = imageFilepath
      await scheduleThumbnail(async () => {
        let thumbnailPath = path.join(session.tempPath, `thumb_${nanoid(8)}.jpg`)
        if (extname === '.gif') {
          thumbnailPath = thumbnailSource
        } else {
          await sharp(thumbnailSource, { failOnError: false })
            .resize({ width: thumbnailWidth })
            .toFile(thumbnailPath)
        }
        if (!isViewerSessionActive(session)) return
        session.sender.send('manga-thumbnail-image', {
          id: `${bookId}_${index}`,
          thumbId: `thumb_${bookId}_${index}`,
          index,
          relativePath: list[index - 1].relativePath,
          filepath: thumbnailSource,
          thumbnailPath,
          total: list.length
        })
      })
    }
  }
  await Promise.allSettled([...thumbnailTasks])
}

ipcMain.handle('load-manga-image-list', async (event, book) => {
  const operationId = nanoid()
  const startedAt = Date.now()
  appLogger.info('reader', 'open.start', '开始打开阅读器', { operationId })
  const senderId = event.sender.id
  await releaseViewerSession(senderId)

  const session = {
    senderId,
    sender: event.sender,
    tempPath: path.join(VIEWER_PATH, `window_${senderId}_${nanoid(8)}`),
    cancelled: false,
    loadPromise: null,
    producer: null,
    destroyedHandler: null
  }
  await fs.promises.mkdir(session.tempPath, { recursive: true })
  viewerSessions.set(senderId, session)
  session.destroyedHandler = () => {
    void releaseViewerSession(senderId, session)
  }
  event.sender.once('destroyed', session.destroyedHandler)

  try {
    const { filepath, type } = book
    session.loadPromise = getImageListByBook(filepath, type, session.tempPath, { sevenZipPath: desktopRuntime.paths.sevenZipPath })
    const list = await session.loadPromise
    if (!isViewerSessionActive(session)) return []
    session.producer = streamViewerImages(session, book, list).then(() => {
      if (isViewerSessionActive(session)) {
        appLogger.info('reader', 'open.finish', '阅读器已打开', {
          operationId, details: { count: list.length, durationMs: Date.now() - startedAt }
        })
      }
    }).catch(error => {
      appLogger.error('reader', 'open.failed', '阅读器打开失败', {
        operationId, details: { errorCode: error.code || 'READER_OPEN_FAILED', durationMs: Date.now() - startedAt }
      })
      if (isViewerSessionActive(session)) {
        session.sender.send('manga-load-error', { message: String(error?.message || error) })
      }
      console.log(`Load viewer images from ${filepath} failed because ${error}`)
    })
    return list
  } catch (error) {
    appLogger.error('reader', 'open.failed', '阅读器打开失败', {
      operationId, details: { errorCode: error.code || 'READER_OPEN_FAILED', durationMs: Date.now() - startedAt }
    })
    await releaseViewerSession(senderId, session)
    throw error
  }
})

ipcMain.handle('release-sendimagelock', async event => {
  await releaseViewerSession(event.sender.id)
  return true
})

ipcMain.handle('delete-image', async (event, filename, filepath, type) => {
  return await desktopLibrary.operation('delete-image', [filename, filepath, type])
})

// setting
ipcMain.handle('select-folder', async (event, title) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title,
    properties: ['openDirectory']
  })
  if (!result.canceled) {
    return result.filePaths[0]
  } else {
    return undefined
  }
})

ipcMain.handle('select-file', async (event, title, filters) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title,
    properties: ['openFile'],
    filters
  })
  if (!result.canceled) {
    return result.filePaths[0]
  } else {
    return undefined
  }
})

ipcMain.handle('load-setting', async (event, arg) => {
  return setting
})

ipcMain.handle('runtime:get-data-directory', () => ({ dataDir: STORE_PATH }))

ipcMain.handle('runtime:migrate-data-directory', async (_event, targetDir) => {
  const { assertMigrationIdle, validateMigrationTarget } = require('./modules/runtime/desktop_migration.js')
  assertMigrationIdle({ taskRegistry, coordinator: libraryTaskCoordinator })
  const selectedTarget = await validateMigrationTarget(STORE_PATH, targetDir)
  await settingsWriteQueue
  assertMigrationIdle({ taskRegistry, coordinator: libraryTaskCoordinator })
  libraryTaskCoordinator.beginAudit('data-directory-migration')
  const { normalRelaunchArgs } = require('./modules/runtime/desktop_bootstrap.js')
  app.relaunch({ args: [...normalRelaunchArgs(process.argv.slice(1)), `--migrate-data-dir=${selectedTarget}`] })
  app.quit()
  return { restarting: true, targetDir: selectedTarget }
})

ipcMain.handle('save-setting', async (event, receiveSetting) => {
  return await libraryTaskCoordinator.runMutation('save-setting', async () => {
  // AI settings have their own save endpoint; a stale general-settings form must not overwrite them.
  receiveSetting.ai = normalizeAiConfig(setting.ai)
  receiveSetting.matchConcurrency = normalizeMatchConcurrency(receiveSetting.matchConcurrency)
  receiveSetting.scanConcurrency = normalizeScanConcurrency(receiveSetting.scanConcurrency)
  if (receiveSetting.proxy) {
    await session.defaultSession.setProxy({
      mode: 'fixed_servers',
      proxyRules: receiveSetting.proxy
    })
  }
  if (receiveSetting.metadataPath !== setting.metadataPath) {
    Metadata = prepareMetadataModel(path.join(receiveSetting.metadataPath, './metadata.sqlite'))
    await Metadata.sync()
    bookDetailService.invalidateTagCatalog()
    notifyLibraryChanged({ sourceWebContents: event.sender })
  }
  if (receiveSetting.enabledLANBrowsing !== setting.enabledLANBrowsing) {
    if (receiveSetting.enabledLANBrowsing) {
      enableLANBrowsing()
    } else {
      if (LANBrowsingInstance?.listening) {
        LANBrowsingInstance.close(() => {
          sendMessageToWebContents('LAN browsing closed')
        })
      }
    }
  }
  if (receiveSetting.startOnLogin !== setting.startOnLogin) {
    app.setLoginItemSettings({
      openAtLogin: receiveSetting.startOnLogin
    })
  }
  const currentRuntimeData = setting.runtimeData
  setting = receiveSetting
  setting.runtimeData = currentRuntimeData
  Manga.setPathContext?.({ libraryRoot: setting.library, storePath: STORE_PATH, libraryKey: desktopRuntime.libraryKey })
  bookDetailWindowRegistry.broadcast('book-detail:setting-changed', setting)
  bookDetailWindowRegistry.forEachWindow(win => win.setBackgroundColor(getThemeBackgroundColor(setting.theme)))
  if (tray && !setting.minimizeToTray && !setting.closeToTray) {
    tray.destroy()
    tray = null
  }
    return await persistSetting()
  })
})

// The AI API accepts app windows only, and never returns the saved credential.
const handleAi = (channel, handler) => ipcMain.handle(channel, async (event, request = {}) => {
  if (![mainWindow, auditWindow].some(win => win && !win.isDestroyed() && win.webContents === event.sender) || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('AI_INVALID_SENDER')
  }
  try {
    return await handler(request && typeof request === 'object' ? request : {})
  } catch (error) {
    // Electron preserves only Error.message across invoke; retain safe AI codes for the renderer.
    if (/^AI_[A-Z_]+$/.test(error?.code || '')) throw new Error(`${error.code}: ${error.message}`)
    throw error
  }
})
const sharedAi = createAiApplication({ getSetting: () => setting, persistSetting,
  credentials: aiCredentials, oauth: aiOAuth, service: aiService, review: aiReviewService,
  traceStore: aiTraceStore, coordinator: libraryTaskCoordinator,
  getDatabaseReady: () => databaseReady,
  startDedupe: options => appService.startDedupe(options) })
handleAi('ai:get-config', sharedAi.getConfig)
handleAi('ai:save-config', sharedAi.saveConfig)
handleAi('ai:test-connection', sharedAi.testConnection)
handleAi('ai:list-models', sharedAi.listModels)
handleAi('ai:get-auth-state', sharedAi.getAuthState)
handleAi('ai:refresh-usage', sharedAi.refreshUsage)
handleAi('ai:open-usage-page', async request => {
  const provider = request.provider || normalizeAiConfig(setting.ai).provider
  if (!['chatgpt-json', 'chatgpt-account'].includes(provider)) throw Object.assign(new Error('请先选择 ChatGPT 登录方式。'), { code: 'AI_INVALID_PROVIDER' })
  await shell.openExternal('https://chatgpt.com/settings/usage')
  return { ok: true }
})
handleAi('ai:import-oauth-json', sharedAi.importOAuthJson)
handleAi('ai:start-login', sharedAi.startLogin)
handleAi('ai:reopen-login', sharedAi.reopenLogin)
handleAi('ai:cancel-login', sharedAi.cancelLogin)
handleAi('ai:logout', sharedAi.logout)
handleAi('ai:get-state', sharedAi.getState)
const handleAiTrace = (channel, handler, inspector = true) => ipcMain.handle(channel, async (event, request = {}) => {
  const allowed = inspector ? [mainWindow, auditWindow, aiInspectorWindow] : [mainWindow, auditWindow]
  if (!allowed.some(win => win && !win.isDestroyed() && win.webContents === event.sender) || event.senderFrame !== event.sender.mainFrame) throw new Error('AI_INVALID_SENDER')
  return handler(request && typeof request === 'object' ? request : {})
})
handleAiTrace('ai-trace:open', request => { createAiInspectorWindow({ runId: request.runId, batchId: request.batchId }); return { ok: true } }, false)
handleAiTrace('ai-trace:bootstrap', () => ({ selection: aiInspectorSelection, locale: app.getLocale(), setting: { language: setting.language, theme: setting.theme } }))
handleAiTrace('ai-trace:snapshot', request => aiTraceStore.snapshot(request))
handleAiTrace('ai-trace:read-text', request => aiTraceStore.readText(request))
handleAiTrace('ai-trace:export', async request => {
  await aiTraceStore.readText({ ...request, limit: 1 }) // Validate IDs and artifact kind before constructing a path.
  const result = await dialog.showSaveDialog(aiInspectorWindow, { defaultPath: `ai-${request.batchId}-${request.attempt}-${request.kind}.txt` })
  if (result.canceled || !result.filePath) return { cancelled: true }
  await fs.promises.copyFile(path.join(aiTraceStore.root, request.runId, request.batchId, `${request.requestId}-${request.attempt}`, `${request.kind}.txt`), result.filePath)
  return { ok: true }
})
handleAi('ai:get-results', sharedAi.getResults)
handleAi('ai:start', sharedAi.start)
handleAi('ai:discover-and-queue', sharedAi.discoverAndQueue)
handleAi('ai:cancel', sharedAi.cancel)
handleAi('ai:verify-candidates', sharedAi.verifyCandidates)

ipcMain.handle('export-database', async (event, folder) => {
  if (folder !== STORE_PATH && folder !== setting.metadataPath) {
    await fs.promises.copyFile(path.join(STORE_PATH, 'collectionList.json'), path.join(folder, 'collectionList.json'))
    await fs.promises.copyFile(metadataSqliteFile, path.join(folder, 'metadata.sqlite'))
    return true
  } else {
    sendMessageToWebContents('Export failed because the target folder is the same as the source folder')
    return false
  }
})

ipcMain.handle('import-database', async (event, arg) => {
  return await libraryTaskCoordinator.runMutation('import-database', async () => {
    const { collectionListPath, metadataSqlitePath } = arg
    if (collectionListPath && metadataSqlitePath) {
      const operationId = nanoid()
      const startedAt = Date.now()
      let status = 'failed'
      taskRegistry.begin({ operationId, module: 'library', task: 'import-database', phase: 'closing-metadata', total: 2 })
      appLogger.info('library', 'import.start', '开始导入数据库', { operationId, taskType: 'import-database' })
      try {
        await Metadata.sequelize.close()
        taskRegistry.progress(operationId, { phase: 'copying-collections' })
        await fs.promises.copyFile(collectionListPath, path.join(STORE_PATH, 'collectionList.json'))
        taskRegistry.progress(operationId, { phase: 'copying-metadata', completed: 1 })
        await fs.promises.copyFile(metadataSqlitePath, metadataSqliteFile)
        taskRegistry.progress(operationId, { phase: 'restarting', completed: 2 })
        appLogger.info('library', 'import.finish', '数据库导入完成', {
          operationId, taskType: 'import-database', details: { completed: 2, total: 2, durationMs: Date.now() - startedAt }
        })
        status = 'completed'
      } catch (error) {
        appLogger.error('library', 'import.failed', '数据库导入失败', {
          operationId, taskType: 'import-database', details: { errorCode: error.code || 'IMPORT_DATABASE_FAILED', durationMs: Date.now() - startedAt }
        })
        throw error
      } finally {
        taskRegistry.finish(operationId, { status })
      }
      await appLogger.close()
      app.relaunch({ args: normalRelaunchArgs(process.argv.slice(1)) })
      app.exit(0)
    } else {
      sendMessageToWebContents('Import failed because the source folder is empty')
    }
  })
})

ipcMain.handle('import-sqlite', async (event, bookList, sqlitePath) => {
  return await libraryTaskCoordinator.runMutation('import-sqlite', async () => {
  if (!sqlitePath) {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'SQLite', extensions: ['sqlite'] }]
    })
    if (result.canceled) {
      return null
    }
    sqlitePath = result.filePaths[0]
  }

  if (sqlitePath) {
    try {
      const workerResult = await runImportSqliteWorkers({
        sqlitePath,
        bookList
      })
      bookDetailService.invalidateTagCatalog()
      notifyLibraryChanged({ sourceWebContents: event.sender })
      setProgressBar(-1)
      return { ...workerResult, bookList }
    } catch (e) {
      console.log(e)
      setProgressBar(-1)
      sendMessageToWebContents(`Import api_dump.sqlite failed because ${e.message || e}`)
      return {
        status: 'failed',
        error: e.message || String(e)
      }
    }
  }

    return null
  })
})

// audit workbench
const getMainRendererState = async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { recentRead: [], viewerReadingProgress: [] }
  try {
    return await mainWindow.webContents.executeJavaScript(`(() => {
      const parse = (key) => {
        try { return JSON.parse(localStorage.getItem(key) || '[]') } catch { return [] }
      }
      return { recentRead: parse('recentRead'), viewerReadingProgress: parse('viewerReadingProgress') }
    })()`)
  } catch {
    return { recentRead: [], viewerReadingProgress: [] }
  }
}

const appService = createAppService({
  runtime: desktopRuntime,
  Manga, getMetadata: () => Metadata, getMetadataPath: () => metadataSqliteFile,
  getSetting: () => setting, getCollectionList: () => collectionList, getDatabaseReady: () => databaseReady,
  auditWorkspaceManager, dedupeReviewService, aiReviewService, pageRecoveryManager, bookDetailService,
  logger: appLogger, taskRegistry,
  libraryTaskCoordinator, saveCollectionList: saveCollectionListToFile, getRendererState: getMainRendererState,
  onBookChanged: notifyBookChanged,
  onLibraryChanged: ({ rendererState } = {}) => {
    if (rendererState) safeSend(mainWindow, 'audit:library-changed', { rendererState })
    return notifyLibraryChanged({ sourceWebContents: rendererState ? mainWindow?.webContents : null })
  }
})

// Keep the Electron adapter on the same library application used by Web. The
// reader stream and legacy metadata/settings handlers still need their native
// window context, but ordinary library mutations and collection reads can use
// the shared application without changing renderer-facing IPC channels.
const desktopLibrary = createLibraryApplication({
  runtime: appService.runtime,
  Manga,
  getMetadata: () => Metadata,
  getSetting: () => setting,
  getCollections: () => collectionList,
  saveCollections: saveCollectionListToFile,
  getTranslation: () => tagTranslation || {},
  saveTranslation: async value => {
    tagTranslation = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    bookDetailWindowRegistry.broadcast('book-detail:translation-changed', tagTranslation)
    return tagTranslation
  },
  metadata: desktopMetadata,
  coordinator: libraryTaskCoordinator,
  books: bookDetailService,
  logger: appLogger,
  taskRegistry,
  onProgress: ({ completed, total }) => setProgressBar(total > 0 ? completed / total : 1),
  removePath: target => removeLibraryPath(target, { trashItem: value => shell.trashItem(value) })
})

ipcMain.handle('audit:open-window', async () => {
  createAuditWindow()
  return auditWorkspaceManager.getState()
})

ipcMain.handle('audit:get-workspace-state', async () => appService.getWorkspaceState())
ipcMain.handle('audit:get-report', async (event, taskType) => await appService.getReport(taskType))
ipcMain.handle('audit:get-review', async (event, taskType) => await appService.getReview(taskType))
ipcMain.handle('runtime:get-state', async () => taskRegistry.snapshot())
ipcMain.handle('runtime:get-logs', async (event, limit, filter) => await appLogger.getRecent(limit, filter))
ipcMain.handle('runtime:data-summary', async () => runtimeDataCleanup.getSummary())
ipcMain.handle('runtime:data-policy', async () => runtimeDataCleanup.getPolicy())
ipcMain.handle('runtime:data-save-policy', async (_event, policy) => runtimeDataCleanup.savePolicy(policy))
ipcMain.handle('runtime:data-clean-category', async (_event, category, force) => runtimeDataCleanup.cleanCategory(category, force === true))
ipcMain.handle('runtime:data-force-clear', async () => runtimeDataCleanup.forceClear())
ipcMain.handle('runtime:cancel-task', async (_event, operationId) => taskRegistry.requestCancel(operationId))
ipcMain.handle('audit:get-book-preview', async (event, bookId) => {
  return await appService.getBookPreview(bookId)
})

ipcMain.handle('audit:build-manual-source-action', async (event, request = {}) => {
  return await appService.buildManualSourceAction(request)
})

ipcMain.handle('audit:open-book-detail', async (event, request = {}) => {
  return await openBookDetailWindow(request)
})

ipcMain.handle('audit:page-recovery-fetch', async (event, request = {}) => {
  return await appService.pageRecovery.fetch(request)
})

ipcMain.handle('audit:page-recovery-get-state', async (event, recoveryId) => {
  return await appService.pageRecovery.getState({ recoveryId })
})

ipcMain.handle('audit:page-recovery-get-latest', async (event, request = {}) => {
  return await appService.pageRecovery.getLatest(request)
})

ipcMain.handle('audit:page-recovery-list-latest', async (event, request = {}) => {
  return await appService.pageRecovery.listLatest(request)
})

ipcMain.handle('audit:page-recovery-cancel', async (event, recoveryId) => {
  return await appService.pageRecovery.cancel({ recoveryId })
})

ipcMain.handle('audit:page-recovery-cleanup', async (event, recoveryId) => {
  return await appService.pageRecovery.cleanup({ recoveryId })
})

ipcMain.handle('audit:page-recovery-apply', async (event, request = {}) => {
  return await appService.pageRecovery.apply(request)
})

ipcMain.handle('audit:page-recovery-apply-batch', async (event, request = {}) => {
  return await appService.pageRecovery.applyBatch(request)
})

ipcMain.handle('audit:start-anomaly', async (event, request = {}) => {
  return await appService.startAnomaly(request)
})

ipcMain.handle('audit:start-dedupe', async (event, request = {}) => {
  return await appService.startDedupe(request)
})

const dedupePreviewOwners = new WeakSet()
ipcMain.handle('audit:dedupe-comparison', async (_event, request) => await appService.getDedupeComparison(request))
ipcMain.handle('audit:dedupe-preview', async (event, request) => {
  if (!dedupePreviewOwners.has(event.sender)) {
    dedupePreviewOwners.add(event.sender)
    event.sender.once('destroyed', () => { void dedupeReviewService.cleanup(event.sender.id).catch(console.error) })
  }
  return await appService.getDedupePreview(event.sender.id, request)
})
ipcMain.handle('audit:dedupe-preview-cleanup', async event => await appService.cleanupDedupePreview(event.sender.id))
ipcMain.handle('audit:dedupe-history', async () => await appService.getDedupeHistory())

ipcMain.handle('audit:cancel-active', async () => await appService.cancelActive())
ipcMain.handle('audit:clear-inspection-records', async () => {
  return await appService.clearInspectionRecords()
})
ipcMain.handle('audit:save-review', async (event, { taskType, review } = {}) => {
  return await appService.saveReview(taskType, review)
})

ipcMain.handle('audit:prepare-safe-actions', async () => {
  return await appService.prepareSafeActions()
})

ipcMain.handle('audit:get-execution-preview', async (event, request = {}) => {
  return await appService.getExecutionPreview(request)
})

ipcMain.handle('audit:execute-approved', async (event, request = {}) => {
  return await appService.executeApproved(request)
})

ipcMain.handle('audit:show-file', async (event, filepath) => {
  if (filepath) shell.showItemInFolder(filepath)
})

ipcMain.handle('audit:open-url', async (event, url) => {
  return await openExternalHttpUrl(url)
})

ipcMain.handle('audit:select-quarantine', async (event, defaultPath) => {
  const result = await dialog.showOpenDialog(auditWindow || mainWindow, {
    title: '选择隔离目录',
    defaultPath: defaultPath || path.dirname(setting.library),
    properties: ['openDirectory', 'createDirectory']
  })
  return result.canceled ? null : result.filePaths[0]
})


// tools

ipcMain.handle('set-progress-bar', async (event, progress) => {
  setProgressBar(progress, BrowserWindow.fromWebContents(event.sender) || mainWindow)
})

ipcMain.handle('get-locale', async (event, arg) => {
  return app.getLocale()
})

ipcMain.handle('copy-image-to-clipboard', async (event, filepath) => {
  clipboard.writeImage(nativeImage.createFromPath(filepath))
})

ipcMain.handle('copy-text-to-clipboard', async (event, text) => {
  clipboard.writeText(text)
})

ipcMain.handle('read-text-from-clipboard', async () => {
  return clipboard.readText()
})

ipcMain.handle('update-window-title', async (event, title) => {
  const name = require('./package.json').name
  const version = require('./package.json').version
  const targetWindow = BrowserWindow.fromWebContents(event.sender) || mainWindow
  if (!isWindowAvailable(targetWindow)) return false
  if (title) {
    targetWindow.setTitle(name + ' ' + version + ' | ' + title)
  } else {
    targetWindow.setTitle(name + ' ' + version)
  }
  return true
})

ipcMain.handle('switch-fullscreen', async (event, arg) => {
  const targetWindow = BrowserWindow.fromWebContents(event.sender) || mainWindow
  if (!isWindowAvailable(targetWindow)) return false
  targetWindow.setFullScreen(!targetWindow.isFullScreen())
  return true
})

ipcMain.on('get-path-sep', async (event, arg) => {
  event.returnValue = path.sep
})


// 初始化Express
const LANBrowsing = express()
const port = 23786
const sortkey_map = {
  "date_added": {
    key: "date",
    type: "number"
  },
  "date_modified": {
    key: "mtime",
    type: "date"
  },
  "date_posted": {
    key: "posted",
    type: "number"
  },
  "size": {
    key: "bundleSize",
    type: "number"
  },
  "rating": {
    key: "rating",
    type: "number"
  },
  "read_count": {
    key: "readCount",
    type: "number"
  },
  "random": {}
}

// 设置静态文件夹
const staticFilePath = path.resolve(STORE_PATH, 'public')
fs.mkdirSync(staticFilePath, { recursive: true })
LANBrowsing.use('/static', express.static(staticFilePath))

let mangas = []

// sort
function compareItems(a, b, sortKey, ascending = false) {
  const sortConfig = sortkey_map[sortKey]
  if (!sortConfig) {
    throw new Error(`Invalid sort key: ${sortKey}`)
  }

  const { key, type } = sortConfig

  let valA = a[key]
  let valB = b[key]

  if (type === "number") {
    valA = Number(valA) || 0
    valB = Number(valB) || 0
  } else if (type === "date") {
    valA = new Date(valA).getTime() || 0
    valB = new Date(valB).getTime() || 0
  } else {
    valA = String(valA || "")
    valB = String(valB || "")
  }

  if (valA < valB) return ascending ? -1 : 1
  if (valA > valB) return ascending ? 1 : -1
  return 0
}

const getQueryValue = value => Array.isArray(value) ? value[0] : value

// 格式化标签（LANraragi 扩展按逗号分隔且不带空格）
const formatTags = (tags = {}) => {
  if (!tags || typeof tags !== 'object') return ''

  return Object.entries(tags)
    .map(([key, values]) => {
      const tagValues = Array.isArray(values) ? values : [values]
      return tagValues
        .filter(value => value !== undefined && value !== null && value !== '')
        .map(value => setting.showTranslation ? `${tagTranslation?.[key]?._name || key}:${tagTranslation?.[key]?.[value]?.name || value}` : `${key}:${value}`)
        .join(',')
    })
    .filter(Boolean)
    .join(',')
}

const getLANArchiveTitle = (manga) => {
  if (manga.title_jpn && manga.title) return `${manga.title_jpn} || ${manga.title}`
  return manga.title_jpn || manga.title || path.basename(manga.filepath || '')
}

const getLANArchiveTags = (manga) => {
  const tags = manga.tags ? formatTags(manga.tags) : ''
  const extraTags = []
  const dateAdded = Math.floor(Number(manga.date) / 1000)
  if (dateAdded > 0) extraTags.push(`date_added:${dateAdded}`)
  return [tags, ...extraTags].filter(Boolean).join(',')
}

const mangaToLANraragiArchive = (manga) => ({
  arcid: manga.hash,
  extension: path.extname(manga.filepath || ''),
  filename: path.basename(manga.filepath || ''),
  isnew: true,
  lastreadtime: 0,
  pagecount: Number(manga.pageCount || manga.filecount) || 0,
  progress: 0,
  size: Number(manga.filesize || manga.bundleSize) || 0,
  summary: null,
  tags: getLANArchiveTags(manga),
  title: getLANArchiveTitle(manga),
  category: manga.category || '',
  url: manga.url
})

const filterLANBrowsingMangas = (mangaList, query) => {
  const filter = String(getQueryValue(query.filter) || '').toLowerCase()
  const category = getQueryValue(query.category)
  const untaggedOnly = getQueryValue(query.untaggedonly) === 'true'

  return mangaList.filter(manga => {
    if (!manga.hash) return false
    if (category && manga.category !== category) return false
    if (untaggedOnly && manga.status !== 'non-tag' && !_.isEmpty(manga.tags)) return false
    if (!filter) return true

    return JSON.stringify(_.pick(manga, ['title', 'title_jpn', 'status', 'category', 'filepath', 'url'])).toLowerCase().includes(filter)
      || formatTags(manga.tags).toLowerCase().includes(filter)
  })
}

const sortLANBrowsingMangas = (mangaList, sortKey, ascending) => {
  if (sortKey === 'random') return _.shuffle(mangaList)
  if (!sortkey_map[sortKey]) return mangaList
  return mangaList.sort((a, b) => compareItems(a, b, sortKey, ascending))
}

ipcMain.handle('load-tag-translation', async () => desktopLibrary.operation('load-tag-translation'))
ipcMain.handle('update-tag-translation', async (event, value) => desktopLibrary.operation('update-tag-translation', [value]))

LANBrowsing.get('/api/categories', async (req, res) => {
  try {
    const bookList = await loadBookListFromDatabase()
    const categories = [...new Set(bookList.map(manga => manga.category).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      .map(category => ({ id: category, name: category, pinned: 0 }))

    res.json(categories)
  } catch (error) {
    res.status(500).send(error.message)
  }
})

LANBrowsing.get('/api/search', async (req, res) => {
  try {
    const start = parseInt(getQueryValue(req.query.start), 10) || 0
    const length = parseInt(getQueryValue(req.query.length), 10) || 200
    // 默认使用阅读次数排序, 来匹配 mihon 热门不带 sortby
    let sortKey = getQueryValue(req.query.sortby) || 'read_count'
    let showAll = false
    if (sortKey.includes('_all')) {
      sortKey = sortKey.replace('_all', '')
      showAll = true
    }

    mangas = await loadBookListFromDatabase()
    const totalRecords = mangas.filter(manga => manga.hash).length
    let filterMangas = filterLANBrowsingMangas(mangas, req.query)
    const recordsFiltered = filterMangas.length
    const ascending = getQueryValue(req.query.order) === 'asc'

    filterMangas = sortLANBrowsingMangas(filterMangas, sortKey, ascending)
    const pageMangas = showAll ? filterMangas : filterMangas.slice(start, start + length)

    const responseData = pageMangas.map(mangaToLANraragiArchive)
    const hash = createHash('md5').update(JSON.stringify(responseData)).digest('hex')
    res.json({
      data: responseData,
      hash,
      draw: 0,
      recordsFiltered,
      recordsTotal: totalRecords
    })
  } catch (error) {
    res.status(500).send(error.message)
  }
})

LANBrowsing.get('/api/search/random', async (req, res) => {
  try {
    const count = parseInt(getQueryValue(req.query.count), 10) || 1
    mangas = await loadBookListFromDatabase()
    const totalRecords = mangas.filter(manga => manga.hash).length
    const randomMangas = _.sampleSize(filterLANBrowsingMangas(mangas, req.query), count)

    const responseData = randomMangas.map(mangaToLANraragiArchive)
    const hash = createHash('md5').update(JSON.stringify(responseData)).digest('hex')
    res.json({
      data: responseData,
      hash,
      draw: 0,
      recordsFiltered: 0,
      recordsTotal: totalRecords
    })
  } catch (error) {
    console.error('Failed to fetch random Manga:', error)
    res.status(500).send('Internal Server Error')
  }
})

LANBrowsing.get('/api/archives/:hash/metadata', async (req, res) => {
  try {
    const mangaHash = req.params.hash

    if (_.isEmpty(mangas)) mangas = await loadBookListFromDatabase()
    const selection = selectLANManga(mangas, mangaHash, getQueryValue(req.query.mangaId))
    if (!sendLANManga(res, selection)) return
    const manga = selection.book

    res.json(mangaToLANraragiArchive(manga))
  } catch (error) {
    res.status(500).send(error.message)
  }
})

LANBrowsing.delete('/api/archives/:hash/isnew', async (req, res) => {
  res.status(204).send()
})

// 处理封面图片请求
LANBrowsing.get('/api/archives/:hash/thumbnail', async (req, res) => {
  const hash = req.params.hash
  const selection = await findLANManga(hash, getQueryValue(req.query.mangaId))
  if (!sendLANManga(res, selection, 'Cover not found')) return
  const manga = selection.book
  if (!manga.coverPath) return res.status(404).send('Cover not found')
  const coverFilePath = path.join(staticFilePath, path.basename(manga.coverPath))
  await fs.promises.copyFile(manga.coverPath, coverFilePath)
  if (fs.existsSync(coverFilePath)) {
    res.sendFile(coverFilePath)
  } else {
    res.status(404).send('Cover file not found')
  }
})

let existBook = {
  hash: null,
  mangaId: null,
  imageList: []
}
const lanViewerPath = path.join(VIEWER_PATH, 'lan')

// 处理章节列表请求
LANBrowsing.get('/api/archives/:hash/files', async (req, res) => {
  try {
    const mangaHash = req.params.hash
    const selection = await findLANManga(mangaHash, getQueryValue(req.query.mangaId))
    if (!sendLANManga(res, selection)) return
    const manga = selection.book

    await clearFolder(lanViewerPath)
    await clearFolder(staticFilePath)
    const imageList = await getImageListByBook(manga.filepath, manga.type, lanViewerPath, { sevenZipPath: desktopRuntime.paths.sevenZipPath })

    existBook = {
      hash: manga.hash,
      mangaId: manga.id,
      imageList: imageList.map(p => p.absolutePath)
    }
    // 构造响应数据
    const responseFiles = {
      job: Date.now(), // 示例中的 job 可以是一个随机数或时间戳
      pages: imageList.map((file, index) => `/api/archives/${manga.hash}/page?path=${index + 1}&mangaId=${encodeURIComponent(manga.id)}`)
    }

    res.json(responseFiles)
  } catch (error) {
    res.status(500).send(error.message)
  }
})

// 处理章节图片请求
LANBrowsing.get('/api/archives/:hash/page', async (req, res) => {
  const hash = req.params.hash
  const page = parseInt(req.query.path, 10)
  if (isNaN(page) || page < 1) {
    return res.status(400).send('Invalid page number')
  }

  const selection = await findLANManga(hash, getQueryValue(req.query.mangaId))
  if (!sendLANManga(res, selection, 'File not found')) return
  const manga = selection.book
  if (!manga.filepath) return res.status(404).send('File not found')

  // 获取章节图片列表
  try {
    let imageList
    if (manga.hash === existBook.hash && String(manga.id) === String(existBook.mangaId)) {
      imageList = existBook.imageList
    } else {
      await clearFolder(lanViewerPath)
      await clearFolder(staticFilePath)
      imageList = await getImageListByBook(manga.filepath, manga.type, lanViewerPath, { sevenZipPath: desktopRuntime.paths.sevenZipPath })
      imageList = imageList.map(p => p.absolutePath)
      existBook.hash = manga.hash
      existBook.mangaId = manga.id
      existBook.imageList = imageList
    }
    const imageFilePath = imageList[page - 1]
    if (!imageFilePath) {
      return res.status(404).send('Image not found')
    }

    // 重命名并复制图片文件到静态文件夹
    const imageFileName = `${manga.hash}_${page}${path.extname(imageFilePath)}`
    const imageFile = path.join(staticFilePath, imageFileName)
    await fs.promises.copyFile(imageFilePath, imageFile)

    // 发送图片文件
    if (fs.existsSync(imageFile)) {
      res.sendFile(imageFile)
    } else {
      res.status(404).send('Image file not found')
    }
  } catch (err) {
    console.error(err)
    res.status(500).send('Error processing file')
  }
})

// 处理webview请求
LANBrowsing.get('/reader', async (req, res) => {
  const id = req.query.id
  const selection = await findLANManga(id, getQueryValue(req.query.mangaId))
  if (!sendLANManga(res, selection)) return
  const manga = selection.book

  // 重定向至manga.url
  if (manga && manga.url) {
    res.redirect(manga.url.replace('exhentai', 'e-hentai'))
  } else {
    res.status(404).send('Manga not found')
  }
})

LANBrowsing.get('/', (req, res) => {
  switch (setting.language) {
    case 'en-US':
      res.redirect('https://github.com/SchneeHertz/exhentai-manga-manager/wiki/LAN-Browsing')
      break
    case 'zh-CN':
    case 'zh-TW':
    default:
      res.redirect('https://github.com/SchneeHertz/exhentai-manga-manager/wiki/%E5%B1%80%E5%9F%9F%E7%BD%91%E6%B5%8F%E8%A7%88')
      break
  }
})

let LANBrowsingInstance
// 启动Express服务器
const enableLANBrowsing = () => {
  if (LANBrowsingInstance?.listening) {
    LANBrowsingInstance.close(() => {
      LANBrowsingInstance = LANBrowsing.listen(port, '0.0.0.0', () => {
        sendMessageToWebContents(`LAN browsing restart and listening at http://0.0.0.0:${port}`)
      })
    })
  } else {
    LANBrowsingInstance = LANBrowsing.listen(port, '0.0.0.0', () => {
      sendMessageToWebContents(`LAN browsing listening at http://0.0.0.0:${port}`)
    })
  }
}

ipcMain.handle('enable-LAN-browsing', async (event, arg) => {
  enableLANBrowsing()
})

}

void initializeDesktop().catch(async error => {
  rejectReadySetting(error)
  await app.whenReady()
  dialog.showErrorBox('应用启动失败', error.message)
  app.quit()
})
