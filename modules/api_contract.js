const success = data => {
  if (data && typeof data === 'object' && !Array.isArray(data)) return { ...data, ok: true, data }
  return { ok: true, data }
}

const failure = error => ({ ok: false, error: {
  code: error.code || error.message || 'REQUEST_FAILED',
  message: error.message || String(error),
  ...((error.details ?? error.detail) === undefined ? {} : { details: error.details ?? error.detail })
} })

module.exports = { success, failure }
