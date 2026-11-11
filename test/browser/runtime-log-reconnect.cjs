const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const { createRuntimeLogServer } = require('../fixtures/runtime-log-server.cjs')

module.exports = async ({ chromium, executablePath, baseUrl, screenshotDir }) => {
  const browser = await chromium.launch({ headless: true, executablePath })
  const results = []
  const failures = []
  try {
    for (const view of ['home', 'audit']) {
      for (const order of ['http-first', 'http-late', 'during-snapshot']) {
        const fixture = await createRuntimeLogServer()
        const proxy = http.createServer((request, response) => {
          const target = new URL(request.url, request.url.startsWith('/api/') ? fixture.baseUrl : baseUrl)
          const upstream = http.request(target, { method: request.method, headers: { ...request.headers, host: target.host } }, incoming => {
            response.writeHead(incoming.statusCode, incoming.headers)
            incoming.pipe(response)
          })
          upstream.on('error', () => response.destroy())
          response.once('close', () => upstream.destroy())
          request.pipe(upstream)
        })
        await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
        const origin = `http://127.0.0.1:${proxy.address().port}`
        const page = await browser.newPage({ viewport: { width: 1320, height: 900 } })
        page.setDefaultTimeout(10000)
        const errors = []
        page.on('pageerror', error => errors.push(error.message))
        const gates = []
        try {
          // Observe the native EventSource; do not replace its transport or messages.
          await page.addInitScript(() => {
            const NativeEventSource = window.EventSource
            window.runtimeStream = { opens: 0, updates: [] }
            window.EventSource = class extends NativeEventSource {
              constructor(...args) {
                super(...args)
                this.addEventListener('open', () => { window.runtimeStream.opens++ })
                this.addEventListener('runtime:log', event => window.runtimeStream.updates.push(JSON.parse(event.data)))
              }
            }
          })
          await page.route('**/api/v1/**', async route => {
            const endpoint = new URL(route.request().url()).pathname.slice('/api/v1'.length)
            if (['/events', '/runtime/logs', '/runtime/state'].includes(endpoint)) return route.continue()
            const value = endpoint === '/auth/status' ? { required: false, authenticated: true }
              : endpoint === '/settings' ? { language: 'zh-CN', theme: 'light', library: 'C:/fixture', pageSize: 12, disableRandomTag: true, loadOnStart: false, autoCheckUpdates: false, customOptions: '' }
              : endpoint === '/locale' ? 'zh-CN'
              : endpoint === '/audit/state' ? fixture.workspace
              : endpoint === '/ai/state' ? { status: 'idle' }
              : endpoint === '/ai/config' ? { config: { enabled: false, provider: 'compatible' }, ready: false }
              : endpoint.startsWith('/audit/reports/') ? null
              : endpoint.startsWith('/audit/reviews/') ? { reportId: null, actionIds: [], selections: {}, decisions: {} }
              : endpoint === '/ai-trace/snapshot' ? { runs: [], batches: [], events: [] }
              : endpoint === '/library/bootstrap' ? { books: [], collections: [], rendererState: {}, lock: { locked: false } }
              : []
            await route.fulfill({ json: { ok: true, data: value } })
          })
          const entry = fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
          const gate = fixture.holdNextRead(order === 'http-late' ? 'runtime/logs' : 'events')
          gates.push(gate)
          await page.goto(`${origin}${view === 'audit' ? '/audit.html' : '/'}`)
          if (view === 'home') await page.locator('.book-search-bar').getByRole('button', { name: /活动任务/ }).click()
          else await page.getByTestId('audit-runtime-log-open').click()
          await page.locator(view === 'audit' ? '.audit-runtime-center .runtime-log-panel:visible' : '.runtime-log-panel:visible').waitFor()
          await gate.started
          const rendered = async (count, messages = Array(count).fill('同毫秒相同内容')) => {
            await page.waitForFunction(expected => document.querySelectorAll('.runtime-log-entry').length === expected, count)
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
            assert.deepEqual(await page.locator('.runtime-log-message').allTextContents(), messages)
          }
          const settledStream = async expected => {
            await page.waitForFunction(count => window.runtimeStream.updates.length >= count, expected)
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
          }
          if (order === 'http-first') {
            await rendered(1)
            gate.release()
            await settledStream(1)
            await rendered(1)
            for (let reconnect = 0; reconnect < 2; reconnect++) {
              const before = await page.evaluate(() => window.runtimeStream.updates.length)
              fixture.disconnect()
              await settledStream(before + 1)
              await rendered(1)
            }
            const recoveryGate = fixture.holdNextRead('events')
            gates.push(recoveryGate)
            fixture.disconnect()
            fixture.appLogger.info('library', 'scan.start', '断线期间新增')
            await recoveryGate.started
            fixture.appLogger.info('library', 'scan.start', '重连快照读取期间新增')
            recoveryGate.release()
            const recovered = ['同毫秒相同内容', '断线期间新增', '重连快照读取期间新增']
            await rendered(3, recovered)
            fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
            await rendered(4, [...recovered, '同毫秒相同内容'])
            await page.reload()
            if (view === 'home') await page.locator('.book-search-bar').getByRole('button', { name: /活动任务/ }).click()
            else await page.getByTestId('audit-runtime-log-open').click()
            await rendered(4, [...recovered, '同毫秒相同内容'])
          } else if (order === 'http-late') {
            await settledStream(1)
            await rendered(1)
            fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
            await rendered(2)
            const httpResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/runtime/logs')
            gate.release()
            await httpResponse
            await rendered(2)
          } else {
            fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
            fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
            gate.release()
            await rendered(3)
            fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
            await rendered(4)
          }
          const history = await fixture.appLogger.getRecent()
          const expected = order === 'http-first'
            ? [entry, { ...entry, message: '断线期间新增' }, { ...entry, message: '重连快照读取期间新增' }, entry]
            : Array(order === 'http-late' ? 2 : 4).fill(entry)
          assert.deepEqual(history, expected, 'Real file history retains every write, including identical ones')
          assert.deepEqual(errors, [])
          const name = `${view}-${order}`
          await page.screenshot({ path: path.join(screenshotDir, `${name}.png`), animations: 'disabled' })
          results.push(name)
          console.log(`RUNTIME_RECONNECT_OK ${name}`)
        } catch (error) {
          failures.push(`${view}-${order}: ${error.stack}`)
          await page.screenshot({ path: path.join(screenshotDir, `${view}-${order}-failure.png`) })
        } finally {
          gates.forEach(gate => gate.release())
          await page.close()
          await fixture.close()
          await new Promise(resolve => proxy.close(resolve))
        }
      }
    }
    assert.deepEqual(failures, [], failures.join('\n'))
    return { passed: results.length, cases: results }
  } finally {
    await browser.close()
  }
}
