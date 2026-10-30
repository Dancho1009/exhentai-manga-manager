const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { chromium } = require('playwright')

const projectRoot = path.resolve(__dirname, '..')
const browserTestRoot = path.join(projectRoot, 'test', 'browser')
const defaultBaseUrl = process.env.BROWSER_BASE_URL || 'http://127.0.0.1:4173'
const defaultOutput = process.env.BROWSER_SCREENSHOT_DIR || path.join(projectRoot, 'artifacts', 'browser')

const parseArgs = argv => {
  const options = { scripts: [], baseUrl: defaultBaseUrl, output: defaultOutput, channel: undefined, executablePath: undefined, list: false }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--list') options.list = true
    else if (value === '--script') options.scripts.push(...String(argv[++index] || '').split(',').map(item => item.trim()).filter(Boolean))
    else if (value === '--base-url') options.baseUrl = String(argv[++index] || '')
    else if (value === '--output') options.output = path.resolve(String(argv[++index] || defaultOutput))
    else if (value === '--channel') options.channel = String(argv[++index] || '') || undefined
    else if (value === '--executable-path') options.executablePath = path.resolve(String(argv[++index] || ''))
    else throw new Error(`Unknown option: ${value}`)
  }
  return options
}

const availableScripts = () => fs.readdirSync(browserTestRoot)
  .filter(filename => filename.endsWith('.cjs'))
  .map(filename => filename.slice(0, -4))
  .sort()

const resolveScripts = names => {
  const available = new Set(availableScripts())
  const selected = names.length ? names : [...available]
  const unknown = selected.filter(name => !available.has(name))
  if (unknown.length) throw new Error(`Unknown browser smoke script: ${unknown.join(', ')}`)
  return selected
}

const waitForBaseUrl = async (baseUrl, attempts = 30, intervalMs = 500) => {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(baseUrl, { signal: AbortSignal.timeout(2000) })
      if (response.ok) return
      lastError = new Error(`HTTP_${response.status}`)
    } catch (error) {
      lastError = error
    }
    if (attempt + 1 < attempts) await delay(intervalMs)
  }
  throw new Error(`BROWSER_BASE_URL_UNAVAILABLE:${baseUrl}:${lastError?.message || 'unknown error'}`)
}

const imageDataUrl = () => {
  const image = fs.readFileSync(path.join(projectRoot, 'public', 'icon.png'))
  return `data:image/png;base64,${image.toString('base64')}`
}

const run = async options => {
  const scripts = resolveScripts(options.scripts)
  await waitForBaseUrl(options.baseUrl)
  await fsp.mkdir(options.output, { recursive: true })
  const executablePath = options.executablePath || chromium.executablePath()
  const results = []
  for (const name of scripts) {
    const screenshotDir = path.join(options.output, name)
    await fsp.mkdir(screenshotDir, { recursive: true })
    const test = require(path.join(browserTestRoot, `${name}.cjs`))
    const result = await test({ chromium, executablePath, channel: options.channel, baseUrl: options.baseUrl.replace(/\/$/, ''), imageDataUrl: imageDataUrl(), screenshotDir })
    results.push({ name, result })
  }
  return { baseUrl: options.baseUrl, scripts, executablePath, results }
}

const main = async () => {
  const options = parseArgs(process.argv.slice(2))
  if (options.list) {
    console.log(availableScripts().join('\n'))
    return
  }
  const result = await run(options)
  console.log(JSON.stringify(result, null, 2))
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.stack || error.message || String(error))
    process.exitCode = 1
  })
}

module.exports = { availableScripts, parseArgs, resolveScripts, waitForBaseUrl, run }
