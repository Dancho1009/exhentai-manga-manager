const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createAppLogger } = require('../modules/app_logger.js')

test('log cleanup expires only rotations and force clear also empties the active file', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-log-cleanup-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  logger.info('runtime', 'first', 'first')
  await logger.close()
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  await fs.writeFile(`${filename}.1`, 'recent')
  await fs.writeFile(`${filename}.2`, 'expired')
  const old = new Date(Date.now() - 20 * 86400000)
  await fs.utimes(`${filename}.2`, old, old)
  await logger.clean({ retentionDays: 14 })
  assert.equal(await fs.readFile(`${filename}.1`, 'utf8'), 'recent')
  assert.equal(await fs.stat(`${filename}.2`).then(() => true, () => false), false)
  assert.match(await fs.readFile(filename, 'utf8'), /first/)
  await logger.clean({ force: true })
  assert.equal(await fs.stat(`${filename}.1`).then(() => true, () => false), false)
  assert.equal(await fs.readFile(filename, 'utf8'), '')
  logger.info('runtime', 'after', 'after')
  await logger.close()
  assert.deepEqual((await readLines(filename)).map(entry => entry.event), ['after'])
})

test('log cleanup uses the last record time when a rotated file mtime was refreshed', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-log-cleanup-record-time-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  await logger.close()
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  await fs.writeFile(`${filename}.1`, `${JSON.stringify({ at: new Date(Date.now() - 40 * 86400000).toISOString(), event: 'old' })}\n`)
  await logger.clean({ retentionDays: 14 })
  assert.equal(await fs.stat(`${filename}.1`).then(() => true, () => false), false)
})

test('log file size setting applies to subsequent writes without recreating the logger', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-log-size-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  logger.info('runtime', 'first', 'first')
  await logger.close()
  logger.setMaxBytes(100)
  logger.info('runtime', 'second', 'second')
  await logger.close()
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  assert.deepEqual((await readLines(`${filename}.1`)).map(entry => entry.event), ['first'])
  assert.deepEqual((await readLines(filename)).map(entry => entry.event), ['second'])
})

const readLines = async filename => (await fs.readFile(filename, 'utf8')).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))

test('app logger writes a common record, emits it, and filters sensitive detail values', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'desktop', now: () => Date.parse('2026-11-07T10:20:30.123+08:00') })
  const entries = []
  const remove = logger.onEntry(entry => entries.push(entry))

  const record = logger.info('library', 'scan.start', '开始扫描书库', {
    operationId: 'scan-1',
    taskType: 'scan',
    progress: { phase: 'scan', completed: 0, total: 2, current: null },
    details: { mode: 'deep', secretToken: 'do-not-write', nested: { body: 'do-not-write' }, url: 'https://example.test/x?token=do-not-write' }
  })

  assert.equal(record.level, 'info')
  assert.equal(record.runtime, 'desktop')
  assert.equal(record.module, 'library')
  assert.equal(record.event, 'scan.start')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].operationId, 'scan-1')
  assert.equal(entries[0].details.mode, 'deep')
  assert.equal(Object.hasOwn(entries[0].details, 'secretToken'), false)
  assert.equal(Object.hasOwn(entries[0].details, 'nested'), false)
  assert.equal(Object.hasOwn(entries[0].details, 'url'), false)

  remove()
  logger.info('library', 'scan.finish', '扫描完成')
  await logger.close()

  const lines = await readLines(path.join(storePath, 'logs', 'desktop.jsonl'))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].at, '2026-11-07T10:20:30.123+08:00')
  assert.equal(lines[1].event, 'scan.finish')
  assert.equal(entries.length, 1)
})

test('app logger formats console output and redacts sensitive message text', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-console-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  const stdout = process.stdout.write
  const stderr = process.stderr.write
  const output = []
  process.stdout.write = chunk => { output.push(String(chunk)); return true }
  process.stderr.write = chunk => { output.push(String(chunk)); return true }
  t.after(() => {
    process.stdout.write = stdout
    process.stderr.write = stderr
  })

  logger.info('library', 'scan.start', '开始扫描书库')
  logger.error('http', 'request.failed', 'Authorization: Bearer SECRET Cookie: session=SECRET token=SECRET')
  await logger.close()

  assert.match(output[0], /\[desktop\]\[library\] scan\.start/)
  assert.equal(output.some(line => line.includes('SECRET')), false)
  assert.match(output[1], /Authorization: \[redacted\]/)
})

