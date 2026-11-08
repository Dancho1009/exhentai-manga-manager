const { beijingLogTimestamp } = require('./log_time.js')

const STATUSES = new Set(['running', 'cancelling', 'completed', 'failed', 'cancelled'])
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
const text = (value, fallback = null) => typeof value === 'string' && value.length <= 256 ? value : fallback
const validateOperationId = operationId => {
  if (typeof operationId !== 'string' || !operationId || operationId.length > 256) throw new Error('INVALID_TASK_OPERATION_ID')
  return operationId
}

const createTaskRegistry = ({ now = Date.now, broadcastIntervalMs = 100 } = {}) => {
  const tasks = new Map()
  const listeners = new Set()
  let timer = null
  let pending = false

  const snapshot = () => ({
    at: beijingLogTimestamp(now()),
    tasks: [...tasks.values()].map(({ state }) => ({ ...state }))
  })
  const emit = () => {
    timer = null
    if (!pending) return
    pending = false
    const value = snapshot()
    for (const listener of listeners) listener(value)
  }
  const notify = immediate => {
    if (immediate) {
      if (timer) clearTimeout(timer)
      timer = null
      pending = false
      const value = snapshot()
      for (const listener of listeners) listener(value)
      return
    }
    pending = true
    if (timer) return
    timer = setTimeout(emit, broadcastIntervalMs)
    timer.unref?.()
  }
  const requireOperation = operationId => {
    validateOperationId(operationId)
    const entry = tasks.get(operationId)
    if (!entry) throw new Error('TASK_NOT_FOUND')
    return entry
  }

  return {
    begin: ({ operationId, module, task, phase = 'starting', total = 0, onCancel } = {}) => {
      validateOperationId(operationId)
      if (tasks.has(operationId)) throw new Error('TASK_ALREADY_RUNNING')
      const state = {
        operationId,
        module: text(module, ''),
        task: text(task, ''),
        status: 'running',
        cancellable: typeof onCancel === 'function',
        phase: text(phase, 'starting'),
        completed: 0,
        total: count(total),
        current: null,
        startedAt: beijingLogTimestamp(now())
      }
      tasks.set(operationId, { state, onCancel: typeof onCancel === 'function' ? onCancel : null })
      notify(true)
      return { ...state }
    },
    progress: (operationId, patch = {}) => {
      const { state } = requireOperation(operationId)
      if (patch.phase !== undefined) state.phase = text(patch.phase, state.phase)
      if (patch.completed !== undefined) state.completed = count(patch.completed)
      if (patch.total !== undefined) state.total = count(patch.total)
      if (patch.current !== undefined) state.current = patch.current === null ? null : text(patch.current, state.current)
      if (patch.cancellable !== undefined) state.cancellable = Boolean(patch.cancellable)
      if (patch.cancellable === false) notify(true)
      else notify(false)
      return { ...state }
    },
    requestCancel: operationId => {
      validateOperationId(operationId)
      const entry = tasks.get(operationId)
      if (!entry) return { status: 'not-found' }
      if (entry.state.status === 'cancelling') return { status: 'cancelling' }
      if (entry.state.status !== 'running' || !entry.state.cancellable || !entry.onCancel) return { status: 'not-cancellable' }
      entry.state.status = 'cancelling'
      entry.onCancel()
      notify(true)
      return { status: 'cancelling' }
    },
    finish: (operationId, patch = {}) => {
      const { state } = requireOperation(operationId)
      const status = patch.status || 'completed'
      if (!STATUSES.has(status) || status === 'running' || status === 'cancelling') throw new Error('INVALID_TASK_STATUS')
      const finished = { ...state, ...patch, status }
      tasks.delete(operationId)
      notify(true)
      return finished
    },
    snapshot,
    onChange: listener => {
      if (typeof listener !== 'function') throw new Error('INVALID_TASK_LISTENER')
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}

module.exports = { createTaskRegistry }
