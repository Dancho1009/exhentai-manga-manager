const assert = require('node:assert/strict')
const path = require('node:path')
const { buildExecutionPreview } = require('../../modules/audit/review_validator.js')

module.exports = async ({ chromium, executablePath, baseUrl, imageDataUrl, screenshotDir }) => {
  const browser = await chromium.launch({ headless: true, executablePath })
  const page = await browser.newPage({ viewport: { width: 1320, height: 860 } })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.exposeFunction('fixtureExecutionPreview', ({ report, review }) => buildExecutionPreview({ taskType: 'anomaly', report, review }))
  await page.addInitScript(({ image }) => {
    const nhUrl = 'https://nhentai.net/g/599555/'
    const ehUrl = 'https://exhentai.org/g/3981890/533feb3a94/'
    const availability = { sites: { ehentai: { status: 'available' }, exhentai: { status: 'available' } } }
    const report = {
      reportId: 'metadata-source-report', executable: true, stale: false,
      summary: { libraryItems: 10, mangaRows: 10, anomalies: 10, anomalyBooks: 10, manualReviewAnomalies: 3, batchSafeAnomalies: 6 },
      anomalies: [
        { id: 'nh-incomplete', bookId: 'nh-book', filepath: 'C:/fixture/nh.zip', type: 'metadata-incomplete', severity: 'low', reason: 'NH metadata fields missing', actionPolicy: 'manual', evidence: { currentUrl: nhUrl } },
        { id: 'legacy-conflict', bookId: 'legacy-book', filepath: 'C:/fixture/legacy.zip', type: 'ehviewer-url-conflict-online', severity: 'critical', reason: 'Legacy source conflict', actionPolicy: 'manual', evidence: { currentUrl: nhUrl, currentAvailability: availability, ehviewer: { gid: '3981890', token: '533feb3a94' }, ehviewerAvailability: availability }, action: { type: 'repair-url', repairKind: 'identity-replacement', currentUrl: nhUrl, newUrl: ehUrl } },
        { id: 'unsupported', bookId: 'other-book', filepath: 'C:/fixture/other.zip', type: 'metadata-incomplete', severity: 'low', reason: 'Other metadata fields missing', actionPolicy: 'report-only', evidence: { currentUrl: 'https://example.com/book/1' } },
        ...['absent', 'invalid', 'conflict'].flatMap(status => [
          { id: `nh-${status}`, bookId: `nh-${status}`, filepath: `C:/fixture/nh-${status}.zip`, type: 'nhentai-meta-conflict', severity: 'high', reason: `meta.json ${status}`, actionPolicy: 'batch-safe',
            evidence: { currentUrl: ehUrl, boundSource: { provider: 'nhentai', sourceKey: 'nhentai:582321', id: '582321', token: null, url: 'https://nhentai.net/g/582321/' }, metaJson: { status: status === 'conflict' ? 'parsed' : status, id: status === 'conflict' ? '123456' : null, entryPath: status === 'absent' ? null : 'meta.json' } },
            action: { type: 'repair-nhentai-meta', repairKind: 'nhentai-meta-sync-from-current-source', identity: { id: '582321' }, entryPath: 'meta.json', targetExists: status !== 'absent' } },
          { id: `eh-${status}`, bookId: `eh-${status}`, filepath: `C:/fixture/eh-${status}.zip`, type: status === 'conflict' ? 'ehviewer-url-conflict' : `ehviewer-${status}`, severity: 'high', reason: `.ehviewer ${status}`, actionPolicy: 'batch-safe',
            evidence: { currentUrl: nhUrl, localPages: 99, boundSource: { provider: 'ehentai', sourceKey: 'exhentai:4055722:d7df36ff21', id: '4055722', token: 'd7df36ff21', url: 'https://exhentai.org/g/4055722/d7df36ff21/' } },
            action: { type: 'repair-ehviewer', repairKind: 'ehviewer-sync-to-current-metadata', identity: { gid: '4055722', token: 'd7df36ff21' }, pages: 12, entryPath: '.ehviewer' } }
        ]),
        { id: 'eh-readonly', bookId: 'eh-readonly', filepath: 'C:/fixture/eh-readonly.zip', type: 'ehviewer-invalid', severity: 'high', reason: 'Read-only .ehviewer preview', actionPolicy: 'report-only', evidence: { currentUrl: ehUrl, localPages: 5 } }
      ]
    }
    let review = { reportId: report.reportId, actionIds: [], manualActions: {}, selections: {} }
    window.fixtureCalls = []
    window.auditApi = {
      loadSetting: async () => ({ language: 'zh-CN', theme: 'dark', library: 'C:/fixture/Library' }),
      getLocale: async () => 'zh-CN',
      getWorkspaceState: async () => ({ activeTask: null, channels: { anomaly: { status: 'completed', latestReportId: report.reportId } }, lock: { locked: false } }),
      getReport: async type => type === 'anomaly' ? report : null,
      getReview: async () => review,
      getRuntimeLogs: async () => [], onState: () => () => {}, onRuntimeLog: () => () => {}, getRuntimeState: async () => ({ tasks: [] }), onRuntimeState: () => () => {}, cancelRuntimeTask: async () => ({ status: 'not-found' }),
      getBookPreview: async id => ({ id, title: 'Metadata source fixture', coverPath: image, url: id === 'other-book' ? 'https://example.com/book/1' : id === 'eh-readonly' ? ehUrl : nhUrl, filecount: 59 }),
      pageRecovery: { listLatest: async () => [], getLatest: async () => null },
      buildManualSourceAction: async request => {
        window.fixtureCalls.push({ type: 'build', request })
        const item = report.anomalies.find(value => value.id === request.anomalyId)
        return { type: 'repair-url', repairKind: 'manual-source-selection', source: request.source, anomalyId: item.id, bookId: item.bookId, filepath: item.filepath,
          expectedSize: 123, expectedMtimeMs: 456, currentUrl: item.evidence.currentUrl, newUrl: request.source === 'current' ? nhUrl : ehUrl }
      },
      saveReview: async (taskType, value) => { review = value; window.fixtureCalls.push({ type: 'save', taskType, review: value }); return value },
      getExecutionPreview: async request => {
        const preview = await window.fixtureExecutionPreview({ report, review })
        window.fixtureCalls.push({ type: 'execution-preview', request, preview })
        return preview
      },
      executeApproved: async request => {
        const selected = new Set(review.actionIds)
        window.fixtureCalls.push({ type: 'execute', request, actionIds: [...selected] })
        report.anomalies = report.anomalies.filter(item => !selected.has(item.id))
        review = { ...review, actionIds: [], manualActions: {} }
        return { repairedCount: selected.size, skippedCount: 0 }
      }
    }
  }, { image: imageDataUrl })
  const screenshots = []
  try {
    await page.goto(`${baseUrl}/audit.html`)
    const rows = page.locator('.el-table__body-wrapper .el-table__row')
    await rows.nth(0).click()
    const drawer = page.locator('.el-drawer:visible')
    const currentRadio = drawer.getByRole('radio', { name: /使用当前 URL 来源.*nHentai/ })
    assert.equal(await currentRadio.isDisabled(), false)
    assert.equal(await drawer.locator('.metadata-source-tag').innerText(), 'nHentai')
    assert.equal(await drawer.getByText('非 EH/EX 来源', { exact: true }).count(), 1)
    if (await drawer.locator('.auto-next-selection input').isChecked()) await drawer.locator('.auto-next-selection').click()
    await currentRadio.locator('..').click()
    await drawer.locator('.manual-source-alert').waitFor()
    await page.waitForFunction(() => window.fixtureCalls.some(call => call.type === 'save' && call.review.manualActions['nh-incomplete']?.newUrl === 'https://nhentai.net/g/599555/'))
    for (const viewport of [{ width: 1320, height: 860 }, { width: 820, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport)
      await drawer.locator('.manual-source-selection').scrollIntoViewIfNeeded()
      const bounds = await drawer.locator('.manual-source-selection').evaluate(node => ({ width: node.clientWidth, scroll: node.scrollWidth }))
      assert.ok(bounds.scroll <= bounds.width + 1, `Source controls overflow at ${viewport.width}: ${JSON.stringify(bounds)}`)
      const screenshot = path.join(screenshotDir, `metadata-source-${viewport.width}.png`)
      await page.screenshot({ path: screenshot })
      screenshots.push(screenshot)
    }
    await page.setViewportSize({ width: 1320, height: 860 })
    await drawer.locator('.el-drawer__close-btn').click()
    await rows.nth(1).click()
    assert.equal(await drawer.locator('.manual-source-alert').count(), 0)
    assert.equal(await drawer.getByText('非 EH/EX 来源', { exact: true }).count(), 1)
    await page.setViewportSize({ width: 390, height: 844 })
    await drawer.locator('.manual-source-selection').scrollIntoViewIfNeeded()
    const dualSourceBounds = await drawer.locator('.manual-source-selection').evaluate(node => ({ width: node.clientWidth, scroll: node.scrollWidth }))
    assert.ok(dualSourceBounds.scroll <= dualSourceBounds.width + 1, `Dual source controls overflow: ${JSON.stringify(dualSourceBounds)}`)
    const descriptionBounds = await drawer.locator('.anomaly-description').evaluate(node => ({ width: node.clientWidth, scroll: node.scrollWidth }))
    assert.ok(descriptionBounds.scroll <= descriptionBounds.width + 1, `Source URL details overflow: ${JSON.stringify(descriptionBounds)}`)
    const dualSourceScreenshot = path.join(screenshotDir, 'metadata-source-dual-390.png')
    await page.screenshot({ path: dualSourceScreenshot })
    screenshots.push(dualSourceScreenshot)
    await page.setViewportSize({ width: 1320, height: 860 })
    await drawer.getByRole('radio', { name: '使用 .ehviewer 来源', exact: true }).locator('..').click()
    await page.waitForFunction(() => window.fixtureCalls.some(call => call.type === 'save' && call.review.manualActions['legacy-conflict']?.source === 'ehviewer'))
    assert.equal(await drawer.getByRole('radio', { name: /使用当前 URL 来源.*nHentai/ }).isDisabled(), false)
    await drawer.locator('.el-drawer__close-btn').click()
    await rows.nth(2).click()
    assert.equal(await drawer.getByRole('radio', { name: /使用当前 URL 来源.*未支持的来源/ }).isDisabled(), true)

    // Reset the manual selections before exercising the real file approval components.
    await page.reload()
    const fileDrawer = page.locator('.el-drawer:visible')
    for (const status of ['absent', 'invalid', 'conflict']) {
      await rows.filter({ hasText: `C:/fixture/nh-${status}.zip` }).click()
      await fileDrawer.locator('.nhentai-meta-recovery-content').waitFor()
      assert.equal(await fileDrawer.locator('.nhentai-meta-recovery-content').textContent(), '{\n  "id": 582321\n}\n')
      assert.equal(await fileDrawer.locator('.metadata-source-tag').innerText(), 'nHentai')
      assert.ok((await fileDrawer.locator('.nhentai-meta-recovery-preview').innerText()).includes({ absent: '缺少 meta.json', invalid: 'meta.json 无效', conflict: '123456' }[status]))
      assert.equal(await fileDrawer.locator('.manual-source-selection').count(), 0)
      await fileDrawer.locator('.el-drawer__close-btn').click()
      await rows.filter({ hasText: `C:/fixture/eh-${status}.zip` }).click()
      await fileDrawer.locator('.ehviewer-recovery-content').waitFor()
      assert.equal(await fileDrawer.locator('.ehviewer-recovery-content').textContent(), 'VERSION2\n00000000\n4055722\nd7df36ff21\n1\n-1\n-1\n12\n')
      assert.equal(await fileDrawer.locator('.ehviewer-recovery-meta .el-link').innerText(), 'https://exhentai.org/g/4055722/d7df36ff21/')
      assert.equal(await fileDrawer.locator('.manual-source-selection').count(), 0)
      await fileDrawer.locator('.el-drawer__close-btn').click()
    }
    await rows.filter({ hasText: 'C:/fixture/eh-readonly.zip' }).click()
    await fileDrawer.locator('.ehviewer-recovery-content').waitFor()
    assert.ok((await fileDrawer.locator('.ehviewer-recovery-content').textContent()).includes('3981890\n533feb3a94'))
    assert.equal(await fileDrawer.locator('.file-repair-approval').count(), 0)
    await fileDrawer.locator('.el-drawer__close-btn').click()

    for (const [id, countLabel] of [['nh-absent', '修复 meta.json'], ['eh-conflict', '重建 .ehviewer']]) {
      await rows.filter({ hasText: `C:/fixture/${id}.zip` }).click()
      const approval = fileDrawer.locator('.file-repair-approval')
      await approval.click()
      await page.waitForFunction(id => window.fixtureCalls.some(call => call.type === 'save' && call.review.actionIds.includes(id)), id)
      assert.equal(await approval.locator('input').isChecked(), true)
      await approval.click()
      await page.waitForFunction(() => window.fixtureCalls.filter(call => call.type === 'save').at(-1)?.review.actionIds.length === 0)
      assert.equal(await page.getByRole('button', { name: '执行已审批修复（0）', exact: true }).isDisabled(), true)
      await approval.click()
      await page.waitForFunction(id => window.fixtureCalls.filter(call => call.type === 'save').at(-1)?.review.actionIds.includes(id), id)
      await fileDrawer.locator('.el-drawer__close-btn').click()
      await page.getByRole('button', { name: '执行已审批修复（1）', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '确认执行异常修复', exact: true })
      await dialog.waitFor()
      const valueFor = label => dialog.locator('.el-descriptions__cell').filter({ hasText: label }).locator('..').locator('.el-descriptions__content')
      assert.equal(await valueFor(countLabel).innerText(), '1')
      assert.equal(await valueFor('已批准异常修复').innerText(), '1')
      assert.equal(await valueFor('更换 Gallery 身份').innerText(), '0')
      assert.equal(await dialog.locator('.risk-confirmation').count(), 0)
      const confirm = dialog.getByRole('button', { name: '执行异常修复', exact: true })
      assert.equal(await confirm.isDisabled(), false)
      await confirm.click()
      await page.waitForFunction(id => window.fixtureCalls.some(call => call.type === 'execute' && call.actionIds.length === 1 && call.actionIds[0] === id), id)
      await page.getByText('执行完成，共处理 1 项', { exact: true }).last().waitFor()
      await rows.filter({ hasText: `C:/fixture/${id}.zip` }).waitFor({ state: 'detached' })
    }
    assert.deepEqual(errors, [])
    return { result: 'Manual source selection preserved; bound EH/NH file previews, individual approvals, real execution counts and confirmation buttons verified', screenshots, errors }
  } finally {
    await browser.close()
  }
}
