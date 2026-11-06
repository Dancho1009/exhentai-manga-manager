const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawn } = require('node:child_process')

if (process.platform !== 'win32') {
  console.log('PACKAGED_DESKTOP_SMOKE_SKIPPED_NON_WINDOWS')
  process.exit(0)
}

const releaseRoot = path.resolve(process.argv[2] || path.join(__dirname, '..', 'out', 'release', '1.6.16'))
const desktopRoot = path.join(releaseRoot, 'desktop')
const smokeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'emm-packaged-desktop-smoke-'))
const keepSmoke = process.argv.includes('--keep')
const desktopExecutables = fs.readdirSync(desktopRoot).map(name => path.join(desktopRoot, name)).filter(filename => filename.endsWith('.exe'))
const installerExe = desktopExecutables.find(filename => /setup/i.test(path.basename(filename)))
const portableExe = desktopExecutables.find(filename => filename !== installerExe)

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const waitUntil = async (check, label, timeout = 15000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await wait(100)
  }
  throw new Error(`PACKAGED_DESKTOP_SMOKE_TIMEOUT:${label}`)
}

const terminate = async child => {
  if (child.exitCode !== null) return
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
  await wait(1000)
}

const runExecutable = async (filename, env, label, userDataDir) => {
  const output = []
  const args = ['--enable-logging=stderr', ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : [])]
  const child = spawn(filename, args, { cwd: path.dirname(filename), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let spawnError
  child.stdout?.on('data', chunk => output.push(chunk.toString()))
  child.stderr?.on('data', chunk => output.push(chunk.toString()))
  child.once('error', error => { spawnError = error })
  try {
    await waitUntil(() => child.exitCode === null, `${label}:process-started`, 3000)
    await wait(2500)
    if (spawnError) throw spawnError
    assert.equal(child.exitCode, null, `${label} exited before the packaged smoke check completed ${output.join('')}`)
  } finally {
    await terminate(child)
  }
}

const run = async () => {
  assert.ok(fs.existsSync(portableExe), 'Portable EXE is missing')
  assert.ok(fs.existsSync(installerExe), 'NSIS installer is missing')

  const portableEnvRoot = path.join(smokeRoot, 'portable-env')
  const portableUserData = path.join(portableEnvRoot, 'user-data')
  fs.mkdirSync(portableEnvRoot, { recursive: true })
  const portableEnv = { ...process.env, APPDATA: portableEnvRoot, LOCALAPPDATA: portableEnvRoot, USERPROFILE: portableEnvRoot }
  delete portableEnv.ELECTRON_RUN_AS_NODE
  await runExecutable(portableExe, portableEnv, 'portable', portableUserData)
  await waitUntil(() => fs.existsSync(path.join(desktopRoot, 'data')), 'portable-data')

  const installRoot = path.join(smokeRoot, 'installed')
  const installEnvRoot = path.join(smokeRoot, 'installed-env')
  fs.mkdirSync(installRoot, { recursive: true })
  fs.mkdirSync(installEnvRoot, { recursive: true })
  execFileSync(installerExe, ['/S', `/D=${installRoot}`], { windowsHide: true, stdio: 'ignore' })
  const installedExe = path.join(installRoot, path.basename(portableExe).replace(/portable/i, '').trim())
  const installedCandidates = fs.readdirSync(installRoot, { recursive: true }).filter(name => name.endsWith('.exe')).map(name => path.join(installRoot, name))
  const installedApplication = installedCandidates.find(filename => !/uninstall|setup/i.test(path.basename(filename)))
  console.log(JSON.stringify({ smokeRoot, portableExe, installerExe, installRoot, installedCandidates, installedApplication }))
  assert.ok(installedApplication || fs.existsSync(installedExe), 'Installed application EXE is missing')
  const installedEnv = { ...process.env, APPDATA: installEnvRoot, LOCALAPPDATA: installEnvRoot, USERPROFILE: installEnvRoot }
  delete installedEnv.ELECTRON_RUN_AS_NODE
  await runExecutable(installedApplication || installedExe, installedEnv, 'installed', installEnvRoot)
  await waitUntil(() => fs.readdirSync(installEnvRoot, { recursive: true }).length > 0, 'installed-user-data')

  console.log(JSON.stringify({ portable: portableExe, installer: installerExe, installed: installedApplication || installedExe, smokeRoot }))
}

run().catch(error => {
  console.error(error.stack || error.message || String(error))
  process.exitCode = 1
}).finally(async () => {
  if (!keepSmoke) await fsp.rm(smokeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  else console.log(`PACKAGED_DESKTOP_SMOKE_RETAINED ${smokeRoot}`)
})
