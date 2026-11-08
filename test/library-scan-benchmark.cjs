// Run from the repository root with node test/library-scan-benchmark.cjs.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const AdmZip = require('adm-zip')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
const { createLibraryApplication } = require('../modules/library_application.js')
const { createAppLogger } = require('../modules/app_logger.js')
const { createTaskRegistry } = require('../modules/task_registry.js')
const { LibraryTaskCoordinator } = require('../modules/audit/task_coordinator.js')

const projectRoot = path.resolve(__dirname, '..')
const sevenZipPath = process.platform === 'win32'
  ? path.join(projectRoot, 'resources/extraResources/7z.exe')
  : '/usr/bin/7zz'
const fixtureTime = new Date('2026-01-01T00:00:00.000Z')
const preservedFields = ['id', 'metadataKey', 'title', 'title_jpn', 'tags', 'filecount', 'posted',
  'filesize', 'category', 'rating', 'url', 'status', 'date', 'mark', 'hiddenBook', 'readCount',
  'createdAt', 'filepath', 'relativePath', 'libraryKey', 'exist']

const writeBook = async (fixture, type, index, modified = false) => {
  const name = `${type}-${String(index).padStart(3, '0')}`
  const relativePath = type === 'zip' ? `${name}.zip` : name
  const filepath = path.join(fixture.paths.libraryPath, relativePath)
  const pageCount = 2 + index % 4 + Number(modified)
  let bundleSize
  if (type === 'folder') {
    await fs.mkdir(filepath, { recursive: true })
    for (let page = 0; page < pageCount; page += 1) {
      await fs.writeFile(path.join(filepath, `${page + 1}.png`), fixture.image)
    }
    bundleSize = pageCount * fixture.image.length
  } else {
    const zip = new AdmZip()
    for (let page = 0; page < pageCount; page += 1) {
      const entryName = `${page + 1}.png`
      zip.addFile(entryName, fixture.image)
      zip.getEntry(entryName).header.time = fixtureTime
    }
    zip.addZipComment('fixture'.repeat(index + 1))
    const buffer = zip.toBuffer()
    await fs.writeFile(filepath, buffer)
    bundleSize = buffer.length
  }
  const mtime = new Date(fixtureTime.getTime() + index * 2000 + Number(modified) * 60000)
  await fs.utimes(filepath, mtime, mtime)
  const stat = await fs.stat(filepath)
  fixture.expected.set(relativePath, {
    relativePath, type, pageCount, bundleSize, mtime: stat.mtime.toISOString(),
    libraryKey: 'scan-benchmark', exist: 1
  })
}

const createFixture = async (root, image, count) => {
  const paths = {
    libraryPath: path.join(root, 'Library'), storePath: path.join(root, 'store'),
    tempPath: path.join(root, 'tmp'), coverPath: path.join(root, 'cover'),
    viewerPath: path.join(root, 'tmp/viewer'), sevenZipPath
  }
  await Promise.all([paths.libraryPath, paths.storePath, paths.tempPath, paths.coverPath]
    .map(directory => fs.mkdir(directory, { recursive: true })))
  const Manga = prepareMangaModel(path.join(paths.storePath, 'database.sqlite'))
  const Metadata = prepareMetadataModel(path.join(paths.storePath, 'metadata.sqlite'))
  await Promise.all([Manga.sync(), Metadata.sync()])
  const logger = createAppLogger({ storePath: paths.storePath, runtime: 'web', level: 'info' })
  const taskRegistry = createTaskRegistry()
  const collections = [{ name: 'Benchmark favourites', list: [] }]
  const app = createLibraryApplication({
    runtime: { libraryKey: 'scan-benchmark', paths, capabilities: { canMutateLibrary: true } },
    Manga, getMetadata: () => Metadata,
    getSetting: () => ({ library: paths.libraryPath, scanConcurrency: 25 }),
    getCollections: () => collections, logger, taskRegistry,
    coordinator: new LibraryTaskCoordinator()
  })
  const fixture = { root, paths, image, Manga, Metadata, logger, taskRegistry, app, collections, expected: new Map() }
  for (let index = 0; index < count; index += 1) {
    await writeBook(fixture, 'folder', index)
    await writeBook(fixture, 'zip', index)
  }
  return fixture
}

