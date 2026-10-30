const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathIdentityKey } = require('../modules/runtime/app_runtime.js')
const { ensureMangaPathFields } = require('../modules/database.js')

test('Windows library path identity ignores server and share casing', () => {
  const upper = String.raw`\\DANCHO_NAS\HOME\备份\EhViewer\Library\EhViewer\book.zip`
  const lower = String.raw`\\Dancho_NAS\home\备份\EhViewer\Library\EhViewer\book.zip`
  assert.equal(pathIdentityKey(upper), pathIdentityKey(lower))
  assert.notEqual(pathIdentityKey('/library/Book.zip'), pathIdentityKey('/library/book.zip'))
})

test('path migration does not rewrite a Windows path that differs only by casing', async () => {
  const libraryRoot = String.raw`\\Dancho_NAS\home\备份\EhViewer\Library`
  const row = {
    id: 'book-1',
    filepath: String.raw`\\DANCHO_NAS\HOME\备份\EhViewer\Library\EhViewer\book.zip`,
    relativePath: 'EhViewer/book.zip',
    libraryKey: 'default'
  }
  const updates = []
  const Manga = {
    ensurePathSchema: async () => {},
    findAll: async () => [row],
    update: async values => updates.push(values)
  }

  assert.equal(await ensureMangaPathFields(Manga, { libraryRoot }), 0)
  assert.deepEqual(updates, [])
  assert.equal(path.win32.normalize(row.filepath), path.win32.normalize(String.raw`\\DANCHO_NAS\HOME\备份\EhViewer\Library\EhViewer\book.zip`))
})
