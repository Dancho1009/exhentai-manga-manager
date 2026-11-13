const { relativeLibraryPath, resolveLibraryPath, relativeStorePath, resolveStorePath } = require('../runtime/app_runtime.js')

const absolutePath = value => /^[a-z]:[\\/]|^\\\\|^\//i.test(value)
const STORE_FIELDS = new Set(['coverPath', 'latestReportPath', 'resultPath', 'backupPath', 'backupDir', 'statePath', 'actionLogPath'])

// Audit reports, reviews and execution snapshots share these concrete fields.
// Archive entry paths and inspection manifests pass through unchanged.
const serializeAuditPaths = (value, context) => {
  if (Array.isArray(value)) return value.map(item => serializeAuditPaths(item, context))
  if (!value || typeof value !== 'object') return value
  if (value instanceof Date) return value.toISOString()
  const result = {}
  let bookReference
  for (const [key, item] of Object.entries(value)) {
    if ((key === 'filepath' || (key === 'source' && absolutePath(item))) && typeof item === 'string' && item) {
      const relativePath = relativeLibraryPath(item, context.library)
      if (relativePath === null) throw new Error(`AUDIT_BOOK_OUTSIDE_LIBRARY: ${item}`)
      bookReference = { libraryKey: value.libraryKey || context.libraryKey || 'default', relativePath }
    } else if (STORE_FIELDS.has(key) && item) {
      const relative = relativeStorePath(item, context.storePath)
      if (relative === null) throw new Error(`AUDIT_FILE_OUTSIDE_STORE: ${item}`)
      result[key] = relative
    } else if (key === 'target' && item && absolutePath(item)) {
      const relativeTarget = context.quarantineRoot ? relativeLibraryPath(item, context.quarantineRoot) : null
      if (relativeTarget !== null) result.relativeTarget = relativeTarget
      else {
        const storeTarget = relativeStorePath(item, context.storePath)
        if (storeTarget !== null) result.targetStorePath = storeTarget
        else {
          const relativePath = relativeLibraryPath(item, context.library)
          if (relativePath === null) throw new Error(`AUDIT_TARGET_OUTSIDE_ROOTS: ${item}`)
          result.libraryKey = context.libraryKey || 'default'
          result.relativePath = relativePath
        }
      }
    } else result[key] = serializeAuditPaths(item, context)
  }
  return { ...result, ...bookReference }
}

const hydrateAuditPaths = (value, context) => {
  if (Array.isArray(value)) return value.map(item => hydrateAuditPaths(item, context))
  if (!value || typeof value !== 'object') return value
  const result = {}
  for (const [key, item] of Object.entries(value)) {
    if (['filepath', 'source', 'target'].includes(key) && typeof item === 'string' && absolutePath(item)) throw new Error('AUDIT_PATH_MIGRATION_REQUIRED')
    result[key] = STORE_FIELDS.has(key) && item
      ? resolveStorePath(context.storePath, item)
      : hydrateAuditPaths(item, context)
  }
  if (typeof value.relativePath === 'string' && value.libraryKey) {
    if (context.libraryKey && value.libraryKey !== context.libraryKey) throw new Error(`AUDIT_LIBRARY_KEY_UNAVAILABLE: ${value.libraryKey}`)
    result.filepath = resolveLibraryPath(context.library, value.relativePath)
  }
  if (value.relativeTarget && context.quarantineRoot) result.target = resolveLibraryPath(context.quarantineRoot, value.relativeTarget)
  if (value.targetStorePath) result.target = resolveStorePath(context.storePath, value.targetStorePath)
  if (value.type === 'quarantine' || value.relativeTarget) result.source = result.filepath
  if (['recovery-required', 'cleanup-pending'].includes(value.status) && result.filepath) result.target = result.filepath
  return result
}

module.exports = { serializeAuditPaths, hydrateAuditPaths }
