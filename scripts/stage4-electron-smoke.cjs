// Loads the real Vue views and production preloads in hidden fixture windows.
// This entry never imports index.js, app services, or database modules.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const projectRoot = path.resolve(__dirname, '..')

const supervise = async () => {
  const { createServer } = await import('vite')
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'emm-stage4-electron-'))
  const server = await createServer({ root: projectRoot, cacheDir: path.join(output, 'vite-cache'), server: { host: '127.0.0.1', port: 0, strictPort: false, open: false, hmr: false, watch: null } })
  try {
    await server.listen()
    console.log(`STAGE4_ELECTRON_OUTPUT ${output}`)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    await new Promise((resolve, reject) => {
      const child = spawn(require('electron'), [__filename, '--fixture', String(server.httpServer.address().port), output], { cwd: projectRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout.pipe(process.stdout)
      child.stderr.pipe(process.stderr)
      child.once('error', reject)
      child.once('close', code => code === 0 ? resolve() : reject(new Error(`Stage 4 Electron fixture exited ${code}`)))
    })
  } finally {
    await server.close()
  }
}

const runFixture = async () => {
  const { app, BrowserWindow, ipcMain } = require('electron')
  const baseUrl = `http://127.0.0.1:${process.argv[3]}`
  const output = process.argv[4]
  app.setPath('userData', path.join(output, 'profile'))
  app.setPath('sessionData', path.join(output, 'session'))
  const setting = { language: 'zh-CN', theme: 'light', library: 'C:/fixture', pageSize: 12, disableRandomTag: true, loadOnStart: false, autoCheckUpdates: false, customOptions: '' }
  const state = { tasks: [{ operationId: 'scan-fixture', module: 'library', task: 'scan', status: 'running', phase: 'scan', completed: 25, total: 100, current: 'Electron 当前作品.zip', startedAt: new Date(Date.now() - 65000).toISOString() }] }
  const logs = [{ at: new Date().toISOString(), runtime: 'desktop', level: 'info', module: 'library', event: 'scan.start', message: 'Electron 共享日志' }]
  const workspace = { schemaVersion: 4, activeTask: null, lock: { locked: false }, channels: Object.fromEntries(['anomaly', 'dedupe', 'execution'].map(taskType => [taskType, { taskType, status: 'idle', phase: 'idle', completed: 0, total: 0 }])) }
  const calls = []
  const handlers = {
    'load-setting': () => setting, 'save-setting': value => value, 'get-locale': () => 'zh-CN',
    'load-book-list': () => [], 'load-collection-list': () => [], 'get-folder-tree': () => [],
    'get-ehviewer-data': () => null, 'update-window-title': () => null,
    'runtime:get-state': () => state,
    'runtime:get-logs': (limit = 400) => logs.slice(-limit),
    'audit:get-workspace-state': () => workspace, 'audit:get-report': () => null,
    'audit:get-review': () => null, 'audit:page-recovery-list-latest': () => [],
    'ai:get-state': () => ({ status: 'idle', task: '', phase: 'idle' }),
    'ai:get-config': () => ({ config: { enabled: false, dedupeEnabled: false, seriesEnabled: false }, ready: false }),
    'ai:get-results': () => [],
    'ai-trace:snapshot': () => ({ seq: 0, runId: 'trace-fixture', runs: [], run: { runId: 'trace-fixture', task: 'discovery', status: 'completed', phase: 'queue_ready', totalBooks: 1 }, batches: [], events: [] })
  }
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (_event, ...args) => { calls.push({ channel, args }); return handler(...args) })
  }
  await app.whenReady()
  const windows = []
  const errors = []
  const waitFor = async (win, expression) => {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      if (await win.webContents.executeJavaScript(expression)) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`Renderer did not reach ${expression}`)
  }
  try {
    for (const [preload, page] of [['preload.js', '/'], ['audit-preload.js', '/audit.html']]) {
      const win = new BrowserWindow({ show: false, width: 1320, height: 900, webPreferences: { preload: path.join(projectRoot, preload), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
      windows.push(win)
      win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message) })
      await win.loadURL(baseUrl + page)
      if (preload === 'preload.js') {
        await waitFor(win, `document.querySelector('.runtime-status-entry')?.textContent.includes('活动任务 1')`)
        assert.equal(await win.webContents.executeJavaScript(`Boolean(document.querySelector('.runtime-log-panel'))`), false)
        await win.webContents.executeJavaScript(`document.querySelector('.runtime-status-entry').click()`)
      } else {
        await win.webContents.executeJavaScript(`document.querySelector('[data-testid="audit-runtime-log-open"]').click()`)
      }
      await waitFor(win, `document.querySelector('.runtime-log-entry')?.textContent.includes('Electron 共享日志')`)
      await waitFor(win, `document.querySelector('.runtime-log-task')?.textContent.includes('已运行 1分')`)
      const methods = await win.webContents.executeJavaScript(`(async () => {
        const { runtimeApi } = await import('/src/runtime/index.js')
        const { createRendererBridge } = await import('/src/runtime/renderer.js')
        const bridge = createRendererBridge({ runtime: runtimeApi })
        window.fixtureEvents = []
        window.fixtureOff = [bridge.onRuntimeLog(value => window.fixtureEvents.push(value)), bridge.ipcRenderer.on('runtime:state', (_event, value) => window.fixtureEvents.push(value))]
        return {
          state: await bridge.getRuntimeState(),
          logs: await bridge.getRuntimeLogs(400),
          mappedState: await bridge.ipcRenderer.invoke('runtime:get-state'),
          mappedLogs: await bridge.ipcRenderer.invoke('runtime:get-logs', 10, { module: 'library' })
        }
      })()`)
      assert.deepEqual(methods, { state, logs, mappedState: state, mappedLogs: logs })
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('.runtime-log-task small').textContent`), state.tasks[0].current)
    }
    const entry = { at: new Date().toISOString(), runtime: 'desktop', level: 'warn', module: 'metadata', event: 'fetch.retry', message: 'Electron IPC 实时日志' }
    logs.push(entry)
    state.tasks = []
    for (const win of windows) {
      win.webContents.send('runtime:log', entry)
      win.webContents.send('runtime:state', state)
      await waitFor(win, `window.fixtureEvents.length === 2 && document.querySelectorAll('.runtime-log-task').length === 0`)
      assert.deepEqual(await win.webContents.executeJavaScript(`window.fixtureEvents`), [entry, state])
      assert.equal(await win.webContents.executeJavaScript(`document.querySelectorAll('.runtime-log-entry').length`), 2)
      await win.webContents.executeJavaScript(`window.fixtureOff.forEach(off => off())`)
      win.webContents.send('runtime:log', { ...entry, message: '取消订阅后仅组件接收' })
      await waitFor(win, `document.querySelectorAll('.runtime-log-entry').length === 3`)
      assert.equal(await win.webContents.executeJavaScript(`window.fixtureEvents.length`), 2)
    }
    await waitFor(windows[0], `document.querySelector('.runtime-status-entry').textContent.includes('活动任务 0')`)
    await windows[1].webContents.executeJavaScript(`document.querySelector('[data-testid="audit-ai-trace-open"]').click()`)
    await waitFor(windows[1], `(() => { const drawer = document.querySelector('.audit-runtime-center'); if (!drawer) return false; const style = getComputedStyle(drawer); const rect = drawer.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && rect.top < innerHeight && rect.bottom > 0 })()`)
    windows[1].webContents.send('ai-trace:events', [{ seq: 1, runId: 'trace-fixture', event: 'completed', at: entry.at, run: { runId: 'trace-fixture', task: 'discovery', status: 'completed', phase: 'queue_ready', totalBooks: 2 } }])
    await waitFor(windows[1], `document.querySelector('.trace-summary b').textContent === '2'`)
    assert.equal(await windows[1].webContents.executeJavaScript(`document.querySelectorAll('.runtime-log-entry').length`), 3, 'AI trace events do not synthesize shared log entries')
    assert.deepEqual(errors, [], 'Fixture renderers have no console errors')
    fs.writeFileSync(path.join(output, 'validation.json'), JSON.stringify({ success: true, preloads: ['preload.js', 'audit-preload.js'], calls, checks: ['initial-state-and-logs', 'renderer-query-mapping', 'ipc-events-and-unsubscribe', 'runtime-drawer-and-elapsed', 'top-entry-and-count', 'audit-ai-trace-preserved'] }, null, 2))
    console.log(`STAGE4_ELECTRON_SMOKE_OK ${output}`)
  } finally {
    for (const win of windows) win.destroy()
  }
}

if (process.argv[2] === '--fixture') {
  runFixture().then(() => require('electron').app.exit(0), error => { console.error(error.stack || error); require('electron').app.exit(1) })
} else {
  supervise().catch(error => { console.error(error.stack || error); process.exitCode = 1 })
}
