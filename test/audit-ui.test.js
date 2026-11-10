const test = require('node:test')
const assert = require('node:assert/strict')
const { buildExecutionPreview, normalizeAnomalyReview } = require('../modules/audit/review_validator.js')

test('approves NH file repairs and counts them independently of Gallery replacement', () => {
  const report = { reportId: 'file-repair', executable: true, anomalies: [
    { id: 'nh', bookId: 'nh-book', type: 'nhentai-meta-conflict', action: { type: 'repair-nhentai-meta', repairKind: 'nhentai-meta-sync-from-current-source', identity: { id: '582321' }, entryPath: 'meta.json' } },
    { id: 'eh', bookId: 'eh-book', type: 'ehviewer-url-conflict', action: { type: 'repair-ehviewer', identity: { gid: '123456', token: 'abcdef1234' }, repairKind: 'ehviewer-sync-to-current-metadata' } },
    { id: 'replace', bookId: 'replacement-book', action: { type: 'repair-url', repairKind: 'identity-replacement', newUrl: 'https://nhentai.net/g/1/' } }
  ] }
  const review = { reportId: report.reportId, actionIds: ['nh'] }
  assert.doesNotThrow(() => normalizeAnomalyReview(report, review))
  const preview = buildExecutionPreview({ taskType: 'anomaly', report, review })
  assert.equal(preview.selectedCount, 1)
  assert.equal(preview.nhentaiMetaRepairCount, 1)
  assert.equal(preview.ehviewerRebuildCount, 0)
  assert.equal(preview.identityReplacementCount, 0)
  assert.equal(preview.orphanMetadataCount, 0)
  const mixed = buildExecutionPreview({ taskType: 'anomaly', report, review: { ...review, actionIds: ['nh', 'eh', 'replace'] } })
  assert.equal(mixed.selectedCount, 3)
  assert.equal(mixed.nhentaiMetaRepairCount, 1)
  assert.equal(mixed.ehviewerRebuildCount, 1)
  assert.equal(mixed.identityReplacementCount, 1)
})

test('execution confirmation renders NH file counts without the Gallery risk checkbox', async () => {
  const fs = require('node:fs')
  const { parse, compileScript } = require('@vue/compiler-sfc')
  const { createSSRApp, h } = require('vue')
  const { createI18n } = require('vue-i18n')
  const { renderToString } = require('vue/server-renderer')
  const { descriptor } = parse(fs.readFileSync(require.resolve('../src/audit/AuditExecutionConfirmDialog.vue'), 'utf8'))
  const script = compileScript(descriptor, { id: 'execution-confirm', inlineTemplate: true }).content
    .replace(/import \{([^}]+)\} from ['"]([^'"]+)['"]/g, (_, bindings, source) =>
      `const {${bindings.replace(/\bas\b/g, ':')}} = require('${source}')`)
    .replace('export default', 'return')
  const component = new Function('require', script)(require)
  for (const locale of ['zh-CN', 'zh-TW', 'en-US']) {
    const messages = require(`../src/locales/${locale}.json`)
    const preview = { taskType: 'anomaly', selectedCount: 1, nhentaiMetaRepairCount: 1, identityReplacementCount: 0, orphanMetadataCount: 0 }
    const render = async value => {
      const app = createSSRApp(component, { modelValue: true, preview: value })
      app.use(createI18n({ legacy: false, locale, messages: { [locale]: messages } }))
      for (const name of ['ElDialog', 'ElAlert', 'ElDescriptions', 'ElDescriptionsItem', 'ElCheckbox', 'ElButton', 'ElTable', 'ElTableColumn']) {
        app.component(name, { props: ['label', 'disabled', 'title'], setup: (props, { slots }) => () =>
          h(name === 'ElButton' ? 'button' : name === 'ElCheckbox' ? 'label' : 'div',
            { 'data-component': name, disabled: props.disabled }, [props.title, props.label, slots.default?.(), slots.footer?.()]) })
      }
      return renderToString(app)
    }
    assert.equal(typeof messages.audit.nhentaiMetaRepairs, 'string')
    const html = await render(preview)
    assert.ok(html.includes(messages.audit.nhentaiMetaRepairs), locale)
    assert.ok(html.replace(/<[^>]*>/g, '').includes(`${messages.audit.nhentaiMetaRepairs}1`), locale)
    assert.ok(!html.includes('data-component="ElCheckbox"'), locale)
    assert.ok(!html.includes('disabled'), locale)
    assert.equal(typeof messages.audit.confirmSourceFileWarning, 'string')
    assert.ok(html.includes(messages.audit.confirmSourceFileWarning), locale)
    const ehOnly = await render({ ...preview, nhentaiMetaRepairCount: 0, ehviewerRebuildCount: 1 })
    assert.ok(ehOnly.includes(messages.audit.confirmSourceFileWarning), locale)
    assert.ok(!ehOnly.includes('data-component="ElCheckbox"'), locale)
    const withReplacement = await render({ ...preview, selectedCount: 2, identityReplacementCount: 1 })
    assert.ok(withReplacement.includes('data-component="ElCheckbox"'), locale)
    assert.ok(withReplacement.includes('disabled'), locale)
    assert.ok(withReplacement.includes(messages.audit.confirmAnomalyWarning), locale)
    const withOrphan = await render({ ...preview, selectedCount: 2, orphanMetadataCount: 1 })
    assert.ok(withOrphan.includes('data-component="ElCheckbox"'), locale)
  }
})

