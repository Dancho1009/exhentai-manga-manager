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
