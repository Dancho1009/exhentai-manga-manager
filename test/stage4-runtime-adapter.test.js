const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const vm = require('node:vm')

const loadModule = async file => import(`data:text/javascript;base64,${Buffer.from(await fs.readFile(file, 'utf8')).toString('base64')}`)

test('web runtime exposes only the shared runtime log and state adapter methods', async () => {
  const { createWebRuntime } = await loadModule(require.resolve('../src/runtime/web.js'))
  const requests = []
  const api = createWebRuntime({
    fetchImpl: async url => { requests.push(url); return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) } },
    EventSourceImpl: class {},
    browser: { crypto: globalThis.crypto, prompt: null }
  })

  assert.equal(typeof api.getRuntimeState, 'function')
  assert.equal(typeof api.getRuntimeLogs, 'function')
  assert.equal(typeof api.onRuntimeState, 'function')
  assert.equal(typeof api.onRuntimeLog, 'function')
  assert.equal('getLogs' in api, false)
  assert.equal('onLog' in api, false)
  await api.getRuntimeLogs(20, { module: 'audit', level: 'error' })
  const query = new URL(requests[0], 'http://fixture.test').searchParams
  assert.equal(query.get('limit'), '20')
  assert.equal(query.get('module'), 'audit')
  assert.equal(query.get('level'), 'error')
})

test('desktop runtime exposes the same shared runtime log and state adapter methods', async () => {
  const { createDesktopRuntime } = await loadModule(require.resolve('../src/runtime/desktop.js'))
  const state = { tasks: [] }
  const logs = []
  const source = {
    getRuntimeState: async () => state,
    getRuntimeLogs: async () => logs,
    cancelRuntimeTask: async () => ({ status: 'not-found' }),
    onRuntimeState: listener => { listener(state); return () => {} },
    onRuntimeLog: listener => { listener({ event: 'test' }); return () => {} },
    library: {}
  }
  const api = createDesktopRuntime(source)

  assert.deepEqual(await api.getRuntimeState(), state)
  assert.deepEqual(await api.getRuntimeLogs(), logs)
  assert.equal(typeof api.onRuntimeState, 'function')
  assert.equal(typeof api.onRuntimeLog, 'function')
  assert.equal('getLogs' in api, false)
  assert.equal('onLog' in api, false)
})

for (const host of ['desktop', 'web']) {
  test(`${host} renderer exposes runtime methods and maps queries/events with unsubscribe`, async () => {
    const { createRendererBridge } = await loadModule(require.resolve('../src/runtime/renderer.js'))
    const state = { tasks: [{ operationId: 'scan-1', status: 'running' }] }
    const entry = { at: '2026-11-06T23:10:01Z', module: 'library', event: 'scan.start', message: '扫描' }
    const calls = []
    const listeners = new Map()
    const api = {
      getRuntimeState: async () => state,
      getRuntimeLogs: async (...args) => { calls.push(args); return [entry] },
      onRuntimeState: listener => { listeners.set('runtime:state', listener); return () => listeners.delete('runtime:state') },
      onRuntimeLog: listener => { listeners.set('runtime:log', listener); return () => listeners.delete('runtime:log') },
      library: {}
    }
    const bridge = createRendererBridge({
      runtime: { runtime: host, ...api },
      browser: { location: { search: '' } }
    })
    assert.equal(typeof bridge.getRuntimeState, 'function')
    assert.equal(typeof bridge.getRuntimeLogs, 'function')
    assert.equal(typeof bridge.onRuntimeState, 'function')
    assert.equal(typeof bridge.onRuntimeLog, 'function')
    assert.strictEqual(await bridge.getRuntimeState(), state)
    assert.strictEqual((await bridge.getRuntimeLogs(400, { module: 'library' }))[0], entry)
    assert.strictEqual(await bridge.ipcRenderer.invoke('runtime:get-state'), state)
    assert.strictEqual((await bridge.ipcRenderer.invoke('runtime:get-logs', 20, { module: 'audit' }))[0], entry)
    assert.deepEqual(calls, [[400, { module: 'library' }], [20, { module: 'audit' }]])
    for (const [channel, payload] of [['runtime:state', state], ['runtime:log', entry]]) {
      let received
      const off = bridge.ipcRenderer.on(channel, (event, value) => { received = value })
      listeners.get(channel)(payload)
      assert.strictEqual(received, payload)
      off()
      assert.equal(listeners.has(channel), false)
    }
    let received
    const off = bridge.onRuntimeLog(value => { received = value })
    listeners.get('runtime:log')(entry)
    assert.strictEqual(received, entry)
    off()
    assert.equal(listeners.size, 0)
  })
}

