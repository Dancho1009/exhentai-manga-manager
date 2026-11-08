const fs = require('node:fs')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')

const rootPath = path.resolve(__dirname, '..')
const packageJson = JSON.parse(fs.readFileSync(path.join(rootPath, 'package.json'), 'utf8'))
const imageTag = 'exhentai-manga-manager-web:offline'

const parseMode = args => {
  const mode = args[0] || 'all'
  if (!['docker', 'desktop', 'all'].includes(mode)) throw new Error(`INVALID_RELEASE_MODE:${mode}`)
  return mode
}

const createReleasePaths = ({ rootPath: basePath = rootPath, version = packageJson.version } = {}) => {
  const releaseRoot = path.resolve(basePath, 'out', 'release', version)
  const dockerRoot = path.join(releaseRoot, 'docker')
  const desktopRoot = path.join(releaseRoot, 'desktop')
  return {
    releaseRoot,
    dockerRoot,
    desktopRoot,
    desktopDataRoot: path.join(desktopRoot, 'data'),
    imageTar: path.join(dockerRoot, 'exhentai-manga-manager-web.tar'),
    composeFile: path.join(dockerRoot, 'docker-compose.yml'),
    dataRoot: path.join(dockerRoot, 'data')
  }
}

const isContained = (root, target) => {
  const relative = path.relative(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

const run = (file, args, options = {}) => execFileSync(file, args, {
  cwd: rootPath,
  stdio: 'inherit',
  ...options
})

const removeContainer = name => {
  try {
    run('docker', ['rm', '--force', '--volumes', name], { stdio: 'ignore' })
  } catch {}
}

const publishReleaseDirectory = (source, target) => {
  fs.rmSync(target, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.cpSync(source, target, { recursive: true })
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true })
    throw error
  }
}

const buildDocker = () => {
  const version = packageJson.version
  const finalPaths = createReleasePaths({ version })
  const stagingRoot = path.join(path.dirname(finalPaths.releaseRoot), `.staging-${process.pid}`)
  if (!isContained(path.join(rootPath, 'out', 'release'), stagingRoot)) throw new Error('INVALID_RELEASE_OUTPUT')
  fs.rmSync(stagingRoot, { recursive: true, force: true })
  fs.mkdirSync(path.join(stagingRoot, 'docker', 'data'), { recursive: true })

  try {
    run('docker', ['build', '--platform', 'linux/amd64', '--tag', imageTag, '.'])
    run('docker', ['compose', 'config', '--quiet'])
    const containerName = `emm-release-smoke-${process.pid}`
    const token = 'release-smoke-password'
    try {
      run('docker', ['run', '--detach', '--name', containerName, '--publish', '18080:8080', '--volume', '/storage', '--env', `WEB_AUTH_TOKEN=${token}`, imageTag])
      run(process.execPath, ['scripts/docker-smoke.cjs'], {
        env: { ...process.env, SMOKE_BASE_URL: 'http://127.0.0.1:18080', WEB_AUTH_TOKEN: token }
      })
    } catch (error) {
      spawnSync('docker', ['logs', containerName], { cwd: rootPath, stdio: 'inherit' })
      throw error
    } finally {
      removeContainer(containerName)
    }
    run('docker', ['save', '--output', path.join(stagingRoot, 'docker', 'exhentai-manga-manager-web.tar'), imageTag])
    fs.copyFileSync(path.join(rootPath, 'docker-compose.yml'), path.join(stagingRoot, 'docker', 'docker-compose.yml'))
    publishReleaseDirectory(path.join(stagingRoot, 'docker'), finalPaths.dockerRoot)
    fs.rmSync(stagingRoot, { recursive: true, force: true })
    return finalPaths
  } catch (error) {
    fs.rmSync(stagingRoot, { recursive: true, force: true })
    throw error
  }
}

const findFiles = (directory, predicate) => {
  const files = []
  const visit = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const filename = path.join(current, entry.name)
      if (entry.isDirectory()) visit(filename)
      else if (predicate(filename)) files.push(filename)
    }
  }
  visit(directory)
  return files
}

const buildDesktop = () => {
  const finalPaths = createReleasePaths({ version: packageJson.version })
  const stagingRoot = path.join(path.dirname(finalPaths.releaseRoot), `.staging-${process.pid}-desktop`)
  const electronOutput = path.join(stagingRoot, 'electron')
  const desktopOutput = path.join(stagingRoot, 'desktop')
  if (!isContained(path.join(rootPath, 'out', 'release'), stagingRoot)) throw new Error('INVALID_RELEASE_OUTPUT')
  fs.rmSync(stagingRoot, { recursive: true, force: true })
  fs.mkdirSync(electronOutput, { recursive: true })

  try {
    run(process.execPath, ['node_modules/vite/bin/vite.js', 'build'])
    run(process.execPath, ['node_modules/electron-builder/cli.js', '--win', 'nsis', 'portable', '--publish', 'never', `--config.directories.output=${electronOutput}`])
    const executables = findFiles(electronOutput, filename => path.extname(filename).toLowerCase() === '.exe')
    const topLevelExecutables = executables.filter(filename => path.dirname(filename) === electronOutput)
    const installer = topLevelExecutables.find(filename => /setup/i.test(path.basename(filename)))
      || topLevelExecutables.find(filename => !/portable/i.test(path.basename(filename)))
    const portable = topLevelExecutables.find(filename => /portable/i.test(path.basename(filename)))
      || topLevelExecutables.find(filename => filename !== installer)
      || executables.find(filename => filename !== installer)
    if (!installer || !portable) throw new Error('DESKTOP_ARTIFACTS_NOT_FOUND')

    fs.mkdirSync(desktopOutput, { recursive: true })
    fs.copyFileSync(installer, path.join(desktopOutput, path.basename(installer)))
    fs.copyFileSync(portable, path.join(desktopOutput, path.basename(portable)))
    fs.mkdirSync(path.join(desktopOutput, 'data'), { recursive: true })
    publishReleaseDirectory(desktopOutput, finalPaths.desktopRoot)
    fs.rmSync(stagingRoot, { recursive: true, force: true })
    return finalPaths
  } catch (error) {
    fs.rmSync(stagingRoot, { recursive: true, force: true })
    throw error
  }
}

const runRelease = mode => {
  if (mode === 'docker') return buildDocker()
  if (mode === 'desktop') return buildDesktop()
  buildDocker()
  return buildDesktop()
}

if (require.main === module) {
  try {
    const output = runRelease(parseMode(process.argv.slice(2)))
    console.log(JSON.stringify({ mode: parseMode(process.argv.slice(2)), image: imageTag, output: output.releaseRoot }))
  } catch (error) {
    console.error(error.stack || error.message || String(error))
    process.exitCode = 1
  }
}

module.exports = { imageTag, parseMode, createReleasePaths, isContained, buildDocker, buildDesktop, runRelease }
