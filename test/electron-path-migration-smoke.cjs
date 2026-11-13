// node test/electron-path-migration-smoke.cjs [fresh-output-directory]
// Production index.js, migration BrowserWindow/preload/renderer, SQLite and IPC.
// Only native visibility, quit/relaunch and the main renderer URL are intercepted.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { spawn } = require('node:child_process')

const projectRoot = path.resolve(__dirname, '..')
const outputRoot = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'emm-path-electron-')))
const scenario = process.argv[3]
const restarting = process.env.EMM_MIGRATION_SMOKE_PHASE === 'restart'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitUntil = async (read, label) => {
  const deadline = Date.now() + 25000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await wait(40)
  }
  throw new Error('Timed out: ' + label)
}

const supervise = async () => {
  fs.mkdirSync(outputRoot, { recursive: true })
  const results = []
  for (const name of ['success', 'failure', 'choose-target']) {
    const root = path.join(outputRoot, name)
    assert.ok(!fs.existsSync(root), 'Use a fresh output directory')
    const run = async (args, phase) => {
      const environment = path.join(root, 'environment')
      fs.mkdirSync(environment, { recursive: true })
      const env = { ...process.env, APPDATA: environment, LOCALAPPDATA: environment, TEMP: environment, TMP: environment,
        EMM_MIGRATION_SMOKE_PHASE: phase }
      delete env.ELECTRON_RUN_AS_NODE
      await new Promise((resolve, reject) => {
        const child = spawn(require('electron'), args, { cwd: projectRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        let output = ''
        child.stdout.on('data', chunk => { output += chunk.toString() })
        child.stderr.on('data', chunk => { output += chunk.toString() })
        child.once('error', reject)
        child.once('close', code => {
          fs.writeFileSync(path.join(root, phase + '.log'), output)
          if (code === 0) resolve()
          else reject(new Error(`${name}/${phase} exited ${code}\n${output}`))
        })
      })
    }
    await run([__filename, outputRoot, name, `--migrate-data-dir=${path.join(root, 'new-data')}`], 'migration')
    const migration = JSON.parse(fs.readFileSync(path.join(root, 'migration-validation.json')))
    if (name !== 'failure') {
      // Start a separate real process with exactly the args requested by production.
      await run(migration.relaunch.args, 'restart')
      migration.restart = JSON.parse(fs.readFileSync(path.join(root, 'restart-validation.json')))
    }
    results.push(migration)
    console.log('PATH_MIGRATION_SCENARIO_OK ' + name)
  }
  fs.writeFileSync(path.join(outputRoot, 'electron-path-migration-validation.json'), JSON.stringify({ success: true, results }, null, 2))
  console.log('ELECTRON_PATH_MIGRATION_SMOKE_OK ' + outputRoot)
}

const runScenario = async () => {
  assert.ok(process.versions.electron, 'Scenario requires Electron')
  const { app, dialog } = require('electron')
  const root = path.join(outputRoot, scenario)
  const profile = path.join(root, 'profile')
  const sourceDir = path.join(root, 'old-data')
  const programDir = path.join(root, 'program')
  const pointerFile = path.join(profile, 'runtime.json')
  const targetDir = restarting ? JSON.parse(fs.readFileSync(pointerFile)).dataDir : path.join(root, 'new-data')
  const jobRelative = 'audit/page-recovery/jobs/pending-1'
  const relativeBook = '作者/book'
  const bookPath = path.join(sourceDir, 'Library', relativeBook)
  fs.mkdirSync(profile, { recursive: true })
  fs.mkdirSync(programDir, { recursive: true })
  app.setPath('userData', profile)
  app.setPath('sessionData', path.join(profile, 'browser-session'))
  require('../modules/utils.js').getRootPath = () => programDir
  const write = (relative, value) => {
    const filename = path.join(sourceDir, relative)
    fs.mkdirSync(path.dirname(filename), { recursive: true })
    fs.writeFileSync(filename, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
  }
  if (!restarting) {
    const { prepareMangaModel } = require('../modules/database.js')
    write('setting.json', { library: path.join(sourceDir, 'Library'), metadataPath: sourceDir, language: 'zh-CN', theme: 'dark exhentai',
      viewerType: 'comicread', loadOnStart: false, autoCheckUpdates: false, enabledLANBrowsing: false, proxy: '', startOnLogin: false })
    write('collectionList.json', [])
    const cover = fs.readFileSync(path.join(projectRoot, 'public/icon.png'))
    write('cover/random-cover.png', cover)
    write('Library/作者/book/001.png', cover)
    write(`${jobRelative}/downloads/page.png`, cover)
    write(`${jobRelative}/previews/page.png`, cover)
    const recovery = { recoveryId: 'pending-1', reportId: 'old-report', anomalyId: 'gap-1', bookId: 'book-1',
      filepath: bookPath, status: 'awaiting-confirmation', bookType: 'folder', sourceOffset: 0,
      selectedPages: [2], remainingMissingPages: [2], online: { pageCount: 2 },
      candidates: [{ pageNumber: 2, downloadPath: path.join(sourceDir, jobRelative, 'downloads/page.png'),
        previewPath: path.join(sourceDir, jobRelative, 'previews/page.png'), targetPath: '002.png' }] }
    write(`${jobRelative}/state.json`, recovery)
    write(`${jobRelative}/summary.json`, { ...recovery, candidates: undefined })
    // Enough streamed bytes for the live renderer to paint intermediate progress.
    write('migration-payload.bin', Buffer.alloc(16 * 1024 * 1024, 37))
    const Manga = prepareMangaModel(path.join(sourceDir, 'database.sqlite'))
    await Manga.sync()
    await Manga.create({ id: 'book-1', filepath: scenario === 'failure' ? path.join(root, 'outside', 'book') : bookPath,
      coverPath: path.join(sourceDir, 'cover/random-cover.png'), type: 'folder', title: '迁移验收书籍', tags: {} })
    await Manga.sequelize.close()
    require('../modules/runtime/desktop_bootstrap.js').writeRuntimePointer(profile, sourceDir)
    if (scenario === 'choose-target') {
      fs.mkdirSync(targetDir)
      fs.writeFileSync(path.join(targetDir, 'occupied.txt'), 'An existing destination must be rejected')
    }
  }
  const oldPointer = fs.readFileSync(pointerFile, 'utf8')
  const sourceDatabase = fs.readFileSync(path.join(sourceDir, 'database.sqlite'))
  let main, auditWindow, relaunch, quitCount = 0
  const events = [], taskbarProgress = [], screenshots = []
  app.relaunch = options => { relaunch = options }
  app.quit = () => { quitCount++ }
  const selectedDir = path.join(root, 'selected-data')
  dialog.showOpenDialog = async (window, options) => {
    assert.equal(window, main)
    assert.ok(options.properties.includes('openDirectory'))
    return { canceled: false, filePaths: [selectedDir] }
  }
  const inspect = win => win.webContents.executeJavaScript(`({phase:document.querySelector('#phase')?.textContent,
    message:document.querySelector('#message')?.textContent,count:document.querySelector('#count')?.textContent,
    value:document.querySelector('#progress')?.value,max:document.querySelector('#progress')?.max,
    determinate:document.querySelector('#progress')?.hasAttribute('value'),failed:document.body.classList.contains('failed')})`)
  const capture = async (win, name) => {
    win.webContents.invalidate()
    await wait(100)
    const image = await waitUntil(async () => {
      try { return await win.webContents.capturePage(undefined, { stayHidden: true }) }
      catch (error) { if (error.message.includes('display surface not available')) return null; throw error }
    }, 'hidden rendered capture surface')
    assert.ok(!image.isEmpty(), 'Real window renders a capturable page')
    const filename = path.join(root, name + '.png')
    fs.writeFileSync(filename, image.toPNG())
    screenshots.push(filename)
  }
  app.on('browser-window-created', (_event, win) => {
    win.hide()
    win.show = () => {}
    win.webContents.setBackgroundThrottling(false)
    if (!main) main = win
    else auditWindow = win
    if (restarting) {
      const fixture = path.join(root, 'ipc-fixture.html')
      fs.writeFileSync(fixture, '<!doctype html><title>Isolated migrated data verification</title><h1>迁移后的书籍和封面</h1>')
      win.loadURL = () => win.loadFile(fixture)
      return
    }
    const loadFile = win.loadFile.bind(win)
    win.loadFile = async (...args) => {
      await loadFile(...args)
      await win.webContents.executeJavaScript(`window.progressFrames=[];new MutationObserver(()=>{
        const p=document.querySelector('#progress');window.progressFrames.push({
          phase:document.querySelector('#phase').textContent,message:document.querySelector('#message').textContent,
          count:document.querySelector('#count').textContent,value:p.value,max:p.max,determinate:p.hasAttribute('value'),
          failed:document.body.classList.contains('failed')})
      }).observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true})`)
    }
    const send = win.webContents.send.bind(win.webContents)
    win.webContents.send = (channel, event) => {
      assert.equal(channel, 'data-migration:progress')
      events.push(event)
      return send(channel, event)
    }
    const setProgressBar = win.setProgressBar.bind(win)
    win.setProgressBar = value => { taskbarProgress.push(value); return setProgressBar(value) }
  })
  const watchdog = setTimeout(() => { console.error('Path migration smoke timed out'); app.exit(1) }, 45000)
  await app.whenReady()
  require('../index.js')
  await waitUntil(() => main, 'production BrowserWindow creation')
  let validation
  if (restarting) {
    assert.ok(!process.argv.some(value => value.startsWith('--migrate-data-dir')), 'Relaunch removes migration arguments')
    await waitUntil(() => main.webContents.executeJavaScript('Boolean(window.appApi)'), 'production main preload')
    const evaluate = expression => main.webContents.executeJavaScript(expression)
    assert.deepEqual(await evaluate('window.appApi.getDataDirectory()'), { dataDir: targetDir })
    const setting = await evaluate('window.appApi.loadSetting()')
    assert.equal(setting.library, path.join(targetDir, 'Library'))
    const books = await evaluate('window.appApi.library.load({scan:false})')
    const book = await evaluate('window.appApi.library.getBook("book-1")')
    assert.equal(book.filepath, path.join(targetDir, 'Library', relativeBook))
    assert.equal(book.coverPath, path.join(targetDir, 'cover/random-cover.png'))
    assert.equal(book.relativePath, relativeBook)
    assert.equal(books.find(item => item.id === 'book-1')?.filepath, book.filepath, 'Normal list resolves the migrated book')
    const coverUrl = pathToFileURL(book.coverPath).href
    const decoded = await evaluate(`new Promise((resolve,reject)=>{const image=new Image();image.onload=()=>resolve(image.naturalWidth);image.onerror=()=>reject(new Error('Cover failed to load'));image.src=${JSON.stringify(coverUrl)};document.body.append(image)})`)
    assert.ok(decoded > 0, 'Real renderer decodes migrated cover')
    await evaluate('window.appApi.library.openAudit()')
    await waitUntil(() => auditWindow && auditWindow.webContents.executeJavaScript('Boolean(window.auditApi)'), 'production audit preload')
    const recovery = await auditWindow.webContents.executeJavaScript('window.auditApi.pageRecovery.getState("pending-1")')
    assert.equal(recovery.filepath, book.filepath)
    assert.equal(recovery.status, 'awaiting-confirmation')
    assert.equal(recovery.candidates[0].downloadPath, path.join(targetDir, jobRelative, 'downloads/page.png'))
    assert.equal(recovery.candidates[0].previewPath, path.join(targetDir, jobRelative, 'previews/page.png'))
    fs.accessSync(recovery.candidates[0].downloadPath)
    const stored = JSON.parse(fs.readFileSync(path.join(targetDir, jobRelative, 'state.json')))
    assert.equal(stored.filepath, undefined)
    assert.equal(stored.candidates[0].downloadPath, 'downloads/page.png')
    validation = { success: true, dataDir: targetDir, setting, book, pendingRecovery: recovery, coverDecoded: true,
      normalEntryIpc: true, restartArgs: process.argv.slice(1), screenshots }
  } else {
    await waitUntil(() => scenario === 'success' ? quitCount > 0 : events.some(event => event.phase === 'failure'), 'migration completion')
    await waitUntil(async () => (await inspect(main)).phase === (scenario === 'success' ? '迁移完成，正在重启' : '迁移失败'), 'visible final migration phase')
    const frames = await main.webContents.executeJavaScript('window.progressFrames')
    const final = await inspect(main)
    assert.ok(!require.cache[require.resolve('../modules/init_folder_setting.js')], 'Migration runs before business initialization')
    assert.deepEqual(fs.readFileSync(path.join(sourceDir, 'database.sqlite')), sourceDatabase, 'Original SQLite is retained unchanged')
    if (scenario === 'success') {
      assert.deepEqual(JSON.parse(fs.readFileSync(pointerFile)), { dataDir: targetDir })
      assert.equal(quitCount, 1)
      assert.ok(relaunch && !relaunch.args.some(value => value.startsWith('--migrate-data-dir')))
      for (const phase of ['prepare', 'copy', 'convert', 'verify', 'switch']) assert.ok(events.some(event => event.phase === phase), phase)
      for (const phase of ['正在准备迁移', '正在复制应用数据', '正在转换路径', '正在校验数据', '迁移完成，正在重启']) {
        assert.ok(frames.some(frame => frame.phase === phase), 'Real DOM shows ' + phase)
      }
      assert.ok(frames.some(frame => frame.phase === '正在复制应用数据' && frame.value > 0 && frame.value < frame.max && /MiB|KiB/.test(frame.count)), 'Real DOM paints byte progress')
      assert.ok(frames.some(frame => frame.phase === '正在转换路径' && frame.determinate && /\d+ \/ \d+/.test(frame.count)))
      assert.ok(taskbarProgress.some(value => value > 0 && value < 1))
    } else {
      assert.equal(fs.readFileSync(pointerFile, 'utf8'), oldPointer)
      assert.equal(relaunch, undefined)
      assert.equal(quitCount, 0)
      assert.equal(final.failed, true)
      assert.ok(final.message.includes(scenario === 'failure' ? path.join(root, 'outside', 'book') : targetDir), 'Failure shows the actual invalid path')
      assert.equal(taskbarProgress.at(-1), -1)
      const button = await main.webContents.executeJavaScript(`({visible:!document.querySelector('#select-directory').hidden,text:document.querySelector('#select-directory').textContent})`)
      assert.deepEqual(button, { visible: true, text: '选择其他数据目录' })
    }
    await capture(main, 'migration-' + scenario)
    let pickerRecovery
    if (scenario === 'choose-target') {
      await main.webContents.executeJavaScript("document.querySelector('#select-directory').click()")
      await waitUntil(() => quitCount > 0, 'selected directory migration completes')
      await waitUntil(async () => (await inspect(main)).phase === '迁移完成，正在重启', 'selected directory success DOM')
      assert.deepEqual(JSON.parse(fs.readFileSync(pointerFile)), { dataDir: selectedDir })
      assert.ok(relaunch && !relaunch.args.some(value => value.startsWith('--migrate-data-dir')))
      assert.equal(fs.readFileSync(path.join(targetDir, 'occupied.txt'), 'utf8'), 'An existing destination must be rejected')
      assert.deepEqual(fs.readFileSync(path.join(sourceDir, 'database.sqlite')), sourceDatabase)
      await capture(main, 'migration-selected-success')
      pickerRecovery = { selectedDir, final: await inspect(main), initialFailurePointerUnchanged: true }
    }
    validation = { success: true, scenario, profile, sourceDir, targetDir, productionEntry: true,
      realBrowserWindow: true, businessInitializationDeferred: true, sourceRetained: true, events, frames, final,
      taskbarProgress, relaunch, quitCount, screenshots, pickerRecovery }
  }
  fs.writeFileSync(path.join(root, restarting ? 'restart-validation.json' : 'migration-validation.json'), JSON.stringify(validation, null, 2))
  clearTimeout(watchdog)
  console.log('PATH_MIGRATION_CHILD_OK ' + scenario + (restarting ? '/restart' : '/migration'))
  app.exit(0)
}

(scenario ? runScenario() : supervise()).catch(error => {
  console.error(error.stack || error)
  if (process.versions.electron) require('electron').app.exit(1)
  else process.exitCode = 1
})
