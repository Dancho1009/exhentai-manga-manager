const fs = require('fs')
const path = require('node:path')
const { createHash } = require('crypto')
const sharp = require('sharp')
const { getFolderlist, solveBookTypeFolder, getImageListFromFolder, deleteImageFromFolder } = require('./folder.js')
const { getArchivelist, solveBookTypeArchive, getImageListFromArchive, deleteImageFromArchive } = require('./archive.js')
const { getZipFilelist, solveBookTypeZip } = require('./zip.js')

const getBookFilelist = async (library) => {
  const folderList = await getFolderlist(library)
  const archiveList = await getArchivelist(library)
  const zipList = await getZipFilelist(library)
  return [
    ...folderList.map(filepath => ({ filepath, type: 'folder' })),
    ...archiveList.map(filepath => ({ filepath, type: 'archive' })),
    ...zipList.map(filepath => ({ filepath, type: 'zip' })),
  ]
}

const geneCover = async (filepath, type, options = {}) => {
  const defaults = options.tempPath && options.coverPath ? null : require('../modules/init_folder_setting.js')
  const tempPath = options.tempPath || defaults.TEMP_PATH
  const coverPathRoot = options.coverPath || defaults.COVER_PATH
  let targetFilePath, coverPath, tempCoverPath, pageCount, bundleSize, mtime
  switch (type) {
    case 'folder':
      ;({ targetFilePath, coverPath, tempCoverPath, pageCount, bundleSize, mtime } = await solveBookTypeFolder(filepath, tempPath, coverPathRoot))
      break
    case 'zip':
      try {
;({ targetFilePath, coverPath, tempCoverPath, pageCount, bundleSize, mtime } = await solveBookTypeArchive(filepath, tempPath, coverPathRoot, options))
      } catch (e) {
        console.warn(`7z cover extraction failed for ${filepath}; retrying with adm-zip: ${e?.message || e}`)
        ;({ targetFilePath, coverPath, tempCoverPath, pageCount, bundleSize, mtime } = await solveBookTypeZip(filepath, tempPath, coverPathRoot))
      }
      break
    case 'archive':
;({ targetFilePath, coverPath, tempCoverPath, pageCount, bundleSize, mtime } = await solveBookTypeArchive(filepath, tempPath, coverPathRoot, options))
      break
  }

  const coverBuffer = await fs.promises.readFile(tempCoverPath)
  const coverHash = createHash('sha1').update(coverBuffer).digest('hex')
  await sharp(coverBuffer, { failOnError: false })
    .resize(500, 707, {
      fit: 'contain',
      background: '#303133'
    })
    .toFile(coverPath)
  const targetHash = createHash('sha1')
    .update(await fs.promises.readFile(targetFilePath))
    .digest('hex')
  return { targetFilePath, targetHash, coverPath, pageCount, bundleSize, mtime, coverHash }
}

const getImageListByBook = async (filepath, type, viewerPath, options = {}) => {
  viewerPath ||= require('../modules/init_folder_setting.js').VIEWER_PATH
  switch (type) {
    case 'folder':
      return await getImageListFromFolder(filepath, viewerPath)
    case 'zip':
    case 'archive':
      return await getImageListFromArchive(filepath, viewerPath, options)
    default:
      return await getImageListFromArchive(filepath, viewerPath, options)
  }
}

const deleteImageFromBook = async (filename, filepath, type, options = {}) => {
  switch (type) {
    case 'folder':
      return await deleteImageFromFolder(filename, filepath, options)
    case 'zip':
    case 'archive':
      return await deleteImageFromArchive(filename, filepath, options)
    default:
      return await deleteImageFromArchive(filename, filepath, options)
  }
}

module.exports = {
  getBookFilelist,
  geneCover,
  getImageListByBook,
  deleteImageFromBook
}
