const { Sequelize, DataTypes } = require('sequelize')
const { relativeLibraryPath, pathIdentityKey, resolveBookPath } = require('./runtime/app_runtime.js')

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
  const sync = Manga.sync.bind(Manga)
  Manga.sync = async options => {
    const result = await sync(options)
    await ensurePathSchema()
    return result
  }
  Manga.ensurePathSchema = ensurePathSchema
  return Manga
}

const ensureMangaPathFields = async (Manga, { libraryRoot, libraryKey = 'default', toLocalPath = value => value, persist = true } = {}) => {
  await Manga.ensurePathSchema?.()
  if (!libraryRoot) return 0
  const books = await Manga.findAll({ raw: true })
  let changed = 0
  for (const book of books) {
    const localPath = toLocalPath(book.filepath)
    if (typeof localPath !== 'string' || !localPath) continue
    const relativePath = typeof book.relativePath === 'string' && book.relativePath
      ? book.relativePath : relativeLibraryPath(localPath, libraryRoot)
    const next = { libraryKey: book.libraryKey || libraryKey }
    if (relativePath !== null && relativePath !== undefined) {
      next.relativePath = relativePath
      next.filepath = resolveBookPath(libraryRoot, relativePath)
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
  ensureMangaPathFields
}
