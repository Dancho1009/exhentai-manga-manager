const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const sharp = require('sharp')
const { ValidationError } = require('sequelize')
const { getBookFilelist, geneCover, getImageListByBook, deleteImageFromBook } = require('../fileLoader/index.js')
const { getEhviewerDataFromArchive } = require('../fileLoader/archive.js')
const { getEhviewerDataFromZip, getNhentaiIdFromZip } = require('../fileLoader/zip.js')
const { readEhviewerFile } = require('../fileLoader/ehviewer.js')
const { findSameFile } = require('../fileLoader/folder.js')
const { createBookDetailService } = require('./book_detail.js')
const { extractNhentaiId } = require('./nhentai.js')
const { atomicWriteJson, extractMetadataSourceKey } = require('./audit/utils.js')
const { pathIdentityKey, relativeLibraryPath, relativeStorePath, resolveLibraryPath, resolveStorePath } = require('./runtime/app_runtime.js')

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
  onProgress = () => {}, logger, taskRegistry, onBookChanged = () => {}, onLibraryChanged = () => {} } = {}) => {
  if (!runtime?.paths?.libraryPath || !Manga || !getMetadata || !getSetting) throw new Error('LIBRARY_APPLICATION_CONFIG_MISSING')
  const paths = runtime.paths
  const assertWritable = () => {
    if (runtime.capabilities?.canMutateLibrary === false) throw Object.assign(new Error('LIBRARY_READ_ONLY'), { code: 'LIBRARY_READ_ONLY', status: 403 })
  }
  const collections = getCollections || (() => [])
  const persistCollections = saveCollections || (async value => atomicWriteJson(path.join(paths.storePath, 'collectionList.json'), value))
  const books = providedBooks || createBookDetailService({ Manga, getMetadata })
  const readerSessions = new Map()
  const storeRelativePath = value => {
    const relative = relativeStorePath(value, paths.storePath)
    if (relative !== null) return relative
    return relativeStorePath(resolveStorePath(paths.storePath, value), paths.storePath)
  }
  const removeUnusedCover = async coverPath => {
    if (!coverPath) return
    const relative = storeRelativePath(coverPath)
    if (await Manga.count({ where: { coverPath: relative } })) return
    const filename = resolveStorePath(paths.storePath, relative)
    if (path.dirname(filename) === path.resolve(paths.coverPath)) await fs.promises.rm(filename, { force: true })
  }
  const setPathContext = () => Manga.setPathContext?.({
    libraryRoot: getSetting().library || paths.libraryPath, storePath: paths.storePath, libraryKey: runtime.libraryKey || 'default'
  })
  setPathContext()
  const pathFields = filepath => {
    if (typeof filepath !== 'string' || !filepath) return {}
    const localPath = runtime.toLocalPath ? runtime.toLocalPath(filepath) : filepath
    const relativePath = relativeLibraryPath(localPath, path.resolve(getSetting().library || paths.libraryPath))
    if (relativePath === null) throw new Error('LIBRARY_PATH_OUTSIDE_LIBRARY')
    return { filepath: localPath, relativePath, libraryKey: runtime.libraryKey || 'default' }
  }

  const writeLog = (level, event, message, details = {}, module = 'library') => logger?.[level]?.(module, event, message, details)
  // A scan or repair owns only its extraction directory. Reader and audit
  // previews can remain open while a book's cover is regenerated.
  const readCover = async book => {
    const tempPath = await fs.promises.mkdtemp(path.join(paths.tempPath, 'cover-'))
    try {
      const libraryRoot = getSetting().library || paths.libraryPath
      if (book.libraryKey !== (runtime.libraryKey || 'default')) throw new Error('INVALID_LIBRARY_BOOK_REFERENCE')
      const filepath = resolveLibraryPath(libraryRoot, book.relativePath)
      const result = await geneCover(filepath, book.type || 'archive', { tempPath, coverPath: paths.coverPath, sevenZipPath: paths.sevenZipPath })
      return { hash: result.targetHash, coverPath: storeRelativePath(result.coverPath), pageCount: result.pageCount,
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
    setPathContext()
    if (!patch?.id) throw new Error('INVALID_BOOK_ID')
    const previous = await Manga.findByPk(patch.id, { attributes: MANGA_SCAN_ATTRIBUTES, raw: true })
    if (!previous) throw new Error('BOOK_NOT_FOUND')
    const mangaValues = pickPatch(patch, LOCAL_PATCH_FIELDS)
    if (Object.hasOwn(patch, 'filepath')) Object.assign(mangaValues, pathFields(patch.filepath))
    if (Object.hasOwn(patch, 'coverPath')) mangaValues.coverPath = patch.coverPath ? storeRelativePath(patch.coverPath) : patch.coverPath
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
    if (Object.hasOwn(mangaValues, 'coverPath')) await removeUnusedCover(previous.coverPath)
    books.invalidateTagCatalog()
    const book = await books.getEffectiveBookById(patch.id)
    await onBookChanged({ bookId: patch.id, book })
    return book
  }
  const load = async ({ scan = false, mode = 'deep', operationId: requestedOperationId = null, taskType = 'scan', rebuild = false } = {}) => {
    if (scan) assertWritable()
    if (!scan) return books.getEffectiveBooks()
    const operationId = requestedOperationId || randomUUID()
    const startedAt = Date.now()
    const scanConcurrency = concurrency(getSetting().scanConcurrency)
    const event = suffix => `${taskType}.${suffix}`
    const taskLabel = taskType === 'rebuild' ? '重建书库' : '扫描书库'
    let stopRequested = false
    taskRegistry?.begin({ operationId, module: 'library', task: taskType, phase: 'discovering', total: 0, onCancel: () => { stopRequested = true } })
    writeLog('info', event('start'), `开始${taskLabel}`, { operationId, taskType, progress: { phase: 'discovering' }, details: { mode, concurrency: scanConcurrency } })
    let taskFinished = false
    let total = 0
    let complete = 0
    let added = 0
    let updated = 0
    let moved = 0
    let failed = 0
    let removed = 0
    const finishTask = (status, details) => {
      if (taskRegistry && !taskFinished) {
        taskFinished = true
        taskRegistry.finish(operationId, { status, ...details })
      }
    }
    try {
    const library = getSetting().library || paths.libraryPath
    setPathContext()
    // An unavailable mount is not an empty library.
    await fs.promises.access(library, fs.constants.R_OK)
    if (rebuild) {
      if (!stopRequested) {
        await Manga.destroy({ truncate: true })
        await fs.promises.rm(paths.coverPath, { recursive: true, force: true })
        await fs.promises.mkdir(paths.coverPath, { recursive: true })
      }
      if (stopRequested) {
        taskRegistry?.progress(operationId, { cancellable: false })
        books.invalidateTagCatalog()
        await onLibraryChanged({ reason: 'rebuild-cancelled' })
        const result = books.getEffectiveBooks()
        const durationMs = Date.now() - startedAt
        writeLog('warn', event('cancelled'), '书库重建已停止', { operationId, taskType, progress: { phase: 'cancelled', completed: 0, total: 0 }, details: { completed: 0, total: 0, added: 0, updated: 0, moved: 0, removed: 0, failed: 0, durationMs } })
        finishTask('cancelled', { phase: 'cancelled', completed: 0, total: 0, current: null, added: 0, updated: 0, moved: 0, removed: 0, failed: 0, durationMs })
        return result
      }
    }
    const existing = (await Manga.findAll({ attributes: MANGA_SCAN_ATTRIBUTES, raw: true })).map(item => ({ ...item, exist: false }))
    const metadataSourceKeys = new Set((await getMetadata().findAll({ attributes: ['sourceKey'], raw: true }))
      .map(item => item.sourceKey).filter(Boolean))
    const byPath = new Map(existing.map(item => [pathIdentityKey(item.filepath || ''), item]))
    const exclude = getSetting().excludeFile ? new RegExp(getSetting().excludeFile) : null
    const files = (await getBookFilelist(library)).filter(file => !exclude || !exclude.test(file.filepath))
    total = files.length
    taskRegistry?.progress(operationId, { phase: 'scan', total })
    writeLog('info', event('discovered'), '发现书籍文件', { operationId, taskType, progress: { phase: 'scan', total }, details: { total } })
    let lastProgressStep = 0
    const advanceProgress = (file, phase) => {
      complete += 1
      onProgress({ phase, completed: complete, total })
      taskRegistry?.progress(operationId, { phase, completed: complete, total, current: path.basename(file.filepath) })
      const progressStep = total ? Math.floor((complete * 10) / total) : 0
      if (complete === total || complete % 500 === 0 || progressStep > lastProgressStep) {
        lastProgressStep = progressStep
          writeLog('info', event('progress'), taskLabel, {
          operationId,
            taskType,
          progress: { phase, completed: complete, total, current: path.basename(file.filepath) },
          details: { completed: complete, total }
        })
      }
    }
    const reportItemFailure = (file, error, phase) => {
      writeLog('warn', event('item_failed'), '单个项目读取失败', {
        operationId,
        taskType,
        progress: { phase, completed: complete, total, current: path.basename(file.filepath) },
        details: { errorCode: error.code || 'LIBRARY_SCAN_ITEM_FAILED' }
      })
    }
    const getSourceFields = async (file, previous) => {
      const refreshSource = previous?.status === 'non-tag' && previous?.url && !previous?.metadataKey
      if ((previous?.url || previous?.metadataKey) && !refreshSource) return {}
      let url = null
      try {
        const ehviewer = await readEhviewerData(file.filepath)
        if (ehviewer?.gid && ehviewer?.token) {
          const candidates = [
            `https://exhentai.org/g/${ehviewer.gid}/${ehviewer.token}/`,
            `https://e-hentai.org/g/${ehviewer.gid}/${ehviewer.token}/`
          ].map(candidate => ({ url: candidate, sourceKey: extractMetadataSourceKey(candidate) }))
          const matched = candidates.find(candidate => metadataSourceKeys.has(candidate.sourceKey))
          url = (matched || candidates[0]).url
        }
      } catch {}
      if (file.type === 'zip' && !metadataSourceKeys.has(extractMetadataSourceKey(url))) {
        const nhentaiId = await getNhentaiIdFromZip(file.filepath)
        if (nhentaiId) {
          const candidateUrl = `https://nhentai.net/g/${nhentaiId}/`
          if (!url || metadataSourceKeys.has(extractMetadataSourceKey(candidateUrl))) url = candidateUrl
        }
      }
      if (!url) {
        const nhentaiId = extractNhentaiId(file.filepath)
        if (nhentaiId) url = `https://nhentai.net/g/${nhentaiId}/`
      }
      const sourceKey = extractMetadataSourceKey(url)
      if (!sourceKey) return {}
      return { url, metadataKey: metadataSourceKeys.has(sourceKey) ? sourceKey : null,
        status: metadataSourceKeys.has(sourceKey) ? 'tagged' : 'non-tag' }
    }
    const prepareScanItem = async file => {
      const old = byPath.get(pathIdentityKey(file.filepath))
      // Finding the file is enough to keep its registration if inspection fails.
      if (old) old.exist = true
      try {
        if (old && mode === 'quick') return { kind: 'unchanged', file }
        const stat = await fs.promises.stat(file.filepath)
        const unchanged = old && String(old.mtime) === stat.mtime.toISOString() &&
          (file.type === 'folder' || Number(old.bundleSize) === Number(stat.size))
        const refreshSource = old?.status === 'non-tag' && old?.url && !old?.metadataKey
        if (unchanged) {
          if (!refreshSource) {
            old.exist = true
            return { kind: 'unchanged', file }
          }
          const sourceFields = await getSourceFields(file, old)
          if (!Object.keys(sourceFields).length || Object.entries(sourceFields).every(([key, value]) => value === old[key])) {
            return { kind: 'unchanged', file }
          }
          return { kind: 'write', file, operation: 'updated', bookId: old.id, values: sourceFields }
        }
        if (!old) {
          const matched = await findSameFile(file.filepath, file.type, Manga, { libraryKey: runtime.libraryKey || 'default' })
          const previous = matched && existing.find(item => item.id === matched.id)
          if (previous && !previous.exist && !files.some(item => path.resolve(item.filepath) === path.resolve(previous.filepath))) {
            previous.exist = true
            return { kind: 'write', file, operation: 'moved', bookId: previous.id,
              values: { ...pathFields(file.filepath), ...await getSourceFields(file, previous) } }
          }
        }
        const cover = await readCover({ ...file, ...pathFields(file.filepath) })
        const sourceFields = await getSourceFields(file, old)
        // Physical refresh must not replace edited titles/tags with filenames.
        const updates = { ...cover, ...pathFields(file.filepath), type: file.type, exist: true, ...sourceFields }
        if (old) {
          return { kind: 'write', file, operation: 'updated', bookId: old.id, values: updates }
        }
        const current = { id: randomUUID(), date: Date.now(), status: 'non-tag', ...updates }
        return { kind: 'write', file, operation: 'added', values: current }
      } catch (error) {
        return { kind: 'failed', file, error }
      }
    }
    const persistScanBatch = async results => {
      const pending = results.filter(result => result.kind === 'write')
      if (!pending.length) return
      onProgress({ phase: 'persisting', completed: complete, total })
      taskRegistry?.progress(operationId, { phase: 'persisting', completed: complete, total })
      const counts = await Manga.sequelize.transaction(async transaction => {
        const batchCounts = { added: 0, updated: 0, moved: 0, failed: 0 }
        for (const result of pending) {
          try {
            if (result.operation === 'added') await Manga.create(result.values, { transaction })
            else await Manga.update(result.values, { where: { id: result.bookId }, transaction })
            batchCounts[result.operation] += 1
          } catch (error) {
            if (!(error instanceof ValidationError)) throw error
            batchCounts.failed += 1
            reportItemFailure(result.file, error, 'persisting')
          }
        }
        return batchCounts
      })
      added += counts.added
      updated += counts.updated
      moved += counts.moved
      failed += counts.failed
      for (const result of pending) {
        if (result.values.coverPath) await removeUnusedCover(existing.find(book => book.id === result.bookId)?.coverPath)
      }
      for (const result of pending) advanceProgress(result.file, 'persisting')
    }
    for (let index = 0; index < files.length; index += scanConcurrency) {
      if (stopRequested) break
      onProgress({ phase: 'scan', completed: complete, total })
      taskRegistry?.progress(operationId, { phase: 'scan', completed: complete, total })
      const results = await Promise.all(files.slice(index, index + scanConcurrency).map(prepareScanItem))
      for (const result of results) {
        if (result.kind === 'failed') {
          failed += 1
          reportItemFailure(result.file, result.error, 'scan')
        }
        if (result.kind !== 'write') advanceProgress(result.file, 'scan')
      }
      await persistScanBatch(results)
      if (stopRequested) break
    }
    if (stopRequested) {
      taskRegistry?.progress(operationId, { cancellable: false })
      books.invalidateTagCatalog()
      await onLibraryChanged({ reason: `${taskType}-cancelled` })
      const result = books.getEffectiveBooks()
      const durationMs = Date.now() - startedAt
      writeLog('warn', event('cancelled'), `${taskLabel}已停止`, {
        operationId, taskType, progress: { phase: 'cancelled', completed: complete, total },
        details: { completed: complete, total, added, updated, moved, removed, failed, durationMs }
      })
      finishTask('cancelled', { phase: 'cancelled', completed: complete, total, current: null, added, updated, moved, removed, failed, durationMs })
      return result
    }
    taskRegistry?.progress(operationId, { cancellable: false })
    for (const item of existing.filter(item => !item.exist)) {
      await Manga.destroy({ where: { id: item.id } })
      removed += 1
      const list = collections()
      const refs = new Set([item.id, item.hash].filter(Boolean))
      const next = list.map(collection => ({ ...collection, list: Array.isArray(collection.list) ? collection.list.filter(value => !refs.has(value)) : [] }))
      if (JSON.stringify(next) !== JSON.stringify(list)) await persistCollections(next)
    }
    const referencedCovers = new Set((await Manga.findAll({ attributes: ['coverPath'], raw: true }))
      .filter(book => book.coverPath).map(book => path.resolve(path.isAbsolute(book.coverPath) ? book.coverPath : resolveStorePath(paths.storePath, book.coverPath))))
    for (const entry of await fs.promises.readdir(paths.coverPath, { withFileTypes: true }).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))) {
      const filename = path.join(paths.coverPath, entry.name)
      if (entry.isFile() && !referencedCovers.has(path.resolve(filename))) await fs.promises.rm(filename)
    }
    books.invalidateTagCatalog()
    await onLibraryChanged({ reason: `${taskType}-complete` })
    const result = books.getEffectiveBooks()
    const durationMs = Date.now() - startedAt
    writeLog('info', event('finish'), taskType === 'scan' ? '扫描完成' : '重建书库完成', { operationId, taskType, progress: { phase: 'completed', completed: total, total }, details: { completed: total, added, updated, moved, removed, failed, durationMs } })
    finishTask('completed', { phase: 'completed', completed: total, total, current: null, added, updated, moved, removed, failed, durationMs })
    return result
    } catch (error) {
      const durationMs = Date.now() - startedAt
      const details = { completed: complete, total, added, updated, moved, removed, failed, durationMs, errorCode: error.code || 'LIBRARY_SCAN_FAILED' }
      writeLog('error', event('failed'), `${taskLabel}失败`, { operationId, taskType, details })
      finishTask('failed', details)
      throw error
    }
  }
  const rebuild = async () => {
    assertWritable()
    return load({ scan: true, mode: 'deep', operationId: randomUUID(), taskType: 'rebuild', rebuild: true })
  }
  const patchBook = async bookId => {
    assertWritable()
    const operationId = randomUUID()
    const startedAt = Date.now()
    writeLog('info', 'patch.book.start', '开始修复书籍', { operationId, details: { bookId: String(bookId) } })
    try {
      const book = await books.getEffectiveBookById(bookId)
      if (!book) throw new Error('BOOK_NOT_FOUND')
      const updates = await readCover(book)
      await Manga.update(updates, { where: { id: book.id } })
      await removeUnusedCover(book.coverPath)
      books.invalidateTagCatalog()
      const updated = await books.getEffectiveBookById(book.id)
      await onBookChanged({ bookId: book.id, book: updated })
      writeLog('info', 'patch.book.finish', '书籍修复完成', { operationId, details: { durationMs: Date.now() - startedAt } })
      return updated
    } catch (error) {
      writeLog('warn', 'patch.book.failed', '书籍修复失败', { operationId, details: { errorCode: error.code || 'LIBRARY_PATCH_BOOK_FAILED', durationMs: Date.now() - startedAt } })
      throw error
    }
  }

  const refreshMetadata = async ({ bookId, url, metadata = {} } = {}) => {
    assertWritable()
    const operationId = randomUUID()
    const startedAt = Date.now()
    writeLog('info', 'metadata.refresh.start', '开始刷新书籍元数据', { operationId, details: { bookId: String(bookId) } })
    try {
      const previous = await Manga.findByPk(bookId, { attributes: MANGA_SCAN_ATTRIBUTES, raw: true })
      if (!previous) throw new Error('BOOK_NOT_FOUND')
      const sourceKey = extractMetadataSourceKey(url)
      if (!sourceKey) throw Object.assign(new Error('INVALID_METADATA_SOURCE_URL'), { code: 'INVALID_METADATA_SOURCE_URL' })
      const sourceValues = pickPatch(metadata, new Set(['title', 'title_jpn', 'tags', 'filecount', 'posted', 'filesize', 'category', 'rating']))
      await getMetadata().upsert({ sourceKey, ...sourceValues, url })
      const mangaValues = { metadataKey: sourceKey, url, status: 'tagged' }
      if (Object.hasOwn(metadata, 'rating')) mangaValues.rating = metadata.rating
      await Manga.update(mangaValues, { where: { id: bookId } })
      books.invalidateTagCatalog()
      const book = await books.getEffectiveBookById(bookId)
      await onBookChanged({ bookId, book })
      writeLog('info', 'metadata.refresh.finish', '书籍元数据刷新完成', { operationId, details: { durationMs: Date.now() - startedAt } })
      return book
    } catch (error) {
      writeLog('warn', 'metadata.refresh.failed', '书籍元数据刷新失败', { operationId, details: { errorCode: error.code || 'METADATA_REFRESH_FAILED', durationMs: Date.now() - startedAt } })
      throw error
    }
  }
  const patch = async () => {
    const list = await Manga.findAll({ attributes: ['id'], raw: true })
    const operationId = randomUUID()
    const startedAt = Date.now()
    const total = list.length
    let stopRequested = false
    taskRegistry?.begin({ operationId, module: 'library', task: 'patch-local-metadata', phase: 'patch', total, onCancel: () => { stopRequested = true } })
    writeLog('info', 'patch.start', '开始批量修复书籍', { operationId, taskType: 'patch-local-metadata', progress: { phase: 'patch', total }, details: { total } })
    let complete = 0
    let failed = 0
    let lastProgressStep = 0
    let taskFinished = false
    try {
      for (const book of list) {
        if (stopRequested) break
        try { await patchBook(book.id) } catch (error) { failed += 1 }
        complete += 1
        onProgress({ phase: 'patch', completed: complete, total: list.length })
        taskRegistry?.progress(operationId, { phase: 'patch', completed: complete, total, current: String(book.id) })
        const progressStep = total ? Math.floor((complete * 10) / total) : 0
        if (complete === total || complete % 500 === 0 || progressStep > lastProgressStep) {
          lastProgressStep = progressStep
          writeLog('info', 'patch.progress', '批量修复书籍', { operationId, taskType: 'patch-local-metadata', progress: { phase: 'patch', completed: complete, total, current: String(book.id) }, details: { completed: complete, total } })
        }
      }
      taskRegistry?.progress(operationId, { cancellable: false })
      await onLibraryChanged({ reason: 'metadata-patched' })
      const result = books.getEffectiveBooks()
      const durationMs = Date.now() - startedAt
      const status = stopRequested ? 'cancelled' : 'completed'
      const eventName = stopRequested ? 'patch.cancelled' : 'patch.finish'
      const message = stopRequested ? '批量修复已停止' : '批量修复完成'
      writeLog(stopRequested ? 'warn' : 'info', eventName, message, { operationId, taskType: 'patch-local-metadata', progress: { phase: stopRequested ? 'cancelled' : 'completed', completed: complete, total }, details: { completed: complete, total, failed, durationMs } })
      taskFinished = true
      taskRegistry?.finish(operationId, { status, phase: stopRequested ? 'cancelled' : 'completed', completed: complete, total, current: null, failed, durationMs })
      return result
    } catch (error) {
      writeLog('error', 'patch.failed', '批量修复失败', { operationId, taskType: 'patch-local-metadata', details: { errorCode: error.code || 'LIBRARY_PATCH_FAILED', durationMs: Date.now() - startedAt } })
      if (taskRegistry && !taskFinished) taskRegistry.finish(operationId, { status: 'failed', completed: complete, total, failed, durationMs: Date.now() - startedAt })
      throw error
    }
  }
  const reader = async ({ bookId, ownerId = 'web' } = {}) => {
    const operationId = randomUUID()
    const startedAt = Date.now()
    writeLog('info', 'open.start', '开始打开阅读器', { operationId, details: { bookId: String(bookId) } }, 'reader')
    try {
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
      writeLog('info', 'open.finish', '阅读器已打开', { operationId, details: { count: images.length, durationMs: Date.now() - startedAt } }, 'reader')
      return { bookId: book.id, images, thumbnails }
    } catch (error) {
      writeLog('error', 'open.failed', '阅读器打开失败', { operationId, details: { errorCode: error.code || 'READER_OPEN_FAILED', durationMs: Date.now() - startedAt } }, 'reader')
      throw error
    }
  }
  const releaseReader = async ({ ownerId = 'web' } = {}) => {
    const session = readerSessions.get(ownerId)
    if (!session) return true
    const operationId = randomUUID()
    writeLog('info', 'release.start', '开始关闭阅读器', { operationId }, 'reader')
    readerSessions.delete(ownerId)
    try {
      await fs.promises.rm(session.tempPath, { recursive: true, force: true })
      writeLog('info', 'release.finish', '阅读器已关闭', { operationId }, 'reader')
    } catch (error) {
      writeLog('error', 'release.failed', '阅读器关闭失败', { operationId, details: { errorCode: error.code || 'READER_RELEASE_FAILED' } }, 'reader')
      throw error
    }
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
  const readEhviewerData = async value => {
    const filepath = assertLibraryPath(String(value || ''))
    const stat = await fs.promises.stat(filepath)
    if (stat.isDirectory()) {
      try { return await readEhviewerFile(path.join(filepath, '.ehviewer')) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    }
    if (/\.zip$/i.test(filepath)) return getEhviewerDataFromZip(filepath)
    return getEhviewerDataFromArchive(filepath, paths.tempPath, { sevenZipPath: paths.sevenZipPath })
  }
  const operation = async (name, args = []) => {
    if (name === 'get-folder-tree') return getFolderTree(args[0])
    if (name === 'get-book-records') return books.getBookRecordsById(args[0])
    if (name === 'delete-image') return coordinator.runMutation('delete-image', () => {
      assertWritable()
      return deleteImageFromBook(args[0], assertLibraryPath(args[1]), args[2], { sevenZipPath: paths.sevenZipPath })
    })
    if (name === 'force-gene-book-list') return coordinator.runMutation('rebuild-library', rebuild)
    if (name === 'patch-local-metadata') return coordinator.runMutation('patch-local-metadata', patch)
    if (name === 'patch-local-metadata-by-book') return coordinator.runMutation(name, () => patchBook(args[0]?.id))
    if (name === 'refresh-metadata') return coordinator.runMutation(name, () => refreshMetadata(args[0]))
    if (name === 'get-ehviewer-data') {
      return readEhviewerData(args[0])
    }
    if (name === 'nhentai-search') return metadata.searchNhentai(args[0] || {})
    if (name === 'nhentai-metadata') return metadata.nhentaiMetadata(args[0] || {})
    if (name === 'nhentai-comments') return metadata.nhentaiComments(args[0] || {})
    if (name === 'metadata-refresh-batch') return metadata.refreshBatch(args[0] || [], {
      operationId: args[1]?.operationId, gap: args[1]?.gap,
      getEhviewerData: request => readEhviewerData(request.filepath)
    })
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
      setPathContext()
      const identity = pathFields(filepath)
      const allBooks = await Manga.findAll({ attributes: ['id', 'hash', 'relativePath', 'libraryKey'], raw: true })
      const deletedBooks = allBooks.filter(book => (book.libraryKey || runtime.libraryKey || 'default') === identity.libraryKey &&
        book.relativePath === identity.relativePath)
      await removePath(filepath, { recursive: true, force: false })
      for (const book of deletedBooks) await Manga.destroy({ where: { id: book.id } })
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
      const identity = pathFields(source)
      const allBooks = await Manga.findAll({ attributes: ['id', 'relativePath', 'libraryKey'], raw: true })
      const movedBooks = allBooks.filter(book => (book.libraryKey || runtime.libraryKey || 'default') === identity.libraryKey &&
        book.relativePath === identity.relativePath)
      for (const book of movedBooks) await Manga.update({ ...pathFields(target) }, { where: { id: book.id } })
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
