const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const AdmZip = require('adm-zip')
const { prepareMangaModel, prepareMetadataModel } = require('../modules/database.js')
const { extractMetadataSourceKey } = require('../modules/audit/utils.js')
const { executeApprovedActions } = require('../modules/audit/action_executor.js')
const { inspectEhviewerIdentity } = require('../modules/audit/archive_inspector.js')
const {
  buildEhviewerVersion2Buffer,
  buildNhentaiMetaJsonBuffer,
  getEhviewerRepairSupport,
  normalizeEhviewerIdentity,
  prepareEhviewerRepair,
  prepareNhentaiMetaRepair
} = require('../modules/audit/ehviewer_repair.js')

const makeInvalidArchive = () => {
  const zip = new AdmZip()
  zip.addFile('001.jpg', Buffer.from('image-content'))
  zip.addFile('.ehviewer', Buffer.from('this is not an ehviewer record'))
  zip.addFile('note.txt', Buffer.from('keep this ancillary file'))
  return zip.toBuffer()
}

const readZipEntry = (filepath, entryName) => new AdmZip(filepath).getEntry(entryName).getData()

test('NH meta builder writes only a numeric id with an actual trailing newline and rejects invalid ids', () => {
  assert.equal(buildNhentaiMetaJsonBuffer({ id: '582321' }).toString('utf8'), '{\n  "id": 582321\n}\n')
  assert.equal(buildNhentaiMetaJsonBuffer({ id: 582321, title: 'ignored' }).toString('utf8'), '{\n  "id": 582321\n}\n')
  for (const id of [undefined, null, '', 'invalid', '1e3', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => buildNhentaiMetaJsonBuffer({ id }), /NHENTAI_META_ID_INVALID/)
  }
})

test('NH folder creation preserves other files and rollback removes only the new root meta.json', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nhentai-folder-create-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const filepath = path.join(root, 'book')
  await fs.promises.mkdir(path.join(filepath, 'nested'), { recursive: true })
  const otherFiles = {
    '001.jpg': Buffer.from([0, 1, 2, 255]),
    '.ehviewer': Buffer.from('keep invalid EH marker'),
    'note.txt': Buffer.from('keep ancillary file'),
    'nested/meta.json': Buffer.from('{"id":123}')
  }
  for (const [name, content] of Object.entries(otherFiles)) await fs.promises.writeFile(path.join(filepath, name), content)
  const repair = await prepareNhentaiMetaRepair({
    action: {
      type: 'repair-nhentai-meta',
      repairKind: 'nhentai-meta-sync-from-current-source',
      bookType: 'folder', bookId: 'nh-folder-create', filepath,
      identity: { id: '582321' }, entryPath: 'meta.json', targetExists: false
    },
    backupDir: path.join(root, 'backup')
  })
  assert.equal(repair.backupPath, null)
  assert.equal(fs.existsSync(path.join(filepath, 'meta.json')), false)
  await repair.apply()
  assert.equal(await fs.promises.readFile(path.join(filepath, 'meta.json'), 'utf8'), '{\n  "id": 582321\n}\n')
  assert.equal((await repair.snapshot()).bundleSize, Buffer.byteLength('{\n  "id": 582321\n}\n') + otherFiles['001.jpg'].length + otherFiles['.ehviewer'].length + otherFiles['note.txt'].length)
  for (const [name, content] of Object.entries(otherFiles)) assert.deepEqual(await fs.promises.readFile(path.join(filepath, name)), content)
  await repair.rollback()
  assert.equal(fs.existsSync(path.join(filepath, 'meta.json')), false)
  assert.deepEqual((await fs.promises.readdir(filepath)).sort(), ['.ehviewer', '001.jpg', 'nested', 'note.txt'])
  for (const [name, content] of Object.entries(otherFiles)) assert.deepEqual(await fs.promises.readFile(path.join(filepath, name)), content)
})

