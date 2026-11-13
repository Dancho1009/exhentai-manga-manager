const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeSettingPathRefs, resolveSettingPath, isPathRef } = require('../modules/runtime/path_refs.js')

test('normalizes paths inside the store to the data root reference', () => {
  const storePath = 'C:\\Users\\Dancho\\AppData\\Roaming\\emm-data'
  const setting = { library: 'C:\\Users\\Dancho\\AppData\\Roaming\\emm-data\\Library' }
  const normalized = normalizeSettingPathRefs(setting, storePath)

  assert.deepEqual(normalized.library, { root: '$data', relative: 'Library' })
  assert.equal(setting.library, 'C:\\Users\\Dancho\\AppData\\Roaming\\emm-data\\Library')
  assert.equal(resolveSettingPath(normalized.library, storePath), setting.library)
})

test('normalizes external paths to an external root and relative suffix', () => {
  const storePath = 'C:\\Users\\Dancho\\AppData\\Roaming\\emm-data'
  const setting = {
    library: '\\\\Dancho_NAS\\home\\备份\\EhViewer\\Library',
    metadataPath: '\\\\Dancho_NAS\\home\\备份\\EhViewer\\Metadata'
  }
  const normalized = normalizeSettingPathRefs(setting, storePath)

  assert.deepEqual(normalized.library, { root: '\\\\Dancho_NAS\\home\\备份\\EhViewer', relative: 'Library' })
  assert.deepEqual(normalized.metadataPath, { root: '\\\\Dancho_NAS\\home\\备份\\EhViewer', relative: 'Metadata' })
  assert.equal(resolveSettingPath(normalized.library, storePath), setting.library)
  assert.equal(resolveSettingPath(normalized.metadataPath, storePath), setting.metadataPath)
})

test('normalizes relative settings against the current store', () => {
  const storePath = 'C:\\Users\\Dancho\\AppData\\Roaming\\emm-data'
  const normalized = normalizeSettingPathRefs({ defaultQuarantineRoot: 'DedupeReview' }, storePath)

  assert.deepEqual(normalized.defaultQuarantineRoot, { root: '$data', relative: 'DedupeReview' })
  assert.equal(resolveSettingPath(normalized.defaultQuarantineRoot, storePath), `${storePath}\\DedupeReview`)
})

test('preserves unrelated settings and recognizes references', () => {
  const normalized = normalizeSettingPathRefs({ language: 'zh-CN', library: { root: '$data', relative: 'Library' } }, 'C:\\data')

  assert.deepEqual(normalized, { language: 'zh-CN', library: { root: '$data', relative: 'Library' } })
  assert.equal(isPathRef(normalized.library), true)
})
