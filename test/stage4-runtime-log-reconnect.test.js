const test = require('node:test')
const assert = require('node:assert/strict')
const { createRuntimeLogServer } = require('./fixtures/runtime-log-server.cjs')

const connect = async (fixture, t) => {
  const response = await fetch(`${fixture.baseUrl}/api/v1/events`, { signal: AbortSignal.timeout(10000) })
  const reader = response.body.getReader()
  t.after(() => reader.cancel())
  const decoder = new TextDecoder()
  let pending = ''
  return async () => {
    for (;;) {
      const end = pending.indexOf('\n\n')
      if (end >= 0) {
        const frame = pending.slice(0, end)
        pending = pending.slice(end + 2)
        if (frame.startsWith('event: runtime:log\n')) return JSON.parse(frame.split('\ndata: ')[1])
      } else {
        const value = await reader.read()
        assert.equal(value.done, false, 'SSE remains open')
        pending += decoder.decode(value.value, { stream: true })
      }
    }
  }
}

test('runtime SSE replaces history on every connection and appends real identical entries', async t => {
  const fixture = await createRuntimeLogServer()
  t.after(() => fixture.close())
  const entry = fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
  assert.deepEqual((await (await fetch(`${fixture.baseUrl}/api/v1/runtime/logs`)).json()).data, [entry])
  for (let index = 0; index < 3; index++) {
    const next = await connect(fixture, t)
    assert.deepEqual(await next(), { type: 'snapshot', entries: [entry] })
    fixture.disconnect()
  }
  const next = await connect(fixture, t)
  assert.deepEqual(await next(), { type: 'snapshot', entries: [entry] })
  const identical = fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
  assert.deepEqual(identical, entry, 'Both writes really have identical fields')
  assert.deepEqual(await next(), identical, 'A live log is one append, even when all fields match')
})

test('runtime SSE settles history reads before live append without losing concurrent writes', async t => {
  const fixture = await createRuntimeLogServer()
  t.after(() => fixture.close())
  const entry = fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
  const gate = fixture.holdNextRead('events')
  const next = await connect(fixture, t)
  await gate.started
  fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
  fixture.appLogger.info('library', 'scan.start', '同毫秒相同内容')
  gate.release()
  assert.deepEqual(await next(), { type: 'snapshot', entries: [entry, entry, entry] }, 'The first snapshot includes writes made during its read')
  fixture.appLogger.info('library', 'scan.finish', '读取完成后实时追加')
  assert.equal((await next()).message, '读取完成后实时追加')
})
