const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { createAppLogger } = require('../modules/app_logger.js')
const { createTaskRegistry } = require('../modules/task_registry.js')
const { LibraryTaskCoordinator } = require('../modules/audit/task_coordinator.js')
const { safeSend } = require('../modules/electron_window_messenger.js')
const { prepareTemplate } = require('../modules/prepare_menu.js')

const indexPath = path.resolve(__dirname, '../index.js')
const source = fs.readFileSync(indexPath, 'utf8').replace(/\r\n/g, '\n')
const section = (start, end) => {
  const first = source.indexOf(start)
  const last = source.indexOf(end, first)
  assert.ok(first >= 0 && last > first, `Missing source boundary: ${start}`)
  return source.slice(first, last)
}

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

// Execute the real desktop IPC, copy/index helpers and worker aggregation.
// Native DB handles, Worker transport, picker and app exit are I/O fixtures;
// no Electron app root or real database is opened.
const desktopImport = async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-desktop-import-'))
  const storePath = path.join(root, 'state')
  const tempPath = path.join(root, 'tmp')
  await fs.promises.mkdir(storePath)
  await fs.promises.mkdir(tempPath)
  const collectionListPath = path.join(root, 'collectionList.json')
  const metadataSqlitePath = path.join(root, 'metadata.sqlite')
  const sqlitePath = path.join(root, 'api-dump.sqlite')
  await fs.promises.writeFile(collectionListPath, '["fixture-collection"]')
  await fs.promises.writeFile(metadataSqlitePath, 'metadata copy fixture, not a native database')
  await fs.promises.writeFile(sqlitePath, 'worker transport fixture, not a native database')
  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  const registry = createTaskRegistry()
  const states = [], messages = [], nativeProgress = [], workers = [], saved = [], lifecycle = [], exits = [], cancelMessages = []
  registry.onChange(value => states.push(value))
  const workerEvents = new EventEmitter()
  class FixtureWorker extends EventEmitter {
    constructor(filename, { workerData }) {
      super()
      assert.equal(filename, path.resolve(__dirname, '../modules/import_sqlite_worker.js'))
      this.data = workerData
      this.terminated = false
      workers.push(this)
      workerEvents.emit('created')
    }
    postMessage(message) { cancelMessages.push({ worker: this, message }) }
    exit(code = 0) { this.emit('exit', code) }
    async terminate() {
      this.terminated = true
      queueMicrotask(() => this.emit('exit', 1))
    }
  }
  const control = { onIndex: null }
  const metadata = { sequelize: { close: async () => { lifecycle.push('metadata.close') } } }
  const storage = { saveBook: async value => { saved.push(value) } }
  const picker = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
  const mainWindow = {
    isDestroyed: () => false,
    setProgressBar: value => nativeProgress.push(value),
    webContents: { send: (channel, value) => messages.push({ channel, value }) }
  }
  const coordinator = new LibraryTaskCoordinator()
  const handlers = new Map()
  const pending = new Set()
  const script = [
    section('const prepareImportSqliteCopy =', 'const wait ='),
    section('const rmWithRetry =', 'const cleanupScanTempFolder ='),
    section('const splitImportBooks =', 'const clearFolder ='),
    section("ipcMain.handle('import-database'", '// audit workbench')
  ].join('\n')
  vm.runInNewContext(script, {
    __dirname: path.dirname(indexPath), Error, fs, path,
    _: require('lodash'), nanoid: require('nanoid').nanoid,
    Worker: FixtureWorker, taskRegistry: registry, appLogger: logger,
    STORE_PATH: storePath, TEMP_PATH: tempPath,
    metadataSqliteFile: path.join(storePath, 'metadata.sqlite'), Metadata: metadata,
    libraryTaskCoordinator: coordinator, desktopLibrary: storage,
    desktopRuntime: { paths: { sevenZipPath: path.join(root, 'fixture-7z') } },
    setting: { matchConcurrency: 2 }, normalizeMatchConcurrency: value => value,
    sqlite3: { Database: class {} },
    open: async ({ filename }) => {
      assert.ok(path.resolve(filename).startsWith(root + path.sep))
      return { exec: async () => control.onIndex?.(), close: async () => {} }
    },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    mainWindow, safeSend, isWindowAvailable: value => value && !value.isDestroyed(),
    sendMessageToWebContents: value => messages.push({ channel: 'message', value }),
    normalRelaunchArgs: argv => argv,
    bookDetailService: { invalidateTagCatalog: () => lifecycle.push('invalidate') },
    notifyLibraryChanged: () => lifecycle.push('library.changed'),
    dialog: picker,
    app: {
      relaunch: () => lifecycle.push('relaunch'),
      exit: code => {
        lifecycle.push('exit')
        const logPath = path.join(storePath, 'logs', 'desktop.jsonl')
        exits.push({ code, tasks: registry.snapshot().tasks, log: fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '' })
      }
    },
    console: { log: () => {} }, process: { argv: [] }, wait: ms => new Promise(resolve => setTimeout(resolve, ms))
  }, { filename: indexPath })
  t.after(async () => {
    for (const worker of workers) worker.emit('message', { type: 'error', error: 'Fixture cleanup' })
    await Promise.allSettled([...pending])
    await logger.close()
    assert.equal(path.dirname(root), os.tmpdir())
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  return {
    root, storePath, tempPath, logger, registry, states, messages, nativeProgress, workers, saved, lifecycle, exits, cancelMessages, control,
    metadata, storage, picker, coordinator, sqlitePath, arg: { collectionListPath, metadataSqlitePath },
    invoke: (name, ...args) => {
      const running = handlers.get(name)({ sender: mainWindow.webContents }, ...args)
      pending.add(running)
      running.then(() => pending.delete(running), () => pending.delete(running))
      return running
    },
    waitForWorkers: count => workers.length >= count ? Promise.resolve() : new Promise(resolve => {
      const check = () => { if (workers.length >= count) { workerEvents.removeListener('created', check); resolve() } }
      workerEvents.on('created', check)
    }),
    logs: () => logger.getRecent(100, { module: 'library' })
  }
}

test('native progress updates the OS without send-progress IPC while menu actions remain available', async () => {
  const nativeProgress = [], messages = []
  const win = {
    isDestroyed: () => false,
    setProgressBar: progress => nativeProgress.push(progress),
    webContents: { send: (channel, value) => messages.push({ channel, value }) }
  }
  const update = vm.runInNewContext(section('const setProgressBar =', 'const clearFolder =') + '\nsetProgressBar', {
    mainWindow: win, safeSend, isWindowAvailable: value => value && !value.isDestroyed()
  }, { filename: indexPath })

  for (const value of [0, 0.25, 1, -1]) update(value)
  assert.deepEqual(nativeProgress, [0, 0.25, 1, -1])
  assert.deepEqual(messages, [], 'Native progress must not publish a parallel renderer progress stream')
  for (const menu of prepareTemplate(win)) {
    for (const item of menu.submenu) if (item.click) await item.click()
  }
  assert.deepEqual(messages.map(message => [message.channel, message.value.action]), [
    ['send-action', 'setting'], ['send-action', 'tag-fail-non-tag-book'],
    ['send-action', 'about'], ['send-action', 'accelerator']
  ])
})

test('desktop database import reports actual copy stages, removes its task and flushes logs before exit', { timeout: 5000 }, async t => {
  const closing = deferred(), continueClose = deferred(), flushing = deferred(), continueFlush = deferred()
  let running
  t.after(async () => { continueClose.resolve(); continueFlush.resolve(); await running })
  const fixture = await desktopImport(t)
  fixture.metadata.sequelize.close = async () => {
    fixture.lifecycle.push('metadata.close')
    closing.resolve()
    await continueClose.promise
  }
  const copies = []
  const copyFile = fs.promises.copyFile, appendFile = fs.promises.appendFile
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    copies.push({ source: args[0], target: args[1], task: fixture.registry.snapshot().tasks[0] })
    return copyFile(...args)
  })
  t.mock.method(fs.promises, 'appendFile', async (...args) => {
    if (String(args[1]).includes('"event":"import.finish"')) {
      flushing.resolve()
      await continueFlush.promise
    }
    return appendFile(...args)
  })

  running = fixture.invoke('import-database', fixture.arg)
  await closing.promise
  const initial = fixture.registry.snapshot().tasks[0]
  assert.ok(initial, 'The real import boundary must register an active runtime task')
  assert.equal(initial.task, 'import-database')
  assert.equal(initial.phase, 'closing-metadata')
  assert.equal(initial.total, 2)
  assert.equal(initial.completed, 0)
  continueClose.resolve()
  await flushing.promise
  assert.deepEqual(copies.map(item => [item.task.phase, item.task.completed, item.task.total]), [
    ['copying-collections', 0, 2], ['copying-metadata', 1, 2]
  ])
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual(fixture.exits, [], 'The app must wait until its terminal import log is persisted')
  continueFlush.resolve()
  assert.equal(await running, undefined)
  assert.deepEqual(fixture.lifecycle, ['metadata.close', 'relaunch', 'exit'])
  assert.equal(fixture.exits[0].code, 0)
  assert.deepEqual(fixture.exits[0].tasks, [])
  const persisted = fixture.exits[0].log.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(persisted.map(entry => entry.event), ['import.start', 'import.finish'])
  assert.equal(persisted[1].operationId, initial.operationId)
  assert.equal(persisted[1].details.completed, 2)
  assert.equal(persisted[1].details.total, 2)
  assert.equal(await fs.promises.readFile(path.join(fixture.storePath, 'collectionList.json'), 'utf8'), '["fixture-collection"]')
  assert.equal(await fs.promises.readFile(path.join(fixture.storePath, 'metadata.sqlite'), 'utf8'), 'metadata copy fixture, not a native database')
})

