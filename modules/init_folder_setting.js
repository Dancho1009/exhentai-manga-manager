const { app } = require('electron')
const fs = require('fs')
const path = require('path')
const { getRootPath } = require('./utils.js')


const { resolveDesktopDataDir } = require('./runtime/desktop_bootstrap.js')
const { normalizeSettingPathRefs, resolveSettingPaths } = require('./runtime/path_refs.js')
const bootstrap = resolveDesktopDataDir({ profileDir: app.getPath('userData'), rootDir: getRootPath() })
if (bootstrap.migration) throw new Error('DESKTOP_DATA_MIGRATION_REQUIRED')
const STORE_PATH = bootstrap.dataDir
const isPortable = STORE_PATH === path.join(getRootPath(), 'data')

const TEMP_PATH = path.join(STORE_PATH, 'tmp')
const COVER_PATH = path.join(STORE_PATH, 'cover')
const VIEWER_PATH = path.join(STORE_PATH, 'viewer')

const preparePath = () => {
  fs.mkdirSync(TEMP_PATH, { recursive: true })
  fs.mkdirSync(COVER_PATH, { recursive: true })
  fs.mkdirSync(VIEWER_PATH, { recursive: true })
}

const _mange_reader = `"${path.join(getRootPath(), 'resources/extraResources/manga_reader.exe')}"`

const normalizeConcurrency = (value) => {
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) && number >= 1 ? number : 1
}

const normalizeMatchConcurrency = normalizeConcurrency
const normalizeScanConcurrency = normalizeConcurrency
const normalizeNhentaiSearchResultLimit = (value) => {
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) ? Math.min(25, Math.max(1, number)) : 5
}

const prepareSetting = () => {
  let setting
  try {
    setting = resolveSettingPaths(JSON.parse(fs.readFileSync(path.join(STORE_PATH, 'setting.json'), { encoding: 'utf-8' })), STORE_PATH)
    let changed = false
    if (setting.imageExplorer === '"C:\\Windows\\explorer.exe"') {
      setting.imageExplorer = _mange_reader
      changed = true
    }
    const matchConcurrency = normalizeMatchConcurrency(setting.matchConcurrency)
    if (setting.matchConcurrency !== matchConcurrency) {
      setting.matchConcurrency = matchConcurrency
      changed = true
    }
    const scanConcurrency = normalizeScanConcurrency(setting.scanConcurrency)
    if (setting.scanConcurrency !== scanConcurrency) {
      setting.scanConcurrency = scanConcurrency
      changed = true
    }
    if (setting.nhentaiApiKey === undefined) {
      setting.nhentaiApiKey = ''
      changed = true
    }
    const nhentaiSearchResultLimit = normalizeNhentaiSearchResultLimit(setting.nhentaiSearchResultLimit)
    if (setting.nhentaiSearchResultLimit !== nhentaiSearchResultLimit) {
      setting.nhentaiSearchResultLimit = nhentaiSearchResultLimit
      changed = true
    }
    if (changed) {
      fs.writeFileSync(path.join(STORE_PATH, 'setting.json'), JSON.stringify(normalizeSettingPathRefs(setting, STORE_PATH), null, '  '), { encoding: 'utf-8' })
    }
  } catch {
    setting = {
      proxy: undefined,
      library: app.getPath('downloads'),
      metadataPath: undefined,
      imageExplorer: _mange_reader,
      pageSize: 42,
      loadOnStart: false,
      igneous: '',
      ipb_pass_hash: '',
      ipb_member_id: '',
      star: '',
      showComment: true,
      requireGap: 3000,
      thumbnailColumn: 10,
      showTranslation: false,
      theme: 'light e-hentai',
      widthLimit: undefined,
      directEnter: 'detail',
      language: 'default',
      folderTreeWidth: '',
      advancedSearch: true,
      autoCheckUpdates: false,
      customOptions: '',
      defaultExpandTree: true,
      hidePageNumber: false,
      skipDeleteConfirm: false,
      displayTitle: 'japaneseTitle',
      keepReadingProgress: true,
      matchConcurrency: 1,
      scanConcurrency: 1,
      nhentaiApiKey: '',
      nhentaiSearchResultLimit: 5,
    }
    fs.writeFileSync(path.join(STORE_PATH, 'setting.json'), JSON.stringify(normalizeSettingPathRefs(setting, STORE_PATH), null, '  '), { encoding: 'utf-8' })
  }
  return setting
}

const prepareCollectionList = () => {
  let collectionList
  try {
    collectionList = JSON.parse(fs.readFileSync(path.join(STORE_PATH, 'collectionList.json'), { encoding: 'utf-8' }))
  } catch {
    collectionList = []
    fs.writeFileSync(path.join(STORE_PATH, 'collectionList.json'), JSON.stringify(collectionList, null, '  '), { encoding: 'utf-8' })
  }
  return collectionList
}

module.exports = {
  STORE_PATH,
  isPortable,
  TEMP_PATH,
  COVER_PATH,
  VIEWER_PATH,
  prepareSetting,
  prepareCollectionList,
  preparePath,
  _mange_reader,
  normalizeMatchConcurrency,
  normalizeScanConcurrency,
}
