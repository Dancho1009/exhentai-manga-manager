const { normalizeAiConfig, resolveAiConfig } = require('./ai_service.js')
const { discoverAndQueue } = require('./audit/ai_auto_queue.js')
const { normalizeAuditBookIds } = require('./app_service.js')

// Transport-independent AI operations used by IPC and HTTP handlers.
const createAiApplication = ({ getSetting, persistSetting, credentials, oauth, service, review, traceStore, coordinator, startDedupe, getDatabaseReady = () => Promise.resolve() }) => {
  const getConfig = async () => {
    const config = normalizeAiConfig(getSetting().ai)
    const resolved = resolveAiConfig(config)
    const auth = ['compatible', 'deepseek'].includes(config.provider) ? null : await oauth.getState(config.provider)
    const missing = []
    if (!resolved.baseUrl) missing.push('baseUrl')
    if (!resolved.model) missing.push('model')
    if (auth && (!auth.usable || auth.loginPending)) missing.push('credential')
    return { config, hasApiKey: await credentials.has(), ready: missing.length === 0, missing, auth }
  }
  const assertLoginReady = async () => {
    if (normalizeAiConfig(getSetting().ai).provider === 'chatgpt-account' && (await oauth.getState('chatgpt-account')).loginPending) {
      throw Object.assign(new Error('请先完成或取消 ChatGPT 网页登录。'), { code: 'AI_LOGIN_PENDING' })
    }
  }
  return {
    getConfig,
    saveConfig: request => coordinator.runMutation('save-ai-setting', async () => {
      if (request.clearKey === true) await credentials.clear()
      else if (typeof request.apiKey === 'string' && request.apiKey.trim()) await credentials.set(request.apiKey)
      getSetting().ai = normalizeAiConfig(request.config)
      await persistSetting()
      return getConfig()
    }),
    testConnection: async request => {
      const result = await service.testConnection({ config: normalizeAiConfig(request.config || getSetting().ai), apiKey: request.apiKey })
      return { ok: true, model: result.model }
    },
    listModels: request => service.listModels({ config: normalizeAiConfig(request.config || getSetting().ai), apiKey: request.apiKey }),
    getAuthState: request => oauth.getState(request.provider || normalizeAiConfig(getSetting().ai).provider),
    refreshUsage: request => oauth.refreshUsage(request.provider || normalizeAiConfig(getSetting().ai).provider),
    importOAuthJson: request => coordinator.runMutation('import-ai-credential', () => oauth.importJson(request.json)),
    startLogin: async ({ provider = 'chatgpt-account', ...options } = {}) => {
      if (provider !== 'chatgpt-account') throw Object.assign(new Error('不支持的 AI 登录方式。'), { code: 'AI_INVALID_PROVIDER' })
      await review.interruptForExit()
      const config = normalizeAiConfig(getSetting().ai)
      if (config.provider !== provider) {
        getSetting().ai = normalizeAiConfig({ ...config, provider })
        await persistSetting()
      }
      return oauth.startLogin(options)
    },
    reopenLogin: () => oauth.reopenLogin(),
    completeLogin: request => oauth.completeLogin(request),
    cancelLogin: () => oauth.cancelLogin(),
    logout: request => coordinator.runMutation('logout-ai', () => oauth.logout(request.provider || normalizeAiConfig(getSetting().ai).provider)),
    getState: () => review.getState(),
    getResults: request => review.getResults({ task: request.task, reportId: request.reportId }),
    start: async request => {
      await getDatabaseReady()
      await assertLoginReady()
      return review.start({ task: request.task, reportId: String(request.reportId || ''),
        groupIds: normalizeAuditBookIds(request.groupIds), force: request.force === true })
    },
    cancel: () => review.cancel(),
    discoverAndQueue: async request => {
      await getDatabaseReady()
      await assertLoginReady()
      return discoverAndQueue({ force: request.force === true,
        startDiscovery: options => review.start(options), waitForIdle: () => review.waitForIdle(),
        getState: () => review.getState(), getValidCandidatePairs: options => review.getValidCandidatePairs(options),
        getValidCoveragePairs: options => review.getValidCoveragePairs(options),
        startDedupe: async options => {
          traceStore.run(options.aiRunId, { status: 'running', phase: 'verifying', semanticPairCount: options.semanticPairs.length })
          try { return await startDedupe(options) }
          catch (error) {
            traceStore.run(options.aiRunId, { status: 'failed', phase: 'verifying', error: error.code || 'AI_LOCAL_VERIFY_FAILED' })
            throw error
          }
        }
      })
    },
    verifyCandidates: async request => startDedupe({ candidatePairs: await review.getCandidatePairs(normalizeAuditBookIds(request.resultIds)), scanMode: 'full' })
  }
}

module.exports = { createAiApplication }