test('desktop database import removes its task on copy failure and preserves rejection without relaunch', async t => {
  const fixture = await desktopImport(t)
  const copyFile = fs.promises.copyFile
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    if (args[0] === fixture.arg.metadataSqlitePath) throw Object.assign(new Error('fixture copy failed'), { code: 'ENOSPC' })
    return copyFile(...args)
  })

  await assert.rejects(fixture.invoke('import-database', fixture.arg), { code: 'ENOSPC' })
  const logs = await fixture.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['import.start', 'import.failed'])
  assert.equal(logs[1].level, 'error')
  assert.equal(logs[1].details.errorCode, 'ENOSPC')
  assert.equal(logs[1].operationId, logs[0].operationId)
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.equal(fixture.states[0].tasks[0].task, 'import-database')
  assert.deepEqual(fixture.states.at(-1).tasks, [])
  assert.deepEqual(fixture.lifecycle, ['metadata.close'])
  assert.deepEqual(fixture.exits, [])
  assert.equal(fixture.coordinator.getState().mutationCount, 0)
})

test('desktop SQLite import aggregates real worker counts and stays active until serialized saves and cleanup finish', { timeout: 5000 }, async t => {
  const saving = deferred(), continueSave = deferred()
  t.after(() => continueSave.resolve())
  const fixture = await desktopImport(t)
  const books = [
    { id: 'a', status: 'non-tag' }, { id: 'b', status: 'non-tag' },
    { id: 'c', status: 'non-tag' }, { id: 'd', status: 'non-tag' },
    { id: 'tagged', status: 'tagged' }
  ]
  fixture.storage.saveBook = async value => {
    fixture.saved.push(value)
    if (value.id === 'a') { saving.resolve(); await continueSave.promise }
  }
  let cleanupTask
  const rm = fs.promises.rm
  t.mock.method(fs.promises, 'rm', async (target, ...args) => {
    if (path.dirname(target) === fixture.tempPath) cleanupTask = fixture.registry.snapshot().tasks[0]
    return rm(target, ...args)
  })

  const running = fixture.invoke('import-sqlite', books, fixture.sqlitePath)
  await fixture.waitForWorkers(2)
  const initial = fixture.registry.snapshot().tasks[0]
  assert.ok(initial, 'The real SQLite worker boundary must register an active runtime task')
  assert.equal(initial.task, 'import-sqlite')
  assert.equal(initial.module, 'library')
  assert.equal(initial.total, 4, 'Already tagged books are excluded from actual worker totals')
  assert.equal(initial.phase, 'matching')
  assert.deepEqual(fixture.workers.map(worker => Array.from(worker.data.bookList, book => book.id)), [['a', 'c'], ['b', 'd']])

  fixture.states.length = 0
  fixture.workers[0].emit('message', { type: 'progress', workerId: 0, completedCount: 1 })
  fixture.workers[1].emit('message', { type: 'progress', workerId: 1, completedCount: 1 })
  fixture.workers[0].emit('message', { type: 'progress', workerId: 0, completedCount: 2 })
  assert.equal(fixture.registry.snapshot().tasks[0].completed, 3, 'Runtime snapshot must retain counts even when native OS updates are throttled')
  assert.equal(fixture.states.length, 0, 'Worker messages must not broadcast progress individually')
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(fixture.states.length, 1)
  assert.equal(fixture.states[0].tasks[0].completed, 3)

  fixture.workers[0].emit('message', { type: 'matched', bookId: 'a', metadata: { title: 'Imported A' } })
  fixture.workers[1].emit('message', { type: 'matched', bookId: 'b', metadata: { title: 'Imported B' } })
  fixture.workers[0].emit('message', { type: 'done', workerId: 0, status: 'completed', matchedCount: 1, completedCount: 2 })
  fixture.workers[1].emit('message', { type: 'done', workerId: 1, status: 'completed', matchedCount: 1, completedCount: 2 })
  await saving.promise
  assert.equal(fixture.registry.snapshot().tasks[0].phase, 'saving')
  assert.equal(fixture.registry.snapshot().tasks[0].completed, 4)
  assert.deepEqual(fixture.registry.requestCancel(initial.operationId), { status: 'not-cancellable' })
  assert.deepEqual(fixture.saved.map(book => book.id), ['a'], 'Second save must wait for the original serialized save queue')
  assert.deepEqual((await fixture.logs()).map(entry => entry.event), ['import.start'])
  continueSave.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(fixture.registry.snapshot().tasks[0].phase, 'saving', 'A done message does not finish the task before Worker exit')
  assert.equal(cleanupTask, undefined, 'Temporary SQLite copy remains until Worker exit')
  fixture.workers.forEach(worker => worker.exit())

  const result = await running
  assert.equal(result.status, 'completed')
  assert.equal(result.bookList, books)
  assert.equal(result.matchedCount, 2)
  assert.equal(result.completedCount, 4)
  assert.equal(result.total, 4)
  assert.deepEqual(fixture.saved.map(book => book.id), ['a', 'b'])
  assert.equal(books[0].title, 'Imported A')
  assert.equal(books[1].status, 'tagged')
  assert.equal(cleanupTask.operationId, initial.operationId, 'Task remains active through original temporary-copy cleanup')
  assert.deepEqual(await fs.promises.readdir(fixture.tempPath), [])
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  const logs = await fixture.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['import.start', 'import.finish'])
  assert.ok(logs.every(entry => entry.operationId === initial.operationId && entry.taskType === 'import-sqlite'))
  assert.equal(logs[1].details.completed, 4)
  assert.equal(logs[1].details.total, 4)
  assert.equal(logs[1].details.matchedCount, 2)
  assert.deepEqual(fixture.lifecycle, ['invalidate', 'library.changed'])
  assert.equal(fixture.nativeProgress.at(-1), -1)
  assert.ok(fixture.nativeProgress.includes(1))
  assert.deepEqual(fixture.messages, [])
  assert.equal(fixture.coordinator.getState().mutationCount, 0)
})

