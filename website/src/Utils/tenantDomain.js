/**
 * Normaliza un hostname de tenant. Este valor viaja en x-tenant-domain y
 * participa de la resolución del contexto multi-tenant.
 */
export const normalizeTenantDomain = value => {
  const raw = String(value || '').trim()

  if (!raw || /\s/.test(raw) || /[/:?#@]/.test(raw)) return ''

  try {
    const parsed = new URL(\`https://\${raw}\`)

    if (
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      parsed.hostname.toLowerCase() !== raw.toLowerCase()
    ) {
      return ''
    }

    return parsed.hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

/**
 * En /theme-preview el hostname real es el de la plataforma. La identidad de
 * tienda debe venir del dominio activo enviado por el panel; si falta o no es
 * válido, se falla cerrado y nunca se usa el hostname de Henkart como fallback.
 */
export const getPreviewTenantDomain = () => {
  if (typeof window === 'undefined' || window.location.pathname !== '/theme-preview') {
    return ''
  }

  const params = new URLSearchParams(window.location.search)
  return normalizeTenantDomain(params.get('tenantDomain'))
}
