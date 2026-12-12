const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { parseArgs, isDeepStrictEqual } = require('node:util')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')

// Run once against a stopped installation or its database copies. Both phases
// use the installation's actual metadata loader; neither reads book archives.
const loadRuntime = runtimeRoot => ({
  ...require(path.join(runtimeRoot, 'modules/audit/ai_snapshot.js')),
  ...require(path.join(runtimeRoot, 'modules/audit/ai_relation_contract.js')),
  stableId: require(path.join(runtimeRoot, 'modules/audit/utils.js')).stableId
})

const openSemanticCache = async (filename, apply = false) => {
  const stat = await fs.stat(filename).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!stat) return { reason: 'cache-file-missing' }
  const cache = await open({ filename, driver: sqlite3.Database, mode: apply ? sqlite3.OPEN_READWRITE : sqlite3.OPEN_READONLY })
  try {
    if (await cache.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_results'")) return { cache }
  } catch (error) {
    await cache.close()
    throw error
  }
  await cache.close()
  return { reason: 'ai-results-table-missing' }
}

const validateEnvelope = (envelope, book, snapshotKey, runtime) => {
  if (envelope?.kind !== 'book-semantic' || !(envelope.version >= 3)) return { status: 'invalid', reason: 'semantic-envelope-required' }
  if (envelope.snapshotKey !== snapshotKey) return { status: 'changed', reason: 'old-envelope-input-mismatch' }
  if (envelope.promptVersion !== runtime.AI_PROMPT_VERSION) return { status: 'invalid', reason: 'prompt-version-mismatch' }
  try {
    const payload = runtime.buildRelationRequest({ task: 'normalize', books: [book], pairs: [] })
    const value = runtime.validateRelationResult({ books: [envelope.value], relations: [] }, payload, { mode: 'normalize' }).books[0]
    if (value.uncertainties.includes('AI omitted this book; its semantics remain unknown.')) return { status: 'invalid', reason: 'omitted-book' }
    return { status: 'eligible' }
  } catch (error) {
    return { status: 'invalid', reason: error.validation?.reason || 'single-book-validation-failed' }
  }
}

// Only old derived references with a proven original-title origin may move.
// The old parsed titleParts are exported data, not an alternate runtime parser.
const rebindEvidenceReferences = (record, book, runtime) => {
  const normalized = value => String(value).normalize('NFKC').replace(/\s+/g, ' ').trim()
  const payload = runtime.buildRelationRequest({ task: 'normalize', books: [book], pairs: [] })
  const evidenceRefs = []
  let reboundReferences = 0
  for (const ref of record.envelope.value.evidenceRefs) {
    try {
      runtime.validateRelationResult({ books: [{ ...record.envelope.value, evidenceRefs: [ref] }], relations: [] }, payload, { mode: 'normalize' })
      evidenceRefs.push(ref)
      continue
    } catch (error) {
      if (error.validation?.reason !== 'EVIDENCE_MISMATCH') return null
    }
    if (!['familyTitle', 'partCoverage', 'volume', 'publications'].includes(ref.field)) return null
    const literalField = ['title_jpn', 'title'].find(field => book[field] && normalized(book[field]).includes(normalized(ref.quote)))
    let replacements = []
    if (literalField) replacements = [{ bookId: book.id, field: literalField, quote: ref.quote }]
    else if (ref.field === 'publications') {
      let parsed
      try { parsed = JSON.parse(ref.quote) } catch { return null }
      replacements = (Array.isArray(parsed) ? parsed : [parsed]).map(publication => {
        const field = ['title_jpn', 'title'].find(field => publication?.rawText && book[field] && normalized(book[field]).includes(normalized(publication.rawText)))
        return field ? { bookId: book.id, field, quote: publication.rawText } : null
      })
      if (!replacements.length || replacements.some(ref => !ref)) return null
    } else {
      let derived = ref.quote
      if (ref.field !== 'familyTitle') {
        try { derived = JSON.parse(ref.quote) } catch { return null }
      }
      const part = record.summary.semantic.titleParts.find(part => ['title', 'title_jpn'].includes(part.origin) &&
        book[part.origin] && normalized(book[part.origin]) === normalized(part.original) &&
        (ref.field === 'familyTitle' ? part.familyTitle && normalized(part.familyTitle).includes(normalized(derived))
          : isDeepStrictEqual(part[ref.field], derived)))
      if (part) replacements = [{ bookId: book.id, field: part.origin, quote: book[part.origin] }]
    }
    if (!replacements.length) return null
    evidenceRefs.push(...replacements)
    reboundReferences++
  }
  return { envelope: { ...record.envelope, value: { ...record.envelope.value, evidenceRefs } }, reboundReferences }
}

