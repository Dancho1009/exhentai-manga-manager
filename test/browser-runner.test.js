const test = require('node:test')
const assert = require('node:assert/strict')
const { availableScripts, parseArgs, resolveScripts } = require('../scripts/browser-smoke.cjs')

test('browser runner exposes the existing fixture scripts and parses selection options', () => {
  const scripts = availableScripts()
  assert.ok(scripts.includes('startup-loading'))
  assert.ok(scripts.includes('book-list-view'))
  assert.deepEqual(parseArgs(['--script', 'startup-loading,book-list-view', '--base-url', 'http://fixture', '--output', 'artifacts/browser']), {
    scripts: ['startup-loading', 'book-list-view'], baseUrl: 'http://fixture', output: require('node:path').resolve('artifacts/browser'),
    channel: undefined, executablePath: undefined, list: false
  })
})

test('browser runner rejects unknown fixture scripts before launching a browser', () => {
  assert.throws(() => resolveScripts(['missing-fixture']), /Unknown browser smoke script: missing-fixture/)
})
