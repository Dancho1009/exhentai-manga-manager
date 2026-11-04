const fs = require('node:fs/promises')
const path = require('node:path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { extractMetadataSourceKey } = require('../modules/audit/utils.js')

const SOURCE_FIELDS = ['title', 'title_jpn', 'filecount', 'posted', 'filesize', 'category', 'url', 'rating', 'tags']
const TARGET_FIELDS = ['sourceKey', 'hash', 'title', 'status', 'rating', 'tags', 'title_jpn', 'filecount', 'posted', 'filesize', 'category', 'url', 'mark', 'createdAt', 'updatedAt']
const quote = value => `"${String(value).replace(/"/g, '""')}"`
const sortValues = values => [...values].sort((left, right) => String(left).localeCompare(String(right)))
const isMissing = value => value === null || value === undefined
const isNonEmptyText = value => typeof value === 'string' && value.trim() !== ''

const stableStringify = value => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

const parseTags = value => {
  if (isMissing(value) || (typeof value === 'string' && value.trim() === '')) return { state: 'missing', value: null }
  let parsed
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value
  } catch {
    return { state: 'invalid', value: null, reason: 'invalid-json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { state: 'invalid', value: null, reason: 'not-object' }
  return { state: 'valid', value: stableStringify(parsed) }
}

const tagReportEntry = (table, row) => {
  const key = table === 'Mangas' ? row.id : row.hash
  const parsed = parseTags(row.tags)
  return parsed.state === 'invalid' ? { table, key: String(key), reason: parsed.reason } : null
}

const openDatabase = (filename, readonly) => open({
  filename,
  driver: sqlite3.Database,
  ...(readonly ? { mode: sqlite3.OPEN_READONLY } : {})
})

const inspectTable = async (database, name) => {
  const columns = await database.all(`PRAGMA table_info(${quote(name)})`)
  if (!columns.length) throw new Error(`MIGRATION_TABLE_MISSING:${name}`)
  const indexes = []
  for (const index of await database.all(`PRAGMA index_list(${quote(name)})`)) {
    indexes.push({
      ...index,
      columns: await database.all(`PRAGMA index_info(${quote(index.name)})`)
    })
  }
  indexes.sort((left, right) => String(left.name).localeCompare(String(right.name)))
  return { columns, indexes }
}

const readSnapshot = async ({ databasePath, metadataPath, readonly = true }) => {
  const database = await openDatabase(databasePath, readonly)
  const metadata = await openDatabase(metadataPath, readonly)
  try {
    const [mangaSchema, metadataSchema, mangas, metadataRows] = await Promise.all([
      inspectTable(database, 'Mangas'),
      inspectTable(metadata, 'Metadata'),
      database.all('SELECT * FROM "Mangas" ORDER BY id'),
      metadata.all('SELECT * FROM "Metadata" ORDER BY hash')
    ])
    metadataRows.sort((left, right) => `${left.hash ?? ''}:${left.sourceKey ?? ''}`.localeCompare(`${right.hash ?? ''}:${right.sourceKey ?? ''}`))
    return { mangaSchema, metadataSchema, mangas, metadataRows }
  } finally {
    await Promise.all([database.close(), metadata.close()])
  }
}

const addToSetMap = (map, key, value) => {
  if (!map.has(key)) map.set(key, new Set())
  map.get(key).add(value)
}

const buildRatingSummary = rows => ({
  rows: rows.length,
  nonNull: rows.filter(row => !isMissing(row.rating)).length,
  null: rows.filter(row => isMissing(row.rating)).length,
  zero: rows.filter(row => !isMissing(row.rating) && Number(row.rating) === 0).length
})

const sameRating = (left, right) => !isMissing(left) && !isMissing(right) && Number(left) === Number(right)

const buildAnalysis = snapshot => {
  const mangaSourceById = new Map()
  const metadataSourceByHash = new Map()
  const sourceKeysFromMangas = new Set()
  const sourceKeysFromMetadata = new Set()
  const hashToSources = new Map()
  const sourceToHashes = new Map()
  const mangaNoUrl = []
  const metadataNoUrl = []
  const mangaInvalidUrl = []
  const metadataInvalidUrl = []
  const invalidTags = []
  const metadataCandidates = new Map()
  const mangaHashes = new Set()

  for (const row of snapshot.mangas) {
    if (!isMissing(row.hash)) mangaHashes.add(String(row.hash))
    const url = isNonEmptyText(row.url) ? row.url.trim() : null
    if (!url) {
      mangaNoUrl.push(String(row.id))
    } else {
      const sourceKey = extractMetadataSourceKey(url)
      if (!sourceKey) mangaInvalidUrl.push({ id: String(row.id), url })
      else {
        mangaSourceById.set(String(row.id), sourceKey)
        sourceKeysFromMangas.add(sourceKey)
        if (!isMissing(row.hash)) {
          addToSetMap(hashToSources, String(row.hash), sourceKey)
          addToSetMap(sourceToHashes, sourceKey, String(row.hash))
        }
      }
    }
    const invalid = tagReportEntry('Mangas', row)
    if (invalid) invalidTags.push(invalid)
  }

  for (const row of snapshot.metadataRows) {
    if (!isMissing(row.hash)) metadataSourceByHash.set(String(row.hash), row)
    const url = isNonEmptyText(row.url) ? row.url.trim() : null
    if (!url) metadataNoUrl.push(String(row.hash))
    else {
      const sourceKey = extractMetadataSourceKey(url)
      if (!sourceKey) metadataInvalidUrl.push({ hash: String(row.hash), url })
      else {
        sourceKeysFromMetadata.add(sourceKey)
        if (!metadataCandidates.has(sourceKey)) metadataCandidates.set(sourceKey, [])
        metadataCandidates.get(sourceKey).push(row)
      }
    }
    const invalid = tagReportEntry('Metadata', row)
    if (invalid) invalidTags.push(invalid)
  }

  for (const candidates of metadataCandidates.values()) candidates.sort((left, right) => String(left.hash).localeCompare(String(right.hash)))

  const sameHashMultiSource = [...hashToSources.entries()]
    .filter(([, sources]) => sources.size > 1)
    .map(([hash, sources]) => {
      const mangaIds = snapshot.mangas
        .filter(row => String(row.hash) === hash && mangaSourceById.has(String(row.id)))
        .map(row => String(row.id))
      return { hash, sourceKeys: sortValues(sources), mangaIds: sortValues(mangaIds) }
    })
    .sort((left, right) => left.hash.localeCompare(right.hash))
  const sameSourceMultiHash = [...sourceToHashes.entries()]
    .filter(([, hashes]) => hashes.size > 1)
    .map(([sourceKey, hashes]) => {
      const mangaIds = snapshot.mangas
        .filter(row => mangaSourceById.get(String(row.id)) === sourceKey)
        .map(row => String(row.id))
      return { sourceKey, hashes: sortValues(hashes), mangaIds: sortValues(mangaIds) }
    })
    .sort((left, right) => left.sourceKey.localeCompare(right.sourceKey))

  const orphanMetadata = snapshot.metadataRows
    .filter(row => !mangaHashes.has(String(row.hash)))
    .map(row => ({ hash: String(row.hash), url: isNonEmptyText(row.url) ? row.url.trim() : null,
      sourceKey: isNonEmptyText(row.url) ? extractMetadataSourceKey(row.url.trim()) : null }))
    .sort((left, right) => left.hash.localeCompare(right.hash))

  const conflicts = [...metadataCandidates.entries()]
    .filter(([, candidates]) => candidates.length > 1)
    .map(([sourceKey, candidates]) => {
      const fields = SOURCE_FIELDS.filter(field => {
        if (field === 'tags') {
          const values = candidates.map(candidate => parseTags(candidate.tags))
            .map(parsed => parsed.state === 'valid' ? parsed.value : parsed.state === 'missing' ? null : `invalid:${parsed.reason}`)
          return new Set(values).size > 1
        }
        return new Set(candidates.map(candidate => isMissing(candidate[field]) ? null : candidate[field])).size > 1
      })
      const values = candidate => Object.fromEntries([...SOURCE_FIELDS].sort().map(field => {
        if (field === 'tags') {
          const parsed = parseTags(candidate.tags)
          return [field, parsed.state === 'valid' ? JSON.parse(parsed.value) : parsed.state === 'missing' ? null : { state: parsed.state, reason: parsed.reason }]
        }
        return [field, isMissing(candidate[field]) ? null : candidate[field]]
      }))
      return {
        sourceKey,
        candidateHashes: sortValues(candidates.map(candidate => String(candidate.hash))),
        candidates: candidates.map(candidate => ({ hash: String(candidate.hash), values: values(candidate) })),
        fields: fields.sort()
      }
    })
    .sort((left, right) => left.sourceKey.localeCompare(right.sourceKey))

  const ratingMangas = buildRatingSummary(snapshot.mangas)
  const ratingMetadata = buildRatingSummary(snapshot.metadataRows)
  const joinedByHash = { equal: 0, different: 0, mangaOnly: 0, metadataOnly: 0, bothNull: 0, metadataMissing: 0, equalZero: 0, differentWithZero: 0 }
  const migration = { equalCleared: 0, differentPreserved: 0, metadataMissingPreserved: 0, metadataNullPreserved: 0, mangaNull: 0 }
  for (const manga of snapshot.mangas) {
    const metadata = metadataSourceByHash.get(String(manga.hash))
    if (!metadata) {
      joinedByHash.metadataMissing += 1
      if (!isMissing(manga.rating)) joinedByHash.mangaOnly += 1
      if (isMissing(manga.rating)) migration.mangaNull += 1
      else migration.metadataMissingPreserved += 1
      continue
    }
    if (isMissing(manga.rating) && isMissing(metadata.rating)) {
      joinedByHash.bothNull += 1
      migration.mangaNull += 1
    } else if (isMissing(manga.rating)) {
      joinedByHash.metadataOnly += 1
      migration.mangaNull += 1
    } else if (isMissing(metadata.rating)) {
      joinedByHash.mangaOnly += 1
      migration.metadataNullPreserved += 1
    }
    else if (sameRating(manga.rating, metadata.rating)) {
      joinedByHash.equal += 1
      migration.equalCleared += 1
      if (Number(manga.rating) === 0) joinedByHash.equalZero += 1
    } else {
      joinedByHash.different += 1
      migration.differentPreserved += 1
      if (Number(manga.rating) === 0 || Number(metadata.rating) === 0) joinedByHash.differentWithZero += 1
    }
  }

  return {
    mangaSourceById,
    metadataByHash: metadataSourceByHash,
    metadataCandidates,
    sourceKeys: new Set([...sourceKeysFromMangas, ...sourceKeysFromMetadata]),
    counts: {
      mangas: {
        rows: snapshot.mangas.length,
        hashes: mangaHashes.size,
        sourceKeys: sourceKeysFromMangas.size,
        noUrl: mangaNoUrl.length,
        invalidUrl: mangaInvalidUrl.length,
        metadataKeyAssignments: mangaSourceById.size
      },
      metadata: {
        rows: snapshot.metadataRows.length,
        hashes: new Set(snapshot.metadataRows.filter(row => !isMissing(row.hash)).map(row => String(row.hash))).size,
        sourceKeys: sourceKeysFromMetadata.size,
        noUrl: metadataNoUrl.length,
        invalidUrl: metadataInvalidUrl.length,
        orphanRows: orphanMetadata.length
      },
      groups: { sameHashMultiSource: sameHashMultiSource.length, sameSourceMultiHash: sameSourceMultiHash.length },
      invalidTags: {
        mangas: invalidTags.filter(item => item.table === 'Mangas').length,
        metadata: invalidTags.filter(item => item.table === 'Metadata').length,
        total: invalidTags.length
      }
    },
    details: {
      mangaNoUrl: sortValues(mangaNoUrl),
      metadataNoUrl: sortValues(metadataNoUrl),
      mangaInvalidUrl: mangaInvalidUrl.sort((left, right) => left.id.localeCompare(right.id)),
      metadataInvalidUrl: metadataInvalidUrl.sort((left, right) => left.hash.localeCompare(right.hash)),
      sameHashMultiSource,
      sameSourceMultiHash,
      orphanMetadata,
      invalidTags: invalidTags.sort((left, right) => `${left.table}:${left.key}`.localeCompare(`${right.table}:${right.key}`)),
      conflicts
    },
    rating: { mangas: ratingMangas, metadata: ratingMetadata, joinedByHash, migration }
  }
}

const makeReport = ({ databasePath, metadataPath, snapshot, analysis, mode }) => ({
  version: 1,
  mode,
  paths: { database: path.resolve(databasePath), metadata: path.resolve(metadataPath) },
  schema: { mangas: snapshot.mangaSchema, metadata: snapshot.metadataSchema },
  counts: analysis.counts,
  sourceKeys: { mangas: analysis.counts.mangas.sourceKeys, metadata: analysis.counts.metadata.sourceKeys, union: analysis.sourceKeys.size },
  details: analysis.details,
  rating: analysis.rating
})

const mergeField = (candidates, field) => {
  if (field === 'tags') {
    const parsed = candidates.map(candidate => parseTags(candidate.tags))
    const values = parsed.map(item => item.state === 'valid' ? item.value : item.state === 'missing' ? null : `invalid:${item.reason}`)
    return new Set(values).size === 1 && parsed[0].state === 'valid' ? JSON.parse(parsed[0].value) : {}
  }
  const values = candidates.map(candidate => isMissing(candidate[field]) ? null : candidate[field])
  return new Set(values).size === 1 ? values[0] : null
}

const firstCandidateField = (candidates, field) => candidates.length ? candidates[0][field] ?? null : null

const buildMetadataRows = analysis => sortValues([...analysis.sourceKeys]).map(sourceKey => {
  const candidates = analysis.metadataCandidates.get(sourceKey) || []
  const row = {
    sourceKey,
    hash: mergeField(candidates, 'hash'),
    title: mergeField(candidates, 'title'),
    status: firstCandidateField(candidates, 'status'),
    rating: mergeField(candidates, 'rating'),
    tags: candidates.length ? mergeField(candidates, 'tags') : {},
    title_jpn: mergeField(candidates, 'title_jpn'),
    filecount: mergeField(candidates, 'filecount'),
    posted: mergeField(candidates, 'posted'),
    filesize: mergeField(candidates, 'filesize'),
    category: mergeField(candidates, 'category'),
    url: mergeField(candidates, 'url'),
    mark: firstCandidateField(candidates, 'mark') ?? 0,
    createdAt: firstCandidateField(candidates, 'createdAt'),
    updatedAt: firstCandidateField(candidates, 'updatedAt')
  }
  row.tags = JSON.stringify(row.tags || {})
  return row
})

const backupDatabase = async (filename, target) => {
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.rm(target, { force: true })
  const database = await openDatabase(filename, true)
  try {
    await database.run('VACUUM INTO ?', target)
  } finally {
    await database.close()
  }
  return target
}

const formatBackupTimestamp = date => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')

const makeBackupPlan = backupDir => {
  const directory = path.resolve(backupDir)
  const timestamp = formatBackupTimestamp(new Date())
  return {
    directory,
    timestamp,
    files: {
      database: path.join(directory, `${timestamp}-database.sqlite`),
      metadata: path.join(directory, `${timestamp}-metadata.sqlite`)
    }
  }
}

const writeReport = async (reportPath, report) => {
  await fs.mkdir(path.dirname(path.resolve(reportPath)), { recursive: true })
  await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

const hasColumn = (schema, name) => schema.columns.some(column => column.name === name)

const applyMetadata = async (metadataPath, snapshot, analysis) => {
  const database = await openDatabase(metadataPath, false)
  try {
    if (hasColumn(snapshot.metadataSchema, 'sourceKey')) return { rebuilt: false, rows: 0 }
    await database.exec('BEGIN')
    try {
      await database.exec(`CREATE TABLE "Metadata_new" (
        sourceKey TEXT NOT NULL PRIMARY KEY,
        hash TEXT,
        title TEXT,
        status TEXT,
        rating REAL,
        tags TEXT DEFAULT '{}',
        title_jpn TEXT,
        filecount INTEGER,
        posted INTEGER,
        filesize INTEGER,
        category TEXT,
        url TEXT,
        mark INTEGER DEFAULT 0,
        createdAt DATETIME,
        updatedAt DATETIME
      )`)
      const fields = TARGET_FIELDS.map(quote).join(', ')
      const placeholders = TARGET_FIELDS.map(() => '?').join(', ')
      for (const row of buildMetadataRows(analysis)) {
        await database.run(`INSERT INTO "Metadata_new" (${fields}) VALUES (${placeholders})`, TARGET_FIELDS.map(field => row[field]))
      }
      await database.exec('DROP TABLE "Metadata"')
      await database.exec('ALTER TABLE "Metadata_new" RENAME TO "Metadata"')
      await database.exec('CREATE INDEX "Metadata_hash_idx" ON "Metadata"("hash")')
      await database.exec('COMMIT')
    } catch (error) {
      await database.exec('ROLLBACK')
      throw error
    }
    return { rebuilt: true, rows: analysis.sourceKeys.size }
  } finally {
    await database.close()
  }
}

const applyMangas = async (databasePath, snapshot, analysis) => {
  const database = await openDatabase(databasePath, false)
  try {
    const mangaSchema = await inspectTable(database, 'Mangas')
    await database.exec('BEGIN')
    try {
      if (!hasColumn(mangaSchema, 'metadataKey')) await database.exec('ALTER TABLE "Mangas" ADD COLUMN "metadataKey" TEXT')
      await database.exec('CREATE INDEX IF NOT EXISTS "Mangas_metadataKey_idx" ON "Mangas"("metadataKey")')
      for (const manga of snapshot.mangas) {
        const metadata = analysis.metadataByHash.get(String(manga.hash))
        const rating = !isMissing(manga.rating) && metadata && sameRating(manga.rating, metadata.rating) ? null : manga.rating ?? null
        await database.run('UPDATE "Mangas" SET "metadataKey" = ?, "rating" = ? WHERE "id" = ?',
          analysis.mangaSourceById.get(String(manga.id)) || null, rating, manga.id)
      }
      await database.exec('COMMIT')
    } catch (error) {
      await database.exec('ROLLBACK')
      throw error
    }
    return { assigned: analysis.mangaSourceById.size }
  } finally {
    await database.close()
  }
}

const verifyDatabases = async (databasePath, metadataPath) => {
  const snapshot = await readSnapshot({ databasePath, metadataPath, readonly: true })
  const [database, metadata] = await Promise.all([
    openDatabase(databasePath, true),
    openDatabase(metadataPath, true)
  ])
  try {
    const [databaseCheck, metadataCheck] = await Promise.all([database.get('PRAGMA quick_check'), metadata.get('PRAGMA quick_check')])
    const metadataKeys = new Set(snapshot.metadataRows.map(row => row.sourceKey))
    const referencedKeys = snapshot.mangas.filter(row => !isMissing(row.metadataKey)).map(row => row.metadataKey)
    const missingReferences = referencedKeys.filter(key => !metadataKeys.has(key))
    const primaryKeys = {
      mangas: snapshot.mangaSchema.columns.filter(column => column.pk > 0).sort((left, right) => left.pk - right.pk).map(column => column.name),
      metadata: snapshot.metadataSchema.columns.filter(column => column.pk > 0).sort((left, right) => left.pk - right.pk).map(column => column.name)
    }
    const indexes = {
      mangas: snapshot.mangaSchema.indexes.map(index => index.name).sort(),
      metadata: snapshot.metadataSchema.indexes.map(index => index.name).sort()
    }
    const hashColumn = snapshot.metadataSchema.columns.find(column => column.name === 'hash')
    const hashIndex = snapshot.metadataSchema.indexes.find(index => index.columns.some(column => column.name === 'hash'))
    return {
      rowCounts: { mangas: snapshot.mangas.length, metadata: snapshot.metadataRows.length },
      primaryKeys,
      indexes,
      sourceKeyUnique: snapshot.metadataRows.every(row => isNonEmptyText(row.sourceKey)) && metadataKeys.size === snapshot.metadataRows.length,
      metadataKeyReferences: { total: referencedKeys.length, null: snapshot.mangas.length - referencedKeys.length, missing: missingReferences.length },
      legacyHashCompat: {
        column: Boolean(hashColumn),
        primaryKey: Boolean(hashColumn?.pk),
        index: Boolean(hashIndex),
        unique: Boolean(hashIndex && hashIndex.unique === 1)
      },
      quickCheck: { database: Object.values(databaseCheck)[0], metadata: Object.values(metadataCheck)[0] }
    }
  } finally {
    await Promise.all([database.close(), metadata.close()])
  }
}

const assertPostApplyVerification = (verification, expectedRows) => {
  const failures = []
  if (verification.quickCheck.database !== 'ok') failures.push('database-quick-check')
  if (verification.quickCheck.metadata !== 'ok') failures.push('metadata-quick-check')
  if (JSON.stringify(verification.primaryKeys.mangas) !== JSON.stringify(['id'])) failures.push('mangas-primary-key')
  if (JSON.stringify(verification.primaryKeys.metadata) !== JSON.stringify(['sourceKey'])) failures.push('metadata-primary-key')
  if (!verification.indexes.mangas.includes('Mangas_metadataKey_idx')) failures.push('metadata-key-index')
  if (!verification.indexes.metadata.includes('Metadata_hash_idx')) failures.push('legacy-hash-index')
  if (!verification.sourceKeyUnique) failures.push('source-key-unique')
  if (verification.metadataKeyReferences.missing !== 0) failures.push('metadata-key-reference')
  if (verification.rowCounts.mangas !== expectedRows.mangas) failures.push('mangas-row-count')
  if (verification.rowCounts.metadata !== expectedRows.metadata) failures.push('metadata-row-count')
  if (!verification.legacyHashCompat.column || verification.legacyHashCompat.primaryKey || !verification.legacyHashCompat.index || verification.legacyHashCompat.unique) failures.push('legacy-hash-compat')
  if (failures.length) throw new Error(`MIGRATION_POST_VERIFY_FAILED:${failures.join(',')}`)
}

const runMigration = async ({ databasePath, metadataPath, mode = 'dry-run', backupDir, reportPath } = {}) => {
  if (!databasePath || !metadataPath) throw new Error('MIGRATION_DATABASE_PATHS_REQUIRED')
  if (!['dry-run', 'apply'].includes(mode)) throw new Error('MIGRATION_MODE_INVALID')
  if (mode === 'apply' && !backupDir) throw new Error('MIGRATION_BACKUP_DIR_REQUIRED')
  const snapshot = await readSnapshot({ databasePath: path.resolve(databasePath), metadataPath: path.resolve(metadataPath), readonly: true })
  const analysis = buildAnalysis(snapshot)
  const report = makeReport({ databasePath, metadataPath, snapshot, analysis, mode })
  if (mode === 'dry-run') {
    if (reportPath) await writeReport(reportPath, report)
    return report
  }

  const backup = makeBackupPlan(backupDir)
  const recovery = {
    automatic: false,
    steps: [
      '停止桌面版、WebUI/Vite 和后台任务。',
      `将 ${backup.files.database} 复制回 ${path.resolve(databasePath)}。`,
      `将 ${backup.files.metadata} 复制回 ${path.resolve(metadataPath)}。`,
      '恢复后分别运行 PRAGMA quick_check，并重新执行 dry-run。'
    ]
  }
  let metadataResult = null
  let mangaResult = null
  try {
    await Promise.all([
      backupDatabase(path.resolve(databasePath), backup.files.database),
      backupDatabase(path.resolve(metadataPath), backup.files.metadata)
    ])
    metadataResult = await applyMetadata(path.resolve(metadataPath), snapshot, analysis)
    mangaResult = await applyMangas(path.resolve(databasePath), snapshot, analysis)
  } catch (error) {
    const failedResult = { ...report, apply: { backup, metadata: metadataResult, mangas: mangaResult, recovery, error: error.message } }
    if (reportPath) await writeReport(reportPath, failedResult)
    error.migrationResult = failedResult
    throw error
  }
  const result = {
    ...report,
    apply: {
      backup,
      metadata: metadataResult,
      mangas: mangaResult,
      verification: await verifyDatabases(databasePath, metadataPath),
      recovery
    }
  }
  try {
    assertPostApplyVerification(result.apply.verification, { mangas: snapshot.mangas.length, metadata: analysis.sourceKeys.size })
  } catch (error) {
    const failedResult = { ...result, apply: { ...result.apply, verificationError: error.message } }
    if (reportPath) await writeReport(reportPath, failedResult)
    error.migrationResult = failedResult
    throw error
  }
  if (reportPath) await writeReport(reportPath, result)
  return result
}

const parseArgs = args => {
  const options = { mode: 'dry-run' }
  const names = { '--database': 'databasePath', '--metadata': 'metadataPath', '--backup-dir': 'backupDir', '--report': 'reportPath' }
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--apply') {
      if (options.mode === 'dry-run-explicit') throw new Error('MIGRATION_MODES_CONFLICT')
      options.mode = 'apply'
    } else if (argument === '--dry-run') {
      if (options.mode === 'apply') throw new Error('MIGRATION_MODES_CONFLICT')
      options.mode = 'dry-run-explicit'
    } else if (argument === '--verbose') {
      options.verbose = true
    } else if (argument === '--help') {
      options.help = true
    } else if (names[argument] && args[index + 1]) {
      options[names[argument]] = args[++index]
    } else {
      throw new Error(`MIGRATION_OPTION_INVALID:${argument}`)
    }
  }
  if (options.mode === 'dry-run-explicit') options.mode = 'dry-run'
  return options
}

if (require.main === module) {
    const usage = 'Usage: node scripts/migrate-metadata-two-tables.cjs --database <database.sqlite> --metadata <metadata.sqlite> [--dry-run|--apply --backup-dir <directory>] [--report <report.json>] [--verbose]'
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help || !options.databasePath || !options.metadataPath) {
      console.log(usage)
      process.exitCode = options.help ? 0 : 1
    } else {
      runMigration(options).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
        console.error(error.message)
        process.exitCode = 1
      })
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = { runMigration, parseArgs }
