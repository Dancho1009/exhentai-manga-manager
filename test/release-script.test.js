const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const vm = require('node:vm')
const { parseMode, createReleasePaths } = require('../scripts/release.cjs')

test('release script accepts the documented modes', () => {
  assert.equal(parseMode(['docker']), 'docker')
  assert.equal(parseMode(['desktop']), 'desktop')
  assert.equal(parseMode(['all']), 'all')
  assert.equal(parseMode([]), 'all')
})

test('release paths stay under the versioned release directory', () => {
  const paths = createReleasePaths({ rootPath: 'D:/project', version: '1.6.16' })
  assert.equal(paths.releaseRoot, path.resolve('D:/project/out/release/1.6.16'))
  assert.equal(paths.dockerRoot, path.join(paths.releaseRoot, 'docker'))
  assert.equal(paths.imageTar, path.join(paths.dockerRoot, 'exhentai-manga-manager-web.tar'))
  assert.equal(paths.composeFile, path.join(paths.dockerRoot, 'docker-compose.yml'))
  assert.equal(paths.dataRoot, path.join(paths.dockerRoot, 'data'))
  assert.equal(paths.desktopRoot, path.join(paths.releaseRoot, 'desktop'))
  assert.equal(paths.desktopDataRoot, path.join(paths.desktopRoot, 'data'))
})

test('release script rejects unknown modes', () => {
  assert.throws(() => parseMode(['package']), /INVALID_RELEASE_MODE/)
})

const releaseFixture = (t, { copyFailure, buildFailure } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emm-release-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.6.16' }))
  fs.writeFileSync(path.join(root, 'docker-compose.yml'), 'services: {}\n')
  const commands = []
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(require.resolve('../scripts/release.cjs'), 'utf8'), {
    module, __dirname: path.join(root, 'scripts'),
    process,
    require: name => {
      if (name === 'node:fs') return {
        ...fs,
        renameSync: () => { throw Object.assign(new Error('release directory rename denied'), { code: 'EPERM' }) },
        cpSync: (source, target, options) => {
          if (copyFailure) {
            fs.mkdirSync(target, { recursive: true })
            fs.writeFileSync(path.join(target, 'partial.tar'), 'incomplete')
            throw copyFailure
          }
          return fs.cpSync(source, target, options)
        }
      }
      if (name === 'node:child_process') return {
        execFileSync: (file, args) => {
          commands.push([file, ...args])
          if (buildFailure && file === 'docker' && args[0] === 'build') throw buildFailure
          if (file === 'docker' && args[0] === 'save') fs.writeFileSync(args[2], 'fixture image')
          if (args[0] === 'node_modules/electron-builder/cli.js') {
            const output = args.find(arg => arg.startsWith('--config.directories.output=')).split('=')[1]
            fs.mkdirSync(output, { recursive: true })
            fs.writeFileSync(path.join(output, 'Manager Setup.exe'), 'fixture installer')
            fs.writeFileSync(path.join(output, 'Manager Portable.exe'), 'fixture portable')
          }
        },
        spawnSync: () => ({ status: 0 })
      }
      return require(name)
    }
  })
  return { api: module.exports, root, commands }
}

test('all release publishes complete Docker and desktop artifacts when directory renames are denied', t => {
  const fixture = releaseFixture(t)
  const paths = fixture.api.runRelease('all')
  assert.equal(fs.readFileSync(path.join(paths.dockerRoot, 'exhentai-manga-manager-web.tar'), 'utf8'), 'fixture image')
  assert.equal(fs.readFileSync(path.join(paths.desktopRoot, 'Manager Setup.exe'), 'utf8'), 'fixture installer')
  assert.equal(fs.readFileSync(path.join(paths.desktopRoot, 'Manager Portable.exe'), 'utf8'), 'fixture portable')
  assert.ok(fs.existsSync(path.join(paths.dockerRoot, 'docker-compose.yml')))
  assert.deepEqual(fs.readdirSync(paths.dataRoot), [])
  assert.deepEqual(fs.readdirSync(paths.desktopDataRoot), [])
  assert.ok(fixture.commands.findIndex(args => args[0] === 'docker' && args[1] === 'save') < fixture.commands.findIndex(args => args[1] === 'node_modules/vite/bin/vite.js'))
  assert.deepEqual(fs.readdirSync(path.join(fixture.root, 'out', 'release')), ['1.6.16'])
})

test('desktop release publishes without Docker when directory renames are denied', t => {
  const fixture = releaseFixture(t)
  const paths = fixture.api.runRelease('desktop')
  assert.ok(fs.existsSync(path.join(paths.desktopRoot, 'Manager Portable.exe')))
  assert.equal(fixture.commands.some(args => args[0] === 'docker'), false)
})

test('failed artifact copies remove partial output and stop all release before desktop', t => {
  const failure = Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' })
  const fixture = releaseFixture(t, { copyFailure: failure })
  assert.throws(() => fixture.api.runRelease('all'), error => error === failure)
  assert.equal(fs.existsSync(fixture.api.createReleasePaths().dockerRoot), false)
  assert.equal(fixture.commands.some(args => args[1] === 'node_modules/vite/bin/vite.js'), false)
  assert.deepEqual(fs.readdirSync(path.join(fixture.root, 'out', 'release')), ['1.6.16'])
})

test('a failed build preserves the previous release output', t => {
  const failure = new Error('fixture Docker build failed')
  const fixture = releaseFixture(t, { buildFailure: failure })
  const paths = fixture.api.createReleasePaths()
  fs.mkdirSync(paths.dockerRoot, { recursive: true })
  fs.writeFileSync(paths.imageTar, 'previous image')
  assert.throws(() => fixture.api.runRelease('docker'), error => error === failure)
  assert.equal(fs.readFileSync(paths.imageTar, 'utf8'), 'previous image')
  assert.deepEqual(fs.readdirSync(path.join(fixture.root, 'out', 'release')), ['1.6.16'])
})
