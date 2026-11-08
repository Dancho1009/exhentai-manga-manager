const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const sharp = require('sharp')
const { createAppLogger } = require('../modules/app_logger.js')
const { getImageListByBook } = require('../fileLoader/index.js')

// Execute the native IPC handlers and their real producer/release closures,
// without loading Electron's application root, database, or production profile.
const desktopReader = async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-desktop-reader-'))
  const bookPath = path.join(root, 'book')
  await fs.promises.mkdir(bookPath)
  for (const name of ['01.png', '02.png']) {
    await sharp({ create: { width: 24, height: 32, channels: 3, background: '#905040' } }).png().toFile(path.join(bookPath, name))
  }
  const logger = createAppLogger({ storePath: root, runtime: 'desktop' })
  const sessions = new Map()
  const handlers = new Map()
  const messages = []
  const sender = Object.assign(new EventEmitter(), {
    id: 17,
    isDestroyed: () => false,
    send: (channel, value) => messages.push({ channel, value })
  })
  const filename = path.resolve(__dirname, '../index.js')
  const source = (await fs.promises.readFile(filename, 'utf8')).replace(/\r\n/g, '\n')
  const viewerStart = source.indexOf('// viewer\n')
  const viewerEnd = source.indexOf('// setting', viewerStart)
  const removeStart = source.indexOf('const rmWithRetry =')
  const removeEnd = source.indexOf('const cleanupScanTempFolder =', removeStart)
  assert.ok(viewerStart >= 0 && viewerEnd > viewerStart && removeStart >= 0 && removeEnd > removeStart)
  vm.runInNewContext(source.slice(removeStart, removeEnd) + source.slice(viewerStart, viewerEnd), {
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    viewerSessions: sessions,
    VIEWER_PATH: path.join(root, 'viewer'),
    fs, path, sharp, getImageListByBook,
    nanoid: require('nanoid').nanoid,
    _: require('lodash'),
    setting: { thumbnailColumn: 10, widthLimit: 0, viewerType: 'original' },
    screenWidth: 1280,
    desktopRuntime: { paths: { sevenZipPath: path.join(root, 'missing-7z.exe') } },
    appLogger: logger,
    console: { log: () => {} },
    wait: ms => new Promise(resolve => setTimeout(resolve, ms))
  }, { filename })
  const invoke = (channel, ...args) => handlers.get(channel)({ sender }, ...args)
  t.after(async () => {
    await invoke('release-sendimagelock')
    await logger.close()
    assert.equal(path.dirname(root), os.tmpdir())
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  return {
    root, logger, sessions, sender, messages, invoke,
    book: { id: 'fixture-book', type: 'folder', filepath: bookPath },
    logs: () => logger.getRecent(100, { module: 'reader' })
  }
}

test('native desktop reader finishes logging only after its real image producer completes', async t => {
  let unblock
  const blocked = new Promise(resolve => { unblock = resolve })
  t.after(unblock)
  const reader = await desktopReader(t)
  const copyFile = fs.promises.copyFile
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    if (args[0] === path.join(reader.book.filepath, '01.png')) await blocked
    return copyFile(...args)
  })

  const list = await reader.invoke('load-manga-image-list', reader.book)
  assert.deepEqual(list.map(item => item.relativePath), ['01.png', '02.png'])
  const session = reader.sessions.get(reader.sender.id)
  assert.deepEqual((await reader.logs()).map(entry => entry.event), ['open.start'])
  assert.equal(reader.messages.length, 0, 'Returning the list does not wait for image production')

  unblock()
  await session.producer
  const logs = await reader.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['open.start', 'open.finish'])
  assert.equal(logs[0].runtime, 'desktop')
  assert.ok(logs[0].operationId)
  assert.equal(logs[1].operationId, logs[0].operationId)
  assert.equal(logs[1].details.count, 2)
  assert.ok(logs[1].details.durationMs >= 0)
  assert.equal(reader.messages.filter(message => message.channel === 'manga-image').length, 2)
  assert.equal(reader.messages.filter(message => message.channel === 'manga-thumbnail-image').length, 2)
})

test('native desktop reader logs list failures and preserves IPC rejection and session cleanup', async t => {
  const reader = await desktopReader(t)
  await assert.rejects(reader.invoke('load-manga-image-list', { ...reader.book, type: 'archive' }), { code: 'ENOENT' })

  const logs = (await reader.logs()).filter(entry => entry.event.startsWith('open.'))
  assert.deepEqual(logs.map(entry => entry.event), ['open.start', 'open.failed'])
  assert.equal(logs[1].level, 'error')
  assert.equal(logs[1].operationId, logs[0].operationId)
  assert.equal(logs[1].details.errorCode, 'ENOENT')
  assert.ok(logs[1].details.durationMs >= 0)
  assert.equal(reader.sessions.size, 0)
  assert.equal(reader.sender.listenerCount('destroyed'), 0)
  assert.deepEqual(await fs.promises.readdir(path.join(reader.root, 'viewer')), [])
  assert.equal(reader.messages.length, 0)
  assert.equal(JSON.stringify(logs).includes(reader.book.filepath), false)
})

