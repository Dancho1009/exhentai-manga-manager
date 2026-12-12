const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createFixture } = require('./fixtures/dedupe-fixture.cjs')
const { AuditCache } = require('../modules/audit/cache.js')
const { loadAiBooks, bookSnapshotKey } = require('../modules/audit/ai_snapshot.js')
const { AI_PROMPT_VERSION, buildRelationRequest, validateRelationResult } = require('../modules/audit/ai_relation_contract.js')
const { stableId } = require('../modules/audit/utils.js')

const workspace = path.resolve(__dirname, '..')
const cli = path.join(workspace, 'test/migrate-ai-semantic-cache.cjs')
const invoke = args => {
  const child = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
  assert.equal(child.status, 0, `migration CLI failed: ${child.stderr}`)
  return JSON.parse(child.stdout)
}

const fixtureFor = async (t, { title = 'Fixture ❤❤', title_jpn = '', filename, oldSemantic = {}, savedValue = {} } = {}) => {
  const fixture = await createFixture([{ id: 'a', title, filename, metadataKey: 'exhentai:1:fixture',
    url: 'https://exhentai.org/g/1/fixture/', entries: { '001.jpg': 'one' } }])
  t.after(() => fixture.cleanup())
  if (title_jpn) await fixture.Metadata.update({ title_jpn }, { where: { sourceKey: 'exhentai:1:fixture' } })
  const oldRoot = path.join(fixture.root, 'old-runtime')
  await fs.mkdir(path.join(oldRoot, 'modules/audit'), { recursive: true })
  // The temporary predecessor has a parser-sensitive identity and calls the real
  // database loader. No historical parser implementation ships with the tool.
  await fs.writeFile(path.join(oldRoot, 'modules/audit/ai_snapshot.js'), `
    const current = require(${JSON.stringify(path.join(workspace, 'modules/audit/ai_snapshot.js'))})
    const { stableId } = require(${JSON.stringify(path.join(workspace, 'modules/audit/utils.js'))})
    module.exports = {
      loadAiBooks: async options => (await current.loadAiBooks(options)).map(book => ({ ...book, semantic: { ...book.semantic, predecessor: true, ...${JSON.stringify(oldSemantic)} } })),
      bookSnapshotKey: book => stableId('fixture-predecessor-input', book.id, book.title, book.metadataFingerprint, book.semantic)
    }
  `)
  for (const file of ['ai_relation_contract.js', 'utils.js']) await fs.writeFile(path.join(oldRoot, 'modules/audit', file),
    `module.exports = require(${JSON.stringify(path.join(workspace, 'modules/audit', file))})\n`)
  const oldSnapshot = require(path.join(oldRoot, 'modules/audit/ai_snapshot.js'))
  const [book] = await oldSnapshot.loadAiBooks(fixture)
  const value = { id: book.id, workTitle: 'Fixture ❤❤', seriesTitle: null, familyTitle: 'Fixture ❤❤',
    authors: ['fixture-artist'], titleAliases: [], chapter: null, volume: null, partCoverage: null,
    publication: null, uncertainties: [], evidenceRefs: [{ bookId: book.id, field: 'title', quote: book.title }], ...savedValue }
  const envelope = { kind: 'book-semantic', version: 3, value,
    snapshotKey: oldSnapshot.bookSnapshotKey(book), promptVersion: AI_PROMPT_VERSION, rulesVersion: 5,
    source: { provider: 'fixture-provider', model: 'fixture-model', runId: 'old-run', migratedFrom: 'previous-provenance' }, createdAt: '2026-11-01T00:00:00.000Z' }
  const oldKey = stableId('ai-semantic-v4', envelope.snapshotKey, AI_PROMPT_VERSION)
  await fs.mkdir(fixture.auditStorePath, { recursive: true })
  const cache = await AuditCache.open(fixture.auditStorePath)
  await cache.putAiResult(oldKey, envelope)
  await cache.close()
  const transfer = path.join(fixture.root, 'export.json')
  const common = ['--database', fixture.databasePath, '--metadata', fixture.metadataPath,
    '--cache', path.join(fixture.auditStorePath, 'audit-cache.sqlite'), '--library-root', fixture.library, '--store-path', fixture.root]
  return { ...fixture, oldRoot, book, envelope, oldKey, transfer, common,
    export: () => invoke(['export', '--runtime-root', oldRoot, ...common, '--output', transfer]),
    migrate: (...args) => invoke(['migrate', ...common, '--input', transfer, ...args]) }
}

