const path = require('node:path')
const { randomUUID } = require('node:crypto')
const fetch = require('node-fetch')
const { HttpsProxyAgent } = require('https-proxy-agent')
const { EhentaiAvailabilityCache } = require('./ehentai_availability_cache.js')
const ehentai = require('./ehentai.js')
const nhentai = require('./nhentai.js')

const BATCH_METHODS = new Set(['getPage', 'postData', 'searchNhentai', 'nhentaiMetadata', 'nhentaiComments',
  'ehentaiAvailability', 'ehentaiMetadata', 'ehentaiPage', 'getExWebpage'])
const BATCH_ERROR_CODES = new Set(['INVALID_EHENTAI_URL', 'INVALID_METADATA_BATCH_OPERATION',
  'EHVIEWER_DATA_UNAVAILABLE', 'METADATA_HTTP_ERROR', 'METADATA_FETCH_FAILED', 'NHENTAI_API_KEY_MISSING'])

const createMetadataApplication = ({ getSetting, storePath, fetchImpl = fetch, logger, taskRegistry, getEhviewerData }) => {
  const withCache = async task => {
    const cache = await EhentaiAvailabilityCache.open(path.join(storePath, 'audit'))
    try { return await task(cache) } finally { await cache.close() }
  }
  const runLogged = async (operation, provider, task) => {
    const operationId = randomUUID()
    const startedAt = Date.now()
    logger?.info('metadata', 'fetch.start', '开始元数据请求', { operationId, details: { operation, provider } })
    try {
      const result = await task()
      logger?.info('metadata', 'fetch.finish', '元数据请求完成', { operationId, details: { operation, provider, durationMs: Date.now() - startedAt } })
      return result
    } catch (error) {
      logger?.error('metadata', 'fetch.failed', '元数据请求失败', { operationId, details: { operation, provider, errorCode: error.code || 'METADATA_FETCH_FAILED', durationMs: Date.now() - startedAt } })
      throw error
    }
  }
  const requestText = async ({ url, cookie, data }, method, operation = method) => {
    const operationId = randomUUID()
    const startedAt = Date.now()
    let retryCount = 0
    logger?.info('metadata', 'fetch.start', '开始元数据请求', { operationId, details: { operation, provider: 'remote' } })
    try {
      const target = new URL(url)
      const allowed = ['e-hentai.org', 'exhentai.org', 'api.e-hentai.org', 'hentag.com', 'github.com']
      if (target.protocol !== 'https:' || !allowed.some(host => target.hostname === host || target.hostname.endsWith(`.${host}`))) {
        throw Object.assign(new Error('INVALID_EHENTAI_URL'), { code: 'INVALID_EHENTAI_URL' })
      }
      const setting = getSetting()
      const isEhentai = /(?:^|\.)e-hentai\.org$|(?:^|\.)exhentai\.org$/i.test(target.hostname)
      const request = { method,
        headers: method === 'POST'
          ? { 'Content-Type': 'application/json' }
          : (isEhentai ? { Cookie: ehentai.buildCookie(setting) } : {}),
        ...(method === 'POST' ? { body: JSON.stringify(data) } : {}),
        ...(setting.proxy ? { agent: new HttpsProxyAgent(setting.proxy) } : {}) }
      let response
      while (true) {
        try {
          response = await fetchImpl(target.href, request)
        } catch (error) {
          if (retryCount >= 1) throw error
          retryCount += 1
          logger?.warn('metadata', 'fetch.retry', '元数据请求准备重试', { operationId, details: { operation, provider: target.hostname, attempt: retryCount + 1, errorCode: error.code || 'METADATA_NETWORK_ERROR' } })
          continue
        }
        const retryable = response.status === 429 || response.status >= 500
        if (!response.ok && retryable && retryCount < 1) {
          retryCount += 1
          logger?.warn('metadata', 'fetch.retry', '元数据请求准备重试', { operationId, details: { operation, provider: target.hostname, attempt: retryCount + 1, errorCode: `HTTP_${response.status}` } })
          continue
        }
        break
      }
      if (!response.ok) throw Object.assign(new Error(`元数据服务请求失败（HTTP ${response.status}）。`), { code: 'METADATA_HTTP_ERROR', status: 502 })
      const text = await response.text()
      if (!text) throw new Error('METADATA_RESPONSE_EMPTY')
      logger?.info('metadata', 'fetch.finish', '元数据请求完成', { operationId, details: { operation, provider: target.hostname, status: response.status, retryCount, durationMs: Date.now() - startedAt } })
      return text
    } catch (error) {
      logger?.error('metadata', 'fetch.failed', '元数据请求失败', { operationId, details: { operation, provider: 'remote', status: error.status || null, retryCount, errorCode: error.code || 'METADATA_FETCH_FAILED', durationMs: Date.now() - startedAt } })
      throw error
    }
  }
  const runBatch = async (items, options = {}) => {
    const requests = Array.isArray(items) ? items : []
    const operationId = options.operationId ?? randomUUID()
    const gap = options.gap ?? 0
    if (!Number.isFinite(gap) || gap < 0 || gap > 2147483647) throw Object.assign(new Error('INVALID_METADATA_GAP'), { code: 'INVALID_METADATA_GAP' })
    const startedAt = Date.now()
    let stopRequested = false
    taskRegistry?.begin({ operationId, module: 'metadata', task: 'refresh', phase: 'fetch', total: requests.length, onCancel: () => { stopRequested = true } })
    logger?.info('metadata', 'batch.start', '开始批量刷新元数据', { operationId, taskType: 'metadata-refresh', progress: { phase: 'fetch', total: requests.length }, details: { total: requests.length } })
    const results = []
    let failed = 0
    let stopped = false
    let taskFailed = false
    try {
      for (const [index, item] of requests.entries()) {
        if (stopRequested || stopped) break
        const operation = String(item?.operation || '')
        const request = item?.request || {}
        try {
          let value
          if (operation === 'getEhviewerData') {
            const read = options.getEhviewerData || getEhviewerData
            if (typeof read !== 'function') throw Object.assign(new Error('EHVIEWER_DATA_UNAVAILABLE'), { code: 'EHVIEWER_DATA_UNAVAILABLE' })
            value = await read(request)
          } else if (BATCH_METHODS.has(operation)) value = await application[operation === 'getExWebpage' ? 'getPage' : operation](request)
          else throw Object.assign(new Error('INVALID_METADATA_BATCH_OPERATION'), { code: 'INVALID_METADATA_BATCH_OPERATION' })
          results.push({ index, value })
          if (operation === 'ehentaiMetadata') {
            const statuses = Object.values(value?.sites || {}).map(site => site.status)
            const failedApplication = value?.gdata?.status !== 'available' || !value.gdata.metadata ||
              (!statuses.includes('available') && statuses.some(status => ['auth-required', 'ip-banned', 'service-unavailable', 'network-error', 'unknown'].includes(status)))
            stopped = failedApplication && statuses.some(status => status === 'auth-required' || status === 'ip-banned')
            taskFailed = taskFailed || stopped
          }
        } catch (error) {
          failed += 1
          const errorCode = String(error.message || '').includes('NHENTAI_API_KEY_MISSING') ? 'NHENTAI_API_KEY_MISSING'
            : BATCH_ERROR_CODES.has(error.code) ? error.code : 'METADATA_FETCH_FAILED'
          stopped = errorCode === 'NHENTAI_API_KEY_MISSING'
          taskFailed = taskFailed || stopped
          results.push({ index, errorCode })
          logger?.warn('metadata', 'batch.item_failed', '批量元数据项目失败', { operationId, taskType: 'metadata-refresh', progress: { phase: 'fetch', completed: index + 1, total: requests.length }, details: { errorCode } })
        } finally {
          taskRegistry?.progress(operationId, { phase: 'fetch', completed: index + 1, total: requests.length, current: operation })
        }
        // Keep the last gap as well, so a follow-up search/metadata batch cannot
        // dispatch immediately after this batch's final request.
        if (!stopRequested && !stopped && gap > 0) await new Promise(resolve => setTimeout(resolve, gap))
      }
      const durationMs = Date.now() - startedAt
      const status = taskFailed ? 'failed' : stopRequested ? 'cancelled' : 'completed'
      const phase = status === 'completed' ? 'completed' : status
      taskRegistry?.progress(operationId, { cancellable: false })
      logger?.[status === 'completed' ? 'info' : 'warn']('metadata', `batch.${status === 'completed' ? 'finish' : status}`, status === 'completed' ? '批量元数据刷新完成' : status === 'cancelled' ? '批量元数据刷新已停止' : '批量元数据刷新失败', { operationId, taskType: 'metadata-refresh', progress: { phase, completed: results.length, total: requests.length }, details: { completed: results.length, failed, durationMs } })
      taskRegistry?.finish(operationId, { status, phase, completed: results.length, total: requests.length, failed, durationMs })
      return { status, results }
    } catch (error) {
      const durationMs = Date.now() - startedAt
      logger?.error('metadata', 'batch.failed', '批量元数据刷新失败', { operationId, taskType: 'metadata-refresh', details: { errorCode: error.code || 'METADATA_BATCH_FAILED', durationMs } })
      taskRegistry?.finish(operationId, { status: 'failed', durationMs, errorCode: error.code || 'METADATA_BATCH_FAILED' })
      throw error
    }
  }
  const application = {
    searchNhentai: request => runLogged('search', 'nhentai', () => nhentai.searchNhentai({ ...request, setting: getSetting() })),
    nhentaiMetadata: request => runLogged('metadata', 'nhentai', () => nhentai.getNhentaiMetadata({ ...request, setting: getSetting(), storePath })),
    nhentaiComments: request => runLogged('comments', 'nhentai', () => nhentai.getNhentaiComments({ ...request, setting: getSetting() })),
    ehentaiAvailability: request => runLogged('availability', 'ehentai', () => {
      const identity = request.gid && request.token ? { gid: request.gid, token: request.token } : ehentai.extractGalleryIdentity(request.url)
      if (!identity) throw new Error('INVALID_EHENTAI_URL')
      return withCache(cache => ehentai.checkGallerySites({ ...identity, preferredSite: request.preferredSite || ehentai.getSiteFromUrl(request.url),
        strategy: request.strategy === 'both' ? 'both' : 'fallback', force: Boolean(request.force), setting: getSetting(), cache }))
    }),
    ehentaiMetadata: request => runLogged('metadata', 'ehentai', () => withCache(cache => ehentai.getGalleryMetadata({ ...request, setting: getSetting(), cache }))),
    ehentaiPage: request => runLogged('page', 'ehentai', () => ehentai.getGalleryPage({ url: request.url, setting: getSetting() })),
    getPage: request => requestText(request, 'GET', 'page'),
    postData: request => requestText(request, 'POST', 'post'),
    loadTagTranslation: async () => JSON.parse(await requestText({ url: 'https://github.com/EhTagTranslation/Database/releases/latest/download/db.text.json' }, 'GET', 'tag-translation')),
    refreshBatch: runBatch
  }
  return application
}

module.exports = { createMetadataApplication }