test('NH ZIP creation preserves all other entries and rollback restores the original archive bytes', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nhentai-zip-create-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const filepath = path.join(root, 'book.zip')
  const otherEntries = {
    '001.jpg': Buffer.from([0, 1, 2, 255]),
    '.ehviewer': Buffer.from('keep root EH marker'),
    'nested/.ehviewer': Buffer.from('keep second EH marker'),
    'nested/meta.json': Buffer.from('{"id":123}'),
    'note.txt': Buffer.from('keep ancillary file')
  }
  const zip = new AdmZip()
  for (const [name, content] of Object.entries(otherEntries)) zip.addFile(name, content)
  const original = zip.toBuffer()
  await fs.promises.writeFile(filepath, original)
  const repair = await prepareNhentaiMetaRepair({
    action: {
      type: 'repair-nhentai-meta',
      repairKind: 'nhentai-meta-sync-from-current-source',
      bookType: 'zip', bookId: 'nh-zip-create', filepath,
      identity: { id: '582321' }, entryPath: 'meta.json', targetExists: false
    },
    backupDir: path.join(root, 'backup')
  })
  assert.deepEqual(await fs.promises.readFile(filepath), original)
  assert.deepEqual(await fs.promises.readFile(repair.backupPath), original)
  await repair.apply()
  assert.equal(readZipEntry(filepath, 'meta.json').toString('utf8'), '{\n  "id": 582321\n}\n')
  for (const [name, content] of Object.entries(otherEntries)) assert.deepEqual(readZipEntry(filepath, name), content)
  assert.equal((await repair.snapshot()).bundleSize, (await fs.promises.stat(filepath)).size)
  await repair.rollback()
  assert.deepEqual(await fs.promises.readFile(filepath), original)
})

test('NH folder and CBZ replacement backs up invalid or mismatched metadata and restores it on rollback', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nhentai-meta-replace-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  for (const bookType of ['folder', 'cbz']) {
    for (const [name, originalMeta] of [['invalid', Buffer.from('not JSON')], ['mismatch', Buffer.from('{"id":123,"title":"old title"}\n')]]) {
      const filepath = path.join(root, `${bookType}-${name}${bookType === 'cbz' ? '.cbz' : ''}`)
      const otherFiles = { '001.jpg': Buffer.from([0, 1, 2, 255]), '.ehviewer': Buffer.from('keep EH marker'), 'note.txt': Buffer.from('keep note') }
      if (bookType === 'folder') {
        await fs.promises.mkdir(filepath)
        for (const [entry, content] of Object.entries({ ...otherFiles, 'meta.json': originalMeta })) await fs.promises.writeFile(path.join(filepath, entry), content)
      } else {
        const zip = new AdmZip()
        for (const [entry, content] of Object.entries({ ...otherFiles, 'meta.json': originalMeta })) zip.addFile(entry, content)
        await fs.promises.writeFile(filepath, zip.toBuffer())
      }
      const originalArchive = bookType === 'cbz' ? await fs.promises.readFile(filepath) : null
      const repair = await prepareNhentaiMetaRepair({
        action: {
          type: 'repair-nhentai-meta',
          repairKind: 'nhentai-meta-sync-from-current-source',
          bookType, bookId: `${bookType}-${name}`, filepath,
          identity: { id: '582321' }, entryPath: 'meta.json', targetExists: true
        },
        backupDir: path.join(root, 'backup')
      })
      assert.deepEqual(await fs.promises.readFile(repair.backupPath), bookType === 'folder' ? originalMeta : originalArchive)
      await repair.apply()
      const repairedMeta = bookType === 'folder' ? await fs.promises.readFile(path.join(filepath, 'meta.json')) : readZipEntry(filepath, 'meta.json')
      assert.equal(repairedMeta.toString('utf8'), '{\n  "id": 582321\n}\n')
      for (const [entry, content] of Object.entries(otherFiles)) {
        assert.deepEqual(bookType === 'folder' ? await fs.promises.readFile(path.join(filepath, entry)) : readZipEntry(filepath, entry), content)
      }
      if (bookType === 'folder') assert.equal((await repair.snapshot()).bundleSize, repairedMeta.length + Object.values(otherFiles).reduce((size, content) => size + content.length, 0))
      await repair.rollback()
      assert.deepEqual(bookType === 'folder' ? await fs.promises.readFile(path.join(filepath, 'meta.json')) : await fs.promises.readFile(filepath), bookType === 'folder' ? originalMeta : originalArchive)
    }
  }
})