test('offline export uses the old runtime and dry-run leaves cache bytes unchanged before new-key apply', async t => {
  const fixture = await fixtureFor(t)
  const exported = fixture.export()
  assert.equal(exported.counts.eligible, 1)
  const transfer = JSON.parse(await fs.readFile(fixture.transfer, 'utf8'))
  assert.equal(transfer.books[0].summary.semantic.predecessor, true)
  assert.equal(transfer.books[0].snapshotKey, fixture.envelope.snapshotKey)
  const cachePath = path.join(fixture.auditStorePath, 'audit-cache.sqlite')
  const before = await fs.readFile(cachePath)
  const dryRun = fixture.migrate()
  assert.equal(dryRun.mode, 'dry-run')
  assert.equal(dryRun.counts.eligible, 1)
  assert.equal(dryRun.counts.migrated, 0)
  assert.deepEqual(await fs.readFile(cachePath), before)
  const applied = fixture.migrate('--apply')
  assert.equal(applied.counts.migrated, 1)
  const [current] = await loadAiBooks(fixture)
  const newKey = stableId('ai-semantic-v4', bookSnapshotKey(current), AI_PROMPT_VERSION)
  assert.notEqual(newKey, fixture.oldKey)
  const cache = await AuditCache.open(fixture.auditStorePath)
  const saved = await cache.getAiResult(newKey)
  assert.equal(saved.snapshotKey, bookSnapshotKey(current))
  assert.deepEqual(saved.value, fixture.envelope.value)
  assert.deepEqual(saved.source, fixture.envelope.source)
  assert.deepEqual(await cache.getAiResult(fixture.oldKey), fixture.envelope)
  assert.equal(validateRelationResult({ books: [saved.value], relations: [] },
    buildRelationRequest({ task: 'normalize', books: [current], pairs: [] }), { mode: 'normalize' }).books[0].id, current.id)
  await cache.close()
  const repeated = fixture.migrate('--apply')
  assert.equal(repeated.counts.alreadyMigrated, 1)
  assert.equal(repeated.counts.migrated, 0)
})

test('actual metadata changes after export are changed input and never reused by book id', async t => {
  const fixture = await fixtureFor(t)
  fixture.export()
  await fixture.Metadata.update({ title: 'A genuinely different title' }, { where: { sourceKey: fixture.book.metadataKey } })
  const result = fixture.migrate('--apply')
  assert.equal(result.counts.changed, 1)
  assert.equal(result.counts.migrated, 0)
  const cache = await AuditCache.open(fixture.auditStorePath)
  const [current] = await loadAiBooks(fixture)
  assert.equal(await cache.getAiResult(stableId('ai-semantic-v4', bookSnapshotKey(current), AI_PROMPT_VERSION)), null)
  assert.deepEqual(await cache.getAiResult(fixture.oldKey), fixture.envelope)
  await cache.close()
})

test('invalid single-book evidence is reported and never exported as eligible or migrated', async t => {
  const fixture = await fixtureFor(t)
  const cache = await AuditCache.open(fixture.auditStorePath)
  await cache.putAiResult(fixture.oldKey, { ...fixture.envelope, value: { ...fixture.envelope.value, evidenceRefs: [] } })
  await cache.close()
  assert.equal(fixture.export().counts.invalid, 1)
  const result = fixture.migrate('--apply')
  assert.equal(result.counts.invalid, 1)
  assert.equal(result.counts.migrated, 0)
})

test('missing envelopes and envelopes whose snapshot does not match old current input are counted separately', async t => {
  const fixture = await fixtureFor(t)
  const cache = await AuditCache.open(fixture.auditStorePath)
  await cache.putAiResult(fixture.oldKey, { ...fixture.envelope, snapshotKey: 'another-old-input' })
  await cache.close()
  assert.equal(fixture.export().counts.changed, 1)
  assert.equal(fixture.migrate('--apply').counts.changed, 1)
  const reopened = await AuditCache.open(fixture.auditStorePath)
  await reopened.db.run('DELETE FROM ai_results WHERE fingerprint = ?', fixture.oldKey)
  await reopened.close()
  assert.equal(fixture.export().counts.missing, 1)
  const missing = fixture.migrate('--apply')
  assert.equal(missing.counts.missing, 1)
  assert.equal(missing.counts.migrated, 0)
})

