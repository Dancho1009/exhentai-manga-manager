const { safeSend } = require('./electron_window_messenger.js')
const { parseTags } = require('./audit/utils.js')

const MAX_BOOK_ID_LENGTH = 128
const MAX_NAVIGATION_ITEMS = 20000
const MANGA_READ_ATTRIBUTES = ['id', 'metadataKey', 'hash', 'filepath', 'relativePath', 'libraryKey', 'type', 'pageCount', 'bundleSize', 'mtime', 'coverPath', 'coverHash', 'status', 'date', 'rating', 'url', 'mark', 'hiddenBook', 'readCount', 'exist', 'createdAt', 'updatedAt']
const METADATA_READ_ATTRIBUTES = ['sourceKey', 'title', 'title_jpn', 'tags', 'filecount', 'posted', 'filesize', 'category', 'url', 'rating']

const normalizeBookId = value => {
  const bookId = String(value || '').trim()
  if (!bookId || bookId.length > MAX_BOOK_ID_LENGTH) return null
  return bookId
}

const normalizeBookDetailContext = request => {
  const bookId = normalizeBookId(request?.bookId)
  if (!bookId) throw new Error('INVALID_BOOK_ID')

  const navigationIds = []
  const seen = new Set()
  for (const value of Array.isArray(request?.navigationIds) ? request.navigationIds : []) {
    const id = normalizeBookId(value)
    if (!id || seen.has(id)) continue
    seen.add(id)
    navigationIds.push(id)
    if (navigationIds.length >= MAX_NAVIGATION_ITEMS) break
  }
  if (!seen.has(bookId)) {
    if (navigationIds.length >= MAX_NAVIGATION_ITEMS) navigationIds.pop()
    navigationIds.unshift(bookId)
  }

  return { bookId, navigationIds }
}

const createBookDetailWindowRegistry = ({ isWindowAvailable = win => Boolean(win && !win.isDestroyed?.()) } = {}) => {
  const entries = new Map()

  const prune = () => {
    for (const [windowId, entry] of entries) {
      if (!isWindowAvailable(entry.window)) entries.delete(windowId)
    }
  }

  const getWindowId = win => Number.isInteger(win?.id) ? win.id : null

  const register = (win, context) => {
    const windowId = getWindowId(win)
    if (windowId === null) throw new Error('INVALID_BOOK_DETAIL_WINDOW')
    const entry = { window: win, context }
    entries.set(windowId, entry)
    return entry
  }

  const unregister = win => {
    const windowId = getWindowId(win)
    if (windowId === null) return false
    return entries.delete(windowId)
  }

  const getByWindow = win => {
    prune()
    const windowId = getWindowId(win)
    return windowId === null ? null : entries.get(windowId) || null
  }

  const getBySender = sender => {
    prune()
    for (const entry of entries.values()) {
      if (entry.window.webContents === sender) return entry
    }
    return null
  }

  const findByBookId = bookId => {
    prune()
    const normalizedBookId = normalizeBookId(bookId)
    if (!normalizedBookId) return null
    for (const entry of entries.values()) {
      if (entry.context?.bookId === normalizedBookId) return entry
    }
    return null
  }

  const updateContextBySender = (sender, context) => {
    const entry = getBySender(sender)
    if (!entry) return null
    entry.context = context
    return entry
  }

  const forEachWindow = callback => {
    prune()
    for (const entry of entries.values()) callback(entry.window, entry)
  }

  const broadcast = (channel, payload, { excludeSender = null } = {}) => {
    forEachWindow(win => {
      if (win.webContents !== excludeSender) safeSend(win, channel, payload)
    })
  }

  const destroyAll = () => {
    forEachWindow(win => win.destroy())
    entries.clear()
  }

  return {
    get size() {
      prune()
      return entries.size
    },
    register,
    unregister,
    getByWindow,
    getBySender,
    findByBookId,
    updateContextBySender,
    forEachWindow,
    broadcast,
    destroyAll
  }
}

const mergeEffectiveBook = ({ manga, metadata }) => {
  if (!manga) return null
  const localRating = manga.rating !== null && manga.rating !== undefined ? manga.rating : null
  const result = {
    ...manga,
    title: null,
    title_jpn: null,
    tags: {},
    filecount: null,
    posted: null,
    filesize: null,
    category: null,
    url: manga.url || null,
    rating: localRating,
    status: manga.status || 'non-tag',
    mark: Boolean(manga.mark),
    hiddenBook: Boolean(manga.hiddenBook),
    readCount: Number(manga.readCount || 0)
  }
  if (!metadata) return result
  result.title = metadata.title ?? null
  result.title_jpn = metadata.title_jpn ?? null
  result.tags = parseTags(metadata.tags)
  result.filecount = metadata.filecount ?? null
  result.posted = metadata.posted ?? null
  result.filesize = metadata.filesize ?? null
  result.category = metadata.category ?? null
  result.rating = localRating !== null ? localRating : (metadata.rating ?? null)
  return result
}