test('desktop SQLite import keeps saved matches and stops workers after the current book', { timeout: 5000 }, async t => {
  const fixture = await desktopImport(t)
  const books = [{ id: 'a', status: 'non-tag' }, { id: 'b', status: 'non-tag' }]
  const running = fixture.invoke('import-sqlite', books, fixture.sqlitePath)
  await fixture.waitForWorkers(2)
  const initial = fixture.registry.snapshot().tasks[0]
  assert.ok(initial)
  assert.deepEqual(fixture.registry.requestCancel(initial.operationId), { status: 'cancelling' })
  assert.deepEqual(fixture.cancelMessages.map(item => JSON.stringify(item.message)), ['{"type":"cancel"}', '{"type":"cancel"}'])
  fixture.workers[0].emit('message', { type: 'matched', bookId: 'a', metadata: { title: 'Imported A' } })
  fixture.workers[0].emit('message', { type: 'done', workerId: 0, status: 'cancelled', matchedCount: 1, completedCount: 1 })
  fixture.workers[1].emit('message', { type: 'done', workerId: 1, status: 'cancelled', matchedCount: 0, completedCount: 0 })
  fixture.workers.forEach(worker => worker.exit())

  const result = await running

  assert.equal(result.status, 'cancelled')
  assert.equal(result.completedCount, 1)
  assert.equal(result.total, 2)
  assert.equal(result.matchedCount, 1)
  assert.equal(result.bookList, books)
  assert.equal(books[0].title, 'Imported A')
  assert.deepEqual(await fs.promises.readdir(fixture.tempPath), [])
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual((await fixture.logs()).map(entry => entry.event), ['import.start', 'import.cancelled'])
  assert.deepEqual(fixture.lifecycle, ['invalidate', 'library.changed'])
})

