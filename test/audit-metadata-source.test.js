const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
const { buildSnapshot } = require('../modules/audit/library_snapshot.js')
const { loadAiBooks } = require('../modules/audit/ai_snapshot.js')
const { analyzeEntityAnomalies } = require('../modules/audit/anomaly_analyzer.js')
const { snapshotMetadataRows } = require('../modules/audit/execution_common.js')
const { metadataFingerprint } = require('../modules/audit/utils.js')
const { normalizeAnomalyReview } = require('../modules/audit/review_validator.js')
const { verifyDedupeItem } = require('../modules/audit/dedupe_verification.js')
const { executeApprovedActions } = require('../modules/audit/action_executor.js')

const makeFixture = async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emm-phase3-source-'))
  const library = path.join(root, 'Library')
  const databasePath = path.join(root, 'database.sqlite')
  const metadataPath = path.join(root, 'metadata.sqlite')
  await fs.promises.mkdir(library)
  const Manga = prepareMangaModel(databasePath)
  const Metadata = prepareMetadataModel(metadataPath)
  await Promise.all([Manga.sync(), Metadata.sync()])
  t.after(async () => {
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  return { root, library, databasePath, metadataPath, Manga, Metadata }
}

const createFolderBook = async (fixture, { id, metadataKey, title, legacyTitle }) => {
  const filepath = path.join(fixture.library, id)
  await fs.promises.mkdir(filepath)
  await fs.promises.writeFile(path.join(filepath, '001.jpg'), id)
  const stat = await fs.promises.stat(filepath)
  await fixture.Manga.create({
    id,
    title: legacyTitle,
    title_jpn: legacyTitle,
    tags: { legacy: [legacyTitle] },
    category: 'legacy-category',
    hash: 'shared-content-hash',
    metadataKey,
    filepath,
    relativePath: id,
    libraryKey: 'default',
    type: 'folder',
    bundleSize: stat.size,
    mtime: stat.mtime.toISOString(),
    status: 'tagged',
    url: `https://exhentai.org/g/${id}/token/`
  })
  await fixture.Metadata.create({
    sourceKey: metadataKey,
    hash: 'shared-content-hash',
    title,
    title_jpn: `${title}-jpn`,
    tags: { artist: [title] },
    category: 'metadata-category',
    url: `https://exhentai.org/g/${id}/token/`
  })
}

test('audit snapshot resolves same content hash through each Manga metadataKey', async t => {
  const fixture = await makeFixture(t)
  await createFolderBook(fixture, { id: 'manga-a', metadataKey: 'exhentai:100:a', title: 'Source A', legacyTitle: 'Legacy A' })
  await createFolderBook(fixture, { id: 'manga-b', metadataKey: 'exhentai:200:b', title: 'Source B', legacyTitle: 'Legacy B' })

  const snapshot = await buildSnapshot({
    library: fixture.library,
    databasePath: fixture.databasePath,
    metadataPath: fixture.metadataPath,
    onProgress: () => {},
    isCancelled: () => false
  })

  assert.deepEqual(Object.fromEntries(snapshot.books.map(book => [book.raw.id, book.effective.title])), {
    'manga-a': 'Source A',
    'manga-b': 'Source B'
  })
})

test('audit snapshot does not expose Manga legacy source columns to runtime consumers', async t => {
  const fixture = await makeFixture(t)
  await createFolderBook(fixture, { id: 'manga-a', metadataKey: 'exhentai:100:a', title: 'Current Source', legacyTitle: 'Legacy Snapshot' })

  const snapshot = await buildSnapshot({
    library: fixture.library,
    databasePath: fixture.databasePath,
    metadataPath: fixture.metadataPath,
    onProgress: () => {},
    isCancelled: () => false
  })

  const raw = snapshot.books[0].raw
  assert.equal(Object.hasOwn(raw, 'title'), false)
  assert.equal(Object.hasOwn(raw, 'title_jpn'), false)
  assert.equal(Object.hasOwn(raw, 'tags'), false)
  assert.equal(snapshot.books[0].effective.title, 'Current Source')
})

test('AI snapshot resolves source metadata by metadataKey without hash peers', async t => {
  const fixture = await makeFixture(t)
  await createFolderBook(fixture, { id: 'manga-a', metadataKey: 'exhentai:100:a', title: 'AI Source A', legacyTitle: 'Legacy A' })
  await createFolderBook(fixture, { id: 'manga-b', metadataKey: 'exhentai:200:b', title: 'AI Source B', legacyTitle: 'Legacy B' })

  const books = await loadAiBooks({ databasePath: fixture.databasePath, metadataPath: fixture.metadataPath })

  assert.deepEqual(Object.fromEntries(books.map(book => [book.id, book.title])), {
    'manga-a': 'AI Source A',
    'manga-b': 'AI Source B'
  })
})

test('audit and AI snapshots resolve canonical library paths instead of the physical filepath column', async t => {
  const fixture = await makeFixture(t)
  const filepath = path.join(fixture.library, 'manga-a')
  await fs.promises.mkdir(filepath)
  await fs.promises.writeFile(path.join(filepath, '001.jpg'), 'manga-a')
  const stat = await fs.promises.stat(filepath)
  await fixture.Manga.create({
    id: 'manga-a', metadataKey: 'exhentai:100:a', hash: 'shared-content-hash',
    filepath: path.join(fixture.root, 'old-library', 'manga-a'), relativePath: 'manga-a', libraryKey: 'fixture',
    type: 'folder', bundleSize: stat.size, mtime: stat.mtime.toISOString(), status: 'tagged',
    url: 'https://exhentai.org/g/100/a/'
  })
  await fixture.Metadata.create({ sourceKey: 'exhentai:100:a', title: 'Canonical source', url: 'https://exhentai.org/g/100/a/' })

  const snapshot = await buildSnapshot({
    library: fixture.library, libraryKey: 'fixture', databasePath: fixture.databasePath, metadataPath: fixture.metadataPath,
    onProgress: () => {}, isCancelled: () => false
  })
  assert.equal(snapshot.books[0].raw.filepath, filepath)

  const books = await loadAiBooks({ library: fixture.library, libraryKey: 'fixture', databasePath: fixture.databasePath, metadataPath: fixture.metadataPath })
  assert.equal(books[0].filepath, filepath)
})

test('anomaly analysis matches Metadata by sourceKey and reports source-key orphans', () => {
  const snapshot = {
    actualItems: [{ filepath: 'C:/library/a.cbz', size: 1, mtimeMs: 0 }],
    books: [{
      raw: { id: 'manga-a', metadataKey: 'exhentai:100:a', hash: 'local-hash-a', filepath: 'C:/library/a.cbz', bundleSize: 1, mtime: null, coverPath: null },
      effective: { title: 'Source A', category: 'Manga', filecount: 1, tags: { artist: ['A'] }, status: 'tagged', url: 'https://exhentai.org/g/100/a/' }
    }],
    metadataRows: [
      { sourceKey: 'exhentai:100:a', title: 'Source A', url: 'https://exhentai.org/g/100/a/', status: 'tagged' },
      { sourceKey: 'exhentai:200:b', title: 'Orphan Source', url: 'https://exhentai.org/g/200/b/', status: 'tagged' }
    ]
  }

  const anomalies = analyzeEntityAnomalies(snapshot)
  assert.equal(anomalies.some(item => item.type === 'metadata-missing'), false)
  const orphan = anomalies.find(item => item.type === 'orphan-metadata')
  assert.ok(orphan)
  assert.equal(orphan.action.sourceKey, 'exhentai:200:b')
  assert.equal(Object.hasOwn(orphan.action, 'metadataHash'), false)
})

test('audit execution snapshots Metadata by sourceKey', async t => {
  const fixture = await makeFixture(t)
  await createFolderBook(fixture, { id: 'manga-a', metadataKey: 'exhentai:100:a', title: 'Source A', legacyTitle: 'Legacy A' })

  const rows = await snapshotMetadataRows(fixture.Metadata, new Set(['exhentai:100:a']))

  assert.deepEqual(rows.map(row => row.sourceKey), ['exhentai:100:a'])
})

test('metadata fingerprint identity is sourceKey based rather than legacy hash based', () => {
  const base = { sourceKey: 'exhentai:100:a', title: 'Source A', tags: { artist: ['A'] } }
  assert.equal(metadataFingerprint({ ...base, hash: 'local-hash-a' }), metadataFingerprint({ ...base, hash: 'local-hash-b' }))
})

test('orphan approvals validate sourceKey and reject legacy metadataHash actions', () => {
  const report = {
    reportId: 'anomaly:source-key',
    executable: true,
    anomalies: [{
      id: 'orphan',
      type: 'orphan-metadata',
      sourceKey: 'exhentai:200:b',
      action: { type: 'delete-orphan-metadata', sourceKey: 'exhentai:200:b', expectedFingerprint: 'fingerprint' }
    }]
  }
  assert.doesNotThrow(() => normalizeAnomalyReview(report, { reportId: report.reportId, actionIds: ['orphan'] }))
  assert.throws(() => normalizeAnomalyReview({ ...report, anomalies: [{ ...report.anomalies[0], action: { type: 'delete-orphan-metadata', metadataHash: 'legacy', expectedFingerprint: 'fingerprint' } }] }, { reportId: report.reportId, actionIds: ['orphan'] }), /INVALID_ORPHAN_METADATA_ACTION/)
})

test('dedupe verification reads current Metadata through Manga.metadataKey', async t => {
  const fixture = await makeFixture(t)
  await createFolderBook(fixture, { id: 'manga-a', metadataKey: 'exhentai:100:a', title: 'Source A', legacyTitle: 'Legacy A' })
  const raw = await fixture.Manga.findByPk('manga-a', { raw: true })
  const metadata = await fixture.Metadata.findByPk('exhentai:100:a', { raw: true })
  const effective = { ...raw, title: metadata.title, title_jpn: metadata.title_jpn, tags: metadata.tags, category: metadata.category, url: raw.url }

  const verified = await verifyDedupeItem({
    id: 'manga-a', filepath: raw.filepath, hash: raw.hash, type: 'folder', metadataFingerprint: metadataFingerprint(effective)
  }, { Manga: fixture.Manga, Metadata: fixture.Metadata, sevenZipPath: null, isCancelled: () => false })

  assert.equal(verified.id, 'manga-a')
})

test('anomaly source refresh restores a newly created source row after Manga commit failure', async t => {
  const fixture = await makeFixture(t)
  await createFolderBook(fixture, { id: 'manga-a', metadataKey: 'exhentai:100:a', title: 'Source A', legacyTitle: 'Legacy A' })
  const raw = await fixture.Manga.findByPk('manga-a', { raw: true })
  const newUrl = 'https://exhentai.org/g/300/c/'
  const newSourceKey = 'exhentai:300:c'
  const executionDir = path.join(fixture.root, 'audit', 'executions', 'source-refresh-failure')
  await fs.promises.mkdir(executionDir, { recursive: true })
  const originalTransaction = fixture.Manga.sequelize.transaction.bind(fixture.Manga.sequelize)
  fixture.Manga.sequelize.transaction = async (...args) => {
    const transaction = await originalTransaction(...args)
    const commit = transaction.commit.bind(transaction)
    transaction.commit = async () => {
      await commit()
      throw new Error('MANGA_COMMIT_FAILED')
    }
    return transaction
  }
  await assert.rejects(executeApprovedActions({
    taskType: 'anomaly',
    library: fixture.library,
    anomalyReport: {
      reportId: 'anomaly:source-refresh-failure',
      executable: true,
      anomalies: [{
        id: 'repair',
        type: 'filename-url-id-conflict',
        bookId: 'manga-a',
        filepath: raw.filepath,
        action: { type: 'repair-url', repairKind: 'manual-source-selection', source: 'current', bookId: 'manga-a', filepath: raw.filepath, bookType: 'folder', currentUrl: raw.url, newUrl }
      }]
    },
    anomalyReview: { reportId: 'anomaly:source-refresh-failure', actionIds: ['repair'] },
    executionId: 'source-refresh-failure',
    executionDir,
    auditStorePath: path.join(fixture.root, 'audit'),
    Manga: fixture.Manga,
    Metadata: fixture.Metadata,
    databasePath: fixture.databasePath,
    metadataPath: fixture.metadataPath,
    collectionList: [],
    rendererState: {},
    verifyRepairAction: async () => ({ valid: true, newUrl, metadata: { title: 'New Source' } })
  }), /MANGA_COMMIT_FAILED/)
  assert.equal(await fixture.Metadata.findByPk(newSourceKey), null)
})
