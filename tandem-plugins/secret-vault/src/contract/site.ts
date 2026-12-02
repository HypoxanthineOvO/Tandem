/** Normalize a URL or bare wildcard site to a hostname for vault metadata. */
export function normalizeSiteInput(raw: string): string {
  const trimmed = raw.trim().replace(/^\*\./, '')
  if (!trimmed) return ''
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed)
    return url.hostname.replace(/^(?:\*\.|www\.)/, '').replace(/\.$/, '')
  } catch (_invalidSite) {
    return trimmed
  }
}

/** Derive an alias from the first candidate that yields an ASCII slug. */
export function deriveAlias(...candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    const slug = candidate.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
      .replace(/[^a-z0-9_.-]+/g, '-').replace(/^[_.-]+|[_.-]+$/g, '').slice(0, 64).replace(/^[_.-]+|[_.-]+$/g, '')
    if (slug) return slug
  }
  return undefined
}

/** Derive an alias that does not collide with known aliases, names or ids. */
export function uniqueDerivedAlias(taken: Iterable<string>, ...candidates: string[]): string | undefined {
  const base = deriveAlias(...candidates)
  if (!base) return undefined
  const used = new Set<string>()
  for (const item of taken) if (item) used.add(item.toLowerCase())
  let candidate = base
  for (let index = 2; used.has(candidate.toLowerCase()); index++) {
    candidate = `${base}-${index}`
  }
  return candidate
}