test('desktop SQLite import reports cancellation requested during temporary copy', async t => {
  const fixture = await desktopImport(t)
  const copyFile = fs.promises.copyFile
  let cancelResult
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    if (args[0] === fixture.sqlitePath) {
      const operation = fixture.registry.snapshot().tasks[0]
      assert.ok(operation)
      cancelResult = fixture.registry.requestCancel(operation.operationId)
    }
    return copyFile(...args)
  })

  const result = await fixture.invoke('import-sqlite', [{ id: 'a', status: 'non-tag' }], fixture.sqlitePath)

  assert.deepEqual(cancelResult, { status: 'cancelling' })
  assert.equal(result.status, 'cancelled')
  assert.equal(result.completedCount, 0)
  assert.equal(result.total, 1)
  assert.deepEqual(fixture.workers, [])
  assert.deepEqual(await fs.promises.readdir(fixture.tempPath), [])
  assert.deepEqual((await fixture.logs()).map(entry => entry.event), ['import.start', 'import.cancelled'])
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual(fixture.lifecycle, ['invalidate', 'library.changed'])
})

test('desktop SQLite import reports cancellation requested during temporary index creation', async t => {
  const fixture = await desktopImport(t)
  let cancelResult
  fixture.control.onIndex = () => {
    const operation = fixture.registry.snapshot().tasks[0]
    assert.ok(operation)
    cancelResult = fixture.registry.requestCancel(operation.operationId)
  }

  const result = await fixture.invoke('import-sqlite', [{ id: 'a', status: 'non-tag' }], fixture.sqlitePath)

  assert.deepEqual(cancelResult, { status: 'cancelling' })
  assert.equal(result.status, 'cancelled')
  assert.equal(result.completedCount, 0)
  assert.equal(result.total, 1)
  assert.deepEqual(fixture.workers, [])
  assert.deepEqual(await fs.promises.readdir(fixture.tempPath), [])
  assert.deepEqual((await fixture.logs()).map(entry => entry.event), ['import.start', 'import.cancelled'])
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual(fixture.lifecycle, ['invalidate', 'library.changed'])
})

