const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')

test('Sequelize models match the migrated two-table schema', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-phase2-models-'))
  const Manga = prepareMangaModel(path.join(root, 'database.sqlite'))
  const Metadata = prepareMetadataModel(path.join(root, 'metadata.sqlite'))
  t.after(async () => {
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
    await fs.rm(root, { recursive: true, force: true })
  })

  await Promise.all([Manga.sync(), Metadata.sync()])

  const mangaColumns = await Manga.sequelize.query('PRAGMA table_info("Mangas")')
  const metadataColumns = await Metadata.sequelize.query('PRAGMA table_info("Metadata")')
  const mangaIndexes = await Manga.sequelize.query('PRAGMA index_list("Mangas")')
  const metadataIndexes = await Metadata.sequelize.query('PRAGMA index_list("Metadata")')
  const mangaColumnRows = mangaColumns[0]
  const metadataColumnRows = metadataColumns[0]
  const mangaIndexRows = mangaIndexes[0]
  const metadataIndexRows = metadataIndexes[0]

  assert.equal(mangaColumnRows.find(column => column.name === 'metadataKey').pk, 0)
  assert.equal(metadataColumnRows.find(column => column.name === 'sourceKey').pk, 1)
  assert.equal(metadataColumnRows.find(column => column.name === 'hash').pk, 0)
  assert.equal(mangaIndexRows.some(index => index.name === 'Mangas_metadataKey_idx' && index.unique === 0), true)
  assert.equal(metadataIndexRows.some(index => index.name === 'Metadata_hash_idx' && index.unique === 0), true)

  await Metadata.create({ sourceKey: 'exhentai:1:token', hash: 'same-content', title: 'Source' })
  await Manga.create({ id: 'manga-1', metadataKey: 'exhentai:1:token', hash: 'same-content', filepath: '/library/book.cbz' })
  assert.equal((await Metadata.findByPk('exhentai:1:token')).title, 'Source')
  assert.equal((await Manga.findByPk('manga-1')).metadataKey, 'exhentai:1:token')
})
