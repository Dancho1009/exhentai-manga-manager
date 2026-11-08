const assert = require('node:assert/strict')
const test = require('node:test')
const { createAiApplication } = require('../modules/ai_application.js')

const createFixture = ({ provider = 'chatgpt-json', startLogin = async () => ({ provider: 'chatgpt-account', status: 'waiting', loginPending: true }) } = {}) => {
  const setting = { ai: {
    enabled: true,
    provider,
    baseUrl: 'https://api.example.test/v1',
    model: 'compatible-model',
    chatgptJsonModel: 'json-model',
    chatgptAccountModel: 'account-model',
    chatgptJsonReasoningEffort: 'high',
    chatgptAccountReasoningEffort: 'max'
  } }
  const persisted = []
  const oauthCalls = []
  let interrupted = 0
  const oauth = { startLogin: async options => { oauthCalls.push(options); return startLogin(options) } }
  const app = createAiApplication({
    getSetting: () => setting,
    persistSetting: async () => { persisted.push(structuredClone(setting.ai)) },
    credentials: { has: async () => false },
    oauth,
    service: {},
    review: { interruptForExit: async () => { interrupted++ } },
    traceStore: {},
    coordinator: { runMutation: async () => { throw new Error('startLogin must not use the library mutation lock') } },
    startDedupe: async () => ({})
  })
  return { app, setting, persisted, oauthCalls, get interrupted() { return interrupted } }
}

test('Account login bypasses the library mutation lock and persists only the selected provider', async () => {
  const fixture = createFixture()

  const result = await fixture.app.startLogin({ provider: 'chatgpt-account', newAccount: true })

  assert.deepEqual(result, { provider: 'chatgpt-account', status: 'waiting', loginPending: true })
  assert.equal(fixture.interrupted, 1)
  assert.deepEqual(fixture.oauthCalls, [{ newAccount: true }])
  assert.equal(fixture.persisted.length, 1)
  assert.equal(fixture.persisted[0].provider, 'chatgpt-account')
  assert.equal(fixture.persisted[0].chatgptJsonModel, 'json-model')
  assert.equal(fixture.persisted[0].chatgptAccountModel, 'account-model')
  assert.equal(fixture.setting.ai.provider, 'chatgpt-account')
})

test('DeepSeek uses the API-key channel without requesting OAuth state', async () => {
  const fixture = createFixture({ provider: 'deepseek' })
  fixture.setting.ai.deepseekModel = 'deepseek-chat'

  const result = await fixture.app.getConfig()

  assert.equal(result.config.provider, 'deepseek')
  assert.equal(result.auth, null)
  assert.equal(result.ready, true)
})

test('compatible legacy settings load canonically without writes and persist canonical values only on save', async () => {
  for (const protocol of ['openai', 'deepseek']) {
    let saved = 0
    const setting = { ai: { provider: 'compatible', baseUrl: 'https://fixture.invalid/v1', model: 'fixture', compatibleReasoningProtocol: protocol, compatibleOutputTokenField: 'max_tokens' } }
    const drafts = []
    const app = createAiApplication({ getSetting: () => setting, persistSetting: async () => { saved++ },
      credentials: { has: async () => false }, coordinator: { runMutation: async (_name, callback) => callback() },
      oauth: { getState: () => assert.fail('Compatible API does not use OAuth') },
      service: { testConnection: async args => { drafts.push(args.config); return { model: args.config.model } }, listModels: async args => { drafts.push(args.config); return { models: ['fixture'] } } } })
    const loaded = await app.getConfig()
    assert.equal(loaded.config.compatibleReasoningProtocol, 'chat_completions')
    assert.equal(setting.ai.compatibleReasoningProtocol, protocol)
    assert.equal(saved, 0)
    const draft = { ...loaded.config, model: 'draft-model', compatibleReasoningProtocol: 'responses' }
    await app.testConnection({ config: draft })
    await app.listModels({ config: draft })
    assert.ok(drafts.every(item => item.model === 'draft-model' && item.compatibleReasoningProtocol === 'responses'))
    assert.equal(saved, 0)
    const result = await app.saveConfig({ config: { ...loaded.config, compatibleReasoningProtocol: protocol } })
    assert.equal(saved, 1)
    assert.equal(result.config.compatibleReasoningProtocol, 'chat_completions')
    assert.equal(setting.ai.compatibleReasoningProtocol, 'chat_completions')
    assert.equal(setting.ai.compatibleOutputTokenField, 'max_tokens')
  }
})

test('Account login defaults to the Account provider and does not rewrite unchanged settings', async () => {
  const fixture = createFixture({ provider: 'chatgpt-account' })

  await fixture.app.startLogin()

  assert.equal(fixture.interrupted, 1)
  assert.deepEqual(fixture.oauthCalls, [{}])
  assert.equal(fixture.persisted.length, 0)
})

test('Account login rejects another provider before interrupting or starting OAuth', async () => {
  const fixture = createFixture()

  await assert.rejects(fixture.app.startLogin({ provider: 'chatgpt-json' }), error => error.code === 'AI_INVALID_PROVIDER')

  assert.equal(fixture.interrupted, 0)
  assert.deepEqual(fixture.oauthCalls, [])
  assert.deepEqual(fixture.persisted, [])
  assert.equal(fixture.setting.ai.provider, 'chatgpt-json')
})

for (const code of ['AI_OAUTH_CALLBACK_BUSY', 'AI_OAUTH_BROWSER_FAILED']) {
  test(`Account login preserves ${code} from OAuth`, async () => {
    const fixture = createFixture({ startLogin: async () => { throw Object.assign(new Error('private oauth detail'), { code }) } })

    await assert.rejects(fixture.app.startLogin({ provider: 'chatgpt-account' }), error => error.code === code && error.message === 'private oauth detail')
    assert.equal(fixture.setting.ai.provider, 'chatgpt-account')
    assert.equal(fixture.persisted.length, 1)
  })
}