test('desktop SQLite import logs worker failure, removes its task and preserves error result and cleanup', { timeout: 5000 }, async t => {
  const fixture = await desktopImport(t)
  const running = fixture.invoke('import-sqlite', [{ id: 'a', status: 'non-tag' }], fixture.sqlitePath)
  await fixture.waitForWorkers(1)
  fixture.workers[0].emit('message', { type: 'error', error: 'fixture worker failed' })
  const result = await running
  assert.equal(result.status, 'failed')
  assert.equal(result.error, 'fixture worker failed')
  const logs = await fixture.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['import.start', 'import.failed'])
  assert.equal(logs[1].level, 'error')
  assert.equal(logs[1].operationId, logs[0].operationId)
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual(fixture.states.at(-1).tasks, [])
  assert.ok(fixture.workers.every(worker => worker.terminated))
  assert.deepEqual(await fs.promises.readdir(fixture.tempPath), [])
  assert.deepEqual(fixture.lifecycle, [])
  assert.equal(fixture.nativeProgress.at(-1), -1)
  assert.deepEqual(fixture.messages, [{ channel: 'message', value: 'Import api_dump.sqlite failed because fixture worker failed' }])
  assert.equal(fixture.coordinator.getState().mutationCount, 0)
  assert.doesNotThrow(() => {
    fixture.workers[0].emit('message', { type: 'progress', workerId: 0, completedCount: 1 })
    fixture.workers[0].emit('message', { type: 'done', workerId: 0, status: 'completed', matchedCount: 0, completedCount: 1 })
  }, 'Already queued worker messages must not update a task removed by the failure path')
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
})

