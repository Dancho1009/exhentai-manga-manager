const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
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