test('native desktop reader logs asynchronous producer failures after returning its image list', async t => {
  const reader = await desktopReader(t)
  await fs.promises.writeFile(path.join(reader.book.filepath, '01.png'), 'invalid image fixture')

  const list = await reader.invoke('load-manga-image-list', reader.book)
  assert.equal(list.length, 2, 'Producer failure does not change the resolved list IPC response')
  const session = reader.sessions.get(reader.sender.id)
  await session.producer

  const logs = (await reader.logs()).filter(entry => entry.event.startsWith('open.'))
  assert.deepEqual(logs.map(entry => entry.event), ['open.start', 'open.failed'])
  assert.equal(logs[1].level, 'error')
  assert.equal(logs[1].operationId, logs[0].operationId)
  assert.equal(logs[1].details.errorCode, 'READER_OPEN_FAILED')
  assert.ok(logs[1].details.durationMs >= 0)
  assert.equal(reader.messages.length, 1)
  assert.equal(reader.messages[0].channel, 'manga-load-error')
  assert.match(reader.messages[0].value.message, /unsupported image format/i)
  assert.equal(reader.sessions.get(reader.sender.id), session, 'The original session remains available for release')
  assert.equal(JSON.stringify(logs).includes(reader.book.filepath), false)
})

test('native desktop reader release waits for production and preserves cancellation without an open finish', async t => {
  let unblock, releasing
  const blocked = new Promise(resolve => { unblock = resolve })
  t.after(async () => { unblock(); await releasing })
  const reader = await desktopReader(t)
  const copyFile = fs.promises.copyFile
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    if (args[0] === path.join(reader.book.filepath, '01.png')) await blocked
    return copyFile(...args)
  })
  await reader.invoke('load-manga-image-list', reader.book)
  const session = reader.sessions.get(reader.sender.id)
  releasing = reader.invoke('release-sendimagelock')
  assert.equal(session.cancelled, true)
  assert.equal(reader.sessions.size, 0)
  assert.deepEqual((await reader.logs()).map(entry => entry.event), ['open.start', 'release.start'])
  assert.equal(fs.existsSync(session.tempPath), true, 'Release waits before removing the producer directory')

  unblock()
  assert.equal(await releasing, true)
  const logs = await reader.logs()
  assert.deepEqual(logs.map(entry => entry.event), ['open.start', 'release.start', 'release.finish'])
  assert.equal(logs[2].operationId, logs[1].operationId)
  assert.ok(logs[1].operationId)
  assert.ok(logs[2].details.durationMs >= 0)
  assert.equal(fs.existsSync(session.tempPath), false)
  assert.equal(reader.sender.listenerCount('destroyed'), 0)
  assert.equal(reader.messages.length, 0, 'Cancelled producers do not send images or load errors')
  assert.equal(await reader.invoke('release-sendimagelock'), true)
  assert.equal((await reader.logs()).length, logs.length, 'Releasing an absent session remains a no-op')
})

test('native desktop reader logs cleanup failure while preserving the release IPC result', async t => {
  const reader = await desktopReader(t)
  await reader.invoke('load-manga-image-list', reader.book)
  const session = reader.sessions.get(reader.sender.id)
  await session.producer
  const rm = fs.promises.rm
  t.mock.method(fs.promises, 'rm', async (...args) => {
    if (args[0] === session.tempPath) throw Object.assign(new Error('fixture cleanup denied'), { code: 'EACCES' })
    return rm(...args)
  })

  assert.equal(await reader.invoke('release-sendimagelock'), true, 'Native release continues to absorb cleanup failures')
  const logs = (await reader.logs()).filter(entry => entry.event.startsWith('release.'))
  assert.deepEqual(logs.map(entry => entry.event), ['release.start', 'release.failed'])
  assert.equal(logs[1].level, 'error')
  assert.equal(logs[1].operationId, logs[0].operationId)
  assert.equal(logs[1].details.errorCode, 'EACCES')
  assert.ok(logs[1].details.durationMs >= 0)
  assert.equal(reader.sessions.size, 0)
  assert.equal(reader.sender.listenerCount('destroyed'), 0)
  assert.equal(fs.existsSync(session.tempPath), true)
  assert.equal(JSON.stringify(logs).includes(session.tempPath), false)
})
