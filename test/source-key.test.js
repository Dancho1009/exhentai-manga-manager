const test = require('node:test')
const assert = require('node:assert/strict')
const { extractMetadataSourceKey } = require('../modules/audit/utils.js')
const { resolveBoundSource } = require('../modules/audit/utils.js')

test('bound source uses saved key before URL and falls back only for an empty key', () => {
  assert.deepEqual(resolveBoundSource({ metadataKey: 'nhentai:582321', url: 'https://exhentai.org/g/123456/abcdef1234/' }), {
    provider: 'nhentai', sourceKey: 'nhentai:582321', id: '582321', token: null, url: 'https://nhentai.net/g/582321/'
  })
  assert.equal(resolveBoundSource({ metadataKey: 'ehentai:123456:ABCDEF1234', url: 'https://nhentai.net/g/1/' }).url, 'https://e-hentai.org/g/123456/abcdef1234/')
  assert.equal(resolveBoundSource({ url: 'https://nhentai.net/g/582321/' }).id, '582321')
  assert.equal(resolveBoundSource({ metadataKey: 'unsupported:key', url: 'https://nhentai.net/g/582321/' }), null)
})

test('source keys keep ExHentai and E-Hentai namespaces separate', () => {
  const exhentai = extractMetadataSourceKey('https://exhentai.org/g/1001/ABC123/')
  const ehentai = extractMetadataSourceKey('https://e-hentai.org/g/1001/ABC123/')

  assert.equal(exhentai, 'exhentai:1001:abc123')
  assert.equal(ehentai, 'ehentai:1001:abc123')
  assert.notEqual(exhentai, ehentai)
})

test('source keys normalize protocol, host case, query, fragment, token case, and trailing slash', () => {
  assert.equal(
    extractMetadataSourceKey('HTTP://EXHENTAI.ORG/g/1001/AbC123/?page=2#details'),
    'exhentai:1001:abc123'
  )
})

test('nHentai source keys contain only the gallery id', () => {
  assert.equal(extractMetadataSourceKey('https://nhentai.net/g/1001/?page=2#details'), 'nhentai:1001')
})

test('unsupported or malformed source URLs do not produce a source key', () => {
  for (const value of [
    'https://ehentai.org/g/1001/abc123/',
    'https://www.nhentai.net/g/1001/',
    'https://exhentai.org/g/0/abc123/',
    'https://exhentai.org/g/1001/',
    'https://nhentai.net/g/1001/abc123/',
    'file://exhentai.org/g/1001/abc123/',
    'https://example.com/?url=https://exhentai.org/g/1001/abc123/',
    'not a URL'
  ]) {
    assert.equal(extractMetadataSourceKey(value), null, value)
  }
})