test('migration revalidates the exported value and rejects a changed prompt version', async t => {
  const fixture = await fixtureFor(t)
  fixture.export()
  const original = JSON.parse(await fs.readFile(fixture.transfer, 'utf8'))
  const invalid = JSON.parse(JSON.stringify(original))
  invalid.books[0].envelope.value.evidenceRefs = []
  await fs.writeFile(fixture.transfer, JSON.stringify(invalid))
  assert.equal(fixture.migrate('--apply').counts.invalid, 1)
  original.books[0].envelope.promptVersion += 1
  await fs.writeFile(fixture.transfer, JSON.stringify(original))
  const result = fixture.migrate('--apply')
  assert.equal(result.counts.invalid, 1)
  assert.equal(result.counts.migrated, 0)
})

test('a present null result or an unversioned envelope is invalid rather than missing or eligible', async t => {
  const fixture = await fixtureFor(t)
  for (const value of [null, { ...fixture.envelope, version: undefined }]) {
    const cache = await AuditCache.open(fixture.auditStorePath)
    await cache.putAiResult(fixture.oldKey, value)
    await cache.close()
    const exported = fixture.export()
    assert.equal(exported.counts.invalid, 1)
    assert.equal(exported.counts.missing, 0)
    assert.equal(fixture.migrate('--apply').counts.migrated, 0)
  }
})

test('migration rebinds a family quote to its literal original title and preserves conclusions, source and old row', async t => {
  const fixture = await fixtureFor(t, { title: 'English Work', title_jpn: '日本語作品', oldSemantic: { familyTitle: 'English Work' },
    savedValue: { familyTitle: 'English Work', evidenceRefs: [{ bookId: 'a', field: 'familyTitle', quote: 'English Work' }] } })
  assert.equal(fixture.export().counts.eligible, 1)
  const applied = fixture.migrate('--apply')
  assert.equal(applied.counts.migrated, 1)
  assert.equal(applied.counts.rebound, 1)
  const [book] = await loadAiBooks(fixture)
  const cache = await AuditCache.open(fixture.auditStorePath)
  const saved = await cache.getAiResult(stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION))
  const { evidenceRefs, ...conclusions } = saved.value
  const { evidenceRefs: oldRefs, ...oldConclusions } = fixture.envelope.value
  assert.deepEqual(conclusions, oldConclusions)
  assert.deepEqual(evidenceRefs, [{ bookId: 'a', field: 'title', quote: 'English Work' }])
  assert.deepEqual(saved.source, fixture.envelope.source)
  assert.deepEqual(await cache.getAiResult(fixture.oldKey), fixture.envelope)
  await cache.close()
})

test('noncontiguous old family quotes require the matching old titlePart before using the real original title', async t => {
  const title = 'Story Ch. 2 Subtitle'
  const fixture = await fixtureFor(t, { title, title_jpn: '日本語作品', oldSemantic: { familyTitle: 'Story Subtitle',
    titleParts: [{ origin: 'title', original: title, familyTitle: 'Story Subtitle' }] },
    savedValue: { familyTitle: 'Story Subtitle', evidenceRefs: [{ bookId: 'a', field: 'familyTitle', quote: 'Story Subtitle' }] } })
  assert.equal(fixture.export().counts.eligible, 1)
  assert.equal(fixture.migrate('--apply').counts.migrated, 1)
  const [book] = await loadAiBooks(fixture)
  const cache = await AuditCache.open(fixture.auditStorePath)
  const saved = await cache.getAiResult(stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION))
  assert.deepEqual(saved.value.evidenceRefs, [{ bookId: 'a', field: 'title', quote: title }])
  assert.equal(saved.value.familyTitle, 'Story Subtitle')
  await cache.close()
})

test('old partCoverage references can bind only to an unchanged titlePart that supplied the same derived value', async t => {
  const title_jpn = 'メイド教育9 -没落貴族瑠璃川椿-'
  const partCoverage = { kind: 'single', value: 9 }
  const fixture = await fixtureFor(t, { title: 'Maid Kyouiku. 9 -Botsuraku Kizoku Rurikawa Tsubaki-', title_jpn,
    oldSemantic: { partCoverage, titleParts: [{ origin: 'title_jpn', original: title_jpn, partCoverage }] },
    savedValue: { partCoverage, evidenceRefs: [{ bookId: 'a', field: 'partCoverage', quote: JSON.stringify(partCoverage) }] } })
  assert.equal(fixture.export().counts.eligible, 1)
  const applied = fixture.migrate('--apply')
  assert.equal(applied.counts.migrated, 1)
  const [book] = await loadAiBooks(fixture)
  const cache = await AuditCache.open(fixture.auditStorePath)
  const saved = await cache.getAiResult(stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION))
  assert.deepEqual(saved.value.partCoverage, partCoverage)
  assert.deepEqual(saved.value.evidenceRefs, [{ bookId: 'a', field: 'title_jpn', quote: title_jpn }])
  await cache.close()
})

