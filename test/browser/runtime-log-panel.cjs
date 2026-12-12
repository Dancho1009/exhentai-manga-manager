const assert = require('node:assert/strict')
const path = require('node:path')

module.exports = async ({ chromium, executablePath, baseUrl, screenshotDir }) => {
  const browser = await chromium.launch({ headless: true, executablePath })
  const results = []
  const failures = []
  const fixedNow = Date.parse('2026-11-07T00:00:00Z')
  const makeEntries = (count, start = 0) => Array.from({ length: count }, (_, index) => ({
    at: new Date(fixedNow + (start + index) * 1000).toISOString(), runtime: 'web',
    module: (start + index) % 2 ? 'audit' : 'library', level: ['info', 'warn', 'error', 'debug'][(start + index) % 4],
    event: 'scan.progress', message: `日志 ${start + index}`
  }))
  const bottomGap = page => page.locator('.runtime-log-content').evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)
  const runCase = async (name, action) => {
    const page = await browser.newPage({ viewport: { width: 1320, height: 900 }, timezoneId: 'America/New_York' })
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await action(page)
      assert.deepEqual(errors, [], 'Renderer has no uncaught errors')
      results.push(name)
      console.log(`RUNTIME_PANEL_OK ${name}`)
    } catch (error) {
      failures.push(`${name}: ${error.stack}`)
      await page.screenshot({ path: path.join(screenshotDir, `${name}-failure.png`) })
    } finally {
      await page.close()
    }
  }
  try {
    await runCase('elapsed-iso-and-timer', async page => {
      await page.clock.install({ time: fixedNow })
      await page.goto(`${baseUrl}/test/browser/runtime-log-panel.html`)
      await page.waitForFunction(() => window.runtimePanelFixture)
      await page.evaluate(() => {
        window.runtimePanelFixture.tasks = [
          ['utc', '2026-11-06T23:58:55Z'],
          ['positive', '2026-11-07T07:58:55+08:00'],
          ['negative', '2026-11-06T18:58:55-05:00'],
          ['invalid', 'invalid']
        ].map(([operationId, startedAt]) => ({ operationId, startedAt, task: operationId, status: 'running', phase: 'scan', completed: 25, total: 100, current: '当前作品.zip' }))
      })
      const lines = page.locator('.runtime-log-task-line')
      await page.waitForFunction(() => document.querySelectorAll('.runtime-log-task').length === 4)
      for (let index = 0; index < 3; index++) assert.match(await lines.nth(index).innerText(), /scan · 25\/100 · 已运行 1分5秒/)
      assert.match(await lines.nth(3).innerText(), /已运行 -/)
      assert.equal(await page.locator('.runtime-log-task small').first().innerText(), '当前作品.zip')
      assert.equal(await page.locator('.el-progress-bar__inner').first().evaluate(node => node.style.width), '25%')
      await page.clock.fastForward(2000)
      assert.match(await lines.first().innerText(), /已运行 1分7秒/)
    })
    await runCase('task-cancellation-states-and-event', async page => {
      await page.goto(`${baseUrl}/test/browser/runtime-log-panel.html`)
      await page.waitForFunction(() => window.runtimePanelFixture)
      await page.evaluate(() => {
        window.runtimePanelFixture.tasks = [
          { operationId: 'stop-1', task: 'scan', status: 'running', cancellable: true, phase: 'scan', completed: 2, total: 10, startedAt: new Date().toISOString() },
          { operationId: 'stop-2', task: 'import', status: 'cancelling', cancellable: true, phase: 'saving', completed: 3, total: 10, startedAt: new Date().toISOString() },
          { operationId: 'stop-3', task: 'replace', status: 'running', cancellable: false, phase: 'copying', completed: 1, total: 2, startedAt: new Date().toISOString() }
        ]
      })
      await page.waitForFunction(() => document.querySelectorAll('.runtime-log-task').length === 3)
      assert.equal(await page.getByRole('button', { name: '停止' }).count(), 1)
      assert.match(await page.locator('.runtime-log-tasks').innerText(), /正在停止/)
      assert.match(await page.locator('.runtime-log-tasks').innerText(), /当前操作需完成后结束/)
      await page.getByRole('button', { name: '停止' }).click()
      assert.deepEqual(await page.evaluate(() => window.runtimePanelFixture.cancelCalls), ['stop-1'])
    })
    await runCase('cap-filters-and-follow', async page => {
      await page.goto(`${baseUrl}/test/browser/runtime-log-panel.html`)
      await page.waitForFunction(() => window.runtimePanelFixture)
      await page.evaluate(entries => { window.runtimePanelFixture.logs = entries }, makeEntries(450))
      await page.waitForFunction(() => document.querySelectorAll('.runtime-log-entry').length === 400)
      assert.equal(await page.locator('.runtime-log-message').first().innerText(), '日志 50')
      assert.equal(await page.locator('.runtime-log-message').last().innerText(), '日志 449')
      await page.waitForFunction(() => { const n = document.querySelector('.runtime-log-content'); return n.scrollHeight - n.scrollTop - n.clientHeight < 2 })
      await page.locator('.runtime-log-content').evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')) })
      for (let index = 450; index < 455; index++) {
        await page.evaluate(entry => { window.runtimePanelFixture.logs = [...window.runtimePanelFixture.logs, entry].slice(-400) }, makeEntries(1, index)[0])
        await page.waitForFunction(message => document.querySelector('.runtime-log-message:last-of-type') && [...document.querySelectorAll('.runtime-log-message')].at(-1).textContent === message, `日志 ${index}`)
        assert.ok(await bottomGap(page) < 2, 'Follow remains at the bottom when the 400-entry buffer length stays constant')
      }
      await page.locator('.runtime-log-content').evaluate(node => { node.scrollTop = 600; node.dispatchEvent(new Event('scroll')) })
      const historyTop = await page.locator('.runtime-log-content').evaluate(node => node.scrollTop)
      await page.evaluate(entry => { window.runtimePanelFixture.logs = [...window.runtimePanelFixture.logs, entry].slice(-400) }, makeEntries(1, 455)[0])
      await page.waitForFunction(() => [...document.querySelectorAll('.runtime-log-message')].at(-1).textContent === '日志 455')
      assert.equal(await page.locator('.runtime-log-content').evaluate(node => node.scrollTop), historyTop, 'Reading history pauses following')
      assert.ok(await bottomGap(page) > 100)
      await page.locator('.runtime-log-content').evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')) })
      await page.evaluate(entry => { window.runtimePanelFixture.logs = [...window.runtimePanelFixture.logs, entry].slice(-400) }, makeEntries(1, 456)[0])
      await page.waitForFunction(() => [...document.querySelectorAll('.runtime-log-message')].at(-1).textContent === '日志 456')
      assert.ok(await bottomGap(page) < 2, 'Returning to the bottom resumes following')
      await page.locator('.runtime-log-toolbar .el-select').first().click()
      await page.getByRole('option', { name: '警告', exact: true }).click()
      assert.equal(await page.locator('.runtime-log-entry').count(), 100)
      assert.equal(await page.locator('.runtime-log-level-warn').count(), 100)
      await page.locator('.runtime-log-toolbar .el-select').nth(1).click()
      await page.getByRole('option', { name: 'library', exact: true }).click()
      assert.equal(await page.locator('.runtime-log-entry').count(), 0)
      await page.locator('.runtime-log-toolbar .el-select').first().click()
      await page.getByRole('option', { name: '全部等级', exact: true }).click()
      assert.equal(await page.locator('.runtime-log-entry').count(), 200)
      await page.screenshot({ path: path.join(screenshotDir, 'runtime-filtered.png') })
    })
    await runCase('clear-display-only', async page => {
      await page.goto(`${baseUrl}/test/browser/runtime-log-panel.html`)
      await page.waitForFunction(() => window.runtimePanelFixture)
      await page.evaluate(entries => { window.runtimePanelFixture.logs = entries }, makeEntries(400))
      await page.getByRole('button', { name: '清空显示', exact: true }).click()
      assert.equal(await page.locator('.runtime-log-entry').count(), 0)
      assert.equal(await page.evaluate(() => window.runtimePanelFixture.logs.length), 400)
      await page.evaluate(entries => { window.runtimePanelFixture.logs = [...window.runtimePanelFixture.logs, ...entries].slice(-400) }, makeEntries(3, 400))
      await page.waitForFunction(() => document.querySelectorAll('.runtime-log-entry').length === 3)
      await page.getByRole('button', { name: '清空显示', exact: true }).click()
      assert.equal(await page.locator('.runtime-log-entry').count(), 0)
      await page.reload()
      await page.waitForFunction(() => window.runtimePanelFixture)
      await page.evaluate(entries => { window.runtimePanelFixture.logs = entries }, makeEntries(400))
      await page.waitForFunction(() => document.querySelectorAll('.runtime-log-entry').length === 400)
    })
    await runCase('audit-panel-collapse-and-error-expand', async page => {
      await page.goto(`${baseUrl}/test/browser/runtime-log-panel.html?collapsible`)
      await page.waitForFunction(() => window.runtimePanelFixture)
      const toggle = page.getByRole('button', { name: '运行日志' })
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
      assert.equal(await page.locator('.runtime-log-toolbar').isVisible(), false)
      await toggle.click()
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
      assert.equal(await page.locator('.runtime-log-toolbar').isVisible(), true)
      await toggle.click()
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
      await page.evaluate(() => { window.runtimePanelFixture.logs = [{ at: new Date().toISOString(), level: 'error', module: 'audit', event: 'task.failed', message: '测试错误' }] })
      await page.waitForFunction(() => document.querySelector('.runtime-log-toggle')?.getAttribute('aria-expanded') === 'true')
      assert.match(await page.locator('.runtime-log-message').innerText(), /测试错误/)
    })
    await runCase('home-top-entry-and-live-count', async page => {
      await page.addInitScript(() => {
        const listeners = new Map()
        const tasks = [{ operationId: 'scan', module: 'library', task: 'scan', status: 'running', cancellable: true, phase: 'scan', completed: 3, total: 10, current: '作品.zip', startedAt: new Date(Date.now() - 65000).toISOString() }]
        window.fixtureCalls = []
        window.fixtureEmit = (channel, value) => { for (const listener of listeners.get(channel) || []) listener({}, value) }
        window.ipcRenderer = {
          on: (channel, listener) => { if (!listeners.has(channel)) listeners.set(channel, new Set()); listeners.get(channel).add(listener) },
          removeListener: (channel, listener) => listeners.get(channel)?.delete(listener),
          sendSync: () => '/',
          invoke: async (channel, ...args) => {
            window.fixtureCalls.push({ channel, args })
            if (channel === 'load-setting') return { language: 'zh-CN', theme: 'light', library: 'C:/fixture', pageSize: 12, disableRandomTag: true, loadOnStart: false, autoCheckUpdates: false, customOptions: '' }
            if (channel === 'get-locale') return 'zh-CN'
            if (channel === 'runtime:get-state') return { tasks }
            if (channel === 'runtime:get-data-directory') return { dataDir: 'C:/fixture-data' }
            if (channel === 'runtime:get-logs') return [{ at: new Date().toISOString(), level: 'info', runtime: 'desktop', module: 'library', event: 'scan.start', message: '主界面共享日志' }]
            if (channel === 'runtime:cancel-task') return { status: 'cancelling' }
            if (['load-book-list', 'load-collection-list', 'get-folder-tree'].includes(channel)) return []
            return null
          }
        }
        window.appApi = { cancelRuntimeTask: operationId => window.ipcRenderer.invoke('runtime:cancel-task', operationId) }
        window.electronFunction = { 'get-zoom-level': () => 0, 'set-zoom-level': () => {}, 'insert-css': () => {} }
      })
      await page.goto(baseUrl)
      await page.locator('.book-search-bar').waitFor()
      const entry = page.locator('.book-search-bar').getByRole('button', { name: /活动任务 1/ })
      await entry.waitFor()
      assert.equal(await page.locator('.runtime-log-panel:visible').count(), 0)
      await entry.click()
      await page.locator('.runtime-log-panel:visible').waitFor()
      assert.match(await page.locator('.runtime-log-task').innerText(), /scan · 3\/10 · 已运行 1分/)
      assert.match(await page.locator('.runtime-log-panel').innerText(), /主界面共享日志/)
      await page.getByRole('button', { name: '停止' }).click()
      await page.waitForFunction(() => window.fixtureCalls.some(call => call.channel === 'runtime:cancel-task'))
      await page.evaluate(() => window.fixtureEmit('runtime:state', { tasks: [] }))
      await page.locator('.book-search-bar').getByRole('button', { name: /活动任务 0/ }).waitFor()
      assert.equal(await page.locator('.runtime-log-task').count(), 0)
      await page.locator('.runtime-log-drawer .el-drawer__close-btn').click({ trial: true })
      await page.screenshot({ path: path.join(screenshotDir, 'runtime-home-drawer.png'), animations: 'disabled' })
      await page.locator('.runtime-log-drawer .el-drawer__close-btn').click()
      await page.locator('.runtime-log-panel:visible').waitFor({ state: 'hidden' })
      const calls = await page.evaluate(() => window.fixtureCalls)
      assert.deepEqual(calls.filter(call => call.channel.startsWith('runtime:')).map(call => call.channel).sort(), ['runtime:cancel-task', 'runtime:get-data-directory', 'runtime:get-logs', 'runtime:get-state'])
    })
    assert.deepEqual(failures, [], failures.join('\n'))
    return { passed: results.length, cases: results }
  } finally {
    await browser.close()
  }
}
