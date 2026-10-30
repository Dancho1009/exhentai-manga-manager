const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createServer } = require('../server/index.js')
const { runSmoke } = require('../scripts/docker-smoke.cjs')

test('Docker smoke probe verifies health, authenticated HTTP, and initial SSE state', async t => {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-docker-smoke-'))
  const instance = createServer({ storePath, authToken: 'smoke-password', staticRoot: path.join(storePath, 'missing-dist') })
  await instance.runtime.ready
  const server = await new Promise(resolve => {
    const listener = instance.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(async () => {
    await instance.close()
    await new Promise(resolve => server.close(resolve))
    await fs.rm(storePath, { recursive: true, force: true })
  })
  const result = await runSmoke({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'smoke-password', attempts: 2, intervalMs: 1 })
  assert.deepEqual(result.events, ['audit:state', 'ai:state'])
  assert.equal(result.health, 'ok')
  assert.equal(result.state, 200)
  assert.equal(result.runtime, 200)
})
