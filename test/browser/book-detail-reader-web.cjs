const assert = require('node:assert/strict')
const path = require('node:path')
const sharp = require('sharp')

module.exports = async ({ chromium, executablePath, baseUrl, screenshotDir }) => {
  const browser = await chromium.launch({ headless: true, executablePath })
  const page = await browser.newPage({ viewport: { width: 1320, height: 860 } })
  page.setDefaultTimeout(15000)
  const book = {
    id: 'book-1', filepath: 'C:/fixture/book-1.zip',
    title: 'Fixture title', title_jpn: 'Fixture title', coverPath: '/icon.png',
    type: 'zip', status: 'tagged', tags: {}, category: 'Non-H',
    pageCount: 2, filecount: 2, rating: 0, readCount: 0, mark: false,
    date: '2026-10-08', mtime: '2026-10-08', url: 'https://example.com/fixture', filesize: 12345
  }
  const setting = {
    language: 'zh-CN', theme: 'dark exhentai', library: 'C:/fixture', pageSize: 12,
    displayTitle: 'japaneseTitle', directEnter: 'detail', showTranslation: false,
    showComment: false, autoCheckUpdates: false, loadOnStart: false, viewerType: 'comicread',
    thumbnailColumn: 10, keepReadingProgress: false
  }
  await page.addInitScript(() => {
    window.EventSource = class {
      addEventListener () {}
      close () {}
    }
  })
  await page.route('**/api/v1/**', async route => {
    const endpoint = new URL(route.request().url()).pathname.slice('/api/v1'.length)
    const value = endpoint === '/auth/status' ? { required: false, authenticated: true }
      : endpoint === '/library/bootstrap' ? { setting, locale: 'zh-CN', translation: {}, lock: { locked: false } }
      : endpoint === '/library/books/book-1' ? book
      : endpoint === '/library/tags' ? {}
      : endpoint === '/library/reader' ? {
          images: [
            { id: 'page-1', index: 0, total: 2, width: 256, height: 256, filepath: '/icon.png' },
            { id: 'page-2', index: 1, total: 2, width: 256, height: 256, filepath: '/icon.png' }
          ],
          thumbnails: [
            { id: 'page-1', index: 0, total: 2, thumbId: 'thumb-1', thumbnailPath: '/icon.png', filepath: '/icon.png' },
            { id: 'page-2', index: 1, total: 2, thumbId: 'thumb-2', thumbnailPath: '/icon.png', filepath: '/icon.png' }
          ]
        }
      : null
    await route.fulfill({ json: { ok: true, data: value } })
  })

  try {
    await page.goto(`${baseUrl}/book-detail.html?bookId=book-1&navigationIds=book-1`)
    const cover = page.locator('.dialog-detail:visible .book-detail-cover')
    await cover.waitFor()
    await cover.click()
    await page.locator('#ComicRead[show]').waitFor()
    await page.locator('.comic-read-close-button').waitFor()
    assert.equal(await page.locator('.comic-read-close-button').isVisible(), true)
    assert.equal(await page.evaluate(() => document.documentElement.className), 'dark exhentai')

    const readerScreenshot = path.join(screenshotDir, 'comicread-exhentai.png')
    await page.screenshot({ path: readerScreenshot })
    const screenshot = await sharp(readerScreenshot).raw().toBuffer({ resolveWithObject: true })
    const corner = [...screenshot.data.subarray(0, screenshot.info.channels)]
    assert.deepEqual(corner.slice(0, 3), [52, 53, 59])

    await page.locator('.comic-read-close-button').click()
    await page.waitForFunction(() => !document.querySelector('#ComicRead[show]'))
    assert.equal(await page.locator('.comic-read-close-button').count(), 0)
  } finally {
    await browser.close()
  }
}
