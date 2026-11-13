const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { bootstrap } = require('../scripts/web-bootstrap.cjs')

const makeDataDir = async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-web-bootstrap-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return path.join(root, 'data')
}

test('Web bootstrap starts directly for canonical and empty stores', async t => {
  const dataDir = await makeDataDir(t)
  await fs.mkdir(dataDir)
  const started = []
  let upgrades = 0
  const startServer = async options => { started.push(options.dataDir); return { started: true } }
  const inspectStoreFormat = async () => ({ status: 'canonical', reasons: [], counts: {} })
  const upgradeStoreFormat = async () => { upgrades += 1 }

  const result = await bootstrap({ dataDir, inspectStoreFormat, upgradeStoreFormat, startServer, log: () => {} })

  assert.deepEqual(result, { started: true })
  assert.deepEqual(started, [path.resolve(dataDir)])
  assert.equal(upgrades, 0)
})

test('Web bootstrap starts directly for an empty data directory', async t => {
  const dataDir = await makeDataDir(t)
  const started = []
  const result = await bootstrap({
    dataDir,
    inspectStoreFormat: async () => ({ status: 'empty', reasons: [], counts: {} }),
    upgradeStoreFormat: async () => { throw new Error('empty stores must not upgrade') },
    startServer: async options => { started.push(options.dataDir); return { started: true } },
    log: () => {}
  })
  assert.deepEqual(result, { started: true })
  assert.deepEqual(started, [path.resolve(dataDir)])
})

test('Web bootstrap upgrades legacy data before starting the server', async t => {
  const dataDir = await makeDataDir(t)
  await fs.mkdir(dataDir)
  await fs.writeFile(path.join(dataDir, 'legacy.txt'), 'source')
  const phases = []
  const inspectStoreFormat = async options => {
    phases.push(['inspect', options.storeDir])
    return { status: 'upgrade-required', reasons: ['legacy'], counts: {} }
  }
  const upgradeStoreFormat = async options => {
    phases.push(['upgrade', options.sourceDir, options.stagingDir])
    await fs.writeFile(path.join(options.stagingDir, 'canonical.txt'), 'upgraded')
    return { completed: true }
  }
  const startServer = async options => {
    phases.push(['start', options.dataDir])
    assert.equal(await fs.readFile(path.join(options.dataDir, 'canonical.txt'), 'utf8'), 'upgraded')
    await assert.rejects(fs.access(path.join(options.dataDir, 'legacy.txt')))
    return { started: true }
  }

  const result = await bootstrap({ dataDir, inspectStoreFormat, upgradeStoreFormat, startServer, log: () => {} })

  assert.deepEqual(result, { started: true })
  assert.equal(phases[0][0], 'inspect')
  assert.equal(phases[1][0], 'upgrade')
  assert.equal(phases[2][0], 'start')
  assert.notEqual(phases[1][1], path.resolve(dataDir))
  assert.ok(phases[1][2].startsWith(`${path.resolve(dataDir)}${path.sep}`))
})

test('Web bootstrap keeps source data and does not start when upgrade fails', async t => {
  const dataDir = await makeDataDir(t)
  await fs.mkdir(dataDir)
  const source = path.join(dataDir, 'legacy.txt')
  await fs.writeFile(source, 'source')
  let started = false
  const upgradeError = new Error('upgrade failed')

  await assert.rejects(
    bootstrap({
      dataDir,
      inspectStoreFormat: async () => ({ status: 'upgrade-required', reasons: ['legacy'], counts: {} }),
      upgradeStoreFormat: async () => { throw upgradeError },
      startServer: async () => { started = true },
      log: () => {}
    }),
    error => error === upgradeError
  )

  assert.equal(started, false)
  assert.equal(await fs.readFile(source, 'utf8'), 'source')
  assert.equal((await fs.readdir(dataDir)).includes('legacy.txt'), true)
  assert.equal((await fs.readdir(dataDir)).some(name => name.startsWith('.web-format-upgrade-')), false)
  assert.equal((await fs.readdir(dataDir)).some(name => name.startsWith('.web-format-source-')), false)
})

test('Web bootstrap restores a unique interrupted source backup before inspecting the store', async t => {
  const dataDir = await makeDataDir(t)
  await fs.mkdir(dataDir)
  const sourceBackup = path.join(dataDir, '.web-format-source-interrupted')
  const staging = path.join(dataDir, '.web-format-upgrade-interrupted')
  await fs.mkdir(sourceBackup)
  await fs.mkdir(staging)
  await fs.writeFile(path.join(sourceBackup, 'legacy.txt'), 'source')
  await fs.writeFile(path.join(staging, 'partial.txt'), 'partial')
  let inspected = false
  let started = false

  await bootstrap({
    dataDir,
    inspectStoreFormat: async options => {
      inspected = true
      assert.equal(await fs.readFile(path.join(options.storeDir, 'legacy.txt'), 'utf8'), 'source')
      return { status: 'empty', reasons: [], counts: {} }
    },
    startServer: async () => { started = true; return { started: true } },
    log: () => {}
  })

  assert.equal(inspected, true)
  assert.equal(started, true)
  assert.equal(await fs.readFile(path.join(dataDir, 'legacy.txt'), 'utf8'), 'source')
  await assert.rejects(fs.access(staging))
  await assert.rejects(fs.access(sourceBackup))
})

test('Web bootstrap refuses ambiguous interrupted source backups', async t => {
  const dataDir = await makeDataDir(t)
  await fs.mkdir(dataDir)
  await fs.mkdir(path.join(dataDir, '.web-format-source-one'))
  await fs.mkdir(path.join(dataDir, '.web-format-source-two'))
  let started = false

  await assert.rejects(
    bootstrap({
      dataDir,
      inspectStoreFormat: async () => ({ status: 'empty', reasons: [], counts: {} }),
      startServer: async () => { started = true },
      log: () => {}
    }),
    { message: 'WEB_FORMAT_RECOVERY_AMBIGUOUS' }
  )
  assert.equal(started, false)
})

test('Web bootstrap preserves all source entries when staging fails partway', async t => {
  const dataDir = await makeDataDir(t)
  await fs.mkdir(dataDir)
  await fs.writeFile(path.join(dataDir, 'a.txt'), 'a')
  await fs.writeFile(path.join(dataDir, 'b.txt'), 'b')
  const rename = fs.rename
  let started = false
  t.mock.method(fs, 'rename', async (source, target) => {
    if (path.basename(source) === 'b.txt' && path.basename(path.dirname(target)).startsWith('.web-format-source-')) {
      throw new Error('fixture rename failed')
    }
    return rename(source, target)
  })

  await assert.rejects(
    bootstrap({
      dataDir,
      inspectStoreFormat: async () => ({ status: 'upgrade-required', reasons: ['legacy'], counts: {} }),
      upgradeStoreFormat: async () => { throw new Error('upgrade must not start') },
      startServer: async () => { started = true },
      log: () => {}
    }),
    { message: 'fixture rename failed' }
  )
  assert.equal(started, false)
  assert.equal(await fs.readFile(path.join(dataDir, 'a.txt'), 'utf8'), 'a')
  assert.equal(await fs.readFile(path.join(dataDir, 'b.txt'), 'utf8'), 'b')
  assert.equal((await fs.readdir(dataDir)).some(name => name.startsWith('.web-format-source-')), false)
})
