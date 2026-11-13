const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { CURRENT_FORMAT_VERSION, resolveDesktopBootstrap, ensureDesktopStoreReady, writeRuntimePointer, normalRelaunchArgs } = require('../modules/runtime/desktop_bootstrap.js')
const { migrateDesktopStore, assertMigrationIdle, runDesktopMigration } = require('../modules/runtime/desktop_migration.js')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')

const fixture = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emm-bootstrap-'))
  const profileDir = path.join(root, 'profile'), rootDir = path.join(root, 'program')
  fs.mkdirSync(profileDir); fs.mkdirSync(rootDir)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, profileDir, rootDir }
}

const createLegacyStore = async (directory, root) => {
  fs.writeFileSync(path.join(directory, 'setting.json'), JSON.stringify({ library: path.join(root, 'library') }))
  const database = await open({ filename: path.join(directory, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?)', 'one', path.join(root, 'library', 'missing.cbz'))
  await database.close()
}

test('fresh desktop creates program data and a profile pointer before business startup', async t => {
  const f = fixture(t)
  const state = await resolveDesktopBootstrap(f)
  assert.equal(state.dataDir, path.join(f.rootDir, 'data'))
  assert.equal(state.migration, null)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.profileDir, 'runtime.json'))), { dataDir: state.dataDir, formatVersion: CURRENT_FORMAT_VERSION })
  assert.equal((await resolveDesktopBootstrap(f)).dataDir, state.dataDir)
})

test('current format version skips the expensive format inspection', async t => {
  const f = fixture(t), dataDir = path.join(f.root, 'current')
  fs.mkdirSync(dataDir)
  writeRuntimePointer(f.profileDir, dataDir, CURRENT_FORMAT_VERSION)
  fs.mkdirSync(path.join(dataDir, 'audit', 'jobs', 'dedupe', 'job-1', 'evidence'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'audit', 'jobs', 'dedupe', 'job-1', 'evidence', 'broken.json'), '{broken')
  const bootstrap = await resolveDesktopBootstrap(f)
  assert.equal(bootstrap.formatVersion, CURRENT_FORMAT_VERSION)
  assert.equal(bootstrap.requiresFormatUpgrade, false)
  assert.equal(bootstrap.formatStatus, 'canonical')
})

test('a newer data format version stops startup before inspection', async t => {
  const f = fixture(t), dataDir = path.join(f.root, 'future')
  fs.mkdirSync(dataDir)
  writeRuntimePointer(f.profileDir, dataDir, CURRENT_FORMAT_VERSION + 1)
  await assert.rejects(resolveDesktopBootstrap(f), /DATA_FORMAT_TOO_NEW/)
  await assert.rejects(resolveDesktopBootstrap({ ...f, argv: ['app', `--migrate-data-dir=${path.join(f.root, 'target')}`] }), /DATA_FORMAT_TOO_NEW/)
})

test('legacy profile stays in place and reports a format upgrade without directory migration', async t => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.profileDir, 'setting.json'), JSON.stringify({ library: path.join(f.root, 'library') }))
  const database = await open({ filename: path.join(f.profileDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?)', 'one', path.join(f.root, 'library', 'missing.cbz'))
  await database.close()
  const state = await resolveDesktopBootstrap(f)
  assert.equal(state.dataDir, f.profileDir)
  assert.equal(state.migration, null)
  assert.equal(state.requiresFormatUpgrade, true)
  assert.equal(state.format.status, 'upgrade-required')
  assert.equal(state.needsPointer, true)
  assert.equal(fs.existsSync(path.join(f.rootDir, 'data')), false)
  assert.equal(fs.existsSync(path.join(f.profileDir, 'runtime.json')), false)
})

test('explicit directory migration upgrades the source format before relocation', async t => {
  const f = fixture(t), targetDir = path.join(f.root, 'new-data')
  await createLegacyStore(f.profileDir, f.root)
  const bootstrap = await resolveDesktopBootstrap({ ...f, argv: ['app.js', `--migrate-data-dir=${targetDir}`] })

  assert.equal(bootstrap.migration.sourceDir, f.profileDir)
  assert.equal(bootstrap.requiresFormatUpgrade, true)
  const ready = await ensureDesktopStoreReady(bootstrap)

  assert.equal(ready.requiresFormatUpgrade, false)
  assert.equal(ready.migration.targetDir, targetDir)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.profileDir, 'runtime.json'))), { dataDir: f.profileDir, formatVersion: CURRENT_FORMAT_VERSION })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.profileDir, 'setting.json'))).library, { root: f.root, relative: 'library' })
})

