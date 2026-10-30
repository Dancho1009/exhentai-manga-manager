const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
const { migrateData } = require('../scripts/migrate-data.cjs')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')

test('data migration writes metadata into the Docker metadata volume layout', async () => {
  const fixture = await createFixture([{ id: 'migration-book' }])
  const target = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-migrated-'))
  await fs.rm(target, { recursive: true, force: true })
  await fs.writeFile(path.join(fixture.root, 'setting.json'), JSON.stringify({ library: fixture.library, metadataPath: fixture.root }))
  try {
    const result = await migrateData({ from: fixture.root, to: target, apply: true })
    const metadataTarget = path.join(target, 'metadata', 'metadata.sqlite')
    assert.equal(result.metadataOutput, path.join(target, 'metadata'))
    await fs.access(metadataTarget)
    await assert.rejects(fs.access(path.join(target, 'metadata.sqlite')))
    const setting = JSON.parse(await fs.readFile(path.join(target, 'setting.json'), 'utf8'))
    assert.equal(setting.metadataPath, '/metadata')

    const Manga = prepareMangaModel(path.join(target, 'database.sqlite'))
    const Metadata = prepareMetadataModel(metadataTarget)
    await Promise.all([Manga.sync(), Metadata.sync()])
    assert.equal(await Manga.count(), 1)
    assert.equal(await Metadata.count(), 1)
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
  } finally {
    await fs.rm(target, { recursive: true, force: true })
    await fixture.cleanup()
  }
})
