const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const sharp = require('sharp')
const { getBookFilelist, geneCover, getImageListByBook, deleteImageFromBook } = require('../fileLoader/index.js')
const { getEhviewerDataFromArchive } = require('../fileLoader/archive.js')
const { getEhviewerDataFromZip } = require('../fileLoader/zip.js')
const { readEhviewerFile } = require('../fileLoader/ehviewer.js')
const { findSameFile } = require('../fileLoader/folder.js')
const { createBookDetailService } = require('./book_detail.js')
const { atomicWriteJson, extractMetadataSourceKey } = require('./audit/utils.js')
const { pathIdentityKey, relativeLibraryPath } = require('./runtime/app_runtime.js')

const concurrency = value => Math.max(1, Number.parseInt(value, 10) || 1)
const LOCAL_PATCH_FIELDS = new Set(['filepath', 'relativePath', 'libraryKey', 'type', 'pageCount', 'bundleSize', 'mtime', 'coverPath', 'coverHash', 'status', 'date', 'rating', 'mark', 'hiddenBook', 'readCount', 'exist'])
const METADATA_PATCH_FIELDS = new Set(['title', 'title_jpn', 'tags', 'filecount', 'posted', 'filesize', 'category'])
const MANGA_SCAN_ATTRIBUTES = ['id', 'metadataKey', 'hash', 'filepath', 'relativePath', 'libraryKey', 'type', 'pageCount', 'bundleSize', 'mtime', 'coverPath', 'coverHash', 'status', 'date', 'rating', 'url', 'mark', 'hiddenBook', 'readCount', 'exist', 'createdAt', 'updatedAt']
const pickPatch = (patch, fields) => Object.fromEntries(Object.entries(patch).filter(([key, value]) => fields.has(key) && value !== undefined))
const normalizeLibraryLoadRequest = request => {
  const value = typeof request === 'boolean'
    ? { scan: request, mode: request ? 'deep' : 'quick' }
    : request && typeof request === 'object' && !Array.isArray(request) ? request : {}
  const scan = value.scan === true
  const mode = value.mode === undefined ? (scan ? 'deep' : 'quick') : value.mode
  if (mode !== 'quick' && mode !== 'deep') throw Object.assign(new Error('INVALID_LIBRARY_SCAN_MODE'), { code: 'INVALID_LIBRARY_SCAN_MODE' })
  return { ...value, scan, mode }
}