test('automatic format upgrade keeps an unpointed legacy directory in place and writes its pointer', async t => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.profileDir, 'setting.json'), JSON.stringify({ library: path.join(f.root, 'library') }))
  const database = await open({ filename: path.join(f.profileDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?)', 'one', path.join(f.root, 'library', 'missing.cbz'))
  await database.close()
  const bootstrap = await resolveDesktopBootstrap(f)
  const ready = await ensureDesktopStoreReady(bootstrap)
  assert.equal(ready.dataDir, f.profileDir)
  assert.equal(ready.requiresFormatUpgrade, false)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.profileDir, 'runtime.json'))), { dataDir: f.profileDir, formatVersion: CURRENT_FORMAT_VERSION })
  assert.equal(fs.existsSync(path.join(f.rootDir, 'data')), false)
  const upgraded = await open({ filename: path.join(f.profileDir, 'database.sqlite'), driver: sqlite3.Database })
  try {
    const row = await upgraded.get('SELECT relativePath, libraryKey FROM Mangas WHERE id=?', 'one')
    assert.deepEqual(row, { relativePath: 'missing.cbz', libraryKey: 'default' })
  } finally { await upgraded.close() }
})

test('automatic format upgrade stages only managed files and keeps large runtime files in place', async t => {
  const f = fixture(t)
  await createLegacyStore(f.profileDir, f.root)
  const tracePath = path.join(f.profileDir, 'audit', 'ai', 'trace', 'run-1', 'content.txt')
  const logPath = path.join(f.profileDir, 'logs', 'app.log')
  const coverPath = path.join(f.profileDir, 'cover', 'cover.webp')
  fs.mkdirSync(path.dirname(tracePath), { recursive: true })
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.mkdirSync(path.dirname(coverPath), { recursive: true })
  fs.writeFileSync(tracePath, 'trace-data'.repeat(20000))
  fs.writeFileSync(logPath, 'log-data')
  fs.writeFileSync(coverPath, 'cover-data')
  const traceBefore = fs.readFileSync(tracePath)
  const events = []
  const bootstrap = await resolveDesktopBootstrap(f)
  await ensureDesktopStoreReady(bootstrap, event => events.push(event))
  const copy = events.find(event => event.phase === 'copy')
  assert.ok(copy)
  assert.ok(copy.bytesTotal < traceBefore.length)
  assert.deepEqual(fs.readFileSync(tracePath), traceBefore)
  assert.equal(fs.readFileSync(logPath, 'utf8'), 'log-data')
  assert.equal(fs.readFileSync(coverPath, 'utf8'), 'cover-data')
  assert.deepEqual(fs.readdirSync(f.root).filter(name => name.startsWith('.emm-format-')), [])
})

test('automatic format upgrade reports the final format inspection progress', async t => {
  const f = fixture(t)
  await createLegacyStore(f.profileDir, f.root)
  const bootstrap = await resolveDesktopBootstrap(f)
  const events = []
  await ensureDesktopStoreReady(bootstrap, event => events.push(event))
  assert.ok(events.some(event => event.phase === 'inspect' && event.message.includes('格式检查完成')))
})

test('failed automatic promotion leaves the source store and runtime pointer unchanged', async t => {
  const f = fixture(t)
  await createLegacyStore(f.profileDir, f.root)
  const bootstrap = await resolveDesktopBootstrap(f)
  const sourceBytes = fs.readFileSync(path.join(f.profileDir, 'database.sqlite'))
  const originalRename = fs.promises.rename
  let injected = false
  fs.promises.rename = async (source, destination) => {
    if (!injected && path.resolve(destination) === path.resolve(path.join(f.profileDir, 'database.sqlite')) && path.resolve(source) !== path.resolve(path.join(f.profileDir, 'database.sqlite'))) {
      injected = true
      throw new Error('FORMAT_PROMOTION_FAILED')
    }
    return originalRename(source, destination)
  }
  try {
    await assert.rejects(ensureDesktopStoreReady(bootstrap), /FORMAT_PROMOTION_FAILED/)
  } finally {
    fs.promises.rename = originalRename
  }
  assert.deepEqual(fs.readFileSync(path.join(f.profileDir, 'database.sqlite')), sourceBytes)
  assert.equal(fs.existsSync(path.join(f.profileDir, 'runtime.json')), false)
  const database = await open({ filename: path.join(f.profileDir, 'database.sqlite'), driver: sqlite3.Database })
  try {
    assert.deepEqual((await database.all('PRAGMA table_info("Mangas")')).map(column => column.name), ['id', 'filepath'])
  } finally { await database.close() }
})

