const fs = require('node:fs')
const path = require('node:path')
const { pipeline } = require('node:stream/promises')
const { Transform } = require('node:stream')
const { assertEmptyTarget, requireSeparateDirectories, scanStore, absolutePath, readJson } = require('./path_migration.js')
const { relativeStorePath, resolveStorePath } = require('./app_runtime.js')
const { resolveSettingPaths } = require('./path_refs.js')

const relocateStore = async ({ sourceDir, targetDir, portableLegacy = false, onProgress }) => {
  sourceDir = path.resolve(sourceDir)
  targetDir = path.resolve(targetDir)
  requireSeparateDirectories(sourceDir, targetDir, { portableLegacy })
  await assertEmptyTarget(targetDir)
  const setting = resolveSettingPaths(await readJson(path.join(sourceDir, 'setting.json'), {}), sourceDir)
  const metadataRoot = setting.metadataPath
    ? (absolutePath(setting.metadataPath) ? setting.metadataPath : resolveStorePath(sourceDir, setting.metadataPath))
    : sourceDir
  const includeMetadata = !setting.metadataPath || relativeStorePath(metadataRoot, sourceDir) !== null
  const files = await scanStore(sourceDir, undefined, false, { includeMetadata, portableLegacy })
  const bytesTotal = files.reduce((sum, file) => sum + file.size, 0)
  let bytesCompleted = 0
  let copied = 0
  const progress = (phase, message, completed, total) => onProgress?.({ phase, completed, total, bytesCompleted, bytesTotal, message })
  await fs.promises.mkdir(targetDir, { recursive: true })
  progress('copy', 'Copying application data', 0, files.length)
  for (const file of files) {
    const destination = path.join(targetDir, file.relative)
    await fs.promises.mkdir(path.dirname(destination), { recursive: true })
    await pipeline(fs.createReadStream(file.filename), new Transform({ transform(chunk, encoding, callback) {
      bytesCompleted += chunk.length
      progress('copy', file.relative, copied, files.length)
      callback(null, chunk)
    } }), fs.createWriteStream(destination, { flags: 'wx' }))
    copied++
    progress('copy', file.relative, copied, files.length)
  }
  progress('verify', 'Checking relocated files', 0, files.length)
  for (const file of files) {
    const destination = path.join(targetDir, file.relative)
    const stat = await fs.promises.stat(destination)
    if (stat.size !== file.size) throw new Error(`Relocation verification failed: ${file.relative}`)
  }
  progress('verify', 'Relocation verified', files.length, files.length)
  return { sourceDir, targetDir, completed: true, fileCount: files.length, bytesTotal, cleanupDir: portableLegacy ? null : sourceDir }
}

module.exports = { relocateStore }
