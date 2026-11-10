const fs = require('fs')
const path = require('path')
const { createHash } = require('crypto')
const AdmZip = require('adm-zip')
const { nanoid } = require('nanoid')
const { readEhviewerBuffer } = require('../../fileLoader/ehviewer.js')
const { readNhentaiMetaId } = require('../../fileLoader/zip.js')
const { hashFile } = require('./utils.js')

const ZIP_EXTENSIONS = new Set(['.zip', '.cbz'])

const normalizeEntryPath = value => String(value || '').replace(/\\/g, '/').replace(/^\.\/+/, '')

const normalizeEhviewerIdentity = (identity = {}) => {
  const { gid, token } = identity || {}
  const normalizedGid = String(gid || '').trim()
  const normalizedToken = String(token || '').trim().toLowerCase()
  if (!/^[1-9]\d*$/.test(normalizedGid) || !/^[0-9a-f]{10}$/.test(normalizedToken)) return null
  return { gid: normalizedGid, token: normalizedToken }
}

const buildEhviewerVersion2Buffer = ({ gid, token, pages } = {}) => {
  const identity = normalizeEhviewerIdentity({ gid, token })
  const normalizedPages = Number(pages)
  if (!identity || !Number.isSafeInteger(normalizedPages) || normalizedPages <= 0) {
    throw new Error('EHVIEWER_RECOVERY_METADATA_INVALID')
  }
  return Buffer.from(`VERSION2\n00000000\n${identity.gid}\n${identity.token}\n1\n-1\n-1\n${normalizedPages}\n`, 'utf8')
}

const buildNhentaiMetaJsonBuffer = ({ id } = {}) => {
  const numericId = Number(id)
  if (!/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(numericId)) throw new Error('NHENTAI_META_ID_INVALID')
  return Buffer.from(JSON.stringify({ id: numericId }, null, 2) + '\n', 'utf8')
}

const getEhviewerRepairSupport = ({ filepath, type, bookType } = {}) => {
  const normalizedType = bookType || type
  if (normalizedType === 'folder') return { supported: true, format: 'folder' }
  const extension = path.extname(filepath || '').toLowerCase()
  if (ZIP_EXTENSIONS.has(extension)) return { supported: true, format: extension.slice(1) }
  return { supported: false, format: extension.slice(1) || normalizedType || 'unknown', reason: 'EHVIEWER_REPAIR_ARCHIVE_UNSUPPORTED' }
}

const digestBuffer = buffer => createHash('sha256').update(buffer).digest('hex')

const snapshotZipEntries = zip => zip.getEntries()
  .filter(entry => !entry.isDirectory)
  .map(entry => {
    const buffer = entry.getData()
    return {
      path: normalizeEntryPath(entry.entryName),
      size: buffer.length,
      sha256: digestBuffer(buffer)
    }
  })
  .sort((left, right) => left.path.localeCompare(right.path))

const assertOtherZipEntriesUnchanged = (before, after, targetPath) => {
  const withoutTarget = entries => entries.filter(entry => entry.path !== targetPath)
  if (JSON.stringify(withoutTarget(before)) !== JSON.stringify(withoutTarget(after))) {
    throw new Error('EHVIEWER_REPAIR_ARCHIVE_CONTENT_CHANGED')
  }
  const targetEntries = after.filter(entry => entry.path === targetPath)
  if (targetEntries.length !== 1) throw new Error('EHVIEWER_REPAIR_TARGET_COUNT_CHANGED')
}

const assertIdentityMatches = (actual, expected) => {
  const normalized = normalizeEhviewerIdentity(actual)
  if (!normalized || normalized.gid !== expected.gid || normalized.token !== expected.token) {
    throw new Error('EHVIEWER_REPAIR_VERIFY_FAILED')
  }
}

const resolveFolderEntryPath = (folderpath, entryPath, filename) => {
  const normalized = normalizeEntryPath(entryPath || filename)
  if (path.posix.basename(normalized) !== filename) throw new Error('EHVIEWER_REPAIR_TARGET_INVALID')
  const target = path.resolve(folderpath, ...normalized.split('/'))
  const relative = path.relative(path.resolve(folderpath), target)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    if (normalized !== filename) throw new Error('EHVIEWER_REPAIR_TARGET_INVALID')
  }
  return target
}

const copyAndVerifyBackup = async (source, destination) => {
  await fs.promises.mkdir(path.dirname(destination), { recursive: true })
  await fs.promises.copyFile(source, destination)
  const [sourceHash, backupHash] = await Promise.all([hashFile(source), hashFile(destination)])
  if (sourceHash !== backupHash) throw new Error('EHVIEWER_REPAIR_BACKUP_HASH_MISMATCH')
  return sourceHash
}