test('legacy AppData upgrades in place without renaming the Electron profile root', async t => {
  const f = fixture(t)
  await createLegacyStore(f.profileDir, f.root)
  await fs.promises.mkdir(path.join(f.profileDir, 'Cache'), { recursive: true })
  fs.writeFileSync(path.join(f.profileDir, 'Cache', 'session'), 'profile entry')
  const bootstrap = await resolveDesktopBootstrap(f)
  assert.equal(bootstrap.dataDir, f.profileDir)
  await ensureDesktopStoreReady(bootstrap)
  assert.equal(fs.realpathSync(bootstrap.dataDir), fs.realpathSync(f.profileDir))
  assert.equal(fs.readFileSync(path.join(f.profileDir, 'Cache', 'session'), 'utf8'), 'profile entry')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.profileDir, 'runtime.json'))), { dataDir: f.profileDir, formatVersion: CURRENT_FORMAT_VERSION })
  const database = await open({ filename: path.join(f.profileDir, 'database.sqlite'), driver: sqlite3.Database })
  try { assert.deepEqual((await database.get('SELECT relativePath, libraryKey FROM Mangas WHERE id=?', 'one')), { relativePath: 'missing.cbz', libraryKey: 'default' }) } finally { await database.close() }
})

test('a migrated legacy report layout is canonical on the next format inspection', async t => {
  const f = fixture(t)
  await fs.promises.mkdir(path.join(f.profileDir, 'audit', 'jobs', 'old'), { recursive: true })
  fs.writeFileSync(path.join(f.profileDir, 'setting.json'), JSON.stringify({ library: path.join(f.root, 'library') }))
  fs.writeFileSync(path.join(f.profileDir, 'audit', 'jobs', 'old', 'state.json'), JSON.stringify({ mode: 'quick', updatedAt: '2026-01-01' }))
  fs.writeFileSync(path.join(f.profileDir, 'audit', 'jobs', 'old', 'report.json'), JSON.stringify({ mode: 'quick', createdAt: '2026-01-01', anomalies: [] }))
  const bootstrap = await resolveDesktopBootstrap(f)
  assert.equal(bootstrap.requiresFormatUpgrade, true)
  await ensureDesktopStoreReady(bootstrap)
  const next = await resolveDesktopBootstrap(f)
  assert.equal(next.format.status, 'canonical')
  assert.equal(next.requiresFormatUpgrade, false)
})

test('failed legacy report cleanup restores removed report and state files', async t => {
  const f = fixture(t)
  const legacyDir = path.join(f.profileDir, 'audit', 'jobs', 'old')
  const reportPath = path.join(legacyDir, 'report.json')
  const statePath = path.join(legacyDir, 'state.json')
  await fs.promises.mkdir(legacyDir, { recursive: true })
  fs.writeFileSync(path.join(f.profileDir, 'setting.json'), JSON.stringify({ library: path.join(f.root, 'library') }))
  fs.writeFileSync(statePath, JSON.stringify({ mode: 'quick', updatedAt: '2026-01-01' }))
  fs.writeFileSync(reportPath, JSON.stringify({ mode: 'quick', createdAt: '2026-01-01', anomalies: [] }))
  const bootstrap = await resolveDesktopBootstrap(f)
  const originalRm = fs.promises.rm
  let injected = false
  fs.promises.rm = async (target, options) => {
    if (!injected && path.resolve(target) === path.resolve(statePath)) {
      injected = true
      throw new Error('LEGACY_CLEANUP_FAILED')
    }
    return originalRm(target, options)
  }
  try {
    await assert.rejects(ensureDesktopStoreReady(bootstrap), /LEGACY_CLEANUP_FAILED/)
  } finally {
    fs.promises.rm = originalRm
  }
  assert.equal(fs.existsSync(reportPath), true)
  assert.equal(fs.existsSync(statePath), true)
  assert.equal(fs.existsSync(path.join(f.profileDir, 'runtime.json')), false)
})

