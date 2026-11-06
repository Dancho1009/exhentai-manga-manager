const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { fileURLToPath } = require('node:url')
const express = require('express')
const { createWebRuntime } = require('./runtime.js')
const { resolveStoragePath } = require('../modules/runtime/app_runtime.js')
const { success, failure } = require('../modules/api_contract.js')
const { createLanraragiRouter } = require('./lanraragi.js')

const eventNames = ['audit:state', 'audit:log', 'ai:state', 'ai:auth-state', 'ai-trace:events', 'ai:trace', 'library:changed', 'book:changed',
  'setting:changed', 'translation:changed', 'library:message', 'library:progress', 'library:task']
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }) }
const asyncRoute = handler => (request, response, next) => Promise.resolve(handler(request, response)).catch(next)
const taskType = value => ['anomaly', 'dedupe'].includes(value) ? value : fail('INVALID_AUDIT_TASK_TYPE')

const createServer = (options = {}) => {
  const runtime = options.runtime || createWebRuntime(options)
  const app = express()
  const clients = new Set()
  const assets = new Map()
  const libraryJobs = new Map()
  const authToken = options.authToken ?? process.env.WEB_AUTH_TOKEN
  app.disable('x-powered-by')
  app.use(express.json({ limit: '16mb', strict: false }))
  app.get(['/api/v1/health', '/api/v1/healthz'], (_request, response) => {
    const status = runtime.initialized ? 'ok' : 'starting'
    response.status(runtime.initialized ? 200 : 503).json(success({ status }))
  })
  const expectedAuthHash = authToken ? crypto.createHash('sha256').update(String(authToken)).digest('hex') : null
  const suppliedAuthHash = request => {
    const authorization = request.get('authorization') || ''
    const supplied = authorization.startsWith('Basic ')
      ? Buffer.from(authorization.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':')
      : authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    if (supplied) return crypto.createHash('sha256').update(supplied).digest('hex')
    const cookie = request.get('cookie')?.match(/(?:^|;\s*)manga_auth=([a-f0-9]{64})(?:;|$)/i)
    return cookie?.[1] || ''
  }
  const isAuthorized = request => {
    if (!expectedAuthHash) return true
    const supplied = suppliedAuthHash(request)
    return supplied.length === expectedAuthHash.length && crypto.timingSafeEqual(Buffer.from(expectedAuthHash), Buffer.from(supplied))
  }
  app.get('/api/v1/auth/status', (request, response) => response.json(success({ required: Boolean(expectedAuthHash), authenticated: isAuthorized(request) })))
  app.post('/api/v1/auth/login', (request, response) => {
    if (!expectedAuthHash) return response.json(success({ authenticated: true }))
    const supplied = String(request.body?.token || '')
    const suppliedHash = crypto.createHash('sha256').update(supplied).digest('hex')
    if (suppliedHash.length !== expectedAuthHash.length || !crypto.timingSafeEqual(Buffer.from(expectedAuthHash), Buffer.from(suppliedHash))) {
      return response.status(401).set('WWW-Authenticate', 'Basic realm="Manga Manager", charset="UTF-8"')
        .json(failure(Object.assign(new Error('访问密码不正确。'), { code: 'AUTH_REQUIRED' })))
    }
    return response.set('Set-Cookie', `manga_auth=${suppliedHash}; Path=/; HttpOnly; SameSite=Lax`).json(success({ authenticated: true }))
  })
  if (authToken) {
    app.use('/api', (request, response, next) => {
      if (!isAuthorized(request)) {
        return response.status(401).set('WWW-Authenticate', 'Basic realm="Manga Manager", charset="UTF-8"')
          .json(failure(Object.assign(new Error('请使用配置的访问密码登录。'), { code: 'AUTH_REQUIRED' })))
      }
      next()
    })
  }
  app.use('/api', (request, response, next) => {
    const origin = request.get('origin')
    if (origin && new URL(origin).host !== request.get('host')) return next(Object.assign(new Error('ORIGIN_MISMATCH'), { status: 403 }))
    runtime.ready.then(() => next(), next)
  })

  // Assets receive an HTTP URL only after being returned by an application operation.
  const assetUrl = filename => {
    if (!filename || !/\.(?:jpe?g|png|gif|webp|avif|bmp)$/i.test(filename)) return null
    const absolute = path.resolve(filename)
    if (![runtime.storePath, runtime.libraryPath].some(root => {
      const relative = path.relative(root, absolute)
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    })) return null
    const id = crypto.createHash('sha256').update(absolute).digest('hex')
    assets.set(id, absolute)
    return `/api/v1/assets/${id}`
  }
  const present = value => {
    if (Array.isArray(value)) return value.map(present)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (typeof item === 'string' && item.startsWith('file:')) return [key, assetUrl(fileURLToPath(item))]
      if (key === 'coverPath' && item) return [key, assetUrl(item)]
      if (['path', 'thumbnailPath', 'previewPath'].includes(key) && typeof item === 'string') return [key, assetUrl(item) || item]
      return [key, present(item)]
    }))
    return value
  }
  const resolveAsset = value => {
    if (typeof value !== 'string' || !value.startsWith('/api/v1/assets/')) return value
    const filename = assets.get(value.slice('/api/v1/assets/'.length))
    return filename || fail('ASSET_EXPIRED', 409)
  }
  const owner = request => {
    const id = request.get('x-client-id') || 'web'
    return /^[a-zA-Z0-9_-]{1,80}$/.test(id) ? id : fail('INVALID_CLIENT_ID')
  }
  const api = express.Router()
  const get = (route, handler) => api.get(route, asyncRoute(async (request, response) => response.json(success(present(await handler(request))))))
  const post = (route, handler, status = 200) => api.post(route, asyncRoute(async (request, response) => response.status(status).json(success(present(await handler(request))))))
  get('/runtime', () => {
    const currentPaths = runtime.getCurrentStoragePaths()
    return { mode: 'web', initialized: runtime.initialized, capabilities: runtime.platform.capabilities,
      paths: { ...runtime.platform.paths, libraryPath: currentPaths.library, metadataDirectory: currentPaths.metadataPath,
        metadataPath: currentPaths.metadataFile, quarantinePath: currentPaths.defaultQuarantineRoot } }
  })
  get('/storage/directories', request => runtime.listStorageDirectories(request.query.path))
  get('/settings', () => ({ ...runtime.setting, pathSeparator: path.sep }))
  api.put('/settings', asyncRoute(async (request, response) => {
    const incoming = request.body && typeof request.body === 'object' ? request.body : {}
    const storagePaths = ['library', 'metadataPath', 'defaultQuarantineRoot']
    const configuredPaths = {}
    for (const key of storagePaths) {
      const value = Object.hasOwn(incoming, key) ? incoming[key] : runtime.setting[key]
      configuredPaths[key] = await resolveStoragePath(value, { storageRoots: runtime.storageRoots })
    }
    const metadataChanged = configuredPaths.metadataPath !== runtime.setting.metadataPath
    await runtime.coordinator.runMutation('save-setting', async () => {
      if (metadataChanged) await runtime.switchMetadataDirectory(configuredPaths.metadataPath)
      const currentAi = runtime.setting.ai
      Object.assign(runtime.setting, incoming, configuredPaths)
      runtime.setting.ai = currentAi
      runtime.libraryPath = configuredPaths.library
      runtime.quarantinePath = configuredPaths.defaultQuarantineRoot
      await runtime.persistSetting()
    })
    runtime.events.emit('setting:changed', runtime.setting)
    if (metadataChanged) runtime.events.emit('library:changed', {})
    response.json(success(present(runtime.setting)))
  }))
  get('/locale', () => runtime.setting.language || 'zh-CN')
  get('/collections', () => runtime.library.getCollections())
  api.put('/collections', asyncRoute(async (request, response) => {
    const value = await runtime.library.saveCollections(request.body?.collections)
    response.json(success(present(value)))
  }))

  get('/library/bootstrap', () => runtime.library.getBootstrap())
  post('/library/load', request => runtime.library.load({ ...(request.body || {}), scan: request.body?.scan === true }))
  get('/library/books/:bookId', request => runtime.library.getBook(request.params.bookId))
  get('/books', request => {
    const query = request.query || {}
    return Object.keys(query).length
      ? runtime.library.searchBooks(query)
      : runtime.library.load({ scan: false })
  })
  get('/books/:bookId', request => runtime.library.getBook(request.params.bookId))
  api.get('/books/:bookId/cover', asyncRoute(async (request, response) => {
    const book = await runtime.library.getBook(request.params.bookId)
    if (!book?.coverPath) fail('BOOK_COVER_NOT_FOUND', 404)
    const url = assetUrl(book.coverPath)
    if (!url) fail('BOOK_COVER_NOT_FOUND', 404)
    response.sendFile(assets.get(url.slice('/api/v1/assets/'.length)))
  }))
  post('/library/search', request => runtime.library.searchBooks(request.body || {}))
  get('/library/tags', () => runtime.library.getTagCatalog())
  post('/library/save', request => {
    const book = request.body?.book
    if (!book?.id) fail('INVALID_BOOK_ID')
    return runtime.library.saveBook({ ...book, ...(book.coverPath ? { coverPath: resolveAsset(book.coverPath) } : {}) })
  })
  post('/library/read-count', request => runtime.library.readCount(request.body || {}))
  post('/library/reader', request => runtime.library.reader({ ...(request.body || {}), ownerId: owner(request) }))
  post('/library/reader/close', request => runtime.library.releaseReader({ ownerId: owner(request) }))

  const libraryOperationNames = new Set([
    'force-gene-book-list', 'patch-local-metadata', 'patch-local-metadata-by-book', 'get-ehviewer-data',
    'nhentai-search', 'nhentai-metadata', 'nhentai-comments', 'ehentai:get-availability', 'ehentai:get-metadata',
    'ehentai:get-page', 'get-ex-webpage', 'post-data-ex', 'get-folder-tree', 'delete-local-book', 'move-local-book',
    'use-new-cover', 'delete-image', 'update-tag-translation', 'load-tag-translation'
  ])
  const libraryTaskNames = new Set(['load', 'force-gene-book-list', 'patch-local-metadata', 'delete-local-book', 'move-local-book'])
  const publishLibraryJob = state => runtime.events.emit('library:task', { ...state })
  const startLibraryJob = (name, args) => {
    if (!libraryTaskNames.has(name)) fail('UNKNOWN_LIBRARY_TASK', 404)
    if (runtime.platform.capabilities?.canMutateLibrary === false) fail('LIBRARY_READ_ONLY', 403)
    const jobId = `library-${crypto.randomUUID()}`
    const state = { jobId, task: name, status: 'queued', startedAt: new Date().toISOString(), completedAt: null, result: null, error: null }
    libraryJobs.set(jobId, state)
    publishLibraryJob(state)
    void Promise.resolve().then(async () => {
      state.status = 'running'
      publishLibraryJob(state)
      state.result = name === 'load'
        ? await runtime.library.load({ ...(args[0] && typeof args[0] === 'object' ? args[0] : {}), scan: true })
        : await runtime.library.operation(name, args)
      state.status = 'completed'
      state.completedAt = new Date().toISOString()
      publishLibraryJob(state)
    }).catch(error => {
      state.status = 'failed'
      state.completedAt = new Date().toISOString()
      state.error = { code: error.code || 'LIBRARY_TASK_FAILED', message: error.message || String(error) }
      publishLibraryJob(state)
    })
    return { ...state }
  }
  post('/library/tasks/:name', request => startLibraryJob(request.params.name, request.body?.args || []), 202)
  get('/library/tasks/:jobId', request => {
    const state = libraryJobs.get(request.params.jobId)
    if (!state) fail('LIBRARY_TASK_NOT_FOUND', 404)
    return state
  })
  post('/library/operation/:name', async request => {
    const name = request.params.name
    if (!libraryOperationNames.has(name)) fail('UNKNOWN_LIBRARY_OPERATION', 404)
    const args = request.body?.args || []
    if (name === 'use-new-cover') {
      return assetUrl(await runtime.library.operation(name, [resolveAsset(args[0])]))
    }
    return runtime.library.operation(name, args)
  })
  get('/audit/state', () => runtime.service.getWorkspaceState())
  get('/audit/reports/:taskType', request => runtime.service.getReport(taskType(request.params.taskType)))
  get('/audit/reviews/:taskType', request => runtime.service.getReview(taskType(request.params.taskType)))
  api.put('/audit/reviews/:taskType', asyncRoute(async (request, response) => {
    response.json(success(present(await runtime.service.saveReview(taskType(request.params.taskType), request.body))))
  }))
  get('/audit/logs', request => runtime.service.getLogs(Math.min(1000, Math.max(1, Number(request.query.limit) || 400))))
  post('/audit/tasks/cancel', () => runtime.service.cancelActive())
  post('/audit/tasks/:taskType', async request => {
    const type = taskType(request.params.taskType)
    const state = type === 'dedupe'
      ? await runtime.service.startDedupe(request.body)
      : await runtime.service.startAnomaly(request.body)
    const jobId = state.channels?.[type]?.activeJobId || state.channels?.[type]?.latestJobId || null
    return { ...state, jobId }
  }, 202)
  post('/audit/clear', () => runtime.service.clearInspectionRecords())
  post('/audit/comparison', request => runtime.service.getDedupeComparison(request.body))
  post('/audit/preview', request => runtime.service.getDedupePreview(owner(request), request.body))
  get('/audit/dedupe/comparison', request => runtime.service.getDedupeComparison(request.query || {}))
  get('/audit/dedupe/preview', request => {
    const query = { ...(request.query || {}) }
    for (const key of ['leftIndex', 'rightIndex']) {
      if (query[key] !== undefined) query[key] = Number(query[key])
    }
    return runtime.service.getDedupePreview(owner(request), query)
  })
  post('/audit/dedupe/comparison', request => runtime.service.getDedupeComparison(request.body))
  post('/audit/dedupe/preview', request => runtime.service.getDedupePreview(owner(request), request.body))
  post('/audit/preview/cleanup', request => runtime.service.cleanupDedupePreview(owner(request)))
  get('/audit/history', () => runtime.service.getDedupeHistory())
  get('/audit/books/:bookId/preview', request => runtime.service.getBookPreview(request.params.bookId))
  post('/audit/manual-source-action', request => runtime.service.buildManualSourceAction(request.body))
  post('/audit/prepare-safe-actions', () => runtime.service.prepareSafeActions())
  post('/audit/execution/preview', request => runtime.service.getExecutionPreview(request.body))
  post('/audit/execution', request => runtime.service.executeApproved(request.body))
  post('/audit/page-recovery/:method', request => {
    const { method } = request.params
    if (!Object.hasOwn(runtime.service.pageRecovery, method)) fail('UNKNOWN_PAGE_RECOVERY_METHOD', 404)
    return runtime.service.pageRecovery[method](request.body)
  })
  get('/ai/config', () => runtime.ai.getConfig())
  api.put('/ai/config', asyncRoute(async (request, response) => {
    response.json(success(present(await runtime.ai.saveConfig(request.body || {}))))
  }))
  get('/ai/state', () => runtime.ai.getState())
  const startAiDiscovery = async request => {
    const config = await runtime.ai.getConfig()
    if (!config.config.enabled) fail('AI_DISABLED', 409)
    if (!config.ready) fail('AI_NOT_READY', 409)
    const task = runtime.ai.discoverAndQueue(request.body || {})
    task.catch(error => runtime.events.emit('ai:state', { ...runtime.ai.getState(), status: 'failed', error: error.code || error.message }))
    await new Promise(resolve => setImmediate(resolve))
    const aiState = runtime.ai.getState()
    return { started: true, jobId: aiState.runId || null, aiState }
  }
  post('/ai/discover', startAiDiscovery, 202)
  post('/ai/:method', async request => {
    const { method } = request.params
    if (!Object.hasOwn(runtime.ai, method)) fail('UNKNOWN_AI_METHOD', 404)
    if (method === 'discoverAndQueue') {
      return startAiDiscovery(request)
    }
    const result = await runtime.ai[method](request.body || {})
    return ['startLogin', 'reopenLogin'].includes(method) ? { ...result, loginUrl: runtime.loginUrl } : result
  })
  const requestOrigin = request => {
    const protocol = request.get('x-forwarded-proto')?.split(',')[0].trim() || request.protocol
    const host = request.get('x-forwarded-host')?.split(',')[0].trim() || request.get('host')
    return `${protocol}://${host}`
  }
  post('/ai/oauth/start', async request => {
    const redirectUri = new URL('/api/v1/ai/oauth/callback', requestOrigin(request)).toString()
    const result = await runtime.ai.startLogin({ ...(request.body || {}), redirectUri })
    return { ...result, loginUrl: runtime.loginUrl }
  })
  api.get('/ai/oauth/callback', asyncRoute(async (request, response) => {
    const callback = new URL('/api/v1/ai/oauth/callback', requestOrigin(request))
    for (const [key, value] of Object.entries(request.query)) {
      if (Array.isArray(value)) value.forEach(item => callback.searchParams.append(key, String(item)))
      else if (value !== undefined) callback.searchParams.set(key, String(value))
    }
    await runtime.ai.completeLogin({ url: callback.toString() })
    response.type('html').send('<!doctype html><meta charset="utf-8"><title>登录完成</title><p>ChatGPT 登录已完成，可以关闭此页面并返回 Manga Manager。</p>')
  }))
  get('/ai/traces/:runId', request => runtime.traces.snapshot({ runId: request.params.runId }))
  post('/ai-trace/snapshot', request => runtime.traces.snapshot(request.body))
  post('/ai-trace/readText', request => runtime.traces.readText(request.body))
  api.get('/ai-trace/export', asyncRoute(async (request, response) => {
    const params = { ...request.query, requestId: Number(request.query.requestId), attempt: Number(request.query.attempt || 1), limit: 1 }
    await runtime.traces.readText(params)
    const filename = path.join(runtime.traces.root, params.runId, params.batchId, `${params.requestId}-${params.attempt}`, `${params.kind || 'content'}.txt`)
    response.download(filename, `${params.batchId}-${params.kind || 'content'}.txt`)
  }))
  api.get('/assets/:id', (request, response, next) => {
    const filename = assets.get(request.params.id)
    if (!filename) return response.status(404).end()
    response.sendFile(filename, error => error && next(error))
  })
  api.get('/events', asyncRoute(async (_request, response) => {
    response.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    response.flushHeaders()
    clients.add(response)
    const send = (name, data) => response.write(`event: ${name}\ndata: ${JSON.stringify(present(data))}\n\n`)
    const handlers = eventNames.map(name => {
      const handler = data => send(name, data)
      runtime.events.on(name, handler)
      return [name, handler]
    })
    send('audit:state', runtime.service.getWorkspaceState())
    send('ai:state', runtime.ai.getState())
    const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 20000)
    response.once('close', () => {
      clearInterval(heartbeat)
      for (const [name, handler] of handlers) runtime.events.off(name, handler)
      clients.delete(response)
    })
  }))
  app.use('/api/v1', api)
  if (options.enableLanraragiCompat ?? process.env.ENABLE_LANRARAGI_COMPAT === 'true') app.use('/api', createLanraragiRouter(runtime))
  const staticRoot = options.staticRoot || path.join(__dirname, '..', 'dist')
  if (fs.existsSync(staticRoot)) app.use(express.static(staticRoot))
  app.use((_request, response) => response.status(404).json(failure(Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' }))))
  app.use((error, _request, response, _next) => {
    const code = error.code || error.message?.split(':')[0] || 'REQUEST_FAILED'
    const status = error.status || (/BUSY|ALREADY_RUNNING|MISMATCH/.test(code) ? 409 : /INVALID|MISSING/.test(code) ? 400 : 500)
    response.status(status).json(failure(error))
  })
  const close = async () => {
    for (const client of clients) client.end()
    clients.clear()
    await runtime.close()
  }
  return { app, runtime, close, assetUrl, present }
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8080)
  const host = process.env.HOST || (process.env.WEB_AUTH_TOKEN ? '0.0.0.0' : '127.0.0.1')
  const { app, runtime, close } = createServer()
  const server = app.listen(port, host, () => console.log(`Web server listening at http://${host}:${port}`))
  runtime.ready.catch(error => { console.error('Web runtime initialization failed:', error.message); server.close(); process.exitCode = 1 })
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    server.close()
    close().catch(error => { console.error(error.message); process.exitCode = 1 })
  })
}

module.exports = { createServer, createWebRuntime }
