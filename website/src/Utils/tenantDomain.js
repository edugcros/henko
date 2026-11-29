/**
 * Normaliza un hostname de tenant. Este valor viaja en x-tenant-domain y
 * participa de la resolución del contexto multi-tenant.
 */
import { env } from '../config/env.js'

export const normalizeTenantDomain = value => {
  const raw = String(value || '').trim()

  if (!raw || /\s/.test(raw) || /[/:?#@]/.test(raw)) return ''

  try {
    const parsed = new URL('https://' + raw)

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

const PREVIEW_TENANT_DOMAIN_STORAGE_KEY = 'henko_preview_tenant_domain'

const readStoredPreviewTenantDomain = () => {
  try {
    return normalizeTenantDomain(
      window.sessionStorage.getItem(PREVIEW_TENANT_DOMAIN_STORAGE_KEY),
    )
  } catch {
    return ''
  }
}

const isPlatformHost = () => {
  const configuredPlatformDomain = normalizeTenantDomain(env.publicBaseDomain)
  const currentHostname = normalizeTenantDomain(window.location.hostname)

  return Boolean(configuredPlatformDomain && currentHostname === configuredPlatformDomain)
}

/**
 * Recupera la identidad de la tienda en una sesión de vista previa.
 *
 * El parámetro tenantDomain se origina en /theme-preview. React Router puede
 * quitar el query string al navegar a otra ruta interna; por eso conservamos
 * el dominio en sessionStorage (aislado por pestaña) durante esa navegación.
 *
 * Si se entra de nuevo a /theme-preview sin un dominio explícito, se limpia
 * cualquier contexto anterior para no reutilizar accidentalmente otro tenant.
 */
export const getPreviewTenantDomain = () => {
  if (typeof window === 'undefined') return ''

  const isPreviewEntryRoute = window.location.pathname === '/theme-preview'
  const params = new URLSearchParams(window.location.search)
  const hasExplicitDomain = params.has('tenantDomain')

  if (isPreviewEntryRoute || hasExplicitDomain) {
    const domain = normalizeTenantDomain(params.get('tenantDomain'))
    const storedDomain = readStoredPreviewTenantDomain()

    // En producción la sesión sólo puede iniciarse desde /theme-preview
    // servido por el dominio raíz de la plataforma. En las rutas siguientes,
    // el query debe coincidir con el valor ya guardado en esta pestaña.
    // Así un query arbitrario en el dominio de otro comercio no puede cambiar
    // la identidad del tenant.
    const canStartPreview =
      isPreviewEntryRoute && (!env.isProduction || isPlatformHost())
    const canUseExplicitDomain = canStartPreview || Boolean(domain && storedDomain === domain)

    if (!canUseExplicitDomain) {
      try {
        window.sessionStorage.removeItem(PREVIEW_TENANT_DOMAIN_STORAGE_KEY)
      } catch {
        // No bloquear la navegación si el navegador restringe sessionStorage.
      }
      return ''
    }

    try {
      if (domain) {
        window.sessionStorage.setItem(PREVIEW_TENANT_DOMAIN_STORAGE_KEY, domain)
      } else {
        window.sessionStorage.removeItem(PREVIEW_TENANT_DOMAIN_STORAGE_KEY)
      }
    } catch {
      // La vista previa sigue funcionando mientras el parámetro esté presente.
    }

    return domain
  }

  return readStoredPreviewTenantDomain()
}

/**
 * Identifica tanto la ruta inicial del diseñador como las rutas internas
 * abiertas desde ella en la misma pestaña.
 */
export const isTenantPreviewContext = () => {
  if (typeof window === 'undefined') return false

  return (
    window.location.pathname === '/theme-preview' ||
    Boolean(getPreviewTenantDomain())
  )
}