test('unknown legacy report modes remain readable and continue to require an explicit conversion', async t => {
  const f = fixture(t)
  await fs.promises.mkdir(path.join(f.profileDir, 'audit', 'jobs', 'unknown'), { recursive: true })
  fs.writeFileSync(path.join(f.profileDir, 'setting.json'), JSON.stringify({ library: path.join(f.root, 'library') }))
  const reportPath = path.join(f.profileDir, 'audit', 'jobs', 'unknown', 'report.json')
  const statePath = path.join(f.profileDir, 'audit', 'jobs', 'unknown', 'state.json')
  fs.writeFileSync(statePath, JSON.stringify({ mode: 'future-mode', updatedAt: '2026-01-01' }))
  fs.writeFileSync(reportPath, JSON.stringify({ mode: 'future-mode', createdAt: '2026-01-01', payload: { keep: true } }))
  const bootstrap = await resolveDesktopBootstrap(f)
  await ensureDesktopStoreReady(bootstrap)
  assert.deepEqual(JSON.parse(fs.readFileSync(reportPath)), { mode: 'future-mode', createdAt: '2026-01-01', payload: { keep: true } })
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath)), { mode: 'future-mode', updatedAt: '2026-01-01' })
  const next = await resolveDesktopBootstrap(f)
  assert.equal(next.format.status, 'upgrade-required')
})

test('legacy portable root migrates business data into program data while leaving program payload in place', async t => {
  const f = fixture(t)
  const portableMarker = path.join(f.rootDir, 'portable')
  fs.writeFileSync(portableMarker, '')
  fs.writeFileSync(path.join(f.rootDir, 'app.exe'), 'program executable')
  fs.writeFileSync(path.join(f.rootDir, 'icudtl.dat'), 'program payload')
  fs.writeFileSync(path.join(f.rootDir, 'vk_swiftshader_icd.json'), 'program payload')
  fs.writeFileSync(path.join(f.rootDir, 'version'), 'program payload')
  fs.writeFileSync(path.join(f.rootDir, 'LICENSE'), 'program payload')
  fs.mkdirSync(path.join(f.rootDir, 'resources'))
  fs.writeFileSync(path.join(f.rootDir, 'resources', 'app.asar'), 'program payload')
  fs.mkdirSync(path.join(f.rootDir, 'node_modules'))
  fs.writeFileSync(path.join(f.rootDir, 'node_modules', 'module.js'), 'program dependency')
  fs.mkdirSync(path.join(f.rootDir, 'locales'))
  fs.writeFileSync(path.join(f.rootDir, 'locales', 'en-US.pak'), 'program payload')
  fs.mkdirSync(path.join(f.rootDir, 'vk_swiftshader'))
  fs.writeFileSync(path.join(f.rootDir, 'vk_swiftshader', 'lib.dll'), 'program payload')
  fs.writeFileSync(path.join(f.rootDir, 'setting.json'), JSON.stringify({ library: path.join(f.rootDir, 'library') }))
  fs.writeFileSync(path.join(f.rootDir, 'unknown-business.json'), '{"owned":true}')
  const database = await open({ filename: path.join(f.rootDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Unrelated (payload TEXT)')
  await database.close()
  fs.mkdirSync(path.join(f.rootDir, 'cover'))
  fs.writeFileSync(path.join(f.rootDir, 'cover', 'cover.webp'), 'cover')

  const bootstrap = await resolveDesktopBootstrap({ ...f, argv: ['app.js', `--migrate-data-dir=${path.join(f.rootDir, 'data')}`] })
  assert.equal(bootstrap.migration.sourceDir, f.rootDir)
  assert.equal(bootstrap.migration.targetDir, path.join(f.rootDir, 'data'))
  assert.equal(bootstrap.migration.portableLegacy, true)
  await ensureDesktopStoreReady(bootstrap)
  const report = await migrateDesktopStore({ profileDir: f.profileDir, ...bootstrap.migration })

  assert.equal(report.dataDir, path.join(f.rootDir, 'data'))
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.profileDir, 'runtime.json'))).dataDir, path.join(f.rootDir, 'data'))
  for (const relative of ['setting.json', 'database.sqlite', 'cover/cover.webp', 'unknown-business.json']) assert.ok(fs.existsSync(path.join(f.rootDir, 'data', relative)), relative)
  for (const relative of ['app.exe', 'icudtl.dat', 'vk_swiftshader_icd.json', 'version', 'LICENSE', 'resources/app.asar', 'node_modules/module.js', 'locales/en-US.pak', 'vk_swiftshader/lib.dll', 'portable']) assert.ok(fs.existsSync(path.join(f.rootDir, relative)), relative)
  for (const relative of ['app.exe', 'icudtl.dat', 'vk_swiftshader_icd.json', 'version', 'LICENSE', 'resources/app.asar', 'node_modules/module.js', 'locales/en-US.pak', 'vk_swiftshader/lib.dll', 'portable']) assert.equal(fs.existsSync(path.join(f.rootDir, 'data', relative)), false, relative)
  assert.ok(fs.existsSync(path.join(f.rootDir, 'database.sqlite')))
  assert.ok(fs.existsSync(path.join(f.rootDir, 'setting.json')))
  assert.equal(fs.existsSync(path.join(f.rootDir, 'data-backup')), false)
})

