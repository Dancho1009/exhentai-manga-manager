const fs = require('fs')
const path = require('path')

const RUNTIME_MODES = new Set(['desktop', 'web'])
const windowsPath = value => /^[a-z]:[\\/]|^\\\\/i.test(value)
const pathApi = value => windowsPath(value) ? path.win32 : path.posix
const absolutePath = value => /^[a-z]:|^\\\\|^\//i.test(value)

const validateRelativePath = (relative, errorCode) => {
  if (typeof relative !== 'string' || relative.includes('\\') || relative.split('/').includes('..') || absolutePath(relative)) {
    throw new Error(errorCode)
  }
  return relative
}

// Compare using source-platform rules during Windows -> Linux import.
const relativeLibraryPath = (filename, root) => {
  const api = pathApi(root)
  const relative = api.relative(api.normalize(root), api.normalize(filename))
  if (relative === '..' || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) return null
  return relative.split(api.sep).join('/')
}

const relativeStorePath = (filename, root) => {
  const api = pathApi(root)
  const relative = api.relative(api.normalize(root), api.normalize(filename))
  if (relative === '..' || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) return null
  return relative.split(api.sep).join('/')
}

const pathIdentityKey = value => {
  const text = String(value || '')
  const normalized = pathApi(text).normalize(text)
  return windowsPath(text) ? normalized.toLowerCase() : normalized
}

const storagePathError = () => { throw new Error('INVALID_STORAGE_PATH') }
const isPathWithin = (root, candidate, api) => candidate === root || candidate.startsWith(`${root}${api.sep}`)
const hasParentSegment = value => value.split(/[\\/]/).includes('..')

const virtualFileSystems = new Set(['overlay', 'proc', 'sysfs', 'tmpfs', 'devpts', 'mqueue', 'cgroup', 'cgroup2',
  'pstore', 'securityfs', 'debugfs', 'tracefs', 'configfs', 'fusectl', 'binfmt_misc', 'autofs'])
const unescapeMountField = value => value.replace(/\\([0-7]{3})/g, (_match, code) => String.fromCharCode(Number.parseInt(code, 8)))
const isApplicationMount = value => value === '/data' || value.startsWith('/data/')
const isContainerSystemMount = value => value === '/' || value === '/proc' || value.startsWith('/proc/') || value === '/sys' || value.startsWith('/sys/') ||
  value === '/dev' || value.startsWith('/dev/') || value === '/etc/hosts' || value === '/etc/hostname' || value === '/etc/resolv.conf'

const parseMountInfo = mountInfo => mountInfo.split(/\r?\n/).flatMap(line => {
  const separator = line.indexOf(' - ')
  if (separator < 0) return []
  const mountFields = line.slice(0, separator).split(' ')
  const filesystem = line.slice(separator + 3).split(' ')[0]
  const mountPoint = path.posix.normalize(unescapeMountField(mountFields[4] || ''))
  if (!mountPoint.startsWith('/') || virtualFileSystems.has(filesystem) || isContainerSystemMount(mountPoint) || isApplicationMount(mountPoint)) return []
  return [mountPoint]
})

const discoverStorageRoots = async ({ mountInfo } = {}) => {
  const source = mountInfo ?? await fs.promises.readFile('/proc/self/mountinfo', 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  return [...new Set(parseMountInfo(source))].sort((left, right) => left.localeCompare(right))
}

const resolveStoragePath = async (value, { storageRoot, storageRoots } = {}) => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || hasParentSegment(value)) return storagePathError()
  const roots = [...new Set((storageRoots || (storageRoot ? [storageRoot] : [])).map(item => pathApi(item).normalize(item)))]
  const api = pathApi(roots[0] || value)
  if (!roots.length || !roots.every(root => api.isAbsolute(root)) || !api.isAbsolute(value)) return storagePathError()
  const candidate = api.normalize(value)
  if (candidate === api.parse(candidate).root) return storagePathError()
  const root = roots.sort((left, right) => right.length - left.length).find(item => isPathWithin(item, candidate, api))
  if (!root) return storagePathError()

  let realRoot
  try {
    realRoot = api.normalize(await fs.promises.realpath(root))
  } catch (error) {
    if (error.code !== 'ENOENT') return storagePathError()
    realRoot = root
  }

  let probe = candidate
  const missingSegments = []
  while (true) {
    try {
      let realCandidate = api.normalize(await fs.promises.realpath(probe))
      for (const segment of missingSegments) realCandidate = api.join(realCandidate, segment)
      if (!isPathWithin(realRoot, realCandidate, api)) return storagePathError()
      return candidate
    } catch (error) {
      if (error.code !== 'ENOENT') return storagePathError()
      if (probe === root) return candidate
      missingSegments.unshift(api.basename(probe))
      probe = api.dirname(probe)
    }
  }
}

const resolveLibraryPath = (root, relative) => {
  validateRelativePath(relative, 'INVALID_LIBRARY_RELATIVE_PATH')
  return pathApi(root).join(root, ...relative.split('/'))
}
const resolveStorePath = (root, relative) => {
  validateRelativePath(relative, 'INVALID_STORE_RELATIVE_PATH')
  return pathApi(root).join(root, ...relative.split('/'))
}
const resolveBookPath = (libraryRoot, relativePath) => resolveLibraryPath(libraryRoot, relativePath)