test('old publication JSON references use the unchanged rawText from the original title', async t => {
  const english = { kind: 'embedded', name: 'COMIC Kairakuten', issue: null, date: '2022-02', rawText: 'COMIC Kairakuten 2022-02' }
  const japanese = { kind: 'embedded', name: 'COMIC 快楽天', issue: null, date: '2022-02', rawText: 'COMIC 快楽天 2022年2月号' }
  const fixture = await fixtureFor(t, { title: 'Work (COMIC Kairakuten 2022-02)', title_jpn: '作品 (COMIC 快楽天 2022年2月号)',
    filename: '作品 (COMIC 快楽天 2022年2月号).zip',
    oldSemantic: { publications: [japanese, english] }, savedValue: { publication: { kind: 'embedded', name: 'COMIC 快楽天', issue: null, date: '2022-02' },
      evidenceRefs: [{ bookId: 'a', field: 'publications', quote: JSON.stringify([english]) }] } })
  assert.equal(fixture.export().counts.eligible, 1)
  assert.equal(fixture.migrate('--apply').counts.migrated, 1)
  const [book] = await loadAiBooks(fixture)
  const cache = await AuditCache.open(fixture.auditStorePath)
  const saved = await cache.getAiResult(stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION))
  assert.deepEqual(saved.value.publication, fixture.envelope.value.publication)
  assert.deepEqual(saved.value.evidenceRefs, [{ bookId: 'a', field: 'title', quote: english.rawText }])
  await cache.close()
})

test('filename-only numeric evidence cannot be rebound to an arbitrary title even if that would pass validation', async t => {
  const partCoverage = { kind: 'single', value: 373 }
  const fixture = await fixtureFor(t, { title: 'No numbered part', oldSemantic: { partCoverage,
    titleParts: [{ origin: 'filename', original: 'nhentai-605373 - No numbered part', partCoverage }] },
    savedValue: { partCoverage, evidenceRefs: [{ bookId: 'a', field: 'partCoverage', quote: JSON.stringify(partCoverage) }] } })
  assert.equal(fixture.export().counts.eligible, 1)
  const applied = fixture.migrate('--apply')
  assert.equal(applied.counts.invalid, 1)
  assert.equal(applied.counts.migrated, 0)
  assert.equal(applied.counts.rebound, 0)
  const [book] = await loadAiBooks(fixture)
  const cache = await AuditCache.open(fixture.auditStorePath)
  assert.equal(await cache.getAiResult(stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION)), null)
  assert.deepEqual(await cache.getAiResult(fixture.oldKey), fixture.envelope)
  await cache.close()
})

test('reference rebinding cannot rescue a value already rejected by the old export validator', async t => {
  const fixture = await fixtureFor(t, { title: 'English Work', title_jpn: '日本語作品', oldSemantic: { familyTitle: 'Unrelated family' },
    savedValue: { evidenceRefs: [{ bookId: 'a', field: 'familyTitle', quote: 'English Work' }] } })
  assert.equal(fixture.export().counts.invalid, 1)
  const result = fixture.migrate('--apply')
  assert.equal(result.counts.invalid, 1)
  assert.equal(result.counts.migrated, 0)
  assert.equal(result.counts.rebound, 0)
})