const warmLibrary = async fixture => {
  for (const book of fixture.expected.values()) {
    const filepath = path.join(fixture.paths.libraryPath, book.relativePath)
    await fs.stat(filepath)
    if (book.type === 'folder') {
      for (const filename of await fs.readdir(filepath)) await fs.readFile(path.join(filepath, filename))
    } else await fs.readFile(filepath)
  }
  await Promise.all([fixture.Manga.findAll({ raw: true }), fixture.Metadata.findAll({ raw: true })])
  await fixture.logger.close()
}

const verifyBooks = async (fixture, effectiveBooks) => {
  const rows = await fixture.Manga.findAll({ raw: true, order: [['relativePath', 'ASC']] })
  assert.equal(rows.length, fixture.expected.size)
  assert.equal(effectiveBooks.length, rows.length)
  assert.equal(new Set(rows.map(book => book.id)).size, rows.length)
  assert.equal(new Set(effectiveBooks.map(book => book.id)).size, rows.length)
  assert.equal(new Set(rows.map(book => book.relativePath)).size, rows.length)
  const stableBooks = []
  for (const row of rows) {
    const expected = fixture.expected.get(row.relativePath)
    assert.ok(expected, row.relativePath)
    const stable = Object.fromEntries(Object.keys(expected).map(key => [key, row[key]]))
    assert.deepEqual(stable, expected, row.relativePath)
    assert.equal(row.filepath, path.join(fixture.paths.libraryPath, row.relativePath))
    assert.ok(row.id)
    const coverRelative = path.relative(fixture.paths.coverPath, row.coverPath)
    assert.ok(coverRelative && !coverRelative.startsWith('..') && !path.isAbsolute(coverRelative))
    await fs.access(row.coverPath)
    assert.ok((await fs.stat(row.coverPath)).size > 0)
    stableBooks.push(stable)
  }
  assert.deepEqual(await fs.readdir(fixture.paths.tempPath), [])
  assert.deepEqual(fixture.taskRegistry.snapshot().tasks, [])
  return { rows, stableBooks }
}

const measureScan = async (fixture, name, mode, expectedCounts) => {
  await warmLibrary(fixture)
  const sql = { inserts: 0, updates: 0, writes: 0, outsideTransactionWrites: 0,
    explicitBegins: 0, explicitCommits: 0, rollbacks: 0, deletes: 0, transactionWriteCounts: [] }
  const transactionWrites = new Map()
  const collect = (options, query) => {
    const statement = query.sql.trim()
    const insert = /^INSERT\b/i.test(statement)
    const update = /^UPDATE\b/i.test(statement)
    if (insert || update) {
      sql.inserts += Number(insert)
      sql.updates += Number(update)
      sql.writes += 1
      if (options.transaction) {
        const id = options.transaction.id
        transactionWrites.set(id, (transactionWrites.get(id) || 0) + 1)
      } else sql.outsideTransactionWrites += 1
    }
    if (/^BEGIN\b/i.test(statement)) sql.explicitBegins += 1
    if (/^COMMIT\b/i.test(statement)) {
      sql.explicitCommits += 1
      sql.transactionWriteCounts.push(transactionWrites.get(options.transaction.id) || 0)
    }
    if (/^ROLLBACK\b/i.test(statement)) sql.rollbacks += 1
    if (/^DELETE\b/i.test(statement)) sql.deletes += 1
  }
  for (const model of [fixture.Manga, fixture.Metadata]) model.sequelize.addHook('afterQuery', 'benchmark', collect)
  let effectiveBooks
  let elapsedMs
  try {
    const started = performance.now()
    effectiveBooks = await fixture.app.load({ scan: true, mode })
    // Include all queued normal log writes, including scan.finish, in the measurement.
    await fixture.logger.close()
    elapsedMs = performance.now() - started
  } finally {
    for (const model of [fixture.Manga, fixture.Metadata]) model.sequelize.removeHook('afterQuery', 'benchmark')
  }
  const logs = await fixture.logger.getRecent()
  const finish = logs.filter(entry => entry.event === 'scan.finish').at(-1)
  assert.ok(finish)
  const operationLogs = logs.filter(entry => entry.operationId === finish.operationId)
  assert.equal(operationLogs[0].event, 'scan.start')
  assert.equal(operationLogs[0].details.concurrency, 25)
  assert.equal(operationLogs[0].details.mode, mode)
  assert.equal(operationLogs.filter(entry => /failed$/.test(entry.event)).length, 0)
  const counts = Object.fromEntries(['completed', 'added', 'updated', 'moved', 'removed', 'failed']
    .map(key => [key, finish.details[key]]))
  assert.deepEqual(counts, {
    completed: fixture.expected.size, added: expectedCounts.added, updated: expectedCounts.updated,
    moved: 0, removed: 0, failed: 0
  })
  assert.equal(sql.inserts, expectedCounts.added)
  assert.equal(sql.updates, expectedCounts.updated)
  assert.equal(sql.writes, expectedCounts.added + expectedCounts.updated)
  assert.equal(sql.deletes, 0)
  assert.equal(sql.rollbacks, 0)
  assert.equal(sql.explicitBegins, sql.explicitCommits)
  assert.equal(sql.outsideTransactionWrites + sql.transactionWriteCounts.reduce((sum, value) => sum + value, 0), sql.writes)
  if (sql.explicitCommits) {
    assert.equal(sql.outsideTransactionWrites, 0)
    assert.ok(sql.transactionWriteCounts.every(count => count > 0 && count <= 25))
    if (name === 'all-new') {
      assert.equal(sql.explicitCommits, 8)
      assert.deepEqual(sql.transactionWriteCounts, Array(8).fill(25))
    }
  } else assert.equal(sql.outsideTransactionWrites, sql.writes)
  if (sql.writes === 0) assert.equal(sql.explicitCommits, 0)
  const verified = await verifyBooks(fixture, effectiveBooks)
  return {
    result: { name, mode, books: fixture.expected.size, elapsedMs: Number(elapsedMs.toFixed(3)),
      counts, sql: { ...sql, autocommitWrites: sql.outsideTransactionWrites },
      logging: { filename: path.join(fixture.paths.storePath, 'logs/web.jsonl'),
        operationId: finish.operationId, entries: operationLogs.length }, assertionsPassed: true },
    ...verified, effectiveBooks
  }
}

