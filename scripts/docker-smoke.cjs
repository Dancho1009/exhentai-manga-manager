const { setTimeout: delay } = require('node:timers/promises')

const runSmoke = async ({ baseUrl = process.env.SMOKE_BASE_URL || 'http://127.0.0.1:8080', token = process.env.WEB_AUTH_TOKEN || '', attempts = Number(process.env.SMOKE_ATTEMPTS || 30), intervalMs = Number(process.env.SMOKE_INTERVAL_MS || 2000), fetchImpl = fetch } = {}) => {
  const base = String(baseUrl).replace(/\/+$/, '')
  const authorization = token ? { Authorization: `Basic ${Buffer.from(`smoke:${token}`).toString('base64')}` } : {}
  const request = (route, options = {}, authenticated = true) => fetchImpl(`${base}${route}`, {
    ...options, headers: { ...(authenticated ? authorization : {}), ...(options.headers || {}) }
  })
  let health
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await request('/api/v1/healthz')
      const value = await response.json()
      if (response.ok && value.ok === true && value.status === 'ok') {
        health = value
        break
      }
    } catch {}
    if (attempt + 1 < attempts) await delay(intervalMs)
  }
  if (!health) throw new Error('WEB_HEALTH_TIMEOUT')

  if (token) {
    const unauthorized = await request('/api/v1/audit/state', {}, false)
    if (unauthorized.status !== 401) throw new Error(`WEB_AUTH_CHECK_FAILED:${unauthorized.status}`)
  }
  const state = await request('/api/v1/audit/state')
  if (!state.ok) throw new Error(`WEB_API_CHECK_FAILED:${state.status}`)
  const runtime = await request('/api/v1/runtime')
  if (!runtime.ok) throw new Error(`WEB_RUNTIME_CHECK_FAILED:${runtime.status}`)

  const controller = new AbortController()
  const events = await request('/api/v1/events', { signal: controller.signal })
  if (!events.ok || !events.body) throw new Error(`WEB_SSE_CHECK_FAILED:${events.status}`)
  const reader = events.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (!buffer.includes('event: audit:state') || !buffer.includes('event: ai:state')) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    await reader.cancel()
    controller.abort()
  }
  if (!buffer.includes('event: audit:state') || !buffer.includes('event: ai:state')) throw new Error('WEB_SSE_EVENTS_MISSING')
  return { health: health.status, state: state.status, runtime: runtime.status, events: ['audit:state', 'ai:state'] }
}

if (require.main === module) {
  runSmoke().then(result => {
    console.log(JSON.stringify(result))
  }).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { runSmoke }