const appendTags = (catalog, tags) => {
  const parsedTags = parseTags(tags)
  if (!parsedTags || typeof parsedTags !== 'object' || Array.isArray(parsedTags)) return
  for (const [namespace, values] of Object.entries(parsedTags)) {
    if (!Array.isArray(values)) continue
    if (!catalog.has(namespace)) catalog.set(namespace, new Set())
    const target = catalog.get(namespace)
    for (const value of values) {
      const tag = String(value || '').trim()
      if (tag) target.add(tag)
    }
  }
}

const toPlainRow = row => {
  const value = row?.toJSON ? row.toJSON() : { ...row }
  return { ...value, tags: parseTags(value.tags) }
}

const matchesBookSearch = (book, request = {}) => {
  if (request.readCount !== undefined) {
    return Number(book?.readCount || 0) === Number(request.readCount)
  }
  if (request.pageDiff) {
    return Number.isInteger(book?.filecount) &&
      Number.isInteger(book?.pageCount) &&
      Math.abs(book.filecount - book.pageCount) > 5
  }

  const rawTag = String(request.tag || '').trim()
  const namespace = String(request.cat || '').trim()
  if (!rawTag) return false

  if (!namespace && rawTag.startsWith('cat:')) {
    return String(book?.category || '') === rawTag.slice(4)
  }
  if (!namespace && ['non-tag', 'tagged', 'tag-failed'].includes(rawTag)) {
    return book?.status === rawTag
  }
  if (namespace) {
    return Array.isArray(book?.tags?.[namespace]) && book.tags[namespace].includes(rawTag)
  }
  return Object.values(book?.tags || {}).some(values => Array.isArray(values) && values.includes(rawTag))
}

const createBookDetailService = ({ Manga, getMetadata } = {}) => {
  let tagCatalogCache = null

  const getEffectiveBooks = async () => {
    const Metadata = getMetadata()
    const [mangaRows, metadataRows] = await Promise.all([
      Manga.findAll({ attributes: MANGA_READ_ATTRIBUTES, raw: true }),
      Metadata.findAll({ attributes: METADATA_READ_ATTRIBUTES, raw: true })
    ])
    const mangas = mangaRows.map(toPlainRow)
    const metadataMap = new Map(metadataRows.map(row => {
      const metadata = toPlainRow(row)
      return [metadata.sourceKey, metadata]
    }))
    return mangas.map(manga => mergeEffectiveBook({ manga, metadata: manga.metadataKey ? metadataMap.get(manga.metadataKey) : null }))
  }

  const getEffectiveBookById = async value => {
    const bookId = normalizeBookId(value)
    if (!bookId) return null
    const mangaModel = await Manga.findByPk(bookId, { attributes: MANGA_READ_ATTRIBUTES, raw: true })
    if (!mangaModel) return null

    const manga = mangaModel.toJSON ? mangaModel.toJSON() : { ...mangaModel }
    const Metadata = getMetadata()
    const metadataModel = manga.metadataKey ? await Metadata.findByPk(manga.metadataKey, { attributes: METADATA_READ_ATTRIBUTES }) : null
    const metadata = metadataModel?.toJSON ? metadataModel.toJSON() : metadataModel
    return mergeEffectiveBook({ manga, metadata })
  }

  const getBookRecordsById = async value => {
    const bookId = normalizeBookId(value)
    if (!bookId) return null

    const manga = await Manga.findByPk(bookId, { raw: true })
    if (!manga) return null

    const metadata = manga.metadataKey
      ? await getMetadata().findByPk(manga.metadataKey, { raw: true })
      : null
    return { manga, metadata }
  }

  const getTagCatalog = async ({ force = false } = {}) => {
    if (tagCatalogCache && !force) return tagCatalogCache
    const catalog = new Map()
    for (const book of await getEffectiveBooks()) appendTags(catalog, book.tags)
    tagCatalogCache = Object.fromEntries(
      [...catalog.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([namespace, values]) => [namespace, [...values].sort((a, b) => a.localeCompare(b))])
    )
    return tagCatalogCache
  }

  const invalidateTagCatalog = () => {
    tagCatalogCache = null
  }

  const searchEffectiveBooks = async request => {
    const books = await getEffectiveBooks()
    return books.filter(book => matchesBookSearch(book, request))
  }

  return { getEffectiveBookById, getEffectiveBooks, getBookRecordsById, getTagCatalog, searchEffectiveBooks, invalidateTagCatalog }
}

module.exports = {
  MAX_NAVIGATION_ITEMS,
  normalizeBookId,
  normalizeBookDetailContext,
  createBookDetailWindowRegistry,
  mergeEffectiveBook,
  matchesBookSearch,
  createBookDetailService
}
