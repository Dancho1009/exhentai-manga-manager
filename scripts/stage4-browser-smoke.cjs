// Starts only Vite and in-memory browser fixtures. No application server or database.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { parseArgs, run } = require('./browser-smoke.cjs')

const main = async () => {
  const { createServer } = await import('vite')
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'emm-stage4-browser-'))
  const server = await createServer({
    root: path.resolve(__dirname, '..'),
    cacheDir: path.join(output, 'vite-cache'),
    server: { host: '127.0.0.1', port: 0, strictPort: false, open: false, hmr: false, watch: null }
  })
  try {
    await server.listen()
    const options = parseArgs(process.argv.slice(2))
    options.baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
    options.output = output
    if (!options.scripts.length) options.scripts = ['runtime-log-panel']
    console.log(`STAGE4_BROWSER_OUTPUT ${output}`)
    console.log(JSON.stringify(await run(options), null, 2))
  } finally {
    await server.close()
  }
}

main().catch(error => {
  console.error(error.stack || error)
  process.exitCode = 1
})
