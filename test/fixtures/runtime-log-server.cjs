const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { EventEmitter } = require('node:events')
const { AsyncLocalStorage } = require('node:async_hooks')
const { createAppLogger } = require('../../modules/app_logger.js')
const { createTaskRegistry } = require('../../modules/task_registry.js')
const { createServer } = require('../../server/index.js')

// Real logger + HTTP/SSE transport; no application database or user settings.
exports.createRuntimeLogServer = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-runtime-log-fixture-'))
  const events = new EventEmitter()
  const appLogger = createAppLogger({ storePath: root, runtime: 'web', now: () => Date.parse('2026-11-07T00:00:00Z') })
  const taskRegistry = createTaskRegistry()
  const context = new AsyncLocalStorage()
  const gates = new Map()
  const getRecent = appLogger.getRecent
  appLogger.getRecent = async (...args) => {
    const route = context.getStore()
    const gate = gates.get(route)
    if (gate) gates.delete(route)
    const entries = await getRecent(...args)
    if (gate) { gate.started(); await gate.wait }
    return entries
  }
  appLogger.onEntry(entry => events.emit('runtime:log', entry))
  taskRegistry.onChange(state => events.emit('runtime:state', state))
  const workspace = { activeTask: null, channels: { anomaly: { status: 'idle' }, dedupe: { status: 'idle' } }, lock: { locked: false } }
  const instance = createServer({ authToken: '', staticRoot: path.join(root, 'missing-dist'), runtime: {
    ready: Promise.resolve(), initialized: true, events, appLogger, taskRegistry,
    service: { getWorkspaceState: () => workspace }, ai: { getState: () => ({ status: 'idle' }) },
    close: () => appLogger.close()
  } })
  const connections = new Set()
  const server = http.createServer((request, response) => {
    const route = new URL(request.url, 'http://fixture').pathname
    if (route === '/api/v1/events') {
      connections.add(response)
      response.once('close', () => connections.delete(response))
      const flushHeaders = response.flushHeaders.bind(response)
      response.flushHeaders = () => { flushHeaders(); response.write('retry: 25\n\n') }
    }
    context.run(route, () => instance.app(request, response))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    root, appLogger, taskRegistry, workspace,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    disconnect: () => { for (const response of connections) response.end() },
    holdNextRead: route => {
      let started, release
      const startedPromise = new Promise(resolve => { started = resolve })
      const wait = new Promise(resolve => { release = resolve })
      gates.set(`/api/v1/${route}`, { started, wait })
      return { started: startedPromise, release }
    },
    close: async () => {
      await instance.close()
      await new Promise(resolve => server.close(resolve))
      await fs.rm(root, { recursive: true, force: true })
    }
  }
}