test('upgrade exports through the predecessor runtime and migrates with the current runtime in one command', async t => {
  const fixture = await fixtureFor(t)
  const cachePath = path.join(fixture.auditStorePath, 'audit-cache.sqlite')
  const before = await fs.readFile(cachePath)
  const reportPath = path.join(fixture.root, 'upgrade-report.json')
  const args = ['upgrade', '--runtime-root', fixture.oldRoot, ...fixture.common, '--report', reportPath]
  const dryRun = invoke(args)
  assert.equal(dryRun.phase, 'upgrade')
  assert.equal(dryRun.mode, 'dry-run')
  assert.equal(dryRun.exportCounts.eligible, 1)
  assert.equal(dryRun.counts.eligible, 1)
  assert.deepEqual(await fs.readFile(cachePath), before)
  const dryReport = JSON.parse(await fs.readFile(reportPath, 'utf8'))
  assert.equal(dryReport.books[0].oldFingerprint, fixture.oldKey)
  const applied = invoke([...args, '--apply'])
  assert.equal(applied.counts.migrated, 1)
  const [book] = await loadAiBooks(fixture)
  const cache = await AuditCache.open(fixture.auditStorePath)
  const saved = await cache.getAiResult(stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION))
  assert.equal(saved.snapshotKey, bookSnapshotKey(book))
  assert.deepEqual(saved.value, fixture.envelope.value)
  assert.deepEqual(saved.source, fixture.envelope.source)
  assert.deepEqual(await cache.getAiResult(fixture.oldKey), fixture.envelope)
  await cache.close()
  await assert.rejects(fs.readFile(fixture.transfer), { code: 'ENOENT' })
})

test('upgrade keeps a valid current target even when the old envelope has a different conclusion', async t => {
  const fixture = await fixtureFor(t)
  const [book] = await loadAiBooks(fixture)
  const newKey = stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION)
  const target = { ...fixture.envelope, snapshotKey: bookSnapshotKey(book), source: { provider: 'current-provider' },
    value: { ...fixture.envelope.value, workTitle: 'Current reviewed work', uncertainties: ['Current review kept.'] } }
  const cache = await AuditCache.open(fixture.auditStorePath)
  await cache.putAiResult(newKey, target)
  await cache.close()
  const applied = invoke(['upgrade', '--runtime-root', fixture.oldRoot, ...fixture.common, '--apply'])
  assert.equal(applied.counts.alreadyMigrated, 1)
  assert.equal(applied.counts.migrated, 0)
  const reopened = await AuditCache.open(fixture.auditStorePath)
  assert.deepEqual(await reopened.getAiResult(newKey), target)
  assert.deepEqual(await reopened.getAiResult(fixture.oldKey), fixture.envelope)
  await reopened.close()
})

for (const mode of [[], ['--apply']]) {
  test(`upgrade skips an absent cache without creating it (${mode.length ? 'apply' : 'dry-run'})`, async t => {
    const fixture = await fixtureFor(t)
    const cachePath = path.join(fixture.auditStorePath, 'audit-cache.sqlite')
    await fs.rm(cachePath)
    const reportPath = path.join(fixture.root, 'skip-report.json')
    const result = invoke(['upgrade', '--runtime-root', fixture.oldRoot, ...fixture.common, '--report', reportPath, ...mode])
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'cache-file-missing')
    assert.equal(result.counts.migrated, 0)
    assert.equal(JSON.parse(await fs.readFile(reportPath, 'utf8')).skipped, true)
    await assert.rejects(fs.stat(cachePath), { code: 'ENOENT' })
  })

  test(`upgrade skips a cache without ai_results without changing its bytes (${mode.length ? 'apply' : 'dry-run'})`, async t => {
    const fixture = await fixtureFor(t)
    const cache = await AuditCache.open(fixture.auditStorePath)
    await cache.db.exec('DROP TABLE ai_results')
    await cache.close()
    const cachePath = path.join(fixture.auditStorePath, 'audit-cache.sqlite')
    const before = await fs.readFile(cachePath)
    const result = invoke(['upgrade', '--runtime-root', fixture.oldRoot, ...fixture.common, ...mode])
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'ai-results-table-missing')
    assert.equal(result.counts.migrated, 0)
    assert.deepEqual(await fs.readFile(cachePath), before)
  })
}

test('upgrade propagates an actual SQL failure instead of treating a broken cache schema as absent', async t => {
  const fixture = await fixtureFor(t)
  const cache = await AuditCache.open(fixture.auditStorePath)
  await cache.db.exec('DROP TABLE ai_results; CREATE TABLE ai_results(unrelated TEXT)')
  await cache.close()
  const cachePath = path.join(fixture.auditStorePath, 'audit-cache.sqlite')
  const before = await fs.readFile(cachePath)
  const child = spawnSync(process.execPath, [cli, 'upgrade', '--runtime-root', fixture.oldRoot, ...fixture.common, '--apply'], { encoding: 'utf8' })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /SQLITE_ERROR/)
  assert.deepEqual(await fs.readFile(cachePath), before)
})
