const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { parse, compileScript } = require('@vue/compiler-sfc')
const { createSSRApp, h, ref } = require('vue')
const { createI18n } = require('vue-i18n')
const { renderToString } = require('vue/server-renderer')

test('AI Inspector displays structured diagnostics without request or raw-stream tabs', async () => {
  const helpers = await import('../src/audit/aiTrace.mjs')
  const batch = { runId: 'fixture-run', batchId: 'fixture-batch', phase: 'normalizing', batchIndex: 1, batchTotal: 1,
    requestId: 1, status: 'failed', errorCode: 'AI_INVALID_JSON', attempts: [{ attempt: 1, status: 'failed', complete: true, contentBytes: 7, streamBytes: 300 }] }
  const event = { seq: 3, runId: 'fixture-run', event: 'batch', batch }
  const { descriptor } = parse(fs.readFileSync(require.resolve('../src/AiInspectorApp.vue'), 'utf8'))
  const script = compileScript(descriptor, { id: 'ai-inspector', inlineTemplate: true }).content
    .replace(/import \{([^}]+)\} from ['"]([^'"]+)['"]/g, (_, bindings, source) =>
      `const {${bindings.replace(/\bas\b/g, ':')}} = require('${source}')`)
    .replace(/import (\w+) from ['"]([^'"]+)['"]/g, (_, name, source) => `const ${name} = require('${source}')`)
    .replace('export default', 'return')
  const component = new Function('require', script)(source => {
    if (source === './runtime/index.js') return { runtimeApi: { aiTrace: {} } }
    if (source === './audit/aiTrace.mjs') return { ...helpers, useAiTrace: () => ({ runId: ref('fixture-run'), runs: ref([]), run: ref({ status: 'failed' }), batches: ref([batch]), events: ref([event]), error: ref('') }) }
    if (source.endsWith('.vue')) return { render: () => null }
    if (source.startsWith('element-plus/es/locale/')) return {}
    return require(source)
  })
  const messages = require('../src/locales/zh-CN.json')
  const app = createSSRApp(component, { initialSelection: { runId: 'fixture-run', batchId: 'fixture-batch' } })
  app.use(createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': messages } }))
  for (const name of ['ElConfigProvider', 'ElSelect', 'ElOption', 'ElAlert', 'ElEmpty', 'ElTag', 'ElTabs', 'ElTabPane', 'ElInput', 'ElButton', 'ElCheckbox', 'ElRadioGroup', 'ElRadioButton']) {
    app.component(name, { props: ['label', 'name'], setup: (props, { slots }) => () => h('div', { 'data-component': name, 'data-name': props.name }, [props.label, slots.default?.()]) })
  }
  const html = await renderToString(app)
  assert.match(html, /data-name="events"/)
  assert.doesNotMatch(html, /data-name="messages"|data-name="raw"/)
  assert.doesNotMatch(html, /data-name="parsed"|data-name="validation"/, 'Missing final artifacts do not appear as empty tabs')
  assert.match(html, /&quot;seq&quot;:3/)
  assert.match(html, /&quot;contentBytes&quot;:7/)
  assert.match(html, /AI_INVALID_JSON/)
})
