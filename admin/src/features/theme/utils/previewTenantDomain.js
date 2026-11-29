/**
 * Devuelve un hostname público y limpio. No acepta rutas, credenciales ni puertos:
 * el valor se usa como identidad del tenant en la resolución multi-tenant.
 */
export const normalizeTenantHostname = value => {
  const raw = String(value || '').trim()

  if (!raw || /\s/.test(raw)) return ''

  const authority = raw.replace(/^https?:\/\//i, '').split('/')[0]
  if (authority.includes(':')) return ''

  try {
    const candidate = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw
    const parsed = new URL(candidate)

    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      (parsed.pathname && parsed.pathname !== '/') ||
      parsed.search ||
      parsed.hash
    ) {
      return ''
    }

    return parsed.hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

/**
 * Solo permite dominios de storefront activos del tenant autenticado.
 * No utiliza adminDomains ni el dominio de la plataforma como fallback.
 */
export const getActiveStorefrontDomain = domains => {
  if (!Array.isArray(domains)) return ''

  const eligible = domains
    .filter(
      domain =>
        domain &&
        domain.status === 'active' &&
        (!domain.sslStatus || ['active', 'not_required'].includes(domain.sslStatus)) &&
        (!domain.context || domain.context === 'storefront' || domain.context === 'both'),
    )
    .map(domain => ({
      hostname: normalizeTenantHostname(domain.normalizedHostname || domain.hostname),
      isPrimary: domain.isPrimary === true,
    }))
    .filter(domain => domain.hostname)

  const primaryDomains = eligible.filter(domain => domain.isPrimary)

  if (primaryDomains.length === 1) return primaryDomains[0].hostname
  if (primaryDomains.length > 1) return ''

  return eligible.length === 1 ? eligible[0].hostname : ''
}
