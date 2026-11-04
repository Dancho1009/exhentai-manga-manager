const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const express = require('express')
const { pathToFileURL } = require('url')
const { createLanraragiRouter } = require('../server/lanraragi.js')

const request = (server, pathname, options = {}) => new Promise((resolve, reject) => {
  const address = server.address()
  const request = http.request({ hostname: '127.0.0.1', port: address.port, path: pathname, method: options.method || 'GET' }, response => {
    const chunks = []
    response.on('data', chunk => chunks.push(chunk))
    response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }))
  })
  request.on('error', reject)
  request.end()
})

test('LAN hash routes preserve unique behavior and require Manga.id for ambiguous hashes', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-lan-compat-'))
  const imagePath = path.join(root, 'page.jpg')
  await fs.promises.writeFile(imagePath, 'page')
  const books = [
    { id: 'one', hash: 'shared', filepath: path.join(root, 'one.cbz'), pageCount: 1, title: 'One', url: 'https://exhentai.org/g/1/one/' },
    { id: 'two', hash: 'shared', filepath: path.join(root, 'two.cbz'), pageCount: 1, title: 'Two', url: 'https://exhentai.org/g/2/two/' },
    { id: 'unique', hash: 'unique', filepath: path.join(root, 'unique.cbz'), pageCount: 1, title: 'Unique', url: 'https://exhentai.org/g/3/unique/' }
  ]
  const runtime = {
    books: { getEffectiveBooks: async () => books },
    library: { reader: async ({ bookId }) => ({ images: [{ filepath: pathToFileURL(imagePath).toString(), bookId }] }) }
  }
  const app = express()
  app.use('/api', createLanraragiRouter(runtime))
  const server = await new Promise(resolve => {
    const value = app.listen(0, () => resolve(value))
  })
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  assert.equal((await request(server, '/api/archives/unique/metadata')).status, 200)
  assert.equal((await request(server, '/api/archives/shared/metadata')).status, 409)
  const selected = await request(server, '/api/archives/shared/metadata?mangaId=two')
  assert.equal(selected.status, 200)
  assert.equal(JSON.parse(selected.body).url, books[1].url)
  const files = await request(server, '/api/archives/shared/files?mangaId=two')
  assert.equal(files.status, 200)
  assert.match(JSON.parse(files.body).pages[0], /mangaId=two/)
  const page = await request(server, '/api/archives/shared/page?path=1&mangaId=two')
  assert.equal(page.status, 200)
  assert.equal(page.body.toString(), 'page')
})

test('collection and desktop LAN entry contracts do not silently choose a hash peer', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.vue'), 'utf8')
  const indexSource = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  assert.match(appSource, /String\(book\.id\) === String\(hash_id\)/)
  assert.match(appSource, /matches\.length === 1/)
  assert.match(appSource, /booksByHash/)
  assert.match(indexSource, /mangaId/)
  assert.match(indexSource, /findAll\(\{\s*where:\s*\{\s*hash/)
})
