const { Sequelize, DataTypes } = require('sequelize')
const {
  relativeLibraryPath, relativeStorePath, pathIdentityKey, resolveBookPath, resolveLibraryPath, resolveStorePath
} = require('./runtime/app_runtime.js')

const absolutePath = value => /^[a-z]:[\\/]|^\\\\|^\//i.test(value)

const normalizeStoreRelativePath = (value, storePath) => {
  const relative = relativeStorePath(value, storePath)
  if (relative !== null) return relative
  return relativeStorePath(resolveStorePath(storePath, value), storePath)
}

const canonicalStoreRelativePath = (value, storePath) => relativeStorePath(resolveStorePath(storePath, value), storePath)

const hydrateMangaPathFields = (row, { libraryRoot, storePath, libraryKey = 'default' } = {}) => {
  if (!row) return row
  const value = row.toJSON ? row.toJSON() : row
  if (libraryRoot) {
    if (value.libraryKey !== libraryKey) throw new Error('INVALID_LIBRARY_BOOK_REFERENCE')
    value.filepath = resolveLibraryPath(libraryRoot, value.relativePath)
  }
  if (storePath && typeof value.coverPath === 'string' && value.coverPath) {
    if (absolutePath(value.coverPath)) throw new Error('INVALID_STORE_RELATIVE_PATH')
    value.coverPath = resolveStorePath(storePath, value.coverPath)
  }
  if (row.toJSON) {
    if (value.filepath !== undefined) row.set('filepath', value.filepath, { raw: true })
  } else Object.assign(row, value)
  return row
}

const createPathHydrator = () => {
  let context = null
  const setContext = ({ libraryRoot, storePath, libraryKey = 'default' } = {}) => {
    context = libraryRoot || storePath ? { libraryRoot, storePath, libraryKey } : null
  }
  const hydrate = row => {
    return !row || !context ? row : hydrateMangaPathFields(row, context)
  }
  const hydrateResult = result => Array.isArray(result) ? result.map(hydrate) : hydrate(result)
  return { get context() { return context }, setContext, hydrate, hydrateResult }
}

const prepareMangaModel = (databasePath) => {
  const sequelize = new Sequelize({
    dialect: 'sqlite',
    storage: databasePath,
    logging: false
  })
  const Manga = sequelize.define('Manga', {
    id: {
      type: DataTypes.TEXT,
      allowNull: false,
      primaryKey: true
    },
    metadataKey: DataTypes.TEXT,
    title: DataTypes.TEXT,
    coverPath: DataTypes.TEXT,
    hash: DataTypes.TEXT,
    filepath: DataTypes.TEXT,
    relativePath: DataTypes.TEXT,
    libraryKey: {
      type: DataTypes.TEXT,
      defaultValue: 'default'
    },
    type: DataTypes.TEXT,
    pageCount: DataTypes.INTEGER,
    bundleSize: DataTypes.INTEGER,
    mtime: DataTypes.TEXT,
    coverHash: DataTypes.TEXT,
    status: DataTypes.TEXT,
    date: DataTypes.INTEGER,
    rating: DataTypes.FLOAT,
    tags: {
      type: DataTypes.JSON,
      defaultValue: {}
    },
    title_jpn: DataTypes.TEXT,
    filecount: DataTypes.INTEGER,
    posted: DataTypes.INTEGER,
    filesize: DataTypes.INTEGER,
    category: DataTypes.TEXT,
    url: DataTypes.TEXT,
    mark: {
      type: DataTypes.BOOLEAN,
      defaultValue: false
    },
    hiddenBook: {
      type: DataTypes.BOOLEAN,
      defaultValue: false
    },
    readCount: {
      type: DataTypes.INTEGER,
      defaultValue: 0
    },
    exist: {
      type: DataTypes.BOOLEAN,
      defaultValue: true
    }
  }, {
    indexes: [{ name: 'Mangas_metadataKey_idx', fields: ['metadataKey'] }]
  })
  const paths = createPathHydrator()
  const canonicalize = (values, fields = null) => {
    if (!values || !paths.context) return
    const { libraryRoot, storePath, libraryKey } = paths.context
    const includes = key => !fields || fields.has(key)
    if (libraryRoot && includes('relativePath') && values.relativePath) {
      values.filepath = resolveLibraryPath(libraryRoot, values.relativePath)
      values.libraryKey ||= libraryKey
    }
    if (storePath && includes('coverPath') && values.coverPath) values.coverPath = canonicalStoreRelativePath(values.coverPath, storePath)
  }
  let pathSchemaReady
  const ensurePathSchema = async () => {
    if (!pathSchemaReady) {
      pathSchemaReady = (async () => {
        const [columns] = await sequelize.query('PRAGMA table_info("Mangas")')
        const names = new Set(columns.map(column => column.name))
        if (!names.has('relativePath')) await sequelize.query('ALTER TABLE "Mangas" ADD COLUMN "relativePath" TEXT')
        if (!names.has('libraryKey')) await sequelize.query('ALTER TABLE "Mangas" ADD COLUMN "libraryKey" TEXT')
      })()
    }
    return pathSchemaReady
  }
  for (const hook of ['beforeFind', 'beforeCreate', 'beforeBulkCreate', 'beforeUpdate', 'beforeBulkUpdate',
    'beforeDestroy', 'beforeBulkDestroy']) Manga.addHook(hook, ensurePathSchema)
  Manga.addHook('beforeFind', 'includeCanonicalPathFields', options => {
    if (!paths.context || !Array.isArray(options.attributes)) return
    for (const field of ['relativePath', 'libraryKey', 'coverPath']) {
      if (!options.attributes.includes(field)) options.attributes.push(field)
    }
  })
  Manga.addHook('beforeCreate', 'canonicalizePathFields', manga => canonicalize(manga.dataValues))
  Manga.addHook('beforeBulkCreate', 'canonicalizeBulkPathFields', mangas => mangas.forEach(manga => canonicalize(manga.dataValues)))
  Manga.addHook('beforeUpdate', 'canonicalizePathFields', manga => canonicalize(manga.dataValues, new Set(manga.changed() || [])))
  Manga.addHook('beforeBulkUpdate', 'canonicalizePathFields', options => canonicalize(options.attributes))
  Manga.addHook('afterFind', 'hydrateCanonicalPathFields', result => paths.hydrateResult(result))
  Manga.setPathContext = context => { paths.setContext(context); return Manga }
  Manga.getPathContext = () => paths.context
  const sync = Manga.sync.bind(Manga)
  Manga.sync = async options => {
    const result = await sync(options)
    await ensurePathSchema()
    return result
  }
  Manga.ensurePathSchema = ensurePathSchema
  return Manga
}

