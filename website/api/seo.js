const PLATFORM_HOST = 'henkart.com.ar'
const DEFAULT_API_BASE = 'https://api.henkart.com.ar/api'
const REQUEST_TIMEOUT_MS = 5000
const DEFAULT_STORE_NAME = 'Mi Tienda'

const normalizeHost = value =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/^www\./, '')

const escapeHtml = value =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

const stripMarkup = value =>
  String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const safeText = (value, fallback, maxLength) =>
  (stripMarkup(value) || fallback).slice(0, maxLength)

const safeImageUrl = value => {
  const candidate = typeof value === 'string' ? value : value?.url
  if (typeof candidate !== 'string') return ''
  try {
    const url = new URL(candidate)
    return url.protocol === 'https:' ? url.toString() : ''
  } catch {
    return ''
  }
}

const getApiBase = () => {
  const configured = String(process.env.HENKO_API_BASE_URL || DEFAULT_API_BASE).trim()
  return configured.replace(/\/+$/, '')
}

const setMeta = (html, attribute, key, content) => {
  if (!content) return html
  const matcher = new RegExp(
    '<meta\\b(?=[^>]*\\b' + attribute + '="' + key + '")[^>]*>',
    'i',
  )
  const tag =
    '<meta ' +
    attribute +
    '="' +
    escapeHtml(key) +
    '" content="' +
    escapeHtml(content) +
    '" />'
  return matcher.test(html) ? html.replace(matcher, tag) : html.replace('</head>', '  ' + tag + '\n</head>')
}

const removeMeta = (html, attribute, key) => {
  const matcher = new RegExp('<meta\\b(?=[^>]*\\b' + attribute + '="' + key + '")[^>]*>\\s*', 'i')
  return html.replace(matcher, '')
}

