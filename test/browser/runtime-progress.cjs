const assert = require('node:assert/strict')
const path = require('node:path')

module.exports = async ({ chromium, executablePath, baseUrl, screenshotDir }) => {
  const browser = await chromium.launch({ headless: true, executablePath })
  const results = [], failures = []
  try {
    for (const mode of ['initial', 'events', 'menus', 'home-state-late', 'audit-state-late', 'audit-initial']) {
      const page = await browser.newPage({ viewport: { width: 1320, height: 900 } })
      page.setDefaultTimeout(10000)
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      try {
        await page.addInitScript(mode => {
          const listeners = new Map()
          const task = { operationId: 'initial-import', module: 'library', task: 'import', status: 'running', phase: 'import', completed: 3, total: 10 }
          window.fixtureEmit = (channel, value) => {
            const handlers = listeners.get(channel) || []
            for (const listener of handlers) listener({}, value)
            return handlers.size || 0
          }
          window.ipcRenderer = {
            on: (channel, listener) => { if (!listeners.has(channel)) listeners.set(channel, new Set()); listeners.get(channel).add(listener) },
            removeListener: (channel, listener) => listeners.get(channel)?.delete(listener),
            sendSync: () => '/',
            invoke: async channel => {
              if (channel === 'runtime:get-data-directory') return { dataDir: 'C:/fixture-data' }
              if (channel === 'load-setting') return { language: 'zh-CN', theme: 'light', library: 'C:/fixture', pageSize: 12, disableRandomTag: true, loadOnStart: false, autoCheckUpdates: false, customOptions: '' }
              if (channel === 'get-locale') return 'zh-CN'
              if (channel === 'runtime:get-state') {
                if (mode.endsWith('state-late')) return new Promise(resolve => { window.fixtureReleaseState = () => resolve({ tasks: [task] }) })
                return { tasks: ['initial', 'audit-initial'].includes(mode) ? [task] : [] }
              }
              if (channel === 'audit:get-workspace-state') return { activeTask: null, channels: { anomaly: { status: 'idle' }, dedupe: { status: 'idle' } }, lock: { locked: false } }
              if (channel === 'audit:get-report') return null
              if (channel === 'audit:get-review') return { reportId: null, actionIds: [], selections: {}, decisions: {} }
              if (['runtime:get-logs', 'load-book-list', 'load-collection-list', 'get-folder-tree'].includes(channel)) return []
              return null
            }
          }
          window.appApi = { cancelRuntimeTask: operationId => window.ipcRenderer.invoke('runtime:cancel-task', operationId) }
          window.aiApi = { getState: async () => ({ status: 'idle' }) }
          window.aiTraceApi = { snapshot: async () => ({ runs: [], batches: [], events: [] }), onEvents: () => () => {} }
          window.electronFunction = { 'get-zoom-level': () => 0, 'set-zoom-level': () => {}, 'insert-css': () => {} }
        }, mode)
        const audit = mode.startsWith('audit-')
        await page.goto(`${baseUrl}${audit ? '/audit.html' : '/'}`)
        await page.locator(audit ? '.audit-shell' : '.book-search-bar').waitFor()
        await page.evaluate(async () => {
          const { runtimeApi } = await import('/src/runtime/index.js')
          window.fixturePublish = tasks => window.fixtureEmit('runtime:state', { tasks })
          window.fixtureRuntime = runtimeApi
        })
        const width = () => page.locator('#progressbar').evaluate(node => node.style.width)
        const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        if (mode === 'initial') {
          await page.locator('.runtime-status-entry').getByText('活动任务 1').waitFor()
          await settle()
          assert.equal(await width(), '30%', 'Initial runtime snapshot drives the common bar')
          await page.evaluate(() => window.fixturePublish([]))
          await settle()
          assert.equal(await width(), '0%', 'An empty finish snapshot resets the common bar')
        } else if (mode === 'events') {
          for (const [module, task] of [['library', 'scan'], ['library', 'import'], ['library', 'patch-local-metadata'], ['metadata', 'refresh']]) {
            await page.evaluate(({ module, task }) => window.fixturePublish([{ operationId: task, module, task, status: 'running', phase: task, completed: 4, total: 10 }]), { module, task })
            await settle()
            assert.equal(await width(), '40%', `${module}/${task} uses the same runtime-state path`)
            await page.evaluate(() => window.fixtureEmit('send-action', { action: 'send-progress', progress: 0.9 }))
            await settle()
            assert.equal(await width(), '40%', 'Legacy progress actions cannot overwrite runtime state')
            await page.evaluate(() => window.fixturePublish([{ operationId: 'audit', module: 'audit', task: 'dedupe', status: 'running', completed: 8, total: 10 }]))
            await settle()
            assert.equal(await width(), '0%', 'No related task resets the bar, even while another module is active')
          }
        } else if (mode.endsWith('state-late') || mode === 'audit-initial') {
          if (audit) await page.getByTestId('audit-runtime-log-open').click()
          else await page.locator('.runtime-status-entry').click()
          await page.locator(audit ? '.audit-runtime-center .runtime-log-panel:visible' : '.runtime-log-panel:visible').waitFor()
          if (mode === 'audit-initial') {
            await page.waitForFunction(() => document.querySelectorAll('.runtime-log-task').length === 1)
            assert.match(await page.locator('.runtime-log-task').innerText(), /import · 3\/10/)
            assert.equal(await page.locator('.runtime-log-task .el-progress-bar__inner').evaluate(node => node.style.width), '30%', 'Audit accepts the initial query when no state event arrives')
          } else {
            await page.waitForFunction(() => typeof window.fixtureReleaseState === 'function')
            assert.ok(await page.evaluate(() => window.fixturePublish([])) > 0, 'The terminal event reaches the subscribed page while its initial query is pending')
            await settle()
            assert.equal(await page.locator('.runtime-log-task').count(), 0)
            await page.evaluate(() => window.fixtureReleaseState())
            await settle()
            assert.equal(await page.locator('.runtime-log-task').count(), 0, 'A delayed running query must not resurrect a task after its terminal event')
            if (!audit) {
              assert.match(await page.locator('.runtime-status-entry').innerText(), /活动任务 0/)
              assert.equal(await width(), '0%', 'A delayed query cannot revive the common progress bar')
            }
          }
        } else {
          for (const [action, tab] of [['setting', 'general'], ['about', 'about'], ['accelerator', 'accelerator']]) {
            await page.evaluate(action => window.fixtureEmit('send-action', { action }), action)
            const dialog = page.locator('.setting-dialog:visible')
            await dialog.waitFor()
            await page.waitForFunction(tab => document.querySelector('.setting-dialog .el-tabs__item.is-active')?.id.endsWith(`-${tab}`), tab)
            await dialog.locator('.el-dialog__headerbtn').click()
            await dialog.waitFor({ state: 'hidden' })
          }
        }
        assert.deepEqual(errors, [])
        await page.screenshot({ path: path.join(screenshotDir, `${mode}.png`), animations: 'disabled' })
        results.push(mode)
        console.log(`RUNTIME_PROGRESS_OK ${mode}`)
      } catch (error) {
        failures.push(`${mode}: ${error.stack}`)
        await page.screenshot({ path: path.join(screenshotDir, `${mode}-failure.png`) })
      } finally {
        await page.close()
      }
    }
    assert.deepEqual(failures, [], failures.join('\n'))
    return { passed: results.length, cases: results }
  } finally {
    await browser.close()
  }
}