const exportSemanticCache = async options => {
  const runtime = loadRuntime(options.runtimeRoot)
  const { cache, reason } = await openSemanticCache(options.cachePath)
  const result = { formatVersion: 1, createdAt: new Date().toISOString(), promptVersion: runtime.AI_PROMPT_VERSION,
    ...(reason ? { skipped: true, reason } : {}),
    counts: { total: 0, eligible: 0, missing: 0, changed: 0, invalid: 0 }, books: [] }
  try {
    const books = cache ? await runtime.loadAiBooks(options) : []
    result.counts.total = books.length
    for (const summary of books) {
      const snapshotKey = runtime.bookSnapshotKey(summary)
      const fingerprint = runtime.stableId('ai-semantic-v4', snapshotKey, runtime.AI_PROMPT_VERSION)
      const row = await cache.get('SELECT result FROM ai_results WHERE fingerprint = ?', fingerprint)
      let envelope = null
      let validation = { status: 'missing', reason: 'old-canonical-envelope-missing' }
      if (row) {
        try {
          envelope = JSON.parse(row.result)
          validation = validateEnvelope(envelope, summary, snapshotKey, runtime)
        }
        catch { validation = { status: 'invalid', reason: 'invalid-envelope-json' } }
      }
      result.counts[validation.status]++
      result.books.push({ summary, snapshotKey, fingerprint, envelope, ...validation })
    }
  } finally {
    await cache?.close()
  }
  await fs.writeFile(options.outputPath, JSON.stringify(result))
  return { phase: 'export', counts: result.counts, ...(reason ? { skipped: true, reason } : {}) }
}

const migrateSemanticCache = async options => {
  const runtime = loadRuntime(path.join(__dirname, '..'))
  const exported = JSON.parse(await fs.readFile(options.inputPath, 'utf8'))
  if (exported.formatVersion !== 1 || !Array.isArray(exported.books) || exported.books.some(record =>
    !record.summary || typeof record.summary.id !== 'string' || typeof record.snapshotKey !== 'string' ||
    typeof record.fingerprint !== 'string' || !['eligible', 'missing', 'changed', 'invalid'].includes(record.status))) throw new Error('MIGRATION_EXPORT_INVALID')
  const exportedById = new Map(exported.books.map(record => [record.summary.id, record]))
  if (exportedById.size !== exported.books.length) throw new Error('MIGRATION_EXPORT_DUPLICATE_BOOK')
  const { cache, reason } = await openSemanticCache(options.cachePath, options.apply)
  const result = { phase: 'migrate', mode: options.apply ? 'apply' : 'dry-run', createdAt: new Date().toISOString(),
    ...(reason ? { skipped: true, reason } : {}),
    counts: { total: 0, eligible: 0, missing: 0, changed: 0, invalid: 0, rebound: 0, alreadyMigrated: 0, migrated: 0 }, books: [] }
  const writes = []
  try {
    const books = cache ? await runtime.loadAiBooks(options) : []
    result.counts.total = books.length
    for (const book of books) {
      const record = exportedById.get(book.id)
      const snapshotKey = runtime.bookSnapshotKey(book)
      const fingerprint = runtime.stableId('ai-semantic-v4', snapshotKey, runtime.AI_PROMPT_VERSION)
      let validation
      let envelope = record?.envelope
      let reboundReferences = 0
      if (!record) validation = { status: 'missing', reason: 'book-not-in-old-export' }
      else if (record.status !== 'eligible') validation = { status: record.status, reason: record.reason }
      else if (runtime.bookSnapshotKey(record.summary) !== snapshotKey) validation = { status: 'changed', reason: 'raw-input-changed' }
      else if (record.fingerprint !== runtime.stableId('ai-semantic-v4', record.snapshotKey, exported.promptVersion) || exported.promptVersion !== runtime.AI_PROMPT_VERSION) {
        validation = { status: 'invalid', reason: 'export-identity-or-prompt-mismatch' }
      } else validation = validateEnvelope(record.envelope, book, record.snapshotKey, runtime)
      if (record?.status === 'eligible' && validation.status === 'invalid' && validation.reason === 'EVIDENCE_MISMATCH') {
        const rebound = rebindEvidenceReferences(record, book, runtime)
        if (rebound) {
          validation = validateEnvelope(rebound.envelope, book, record.snapshotKey, runtime)
          if (validation.status === 'eligible') {
            envelope = rebound.envelope
            reboundReferences = rebound.reboundReferences
            result.counts.rebound++
          }
        } else validation = { status: 'invalid', reason: 'evidence-has-no-proven-title-origin' }
      }
      result.counts[validation.status]++
      const outcome = { bookId: book.id, oldFingerprint: record?.fingerprint || null, fingerprint, ...validation,
        ...(reboundReferences ? { reboundReferences } : {}) }
      if (validation.status === 'eligible') {
        const existing = await cache.get('SELECT result FROM ai_results WHERE fingerprint = ?', fingerprint)
        let alreadyMigrated = false
        if (existing) {
          try { alreadyMigrated = validateEnvelope(JSON.parse(existing.result), book, snapshotKey, runtime).status === 'eligible' }
          catch { /* A valid exported value may replace an unreadable destination row. */ }
        }
        if (alreadyMigrated) {
          result.counts.alreadyMigrated++
          outcome.alreadyMigrated = true
        } else {
          // Only proven evidenceRefs and snapshotKey may change in the new row.
          writes.push({ fingerprint, envelope: { ...envelope, snapshotKey } })
        }
      }
      result.books.push(outcome)
    }
    if (options.apply && writes.length) {
      await cache.exec('BEGIN IMMEDIATE')
      for (const row of writes) await cache.run('INSERT OR REPLACE INTO ai_results(fingerprint,result,createdAt) VALUES(?,?,?)',
        row.fingerprint, JSON.stringify(row.envelope), row.envelope.createdAt || new Date().toISOString())
      await cache.exec('COMMIT')
      result.counts.migrated = writes.length
    }
  } finally {
    // SQLite rolls back an uncommitted transaction when this connection closes.
    await cache?.close()
  }
  if (options.reportPath) await fs.writeFile(options.reportPath, JSON.stringify(result, null, 2))
  return result
}

