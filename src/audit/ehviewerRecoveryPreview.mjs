const EHENTAI_HOSTS = new Set(['e-hentai.org', 'exhentai.org'])

export const extractEhviewerIdentity = value => {
  try {
    const parsed = new URL(String(value || '').trim())
    if (!['http:', 'https:'].includes(parsed.protocol)) return null
    if (!EHENTAI_HOSTS.has(parsed.hostname.toLowerCase())) return null
    const match = parsed.pathname.match(/^\/g\/(\d+)\/([0-9a-f]{10})(?:\/|$)/i)
    return match ? { gid: match[1], token: match[2].toLowerCase() } : null
  } catch {
    return null
  }
}

export const buildEhviewerRecoveryPreview = ({ identity = null, url, pages } = {}) => {
  identity = identity || extractEhviewerIdentity(url)
  const normalizedPages = Number(pages)
  if (!identity || !Number.isSafeInteger(normalizedPages) || normalizedPages <= 0) return null
  return {
    format: 'VERSION2',
    sourceUrl: String(url || '').trim(),
    ...identity,
    pages: normalizedPages,
    content: `VERSION2\n00000000\n${identity.gid}\n${identity.token}\n1\n-1\n-1\n${normalizedPages}\n`
  }
}

export const buildNhentaiMetaRecoveryPreview = ({ identity }) => ({
  content: JSON.stringify({ id: Number(identity.id) }, null, 2) + '\n'
})
