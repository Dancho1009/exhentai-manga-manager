// npm run build && node test/web-ai-compatible-smoke.cjs
// Real WebUI/HTTP/SQLite/AI transport, with three temporary books and a loopback AI fixture.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const http = require('node:http')
const { once } = require('node:events')
const { randomBytes } = require('node:crypto')
const { chromium } = require('playwright')
const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
const { createServer } = require('../server/index.js')

const projectRoot = path.resolve(__dirname, '..')
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const main = async () => {
  await fs.access(path.join(projectRoot, 'dist', 'audit.html'))
  const image = await fs.readFile(path.join(projectRoot, 'public', 'icon.png'))
  const fixture = await createFixture(['a', 'b', 'c'].map((id, index) => ({ id, title: 'Web fixture edition',
    metadataKey: `exhentai:${710000 + index}:webfixture${index}`, url: `https://exhentai.org/g/${710000 + index}/webfixture${index}/`,
    entries: { '001.png': image } })))
  await Promise.all([fixture.Manga.sequelize.close(), fixture.Metadata.sequelize.close()])
  const output = fixture.root
  const secret = randomBytes(24).toString('hex')
  const calls = [], rendererErrors = []
  const report = { success: false, output, checks: {}, rendererErrors, screenshots: [] }
  let failureParameter = null, upstream, server, instance, browser, page
  console.log('WEB_AI_SMOKE_OUTPUT ' + output)
  try {
    upstream = http.createServer(async (request, response) => {
      let source = ''
      for await (const chunk of request) source += chunk.toString('utf8')
      assert.ok(request.headers.authorization === 'Bearer ' + secret, 'The loopback fixture receives only its own test credential')
      assert.ok(!request.headers.cookie, 'Library-session cookies are not forwarded to the AI fixture')
      const body = JSON.parse(source)
      const protocol = request.url === '/v1/responses' ? 'responses' : 'chat_completions'
      assert.equal(request.url, protocol === 'responses' ? '/v1/responses' : '/v1/chat/completions')
      assert.equal(Object.hasOwn(body, 'temperature'), false)
      const payload = JSON.parse(protocol === 'responses' ? body.input.find(message => message.role === 'user').content[0].text : body.messages.find(message => message.role === 'user').content)
      if (protocol === 'responses') {
        if (body.text.format.type === 'json_object' && !body.input.some(message => message.content.some(part => /json/i.test(part.text)))) {
          response.writeHead(400, { 'content-type': 'application/json' })
          return response.end(JSON.stringify({ error: { param: 'input', message: 'Input messages must contain JSON instructions for json_object.' } }))
        }
        assert.deepEqual(body.input.map(message => message.role), ['system', 'user'])
        assert.equal(body.instructions, undefined)
        assert.match(body.input[0].content[0].text, /JSON/)
      }
      const field = protocol === 'responses' ? 'max_output_tokens' : 'max_completion_tokens'
      assert.equal(body[field], 4096)
      assert.equal(protocol === 'responses' ? body.reasoning.effort : body.reasoning_effort, 'high')
      assert.equal(body.model, 'web-fixture-model')
      if (protocol === 'responses') assert.equal(body.store, false)
      calls.push({ protocol, task: payload.task || 'connection', stream: body.stream, outputTokenField: field,
        maxOutputTokens: body[field], responseMode: protocol === 'responses' ? body.text.format.type : body.response_format.type,
        bookIds: (payload.books || []).map(book => book.id), pairCount: payload.pairs?.length || 0 })
      if (failureParameter) {
        const param = failureParameter; failureParameter = null
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'unsupported_parameter', message: `Unsupported parameter '${param}'`, param } }))
        return
      }
      const value = payload.test === 'connection' ? { ok: true } : payload.task === 'normalize'
        ? { books: payload.books.map(book => ({ id: book.id, workTitle: 'Web fixture edition', seriesTitle: 'Web fixture edition',
          familyTitle: null, authors: book.authors, titleAliases: [], chapter: null, volume: null, partCoverage: null, publication: null,
          uncertainties: [], evidenceRefs: [{ bookId: book.id, field: 'title', quote: book.title }] })), relations: [] }
        : { relations: payload.pairs.map(pair => ({ leftId: pair.leftId, rightId: pair.rightId,
          relation: 'same_work_same_part', reason: 'The local fixture supplied the same work and scope.' })) }
      if (protocol === 'responses') {
        const completed = { id: 'web-fixture-response', status: 'completed', model: body.model,
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }],
          usage: { input_tokens: 20, output_tokens: 12, total_tokens: 32, output_tokens_details: { reasoning_tokens: 7 } } }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end('data: ' + JSON.stringify({ type: 'response.completed', response: completed }) + '\n\n')
      } else {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }],
          usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32, completion_tokens_details: { reasoning_tokens: 7 } } }))
      }
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const gateway = `http://127.0.0.1:${upstream.address().port}/v1`
    await fs.writeFile(path.join(output, 'setting.json'), JSON.stringify({ library: fixture.library, metadataPath: output,
      defaultQuarantineRoot: path.join(output, 'quarantine'), language: 'zh-CN', theme: 'dark', loadOnStart: false,
      autoCheckUpdates: false, proxy: '', pageSize: 12, ai: { compatibleReasoningProtocol: 'openai' } }))
    instance = createServer({ storePath: output, storageRoot: output, authToken: '', logLevel: 'warn', credentialKey: randomBytes(32).toString('hex'),
      staticRoot: path.join(projectRoot, 'dist') })
    await instance.runtime.ready
    server = instance.app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    report.origin = origin
    const read = async (route, body) => {
      const response = await fetch(origin + '/api/v1' + route, body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      })
      assert.equal(response.status, 200, route)
      const value = await response.json()
      assert.equal(value.ok, true, route)
      return value.data
    }
    browser = await chromium.launch({ headless: true, executablePath: chrome })
    page = await browser.newPage({ viewport: { width: 1320, height: 1000 } })
    page.setDefaultTimeout(20000)
    page.on('pageerror', error => rendererErrors.push(error.message))
    await page.goto(origin + '/audit.html')
    await page.getByRole('tab', { name: '系列检查', exact: true }).click()
    const panel = page.locator('[data-ai-task="series"]')
    const dialog = page.getByRole('dialog', { name: 'AI 辅助判断' })
    const openSettings = async () => { await panel.getByRole('button', { name: 'AI 辅助判断', exact: true }).click(); await dialog.waitFor() }
    const closeSettings = async () => { await dialog.locator('.el-dialog__headerbtn').click(); await dialog.waitFor({ state: 'hidden' }) }
    const choose = async (testId, name) => {
      await dialog.getByTestId(testId).click()
      await page.getByRole('option', { name, exact: true }).click()
    }
    const save = async () => {
      await dialog.getByRole('button', { name: '保存 AI 设置', exact: true }).click()
      await dialog.getByText('AI 设置已保存', { exact: true }).waitFor()
      await closeSettings(); await openSettings()
    }
    const testConnection = async () => {
      await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
      await dialog.getByText('连接与返回格式验证成功：web-fixture-model', { exact: true }).waitFor()
    }
    const runSeries = async () => {
      const previous = (await read('/ai/state')).runId
      const started = page.waitForResponse(response => response.url().endsWith('/api/v1/ai/start'))
      await panel.getByRole('button', { name: '检查全库系列', exact: true }).click()
      assert.equal((await started).status(), 200)
      await instance.runtime.aiReview.waitForIdle()
      const state = await read('/ai/state')
      assert.notEqual(state.runId, previous)
      assert.equal(state.status, 'completed')
      assert.equal(state.partial, false)
      assert.equal(state.error, null)
      await panel.locator('.ai-progress').getByText('分析完成', { exact: true }).waitFor()
      return state
    }
    const checkTrace = async (state, protocol, expectedAttempts) => {
      const trace = await read('/ai/traces/' + state.runId)
      const requested = trace.batches.filter(batch => batch.attempts?.length)
      assert.equal(requested.length, expectedAttempts)
      for (const batch of requested) {
        assert.equal(batch.reasoningProtocol, protocol)
        assert.equal(batch.reasoningEffort, 'high')
        assert.equal(batch.outputTokenField, protocol === 'responses' ? 'max_output_tokens' : 'max_completion_tokens')
        assert.equal(batch.maxOutputTokens, 4096)
        assert.equal(batch.attempts[0].usage.total_tokens, 32)
        assert.equal(batch.attempts[0].usage.completion_tokens_details.reasoning_tokens, 7)
      }
      return { runId: state.runId, requests: state.requests, normalizationCached: state.normalizationCached,
        normalizationSaved: state.normalizationSaved, classificationCached: state.classificationCached,
        classificationSucceeded: state.classificationSucceeded, actualAttempts: requested.length,
        protocol, outputTokenField: requested[0]?.outputTokenField || null, reasoningTokens: requested[0]?.attempts[0].usage.completion_tokens_details.reasoning_tokens ?? null }
    }

    await openSettings()
    await dialog.getByTestId('ai-thinking-protocol').getByText('Chat Completions', { exact: true }).waitFor()
    await dialog.getByTestId('ai-enabled').click()
    await dialog.getByTestId('ai-base-url').fill(gateway)
    await dialog.getByTestId('ai-key').fill(secret)
    await dialog.getByTestId('ai-model').locator('input').fill('web-fixture-model')
    await page.getByRole('option', { name: 'web-fixture-model', exact: true }).click()
    await choose('ai-thinking-mode', '开启思考')
    await choose('ai-compatible-effort', '高')
    await dialog.getByTestId('ai-max-output-tokens').locator('input').fill('4096')
    await dialog.getByTestId('ai-max-output-tokens').locator('input').blur()
    await dialog.getByTestId('ai-batch-size').locator('input').fill('1')
    await dialog.getByTestId('ai-concurrency').locator('input').fill('1')
    await save()
    const chatConfig = await read('/ai/config')
    assert.equal(chatConfig.config.compatibleReasoningProtocol, 'chat_completions')
    assert.equal(chatConfig.config.compatibleOutputTokenField, 'auto')
    assert.equal(chatConfig.hasApiKey, true)
    assert.equal(await dialog.getByTestId('ai-key').inputValue(), '')
    await testConnection()
    await closeSettings()
    const chatBoundary = calls.length
    const chat = await runSeries()
    assert.equal(chat.normalizationSaved, 3)
    assert.equal(chat.classificationSucceeded, 3)
    assert.deepEqual(calls.slice(chatBoundary).map(call => call.task), ['normalize', 'normalize', 'normalize', 'series', 'series', 'series'])
    report.checks.chat = await checkTrace(chat, 'chat_completions', 6)
    const chatResults = (await read('/ai/getResults', {})).filter(result => result.task === 'series' && result.relations?.length)
    assert.equal(chatResults.length, 3)
    const chatKeys = chatResults.map(result => result.inputFingerprint).sort()

    await openSettings()
    await choose('ai-thinking-protocol', 'Responses')
    await choose('ai-response-mode', 'JSON 对象（json_object）')
    await dialog.getByTestId('ai-stream').click()
    await save()
    const responsesConfig = await read('/ai/config')
    assert.equal(responsesConfig.config.compatibleReasoningProtocol, 'responses')
    assert.equal(responsesConfig.config.compatibleOutputTokenField, 'auto')
    assert.equal(responsesConfig.config.stream, true)
    assert.equal(responsesConfig.config.responseMode, 'json_object')
    assert.match(await dialog.getByTestId('ai-output-token-field').innerText(), /max_output_tokens/)
    await testConnection()
    for (const [parameter, expectedCode] of [['text.format', 'AI_RESPONSE_FORMAT_UNSUPPORTED'], ['reasoning.effort', 'AI_REASONING_UNSUPPORTED'], ['input', 'AI_REQUEST_OPTIONS_UNSUPPORTED']]) {
      failureParameter = parameter
      const failedResponse = page.waitForResponse(response => response.url().endsWith('/api/v1/ai/testConnection'))
      await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
      const error = await (await failedResponse).json()
      assert.equal(error.error.code, expectedCode)
      await dialog.locator('.ai-settings-message').getByText(parameter, { exact: false }).waitFor()
      assert.equal((await dialog.locator('.ai-settings-message').innerText()).split(parameter).length - 1, 1)
    }
    await testConnection()
    await choose('ai-response-mode', '结构化 JSON（json_schema）')
    await save()
    assert.equal((await read('/ai/config')).config.responseMode, chatConfig.config.responseMode)
    await closeSettings()
    const responsesBoundary = calls.length
    const responses = await runSeries()
    assert.equal(responses.normalizationCached, 3)
    assert.equal(responses.normalizationSaved, 0)
    assert.equal(responses.classificationCached, 0)
    assert.equal(responses.classificationSucceeded, 3)
    assert.deepEqual(calls.slice(responsesBoundary).map(call => call.task), ['series', 'series', 'series'])
    assert.ok(calls.slice(responsesBoundary).every(call => call.responseMode === chatConfig.config.responseMode))
    report.checks.responses = await checkTrace(responses, 'responses', 3)
    const responsesResults = (await read('/ai/getResults', {})).filter(result => result.task === 'series' && result.relations?.length)
    assert.ok(responsesResults.every(result => !chatKeys.includes(result.inputFingerprint)))
    const screenshot = path.join(output, 'web-responses-series.png')
    await panel.locator('.ai-result-body .el-loading-mask').waitFor({ state: 'hidden' })
    await page.screenshot({ path: screenshot, animations: 'disabled' }); report.screenshots.push(screenshot)

    const repeatedBoundary = calls.length
    const repeated = await runSeries()
    assert.equal(repeated.normalizationCached, 3)
    assert.equal(repeated.classificationCached, 3)
    assert.equal(calls.length, repeatedBoundary)
    report.checks.responsesReplay = await checkTrace(repeated, 'responses', 0)
    await openSettings()
    await choose('ai-thinking-protocol', 'Chat Completions')
    await choose('ai-response-mode', '结构化 JSON（json_schema）')
    await dialog.getByTestId('ai-stream').click()
    await save(); await closeSettings()
    const restored = await runSeries()
    assert.equal(restored.normalizationCached, 3)
    assert.equal(restored.classificationCached, 3)
    assert.equal(calls.length, repeatedBoundary)
    const restoredKeys = (await read('/ai/getResults', {})).filter(result => result.task === 'series' && result.relations?.length).map(result => result.inputFingerprint).sort()
    assert.deepEqual(restoredKeys, chatKeys)
    report.checks.restoredChat = await checkTrace(restored, 'chat_completions', 0)
    const restoredScreenshot = path.join(output, 'web-chat-cache-restored.png')
    await panel.locator('.ai-result-body .el-loading-mask').waitFor({ state: 'hidden' })
    await page.screenshot({ path: restoredScreenshot, animations: 'disabled' }); report.screenshots.push(restoredScreenshot)
    const saved = JSON.parse(await fs.readFile(path.join(output, 'setting.json'), 'utf8')).ai
    assert.equal(saved.compatibleReasoningProtocol, 'chat_completions')
    assert.equal(saved.compatibleOutputTokenField, 'auto')
    assert.equal(saved.compatibleMaxOutputTokens, 4096)
    assert.deepEqual(rendererErrors, [])
    report.checks.httpParameterErrors = ['text.format', 'reasoning.effort', 'input']
    report.checks.savedConfig = { protocol: saved.compatibleReasoningProtocol, outputField: saved.compatibleOutputTokenField, maxOutputTokens: saved.compatibleMaxOutputTokens }
    await read('/ai/saveConfig', { config: { ...responsesConfig.config, concurrency: 1 } })
    failureParameter = 'input'
    await read('/ai/start', { task: 'series', force: true })
    await instance.runtime.aiReview.waitForIdle()
    const failedInput = await read('/ai/state')
    assert.equal(failedInput.status, 'failed')
    assert.equal(failedInput.error, 'AI_REQUEST_OPTIONS_UNSUPPORTED')
    assert.deepEqual(failedInput.errorDetail, { requestParameter: 'input' })
    assert.equal(failedInput.requests, 1)
    await panel.getByText('上游拒绝请求参数 input，请查看请求详情并调整对应设置。', { exact: true }).first().waitFor()
    report.checks.taskInputError = { error: failedInput.error, detail: failedInput.errorDetail, requests: failedInput.requests }
    report.calls = calls
    report.success = true
  } catch (error) {
    report.error = error.stack
    if (page) await page.screenshot({ path: path.join(output, 'web-ai-failure.png') }).catch(() => {})
    throw error
  } finally {
    if (browser) await browser.close()
    if (instance) await instance.close()
    for (const listener of [server, upstream]) if (listener) {
      listener.closeAllConnections()
      await new Promise(resolve => listener.close(resolve))
    }
    await fs.writeFile(path.join(output, 'web-ai-validation.json'), JSON.stringify(report, null, 2))
  }
  console.log(JSON.stringify({ success: report.success, output, checks: report.checks, screenshots: report.screenshots }, null, 2))
}

main().catch(error => { console.error(error.stack); process.exitCode = 1 })
