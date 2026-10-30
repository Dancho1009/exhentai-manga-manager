const { spawnSync } = require('node:child_process')
const path = require('node:path')

const result = spawnSync(process.execPath, [path.join(__dirname, 'migrate-data.cjs'), ...process.argv.slice(2)], { stdio: 'inherit' })
process.exitCode = result.status === null ? 1 : result.status