const ensureMangaPathFields = async (Manga, { libraryRoot, storePath, libraryKey = 'default', toLocalPath = value => value, persist = true } = {}) => {
  await Manga.ensurePathSchema?.()
  if (!libraryRoot) return 0
  Manga.setPathContext?.()
  const books = await Manga.findAll({ raw: true })
  Manga.setPathContext?.({ libraryRoot, storePath, libraryKey })
  let changed = 0
  for (const book of books) {
    const localPath = toLocalPath(book.filepath)
    if (typeof localPath !== 'string' || !localPath) continue
    const relativePath = typeof book.relativePath === 'string' && book.relativePath
      ? book.relativePath : relativeLibraryPath(localPath, libraryRoot)
    if (relativePath === null) throw new Error('INVALID_LIBRARY_PATH_MIGRATION')
    const next = { libraryKey: book.libraryKey || libraryKey }
    if (relativePath !== null && relativePath !== undefined) {
      next.relativePath = relativePath
      next.filepath = resolveBookPath(libraryRoot, relativePath)
    }
    if (storePath && typeof book.coverPath === 'string' && book.coverPath) {
      next.coverPath = normalizeStoreRelativePath(book.coverPath, storePath)
    }
    const updates = Object.fromEntries(Object.entries(next).filter(([key, value]) => {
      if (value === undefined || value === book[key]) return false
      return key !== 'filepath' || pathIdentityKey(value) !== pathIdentityKey(book[key])
    }))
    if (persist && Object.keys(updates).length) {
      await Manga.update(updates, { where: { id: book.id } })
      changed += 1
    }
  }
  return changed
}

const prepareMetadataModel = (databasePath) => {
  const sequelize = new Sequelize({
    dialect: 'sqlite',
    storage: databasePath,
    logging: false
  })
  const Metadata = sequelize.define('Metadata', {
    sourceKey: {
      type: DataTypes.TEXT,
      allowNull: false,
      primaryKey: true
    },
    hash: {
      type: DataTypes.TEXT
    },
    title: DataTypes.TEXT,
    status: DataTypes.TEXT,
    rating: DataTypes.FLOAT,
    tags: {
      type: DataTypes.JSON,
      defaultValue: {}
    },
    title_jpn: DataTypes.TEXT,
    filecount: DataTypes.INTEGER,
    posted: DataTypes.INTEGER,
    filesize: DataTypes.INTEGER,
    category: DataTypes.TEXT,
    url: DataTypes.TEXT,
    mark: {
      type: DataTypes.BOOLEAN,
      defaultValue: false
    }
  }, {
    indexes: [{ name: 'Metadata_hash_idx', fields: ['hash'] }]
  })
  return Metadata
}

module.exports = {
  prepareMangaModel,
  prepareMetadataModel,
  ensureMangaPathFields,
  hydrateMangaPathFields
}