test('NH finalize retains the repaired file and backup without leaving temporary or rollback files', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nhentai-meta-finalize-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  for (const bookType of ['folder', 'zip']) {
    const filepath = path.join(root, bookType === 'folder' ? 'book' : 'book.zip')
    if (bookType === 'folder') {
      await fs.promises.mkdir(filepath)
      await fs.promises.writeFile(path.join(filepath, 'meta.json'), 'invalid JSON')
    } else {
      const zip = new AdmZip()
      zip.addFile('meta.json', Buffer.from('invalid JSON'))
      await fs.promises.writeFile(filepath, zip.toBuffer())
    }
    const repair = await prepareNhentaiMetaRepair({
      action: {
        type: 'repair-nhentai-meta',
        repairKind: 'nhentai-meta-sync-from-current-source',
        bookType, bookId: `finalize-${bookType}`, filepath,
        identity: { id: '582321' }, entryPath: 'meta.json', targetExists: true
      },
      backupDir: path.join(root, 'backup')
    })
    await repair.apply()
    await repair.finalize()
    assert.equal((bookType === 'folder' ? await fs.promises.readFile(path.join(filepath, 'meta.json')) : readZipEntry(filepath, 'meta.json')).toString('utf8'), '{\n  "id": 582321\n}\n')
    assert.equal(fs.existsSync(repair.backupPath), true)
    assert.equal(fs.existsSync(repair.preparedPath), false)
    assert.equal((await fs.promises.readdir(bookType === 'folder' ? filepath : root)).some(name => name.includes('.audit-rollback-')), false)
  }
})

test('VERSION2 recovery builder writes the official header and rejects invalid identities or page counts', async () => {
  const buffer = buildEhviewerVersion2Buffer({ gid: '3865827', token: '75BE22627A', pages: 12 })
  assert.equal(buffer.toString('utf8'), 'VERSION2\n00000000\n3865827\n75be22627a\n1\n-1\n-1\n12\n')
  assert.deepEqual(require('../fileLoader/ehviewer.js').readEhviewerBuffer(buffer), { gid: '3865827', token: '75be22627a' })
  assert.throws(() => buildEhviewerVersion2Buffer({ gid: 'x', token: 'bad', pages: 12 }), /EHVIEWER_RECOVERY_METADATA_INVALID/)
  assert.throws(() => buildEhviewerVersion2Buffer({ gid: '3865827', token: '75BE22627A', pages: 0 }), /EHVIEWER_RECOVERY_METADATA_INVALID/)
})

test('empty ehviewer identities are ignored during audit normalization', () => {
  assert.equal(normalizeEhviewerIdentity(null), null)
  assert.equal(normalizeEhviewerIdentity(undefined), null)
  assert.deepEqual(normalizeEhviewerIdentity({ gid: '3865827', token: '75BE22627A' }), {
    gid: '3865827',
    token: '75be22627a'
  })
  assert.equal(normalizeEhviewerIdentity({ gid: '0', token: '75BE22627A' }), null)
})