test('app logger rejects unsupported levels and filters debug at the default level', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-level-default-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'web' })

  assert.throws(() => logger.log('critical', 'runtime', 'bad', 'bad'), /INVALID_LOG_LEVEL/)
  logger.debug('http', 'request.start', 'debug')
  await logger.close()
  assert.deepEqual(await logger.getRecent(10), [])
})

test('app logger redacts sensitive text from record context and rejects prototype levels', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-boundary-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'web' })

  assert.throws(() => logger.log('constructor', 'runtime', 'bad', 'bad'), /INVALID_LOG_LEVEL/)
  logger.error('http', 'request.failed', 'Authorization: Digest username=SECRET, realm=example; nonce=SECRET Cookie: a=SECRET; b=SECRET2 https://user:pass@example.test/x?token=SECRET', {
    operationId: 'token=SECRET',
    progress: { phase: 'request', current: 'https://user:pass@example.test/x?access_token=SECRET' },
    details: { authorization: 'Digest SECRET', safe: 'ok' }
  })
  await logger.close()

  const content = await fs.readFile(path.join(storePath, 'logs', 'web.jsonl'), 'utf8')
  assert.equal(content.includes('SECRET'), false)
  assert.equal(content.includes('SECRET2'), false)
  assert.equal(content.includes('user:pass'), false)
})

test('app logger filters debug by default and can read filtered recent entries', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-level-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'web', level: 'DEBUG' })

  logger.debug('http', 'request.start', 'GET /api/v1/books')
  logger.info('library', 'scan.start', '开始扫描书库')
  logger.warn('library', 'scan.item_failed', '单项失败')
  logger.error('metadata', 'fetch.failed', '元数据失败')
  await logger.close()

  assert.deepEqual((await logger.getRecent(10, { module: 'library' })).map(entry => entry.event), ['scan.start', 'scan.item_failed'])
  assert.deepEqual((await logger.getRecent(10, { level: 'error' })).map(entry => entry.event), ['fetch.failed'])

  const defaultStorePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-default-'))
  t.after(() => fs.rm(defaultStorePath, { recursive: true, force: true }))
  const defaultLogger = createAppLogger({ storePath: defaultStorePath, runtime: 'web' })
  defaultLogger.debug('http', 'request.start', 'debug')
  await defaultLogger.close()
})

test('app logger rotates JSONL files and keeps recent records across backups', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-rotation-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'desktop', maxBytes: 180, now: () => Date.parse('2026-11-07T10:20:30.123+08:00') })

  for (let index = 1; index <= 7; index += 1) logger.info('library', `scan.${index}`, `记录 ${index}`)
  await logger.close()

  const logsPath = path.join(storePath, 'logs')
  const files = await fs.readdir(logsPath)
  assert.deepEqual(files.sort(), ['desktop.jsonl', 'desktop.jsonl.1', 'desktop.jsonl.2', 'desktop.jsonl.3', 'desktop.jsonl.4', 'desktop.jsonl.5'])
  assert.deepEqual((await logger.getRecent(10)).map(entry => entry.event), ['scan.2', 'scan.3', 'scan.4', 'scan.5', 'scan.6', 'scan.7'])
})

test('desktop and web loggers use the same fields while keeping separate files', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-runtimes-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const options = { storePath, now: () => Date.parse('2026-11-07T10:20:30.123+08:00') }
  const desktop = createAppLogger({ ...options, runtime: 'desktop' })
  const web = createAppLogger({ ...options, runtime: 'web' })
  desktop.info('runtime', 'ready', '就绪', { operationId: 'ready-1', details: { status: 'ok' } })
  web.info('runtime', 'ready', '就绪', { operationId: 'ready-1', details: { status: 'ok' } })
  await Promise.all([desktop.close(), web.close()])

  const desktopEntry = (await readLines(path.join(storePath, 'logs', 'desktop.jsonl')))[0]
  const webEntry = (await readLines(path.join(storePath, 'logs', 'web.jsonl')))[0]
  assert.deepEqual({ ...desktopEntry, runtime: undefined }, { ...webEntry, runtime: undefined })
})

