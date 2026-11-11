const assert = require('node:assert/strict')
const path = require('node:path')
const sharp = require('sharp')

module.exports = async ({ chromium, executablePath, baseUrl, screenshotDir }) => {
  const browser = await chromium.launch({ headless: true, executablePath })
  const page = await browser.newPage({ viewport: { width: 1320, height: 860 } })
  page.setDefaultTimeout(15000)
  await page.addInitScript(() => {
    const listeners = {}
    const setting = {
      language: 'zh-CN', theme: 'dark exhentai', library: 'C:/fixture', pageSize: 12,
      displayTitle: 'japaneseTitle', directEnter: 'detail', showTranslation: false,
      showComment: false, autoCheckUpdates: false, loadOnStart: false,
      viewerType: 'comicread', thumbnailColumn: 10, keepReadingProgress: false
    }
    const books = [{
      id: 'book-1', filepath: 'C:/fixture/book-1.zip',
      title: 'Fixture title', title_jpn: 'Fixture title', coverPath: '/icon.png',
      type: 'zip', status: 'tagged', tags: {}, category: 'Non-H',
      pageCount: 2, filecount: 2, rating: 0, readCount: 0, mark: false,
      date: '2026-10-08', mtime: '2026-10-08', url: 'https://example.com/fixture', filesize: 12345
    }]
    window.fixtureCalls = []
    window.ipcRenderer = {
      on: (channel, fn) => { (listeners[channel] ||= []).push(fn) },
      removeListener: (channel, fn) => { listeners[channel] = (listeners[channel] || []).filter(listener => listener !== fn) },
      sendSync: () => '/',
      invoke: async (channel, ...args) => {
        window.fixtureCalls.push({ channel, args })
        if (channel === 'load-setting') return structuredClone(setting)
        if (channel === 'load-book-list') return structuredClone(books)
        if (channel === 'load-collection-list' || channel === 'get-folder-tree') return []
        if (channel === 'get-locale') return 'zh-CN'
        if (channel === 'load-manga-image-list') {
          setTimeout(() => {
            for (const [channelName, payload] of [
              ['manga-image', { id: 'page-1', index: 0, total: 2, width: 256, height: 256, filepath: '/icon.png' }],
              ['manga-image', { id: 'page-2', index: 1, total: 2, width: 256, height: 256, filepath: '/icon.png' }],
              ['manga-thumbnail-image', { id: 'page-1', index: 0, total: 2, thumbId: 'thumb-1', thumbnailPath: '/icon.png', filepath: '/icon.png' }],
              ['manga-thumbnail-image', { id: 'page-2', index: 1, total: 2, thumbId: 'thumb-2', thumbnailPath: '/icon.png', filepath: '/icon.png' }]
            ]) {
              for (const listener of listeners[channelName] || []) listener({}, payload)
            }
          }, 300)
        }
        return null
      }
    }
    window.appApi = { cancelRuntimeTask: operationId => window.ipcRenderer.invoke('runtime:cancel-task', operationId) }
    window.electronFunction = { 'get-zoom-level': () => 0, 'set-zoom-level': () => {}, 'insert-css': () => {} }
  })
  const app = fn => page.evaluate(fn => {
    const vm = document.querySelector('#app').__vue_app__._instance.proxy
    return new Function('vm', `return (${fn})(vm)`)(vm)
  }, fn.toString())

  try {
    await page.goto(baseUrl)
    await page.locator('.book-card').first().waitFor()
    await page.evaluate(() => { document.documentElement.className = 'dark exhentai' })
    await app(vm => vm.$refs.BookDetailDialogRef.openBookDetail(vm.bookList[0]))
    const cover = page.locator('.dialog-detail:visible .book-detail-cover')
    await cover.waitFor()
    await cover.click({ button: 'right' })
    await page.locator('.viewer-drawer:visible').waitFor()
    await page.locator('.drawer-thumbnail-content:visible').waitFor()
    assert.equal(await page.locator('#ComicRead[show]').count(), 0)

    const closeCallsBeforeComicRead = await page.evaluate(() => window.fixtureCalls.filter(call => call.channel === 'release-sendimagelock').length)
    await page.locator('.viewer-close-button').click()
    await page.locator('.viewer-drawer:visible').waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => window.fixtureCalls.filter(call => call.channel === 'release-sendimagelock').length), closeCallsBeforeComicRead + 1)
    await cover.click()
    await page.locator('#ComicRead[show]').waitFor()
    await page.waitForTimeout(1500)
    const readerScreenshot = path.join(screenshotDir, 'comicread-exhentai-desktop.png')
    await page.screenshot({ path: readerScreenshot })
    const screenshot = await sharp(readerScreenshot).raw().toBuffer({ resolveWithObject: true })
    const corner = [...screenshot.data.subarray(0, screenshot.info.channels)]
    assert.deepEqual(corner.slice(0, 3), [52, 53, 59])
    await page.locator('#ComicRead').click({ button: 'right' })
    await page.waitForFunction(() => !document.querySelector('#ComicRead[show]'))
    assert.equal(await page.evaluate(() => window.fixtureCalls.filter(call => call.channel === 'release-sendimagelock').length), closeCallsBeforeComicRead + 2)
  } finally {
    await browser.close()
  }
}