test('ZIP repair preserves every non-ehviewer entry and retains a verified original backup', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ehviewer-zip-repair-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const filepath = path.join(root, 'book.zip')
  const backupDir = path.join(root, 'backup')
  await fs.promises.writeFile(filepath, makeInvalidArchive())
  const beforeImage = readZipEntry(filepath, '001.jpg')
  const beforeNote = readZipEntry(filepath, 'note.txt')
  const action = {
    type: 'repair-ehviewer',
    bookType: 'zip',
    bookId: 'zip-book',
    filepath,
    entryPath: '.ehviewer',
    expectedTitle: 'Recovered title',
    pages: 1,
    identity: { gid: '3865827', token: '75be22627a' }
  }

  const repair = await prepareEhviewerRepair({ action, backupDir })
  await repair.apply()
  assert.deepEqual(await inspectEhviewerIdentity({ filepath, type: 'zip' }), {
    status: 'parsed',
    format: 'version2',
    entryPath: '.ehviewer',
    candidateCount: 1,
    gid: '3865827',
    token: '75be22627a'
  })
  assert.deepEqual(readZipEntry(filepath, '001.jpg'), beforeImage)
  assert.deepEqual(readZipEntry(filepath, 'note.txt'), beforeNote)
  assert.equal(readZipEntry(filepath, '.ehviewer').toString('utf8'), 'VERSION2\n00000000\n3865827\n75be22627a\n1\n-1\n-1\n1\n')
  assert.equal(readZipEntry(repair.backupPath, '.ehviewer').toString('utf8'), 'this is not an ehviewer record')
  await repair.finalize()
})

test('folder repair can be rolled back without changing the original marker', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ehviewer-folder-repair-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const folderpath = path.join(root, 'book')
  await fs.promises.mkdir(folderpath)
  await fs.promises.writeFile(path.join(folderpath, '001.jpg'), 'image')
  await fs.promises.writeFile(path.join(folderpath, '.ehviewer'), 'invalid marker')
  const repair = await prepareEhviewerRepair({
    action: {
      type: 'repair-ehviewer',
      bookType: 'folder',
      bookId: 'folder-book',
      filepath: folderpath,
      entryPath: '.ehviewer',
      expectedTitle: 'Recovered folder title',
      pages: 1,
      identity: { gid: '123456', token: 'abcdef1234' }
    },
    backupDir: path.join(root, 'backup')
  })
  await repair.apply()
  assert.deepEqual(await inspectEhviewerIdentity({ filepath: folderpath, type: 'folder' }), {
    status: 'parsed',
    format: 'version2',
    entryPath: '.ehviewer',
    candidateCount: 1,
    gid: '123456',
    token: 'abcdef1234'
  })
  assert.equal((await repair.snapshot()).bundleSize, Buffer.byteLength('image') + Buffer.byteLength('VERSION2\n00000000\n123456\nabcdef1234\n1\n-1\n-1\n1\n'))
  await repair.rollback()
  assert.equal(await fs.promises.readFile(path.join(folderpath, '.ehviewer'), 'utf8'), 'invalid marker')
})

test('missing folder marker is created with the official header and rolls back by removing only the new file', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ehviewer-folder-create-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const folderpath = path.join(root, 'book')
  await fs.promises.mkdir(folderpath)
  await fs.promises.writeFile(path.join(folderpath, '001.jpg'), 'image')
  const repair = await prepareEhviewerRepair({
    action: {
      type: 'repair-ehviewer',
      repairKind: 'ehviewer-create-from-current-source',
      bookType: 'folder',
      bookId: 'folder-create-book',
      filepath: folderpath,
      entryPath: '.ehviewer',
      pages: 1,
      identity: { gid: '123456', token: 'abcdef1234' }
    },
    backupDir: path.join(root, 'backup')
  })
  assert.equal(repair.backupPath, null)
  await repair.apply()
  assert.equal(await fs.promises.readFile(path.join(folderpath, '.ehviewer'), 'utf8'), 'VERSION2\n00000000\n123456\nabcdef1234\n1\n-1\n-1\n1\n')
  await repair.rollback()
  assert.equal(fs.existsSync(path.join(folderpath, '.ehviewer')), false)
  assert.equal(await fs.promises.readFile(path.join(folderpath, '001.jpg'), 'utf8'), 'image')
})

test('existing replacement action rejects a missing folder marker instead of creating one', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ehviewer-folder-replace-missing-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const folderpath = path.join(root, 'book')
  await fs.promises.mkdir(folderpath)
  await assert.rejects(prepareEhviewerRepair({
    action: {
      type: 'repair-ehviewer',
      repairKind: 'ehviewer-rebuild-from-current-metadata',
      bookType: 'folder',
      bookId: 'folder-replace-book',
      filepath: folderpath,
      entryPath: '.ehviewer',
      pages: 1,
      identity: { gid: '123456', token: 'abcdef1234' }
    },
    backupDir: path.join(root, 'backup')
  }), /EHVIEWER_REPAIR_TARGET_NOT_FOUND/)
})

