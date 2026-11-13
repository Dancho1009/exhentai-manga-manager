const { absolutePath, pathModule } = require('./path_migration.js')
const { relativeStorePath, resolveStorePath } = require('./app_runtime.js')

const DATA_ROOT = '$data'
const PATH_FIELDS = ['library', 'metadataPath', 'defaultQuarantineRoot']

const isPathRef = value => Boolean(value && typeof value === 'object' && !Array.isArray(value) && typeof value.root === 'string' && typeof value.relative === 'string')

const normalizeRelative = relative => {
  const normalized = String(relative).replace(/\\/g, '/')
  if (normalized === '.' || normalized === '') return normalized === '.' ? '' : normalized
  if (normalized.startsWith('/') || normalized.split('/').includes('..')) throw new Error('INVALID_PATH_REFERENCE')
  return normalized.replace(/^\.\//, '')
}

const normalizePathRef = value => {
  if (!isPathRef(value) || (value.root !== DATA_ROOT && !absolutePath(value.root))) throw new Error('INVALID_PATH_REFERENCE')
  return { root: value.root, relative: normalizeRelative(value.relative) }
}

const resolveSettingPath = (value, storePath) => {
  if (value === undefined || value === null || value === '') return value
  if (typeof value !== 'string' && !isPathRef(value)) throw new Error('INVALID_STORAGE_PATH')
  if (isPathRef(value)) {
    const reference = normalizePathRef(value)
    return reference.root === DATA_ROOT
      ? resolveStorePath(storePath, reference.relative)
      : pathModule(reference.root).join(reference.root, ...reference.relative.split('/'))
  }
  return absolutePath(value) ? value : resolveStorePath(storePath, value)
}

const toPathRef = (value, storePath) => {
  if (value === undefined || value === null || value === '') return value
  if (isPathRef(value)) return normalizePathRef(value)
  const resolved = resolveSettingPath(value, storePath)
  const relative = relativeStorePath(resolved, storePath)
  if (relative !== null) return { root: DATA_ROOT, relative }
  const api = pathModule(resolved)
  const normalized = api.normalize(resolved)
  if (normalized === api.parse(normalized).root) return { root: normalized, relative: '' }
  return { root: api.dirname(normalized), relative: api.basename(normalized) }
}

const normalizeSettingPathRefs = (setting, storePath) => {
  const normalized = { ...setting }
  for (const field of PATH_FIELDS) {
    if (setting[field] !== undefined) normalized[field] = toPathRef(setting[field], storePath)
  }
  return normalized
}

const resolveSettingPaths = (setting, storePath) => {
  const resolved = { ...setting }
  for (const field of PATH_FIELDS) {
    if (setting[field] !== undefined) resolved[field] = resolveSettingPath(setting[field], storePath)
  }
  return resolved
}

module.exports = { DATA_ROOT, PATH_FIELDS, isPathRef, normalizePathRef, resolveSettingPath, toPathRef, normalizeSettingPathRefs, resolveSettingPaths }