const replacePathPrefix = (value, from, to) => {
  const relative = relativeLibraryPath(value, from)
  return relative === null ? value : resolveLibraryPath(to, relative)
}

const parsePathMappings = value => {
  const mappings = typeof value === 'string' ? JSON.parse(value) : value || []
  if (!Array.isArray(mappings) || mappings.some(item => !item || typeof item.from !== 'string' || !item.from || typeof item.to !== 'string' || !item.to)) {
    throw new Error('INVALID_PATH_MAPPINGS')
  }
  return mappings.map(({ from, to }) => ({ from, to }))
}

const createPathMapper = (mappings = []) => {
  const normalized = parsePathMappings(mappings)
  const forward = [...normalized].sort((a, b) => b.from.length - a.from.length)
  const reverse = [...normalized].sort((a, b) => b.to.length - a.to.length)
  const map = (value, ordered, from, to) => {
    if (!value) return value
    for (const item of ordered) {
      const relative = relativeLibraryPath(value, item[from])
      if (relative !== null) return resolveLibraryPath(item[to], relative)
    }
    return value
  }
  return {
    mappings: normalized,
    toLocalPath: value => map(value, forward, 'from', 'to'),
    toClientPath: value => map(value, reverse, 'to', 'from'),
    mapPath: value => map(value, forward, 'from', 'to')
  }
}

const createAppRuntime = (options = {}) => {
  const env = options.env || process.env
  const mode = options.mode || env.APP_MODE || (process.versions.electron ? 'desktop' : 'web')
  if (!RUNTIME_MODES.has(mode)) throw new Error(`Unsupported application runtime: ${mode}`)
  const app = options.electron?.app
  const rootPath = path.resolve(options.rootPath || (app ? app.getAppPath() : process.cwd()))
  const storePath = path.resolve(options.dataDir || options.storePath || env.DATA_DIR || (app ? app.getPath('userData') : path.join(rootPath, 'data')))
  const paths = {
    rootPath,
    storePath,
    storageRoot: options.storageRoot || null,
    storageRoots: options.storageRoots || (options.storageRoot ? [options.storageRoot] : null),
    tempPath: options.tempDir || options.tempPath || path.join(storePath, 'tmp'),
    coverPath: options.coverPath || path.join(storePath, 'cover'),
    viewerPath: options.viewerPath || path.join(storePath, 'viewer'),
    databasePath: options.databasePath || path.join(storePath, 'database.sqlite'),
    metadataPath: options.metadataPath || env.METADATA_PATH || path.join(storePath, 'metadata.sqlite'),
    metadataDirectory: options.metadataDirectory || path.dirname(options.metadataPath || env.METADATA_PATH || path.join(storePath, 'metadata.sqlite')),
    auditPath: options.auditPath || path.join(storePath, 'audit'),
    logsPath: options.logsPath || path.join(storePath, 'logs'),
    libraryPath: options.libraryDir || options.libraryPath || env.LIBRARY_DIR || path.join(storePath, 'library'),
    quarantinePath: options.quarantinePath || null,
    sevenZipPath: options.sevenZipPath || env.SEVEN_ZIP_PATH || (process.platform === 'win32'
      ? path.join(rootPath, 'resources', 'extraResources', '7z.exe') : '/usr/bin/7zz')
  }
  const libraryKey = String(options.libraryKey || env.LIBRARY_KEY || 'default').trim() || 'default'
  paths.dataDir = paths.storePath
  paths.tempDir = paths.tempPath
  paths.libraryDir = paths.libraryPath
  const pathMapper = createPathMapper(parsePathMappings(options.pathMappings ?? env.PATH_MAPPINGS))
  const capabilities = Object.freeze({
    desktop: mode === 'desktop', web: mode === 'web',
    canUseElectron: mode === 'desktop',
    canUseSevenZip: fs.existsSync(paths.sevenZipPath),
    canServeFiles: true,
    canMutateLibrary: options.canMutateLibrary ?? env.READ_ONLY !== 'true',
    canOpenExternal: true,
    canShowFile: mode === 'desktop',
    canSelectDirectory: mode === 'desktop',
    canLaunchReader: mode === 'desktop',
    ...options.capabilities
  })
  return Object.freeze({
    mode, isDesktop: mode === 'desktop', isWeb: mode === 'web',
    libraryKey, paths: Object.freeze(paths), capabilities,
    credentialStore: options.credentialStore || null,
    pathMappings: pathMapper.mappings, pathMapper,
    toLocalPath: pathMapper.toLocalPath, toClientPath: pathMapper.toClientPath, mapPath: pathMapper.mapPath,
    getPaths: () => ({ ...paths }), getCapabilities: () => ({ ...capabilities }),
    ensureDirectories: async () => {
      await Promise.all([paths.storePath, paths.tempPath, paths.coverPath, paths.viewerPath, paths.auditPath, paths.logsPath, paths.libraryPath, paths.metadataDirectory, paths.quarantinePath].filter(Boolean).map(directory => fs.promises.mkdir(directory, { recursive: true })))
      return paths
    }
  })
}

module.exports = { RUNTIME_MODES, createAppRuntime, createRuntime: createAppRuntime, createPathMapper,
  parsePathMappings, replacePathPrefix, relativeLibraryPath, relativeStorePath, pathIdentityKey, resolveLibraryPath, resolveStorePath,
  resolveBookPath, resolveStoragePath, discoverStorageRoots }