test('portable root remains marked after automatic upgrade and explicit migration never copies program payload', async t => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.rootDir, 'portable'), '')
  fs.writeFileSync(path.join(f.rootDir, 'app.exe'), 'program executable')
  await createLegacyStore(f.rootDir, f.root)
  const initial = await resolveDesktopBootstrap(f)
  assert.equal(initial.portableLegacy, true)
  await ensureDesktopStoreReady(initial)
  const targetDir = path.join(f.root, 'portable-target')
  const migration = await resolveDesktopBootstrap({ ...f, argv: ['app.js', `--migrate-data-dir=${targetDir}`] })
  assert.equal(migration.migration.portableLegacy, true)
  const report = await migrateDesktopStore({ profileDir: f.profileDir, ...migration.migration })
  assert.equal(report.cleanupDir, null)
  assert.equal(fs.existsSync(path.join(targetDir, 'app.exe')), false)
  assert.equal(fs.existsSync(path.join(f.rootDir, 'app.exe')), true)
})

test('portable promotion restores source bytes when the second copy fails', async t => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.rootDir, 'portable'), '')
  await createLegacyStore(f.rootDir, f.root)
  const bootstrap = await resolveDesktopBootstrap(f)
  const sourceBytes = fs.readFileSync(path.join(f.rootDir, 'database.sqlite'))
  const originalRename = fs.promises.rename
  let injected = false
  fs.promises.rename = async (source, destination) => {
    if (!injected && path.resolve(destination) === path.resolve(path.join(f.rootDir, 'database.sqlite')) && path.resolve(source) !== path.resolve(path.join(f.rootDir, 'database.sqlite'))) {
      injected = true
      throw new Error('PORTABLE_SECOND_COPY_FAILED')
    }
    return originalRename(source, destination)
  }
  try {
    await assert.rejects(ensureDesktopStoreReady(bootstrap), /PORTABLE_SECOND_COPY_FAILED/)
  } finally {
    fs.promises.rename = originalRename
  }
  assert.deepEqual(fs.readFileSync(path.join(f.rootDir, 'database.sqlite')), sourceBytes)
  assert.equal(fs.existsSync(path.join(f.profileDir, 'runtime.json')), false)
})

test('startup lifecycle listeners are installed before asynchronous bootstrap work', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  const bootstrapCall = source.indexOf('await resolveDesktopBootstrap')
  assert.ok(bootstrapCall > 0)
  assert.ok(source.indexOf('const appReadyPromise = app.whenReady()') < bootstrapCall)
  assert.ok(source.indexOf('appReadyPromise.then(async () => {') < bootstrapCall)
  assert.equal(source.includes("app.on('ready'") , false)
  assert.ok(source.indexOf("app.on('second-instance', earlySecondInstance)") < bootstrapCall)
  assert.ok(source.indexOf("app.on('activate', earlyActivate)") < bootstrapCall)
})

