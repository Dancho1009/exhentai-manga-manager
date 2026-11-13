const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { absolutePath, readJson } = require('./path_migration.js')
const { relativeStorePath, resolveLibraryPath } = require('./app_runtime.js')
const { PATH_FIELDS, isPathRef } = require('./path_refs.js')

const STRUCTURED_FILES = relative => {
  const normalized = relative.replace(/\\/g, '/')
  if (normalized === 'bookList.json' || normalized === 'bookList.json.br') return true
  return /^audit\/(?:channels|jobs|executions)\/.*\.json$/.test(normalized) ||
    /^audit\/page-recovery\/jobs\/[^/]+\/(?:state|summary)\.json$/.test(normalized) ||
    normalized === 'audit/source-confirmations.json' ||
    /^audit\/executions\/[^/]+\/action-audit\.jsonl$/.test(normalized)
}

const LEGACY_REPORT = relative => {
  const normalized = relative.replace(/\\/g, '/')
  return /^audit\/jobs\/(?!anomaly\/|dedupe\/)[^/]+\/report\.json$/.test(normalized)
}

const knownPathFields = new Set(['filepath', 'source', 'target', 'coverPath', 'latestReportPath', 'resultPath', 'backupPath', 'backupDir', 'statePath', 'actionLogPath', 'targetStorePath', 'databasePath', 'normalizedPath', 'downloadPath', 'previewPath'])

const containsLegacyPath = (value, { sourceStorePath, libraryRoots, quarantineRoot }) => {
  if (Array.isArray(value)) return value.some(item => containsLegacyPath(item, { sourceStorePath, libraryRoots, quarantineRoot }))
  if (!value || typeof value !== 'object') return false
  for (const [key, item] of Object.entries(value)) {
    if (knownPathFields.has(key) && typeof item === 'string' && absolutePath(item)) {
      if (key === 'target' && quarantineRoot && item.startsWith(quarantineRoot)) return true
      if (key === 'source' && item.startsWith('http')) continue
      if (['databasePath', 'normalizedPath'].includes(key)) {
        if (sourceStorePath && relativeStorePath(item, sourceStorePath) !== null) return true
        continue
      }
      if (sourceStorePath && item.startsWith(sourceStorePath)) return true
      if (Object.values(libraryRoots || {}).some(root => root && item.startsWith(root))) return true
      if (knownPathFields.has(key)) return true
    }
    if (containsLegacyPath(item, { sourceStorePath, libraryRoots, quarantineRoot })) return true
  }
  return false
}

const inspectStoreFormat = async ({ storeDir, sourceStorePath, libraryRoots = {}, quarantineRoot, onProgress } = {}) => {
  const root = path.resolve(storeDir)
  sourceStorePath = sourceStorePath || root
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  const counts = { mangaRows: 0, legacyPathRows: 0, legacyStructuredFiles: 0 }
  const reasons = []
  const setting = await readJson(path.join(root, 'setting.json'), null)
  if (setting && PATH_FIELDS.some(field => setting[field] !== undefined && setting[field] !== null && setting[field] !== '' && !isPathRef(setting[field]))) reasons.push('settings-legacy-paths')
  let inspectedStructuredFiles = 0
  const databasePath = path.join(root, 'database.sqlite')
  let hasDatabase = false
  try {
    await fs.promises.access(databasePath)
    hasDatabase = true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (hasDatabase) {
    const database = await open({ filename: databasePath, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
    try {
      const table = await database.get("SELECT name FROM sqlite_master WHERE type='table' AND name='Mangas'")
      if (table) {
        const columns = new Set((await database.all('PRAGMA table_info("Mangas")')).map(column => column.name))
        const rows = await database.all('SELECT * FROM "Mangas"')
        counts.mangaRows = rows.length
        const hasCanonicalFields = columns.has('relativePath') && columns.has('libraryKey')
        if (!hasCanonicalFields && rows.length) {
          counts.legacyPathRows = rows.length
          reasons.push('mangas-missing-canonical-fields')
        } else if (hasCanonicalFields) {
          for (const row of rows) {
            const valid = typeof row.relativePath === 'string' && row.relativePath.length > 0 && !absolutePath(row.relativePath) && typeof row.libraryKey === 'string' && row.libraryKey.length > 0
            if (!valid) counts.legacyPathRows++
          }
          if (counts.legacyPathRows) reasons.push('mangas-legacy-path-values')
          for (const row of rows) {
            if (typeof row.relativePath !== 'string' || !row.libraryKey || !libraryRoots[row.libraryKey]) continue
            try { resolveLibraryPath(libraryRoots[row.libraryKey], row.relativePath) } catch { counts.legacyPathRows++ }
          }
          if (counts.legacyPathRows && !reasons.includes('mangas-legacy-path-values')) reasons.push('mangas-legacy-path-values')
        }
      }
    } finally { await database.close() }
  }

  const walk = async (directory, relativeDirectory = '') => {
    const children = await fs.promises.readdir(directory, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    const inspectEntry = async entry => {
      const relative = path.join(relativeDirectory, entry.name)
      const filename = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        const normalizedDirectory = relativeDirectory.replace(/\\/g, '/')
        const pageRecoveryJobDirectory = /^audit\/page-recovery\/jobs\/[^/]+$/.test(normalizedDirectory)
        const inspectDirectory = pageRecoveryJobDirectory
          ? false
          : !normalizedDirectory
          ? entry.name === 'audit'
          : normalizedDirectory === 'audit'
            ? ['channels', 'jobs', 'executions', 'page-recovery'].includes(entry.name)
            : normalizedDirectory === 'audit/page-recovery'
              ? entry.name === 'jobs'
              : true
        if (inspectDirectory) await walk(filename, relative)
      } else if (entry.isFile() && (STRUCTURED_FILES(relative) || LEGACY_REPORT(relative))) {
        let value
        if (relative.endsWith('.jsonl')) {
          const lines = (await fs.promises.readFile(filename, 'utf8')).split(/\r?\n/).filter(Boolean)
          value = lines.map(line => JSON.parse(line))
        } else if (relative === 'bookList.json.br') {
          value = JSON.parse(zlib.brotliDecompressSync(await fs.promises.readFile(filename)).toString())
        } else value = await readJson(filename)
        if (LEGACY_REPORT(relative) || containsLegacyPath(value, { sourceStorePath, libraryRoots, quarantineRoot })) counts.legacyStructuredFiles++
        inspectedStructuredFiles++
        if (inspectedStructuredFiles === 1 || inspectedStructuredFiles % 100 === 0) {
          onProgress?.({ phase: 'inspect', completed: inspectedStructuredFiles, message: `检查结构化文件 ${inspectedStructuredFiles}` })
        }
      }
    }
    for (let index = 0; index < children.length; index += 64) {
      await Promise.all(children.slice(index, index + 64).map(inspectEntry))
    }
  }
  await walk(root)
  onProgress?.({ phase: 'inspect', completed: inspectedStructuredFiles, message: `格式检查完成，共检查 ${inspectedStructuredFiles} 个结构化文件` })
  if (counts.legacyStructuredFiles) reasons.push('legacy-structured-paths')
  const hasKnownStoreFiles = hasDatabase || counts.legacyStructuredFiles > 0 || entries.some(entry => entry.name === 'setting.json' || entry.name === 'audit')
  return {
    status: reasons.length ? 'upgrade-required' : hasKnownStoreFiles ? 'canonical' : 'empty',
    reasons,
    counts
  }
}

module.exports = { inspectStoreFormat }