test('desktop SQLite import removes its task when a serialized metadata save fails', { timeout: 5000 }, async t => {
  const fixture = await desktopImport(t)
  fixture.storage.saveBook = async () => { throw Object.assign(new Error('fixture save failed'), { code: 'SQLITE_FULL' }) }
  const running = fixture.invoke('import-sqlite', [{ id: 'a', status: 'non-tag' }], fixture.sqlitePath)
  await fixture.waitForWorkers(1)
  fixture.workers[0].emit('message', { type: 'matched', bookId: 'a', metadata: { title: 'Fixture' } })
  fixture.workers[0].emit('message', { type: 'done', workerId: 0, status: 'completed', matchedCount: 1, completedCount: 1 })
  fixture.workers[0].exit()
  const result = await running
  assert.equal(result.status, 'failed')
  assert.equal(result.error, 'fixture save failed')
  const logs = await fixture.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['import.start', 'import.failed'])
  assert.equal(logs[1].details.errorCode, 'SQLITE_FULL')
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual(await fs.promises.readdir(fixture.tempPath), [])
  assert.deepEqual(fixture.lifecycle, [])
})

test('desktop SQLite import removes its task and logs failure before workers start when copy fails', async t => {
  const fixture = await desktopImport(t)
  const copyFile = fs.promises.copyFile
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    if (args[0] === fixture.sqlitePath) throw Object.assign(new Error('fixture source unavailable'), { code: 'ENOENT' })
    return copyFile(...args)
  })
  const result = await fixture.invoke('import-sqlite', [{ id: 'a', status: 'non-tag' }], fixture.sqlitePath)
  assert.equal(result.status, 'failed')
  assert.equal(result.error, 'fixture source unavailable')
  const logs = await fixture.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['import.start', 'import.failed'])
  assert.equal(logs[1].details.errorCode, 'ENOENT')
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual(fixture.workers, [])
})

test('desktop SQLite import completes and removes a zero-work task without copying or starting workers', async t => {
  const fixture = await desktopImport(t)
  const books = [{ id: 'tagged', status: 'tagged' }]
  const result = await fixture.invoke('import-sqlite', books, fixture.sqlitePath)
  assert.equal(result.status, 'completed')
  assert.equal(result.bookList, books)
  assert.equal(result.matchedCount, 0)
  assert.equal(result.completedCount, 0)
  assert.equal(result.total, 0)
  const logs = await fixture.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['import.start', 'import.finish'])
  assert.equal(logs[1].details.total, 0)
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual(fixture.workers, [])
  assert.deepEqual(await fs.promises.readdir(fixture.tempPath), [])
  assert.deepEqual(fixture.nativeProgress, [1, -1])
})

test('desktop SQLite import removes its task and reports failure when temporary-copy cleanup fails', { timeout: 5000 }, async t => {
  const fixture = await desktopImport(t)
  const rm = fs.promises.rm
  t.mock.method(fs.promises, 'rm', async (target, ...args) => {
    if (path.dirname(target) === fixture.tempPath) throw Object.assign(new Error('fixture cleanup failed'), { code: 'EIO' })
    return rm(target, ...args)
  })
  const running = fixture.invoke('import-sqlite', [{ id: 'a', status: 'non-tag' }], fixture.sqlitePath)
  await fixture.waitForWorkers(1)
  fixture.workers[0].emit('message', { type: 'done', workerId: 0, status: 'completed', matchedCount: 0, completedCount: 1 })
  fixture.workers[0].exit()
  const result = await running
  assert.equal(result.status, 'failed')
  assert.equal(result.error, 'fixture cleanup failed')
  const logs = await fixture.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['import.start', 'import.failed'])
  assert.equal(logs[1].details.errorCode, 'EIO')
  assert.deepEqual(fixture.registry.snapshot().tasks, [])
  assert.deepEqual(fixture.lifecycle, [])
  assert.equal(fixture.nativeProgress.at(-1), -1)
})

test('desktop SQLite picker cancellation and empty selection create no runtime task or import log', async t => {
  const fixture = await desktopImport(t)
  for (const selection of [{ canceled: true, filePaths: [] }, { canceled: false, filePaths: [] }]) {
    fixture.picker.showOpenDialog = async () => selection
    const result = await fixture.invoke('import-sqlite', [])
    assert.equal(result, null)
  }
  assert.deepEqual(fixture.states, [])
  assert.deepEqual(await fixture.logs(), [])
  assert.deepEqual(fixture.workers, [])
  assert.deepEqual(fixture.nativeProgress, [])
})