test('cleanup prompt is attached to the main window interactive lifecycle', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  assert.ok(source.includes('desktopCleanupDir = requestedCleanupDir(process.argv.slice(1))'))
  assert.ok(source.includes('promptDesktopCleanup({ dialog, window: win, cleanupDir: desktopCleanupDir })'))
  assert.ok(source.includes('app.relaunch({ args: normalRelaunchArgs(process.argv.slice(1)) })'))
  assert.ok(source.includes("win.once('ready-to-show'"))
})

test('automatic format upgrade has a dedicated progress window before the main window', () => {
  const bootstrapSource = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  const migrationSource = fs.readFileSync(path.join(__dirname, '..', 'modules/runtime/desktop_migration.js'), 'utf8')
  const rendererSource = fs.readFileSync(path.join(__dirname, '..', 'modules/runtime/migration-renderer.js'), 'utf8')
  assert.ok(bootstrapSource.includes('createFormatUpgradeWindow'))
  assert.ok(bootstrapSource.includes('await ensureDesktopStoreReady(desktopBootstrap, reportBootstrapProgress)'))
  assert.ok(bootstrapSource.includes('await closeFormatWindow()'))
  assert.ok(migrationSource.includes("query: { mode: 'format' }"))
  assert.ok(rendererSource.includes('正在检查数据格式'))
})

test('format upgrade window becomes closable before bootstrap waits for its closed event', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  const start = source.indexOf('const closeFormatWindow = async () => {')
  const end = source.indexOf('  const reportBootstrapProgress', start)
  const closeBlock = source.slice(start, end)
  assert.ok(closeBlock.indexOf('formatWindow.setClosable(true)') >= 0)
  assert.ok(closeBlock.indexOf('formatWindow.setClosable(true)') < closeBlock.indexOf('formatWindow.close()'))
})

test('explicit migration relocates canonical data without rewriting the source database', async t => {
  const f = fixture(t), sourceDir = path.join(f.root, 'source'), targetDir = path.join(f.root, 'target')
  fs.mkdirSync(sourceDir)
  fs.writeFileSync(path.join(sourceDir, 'setting.json'), JSON.stringify({ library: { root: '$data', relative: 'library' } }))
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT, relativePath TEXT, libraryKey TEXT, coverPath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?, ?, ?, ?)', 'one', 'stale legacy display path', 'missing.cbz', 'default', null)
  await database.close()
  const sourceBytes = fs.readFileSync(path.join(sourceDir, 'database.sqlite'))
  const events = []
  const report = await migrateDesktopStore({ profileDir: f.profileDir, sourceDir, targetDir, onProgress: value => events.push(value) })
  assert.equal(report.dataDir, targetDir)
  assert.equal(report.cleanupDir, sourceDir)
  assert.deepEqual(fs.readFileSync(path.join(targetDir, 'database.sqlite')), sourceBytes)
  assert.deepEqual(events.map(event => event.phase).filter((phase, index, list) => index === 0 || phase !== list[index - 1]), ['copy', 'verify', 'switch'])
})

test('explicit bad pointer fails clearly and canonical pointer controls a second relocation', async t => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.profileDir, 'runtime.json'), JSON.stringify({ dataDir: path.join(f.root, 'missing') }))
  await assert.rejects(resolveDesktopBootstrap(f), /runtime.json/)
  const first = path.join(f.root, 'first'), second = path.join(f.root, 'second')
  fs.mkdirSync(first)
  writeRuntimePointer(f.profileDir, first)
  assert.equal((await resolveDesktopBootstrap(f)).dataDir, first)
  const state = await resolveDesktopBootstrap({ ...f, argv: ['app', `--migrate-data-dir=${second}`] })
  assert.deepEqual(state.migration, { sourceDir: first, targetDir: second })
  assert.deepEqual(normalRelaunchArgs(['app', '--migrate-data-dir=x', '--other', '--migrate-data-dir', 'y']), ['app', '--other'])
})