const upgradeSemanticCache = async options => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'emm-ai-semantic-upgrade-'))
  const inputPath = path.join(temporaryRoot, 'old-inputs.json')
  try {
    const exported = await exportSemanticCache({ ...options, outputPath: inputPath })
    const migrated = await migrateSemanticCache({ ...options, inputPath, reportPath: undefined })
    const result = { ...migrated, phase: 'upgrade', exportCounts: exported.counts }
    if (options.reportPath) await fs.writeFile(options.reportPath, JSON.stringify(result, null, 2))
    return result
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true })
  }
}

const main = async () => {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'runtime-root': { type: 'string' }, database: { type: 'string' }, metadata: { type: 'string' }, cache: { type: 'string' },
    'library-root': { type: 'string' }, 'store-path': { type: 'string' }, 'library-key': { type: 'string', default: 'default' },
    output: { type: 'string' }, input: { type: 'string' }, report: { type: 'string' },
    apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' }
  } })
  const phase = positionals[0]
  if (values.help) {
    console.log('Usage: node test/migrate-ai-semantic-cache.cjs upgrade --runtime-root <old-installation> --database <database.sqlite> --metadata <metadata.sqlite> --cache <audit-cache.sqlite> --library-root <library> [--store-path <store>] [--dry-run|--apply] [--report <report.json>]\n       node test/migrate-ai-semantic-cache.cjs export --runtime-root <old-installation> --database <database.sqlite> --metadata <metadata.sqlite> --cache <audit-cache.sqlite> --library-root <library> [--store-path <store>] --output <old-inputs.json>\n       node test/migrate-ai-semantic-cache.cjs migrate --database <database.sqlite> --metadata <metadata.sqlite> --cache <audit-cache.sqlite> --library-root <library> [--store-path <store>] --input <old-inputs.json> [--dry-run|--apply] [--report <report.json>]')
    return
  }
  if (positionals.length !== 1 || !['export', 'migrate', 'upgrade'].includes(phase)) throw new Error('MIGRATION_PHASE_REQUIRED: upgrade, export or migrate')
  for (const name of ['database', 'metadata', 'cache', 'library-root',
    ...(phase === 'export' ? ['runtime-root', 'output'] : phase === 'upgrade' ? ['runtime-root'] : ['input'])]) {
    if (!values[name]) throw new Error('MIGRATION_ARGUMENT_REQUIRED: --' + name)
  }
  if (values.apply && (values['dry-run'] || phase === 'export')) throw new Error('MIGRATION_MODES_CONFLICT')
  const options = {
    runtimeRoot: path.resolve(values['runtime-root'] || path.join(__dirname, '..')),
    databasePath: path.resolve(values.database), metadataPath: path.resolve(values.metadata), cachePath: path.resolve(values.cache),
    libraryRoot: values['library-root'], storePath: values['store-path'] || path.dirname(path.resolve(values.database)), libraryKey: values['library-key'],
    outputPath: values.output && path.resolve(values.output), inputPath: values.input && path.resolve(values.input),
    reportPath: values.report && path.resolve(values.report), apply: Boolean(values.apply)
  }
  const result = phase === 'export' ? await exportSemanticCache(options)
    : phase === 'upgrade' ? await upgradeSemanticCache(options) : await migrateSemanticCache(options)
  const { books, ...summary } = result
  console.log(JSON.stringify(summary))
}

if (require.main === module) main().catch(error => { console.error(error.code || error.message); process.exitCode = 1 })

module.exports = { exportSemanticCache, migrateSemanticCache, upgradeSemanticCache }
