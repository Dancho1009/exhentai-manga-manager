const fs = require('fs')
const path = require('path')
const sqlite3 = require('sqlite3')
const { open } = require('sqlite')
const { performance } = require('perf_hooks')
const { mapWithConcurrency } = require('./worker_runtime.js')
const { relativeLibraryPath } = require('../runtime/app_runtime.js')
const { hydrateMangaPathFields } = require('../database.js')
const { mergeEffectiveBook } = require('../book_detail.js')
const {
  IMAGE_EXTENSIONS,
  ARCHIVE_EXTENSIONS,
  normalizePath,
  parseTags
} = require('./utils.js')

const FILE_STAT_CONCURRENCY = 8
const MANGA_SNAPSHOT_ATTRIBUTES = ['id', 'metadataKey', 'hash', 'filepath', 'relativePath', 'libraryKey', 'type', 'pageCount', 'bundleSize', 'mtime', 'coverPath', 'coverHash', 'status', 'date', 'rating', 'url', 'mark', 'hiddenBook', 'readCount', 'exist', 'createdAt', 'updatedAt']
const METADATA_SNAPSHOT_ATTRIBUTES = ['sourceKey', 'title', 'status', 'rating', 'tags', 'title_jpn', 'filecount', 'posted', 'filesize', 'category', 'url', 'mark', 'createdAt', 'updatedAt']

const openReadonly = filename => open({
  filename,
  driver: sqlite3.Database,
  mode: sqlite3.OPEN_READONLY
})

const statFolder = async folderpath => {
  const dirents = await fs.promises.readdir(folderpath, { withFileTypes: true })
  let size = 0
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue
    size += (await fs.promises.stat(path.join(folderpath, dirent.name))).size
  }
  const stat = await fs.promises.stat(folderpath)
  return { size, mtimeMs: stat.mtimeMs, mtime: stat.mtime.toISOString() }
}

const walkLibrary = async (library, onProgress, isCancelled) => {
  await fs.promises.access(library, fs.constants.R_OK)
  const archives = []
  const imageFolders = new Map()
  const stack = [library]
  let visitedDirectories = 0

  while (stack.length > 0) {
    if (isCancelled()) throw new Error('AUDIT_CANCELLED')
    const current = stack.pop()
    const dirents = await fs.promises.readdir(current, { withFileTypes: true })
    visitedDirectories += 1
    let hasDirectImage = false
    for (const dirent of dirents) {
      // Match the normal library scan's glob default (dot: false).
      if (dirent.name.startsWith('.')) continue
      const filepath = path.join(current, dirent.name)
      if (dirent.isDirectory()) {
        stack.push(filepath)
      } else if (dirent.isFile()) {
        const extension = path.extname(dirent.name).toLowerCase()
        if (ARCHIVE_EXTENSIONS.has(extension)) archives.push({ filepath, type: ['.zip', '.cbz'].includes(extension) ? 'zip' : 'archive' })
        if (IMAGE_EXTENSIONS.has(extension)) hasDirectImage = true
      }
    }
    if (hasDirectImage) imageFolders.set(normalizePath(current), { filepath: current, type: 'folder' })
    if (visitedDirectories % 25 === 0) {
      onProgress('enumerating-library', visitedDirectories, null, {
        title: path.basename(current),
        filepath: current
      })
    }
  }

  return [...archives, ...imageFolders.values()]
}

const loadDatabaseSnapshot = async (databasePath, metadataPath, pathContext = {}) => {
  const database = await openReadonly(databasePath)
  let metadata
  try {
    metadata = await openReadonly(metadataPath)
    const databaseIntegrity = await database.get('PRAGMA quick_check')
    const metadataIntegrity = await metadata.get('PRAGMA quick_check')
    const books = await database.all(`SELECT ${MANGA_SNAPSHOT_ATTRIBUTES.join(', ')} FROM Mangas`)
    const metadataRows = await metadata.all(`SELECT ${METADATA_SNAPSHOT_ATTRIBUTES.join(', ')} FROM Metadata`)
    return {
      databaseIntegrity: Object.values(databaseIntegrity || {})[0],
      metadataIntegrity: Object.values(metadataIntegrity || {})[0],
      books: books.map(book => hydrateMangaPathFields({ ...book }, pathContext)),
      metadataRows: metadataRows.map(row => ({ ...row, tags: parseTags(row.tags) }))
    }
  } finally {
    await Promise.allSettled([database.close(), metadata?.close()].filter(Boolean))
  }
}

const buildSnapshot = async ({ library, libraryKey = 'default', storePath, databasePath, metadataPath, excludeFile, onProgress, isCancelled, onTiming = () => {} }) => {
  const snapshotStarted = performance.now()
  const snapshotResults = await Promise.allSettled([
    walkLibrary(library, onProgress, isCancelled).then(result => {
      onTiming('libraryEnumerationMs', performance.now() - snapshotStarted)
      return result
    }),
    loadDatabaseSnapshot(databasePath, metadataPath, { libraryRoot: library, storePath, libraryKey }).then(result => {
      onTiming('databaseReadMs', performance.now() - snapshotStarted)
      return result
    })
  ])
  const failedSnapshot = snapshotResults.find(result => result.status === 'rejected')
  if (failedSnapshot) throw failedSnapshot.reason
  let [libraryItems, databaseSnapshot] = snapshotResults.map(result => result.value)
  if (excludeFile) {
    try {
      const excludePattern = new RegExp(excludeFile)
      libraryItems = libraryItems.filter(item => !excludePattern.test(item.filepath))
    } catch {}
  }
  if (databaseSnapshot.databaseIntegrity !== 'ok' || databaseSnapshot.metadataIntegrity !== 'ok') {
    throw new Error(`SQLite quick_check failed: database=${databaseSnapshot.databaseIntegrity}, metadata=${databaseSnapshot.metadataIntegrity}`)
  }

  const statStarted = performance.now()
  let completed = 0
  const actualItems = await mapWithConcurrency(libraryItems, FILE_STAT_CONCURRENCY, async item => {
    const stat = item.type === 'folder'
      ? await statFolder(item.filepath)
      : await fs.promises.stat(item.filepath).then(value => ({ size: value.size, mtimeMs: value.mtimeMs, mtime: value.mtime.toISOString() }))
    completed += 1
    if (completed % 50 === 0 || completed === libraryItems.length) {
      onProgress('snapshot-files', completed, libraryItems.length, {
        title: path.basename(item.filepath),
        filepath: item.filepath
      })
    }
    return { ...item, ...stat, relativePath: relativeLibraryPath(item.filepath, library), libraryKey }
  }, isCancelled)
  onTiming('fileStatsMs', performance.now() - statStarted)

  const metadataBySourceKey = new Map(databaseSnapshot.metadataRows.map(row => [row.sourceKey, row]))
  const books = databaseSnapshot.books.map(raw => ({
    raw,
    effective: mergeEffectiveBook({
      manga: raw,
      metadata: raw.metadataKey ? metadataBySourceKey.get(raw.metadataKey) : null
    })
  }))
  onTiming('snapshotMs', performance.now() - snapshotStarted)
  return {
    createdAt: new Date().toISOString(),
    library,
    databasePath,
    metadataPath,
    actualItems,
    metadataRows: databaseSnapshot.metadataRows,
    books
  }
}

module.exports = { buildSnapshot, loadDatabaseSnapshot }
