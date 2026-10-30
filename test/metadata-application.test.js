const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createMetadataApplication } = require('../modules/metadata_application.js')

test('shared metadata application validates remote requests and preserves response text contracts', async () => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-metadata-'))
  const calls = []
  const app = createMetadataApplication({
    getSetting: () => ({ proxy: '' }),
    storePath,
    fetchImpl: async (url, options) => {
      calls.push({ url, options })
      return { ok: true, text: async () => options.method === 'POST' ? 'post-result' : 'page-result' }
    }
  })
  try {
    assert.equal(await app.getPage({ url: 'https://github.com/EhTagTranslation/Database/releases/latest/download/db.text.json' }), 'page-result')
    assert.equal(await app.postData({ url: 'https://api.e-hentai.org/api.php', data: { method: 'gdata' } }), 'post-result')
    assert.equal(calls[0].options.method, 'GET')
    assert.equal(calls[1].options.method, 'POST')
    assert.equal(calls[1].options.body, JSON.stringify({ method: 'gdata' }))
    await assert.rejects(app.getPage({ url: 'http://127.0.0.1/private' }), error => error.code === 'INVALID_EHENTAI_URL')
  } finally {
    await fs.rm(storePath, { recursive: true, force: true })
  }
})
