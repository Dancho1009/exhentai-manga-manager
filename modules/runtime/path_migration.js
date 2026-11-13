const fs = require('node:fs')
const path = require('node:path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { relativeLibraryPath } = require('./app_runtime.js')

const PROFILE_ENTRIES = new Set(['Cache', 'Code Cache', 'GPUCache', 'Network', 'IndexedDB', 'Local Storage', 'Session Storage',
  'WebStorage', 'blob_storage', 'databases', 'DawnCache', 'DawnGraphiteCache', 'Crashpad', 'ShaderCache', 'GrShaderCache',
  'browser-session', 'Session', 'Sessions', 'Local State', 'Preferences', 'Secure Preferences', 'Cookies', 'Cookies-journal',
  'DevToolsActivePort', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'runtime.json', 'tmp', 'viewer'])
const HOST_CREDENTIALS = new Set(['ai-credentials.json', 'ai-chatgpt-json.json', 'ai-chatgpt-account.json', 'ai-oauth-host.json', 'credential.key'])
const PORTABLE_PAYLOAD_DIRECTORIES = new Set(['resources', 'node_modules', 'portable', 'data', 'locales', 'swiftshader', 'vk_swiftshader'])
const PORTABLE_PAYLOAD_FILES = new Set(['chrome-sandbox', 'icudtl.dat', 'snapshot_blob.bin', 'v8_context_snapshot.bin', 'LICENSE', 'LICENSE.electron.txt',
  'LICENSES.chromium.html', 'vk_swiftshader_icd.json', 'version'])

const absolutePath = value => typeof value === 'string' && /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(value)
const pathModule = value => /^[a-z]:[\\/]|^\\\\/i.test(value) ? path.win32 : path.posix
const readJson = async (filename, fallback) => {
  const content = await fs.promises.readFile(filename, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error })
  return content === null ? fallback : JSON.parse(content)
}

const requireSeparateDirectories = (sourceDir, targetDir, { portableLegacy = false } = {}) => {
  const source = path.resolve(sourceDir)
  const target = path.resolve(targetDir)
  const portableNestedTarget = portableLegacy && target === path.join(source, 'data')
  if (!portableNestedTarget && (relativeLibraryPath(target, source) !== null || relativeLibraryPath(source, target) !== null)) {
    throw new Error('Source and destination must be separate directories')
  }
}

const assertEmptyTarget = async targetDir => {
  const entries = await fs.promises.readdir(targetDir).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  if (entries.length) throw new Error(`Migration target must be empty: ${targetDir}`)
}

const scanStore = async (sourceDir, mode, preserveCredentials = false, { portableLegacy = false, targetDir = null, includeMetadata = false } = {}) => {
  const files = []
  const walk = async (directory, relativeDirectory = '') => {
    for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name)
      if (targetDir && path.resolve(filename) === path.resolve(targetDir)) continue
      if (!relativeDirectory && (PROFILE_ENTRIES.has(entry.name) || (mode === 'web' && !preserveCredentials && HOST_CREDENTIALS.has(entry.name)))) continue
      if (!relativeDirectory && portableLegacy && (PORTABLE_PAYLOAD_DIRECTORIES.has(entry.name) || PORTABLE_PAYLOAD_FILES.has(entry.name) || /\.(?:exe|dll|asar|pak)$/i.test(entry.name))) continue
      if (/\.sqlite-(?:wal|shm|journal)$/i.test(entry.name) || /^audit-cache\.sqlite(?:-|$)/i.test(entry.name)) continue
      if (!includeMetadata && entry.isFile() && entry.name.toLowerCase() === 'metadata.sqlite') continue
      const relative = path.join(relativeDirectory, entry.name)
      if (entry.isDirectory()) await walk(filename, relative)
      else if (entry.isFile()) files.push({ relative, filename, size: (await fs.promises.stat(filename)).size })
    }
  }
  await walk(sourceDir)
  return files
}

const backupSqlite = async (source, target) => {
  const database = await open({ filename: source, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY })
  try { await database.run('VACUUM INTO ?', target) } finally { await database.close() }
}

module.exports = {
  PROFILE_ENTRIES,
  HOST_CREDENTIALS,
  PORTABLE_PAYLOAD_DIRECTORIES,
  PORTABLE_PAYLOAD_FILES,
  absolutePath,
  pathModule,
  readJson,
  requireSeparateDirectories,
  assertEmptyTarget,
  scanStore,
  backupSqlite
}