const getFolderSnapshot = async (folderpath, ignoredPaths = new Set()) => {
  const dirents = await fs.promises.readdir(folderpath, { withFileTypes: true })
  let size = 0
  for (const dirent of dirents) {
    const filepath = path.join(folderpath, dirent.name)
    if (dirent.isFile() && !ignoredPaths.has(path.resolve(filepath))) size += (await fs.promises.stat(filepath)).size
  }
  const stat = await fs.promises.stat(folderpath)
  return { bundleSize: size, mtime: stat.mtime.toISOString(), mtimeMs: stat.mtimeMs }
}

const getBookFileSnapshot = async ({ filepath, type, bookType }) => {
  if ((bookType || type) === 'folder') return await getFolderSnapshot(filepath)
  const stat = await fs.promises.stat(filepath)
  return { bundleSize: stat.size, mtime: stat.mtime.toISOString(), mtimeMs: stat.mtimeMs }
}

const prepareZipRepair = async ({ filepath, entryPath, content, backupPath, filename, creating, verifyBuffer }) => {
  const sourceZip = new AdmZip(filepath)
  const before = snapshotZipEntries(sourceZip)
  const normalizedEntryPath = normalizeEntryPath(entryPath)
  const matchingEntries = sourceZip.getEntries().filter(entry => !entry.isDirectory && normalizeEntryPath(entry.entryName) === normalizedEntryPath)
  const markerEntries = filename === '.ehviewer'
    ? sourceZip.getEntries().filter(entry => !entry.isDirectory && path.posix.basename(normalizeEntryPath(entry.entryName)) === filename)
    : matchingEntries
  if (path.posix.basename(normalizedEntryPath) !== filename || (creating && normalizedEntryPath !== filename)) {
    throw new Error('EHVIEWER_REPAIR_TARGET_INVALID')
  }
  if (creating && markerEntries.length > 0) {
    throw new Error('EHVIEWER_REPAIR_TARGET_EXISTS')
  }
  if (!creating && matchingEntries.length !== 1) {
    throw new Error(creating ? 'EHVIEWER_REPAIR_TARGET_EXISTS' : 'EHVIEWER_REPAIR_TARGET_NOT_UNIQUE')
  }

  const originalHash = await copyAndVerifyBackup(filepath, backupPath)
  const preparedPath = path.join(path.dirname(filepath), `.${path.basename(filepath)}.audit-${nanoid(10)}.tmp${path.extname(filepath)}`)
  try {
    if (creating) sourceZip.addFile(normalizedEntryPath, content)
    else sourceZip.updateFile(matchingEntries[0].entryName, content)
    sourceZip.writeZip(preparedPath)
    const verifiedZip = new AdmZip(preparedPath)
    const after = snapshotZipEntries(verifiedZip)
    assertOtherZipEntriesUnchanged(before, after, normalizedEntryPath)
    const repairedEntry = verifiedZip.getEntries().find(entry => !entry.isDirectory && normalizeEntryPath(entry.entryName) === normalizedEntryPath)
    verifyBuffer(repairedEntry.getData())
  } catch (error) {
    await fs.promises.rm(preparedPath, { force: true }).catch(() => {})
    throw error
  }

  return { preparedPath, targetPath: filepath, originalHash, targetExists: true }
}

