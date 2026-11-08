// node test/web-runtime-logging-smoke.cjs [--web-only|--browser-only]
// Production HTTP/SQLite/Vue/SSE, followed by the actual complete npm browser command.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')

const projectRoot = path.resolve(__dirname, '..')
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const write = (root, name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value, null, 2))
const readEntries = filename => fs.readFileSync(filename, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))

const command = async (root, name, executable, args, options = {}) => {
  console.log('COMMAND ' + JSON.stringify({ executable, args }))
  const child = spawn(executable, args, { cwd: projectRoot, windowsHide: true, ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout = fs.createWriteStream(path.join(root, name + '.stdout.log'))
  const stderr = fs.createWriteStream(path.join(root, name + '.stderr.log'))
  const streamsClosed = Promise.all([once(stdout, 'close'), once(stderr, 'close')])
  child.stdout.pipe(stdout); child.stderr.pipe(stderr)
  child.stdout.on('data', chunk => process.stdout.write(chunk))
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  const [code, signal] = await once(child, 'close')
  await streamsClosed
  write(root, name + '.exit-code.json', { code, signal, pid: child.pid, executable, args })
  return code
}

const viteServer = async (root, proxy) => {
  const { createServer } = await import('vite')
  // Vite treats 0 as its default 5173; obtain an ephemeral port from the OS first.
  const reservation = require('node:net').createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const server = await createServer({ root: projectRoot, cacheDir: path.join(root, 'vite-cache'),
    server: { host: '127.0.0.1', port, strictPort: true, open: false, hmr: false, watch: null, ...(proxy ? { proxy } : {}) } })
  await server.listen()
  return server
}

const web = async root => {
  const { createServer } = require('../server/index.js')
  const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
  const { chromium } = require('playwright')
  const store = path.join(root, 'store'), library = path.join(store, 'library')
  fs.mkdirSync(library, { recursive: true })
  const Manga = prepareMangaModel(path.join(store, 'database.sqlite'))
  const Metadata = prepareMetadataModel(path.join(store, 'metadata.sqlite'))
  await Promise.all([Manga.sync(), Metadata.sync()])
  for (let i = 1; i <= 3; i++) {
    const filepath = path.join(library, 'Fixture ' + i)
    fs.mkdirSync(filepath)
    fs.copyFileSync(path.join(projectRoot, 'public/icon.png'), path.join(filepath, '01.png'))
    await Manga.create({ id: 'fixture-' + i, title: 'Runtime fixture ' + i, filepath, type: 'folder', pageCount: 1,
      mtime: fs.statSync(filepath).mtime.toISOString(), bundleSize: 0, status: 'non-tag' })
  }
  await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
  fs.writeFileSync(path.join(store, 'setting.json'), JSON.stringify({ library, metadataPath: store,
    defaultQuarantineRoot: path.join(store, 'quarantine'), language: 'zh-CN', theme: 'light', loadOnStart: false,
    autoCheckUpdates: false, proxy: '', pageSize: 12, scanConcurrency: 1 }))
  const options = { storePath: store, storageRoot: store, credentialKey: Buffer.alloc(32, 7).toString('hex'), authToken: '' }
  let service, http, vite, browser, page, release
  const validation = { success: false, checks: {}, rendererErrors: [] }
  const screenshot = async name => {
    await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      await Promise.allSettled(document.getAnimations().filter(a => a.effect.getComputedTiming().iterations !== Infinity).map(a => a.finished))
    })
    await page.screenshot({ path: path.join(root, name) })
  }
  const openHttp = async port => {
    service = createServer(options)
    await service.runtime.ready
    http = service.app.listen(port, '127.0.0.1')
    await once(http, 'listening')
    return http.address().port
  }
  const closeHttp = async () => {
    await service.close()
    http.closeAllConnections()
    await new Promise((resolve, reject) => http.close(error => error ? reject(error) : resolve()))
    service = null; http = null
  }
  try {
    const port = await openHttp(0)
    const sse = new Set()
    http.on('request', (request, response) => {
      if (request.originalUrl === '/api/v1/events') { sse.add(response); response.on('close', () => sse.delete(response)) }
    })
    vite = await viteServer(root, { '/api': { target: `http://127.0.0.1:${port}`, changeOrigin: false } })
    const origin = `http://127.0.0.1:${vite.httpServer.address().port}`
    validation.origin = origin
    browser = await chromium.launch({ headless: true, executablePath: chrome })
    page = await browser.newPage({ viewport: { width: 1400, height: 1000 } })
    page.setDefaultTimeout(20000)
    page.on('pageerror', error => validation.rendererErrors.push(error.message))
    // Observe native EventSource while retaining its real transport/reconnect behavior.
    await page.addInitScript(() => {
      const Native = window.EventSource
      window.runtimeStream = { opens: 0, errors: 0, logs: [], states: [] }
      window.EventSource = class extends Native {
        constructor(...args) {
          super(...args)
          this.addEventListener('open', () => window.runtimeStream.opens++)
          this.addEventListener('error', () => window.runtimeStream.errors++)
          this.addEventListener('runtime:log', e => window.runtimeStream.logs.push(JSON.parse(e.data)))
          this.addEventListener('runtime:state', e => window.runtimeStream.states.push(JSON.parse(e.data)))
        }
      }
    })
    await page.goto(origin)
    await page.locator('.runtime-status-entry').waitFor()
    await page.waitForFunction(() => window.runtimeStream.opens > 0)
    await page.waitForFunction(() => !document.querySelector('button[title="深度扫描"]').disabled)
    let armed = true, entered = false
    const gate = new Promise(resolve => { release = resolve })
    const originalFindAll = service.runtime.Manga.findAll.bind(service.runtime.Manga)
    service.runtime.Manga.findAll = async (...args) => {
      if (armed && args[0]?.attributes?.includes('mtime')) { armed = false; entered = true; await gate }
      return originalFindAll(...args)
    }
    await page.locator('button[title="深度扫描"]').click()
    for (let i = 0; i < 200 && !entered; i++) await delay(50)
    assert.ok(entered, 'Real scan reached the SQLite query barrier')
    await page.waitForFunction(() => document.querySelector('.runtime-status-entry').textContent.includes('1'))
    await page.locator('.runtime-status-entry').click()
    await page.locator('.runtime-log-task').waitFor()
    await page.waitForFunction(() => [...document.querySelectorAll('.runtime-log-entry')].some(n => n.textContent.includes('scan.start')))
    validation.checks.active = await page.evaluate(() => ({ state: window.runtimeStream.states.at(-1), task: document.querySelector('.runtime-log-task').innerText }))
    assert.equal(validation.checks.active.state.tasks[0].task, 'scan')
    await screenshot('web-active.png')
    const opens = await page.evaluate(() => window.runtimeStream.opens)
    assert.equal(sse.size, 1)
    for (const response of sse) response.end()
    await page.waitForFunction(count => window.runtimeStream.opens > count && window.runtimeStream.errors > 0, opens)
    await page.waitForFunction(() => window.runtimeStream.logs.filter(e => e.type === 'snapshot').length >= 2)
    const reconnected = await page.evaluate(() => ({ ...window.runtimeStream, displayedStarts: [...document.querySelectorAll('.runtime-log-entry')].filter(n => n.textContent.includes('scan.start')).length }))
    assert.equal(reconnected.states.at(-1).tasks[0].operationId, validation.checks.active.state.tasks[0].operationId)
    assert.equal(reconnected.displayedStarts, 1)
    validation.checks.reconnect = reconnected
    release()
    await page.waitForFunction(() => document.querySelector('.runtime-status-entry').textContent.includes('0') && [...document.querySelectorAll('.runtime-log-entry')].some(n => n.textContent.includes('scan.finish')))
    const logs = await service.runtime.appLogger.getRecent(400)
    const scan = logs.filter(e => e.module === 'library' && e.event.startsWith('scan.'))
    assert.deepEqual(scan.map(e => e.event), ['scan.start', 'scan.discovered', 'scan.progress', 'scan.progress', 'scan.progress', 'scan.finish'])
    assert.equal(scan.at(-1).details.completed, 3)
    assert.equal(scan.at(-1).details.failed, 0)
    assert.equal(await service.runtime.Manga.count(), 3)
    for (const event of ['scan.start', 'scan.progress', 'scan.finish']) {
      assert.ok(await page.locator('.runtime-log-entry').filter({ hasText: event }).count(), event + ' displayed')
    }
    validation.checks.scan = scan
    await screenshot('web-completed.png')
    await page.reload()
    await page.locator('.runtime-status-entry').click()
    await page.waitForFunction(() => [...document.querySelectorAll('.runtime-log-entry')].some(n => n.textContent.includes('scan.finish')))
    assert.equal(await page.locator('.runtime-log-entry').filter({ hasText: 'scan.start' }).count(), 1)
    assert.equal(await page.locator('.runtime-log-entry').filter({ hasText: 'scan.progress' }).count(), 3)
    validation.checks.refresh = true
    const error = await page.evaluate(async () => {
      const { createWebRuntime } = await import('/src/runtime/web.js')
      try { await createWebRuntime().library.operation('stage5-unavailable', []) }
      catch (error) { return { code: error.code, status: error.status } }
    })
    assert.equal(error.code, 'UNKNOWN_LIBRARY_OPERATION')
    assert.equal(error.status, 404)
    await page.waitForFunction(code => [...document.querySelectorAll('.runtime-log-entry')].some(n => n.textContent.includes(code)), error.code)
    await service.runtime.appLogger.getRecent(400)
    const fileError = readEntries(path.join(store, 'logs/web.jsonl')).find(e => e.event === 'request.failed' && e.details.errorCode === error.code)
    assert.ok(fileError)
    validation.checks.httpFailure = { error, fileError, ui: await page.locator('.runtime-log-entry').filter({ hasText: error.code }).innerText() }
    await screenshot('web-http-failure.png')
    const routes = service.app._router.stack.flatMap(layer => layer.handle.stack || []).filter(layer => layer.route).map(layer => layer.route.path)
    assert.ok(!routes.some(route => route === '/audit/logs' || route.startsWith('/library/tasks')))
    for (const endpoint of ['/audit/logs', '/library/tasks/scan', '/library/tasks/fixture-id']) {
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1${endpoint}`)).status, 404)
    }
    validation.checks.legacyRoutesAbsent = routes
    await page.close(); page = null
    await closeHttp()
    await openHttp(port)
    page = await browser.newPage({ viewport: { width: 1400, height: 1000 } })
    await page.goto(origin)
    await page.locator('.runtime-status-entry').click()
    await page.waitForFunction(() => [...document.querySelectorAll('.runtime-log-entry')].some(n => n.textContent.includes('scan.finish')))
    const history = await service.runtime.appLogger.getRecent(400)
    assert.deepEqual(history.filter(e => e.operationId === scan[0].operationId), scan)
    assert.equal(service.runtime.taskRegistry.snapshot().tasks.length, 0)
    assert.equal(history.filter(e => e.module === 'runtime' && e.event === 'start').length, 2)
    validation.checks.restartHistory = true
    await screenshot('web-restarted.png')
    assert.deepEqual(validation.rendererErrors, [])
    assert.equal(fs.existsSync(path.join(store, 'logs/desktop.jsonl')), false)
    validation.success = true
  } catch (error) {
    validation.error = error.stack
    if (page) await page.screenshot({ path: path.join(root, 'web-failed.png') }).catch(() => {})
    throw error
  } finally {
    release?.()
    if (browser) await browser.close()
    if (vite) await vite.close()
    if (service) await closeHttp()
    write(root, 'web-validation.json', validation)
  }
}

const browserSuite = async root => {
  const vite = await viteServer(root)
  try {
    const origin = `http://127.0.0.1:${vite.httpServer.address().port}`
    const npmCli = 'D:/Study/nodejs/node_modules/npm/bin/npm-cli.js'
    const args = [npmCli, 'run', 'test:browser', '--', '--executable-path', chrome, '--base-url', origin, '--output', path.join(root, 'browser')]
    const code = await command(root, 'npm-browser', process.execPath, args)
    assert.equal(code, 0, 'Complete npm run test:browser command')
  } finally { await vite.close() }
}

const main = async () => {
  assert.ok(!fs.existsSync(path.join(projectRoot, 'data')) && !fs.existsSync(path.join(projectRoot, 'portable')), 'Non-portable checkout required')
  if (process.argv[2] !== '--child') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emm-stage5-web-'))
    console.log('STAGE5_WEB_OUTPUT ' + root)
    process.exitCode = await command(root, 'web-runtime', process.execPath, [__filename, '--child', root, process.argv[2] || 'all'])
    return
  }
  const root = process.argv[3], mode = process.argv[4]
  const results = {}
  if (mode !== '--browser-only') {
    try { await web(root); results.web = 'passed' } catch (error) { results.web = error.stack; console.error(error) }
  }
  if (mode !== '--web-only') {
    try { await browserSuite(root); results.browser = 'passed' } catch (error) { results.browser = error.stack; console.error(error) }
  }
  write(root, 'validation.json', results)
  process.exitCode = Object.values(results).every(value => value === 'passed') ? 0 : 1
}

main().catch(error => { console.error(error.stack); process.exitCode = 1 })