const setLink = (html, rel, href) => {
  const matcher =
    rel === 'icon'
      ? /<link\b(?=[^>]*\brel=["']icon["'])[^>]*>/i
      : /<link\b(?=[^>]*\brel=["']apple-touch-icon["'])[^>]*>/i
  const tag = '<link rel="' + rel + '" href="' + escapeHtml(href) + '" />'
  return matcher.test(html) ? html.replace(matcher, tag) : html.replace('</head>', '  ' + tag + '\n</head>')
}

const removeLink = (html, rel) => {
  const matcher =
    rel === 'icon'
      ? /<link\b(?=[^>]*\brel=["']icon["'])[^>]*>\s*/i
      : /<link\b(?=[^>]*\brel=["']apple-touch-icon["'])[^>]*>\s*/i
  return html.replace(matcher, '')
}

const setTitle = (html, title) => {
  const tag = '<title>' + escapeHtml(title) + '</title>'
  const matcher = /<title\b[^>]*>[\s\S]*?<\/title>/i
  return matcher.test(html) ? html.replace(matcher, tag) : html.replace('</head>', '  ' + tag + '\n</head>')
}

const setCanonical = (html, canonical) => {
  const tag = '<link rel="canonical" href="' + escapeHtml(canonical) + '" />'
  const matcher = /<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>/i
  return matcher.test(html) ? html.replace(matcher, tag) : html.replace('</head>', '  ' + tag + '\n</head>')
}

const matchesActiveStoreDomain = (tenant, hostname) => {
  const matches = value => {
    if (typeof value === 'string') return normalizeHost(value) === hostname
    if (!value || value.status !== 'active') return false
    if (String(value.context || 'storefront').toLowerCase() === 'admin') return false
    return [value.hostname, value.normalizedHostname].some(domain => normalizeHost(domain) === hostname)
  }

  const storeDomains = Array.isArray(tenant?.domains) ? tenant.domains : []
  const sharedAdminDomains = Array.isArray(tenant?.adminDomains)
    ? tenant.adminDomains.filter(domain => domain?.context === 'both')
    : []

  return [...storeDomains, ...sharedAdminDomains].some(matches)
}

const fetchJson = async (url, headers = {}) => {
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: 'no-store',
  })
  if (!response.ok) return null
  return response.json()
}

const resolveStore = async hostname => {
  const base = getApiBase()
  const query = new URLSearchParams({ domains: hostname })
  const resolution = await fetchJson(base + '/tenants/resolve?' + query.toString())
  const tenant = resolution?.data
  // La API publica el comercio como tenantId, no como _id. Buscar sólo _id dejaba a todas las
  // tiendas sin reconocer, y por lo tanto con noindex.
  const tenantId = tenant?.tenantId || tenant?._id
  if (!resolution?.success || !tenantId || !matchesActiveStoreDomain(tenant, hostname)) return null

  const themeResponse = await fetchJson(base + '/theme/public/' + encodeURIComponent(tenantId))
  if (!themeResponse?.success || !themeResponse?.data) return null

  return { theme: themeResponse.data, tenantName: tenant.name, apiBase: base }
}

const resolveProduct = async ({ apiBase, hostname, productSlug }) => {
  const productResponse = await fetchJson(
    apiBase + '/product/' + encodeURIComponent(productSlug),
    { 'x-tenant-domain': hostname },
  )
  return productResponse?.success ? productResponse.data : null
}

const firstProductImage = product => {
  const candidates = [
    ...(Array.isArray(product?.images) ? product.images : []),
    product?.image,
    product?.thumbnail,
  ]
  for (const candidate of candidates) {
    const url = safeImageUrl(candidate)
    if (url) return url
  }
  return ''
}

const buildStoreMetadata = ({ hostname, pathname, theme, tenantName, product }) => {
  // Un tema sin personalizar trae el nombre de fábrica: ahí vale el nombre real del comercio.
  const themeName = safeText(theme?.general?.storeName, '', 100)
  const customName = themeName === DEFAULT_STORE_NAME ? '' : themeName
  const storeName = customName || safeText(tenantName, themeName || 'Tienda online', 100)
  const tagline = safeText(theme?.general?.tagline, '', 200)
  const storeDescription = safeText(
    theme?.footer?.description || tagline,
    'Conocé los productos de ' + storeName + '.',
    320,
  )
  const canonical = 'https://' + hostname + (pathname || '/')
  const isProduct = Boolean(product)
  const productName = product?.name || product?.title

  const title = isProduct
    ? safeText(product?.seo?.metaTitle || productName, storeName, 160)
    : pathname === '/'
      ? tagline
        ? storeName + ' | ' + tagline
        : storeName
      : storeName

  const description = isProduct
    ? safeText(
        product?.seo?.metaDescription || product?.seo?.shortDescription || product?.description,
        storeDescription,
        320,
      )
    : storeDescription

  const image = isProduct
    ? firstProductImage(product)
    : safeImageUrl(theme?.header?.logo) || safeImageUrl(theme?.general?.favicon)
  const favicon = safeImageUrl(theme?.general?.favicon)

  return {
    title,
    description,
    canonical,
    image,
    favicon,
    siteName: storeName,
    type: isProduct ? 'product' : 'website',
  }
}

const injectMetadata = (html, metadata, noindex = false) => {
  let output = setTitle(html, metadata.title)
  output = setMeta(output, 'name', 'description', metadata.description)
  output = setMeta(output, 'property', 'og:type', metadata.type)
  output = setMeta(output, 'property', 'og:site_name', metadata.siteName)
  output = setMeta(output, 'property', 'og:title', metadata.title)
  output = setMeta(output, 'property', 'og:description', metadata.description)
  output = setMeta(output, 'name', 'twitter:card', 'summary_large_image')
  output = setMeta(output, 'name', 'twitter:title', metadata.title)
  output = setMeta(output, 'name', 'twitter:description', metadata.description)

  if (metadata.image) {
    output = setMeta(output, 'property', 'og:image', metadata.image)
    output = setMeta(output, 'name', 'twitter:image', metadata.image)
  } else {
    output = removeMeta(output, 'property', 'og:image')
    output = removeMeta(output, 'name', 'twitter:image')
  }

  if (metadata.favicon) {
    output = setLink(output, 'icon', metadata.favicon)
  } else {
    output = removeLink(output, 'icon')
    output = removeLink(output, 'apple-touch-icon')
  }

  output = setCanonical(output, metadata.canonical)
  output = setMeta(output, 'property', 'og:url', metadata.canonical)
  if (noindex) output = setMeta(output, 'name', 'robots', 'noindex, nofollow')
  return output
}

// El HTML se pide por el dominio con el que entró la visita. VERCEL_URL no sirve: es la
// dirección interna del deploy, Vercel la protege con login y contesta su propia pantalla con
// un 200, que terminaba publicada en todas las tiendas.
const loadStaticHtml = async host => {
  const response = await fetch('https://' + host + '/index.html', {
    headers: { Accept: 'text/html' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: 'no-store',
    redirect: 'manual',
  })

  if (!response.ok) throw new Error('No se pudo cargar index.html (' + response.status + ')')
  const html = await response.text()
  if (!/\bid=["']?root\b/.test(html)) throw new Error('El HTML recibido no es el de la tienda')
  return html
}

const noindexMetadata = (hostname, pathname) => ({
  title: 'Tienda online',
  description: 'Explorá esta tienda online.',
  canonical: 'https://' + hostname + (pathname || '/'),
  siteName: 'Tienda online',
  type: 'website',
  image: '',
  favicon: '',
})

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    return res.status(405).end()
  }

  const rawHost = String(req.headers.host || '').split(',')[0].trim()
  const hostname = normalizeHost(rawHost)
  if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname)) {
    return res.status(400).send('Host inválido')
  }

  let html
  const originalPath = typeof req.query?.path === 'string' ? req.query.path : req.url || '/'
  const pathname = new URL(originalPath.startsWith('/') ? originalPath : '/', 'https://' + hostname).pathname

  // index.html es un archivo estático: si llega hasta acá es porque falta, y pedirlo de nuevo
  // volvería a esta misma función.
  if (pathname === '/index.html') return res.status(404).send('No encontrado')

  try {
    html = await loadStaticHtml(rawHost)

    if (hostname === PLATFORM_HOST || hostname.endsWith('.vercel.app')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      return res.status(200).send(req.method === 'HEAD' ? undefined : html)
    }

    const resolved = await resolveStore(hostname)
    if (!resolved) {
      const fallback = injectMetadata(html, noindexMetadata(hostname, pathname), true)
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Robots-Tag', 'noindex, nofollow')
      return res.status(200).send(req.method === 'HEAD' ? undefined : fallback)
    }

    const productMatch = pathname.match(/^\/product\/([^/]+)\/?$/)
    let product = null
    if (productMatch) {
      let productSlug
      try {
        productSlug = decodeURIComponent(productMatch[1])
      } catch {
        productSlug = ''
      }
      if (productSlug) {
        product = await resolveProduct({
          apiBase: resolved.apiBase,
          hostname,
          productSlug,
        })
      }
    }

    const metadata = buildStoreMetadata({
      hostname,
      pathname,
      theme: resolved.theme,
      tenantName: resolved.tenantName,
      product,
    })
    const output = injectMetadata(html, metadata, Boolean(productMatch && !product))

    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    if (productMatch && !product) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
    return res.status(200).send(req.method === 'HEAD' ? undefined : output)
  } catch (error) {
    // Fail closed: ante un error de resolución no se publica la identidad SEO de Henkart en una tienda.
    if (html) {
      const fallback = injectMetadata(html, noindexMetadata(hostname, pathname), true)
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Robots-Tag', 'noindex, nofollow')
      res.setHeader('X-SEO-Fallback', 'unresolved-tenant')
      return res.status(200).send(req.method === 'HEAD' ? undefined : fallback)
    }
    return res.status(503).send('La tienda no está disponible temporalmente.')
  }
}