const createLibraryApplication = ({ runtime, Manga, getMetadata, getSetting, getCollections, saveCollections,
  getTranslation = () => ({}), saveTranslation, metadata, coordinator, books: providedBooks, removePath = (target, options) => fs.promises.rm(target, options),
  onProgress = () => {}, onLog = () => {}, onBookChanged = () => {}, onLibraryChanged = () => {} } = {}) => {
  if (!runtime?.paths?.libraryPath || !Manga || !getMetadata || !getSetting) throw new Error('LIBRARY_APPLICATION_CONFIG_MISSING')
  const paths = runtime.paths
  const assertWritable = () => {
    if (runtime.capabilities?.canMutateLibrary === false) throw Object.assign(new Error('LIBRARY_READ_ONLY'), { code: 'LIBRARY_READ_ONLY', status: 403 })
  }
  const collections = getCollections || (() => [])
  const persistCollections = saveCollections || (async value => atomicWriteJson(path.join(paths.storePath, 'collectionList.json'), value))
  const books = providedBooks || createBookDetailService({ Manga, getMetadata })
  const readerSessions = new Map()
  const pathFields = filepath => {
    if (typeof filepath !== 'string' || !filepath) return {}
    const localPath = runtime.toLocalPath ? runtime.toLocalPath(filepath) : filepath
    const relativePath = relativeLibraryPath(localPath, path.resolve(getSetting().library || paths.libraryPath))
    if (relativePath === null) throw new Error('LIBRARY_PATH_OUTSIDE_LIBRARY')
    return { filepath: localPath, relativePath, libraryKey: runtime.libraryKey || 'default' }
  }

  const emitLog = message => { onLog({ at: new Date().toISOString(), message }); return message }
  // A scan or repair owns only its extraction directory. Reader and audit
  // previews can remain open while a book's cover is regenerated.
  const readCover = async book => {
    const tempPath = await fs.promises.mkdtemp(path.join(paths.tempPath, 'cover-'))
    try {
      const result = await geneCover(book.filepath, book.type || 'archive', { tempPath, coverPath: paths.coverPath, sevenZipPath: paths.sevenZipPath })
      return { hash: result.targetHash, coverPath: result.coverPath, pageCount: result.pageCount,
        bundleSize: result.bundleSize, mtime: result.mtime.toJSON(), coverHash: result.coverHash }
    } finally {
      await fs.promises.rm(tempPath, { recursive: true, force: true })
    }
  }
  const assertLibraryPath = filename => {
    const root = path.resolve(getSetting().library || paths.libraryPath)
    const target = path.resolve(filename || '')
    const relative = path.relative(root, target)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('LIBRARY_PATH_OUTSIDE_LIBRARY')
    return target
  }
  const saveBook = async patch => {
    assertWritable()
    if (!patch?.id) throw new Error('INVALID_BOOK_ID')
    const previous = await Manga.findByPk(patch.id, { attributes: MANGA_SCAN_ATTRIBUTES, raw: true })
    if (!previous) throw new Error('BOOK_NOT_FOUND')
    const mangaValues = pickPatch(patch, LOCAL_PATCH_FIELDS)
    if (Object.hasOwn(patch, 'filepath')) Object.assign(mangaValues, pathFields(patch.filepath))
    const metadataValues = pickPatch(patch, METADATA_PATCH_FIELDS)
    const Metadata = getMetadata()
    const hasUrl = Object.hasOwn(patch, 'url')
    if (hasUrl) {
      const sourceKey = extractMetadataSourceKey(patch.url)
      if (patch.url && !sourceKey) throw Object.assign(new Error('INVALID_METADATA_SOURCE_URL'), { code: 'INVALID_METADATA_SOURCE_URL' })
      if (sourceKey) {
        await Metadata.upsert({ sourceKey, ...metadataValues, url: patch.url })
        mangaValues.metadataKey = sourceKey
        mangaValues.url = patch.url
      } else {
        mangaValues.metadataKey = null
        mangaValues.url = patch.url || null
      }
    } else if (Object.keys(metadataValues).length) {
      if (!previous.metadataKey) throw Object.assign(new Error('METADATA_KEY_REQUIRED'), { code: 'METADATA_KEY_REQUIRED' })
      await Metadata.update(metadataValues, { where: { sourceKey: previous.metadataKey } })
    }
    if (Object.keys(mangaValues).length) await Manga.update(mangaValues, { where: { id: patch.id } })
    books.invalidateTagCatalog()
    const book = await books.getEffectiveBookById(patch.id)
    await onBookChanged({ bookId: patch.id, book })
    return book
  }
  const load = async ({ scan = false, mode = 'deep' } = {}) => {
    if (scan) assertWritable()
    if (!scan) return books.getEffectiveBooks()
    const library = getSetting().library || paths.libraryPath
    // An unavailable mount is not an empty library.
    await fs.promises.access(library, fs.constants.R_OK)
    const existing = (await Manga.findAll({ attributes: MANGA_SCAN_ATTRIBUTES, raw: true })).map(item => ({ ...item, exist: false }))
    const byPath = new Map(existing.map(item => [pathIdentityKey(item.filepath || ''), item]))
    const exclude = getSetting().excludeFile ? new RegExp(getSetting().excludeFile) : null
    const files = (await getBookFilelist(library)).filter(file => !exclude || !exclude.test(file.filepath))
    const total = files.length
    let complete = 0
    const scanOne = async file => {
      const old = byPath.get(pathIdentityKey(file.filepath))
      // Finding the file is enough to keep its registration if inspection fails.
      if (old) old.exist = true
      try {
        if (old && mode === 'quick') return old
        const stat = await fs.promises.stat(file.filepath)
        const unchanged = old && String(old.mtime) === stat.mtime.toISOString() &&
          (file.type === 'folder' || Number(old.bundleSize) === Number(stat.size))
        if (unchanged) {
          old.exist = true
          return old
        }
        if (!old) {
          const moved = await findSameFile(file.filepath, file.type, Manga)
          const previous = moved && existing.find(item => item.id === moved.id)
          if (previous && !previous.exist && !files.some(item => path.resolve(item.filepath) === path.resolve(previous.filepath))) {
            previous.exist = true
            await Manga.update({ ...pathFields(file.filepath) }, { where: { id: previous.id } })
            return previous
          }
        }
        const cover = await readCover(file)
        // Physical refresh must not replace edited titles/tags with filenames.
        const updates = { ...cover, ...pathFields(file.filepath), type: file.type, exist: true }
        if (old) {
          await Manga.update(updates, { where: { id: old.id } })
          return { ...old, ...updates }
        }
        const current = { id: randomUUID(), date: Date.now(), status: 'non-tag', ...updates }
        await Manga.create(current)
        return current
      } catch (error) {
        emitLog(`加载 ${file.filepath} 失败：${error.message || error}`)
        return null
      } finally {
        complete += 1
        onProgress({ phase: 'scan', completed: complete, total })
      }
    }
    const limit = concurrency(getSetting().scanConcurrency)
    let cursor = 0
    const workers = Array.from({ length: Math.min(limit, Math.max(1, files.length)) }, async () => {
      while (cursor < files.length) await scanOne(files[cursor++])
    })
    await Promise.all(workers)
    for (const item of existing.filter(item => !item.exist)) {
      await Manga.destroy({ where: { id: item.id } })
      const list = collections()
      const refs = new Set([item.id, item.hash].filter(Boolean))
      const next = list.map(collection => ({ ...collection, list: Array.isArray(collection.list) ? collection.list.filter(value => !refs.has(value)) : [] }))
      if (JSON.stringify(next) !== JSON.stringify(list)) await persistCollections(next)
    }
    books.invalidateTagCatalog()
    await onLibraryChanged({ reason: 'scan-complete' })
    return books.getEffectiveBooks()
  }
  const rebuild = async () => {
    assertWritable()
    await fs.promises.access(getSetting().library || paths.libraryPath, fs.constants.R_OK)
    await Manga.destroy({ truncate: true })
    await fs.promises.rm(paths.coverPath, { recursive: true, force: true })
    await fs.promises.mkdir(paths.coverPath, { recursive: true })
    return load({ scan: true, mode: 'deep' })
  }
  const patchBook = async bookId => {
    assertWritable()
    const book = await books.getEffectiveBookById(bookId)
    if (!book) throw new Error('BOOK_NOT_FOUND')
    const updates = await readCover(book)
    await Manga.update(updates, { where: { id: book.id } })
    books.invalidateTagCatalog()
    const updated = await books.getEffectiveBookById(book.id)
    await onBookChanged({ bookId: book.id, book: updated })
    return updated
  }

  const refreshMetadata = async ({ bookId, url, metadata = {} } = {}) => {
    assertWritable()
    const previous = await Manga.findByPk(bookId, { attributes: MANGA_SCAN_ATTRIBUTES, raw: true })
    if (!previous) throw new Error('BOOK_NOT_FOUND')
    const sourceKey = extractMetadataSourceKey(url)
    if (!sourceKey) throw Object.assign(new Error('INVALID_METADATA_SOURCE_URL'), { code: 'INVALID_METADATA_SOURCE_URL' })
    const sourceValues = pickPatch(metadata, new Set(['title', 'title_jpn', 'tags', 'filecount', 'posted', 'filesize', 'category', 'rating']))
    await getMetadata().upsert({ sourceKey, ...sourceValues, url })
    await Manga.update({ metadataKey: sourceKey, url }, { where: { id: bookId } })
    books.invalidateTagCatalog()
    const book = await books.getEffectiveBookById(bookId)
    await onBookChanged({ bookId, book })
    return book
  }
  const patch = async () => {
    const list = await Manga.findAll({ attributes: ['id'], raw: true })
    let complete = 0
    for (const book of list) {
      try {
        await patchBook(book.id)
      } catch (error) { emitLog(`修复 ${book.filepath} 失败：${error.message || error}`) }
      complete += 1
      onProgress({ phase: 'patch', completed: complete, total: list.length })
    }
    await onLibraryChanged({ reason: 'metadata-patched' })
    return books.getEffectiveBooks()
  }
  const reader = async ({ bookId, ownerId = 'web' } = {}) => {
    const book = await books.getEffectiveBookById(bookId)
    if (!book) throw new Error('BOOK_NOT_FOUND')
    await releaseReader({ ownerId })
    const tempPath = path.join(paths.viewerPath, `web_${String(ownerId).replace(/[^a-zA-Z0-9_-]/g, '_')}_${randomUUID()}`)
    await fs.promises.mkdir(tempPath, { recursive: true })
    const list = await getImageListByBook(book.filepath, book.type || 'archive', tempPath, { sevenZipPath: paths.sevenZipPath })
    readerSessions.set(ownerId, { tempPath })
    const images = []
    const thumbnails = []
    for (const [index, item] of list.entries()) {
      const { width, height } = await sharp(item.absolutePath, { failOnError: false }).metadata()
      const image = { id: `${book.id}_${index + 1}`, index: index + 1, total: list.length, relativePath: item.relativePath,
        filepath: pathToFileURL(item.absolutePath).href, width, height }
      images.push(image)
      const thumbnailPath = path.join(tempPath, `thumb-${index}.webp`)
      await sharp(item.absolutePath, { failOnError: false }).resize({ width: 240, withoutEnlargement: true }).toFile(thumbnailPath)
      thumbnails.push({ ...image, thumbId: `thumb_${image.id}`, thumbnailPath: pathToFileURL(thumbnailPath).href })
    }
    return { bookId: book.id, images, thumbnails }
  }
  const releaseReader = async ({ ownerId = 'web' } = {}) => {
    const session = readerSessions.get(ownerId)
    if (!session) return true
    readerSessions.delete(ownerId)
    await fs.promises.rm(session.tempPath, { recursive: true, force: true })
    return true
  }
  const getFolderTree = async filePathList => {
    const root = path.resolve(getSetting().library || paths.libraryPath)
    const tree = {}
    for (const filepath of Array.isArray(filePathList) ? filePathList : []) {
      const relative = path.relative(root, path.dirname(filepath))
      if (!relative || relative.startsWith('..')) continue
      let node = tree
      for (const part of relative.split(path.sep).filter(Boolean)) node = node[part] ||= {}
    }
    const resolve = (node, prefix = []) => Object.entries(node).sort(([a], [b]) => a.localeCompare(b)).map(([label, children]) => ({ label, value: label,
      folderPath: [...prefix, label].join(path.sep), ...(Object.keys(children).length ? { children: resolve(children, [...prefix, label]) } : {}) }))
    return resolve(tree)
  }
  const removeBookFromCollections = async book => {
    const refs = new Set([book.id, book.hash].filter(Boolean)), current = collections()
    const next = current.map(collection => ({ ...collection, list: Array.isArray(collection.list) ? collection.list.filter(value => !refs.has(value)) : [] }))
    if (JSON.stringify(next) !== JSON.stringify(current)) await persistCollections(next)
  }
  const operation = async (name, args = []) => {
    if (name === 'get-folder-tree') return getFolderTree(args[0])
    if (name === 'delete-image') return coordinator.runMutation('delete-image', () => {
      assertWritable()
      return deleteImageFromBook(args[0], assertLibraryPath(args[1]), args[2], { sevenZipPath: paths.sevenZipPath })
    })
    if (name === 'force-gene-book-list') return coordinator.runMutation('rebuild-library', rebuild)
    if (name === 'patch-local-metadata') return coordinator.runMutation('patch-local-metadata', patch)
    if (name === 'patch-local-metadata-by-book') return coordinator.runMutation(name, () => patchBook(args[0]?.id))
    if (name === 'refresh-metadata') return coordinator.runMutation(name, () => refreshMetadata(args[0]))
    if (name === 'get-ehviewer-data') {
      const filepath = assertLibraryPath(String(args[0] || ''))
      const stat = await fs.promises.stat(filepath)
      if (stat.isDirectory()) {
        try { return await readEhviewerFile(path.join(filepath, '.ehviewer')) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
      }
      if (/\.zip$/i.test(filepath)) return getEhviewerDataFromZip(filepath)
      return getEhviewerDataFromArchive(filepath, paths.tempPath, { sevenZipPath: paths.sevenZipPath })
    }
    if (name === 'nhentai-search') return metadata.searchNhentai(args[0] || {})
    if (name === 'nhentai-metadata') return metadata.nhentaiMetadata(args[0] || {})
    if (name === 'nhentai-comments') return metadata.nhentaiComments(args[0] || {})
    if (name === 'ehentai:get-availability') return metadata.ehentaiAvailability(args[0] || {})
    if (name === 'ehentai:get-metadata') return metadata.ehentaiMetadata(args[0] || {})
    if (name === 'ehentai:get-page') return metadata.ehentaiPage(args[0] || {})
    if (name === 'get-ex-webpage') return metadata.getPage(args[0] || {})
    if (name === 'post-data-ex') return metadata.postData(args[0] || {})
    if (name === 'load-tag-translation') {
      const source = await metadata.loadTagTranslation()
      const database = Array.isArray(source) ? source : (Array.isArray(source?.data) ? source.data : null)
      const value = database
        ? Object.fromEntries(database.filter(item => item && item.namespace).map(item => [item.namespace, {
            ...(item.frontMatters?.name ? { _name: item.frontMatters.name } : {}),
            ...Object.fromEntries(Object.entries(item.data || {}).map(([key, entry]) => [key, { name: entry?.name, intro: entry?.intro }]))
          }]))
        : (source && typeof source === 'object' && !Array.isArray(source) ? source : {})
      if (saveTranslation) await saveTranslation(value)
      return value
    }
    if (name === 'update-tag-translation') {
      if (!saveTranslation) throw new Error('TRANSLATION_STORAGE_UNAVAILABLE')
      return saveTranslation(args[0] && typeof args[0] === 'object' ? args[0] : {})
    }
    if (name === 'delete-local-book') return coordinator.runMutation('delete-local-book', async () => {
      assertWritable()
      const filepath = assertLibraryPath(args[0])
      const deletedBooks = await Manga.findAll({ where: { filepath }, attributes: ['id', 'hash', 'filepath'], raw: true })
      await removePath(filepath, { recursive: true, force: false })
      await Manga.destroy({ where: { filepath } })
      for (const book of deletedBooks) await removeBookFromCollections(book)
      books.invalidateTagCatalog()
      await onLibraryChanged({ reason: 'book-deleted' })
      return { success: true, bookIds: deletedBooks.map(book => book.id) }
    })
    if (name === 'move-local-book') return coordinator.runMutation('move-local-book', async () => {
      assertWritable()
      const source = assertLibraryPath(args[0])
      const folders = Array.isArray(args[1]) ? args[1].map(value => String(value)).filter(Boolean) : []
      const root = path.resolve(getSetting().library || paths.libraryPath)
      const target = assertLibraryPath(path.join(root, ...folders, path.basename(source)))
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      await fs.promises.rename(source, target)
      await Manga.update({ ...pathFields(target) }, { where: { filepath: source } })
      await onLibraryChanged({ reason: 'book-moved' })
      return target
    })
    if (name === 'use-new-cover') return coordinator.runMutation('use-new-cover', async () => {
      assertWritable()
      const source = String(args[0] || '')
      const coverPath = path.join(paths.coverPath, `${createHash('sha1').update(`${source}:${Date.now()}`).digest('hex')}${path.extname(source) || '.jpg'}`)
      await sharp(source, { failOnError: false }).resize(500, 707, { fit: 'contain', background: '#303133' }).toFile(coverPath)
      return coverPath
    })
    throw Object.assign(new Error(`LIBRARY_OPERATION_UNAVAILABLE: ${name}`), { code: 'LIBRARY_OPERATION_UNAVAILABLE' })
  }
  return {
    load: (request = {}) => {
      const normalized = normalizeLibraryLoadRequest(request)
      return normalized.scan ? coordinator.runMutation('scan-library', () => load(normalized)) : load(normalized)
    },
    rebuild: () => coordinator.runMutation('rebuild-library', rebuild),
    patch: () => coordinator.runMutation('patch-local-metadata', patch),
    patchBook: ({ bookId } = {}) => coordinator.runMutation('patch-local-metadata-by-book', () => patchBook(bookId)),
    saveBook: book => coordinator.runMutation('save-book', () => saveBook(book)),
    readCount: async ({ bookId } = {}) => {
      if (!bookId) return false
      assertWritable()
      await Manga.increment('readCount', { by: 1, where: { id: bookId } })
      const book = await books.getEffectiveBookById(bookId)
      await onBookChanged({ bookId, book })
      return true
    },
    reader, releaseReader, getFolderTree, operation,
    getBootstrap: async () => ({ setting: getSetting(), locale: getSetting().language || 'zh-CN', translation: getTranslation() || {}, lock: coordinator.getState() }),
    getBook: books.getEffectiveBookById, searchBooks: books.searchEffectiveBooks, getTagCatalog: books.getTagCatalog,
    getCollections: () => collections(), saveCollections: value => coordinator.runMutation('save-collection-list', () => { assertWritable(); return persistCollections(value) }),
    close: () => Promise.all([...readerSessions.keys()].map(ownerId => releaseReader({ ownerId })))
  }
}

module.exports = { createLibraryApplication }
