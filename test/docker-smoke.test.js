const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createServer } = require('../server/index.js')
const { runSmoke } = require('../scripts/docker-smoke.cjs')

test('Docker starts through the Web format bootstrap and keeps the data mounts', async () => {
  const dockerfile = await fs.readFile(path.join(__dirname, '..', 'Dockerfile'), 'utf8')
  const compose = await fs.readFile(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8')
  const packageJson = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf8'))
  const serverSource = await fs.readFile(path.join(__dirname, '..', 'server/index.js'), 'utf8')
  assert.match(dockerfile, /CMD \["node", "scripts\/web-bootstrap\.cjs"\]/)
  assert.match(compose, /- "\.\/data:\/data"/)
  assert.match(compose, /\/volume3\/homes\/Dancho\/备份\/EhViewer:\/volume3\/homes\/Dancho\/备份\/EhViewer/)
  assert.equal(packageJson.scripts.web, undefined)
  assert.equal(packageJson.scripts['web:start'], undefined)
  assert.equal(packageJson.scripts['data:migrate'], undefined)
  assert.equal(packageJson.scripts['data:migrate:desktop'], undefined)
  assert.equal(packageJson.scripts['data:migrate:paths'], undefined)
  assert.doesNotMatch(serverSource, /if \(require\.main === module\)/)
  for (const filename of ['scripts/migrate-data.cjs', 'scripts/migrate-desktop-store.cjs', 'scripts/migrate-library-paths.cjs']) {
    await assert.rejects(fs.access(path.join(__dirname, '..', filename)), { code: 'ENOENT' })
    assert.equal(packageJson.build.files.includes(filename), false)
  }
})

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
