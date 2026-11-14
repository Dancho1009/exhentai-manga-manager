const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { beijingLogTimestamp } = require('./log_time.js')

const LEVELS = new Map([['debug', 10], ['info', 20], ['warn', 30], ['error', 40]])
const RUNTIMES = new Set(['desktop', 'web'])
const sensitiveKey = /(?:token|cookie|authorization|api[_-]?key|password|oauth|secret|body|response|url)/i

const safeText = (value, limit = 256) => typeof value === 'string' && value.length <= limit ? value : null
const safeNumber = value => Number.isFinite(value) ? value : null
const safeCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const sanitizeText = value => typeof value === 'string'
  ? value.slice(0, 512)
    .replace(/(cookie\s*:\s*)[^,\r\n]+/gi, '$1[redacted]')
    .replace(/(authorization\s*:\s*)[\s\S]*$/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|access_token|refresh_token|password|oauth|token)\s*[:=]\s*)[^&\s,;]+/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s]+/gi, '[url redacted]')
  : null
const sanitizeDetails = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (sensitiveKey.test(key)) return []
    if (typeof item === 'boolean' || item === null) return [[key, item]]
    const number = safeNumber(item)
    if (number !== null) return [[key, number]]
    const text = safeText(item)
    return text === null ? [] : [[key, sanitizeText(text)]]
  }))
}
const sanitizeProgress = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const progress = {}
  for (const key of ['phase', 'current']) {
    const text = safeText(sanitizeText(value[key]))
    if (text !== null) progress[key] = text
    if (value[key] === null) progress[key] = null
  }
  for (const key of ['completed', 'total']) {
    const count = safeCount(value[key])
    if (count !== null) progress[key] = count
  }
  return Object.keys(progress).length ? progress : undefined
}

const formatConsoleEntry = entry => {
  const context = [`[${entry.runtime}]`, `[${entry.module}]`].join('')
  const details = Object.entries({ operationId: entry.operationId, taskType: entry.taskType, ...entry.progress, ...entry.details })
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`)
    .join(' ')
  return `${entry.at} ${entry.level.toUpperCase()} ${context} ${entry.event} ${entry.message}${details ? ` ${details}` : ''}`
}

const createAppLogger = ({
  storePath,
  runtime,
  level = process.env.LOG_LEVEL || 'info',
  now = Date.now,
  maxBytes = 50 * 1024 * 1024,
  maxFiles = 5
} = {}) => {
  level = String(level).toLowerCase()
  if (!RUNTIMES.has(runtime)) throw new Error('INVALID_LOG_RUNTIME')
  if (!storePath) throw new Error('LOG_STORE_PATH_REQUIRED')
  if (!LEVELS.has(level)) throw new Error('INVALID_LOG_LEVEL')
  const logsPath = path.join(storePath, 'logs')
  const filename = path.join(logsPath, `${runtime}.jsonl`)
  const threshold = LEVELS.get(level)
  const listeners = new Set()
  let writeFailure = null
  const reportWriteFailure = error => {
    if (writeFailure === null) writeFailure = error
    process.stderr.write(`[app_logger] file write failed: ${error.code || error.name || 'UNKNOWN'}\n`)
  }
  let queue = fsp.mkdir(logsPath, { recursive: true }).catch(reportWriteFailure)

  const rotate = async () => {
    await fsp.rm(`${filename}.${maxFiles}`, { force: true })
    for (let index = maxFiles - 1; index >= 1; index -= 1) {
      await fsp.rename(`${filename}.${index}`, `${filename}.${index + 1}`).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    await fsp.rename(filename, `${filename}.1`).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
  }

  const append = async entry => {
    const line = `${JSON.stringify(entry)}\n`
    const stat = await fsp.stat(filename).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
    if (stat && stat.size + Buffer.byteLength(line) > maxBytes) await rotate()
    await fsp.appendFile(filename, line, 'utf8')
  }

  const enqueue = entry => {
    queue = queue.then(() => append(entry)).catch(reportWriteFailure)
  }

  const waitForWrites = async () => {
    await queue
    if (writeFailure !== null) throw writeFailure
  }

  const log = (entryLevel, module, event, message, details = {}) => {
    if (!LEVELS.has(entryLevel)) throw new Error('INVALID_LOG_LEVEL')
    if (LEVELS.get(entryLevel) < threshold) return null
    if (typeof module !== 'string' || typeof event !== 'string') throw new Error('INVALID_LOG_EVENT')
    const record = {
      at: beijingLogTimestamp(now()),
      level: entryLevel,
      runtime,
      module,
      event,
      message: sanitizeText(typeof message === 'string' ? message : String(message ?? '')) || ''
    }
    const operationId = safeText(sanitizeText(details.operationId), 150)
    const taskType = safeText(sanitizeText(details.taskType), 100)
    const progress = sanitizeProgress(details.progress)
    if (operationId !== null) record.operationId = operationId
    if (taskType !== null) record.taskType = taskType
    if (progress) record.progress = progress
    const safe = sanitizeDetails(details.details)
    if (Object.keys(safe).length) record.details = safe

    const output = formatConsoleEntry(record)
    const stream = entryLevel === 'error' ? process.stderr : process.stdout
    stream.write(`${output}\n`)
    for (const listener of listeners) listener(record)
    enqueue(record)
    return record
  }

  const getRecent = async (limit = 400, filter = {}) => {
    await waitForWrites()
    const files = [...Array.from({ length: maxFiles }, (_, index) => `${filename}.${maxFiles - index}`), filename]
    const entries = []
    for (const current of files) {
      const content = await fsp.readFile(current, 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error))
      for (const line of content.split(/\r?\n/).filter(Boolean)) {
        const entry = JSON.parse(line)
        if (filter.level && entry.level !== filter.level) continue
        if (filter.module && entry.module !== filter.module) continue
        entries.push(entry)
      }
    }
    return entries.slice(-Math.max(1, Number(limit) || 400))
  }

  const clean = ({ retentionDays = 14, force = false } = {}) => {
    const operation = queue.then(async () => {
      const cutoff = now() - retentionDays * 86400000
      for (let index = 1; index <= maxFiles; index += 1) {
        const filepath = `${filename}.${index}`
        const stat = await fsp.stat(filepath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
        if (!stat) continue
        if (force) { await fsp.rm(filepath); continue }
        const content = await fsp.readFile(filepath, 'utf8')
        const entries = content.split(/\r?\n/).filter(Boolean).filter(line => line.trimStart().startsWith('{')).map(line => JSON.parse(line))
        const timestamp = Date.parse(entries.at(-1)?.at || '')
        if (Number.isFinite(timestamp) ? timestamp < cutoff : stat.mtimeMs < cutoff) await fsp.rm(filepath)
      }
      if (force) await fsp.writeFile(filename, '', 'utf8')
    })
    queue = operation.catch(reportWriteFailure)
    return operation
  }

  return {
    runtime,
    log,
    debug: (module, event, message, details) => log('debug', module, event, message, details),
    info: (module, event, message, details) => log('info', module, event, message, details),
    warn: (module, event, message, details) => log('warn', module, event, message, details),
    error: (module, event, message, details) => log('error', module, event, message, details),
    getRecent,
    clean,
    setMaxBytes: value => { maxBytes = value },
    onEntry: listener => {
      if (typeof listener !== 'function') throw new Error('INVALID_LOG_LISTENER')
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close: waitForWrites
  }
}

module.exports = { createAppLogger }