test('missing ZIP and CBZ markers are added without changing other entries', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ehviewer-archive-create-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  for (const extension of ['zip', 'cbz']) {
    const filepath = path.join(root, `book.${extension}`)
    const sourceZip = new AdmZip()
    sourceZip.addFile('001.jpg', Buffer.from(`image-${extension}`))
    sourceZip.addFile('note.txt', Buffer.from(`note-${extension}`))
    await fs.promises.writeFile(filepath, sourceZip.toBuffer())
    const repair = await prepareEhviewerRepair({
      action: {
        type: 'repair-ehviewer',
        repairKind: 'ehviewer-create-from-current-source',
        bookType: extension,
        bookId: `${extension}-create-book`,
        filepath,
        entryPath: '.ehviewer',
        pages: 1,
        identity: { gid: '123456', token: 'abcdef1234' }
      },
      backupDir: path.join(root, 'backup')
    })
    await repair.apply()
    const zip = new AdmZip(filepath)
    assert.equal(zip.getEntry('.ehviewer').getData().toString('utf8'), 'VERSION2\n00000000\n123456\nabcdef1234\n1\n-1\n-1\n1\n')
    assert.equal(zip.getEntry('001.jpg').getData().toString('utf8'), `image-${extension}`)
    assert.equal(zip.getEntry('note.txt').getData().toString('utf8'), `note-${extension}`)
    assert.equal(new AdmZip(repair.backupPath).getEntry('.ehviewer'), null)
    await repair.finalize()
  }
})

test('missing-marker creation rejects existing valid, invalid, and ambiguous targets', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ehviewer-create-existing-'))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  for (const [name, marker] of [['valid', 'VERSION2\n00000000\n123456\nabcdef1234\n1\n-1\n-1\n1\n'], ['invalid', 'broken marker']]) {
    const folderpath = path.join(root, name)
    await fs.promises.mkdir(folderpath)
    await fs.promises.writeFile(path.join(folderpath, '.ehviewer'), marker)
    await assert.rejects(prepareEhviewerRepair({
      action: {
        type: 'repair-ehviewer',
        repairKind: 'ehviewer-create-from-current-source',
        bookType: 'folder',
        bookId: `${name}-book`,
        filepath: folderpath,
        entryPath: '.ehviewer',
        pages: 1,
        identity: { gid: '123456', token: 'abcdef1234' }
      },
      backupDir: path.join(root, 'backup')
    }), /EHVIEWER_REPAIR_TARGET_EXISTS/)
  }
  const filepath = path.join(root, 'ambiguous.zip')
  const zip = new AdmZip()
  zip.addFile('.ehviewer', Buffer.from('one'))
  zip.addFile('nested/.ehviewer', Buffer.from('two'))
  await fs.promises.writeFile(filepath, zip.toBuffer())
  await assert.rejects(prepareEhviewerRepair({
    action: {
      type: 'repair-ehviewer',
      repairKind: 'ehviewer-create-from-current-source',
      bookType: 'zip',
      bookId: 'ambiguous-book',
      filepath,
      entryPath: '.ehviewer',
      pages: 1,
      identity: { gid: '123456', token: 'abcdef1234' }
    },
    backupDir: path.join(root, 'backup')
  }), /EHVIEWER_REPAIR_TARGET_EXISTS/)

  const nestedOnlyPath = path.join(root, 'nested-only.zip')
  const nestedOnlyZip = new AdmZip()
  nestedOnlyZip.addFile('nested/.ehviewer', Buffer.from('nested marker'))
  await fs.promises.writeFile(nestedOnlyPath, nestedOnlyZip.toBuffer())
  await assert.rejects(prepareEhviewerRepair({
    action: {
      type: 'repair-ehviewer',
      repairKind: 'ehviewer-create-from-current-source',
      bookType: 'zip',
      bookId: 'nested-only-book',
      filepath: nestedOnlyPath,
      entryPath: '.ehviewer',
      pages: 1,
      identity: { gid: '123456', token: 'abcdef1234' }
    },
    backupDir: path.join(root, 'backup')
  }), /EHVIEWER_REPAIR_TARGET_EXISTS/)
})