const runBenchmark = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-library-scan-benchmark-'))
  const fixtures = []
  const image = await fs.readFile(path.join(projectRoot, 'public/icon.png'))
  await fs.access(sevenZipPath)
  try {
    const warmup = await createFixture(path.join(root, 'warmup'), image, 1)
    fixtures.push(warmup)
    await warmLibrary(warmup)
    await warmup.app.load({ scan: true, mode: 'deep' })
    await warmup.logger.close()
    await verifyBooks(warmup, await warmup.app.load())

    const full = await createFixture(path.join(root, 'all-new'), image, 100)
    fixtures.push(full)
    const allNew = await measureScan(full, 'all-new', 'deep', { added: 200, updated: 0 })
    const quick = await measureScan(full, 'unchanged-quick', 'quick', { added: 0, updated: 0 })
    assert.deepEqual(quick.rows, allNew.rows)
    assert.deepEqual(quick.effectiveBooks, allNew.effectiveBooks)
    const deep = await measureScan(full, 'unchanged-deep', 'deep', { added: 0, updated: 0 })
    assert.deepEqual(deep.rows, allNew.rows)
    assert.deepEqual(deep.effectiveBooks, allNew.effectiveBooks)

    const mixed = await createFixture(path.join(root, 'mixed'), image, 75)
    fixtures.push(mixed)
    await warmLibrary(mixed)
    const seeded = await mixed.app.load({ scan: true, mode: 'deep' })
    await mixed.logger.close()
    await verifyBooks(mixed, seeded)
    // Associate and edit all 150 existing books before the timed mixed scan.
    for (const [index, book] of seeded.entries()) {
      const sourceKey = `exhentai:${index + 1}:benchmark`
      await mixed.Metadata.create({ sourceKey, title: `Edited title ${index}`, title_jpn: `編集 ${index}`,
        tags: { artist: [`fixture-${index}`] }, filecount: 700 + index, posted: 1700000000 + index,
        filesize: 900000 + index, category: 'Manga', rating: 4.5 })
      await mixed.Manga.update({ metadataKey: sourceKey, title: `Local edit ${index}`,
        tags: { local: [`edited-${index}`] }, rating: index % 6, status: 'tagged',
        url: `https://exhentai.org/g/${index + 1}/benchmark/`, mark: true,
        hiddenBook: index % 2 === 0, readCount: index + 3 }, { where: { id: book.id } })
      mixed.collections[0].list.push(book.id)
    }
    const before = await mixed.Manga.findAll({ raw: true })
    const metadataBefore = await mixed.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] })
    const effectiveBefore = await mixed.app.load()
    const collectionsBefore = JSON.parse(JSON.stringify(mixed.collections))
    for (let index = 0; index < 25; index += 1) {
      await writeBook(mixed, 'folder', index, true)
      await writeBook(mixed, 'zip', index, true)
    }
    for (let index = 75; index < 100; index += 1) {
      await writeBook(mixed, 'folder', index)
      await writeBook(mixed, 'zip', index)
    }
    const modifiedPaths = new Set(before.filter(book => {
      const expected = mixed.expected.get(book.relativePath)
      return expected.mtime !== book.mtime || (book.type === 'zip' && expected.bundleSize !== book.bundleSize)
    }).map(book => book.relativePath))
    assert.equal(modifiedPaths.size, 50)
    assert.equal(before.filter(book => !modifiedPaths.has(book.relativePath)).length, 100)
    assert.ok(new Set([...mixed.expected.values()].filter(book => book.type === 'zip')
      .map(book => book.bundleSize)).size > 1)

    const mixedScan = await measureScan(mixed, 'mixed', 'deep', { added: 50, updated: 50 })
    const afterByPath = new Map(mixedScan.rows.map(book => [book.relativePath, book]))
    const effectiveById = new Map(mixedScan.effectiveBooks.map(book => [book.id, book]))
    for (const previous of before) {
      const current = afterByPath.get(previous.relativePath)
      for (const field of preservedFields) assert.deepEqual(current[field], previous[field], `${previous.relativePath}.${field}`)
      if (modifiedPaths.has(previous.relativePath)) {
        assert.equal(current.pageCount, previous.pageCount + 1)
        assert.notEqual(current.mtime, previous.mtime)
        assert.notEqual(current.bundleSize, previous.bundleSize)
      } else assert.deepEqual(current, previous)
      await fs.access(previous.coverPath)
    }
    for (const previous of effectiveBefore) {
      const current = effectiveById.get(previous.id)
      for (const field of preservedFields) assert.deepEqual(current[field], previous[field], `${previous.relativePath}.effective.${field}`)
    }
    assert.deepEqual(await mixed.Metadata.findAll({ raw: true, order: [['sourceKey', 'ASC']] }), metadataBefore)
    assert.deepEqual(mixed.collections, collectionsBefore)
    mixedScan.result.preservedExistingBooks = before.length
    mixedScan.result.confirmedModifiedBooks = modifiedPaths.size
    const [sqlite] = await full.Manga.sequelize.query('SELECT sqlite_version() AS version')
    return {
      benchmark: 'library-scan', scanConcurrency: 25, fixtureRoot: root,
      environment: { platform: process.platform, arch: process.arch, node: process.version,
        sequelize: require('sequelize/package.json').version, sqlite3: require('sqlite3/package.json').version,
        sqlite: sqlite[0].version, imagePath: path.join(projectRoot, 'public/icon.png'), sevenZipPath },
      timing: 'app.load plus normal logger flush; fixture creation, warmup, assertions and log reads excluded',
      warmup: 'one folder and one ZIP scanned in a separate database; read every fixture file and both models before each timed scan',
      paths: fixtures.map(fixture => ({ root: fixture.root, ...fixture.paths })),
      scenarios: [allNew.result, quick.result, deep.result, mixedScan.result],
      stableBooks: { allNew: allNew.stableBooks, mixed: mixedScan.stableBooks }
    }
  } finally {
    for (const fixture of fixtures) {
      await fixture.app.close()
      await fixture.logger.close()
      await Promise.all([fixture.Manga.sequelize.close(), fixture.Metadata.sequelize.close()])
    }
  }
}

// Keep stdout machine-readable while retaining the production logger's console and file I/O.
const stdoutWrite = process.stdout.write
process.stdout.write = process.stderr.write.bind(process.stderr)
runBenchmark().then(result => {
  process.stdout.write = stdoutWrite
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}, error => {
  process.stdout.write = stdoutWrite
  console.error(error)
  process.exitCode = 1
})
