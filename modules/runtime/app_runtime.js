const fs = require('fs')
const path = require('path')

const RUNTIME_MODES = new Set(['desktop', 'web'])
const windowsPath = value => /^[a-z]:[\\/]|^\\\\/i.test(value)
const pathApi = value => windowsPath(value) ? path.win32 : path.posix

// Compare using source-platform rules during Windows -> Linux import.
const relativeLibraryPath = (filename, root) => {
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

const resolveLibraryPath = (root, relative) => {
  if (typeof relative !== 'string' || relative.includes('\\') || relative.split('/').includes('..') || /^[a-z]:|^\//i.test(relative)) {
    throw new Error('INVALID_LIBRARY_RELATIVE_PATH')
  }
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
    tempPath: options.tempDir || options.tempPath || path.join(storePath, 'tmp'),
    coverPath: options.coverPath || path.join(storePath, 'cover'),
    viewerPath: options.viewerPath || path.join(storePath, 'viewer'),
    databasePath: options.databasePath || path.join(storePath, 'database.sqlite'),
    metadataPath: options.metadataPath || env.METADATA_PATH || path.join(storePath, 'metadata.sqlite'),
    auditPath: options.auditPath || path.join(storePath, 'audit'),
    libraryPath: options.libraryDir || options.libraryPath || env.LIBRARY_DIR || path.join(storePath, 'library'),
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
      await Promise.all([paths.storePath, paths.tempPath, paths.coverPath, paths.viewerPath, paths.auditPath, paths.libraryPath].map(directory => fs.promises.mkdir(directory, { recursive: true })))
      return paths
    }
  })
}

module.exports = { RUNTIME_MODES, createAppRuntime, createRuntime: createAppRuntime, createPathMapper,
  parsePathMappings, replacePathPrefix, relativeLibraryPath, pathIdentityKey, resolveLibraryPath, resolveBookPath }