const prepareFolderRepair = async ({ filepath, entryPath, content, backupPath, filename, creating, verifyBuffer }) => {
  const targetPath = resolveFolderEntryPath(filepath, entryPath, filename)
  if (creating && normalizeEntryPath(entryPath || filename) !== filename) {
    throw new Error('EHVIEWER_REPAIR_TARGET_INVALID')
  }
  const targetExists = fs.existsSync(targetPath)
  if (creating && targetExists) throw new Error('EHVIEWER_REPAIR_TARGET_EXISTS')
  if (!creating && !targetExists) throw new Error('EHVIEWER_REPAIR_TARGET_NOT_FOUND')
  const originalHash = targetExists ? await copyAndVerifyBackup(targetPath, backupPath) : null
  const preparedPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.audit-${nanoid(10)}.tmp`)
  try {
    await fs.promises.writeFile(preparedPath, content)
    verifyBuffer(await fs.promises.readFile(preparedPath))
  } catch (error) {
    await fs.promises.rm(preparedPath, { force: true }).catch(() => {})
    throw error
  }
  return { preparedPath, targetPath, originalHash, targetExists }
}

const prepareSourceFileRepair = async ({ action, backupDir, filename, content, identity, creating, verifyBuffer }) => {
  const support = getEhviewerRepairSupport(action)
  if (!support.supported) throw new Error(support.reason)
  const backupRoot = path.join(backupDir, filename === '.ehviewer' ? 'ehviewer-sources' : 'nhentai-meta-sources', String(action.bookId || nanoid(8)))
  const sourceName = action.bookType === 'folder' ? `${filename}.original` : path.basename(action.filepath)
  const backupPath = creating && action.bookType === 'folder' ? null : path.join(backupRoot, sourceName)
  const options = { filepath: action.filepath, entryPath: action.entryPath, content, backupPath, filename, creating, verifyBuffer }
  const prepared = action.bookType === 'folder'
    ? await prepareFolderRepair(options)
    : await prepareZipRepair(options)
  const rollbackPath = prepared.targetExists ? `${prepared.targetPath}.audit-rollback-${nanoid(10)}` : null
  let applied = false

  return {
    ...prepared,
    backupPath,
    identity,
    async apply() {
      if (applied) return
      if (prepared.targetExists && await hashFile(prepared.targetPath) !== prepared.originalHash) throw new Error('APPROVAL_STALE_FILE_HASH')
      if (prepared.targetExists) await fs.promises.rename(prepared.targetPath, rollbackPath)
      try {
        await fs.promises.rename(prepared.preparedPath, prepared.targetPath)
        if (action.bookType === 'folder') {
          verifyBuffer(await fs.promises.readFile(prepared.targetPath))
        } else {
          const zip = new AdmZip(prepared.targetPath)
          const entry = zip.getEntries().find(value => !value.isDirectory && normalizeEntryPath(value.entryName) === normalizeEntryPath(action.entryPath))
          verifyBuffer(entry ? entry.getData() : null)
        }
        applied = true
      } catch (error) {
        await fs.promises.rm(prepared.targetPath, { force: true }).catch(() => {})
        if (prepared.targetExists) await fs.promises.rename(rollbackPath, prepared.targetPath).catch(() => {})
        throw error
      }
    },
    async rollback() {
      if (applied) {
        await fs.promises.rm(prepared.targetPath, { force: true }).catch(() => {})
        if (prepared.targetExists) await fs.promises.rename(rollbackPath, prepared.targetPath)
        applied = false
      } else {
        await fs.promises.rm(prepared.preparedPath, { force: true }).catch(() => {})
      }
    },
    async finalize() {
      if (applied && prepared.targetExists) await fs.promises.rm(rollbackPath, { force: true })
    },
    async snapshot() {
      return action.bookType === 'folder'
        ? await getFolderSnapshot(action.filepath, new Set(rollbackPath ? [path.resolve(rollbackPath)] : []))
        : await getBookFileSnapshot(action)
    }
  }
}

const prepareEhviewerRepair = async ({ action, backupDir }) => {
  const identity = normalizeEhviewerIdentity(action.identity)
  if (!identity) throw new Error('EHVIEWER_RECOVERY_METADATA_INVALID')
  return await prepareSourceFileRepair({
    action,
    backupDir,
    filename: '.ehviewer',
    content: buildEhviewerVersion2Buffer({ ...identity, pages: action.pages }),
    identity,
    creating: action.repairKind === 'ehviewer-create-from-current-source',
    verifyBuffer: buffer => assertIdentityMatches(readEhviewerBuffer(buffer), identity)
  })
}

const prepareNhentaiMetaRepair = async ({ action, backupDir }) => {
  if (action.entryPath !== 'meta.json') throw new Error('EHVIEWER_REPAIR_TARGET_INVALID')
  const content = buildNhentaiMetaJsonBuffer(action.identity)
  const identity = { id: String(Number(action.identity.id)) }
  return await prepareSourceFileRepair({
    action,
    backupDir,
    filename: 'meta.json',
    content,
    identity,
    creating: !action.targetExists,
    verifyBuffer: buffer => {
      if (readNhentaiMetaId(buffer) !== identity.id) throw new Error('EHVIEWER_REPAIR_VERIFY_FAILED')
    }
  })
}

module.exports = {
  normalizeEhviewerIdentity,
  buildEhviewerVersion2Buffer,
  buildNhentaiMetaJsonBuffer,
  getEhviewerRepairSupport,
  getBookFileSnapshot,
  prepareEhviewerRepair,
  prepareNhentaiMetaRepair
}
