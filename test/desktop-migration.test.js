const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { normalRelaunchArgs } = require('../modules/runtime/desktop_bootstrap.js')
const { runDesktopMigration, promptDesktopCleanup, createFormatUpgradeWindow } = require('../modules/runtime/desktop_migration.js')

const fixture = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emm-cleanup-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('normalRelaunchArgs removes migration and one-time cleanup arguments', () => {
  assert.deepEqual(normalRelaunchArgs([
    'app.js', '--migrate-data-dir', 'old', '--cleanup-old-dir', 'backup', '--other',
    '--migrate-data-dir=stale', '--cleanup-old-dir=stale-backup'
  ]), ['app.js', '--other'])
})

test('format upgrade window passes a mode query to the migration renderer', async () => {
  let loadOptions
  class FixtureWindow {
    constructor(options) { assert.equal(options.title, '升级运行时数据') }
    async loadFile(_filename, options) { loadOptions = options }
  }
  await createFormatUpgradeWindow(FixtureWindow)
  assert.deepEqual(loadOptions, { query: { mode: 'format' } })
})

test('format migration renderer uses upgrade wording from its mode query', () => {
  const elements = new Map(['#phase', '#message', '#select-directory', '#progress', '#count'].map(selector => [selector, {
    textContent: '', hidden: false, value: '', max: 0,
    removeAttribute(name) { if (name === 'value') this.value = '' },
    addEventListener() {}
  }]))
  const document = { title: '', body: { classList: { toggle() {} } }, querySelector: selector => elements.get(selector) }
  let onProgress
  const context = {
    URLSearchParams,
    location: { search: '?mode=format' },
    document,
    window: { migrationApi: { onProgress: listener => { onProgress = listener }, selectDirectory() {} } }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'modules/runtime/migration-renderer.js'), 'utf8'), context)
  assert.equal(document.title, '升级运行时数据')
  assert.equal(elements.get('#phase').textContent, '正在准备格式升级')
  assert.equal(elements.get('#message').textContent, '正在读取应用数据格式')
  assert.equal(elements.get('#select-directory').hidden, true)
  onProgress({ phase: 'inspect', completed: 1, message: '检查结构化文件 1' })
  assert.equal(elements.get('#phase').textContent, '正在检查数据格式')
})

test('successful desktop migration passes cleanup directory to the next launch', async t => {
  const root = fixture(t), sourceDir = path.join(root, 'source'), targetDir = path.join(root, 'target')
  fs.mkdirSync(sourceDir)
  fs.writeFileSync(path.join(sourceDir, 'setting.json'), '{}')
  const relaunches = []
  const closableStates = []
  class FixtureWindow {
    constructor() { this.webContents = { send() {} } }
    async loadFile() {}
    isDestroyed() { return false }
    setProgressBar() {}
    setClosable(value) { closableStates.push(value) }
    on() {}
  }
  const result = await runDesktopMigration({
    app: { relaunch: options => relaunches.push(options), quit() {} },
    BrowserWindow: FixtureWindow,
    bootstrap: { profileDir: path.join(root, 'profile'), migration: { sourceDir, targetDir } },
    argv: ['app.js', '--migrate-data-dir', targetDir]
  })
  assert.equal(result.completed, true)
  assert.deepEqual(closableStates, [false, true])
  assert.deepEqual(relaunches, [{ args: ['app.js', '--cleanup-old-dir', sourceDir] }])
})

test('directory replacement returns the renamed source backup as cleanup directory', async t => {
  const root = fixture(t), profileDir = path.join(root, 'profile'), sourceDir = path.join(root, 'source')
  const stagingDir = path.join(root, 'staging'), finalDir = path.join(root, 'final')
  fs.mkdirSync(profileDir)
  fs.mkdirSync(sourceDir)
  fs.writeFileSync(path.join(sourceDir, 'setting.json'), '{}')
  const { migrateDesktopStore } = require('../modules/runtime/desktop_migration.js')
  const report = await migrateDesktopStore({ profileDir, sourceDir, targetDir: stagingDir, finalDir })
  assert.equal(report.dataDir, finalDir)
  assert.equal(report.cleanupDir, report.backupDir)
  assert.equal(fs.existsSync(report.cleanupDir), true)
  assert.equal(fs.existsSync(sourceDir), false)
})

test('Electron profile root is not offered as a deletable old store', async t => {
  const root = fixture(t), profileDir = path.join(root, 'profile'), targetDir = path.join(root, 'target')
  fs.mkdirSync(profileDir)
  fs.writeFileSync(path.join(profileDir, 'setting.json'), '{}')
  const { migrateDesktopStore } = require('../modules/runtime/desktop_migration.js')
  const report = await migrateDesktopStore({ profileDir, sourceDir: profileDir, targetDir })
  assert.equal(report.cleanupDir, null)
  assert.equal(fs.existsSync(profileDir), true)
})

test('confirming cleanup deletes the old directory', async t => {
  const root = fixture(t), cleanupDir = path.join(root, 'old')
  fs.mkdirSync(cleanupDir)
  let options
  await promptDesktopCleanup({
    dialog: { showMessageBox: async (_window, value) => { options = value; return { response: 0 } } },
    window: {}, cleanupDir
  })
  assert.equal(options.title, '迁移已完成')
  assert.deepEqual(options.buttons, ['删除旧目录', '暂不删除'])
  assert.equal(options.defaultId, 1)
  assert.equal(fs.existsSync(cleanupDir), false)
})

test('cancelling cleanup keeps the old directory', async t => {
  const root = fixture(t), cleanupDir = path.join(root, 'old')
  fs.mkdirSync(cleanupDir)
  let shown = 0
  await promptDesktopCleanup({
    dialog: { showMessageBox: async () => { shown++; return { response: 1 } } },
    window: {}, cleanupDir
  })
  assert.equal(shown, 1)
  assert.equal(fs.existsSync(cleanupDir), true)
})

test('missing cleanup directory does not show a prompt', async t => {
  const root = fixture(t), cleanupDir = path.join(root, 'missing')
  let shown = 0
  await promptDesktopCleanup({
    dialog: { showMessageBox: async () => { shown++; return { response: 0 } } },
    window: {}, cleanupDir
  })
  assert.equal(shown, 0)
})

test('cleanup failure reports an error without changing the current directory', async t => {
  const root = fixture(t), cleanupDir = path.join(root, 'old')
  fs.mkdirSync(cleanupDir)
  let error
  await promptDesktopCleanup({
    dialog: {
      showMessageBox: async () => ({ response: 0 }),
      showErrorBox: (title, message) => { error = { title, message } }
    },
    window: {}, cleanupDir,
    fsModule: { ...fs, promises: { rm: async () => { throw new Error('cannot remove') } } }
  })
  assert.deepEqual(error, { title: '旧目录删除失败', message: 'cannot remove' })
  assert.equal(fs.existsSync(cleanupDir), true)
})

test('automatic startup without a cleanup argument does not show a prompt', async () => {
  let shown = 0
  await promptDesktopCleanup({
    dialog: { showMessageBox: async () => { shown++ } },
    window: {}, cleanupDir: null
  })
  assert.equal(shown, 0)
})
