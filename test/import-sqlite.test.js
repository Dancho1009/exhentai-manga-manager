const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Worker } = require('worker_threads')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')

const indexSource = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
const section = (start, end) => {
  const startIndex = indexSource.indexOf(start)
  assert.notEqual(startIndex, -1, `missing entry ${start}`)
  const endIndex = indexSource.indexOf(end, startIndex)
  assert.notEqual(endIndex, -1, `missing boundary ${end}`)
  return indexSource.slice(startIndex, endIndex)
}

test('desktop database loading delegates effective reads to the shared library application', () => {
  const source = section('const loadBookListFromDatabase = async () => {', 'const prepareImportSqliteCopy =')
  assert.match(source, /desktopLibrary\.load\(\{\s*scan:\s*false/)
  assert.doesNotMatch(source, /metadataMap|hashGroups|conflictingHashes|Metadata\.upsert/)
})

test('legacy book-list fallback inserts only local Manga fields', () => {
  const source = section('const saveBookListToDatabase = async (data) => {', 'const prepareImportSqliteCopy =')
  assert.match(source, /localFields = \[/)
  assert.match(source, /Manga\.bulkCreate\(localRows\)/)
  assert.doesNotMatch(source, /Manga\.bulkCreate\(data\)/)
  assert.doesNotMatch(source, /title_jpn|filecount|posted|filesize|category|tags/)
})

test('SQLite import saves an explicit metadata patch through the shared library application', () => {
  const source = section('const runImportSqliteWorkers = async ({ sqlitePath, bookList }) => {', 'const setProgressBar =')
  assert.match(source, /desktopLibrary\.saveBook\(/)
  assert.doesNotMatch(source, /saveBookToDatabase\(/)
  assert.doesNotMatch(source, /Metadata\.upsert|Manga\.findAll\(\{ where: \{ hash/)
})

test('SQLite import worker returns source URL data without deriving identity from local hash', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-import-worker-'))
  const externalPath = path.join(root, 'ehviewer.sqlite')
  const bookPath = path.join(root, 'Book')
  await fs.promises.mkdir(bookPath)
  await fs.promises.writeFile(path.join(bookPath, '.ehviewer'), 'VERSION2\nFixture title\n123456\nabcdef1234\n')
  const database = await open({ filename: externalPath, driver: sqlite3.Database })
  await database.exec('CREATE TABLE gallery (gid TEXT, token TEXT, title TEXT, title_jpn TEXT, torrents TEXT, thumb TEXT, language TEXT, filecount INTEGER, rating REAL, posted INTEGER, filesize INTEGER, category TEXT)')
  await database.run('INSERT INTO gallery(gid, token, title, title_jpn, filecount, rating, posted, filesize, category) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['123456', 'abcdef1234', 'Imported title', 'Imported JP', 12, 4.5, 100, 2048, 'Manga'])
  await database.close()
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))

  const messages = []
  await new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '..', 'modules', 'import_sqlite_worker.js'), {
      workerData: {
        workerId: 0,
        sqlitePath: externalPath,
        tempPath: root,
        sevenZipPath: null,
        bookList: [{ id: 'book-1', status: 'non-tag', filepath: bookPath, type: 'folder', title: 'local-name', coverHash: 'local-hash' }]
      }
    })
    worker.on('message', message => {
      messages.push(message)
      if (message.type === 'error') reject(new Error(message.error))
      if (message.type === 'done') resolve()
    })
    worker.on('error', reject)
  })
  const matched = messages.find(message => message.type === 'matched')
  assert.equal(matched.bookId, 'book-1')
  assert.equal(matched.metadata.title, 'Imported title')
  assert.equal(matched.metadata.url, 'https://exhentai.org/g/123456/abcdef1234/')
})

test('SQLite import worker accepts cancel before starting the next book and reports actual completion', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-import-worker-cancel-'))
  const externalPath = path.join(root, 'ehviewer.sqlite')
  const bookPath = path.join(root, 'Book')
  await fs.promises.mkdir(bookPath)
  const database = await open({ filename: externalPath, driver: sqlite3.Database })
  await database.exec('CREATE TABLE gallery (gid TEXT, token TEXT, title TEXT, title_jpn TEXT, torrents TEXT, thumb TEXT, language TEXT, filecount INTEGER, rating REAL, posted INTEGER, filesize INTEGER, category TEXT)')
  await database.close()
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))

  const worker = new Worker(path.join(__dirname, '..', 'modules', 'import_sqlite_worker.js'), {
    workerData: {
      workerId: 0,
      sqlitePath: externalPath,
      tempPath: root,
      sevenZipPath: null,
      bookList: [1, 2, 3].map(id => ({ id: `book-${id}`, status: 'non-tag', filepath: bookPath, type: 'folder', title: `book-${id}`, coverHash: '' }))
    }
  })
  worker.postMessage({ type: 'cancel' })
  const done = await new Promise((resolve, reject) => {
    worker.on('message', message => {
      if (message.type === 'error') reject(new Error(message.error))
      if (message.type === 'done') resolve(message)
    })
    worker.on('error', reject)
  })

  assert.equal(done.status, 'cancelled')
  assert.ok(done.completedCount < 3)
  assert.equal(typeof done.matchedCount, 'number')
})
