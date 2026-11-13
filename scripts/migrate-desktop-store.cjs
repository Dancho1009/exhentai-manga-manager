const { upgradeStoreFormat } = require('../modules/runtime/store_upgrade.js')
const { migrateDesktopStore } = require('../modules/runtime/desktop_migration.js')

async function main() {
  const args = process.argv.slice(2), options = {}
  const names = { '--from': 'sourceDir', '--to': 'targetDir', '--profile-dir': 'profileDir' }
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--apply') options.apply = true
    else if (names[args[index]] && args[index + 1]) options[names[args[index]]] = args[++index]
    else throw new Error(`Unknown or incomplete option: ${args[index]}`)
  }
  if (!options.sourceDir || !options.targetDir) throw new Error('Usage: npm run data:migrate:desktop -- --from <stopped-store> --to <empty-data-dir> [--profile-dir <electron-profile>] [--apply]')
  const onProgress = value => console.error(JSON.stringify(value))
  const result = options.apply && options.profileDir ? await migrateDesktopStore({ ...options, onProgress })
    : await upgradeStoreFormat({ sourceDir: options.sourceDir, stagingDir: options.targetDir, sourceStorePath: options.sourceDir,
      targetStorePath: options.targetDir, ...options, dryRun: !options.apply, onProgress })
  console.log(JSON.stringify(result, null, 2))
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1 })

module.exports = { main }
