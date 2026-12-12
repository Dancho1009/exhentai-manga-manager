const path = require('path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { normalizePath } = require('./utils.js')

const CACHE_VERSION = 2
const ARCHIVE_HASH_VERSION = 1
const HEALTH_INSPECTION_VERSION = 3
const CONTENT_INSPECTION_VERSION = 1
const EHVIEWER_INSPECTION_VERSION = 1
const CACHE_TABLES = ['cache_entries', 'gallery_availability', 'gallery_gdata', 'dedupe_manifests', 'ai_results']

// The physical path is still retained for legacy cache rows and diagnostics,
// while registered books use the portable library identity for lookups. This
// lets a migrated library reuse local evidence after its mount point changes.
const cacheIdentity = book => {
  const relativePath = String(book?.relativePath || '').trim().replace(/\\/g, '/')
  return relativePath ? `${String(book.libraryKey || 'default').trim() || 'default'}:${relativePath}` : null
}
const cachePath = book => normalizePath(book?.filepath)

const parseJson = value => {
  if (!value) return null
  try { return JSON.parse(value) } catch { return null }
}

class AuditCache {
  constructor(db) {
    this.db = db
  }

  static async open(storePath) {
    const db = await open({
      filename: path.join(storePath, 'audit-cache.sqlite'),
      driver: sqlite3.Database
    })
    await db.exec(`
      CREATE TABLE IF NOT EXISTS ai_results (
        fingerprint TEXT PRIMARY KEY, result TEXT NOT NULL, createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dedupe_manifests (
        filepath TEXT PRIMARY KEY, identityKey TEXT, size INTEGER NOT NULL, mtimeMs REAL NOT NULL, manifest TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cache_entries (
        filepath TEXT PRIMARY KEY,
        identityKey TEXT,
        size INTEGER NOT NULL,
        mtimeMs REAL NOT NULL,
        version INTEGER NOT NULL,
        archiveSha256 TEXT,
        inspection TEXT,
        ehviewerInspection TEXT,
        archiveHashVersion INTEGER,
        healthVersion INTEGER,
        contentVersion INTEGER,
        ehviewerVersion INTEGER,
        healthInspection TEXT,
        contentInspection TEXT
      )
    `)
    const manifestColumns = await db.all('PRAGMA table_info(dedupe_manifests)')
    if (!new Set(manifestColumns.map(column => column.name)).has('identityKey')) await db.exec('ALTER TABLE dedupe_manifests ADD COLUMN identityKey TEXT')
    const columns = await db.all('PRAGMA table_info(cache_entries)')
    const existing = new Set(columns.map(column => column.name))
    if (!existing.has('identityKey')) await db.exec('ALTER TABLE cache_entries ADD COLUMN identityKey TEXT')
    await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS dedupe_manifests_identity_key ON dedupe_manifests(identityKey) WHERE identityKey IS NOT NULL')
    await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS cache_entries_identity_key ON cache_entries(identityKey) WHERE identityKey IS NOT NULL')
    const migrations = [
      ['ehviewerInspection', 'TEXT'],
      ['archiveHashVersion', 'INTEGER'],
      ['healthVersion', 'INTEGER'],
      ['contentVersion', 'INTEGER'],
      ['ehviewerVersion', 'INTEGER'],
      ['healthInspection', 'TEXT'],
      ['contentInspection', 'TEXT']
    ]
    for (const [name, type] of migrations) {
      if (!existing.has(name)) await db.exec(`ALTER TABLE cache_entries ADD COLUMN ${name} ${type}`)
    }
    await db.run(`
      UPDATE cache_entries SET
        archiveHashVersion = CASE WHEN archiveSha256 IS NOT NULL AND archiveHashVersion IS NULL THEN ? ELSE archiveHashVersion END,
        contentVersion = CASE WHEN inspection IS NOT NULL AND contentVersion IS NULL THEN ? ELSE contentVersion END,
        contentInspection = COALESCE(contentInspection, inspection),
        ehviewerVersion = CASE WHEN ehviewerInspection IS NOT NULL AND ehviewerVersion IS NULL THEN ? ELSE ehviewerVersion END
      WHERE (archiveSha256 IS NOT NULL AND archiveHashVersion IS NULL)
        OR (inspection IS NOT NULL AND (contentVersion IS NULL OR contentInspection IS NULL))
        OR (ehviewerInspection IS NOT NULL AND ehviewerVersion IS NULL)
    `, [ARCHIVE_HASH_VERSION, CONTENT_INSPECTION_VERSION, EHVIEWER_INSPECTION_VERSION])
    return new AuditCache(db)
  }

  async getAiResult(fingerprint) {
    const row = await this.db.get('SELECT result FROM ai_results WHERE fingerprint = ?', fingerprint)
    return parseJson(row?.result)
  }

  async getAiResultsMany(fingerprints) {
    const results = new Map()
    for (let offset = 0; offset < fingerprints.length; offset += 500) {
      const batch = fingerprints.slice(offset, offset + 500)
      const rows = await this.db.all(`SELECT fingerprint, result FROM ai_results WHERE fingerprint IN (${batch.map(() => '?').join(',')})`, batch)
      for (const row of rows) results.set(row.fingerprint, parseJson(row.result))
    }
    return results
  }

  async putAiResult(fingerprint, result) {
    await this.db.run('INSERT OR REPLACE INTO ai_results(fingerprint,result,createdAt) VALUES(?,?,?)',
      fingerprint, JSON.stringify(result), new Date().toISOString())
  }

  async getManifest(book, stat) {
    if (book.type === 'folder') return null
    const identity = cacheIdentity(book)
    const row = (identity && await this.db.get('SELECT * FROM dedupe_manifests WHERE identityKey = ?', identity)) ||
      await this.db.get('SELECT * FROM dedupe_manifests WHERE filepath = ?', cachePath(book))
    if (!row || row.size !== stat.size || Math.abs(row.mtimeMs - stat.mtimeMs) > 1) return null
    const manifest = parseJson(row.manifest)
    return manifest?.version === 1 ? manifest : null
  }

  async updateManifest(book, stat, manifest) {
    const filepath = cachePath(book)
    const identity = cacheIdentity(book)
    if (identity) {
      const existing = await this.db.get('SELECT rowid FROM dedupe_manifests WHERE identityKey = ?', identity) ||
        await this.db.get('SELECT rowid FROM dedupe_manifests WHERE filepath = ?', filepath)
      if (existing) {
        await this.db.run('UPDATE dedupe_manifests SET filepath = ?, identityKey = ?, size = ?, mtimeMs = ?, manifest = ? WHERE rowid = ?',
          filepath, identity, stat.size, stat.mtimeMs, JSON.stringify(manifest), existing.rowid)
        return
      }
    }
    await this.db.run('INSERT OR REPLACE INTO dedupe_manifests(filepath,identityKey,size,mtimeMs,manifest) VALUES(?,?,?,?,?)',
      filepath, identity, stat.size, stat.mtimeMs, JSON.stringify(manifest))
  }

  async get(book, stat) {
    const identity = cacheIdentity(book)
    const row = (identity && await this.db.get('SELECT * FROM cache_entries WHERE identityKey = ?', identity)) ||
      await this.db.get('SELECT * FROM cache_entries WHERE filepath = ?', cachePath(book))
    if (!row || row.size !== stat.size || Math.abs(row.mtimeMs - stat.mtimeMs) > 1) return null
    return {
      archiveSha256: row.archiveHashVersion === ARCHIVE_HASH_VERSION ? row.archiveSha256 || null : null,
      healthInspection: row.healthVersion === HEALTH_INSPECTION_VERSION ? parseJson(row.healthInspection) : null,
      contentInspection: row.contentVersion === CONTENT_INSPECTION_VERSION ? parseJson(row.contentInspection) : null,
      ehviewerInspection: row.ehviewerVersion === EHVIEWER_INSPECTION_VERSION ? parseJson(row.ehviewerInspection) : null
    }
  }

  async update(book, stat, patch) {
    const previous = await this.get(book, stat) || {}
    const next = { ...previous, ...patch }
    const filepath = cachePath(book)
    const identity = cacheIdentity(book)
    const existing = identity
      ? await this.db.get('SELECT rowid FROM cache_entries WHERE identityKey = ?', identity) || await this.db.get('SELECT rowid FROM cache_entries WHERE filepath = ?', filepath)
      : null
    if (existing) {
      await this.db.run(`
        UPDATE cache_entries SET
          filepath = ?, identityKey = ?, size = ?, mtimeMs = ?, version = ?,
          archiveSha256 = ?, archiveHashVersion = ?,
          healthInspection = ?, healthVersion = ?,
          contentInspection = ?, contentVersion = ?,
          ehviewerInspection = ?, ehviewerVersion = ?, inspection = ?
        WHERE rowid = ?
      `, filepath, identity, stat.size, stat.mtimeMs, CACHE_VERSION,
        next.archiveSha256 || null, next.archiveSha256 ? ARCHIVE_HASH_VERSION : null,
        next.healthInspection ? JSON.stringify(next.healthInspection) : null, next.healthInspection ? HEALTH_INSPECTION_VERSION : null,
        next.contentInspection ? JSON.stringify(next.contentInspection) : null, next.contentInspection ? CONTENT_INSPECTION_VERSION : null,
        next.ehviewerInspection ? JSON.stringify(next.ehviewerInspection) : null, next.ehviewerInspection ? EHVIEWER_INSPECTION_VERSION : null,
        next.contentInspection ? JSON.stringify(next.contentInspection) : null, existing.rowid)
      return next
    }
    await this.db.run(`
      INSERT INTO cache_entries(
        filepath, identityKey, size, mtimeMs, version,
        archiveSha256, archiveHashVersion,
        healthInspection, healthVersion,
        contentInspection, contentVersion,
        ehviewerInspection, ehviewerVersion,
        inspection
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(filepath) DO UPDATE SET
        identityKey = excluded.identityKey,
        size = excluded.size,
        mtimeMs = excluded.mtimeMs,
        version = excluded.version,
        archiveSha256 = excluded.archiveSha256,
        archiveHashVersion = excluded.archiveHashVersion,
        healthInspection = excluded.healthInspection,
        healthVersion = excluded.healthVersion,
        contentInspection = excluded.contentInspection,
        contentVersion = excluded.contentVersion,
        ehviewerInspection = excluded.ehviewerInspection,
        ehviewerVersion = excluded.ehviewerVersion,
        inspection = excluded.inspection
    `, [
      filepath, identity,
      stat.size,
      stat.mtimeMs,
      CACHE_VERSION,
      next.archiveSha256 || null,
      next.archiveSha256 ? ARCHIVE_HASH_VERSION : null,
      next.healthInspection ? JSON.stringify(next.healthInspection) : null,
      next.healthInspection ? HEALTH_INSPECTION_VERSION : null,
      next.contentInspection ? JSON.stringify(next.contentInspection) : null,
      next.contentInspection ? CONTENT_INSPECTION_VERSION : null,
      next.ehviewerInspection ? JSON.stringify(next.ehviewerInspection) : null,
      next.ehviewerInspection ? EHVIEWER_INSPECTION_VERSION : null,
      next.contentInspection ? JSON.stringify(next.contentInspection) : null
    ])
    return next
  }

  async getHealthMany(items) {
    const healthByPath = new Map()
    const targets = items.map(item => ({ filepath: cachePath(item.raw), identity: cacheIdentity(item.raw), stat: item.actual }))
    for (let offset = 0; offset < targets.length; offset += 200) {
      const batch = targets.slice(offset, offset + 200)
      const identities = batch.map(item => item.identity).filter(Boolean)
      const paths = batch.map(item => item.filepath)
      const clauses = []
      const parameters = []
      if (identities.length) {
        clauses.push(`identityKey IN (${identities.map(() => '?').join(',')})`)
        parameters.push(...identities)
      }
      clauses.push(`filepath IN (${paths.map(() => '?').join(',')})`)
      parameters.push(...paths)
      const rows = await this.db.all(`
        SELECT filepath, identityKey, size, mtimeMs, healthVersion, healthInspection
        FROM cache_entries WHERE ${clauses.join(' OR ')}
      `, parameters)
      const byIdentity = new Map(rows.filter(row => row.identityKey).map(row => [row.identityKey, row]))
      const byPath = new Map(rows.map(row => [row.filepath, row]))
      for (const target of batch) {
        const row = (target.identity && byIdentity.get(target.identity)) || byPath.get(target.filepath)
        if (!row || row.size !== target.stat.size || Math.abs(row.mtimeMs - target.stat.mtimeMs) > 1 || row.healthVersion !== HEALTH_INSPECTION_VERSION) continue
        const health = parseJson(row.healthInspection)
        if (health) healthByPath.set(target.filepath, health)
      }
    }
    return healthByPath
  }

  async updateHealthMany(items) {
    if (!items.length) return
    await this.db.exec('BEGIN IMMEDIATE;')
    try {
      for (const { book, stat, health } of items) {
        await this.update(book, stat, { healthInspection: health, ehviewerInspection: health.ehviewer || null })
      }
      await this.db.exec('COMMIT;')
    } catch (error) {
      await this.db.exec('ROLLBACK;')
      throw error
    }
  }

  async close() {
    await this.db.close()
  }
}

const clearAuditCacheDatabase = async storePath => {
  const db = await open({
    filename: path.join(storePath, 'audit-cache.sqlite'),
    driver: sqlite3.Database
  })
  try {
    await db.exec('PRAGMA busy_timeout = 5000;')
    const rows = await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    const existing = new Set(rows.map(row => row.name))
    await db.exec('BEGIN IMMEDIATE;')
    try {
      for (const table of CACHE_TABLES) {
        if (existing.has(table)) await db.exec(`DELETE FROM ${table};`)
      }
      await db.exec('COMMIT;')
    } catch (error) {
      await db.exec('ROLLBACK;').catch(() => {})
      throw error
    }
    await db.exec('PRAGMA wal_checkpoint(TRUNCATE);').catch(() => {})
    await db.exec('VACUUM;').catch(() => {})
  } finally {
    await db.close()
  }
}

const invalidateAuditCacheEntries = async (storePath, filepaths = []) => {
  const targets = filepaths.map(value => typeof value === 'string' ? { filepath: value } : value || {})
  const paths = [...new Set(targets.map(item => cachePath(item)).filter(Boolean))]
  const identities = [...new Set(targets.map(cacheIdentity).filter(Boolean))]
  if (paths.length === 0 && identities.length === 0) return
  const db = await open({
    filename: path.join(storePath, 'audit-cache.sqlite'),
    driver: sqlite3.Database
  })
  try {
    await db.exec('PRAGMA busy_timeout = 5000;')
    const table = await db.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'cache_entries'")
    if (!table?.found) return
    for (const filepath of paths) await db.run('DELETE FROM cache_entries WHERE filepath = ?', filepath)
    for (const identity of identities) await db.run('DELETE FROM cache_entries WHERE identityKey = ?', identity)
  } finally {
    await db.close()
  }
}

module.exports = {
  AuditCache,
  clearAuditCacheDatabase,
  invalidateAuditCacheEntries,
  CACHE_VERSION,
  ARCHIVE_HASH_VERSION,
  HEALTH_INSPECTION_VERSION,
  CONTENT_INSPECTION_VERSION,
  EHVIEWER_INSPECTION_VERSION
}
