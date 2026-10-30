const path = require('node:path')
const fetch = require('node-fetch')
const { HttpsProxyAgent } = require('https-proxy-agent')
const { EhentaiAvailabilityCache } = require('./ehentai_availability_cache.js')
const ehentai = require('./ehentai.js')
const nhentai = require('./nhentai.js')

const createMetadataApplication = ({ getSetting, storePath, fetchImpl = fetch }) => {
  const withCache = async task => {
    const cache = await EhentaiAvailabilityCache.open(path.join(storePath, 'audit'))
    try { return await task(cache) } finally { await cache.close() }
  }
  const requestText = async ({ url, cookie, data }, method) => {
    const target = new URL(url)
    const allowed = ['e-hentai.org', 'exhentai.org', 'api.e-hentai.org', 'hentag.com', 'github.com']
    if (target.protocol !== 'https:' || !allowed.some(host => target.hostname === host || target.hostname.endsWith(`.${host}`))) {
      throw Object.assign(new Error('INVALID_EHENTAI_URL'), { code: 'INVALID_EHENTAI_URL' })
    }
    const setting = getSetting()
    const isEhentai = /(?:^|\.)e-hentai\.org$|(?:^|\.)exhentai\.org$/i.test(target.hostname)
    const response = await fetchImpl(target.href, { method,
      headers: method === 'POST'
        ? { 'Content-Type': 'application/json' }
        : (isEhentai ? { Cookie: ehentai.buildCookie(setting) } : {}),
      ...(method === 'POST' ? { body: JSON.stringify(data) } : {}),
      ...(setting.proxy ? { agent: new HttpsProxyAgent(setting.proxy) } : {}) })
    if (!response.ok) throw Object.assign(new Error(`元数据服务请求失败（HTTP ${response.status}）。`), { code: 'METADATA_HTTP_ERROR', status: 502 })
    const text = await response.text()
    if (!text) throw new Error('METADATA_RESPONSE_EMPTY')
    return text
  }
  return {
    searchNhentai: request => nhentai.searchNhentai({ ...request, setting: getSetting() }),
    nhentaiMetadata: request => nhentai.getNhentaiMetadata({ ...request, setting: getSetting(), storePath }),
    nhentaiComments: request => nhentai.getNhentaiComments({ ...request, setting: getSetting() }),
    ehentaiAvailability: request => {
      const identity = request.gid && request.token ? { gid: request.gid, token: request.token } : ehentai.extractGalleryIdentity(request.url)
      if (!identity) throw new Error('INVALID_EHENTAI_URL')
      return withCache(cache => ehentai.checkGallerySites({ ...identity, preferredSite: request.preferredSite || ehentai.getSiteFromUrl(request.url),
        strategy: request.strategy === 'both' ? 'both' : 'fallback', force: Boolean(request.force), setting: getSetting(), cache }))
    },
    ehentaiMetadata: request => withCache(cache => ehentai.getGalleryMetadata({ ...request, setting: getSetting(), cache })),
    ehentaiPage: request => ehentai.getGalleryPage({ url: request.url, setting: getSetting() }),
    getPage: request => requestText(request, 'GET'),
    postData: request => requestText(request, 'POST'),
    loadTagTranslation: async () => JSON.parse(await requestText({ url: 'https://github.com/EhTagTranslation/Database/releases/latest/download/db.text.json' }, 'GET'))
  }
}

module.exports = { createMetadataApplication }