test('legacy program data remains in place until explicit migration is requested', async t => {
  const f = fixture(t), sourceDir = path.join(f.rootDir, 'data')
  fs.mkdirSync(sourceDir)
  fs.writeFileSync(path.join(sourceDir, 'setting.json'), JSON.stringify({ library: path.join(sourceDir, 'library'), metadataPath: sourceDir,
    defaultQuarantineRoot: path.join(sourceDir, 'quarantine') }))
  const database = await open({ filename: path.join(sourceDir, 'database.sqlite'), driver: sqlite3.Database })
  await database.exec('CREATE TABLE Mangas (id TEXT PRIMARY KEY, filepath TEXT)')
  await database.run('INSERT INTO Mangas VALUES (?, ?)', 'one', path.join(sourceDir, 'library', 'missing.cbz'))
  await database.close()
  const bootstrap = await resolveDesktopBootstrap(f)
  assert.equal(bootstrap.dataDir, sourceDir)
  assert.equal(bootstrap.migration, null)
  assert.equal(bootstrap.requiresFormatUpgrade, true)
  assert.equal(fs.existsSync(path.join(sourceDir, 'database.sqlite')), true)
  assert.equal(fs.existsSync(path.join(f.profileDir, 'runtime.json')), false)
})

test('desktop migration exits through a clean relaunch after progress, and idle guards cover registry and coordinator', async t => {
  const f = fixture(t), sourceDir = path.join(f.root, 'source'), targetDir = path.join(f.root, 'target')
  fs.mkdirSync(sourceDir)
  fs.writeFileSync(path.join(sourceDir, 'setting.json'), '{}')
  const events = [], relaunches = []
  let quit = 0
  class FixtureWindow {
    constructor() { this.webContents = { send: (channel, event) => { assert.equal(channel, 'data-migration:progress'); events.push(event) } } }
    async loadFile(filename) { assert.ok(fs.existsSync(filename)) }
    isDestroyed() { return false }
    setProgressBar() {}
    setClosable() {}
    on() {}
  }
  const result = await runDesktopMigration({ app: { relaunch: value => relaunches.push(value), quit: () => quit++ }, BrowserWindow: FixtureWindow,
    bootstrap: { profileDir: f.profileDir, migration: { sourceDir, targetDir } }, argv: ['app.js', `--migrate-data-dir=${targetDir}`] })
  assert.equal(result.completed, true)
  assert.deepEqual(relaunches, [{ args: ['app.js', '--cleanup-old-dir', sourceDir] }])
  assert.equal(quit, 1)
  assert.ok(events.some(event => event.phase === 'switch'))
  assertMigrationIdle({ taskRegistry: { snapshot: () => ({ tasks: [] }) }, coordinator: { getState: () => ({ auditRunning: false, mutationCount: 0 }) } })
  for (const [tasks, state] of [[['scan'], {}], [[], { auditRunning: true }], [[], { mutationCount: 1 }]]) {
    assert.throws(() => assertMigrationIdle({ taskRegistry: { snapshot: () => ({ tasks }) }, coordinator: { getState: () => state } }), /BUSY/)
  }
})

test('a failed migration can select another empty directory from the progress window', async t => {
  const f = fixture(t), sourceDir = path.join(f.root, 'source'), targetDir = path.join(f.root, 'occupied'), alternative = path.join(f.root, 'alternative')
  fs.mkdirSync(sourceDir); fs.mkdirSync(targetDir)
  fs.writeFileSync(path.join(sourceDir, 'setting.json'), '{}')
  fs.writeFileSync(path.join(targetDir, 'existing'), 'keep')
  const handlers = new Map(), events = [], relaunches = []
  let window
  class FixtureWindow {
    constructor() { window = this; this.webContents = { send: (_channel, value) => events.push(value) } }
    async loadFile() {}
    isDestroyed() { return false }
    setProgressBar() {}
    setClosable() {}
    on() {}
  }
  const result = await runDesktopMigration({ app: { relaunch: value => relaunches.push(value), quit() {} }, BrowserWindow: FixtureWindow,
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), removeHandler: channel => handlers.delete(channel) },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [alternative] }) },
    bootstrap: { profileDir: f.profileDir, migration: { sourceDir, targetDir } }, argv: ['app.js'] })
  assert.equal(result.completed, false)
  assert.ok(events.some(event => event.phase === 'failure'))
  const next = await handlers.get('data-migration:select-directory')({ sender: window.webContents })
  assert.equal(next.completed, true)
  assert.equal(next.dataDir, alternative)
  assert.equal(relaunches.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.profileDir, 'runtime.json'))).dataDir, alternative)
  assert.equal(fs.readFileSync(path.join(targetDir, 'existing'), 'utf8'), 'keep')
})