test('app logger appends to existing JSONL and preserves history after reopening', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-append-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logsPath = path.join(storePath, 'logs')
  const filename = path.join(logsPath, 'desktop.jsonl')
  const history = '{"at":"2026-11-06T12:00:00.000+08:00","level":"info","runtime":"desktop","module":"runtime","event":"previous","message":"已有记录"}\n'
  await fs.mkdir(logsPath)
  await fs.writeFile(filename, history)

  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  logger.info('runtime', 'current', '本次记录')
  await logger.close()
  assert.ok((await fs.readFile(filename, 'utf8')).startsWith(history))

  const reopened = createAppLogger({ storePath, runtime: 'desktop' })
  assert.deepEqual((await reopened.getRecent()).map(entry => entry.event), ['previous', 'current'])
  reopened.info('runtime', 'reopened', '重开后记录')
  await reopened.close()
  assert.deepEqual((await readLines(filename)).map(entry => entry.event), ['previous', 'current', 'reopened'])
})

test('reopened app logger reads and rotates existing backups in chronological order', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-reopen-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  const logger = createAppLogger({ storePath, runtime: 'desktop', maxBytes: 180 })
  for (let index = 1; index <= 7; index++) logger.info('runtime', `old.${index}`, '旧记录')
  await logger.close()

  const reopened = createAppLogger({ storePath, runtime: 'desktop', maxBytes: 180 })
  assert.deepEqual((await reopened.getRecent()).map(entry => entry.event), ['old.2', 'old.3', 'old.4', 'old.5', 'old.6', 'old.7'])
  reopened.warn('runtime', 'new.8', '重开后滚动')
  reopened.info('library', 'new.9', '最新记录')
  await reopened.close()
  const again = createAppLogger({ storePath, runtime: 'desktop', maxBytes: 180 })
  assert.deepEqual((await again.getRecent()).map(entry => entry.event), ['old.4', 'old.5', 'old.6', 'old.7', 'new.8', 'new.9'])
  assert.deepEqual((await again.getRecent(2)).map(entry => entry.event), ['new.8', 'new.9'])
  assert.deepEqual((await again.getRecent(10, { level: 'warn' })).map(entry => entry.event), ['new.8'])
  await again.close()
  assert.deepEqual((await readLines(`${filename}.5`)).map(entry => entry.event), ['old.4'])
  assert.deepEqual((await readLines(filename)).map(entry => entry.event), ['new.9'])
})

test('default app logger reaches exactly 50 MiB before rotating the next append', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-50mb-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  await fs.mkdir(path.dirname(filename))
  // Hand-authored JSONL fixes the append's byte size independently of the logger.
  const exactLine = '{"at":"2026-11-07T10:20:30.123+08:00","level":"info","runtime":"desktop","module":"runtime","event":"boundary.exact","message":"at limit"}\n'
  const prefix = '{"at":"2026-11-06T00:00:00.000+08:00","level":"info","runtime":"desktop","module":"runtime","event":"history","message":"'
  const suffix = '"}\n'
  const limit = 50 * 1024 * 1024
  await fs.writeFile(filename, Buffer.concat([
    Buffer.from(prefix), Buffer.alloc(limit - Buffer.byteLength(exactLine + prefix + suffix), 'x'), Buffer.from(suffix)
  ]))
  const logger = createAppLogger({ storePath, runtime: 'desktop', now: () => Date.parse('2026-11-07T10:20:30.123+08:00') })
  logger.info('runtime', 'boundary.exact', 'at limit')
  await logger.close()
  assert.equal((await fs.stat(filename)).size, 52428800)
  await assert.rejects(fs.stat(`${filename}.1`), { code: 'ENOENT' })

  logger.info('runtime', 'boundary.overflow', 'past limit')
  await logger.close()
  assert.equal((await fs.stat(`${filename}.1`)).size, 52428800)
  assert.ok((await fs.readFile(`${filename}.1`, 'utf8')).endsWith(exactLine))
  assert.deepEqual((await readLines(filename)).map(entry => entry.event), ['boundary.overflow'])
})