test('desktop metadata batch preserves arguments through preload and renderer', async () => {
  const exposed = {}
  const calls = []
  const ipcRenderer = { invoke: async (channel, ...args) => { calls.push([channel, ...args]); return { ok: true } } }
  vm.runInNewContext(await fs.readFile(require.resolve('../preload.js'), 'utf8'), {
    require: name => {
      assert.equal(name, 'electron')
      return { contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api } }, ipcRenderer, webFrame: {} }
    }
  })
  const { createDesktopRuntime } = await loadModule(require.resolve('../src/runtime/desktop.js'))
  const { createRendererBridge } = await loadModule(require.resolve('../src/runtime/renderer.js'))
  const runtime = createDesktopRuntime(exposed.appApi)
  const bridge = createRendererBridge({ runtime, browser: { appApi: exposed.appApi } })
  const requests = [{ bookId: 'book-1', provider: 'ehentai' }]
  const options = { operationId: 'metadata-batch-1', gap: 250 }

  await runtime.library.operation('metadata-refresh-batch', [requests, options])
  await bridge.ipcRenderer.invoke('metadata-refresh-batch', requests, options)
  const fallback = createDesktopRuntime({ ipcRenderer, cancelRuntimeTask: async () => ({ status: 'not-found' }) })
  await fallback.library.operation('metadata-refresh-batch', [requests, options])
  assert.deepEqual(calls, [
    ['metadata-refresh-batch', requests, options],
    ['metadata-refresh-batch', requests, options],
    ['metadata-refresh-batch', requests, options]
  ])
})

test('real preload and desktop fallback expose menu actions separately from runtime state', async () => {
  const exposed = {}, listeners = new Map(), calls = []
  const ipcRenderer = {
    on: (channel, listener) => { listeners.set(channel, listener) },
    removeListener: channel => { listeners.delete(channel) },
    invoke: async (channel, ...args) => { calls.push([channel, ...args]); return true }
  }
  vm.runInNewContext(await fs.readFile(require.resolve('../preload.js'), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api } }, ipcRenderer, webFrame: {} })
  })
  const { createDesktopRuntime } = await loadModule(require.resolve('../src/runtime/desktop.js'))
  const { createRendererBridge } = await loadModule(require.resolve('../src/runtime/renderer.js'))
  for (const source of [exposed.appApi, { ipcRenderer }]) {
    const runtime = createDesktopRuntime({ ...source, cancelRuntimeTask: async () => ({ status: 'not-found' }) })
    assert.equal('onProgress' in runtime.library, false)
    const bridge = createRendererBridge({ runtime, browser: { appApi: source.library ? source : undefined } })
    const actions = [], states = []
    const offAction = bridge.ipcRenderer.on('send-action', (_event, value) => actions.push(value))
    const offState = runtime.onRuntimeState(value => states.push(value))
    for (const action of ['setting', 'about', 'accelerator', 'tag-fail-non-tag-book']) listeners.get('send-action')({}, { action })
    const state = { tasks: [{ operationId: 'import', module: 'library', task: 'import', status: 'running', completed: 2, total: 5 }] }
    listeners.get('runtime:state')({}, state)
    listeners.get('runtime:state')({}, { tasks: [] })
    assert.deepEqual(actions, ['setting', 'about', 'accelerator', 'tag-fail-non-tag-book'].map(action => ({ action })))
    assert.deepEqual(states, [state, { tasks: [] }])
    await runtime.setProgressBar(0.4)
    assert.equal(actions.length, 4)
    offAction()
    offState()
    assert.equal(listeners.size, 0)
  }
  assert.deepEqual(calls, [['set-progress-bar', 0.4], ['set-progress-bar', 0.4]])
})

test('web adapter exposes domain actions without a runtime progress alias', async () => {
  const { createWebRuntime } = await loadModule(require.resolve('../src/runtime/web.js'))
  const api = createWebRuntime({ browser: { prompt: null } })
  assert.equal('onProgress' in api.library, false)
  const off = api.library.onAction(() => assert.fail('Web has no native menu broadcasts'))
  off()
})

test('renderer bridge exposes runtime task cancellation', async () => {
  const { createRendererBridge } = await loadModule(require.resolve('../src/runtime/renderer.js'))
  const calls = []
  const runtime = {
    runtime: 'web',
    cancelRuntimeTask: async operationId => { calls.push(operationId); return { status: 'cancelling' } },
    getRuntimeState: async () => ({ tasks: [] }),
    getRuntimeLogs: async () => [],
    onRuntimeState: () => () => {},
    onRuntimeLog: () => () => {},
    library: {}
  }
  const bridge = createRendererBridge({ runtime, browser: { location: { search: '' } } })
  assert.deepEqual(await bridge.ipcRenderer.invoke('runtime:cancel-task', 'scan-1'), { status: 'cancelling' })
  assert.deepEqual(calls, ['scan-1'])
})
