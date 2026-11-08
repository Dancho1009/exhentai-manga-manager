const test = require('node:test')
const assert = require('node:assert/strict')
const { createTaskRegistry } = require('../modules/task_registry.js')

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('task registry tracks multiple tasks and removes terminal tasks', async () => {
  const registry = createTaskRegistry()
  registry.begin({ operationId: 'scan-1', module: 'library', task: 'scan', phase: 'starting', total: 2 })
  registry.begin({ operationId: 'metadata-1', module: 'metadata', task: 'refresh', phase: 'fetch', total: 1 })

  assert.deepEqual(registry.snapshot().tasks.map(task => task.operationId), ['scan-1', 'metadata-1'])
  registry.progress('scan-1', { phase: 'scan', completed: 1, total: 2, current: 'book.zip' })
  assert.equal(registry.snapshot().tasks.find(task => task.operationId === 'scan-1').current, 'book.zip')

  registry.finish('scan-1', { status: 'completed', completed: 2, total: 2 })
  registry.finish('metadata-1', { status: 'failed', errorCode: 'FETCH_FAILED' })
  registry.begin({ operationId: 'reader-1', module: 'reader', task: 'open', phase: 'open', total: 1 })
  registry.finish('reader-1', { status: 'cancelled' })
  assert.deepEqual(registry.snapshot().tasks, [])
})

test('task registry coalesces progress notifications within 100ms', async () => {
  const registry = createTaskRegistry()
  const snapshots = []
  registry.onChange(snapshot => snapshots.push(snapshot))
  registry.begin({ operationId: 'scan-1', module: 'library', task: 'scan', phase: 'starting', total: 100 })
  const beginCount = snapshots.length

  registry.progress('scan-1', { phase: 'scan', completed: 1, total: 100, current: '1.zip' })
  registry.progress('scan-1', { phase: 'scan', completed: 2, total: 100, current: '2.zip' })
  assert.equal(snapshots.length, beginCount)

  await wait(120)
  assert.equal(snapshots.length, beginCount + 1)
  assert.equal(snapshots.at(-1).tasks[0].completed, 2)
  assert.equal(snapshots.at(-1).tasks[0].current, '2.zip')
})

test('task registry accepts one cancel request and keeps the cancelling task visible', () => {
  const registry = createTaskRegistry()
  let cancelCalls = 0
  registry.begin({
    operationId: 'cancel-1',
    module: 'library',
    task: 'scan',
    phase: 'scan',
    total: 2,
    onCancel: () => { cancelCalls += 1 }
  })

  assert.equal(registry.snapshot().tasks[0].cancellable, true)
  assert.deepEqual(registry.requestCancel('cancel-1'), { status: 'cancelling' })
  assert.equal(cancelCalls, 1)
  assert.equal(registry.snapshot().tasks[0].status, 'cancelling')
  assert.deepEqual(registry.requestCancel('cancel-1'), { status: 'cancelling' })
  assert.equal(cancelCalls, 1)

  registry.progress('cancel-1', { phase: 'saving', completed: 1, cancellable: false })
  const task = registry.snapshot().tasks[0]
  assert.equal(task.status, 'cancelling')
  assert.equal(task.cancellable, false)
  assert.deepEqual(registry.requestCancel('cancel-1'), { status: 'cancelling' })

  registry.finish('cancel-1', { status: 'cancelled', completed: 1, total: 2 })
  assert.deepEqual(registry.requestCancel('cancel-1'), { status: 'not-found' })
})

test('task registry reports non-cancellable, missing, and invalid operation ids', () => {
  const registry = createTaskRegistry()
  registry.begin({ operationId: 'fixed-1', module: 'library', task: 'import-database' })
  assert.deepEqual(registry.requestCancel('fixed-1'), { status: 'not-cancellable' })
  assert.deepEqual(registry.requestCancel('missing'), { status: 'not-found' })
  assert.throws(() => registry.requestCancel(''), /INVALID_TASK_OPERATION_ID/)
  assert.throws(() => registry.requestCancel('x'.repeat(257)), /INVALID_TASK_OPERATION_ID/)
  assert.throws(() => registry.begin({ operationId: '' }), /INVALID_TASK_OPERATION_ID/)
})