test('app logger close and recent reads reject a real append failure', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-append-fail-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  await fs.mkdir(filename, { recursive: true })
  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  logger.info('runtime', 'cannot.append', '目标是目录')
  let failure
  await assert.rejects(logger.close(), error => {
    failure = error
    return ['EISDIR', 'EPERM'].includes(error.code)
  })
  await assert.rejects(logger.getRecent(), error => error === failure)
  assert.equal((await fs.stat(filename)).isDirectory(), true)
})

test('app logger propagates rotation rename failure without replacing existing history', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-rename-fail-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const logger = createAppLogger({ storePath, runtime: 'desktop', maxBytes: 180 })
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  logger.info('runtime', 'preserved', '保留原记录')
  await logger.close()
  const original = await fs.readFile(filename, 'utf8')
  const rename = fs.rename
  const failure = Object.assign(new Error('fixture rename denied'), { code: 'EACCES' })
  t.mock.method(fs, 'rename', (from, to) => from === filename ? Promise.reject(failure) : rename(from, to))
  logger.info('runtime', 'not.appended', '滚动失败')
  await assert.rejects(logger.close(), error => error === failure)
  await assert.rejects(logger.getRecent(), error => error === failure)
  assert.equal(await fs.readFile(filename, 'utf8'), original)
  await assert.rejects(fs.stat(`${filename}.1`), { code: 'ENOENT' })
})

test('app logger close waits for all queued appends to reach the real file', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-close-wait-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  const appendFile = fs.appendFile
  let release, entered
  const gate = new Promise(resolve => { release = resolve })
  const writing = new Promise(resolve => { entered = resolve })
  t.mock.method(fs, 'appendFile', async (file, ...args) => {
    if (file === filename) { entered(); await gate }
    return appendFile(file, ...args)
  })
  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  logger.info('runtime', 'first', '第一条')
  logger.info('runtime', 'second', '第二条')
  let settled = false
  const closing = logger.close().then(() => { settled = true })
  try {
    await writing
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, false)
    await assert.rejects(fs.stat(filename), { code: 'ENOENT' })
  } finally { release() }
  await closing
  assert.deepEqual((await readLines(filename)).map(entry => entry.event), ['first', 'second'])
})

test('app logger close rejects a queued append failure after earlier data was written', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-close-reject-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  const appendFile = fs.appendFile
  const failure = Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' })
  t.mock.method(fs, 'appendFile', (file, line, ...args) =>
    file === filename && JSON.parse(line).event === 'second' ? Promise.reject(failure) : appendFile(file, line, ...args))
  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  logger.info('runtime', 'first', '已保存')
  logger.info('runtime', 'second', '写入失败')
  await assert.rejects(logger.close(), error => error === failure)
  assert.deepEqual((await readLines(filename)).map(entry => entry.event), ['first'])
})

test('app logger reports fire-and-forget write failures and continues later appends', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'manga-app-logger-recover-'))
  t.after(() => fs.rm(storePath, { recursive: true, force: true }))
  const filename = path.join(storePath, 'logs', 'desktop.jsonl')
  const appendFile = fs.appendFile
  const failure = Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' })
  let failed = false
  let notifyAppend
  const firstAppend = new Promise(resolve => { notifyAppend = resolve })
  t.mock.method(fs, 'appendFile', (file, line, ...args) => {
    if (file === filename && !failed) {
      failed = true
      notifyAppend()
      return Promise.reject(failure)
    }
    return appendFile(file, line, ...args)
  })
  const stderr = process.stderr.write
  const errors = []
  process.stderr.write = chunk => { errors.push(String(chunk)); return true }
  const unhandled = []
  const onUnhandled = error => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => {
    process.off('unhandledRejection', onUnhandled)
    process.stderr.write = stderr
  })

  const logger = createAppLogger({ storePath, runtime: 'desktop' })
  logger.info('runtime', 'failed.append', '写入失败')
  await firstAppend
  await new Promise(resolve => setImmediate(resolve))
  logger.info('runtime', 'continued.append', '继续写入')
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(failed, true)
  assert.deepEqual(unhandled, [])
  assert.match(errors.join(''), /ENOSPC/)
  await assert.rejects(logger.close(), error => error === failure)
  await assert.rejects(logger.getRecent(), error => error === failure)
  assert.deepEqual((await readLines(filename)).map(entry => entry.event), ['continued.append'])
})