test('RAR and 7z-family repairs remain report-only', () => {
  for (const extension of ['.rar', '.cbr', '.7z', '.cb7']) {
    assert.deepEqual(getEhviewerRepairSupport({ filepath: `book${extension}`, type: 'archive' }), {
      supported: false,
      format: extension.slice(1),
      reason: 'EHVIEWER_REPAIR_ARCHIVE_UNSUPPORTED'
    })
  }
})

test('approved ehviewer repair rolls back on transaction failure and only updates local file stats on success', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ehviewer-execution-'))
  const library = path.join(root, 'Library')
  const auditStorePath = path.join(root, 'audit')
  const executionDir = path.join(auditStorePath, 'executions', 'repair-ehviewer')
  await Promise.all([fs.promises.mkdir(library, { recursive: true }), fs.promises.mkdir(executionDir, { recursive: true })])
  const filepath = path.join(library, 'book.zip')
  await fs.promises.writeFile(filepath, makeInvalidArchive())
  const original = await fs.promises.readFile(filepath)
  const stat = await fs.promises.stat(filepath)
  const databasePath = path.join(root, 'database.sqlite')
  const metadataPath = path.join(root, 'metadata.sqlite')
  const Manga = prepareMangaModel(databasePath)
  const Metadata = prepareMetadataModel(metadataPath)
  t.after(async () => {
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  await Promise.all([Manga.sync(), Metadata.sync()])
  const url = 'https://exhentai.org/g/3865827/75be22627a/'
  const sourceKey = extractMetadataSourceKey(url)
  await Manga.create({ id: 'repair-book', title: 'Local title', hash: 'repair-hash', metadataKey: sourceKey, filepath, type: 'zip', pageCount: 1, bundleSize: stat.size, mtime: stat.mtime.toISOString(), coverHash: 'cover', status: 'tagged', url, readCount: 7, mark: true })
  await Metadata.create({ sourceKey, hash: 'repair-hash', title: 'Current metadata title', status: 'tagged', url, tags: { artist: ['artist'] } })
  const anomaly = {
    id: 'invalid-ehviewer',
    type: 'ehviewer-invalid',
    action: {
      type: 'repair-ehviewer',
      repairKind: 'ehviewer-rebuild-from-current-metadata',
      bookType: 'zip',
      bookId: 'repair-book',
      filepath,
      entryPath: '.ehviewer',
      expectedSize: stat.size,
      expectedMtimeMs: stat.mtimeMs,
      currentUrl: url,
      expectedTitle: 'Current metadata title',
      pages: 1,
      identity: { gid: '3865827', token: '75be22627a' }
    }
  }
  const reportId = 'anomaly:ehviewer-repair'
  const common = {
    taskType: 'anomaly',
    anomalyReport: { reportId, executable: true, anomalies: [anomaly] },
    anomalyReview: { reportId, actionIds: [anomaly.id] },
    executionId: 'repair-ehviewer',
    executionDir,
    auditStorePath,
    library,
    Manga,
    Metadata,
    databasePath,
    metadataPath,
    collectionList: [],
    rendererState: {},
    verifyRepairAction: async () => ({ valid: true })
  }

  await assert.rejects(executeApprovedActions({
    ...common,
    setProgress: async state => {
      if (state.phase === 'writing-metadata' && state.completed === 1) throw new Error('TEST_TRANSACTION_FAILURE')
    }
  }), /TEST_TRANSACTION_FAILURE/)
  assert.deepEqual(await fs.promises.readFile(filepath), original)
  assert.equal((await Manga.findByPk('repair-book')).bundleSize, stat.size)

  const result = await executeApprovedActions({ ...common, executionId: 'repair-ehviewer-success' })
  const repairedBook = await Manga.findByPk('repair-book')
  const sharedMetadata = await Metadata.findByPk(sourceKey)
  assert.equal(result.repairedCount, 1)
  assert.deepEqual(await inspectEhviewerIdentity({ filepath, type: 'zip' }), {
    status: 'parsed',
    format: 'version2',
    entryPath: '.ehviewer',
    candidateCount: 1,
    gid: '3865827',
    token: '75be22627a'
  })
  assert.equal(repairedBook.url, url)
  assert.equal(repairedBook.readCount, 7)
  assert.equal(repairedBook.mark, true)
  assert.equal(sharedMetadata.title, 'Current metadata title')
  assert.deepEqual(sharedMetadata.tags, { artist: ['artist'] })
  assert.equal(repairedBook.bundleSize, (await fs.promises.stat(filepath)).size)
})

test('missing-marker approval does not invoke online repair validation', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ehviewer-create-execution-'))
  const library = path.join(root, 'Library')
  const auditStorePath = path.join(root, 'audit')
  const executionDir = path.join(auditStorePath, 'executions', 'create-ehviewer')
  await Promise.all([fs.promises.mkdir(library, { recursive: true }), fs.promises.mkdir(executionDir, { recursive: true })])
  const filepath = path.join(library, 'book.zip')
  const zip = new AdmZip()
  zip.addFile('001.jpg', Buffer.from('image-content'))
  await fs.promises.writeFile(filepath, zip.toBuffer())
  const stat = await fs.promises.stat(filepath)
  const databasePath = path.join(root, 'database.sqlite')
  const metadataPath = path.join(root, 'metadata.sqlite')
  const Manga = prepareMangaModel(databasePath)
  const Metadata = prepareMetadataModel(metadataPath)
  t.after(async () => {
    await Promise.all([Manga.sequelize.close(), Metadata.sequelize.close()])
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  await Promise.all([Manga.sync(), Metadata.sync()])
  const url = 'https://exhentai.org/g/3865827/75be22627a/'
  const sourceKey = extractMetadataSourceKey(url)
  await Manga.create({ id: 'create-book', title: 'Local title', hash: 'create-hash', metadataKey: sourceKey, filepath, type: 'zip', pageCount: 1, bundleSize: stat.size, mtime: stat.mtime.toISOString(), coverHash: 'cover', status: 'tagged', url, readCount: 7 })
  await Metadata.create({ sourceKey, hash: 'create-hash', title: 'Current metadata title', status: 'tagged', url })
  const anomaly = {
    id: 'absent-ehviewer',
    type: 'ehviewer-absent',
    action: {
      type: 'repair-ehviewer',
      repairKind: 'ehviewer-create-from-current-source',
      bookType: 'zip',
      bookId: 'create-book',
      filepath,
      entryPath: '.ehviewer',
      expectedSize: stat.size,
      expectedMtimeMs: stat.mtimeMs,
      currentUrl: url,
      pages: 1,
      identity: { gid: '3865827', token: '75be22627a' }
    }
  }
  const reportId = 'anomaly:ehviewer-create'
  const result = await executeApprovedActions({
    taskType: 'anomaly',
    anomalyReport: { reportId, executable: true, anomalies: [anomaly] },
    anomalyReview: { reportId, actionIds: [anomaly.id] },
    executionId: 'create-ehviewer',
    executionDir,
    auditStorePath,
    library,
    Manga,
    Metadata,
    databasePath,
    metadataPath,
    collectionList: [],
    rendererState: {},
    verifyRepairAction: async () => { throw new Error('ONLINE_REPAIR_VALIDATION_MUST_NOT_RUN') }
  })
  assert.equal(result.repairedCount, 1)
  assert.equal(new AdmZip(filepath).getEntry('.ehviewer').getData().toString('utf8'), 'VERSION2\n00000000\n3865827\n75be22627a\n1\n-1\n-1\n1\n')
  assert.equal((await Metadata.findByPk(sourceKey)).title, 'Current metadata title')
})