test('targeted .ehviewer verification rechecks existing actions and report-only anomalies', async () => {
  const { collectOnlineSourceBookIds, summarizeOnlineSourceDecisions } = await import('../src/audit/anomalyOnlineSelection.mjs')
  const ids = collectOnlineSourceBookIds([
    { type: 'ehviewer-source-recoverable', bookId: 'recoverable', action: { type: 'repair-url' } },
    { type: 'ehviewer-url-conflict', bookId: 'conflict', action: null },
    { type: 'ehviewer-invalid', bookId: 'invalid', action: { type: 'repair-ehviewer' } },
    { type: 'ehviewer-source-recoverable', bookId: 'recoverable', action: null },
    { type: 'scan-page-count-stale', bookId: 'local-only', action: null },
    { type: 'ehviewer-url-conflict', bookId: null, action: null }
  ])

  assert.deepEqual(ids, ['recoverable', 'conflict', 'invalid'])

  assert.deepEqual(summarizeOnlineSourceDecisions([
    { type: 'ehviewer-url-conflict-online', recommendedAction: 'manual-review', action: null },
    { type: 'ehviewer-url-conflict-online', recommendedAction: 'no-action', action: null },
    { type: 'ehviewer-url-conflict-online', recommendedAction: 'repair-url-after-approval', action: { type: 'repair-url' } },
    { type: 'ehviewer-url-conflict', recommendedAction: 'online-source-check', action: null }
  ]), { total: 3, actionable: 1, manualReview: 1, inconclusive: 1 })
})

test('anomaly detail navigation follows the filtered order and stops at both ends', async () => {
  const { getAnomalyNavigation } = await import('../src/audit/anomalyNavigation.mjs')
  const items = [{ id: 'first' }, { id: 'middle' }, { id: 'last' }]
  assert.deepEqual(getAnomalyNavigation(items, 'first'), {
    index: 0,
    current: items[0],
    previous: null,
    next: items[1],
    position: { current: 1, total: 3 }
  })
  assert.deepEqual(getAnomalyNavigation(items, 'middle'), {
    index: 1,
    current: items[1],
    previous: items[0],
    next: items[2],
    position: { current: 2, total: 3 }
  })
  assert.deepEqual(getAnomalyNavigation(items, 'last'), {
    index: 2,
    current: items[2],
    previous: items[1],
    next: null,
    position: { current: 3, total: 3 }
  })
  assert.equal(getAnomalyNavigation(items, 'missing').position, null)
})

test('page recovery selection updates one row without losing previous rows', async () => {
  const { mergePageRecoveryPageSelection, togglePageRecoverySelection } = await import('../src/audit/pageRecoverySelection.mjs')
  assert.deepEqual(togglePageRecoverySelection([], 'book:1', true), ['book:1'])
  assert.deepEqual(togglePageRecoverySelection(['book:1'], 'book:2', true), ['book:1', 'book:2'])
  assert.deepEqual(togglePageRecoverySelection(['book:1', 'book:2'], 'book:1', false), ['book:2'])
  assert.deepEqual(mergePageRecoveryPageSelection(['book:1', 'book:3'], ['book:1', 'book:2'], ['book:2']), ['book:3', 'book:2'])
  assert.deepEqual(mergePageRecoveryPageSelection(['book:1', 'book:2'], ['book:1', 'book:2'], []), [])
})
