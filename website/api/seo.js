const PLATFORM_HOST = 'henkart.com.ar'
const DEFAULT_API_BASE = 'https://api.henkart.com.ar/api'
const DEFAULT_STORE_NAME = 'Mi Tienda'

// El HTML de la tienda. En Vercel no se publica como index.html: los archivos estáticos le ganan
// a las reescrituras, y con un index.html la portada de cada tienda ("/") salía directo del
// disco, con el título y la descripción de Henkart, sin pasar nunca por esta función. Lo
// renombra el buildCommand de vercel.json.
export const SHELL_PATH = '/app-shell.html'

// Cuánto se espera al backend en total por pedido. Render duerme el servicio y despertarlo
// tarda más que esto: en ese caso la tienda se sirve igual, sin sus metadatos, en vez de
// dejar a la visita mirando una pantalla en blanco.
const API_BUDGET_MS = 4500
const SHELL_TIMEOUT_MS = 5000
const SHELL_CACHE_MS = 10 * 60 * 1000

// Cinco minutos frescas en la CDN de Vercel y, mientras se renuevan, la copia anterior. Así la
// mayoría de las visitas (y de las de Google) no despiertan a Render. Vary: Host porque todas
// las tiendas comparten el mismo deploy: la copia de una nunca puede salir en otra.
const CACHE_PAGINA = 'public, max-age=0, s-maxage=300, stale-while-revalidate=86400'
// Para una página que salió incompleta por una falla pasajera: sin cachearla, cada visita vuelve a
// pedirle todo a la API justo cuando no da abasto, y la falla se sostiene sola.
const CACHE_CORTO = 'public, max-age=0, s-maxage=60'
const CACHE_SITEMAP = 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400'
const SIN_CACHE = 'no-store'

// Páginas de la tienda que son de cada cliente o de un solo uso: no tienen nada que buscar.
const RUTAS_PRIVADAS = [
  '/api/',
  '/cart',
  '/checkout',
  '/wishlist',
  '/compare-product',
  '/orders',
  '/profile',
  '/login',
  '/signup',
  '/forgot-password',
  '/reset-password/',
  '/verify-email',
  '/unauthorized',
  '/subscription-cta',
  '/theme-preview',
]

// Las páginas fijas que toda tienda tiene, además de una por producto.
const PAGINAS_DE_LA_TIENDA = ['/', '/product', '/about', '/contact']

// El robots.txt que publicaba henkart.com.ar como archivo estático, sin cambios. Ahora lo arma
// esta función porque el archivo estático salía igual en todos los subdominios.
const ROBOTS_PLATAFORMA =
  'User-agent: *\nAllow: /\n\nDisallow: /admin/\nDisallow: /api/\n\nSitemap: https://henkart.com.ar/sitemap.xml\n'
// Las páginas legales de Henkart como proveedor (PlatformLegal). Tienen que coincidir con
// PLATFORM_LEGAL_PATHS de src/Pages/PlatformLanding.js, que es donde se sirven.
export const PAGINAS_LEGALES_PLATAFORMA = [
  '/condiciones',
  '/privacidad',
  '/arrepentimiento',
  '/baja',
  '/denunciar',
]

const SITEMAP_PLATAFORMA =
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  '  <url>\n' +
  '    <loc>https://henkart.com.ar/</loc>\n' +
  '    <changefreq>weekly</changefreq>\n' +
  '    <priority>1.0</priority>\n' +
  '  </url>\n' +
  PAGINAS_LEGALES_PLATAFORMA.map(
    ruta =>
      '  <url>\n' +
      '    <loc>https://henkart.com.ar' +
      ruta +
      '</loc>\n' +
      '    <changefreq>monthly</changefreq>\n' +
      '    <priority>0.3</priority>\n' +
      '  </url>\n',
  ).join('') +
  '</urlset>\n'

// henkart.com.ar publica en /sitemap.xml un índice: este mapa suyo y el de cada tienda que se ve
// en su subdominio. Así Google encuentra cada tienda nueva sin que nadie la cargue a mano. Lo
// acepta porque la propiedad de dominio de Search Console cubre todos los subdominios.
export const SITEMAP_HENKART_PATH = '/sitemap-henkart.xml'

// Una tienda en su subdominio: un solo nivel bajo henkart.com.ar. Los de la plataforma no son
// tiendas aunque el backend los mandara. Se compara el final como texto y no armando una
// expresión regular con el dominio: así no hay nada que escapar.
const ETIQUETA_DE_DOMINIO = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const SUFIJO_DE_TIENDA = '.' + PLATFORM_HOST

const esSubdominioDeTienda = host =>
  host.endsWith(SUFIJO_DE_TIENDA) &&
  ETIQUETA_DE_DOMINIO.test(host.slice(0, -SUFIJO_DE_TIENDA.length))
const SUBDOMINIOS_DE_LA_PLATAFORMA = new Set(
  ['www', 'admin', 'api'].map(s => s + '.' + PLATFORM_HOST),
)

// El valor de la etiqueta google-site-verification, como lo valida el backend.
const CODIGO_DE_GOOGLE = /^[A-Za-z0-9_-]{10,100}$/

// El backend contestó, pero mal (5xx), o no contestó a tiempo. Es distinto de "no existe":
// ante esto no se marca nada como noindex, porque Google sacaría la tienda del buscador cada
// vez que la encuentre con Render dormido.
class BackendNoDisponible extends Error {}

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

// Con un texto como reemplazo, replace interpreta $&, $', $` y $$ aunque vengan en lo que
// escribió el comercio: "Remera $' oferta" copiaba el resto del documento adentro del <head>.
// Con una función, el texto entra tal cual.
const reemplazar = (html, buscado, texto) => html.replace(buscado, () => texto)
const agregarAlHead = (html, etiqueta) => reemplazar(html, '</head>', '  ' + etiqueta + '\n</head>')

const setMeta = (html, attribute, key, content) => {
  if (!content) return html
  const matcher = new RegExp('<meta\\b(?=[^>]*\\b' + attribute + '="' + key + '")[^>]*>', 'i')
  const tag =
    '<meta ' + attribute + '="' + escapeHtml(key) + '" content="' + escapeHtml(content) + '" />'
  return matcher.test(html) ? reemplazar(html, matcher, tag) : agregarAlHead(html, tag)
}

const removeMeta = (html, attribute, key) => {
  const matcher = new RegExp('<meta\\b(?=[^>]*\\b' + attribute + '="' + key + '")[^>]*>\\s*', 'i')
  return html.replace(matcher, '')
}

// Todas las apariciones, no sólo la primera: el build agrega su propio <link rel="icon"> además
// del de la plantilla, y con un reemplazo simple el ícono de Henkart quedaba en la tienda.
const removeLink = (html, rel) => {
  const matcher =
    rel === 'icon'
      ? /<link\b(?=[^>]*\brel=["']icon["'])[^>]*>\s*/gi
      : /<link\b(?=[^>]*\brel=["']apple-touch-icon["'])[^>]*>\s*/gi
  return html.replace(matcher, '')
}

const setLink = (html, rel, href) => {
  const tag = '<link rel="' + rel + '" href="' + escapeHtml(href) + '" />'
  return agregarAlHead(removeLink(html, rel), tag)
}

// Los datos estructurados del HTML describen a Henkart (la empresa y su software). En una
// tienda le dirían a Google que esa página es Henkart.
//
// Se recorta por posiciones y no con un replace: el HTML es el nuestro, no lo manda nadie de
// afuera, pero así queda claro que no se está sanitizando nada.
const APERTURA_LD_JSON = /<script\b(?=[^>]*\btype=["']?application\/ld\+json)[^>]*>/i
const CIERRE_SCRIPT = '</script>'

const removeStructuredData = html => {
  let output = html
  let inicio = output.search(APERTURA_LD_JSON)
  while (inicio !== -1) {
    const fin = output.toLowerCase().indexOf(CIERRE_SCRIPT, inicio)
    if (fin === -1) break
    output = output.slice(0, inicio) + output.slice(fin + CIERRE_SCRIPT.length).replace(/^\s+/, '')
    inicio = output.search(APERTURA_LD_JSON)
  }
  return output
}

const setTitle = (html, title) => {
  const tag = '<title>' + escapeHtml(title) + '</title>'
  const matcher = /<title\b[^>]*>[\s\S]*?<\/title>/i
  return matcher.test(html) ? reemplazar(html, matcher, tag) : agregarAlHead(html, tag)
}

const setCanonical = (html, canonical) => {
  const tag = '<link rel="canonical" href="' + escapeHtml(canonical) + '" />'
  const matcher = /<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>/i
  return matcher.test(html) ? reemplazar(html, matcher, tag) : agregarAlHead(html, tag)
}

const matchesActiveStoreDomain = (tenant, hostname) => {
  const matches = value => {
    if (typeof value === 'string') return normalizeHost(value) === hostname
    if (!value || value.status !== 'active') return false
    if (String(value.context || 'storefront').toLowerCase() === 'admin') return false
    return [value.hostname, value.normalizedHostname].some(
      domain => normalizeHost(domain) === hostname,
    )
  }

  const storeDomains = Array.isArray(tenant?.domains) ? tenant.domains : []
  const sharedAdminDomains = Array.isArray(tenant?.adminDomains)
    ? tenant.adminDomains.filter(domain => domain?.context === 'both')
    : []

  return [...storeDomains, ...sharedAdminDomains].some(matches)
}

const crearPlazo = (ms = API_BUDGET_MS) => {
  const vence = Date.now() + ms
  return () => Math.max(0, vence - Date.now())
}

// Respuestas que dicen "ahora no", no "no existe": demasiados pedidos o pedido vencido.
const ESTADOS_TEMPORALES = new Set([408, 429])

// null: el backend contestó que eso no existe (4xx). Excepción: no contestó, o contestó con un
// error suyo o con un "ahora no". Quien llama decide qué hacer con cada caso.
const fetchJson = async (url, restante, headers = {}) => {
  const ms = restante()
  if (ms <= 0) throw new BackendNoDisponible('Se agotó el tiempo para consultar el backend')

  let response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(ms),
      cache: 'no-store',
    })
  } catch (error) {
    throw new BackendNoDisponible(error?.message || 'El backend no respondió')
  }

  if (response.status >= 500 || ESTADOS_TEMPORALES.has(response.status))
    throw new BackendNoDisponible('El backend respondió ' + response.status)
  if (!response.ok) return null
  try {
    return await response.json()
  } catch {
    throw new BackendNoDisponible('El backend respondió algo que no es JSON')
  }
}

const resolveTenant = async (hostname, restante) => {
  const base = getApiBase()
  const query = new URLSearchParams({ domains: hostname })
  const resolution = await fetchJson(base + '/tenants/resolve?' + query.toString(), restante)
  const tenant = resolution?.data
  // La API publica el comercio como tenantId, no como _id. Buscar sólo _id dejaba a todas las
  // tiendas sin reconocer, y por lo tanto con noindex.
  const tenantId = tenant?.tenantId || tenant?._id
  if (!resolution?.success || !tenantId || !matchesActiveStoreDomain(tenant, hostname)) return null
  return { tenant, tenantId, apiBase: base }
}

const resolveStore = async (hostname, restante) => {
  const resolved = await resolveTenant(hostname, restante)
  if (!resolved) return null

  const themeResponse = await fetchJson(
    resolved.apiBase + '/theme/public/' + encodeURIComponent(resolved.tenantId),
    restante,
  )
  if (!themeResponse?.success || !themeResponse?.data) return null

  return {
    theme: themeResponse.data,
    tenantName: resolved.tenant.name,
    apiBase: resolved.apiBase,
    googleSiteVerification: resolved.tenant.settings?.seo?.googleSiteVerification,
  }
}

const resolveProduct = async ({ apiBase, hostname, productSlug, restante }) => {
  const productResponse = await fetchJson(
    apiBase + '/product/' + encodeURIComponent(productSlug),
    restante,
    {
      'x-tenant-domain': hostname,
    },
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

// =====================================================
// Datos estructurados del producto (schema.org/Product)
// =====================================================
//
// Es lo que deja a Google mostrar el precio y si hay stock en el resultado, y lo que piden los
// listados gratuitos de Shopping. Google exige que coincidan con lo que ve el cliente en la
// página: por eso el precio, el descuento y el stock se calculan igual que en SingleProduct.js.
// Si cambia cómo los muestra la página, hay que cambiarlo también acá.

const SCHEMA = 'https://schema.org/'
const CONDICIONES = {
  nuevo: 'NewCondition',
  usado: 'UsedCondition',
  reacondicionado: 'RefurbishedCondition',
}
const MONEDA = /^[A-Z]{3}$/
const MAX_IMAGENES = 10

// La página muestra los precios sin decimales (formatCurrency en themeRuntime.js, con
// maximumFractionDigits: 0): publicar 669.99 cuando el cliente ve $670 es otro precio.
const comoSeMuestra = value => Math.round(value)

// La moneda es la del tema, no la del producto: es con la que la página formatea los precios
// (getCommerceSettings en themeRuntime.js).
const monedaDelTema = theme => {
  const comercio = theme?.commerce || theme?.ecommerce || {}
  const moneda = String(theme?.general?.currency || comercio.currency || 'ARS').toUpperCase()
  return MONEDA.test(moneda) ? moneda : 'ARS'
}

const idDe = value => {
  if (!value) return ''
  if (typeof value === 'string') return value
  if (value._id) return String(value._id)
  return String(value)
}

// El descuento de un bloque promocional activo que incluye al producto, como lo busca la página.
const descuentoPromocional = (bloques, productId) => {
  if (!Array.isArray(bloques)) return 0
  for (const bloque of bloques) {
    if (!bloque?.isActive) continue
    if (bloque.visibility && bloque.visibility !== 'public') continue
    const items = Array.isArray(bloque.products) ? bloque.products : []
    const item = items.find(candidato => {
      if (candidato?.isActive === false) return false
      const promocionado =
        candidato?.productId && typeof candidato.productId === 'object'
          ? candidato.productId
          : candidato?.product && typeof candidato.product === 'object'
            ? candidato.product
            : null
      return idDe(promocionado?._id || candidato?.productId) === productId
    })
    if (item) return Math.max(0, Number(item.discountPercentage) || 0)
  }
  return 0
}

// La página pide estos bloques en cada producto. Sin respuesta no se sabe qué precio ve el
// cliente: la excepción sube y la página sale sin datos estructurados.
//
// Son los mismos para todos los productos de una tienda, así que una instancia caliente los
// reutiliza un rato. Cuando Google recorre un catálogo, pedirlos en cada producto suma un
// pedido más al límite por IP de la API, que comparten todas las tiendas.
const PROMOCIONES_MS = 60 * 1000
const MAX_TIENDAS_EN_CACHE = 500
const promocionesPorTienda = new Map()

const resolvePromotionDiscount = async ({ apiBase, hostname, productId, restante }) => {
  const guardadas = promocionesPorTienda.get(hostname)
  if (guardadas && guardadas.vence > Date.now())
    return descuentoPromocional(guardadas.bloques, productId)

  const respuestaBloques = await fetchJson(
    apiBase + '/promotional-blocks/public?placement=home',
    restante,
    { 'x-tenant-domain': hostname },
  )
  const bloques = Array.isArray(respuestaBloques?.data) ? respuestaBloques.data : []
  if (promocionesPorTienda.size >= MAX_TIENDAS_EN_CACHE) promocionesPorTienda.clear()
  promocionesPorTienda.set(hostname, { bloques, vence: Date.now() + PROMOCIONES_MS })
  return descuentoPromocional(bloques, productId)
}

const imagenesDelProducto = product =>
  (Array.isArray(product?.images) ? product.images : [])
    .map(safeImageUrl)
    .filter(Boolean)
    .filter((url, indice, todas) => todas.indexOf(url) === indice)
    .slice(0, MAX_IMAGENES)

const calificacion = product => {
  const estrellas = (Array.isArray(product?.ratings) ? product.ratings : [])
    .map(review => Number(review?.star))
    .filter(star => star >= 1 && star <= 5)
  if (!estrellas.length) return null
  const promedio = estrellas.reduce((suma, star) => suma + star, 0) / estrellas.length
  return {
    '@type': 'AggregateRating',
    ratingValue: Math.round(promedio * 10) / 10,
    ratingCount: estrellas.length,
    bestRating: 5,
    worstRating: 1,
  }
}

export const buildProductStructuredData = ({
  product,
  theme,
  canonical,
  storeName,
  descuento = 0,
}) => {
  const name = safeText(product?.title || product?.name, '', 150)
  if (!name) return null

  const variantes = Array.isArray(product?.variants) ? product.variants : []
  const conVariantes = Boolean(product?.hasVariants || variantes.length > 0)
  const activas = variantes.filter(variante => variante?.isActive !== false)
  const preciosDeVariantes = conVariantes
    ? activas.map(variante => Number(variante?.price || 0)).filter(precio => precio > 0)
    : []
  const precios = preciosDeVariantes.length
    ? preciosDeVariantes
    : [Number(product?.price || 0)].filter(precio => precio > 0)
  // Sin precio no hay oferta, y un producto sin oferta ni calificaciones no le sirve a Google.
  if (!precios.length) return null

  const conDescuento = precio =>
    comoSeMuestra(descuento > 0 ? Math.max(0, precio - precio * (descuento / 100)) : precio)
  const stock = conVariantes
    ? activas.reduce((suma, variante) => suma + Number(variante?.stock || 0), 0)
    : Number(product?.stock || 0)
  const disponible = product?.status !== 'out-of-stock' && stock > 0

  const minimo = Math.min(...precios)
  const maximo = Math.max(...precios)
  const comunes = {
    url: canonical,
    priceCurrency: monedaDelTema(theme),
    availability: SCHEMA + (disponible ? 'InStock' : 'OutOfStock'),
    itemCondition: SCHEMA + (CONDICIONES[product?.condicion] || CONDICIONES.nuevo),
    seller: { '@type': 'Organization', name: storeName },
  }
  const offers =
    minimo === maximo
      ? { '@type': 'Offer', price: conDescuento(minimo), ...comunes }
      : {
          '@type': 'AggregateOffer',
          lowPrice: conDescuento(minimo),
          highPrice: conDescuento(maximo),
          offerCount: precios.length,
          ...comunes,
        }

  const datos = { '@context': 'https://schema.org', '@type': 'Product', name, url: canonical }
  const description = safeText(product?.description || product?.seo?.shortDescription, '', 1000)
  if (description) datos.description = description
  const image = imagenesDelProducto(product)
  if (image.length) datos.image = image
  const sku = safeText(product?.sku, '', 100)
  if (sku) datos.sku = sku
  const marca = safeText(product?.marca || product?.brand, '', 100)
  if (marca) datos.brand = { '@type': 'Brand', name: marca }
  const categoria = [product?.categoria, product?.subcategoria]
    .map(parte => safeText(parte, '', 100))
    .filter(Boolean)
    .join(' > ')
  if (categoria) datos.category = categoria
  datos.offers = offers
  const rating = calificacion(product)
  if (rating) datos.aggregateRating = rating
  return datos
}

// Dentro de un <script>, "</script>" cerraría el bloque aunque venga en un texto: se escapan los
// caracteres que podrían armarlo. Siguen siendo el mismo JSON para quien lo lea.
const serializarLdJson = datos =>
  JSON.stringify(datos)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')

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
  let output = removeStructuredData(html)
  output = setTitle(output, metadata.title)
  output = setMeta(output, 'name', 'description', metadata.description)
  output = setMeta(output, 'property', 'og:type', metadata.type)
  output = setMeta(output, 'property', 'og:site_name', metadata.siteName)
  output = setMeta(output, 'property', 'og:title', metadata.title)
  output = setMeta(output, 'property', 'og:description', metadata.description)
  output = setMeta(output, 'name', 'twitter:card', 'summary_large_image')
  output = setMeta(output, 'name', 'twitter:title', metadata.title)
  output = setMeta(output, 'name', 'twitter:description', metadata.description)

  // El tamaño y el texto alternativo son los de la imagen de Henkart: no valen para otra.
  output = removeMeta(output, 'property', 'og:image:width')
  output = removeMeta(output, 'property', 'og:image:height')
  output = removeMeta(output, 'property', 'og:image:alt')

  if (metadata.image) {
    output = setMeta(output, 'property', 'og:image', metadata.image)
    output = setMeta(output, 'name', 'twitter:image', metadata.image)
  } else {
    output = removeMeta(output, 'property', 'og:image')
    output = removeMeta(output, 'name', 'twitter:image')
  }

  // El apple-touch-icon de la plantilla es el logo de Henkart: en una tienda no va nunca.
  output = removeLink(output, 'apple-touch-icon')
  output = metadata.favicon ? setLink(output, 'icon', metadata.favicon) : removeLink(output, 'icon')

  // El código con el que Google Search Console verifica que la tienda es del comercio, si lo
  // cargó en el panel. Uno que viniera en el HTML sería de Henkart: en una tienda no va nunca.
  output = removeMeta(output, 'name', 'google-site-verification')
  const codigo = String(metadata.googleSiteVerification || '')
  if (CODIGO_DE_GOOGLE.test(codigo))
    output = setMeta(output, 'name', 'google-site-verification', codigo)

  output = setCanonical(output, metadata.canonical)
  output = setMeta(output, 'property', 'og:url', metadata.canonical)
  if (noindex) output = setMeta(output, 'name', 'robots', 'noindex, nofollow')
  if (metadata.structuredData) {
    output = agregarAlHead(
      output,
      '<script type="application/ld+json">' +
        serializarLdJson(metadata.structuredData) +
        '</script>',
    )
  }
  return output
}

// El HTML es el mismo para todas las tiendas del deploy, así que una instancia caliente lo
// reutiliza en vez de pedirlo en cada visita.
let shellCache = null

export const limpiarCacheParaTests = () => {
  shellCache = null
  promocionesPorTienda.clear()
}

// El HTML se pide por el dominio con el que entró la visita. VERCEL_URL no sirve: es la
// dirección interna del deploy, Vercel la protege con login y contesta su propia pantalla con
// un 200, que terminaba publicada en todas las tiendas.
const loadStaticHtml = async host => {
  if (shellCache && shellCache.vence > Date.now()) return shellCache.html

  const response = await fetch('https://' + host + SHELL_PATH, {
    headers: { Accept: 'text/html' },
    signal: AbortSignal.timeout(SHELL_TIMEOUT_MS),
    cache: 'no-store',
    redirect: 'manual',
  })

  if (!response.ok)
    throw new Error('No se pudo cargar el HTML de la tienda (' + response.status + ')')
  const html = await response.text()
  if (!/\bid=["']?root\b/.test(html)) throw new Error('El HTML recibido no es el de la tienda')
  shellCache = { html, vence: Date.now() + SHELL_CACHE_MS }
  return html
}

const genericStoreMetadata = (hostname, pathname) => ({
  title: 'Tienda online',
  description: 'Explorá esta tienda online.',
  canonical: 'https://' + hostname + (pathname || '/'),
  siteName: 'Tienda online',
  type: 'website',
  image: '',
  favicon: '',
})

const isPlatformHost = hostname => hostname === PLATFORM_HOST || hostname.endsWith('.vercel.app')

const responder = (req, res, { status = 200, type, cache, body, headers = {} }) => {
  res.setHeader('Content-Type', type)
  res.setHeader('Cache-Control', cache)
  if (cache !== SIN_CACHE) res.setHeader('Vary', 'Host')
  for (const [clave, valor] of Object.entries(headers)) res.setHeader(clave, valor)
  return res.status(status).send(req.method === 'HEAD' ? undefined : body)
}

const responderHtml = (req, res, opciones) =>
  responder(req, res, { type: 'text/html; charset=utf-8', ...opciones })

const xmlEscape = value =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')

const fechaW3c = value => {
  const fecha = value ? new Date(value) : null
  return fecha && !Number.isNaN(fecha.getTime()) ? fecha.toISOString().slice(0, 10) : ''
}

export const buildStoreRobots = hostname =>
  'User-agent: *\nAllow: /\n\n' +
  RUTAS_PRIVADAS.map(ruta => 'Disallow: ' + ruta).join('\n') +
  '\n\nSitemap: https://' +
  hostname +
  '/sitemap.xml\n'

export const buildStoreSitemap = (hostname, productos = []) => {
  const url = (ruta, lastmod) =>
    '  <url>\n    <loc>' +
    xmlEscape('https://' + hostname + ruta) +
    '</loc>\n' +
    (lastmod ? '    <lastmod>' + lastmod + '</lastmod>\n' : '') +
    '  </url>\n'

  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    PAGINAS_DE_LA_TIENDA.map(ruta => url(ruta)).join('') +
    productos
      .filter(
        producto => typeof producto?.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(producto.id),
      )
      .map(producto => url('/product/' + producto.id, fechaW3c(producto.updatedAt)))
      .join('') +
    '</urlset>\n'
  )
}

export const buildPlatformSitemapIndex = (hosts = []) => {
  const sitemap = loc => '  <sitemap>\n    <loc>' + xmlEscape(loc) + '</loc>\n  </sitemap>\n'
  const tiendas = [
    ...new Set(
      hosts.filter(
        host =>
          typeof host === 'string' &&
          esSubdominioDeTienda(host) &&
          !SUBDOMINIOS_DE_LA_PLATAFORMA.has(host),
      ),
    ),
  ]

  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    sitemap('https://' + PLATFORM_HOST + SITEMAP_HENKART_PATH) +
    tiendas.map(host => sitemap('https://' + host + '/sitemap.xml')).join('') +
    '</sitemapindex>\n'
  )
}

// robots.txt no consulta al backend: es el mismo para toda tienda, y si Google lo encontrara
// fallando por Render dormido dejaría de rastrearla por horas.
const handleRobots = (req, res, hostname) =>
  responder(req, res, {
    type: 'text/plain; charset=utf-8',
    cache: CACHE_SITEMAP,
    body: isPlatformHost(hostname) ? ROBOTS_PLATAFORMA : buildStoreRobots(hostname),
  })

// Un 503 le dice a Google "volvé más tarde" sin descartar lo que ya conocía del mapa.
const responderMapaNoDisponible = (req, res) =>
  responder(req, res, {
    status: 503,
    type: 'text/plain; charset=utf-8',
    cache: SIN_CACHE,
    body: 'El mapa del sitio no está disponible en este momento.',
    headers: { 'Retry-After': '600' },
  })

const handlePlatformSitemap = async (req, res) => {
  try {
    const respuesta = await fetchJson(getApiBase() + '/tenants/sitemap-hosts', crearPlazo())
    const hosts = respuesta?.success && Array.isArray(respuesta.data) ? respuesta.data : []

    // Con un backend anterior a esta lista, la ruta no existe (4xx): el índice sale igual con el
    // mapa de Henkart, sin guardarse, para que la lista entre apenas exista.
    return responder(req, res, {
      type: 'application/xml; charset=utf-8',
      cache: respuesta ? CACHE_SITEMAP : SIN_CACHE,
      body: buildPlatformSitemapIndex(hosts),
    })
  } catch {
    // Un índice sin las tiendas haría que Google se olvide de sus mapas hasta la próxima lectura.
    return responderMapaNoDisponible(req, res)
  }
}

const handleSitemap = async (req, res, hostname) => {
  if (isPlatformHost(hostname)) return handlePlatformSitemap(req, res)

  const restante = crearPlazo()
  try {
    const resolved = await resolveTenant(hostname, restante)
    if (!resolved) {
      return responder(req, res, {
        status: 404,
        type: 'text/plain; charset=utf-8',
        cache: SIN_CACHE,
        body: 'No encontrado',
        headers: { 'X-Robots-Tag': 'noindex' },
      })
    }

    // Con un backend anterior a esta lista, la ruta no existe (4xx): el mapa sale igual con las
    // páginas fijas de la tienda.
    const productos = await fetchJson(resolved.apiBase + '/product/sitemap', restante, {
      'x-tenant-domain': hostname,
    })
    const lista = productos?.success && Array.isArray(productos.data) ? productos.data : []

    return responder(req, res, {
      type: 'application/xml; charset=utf-8',
      cache: productos ? CACHE_SITEMAP : SIN_CACHE,
      body: buildStoreSitemap(hostname, lista),
    })
  } catch {
    return responderMapaNoDisponible(req, res)
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    return res.status(405).end()
  }

  const rawHost = String(req.headers.host || '')
    .split(',')[0]
    .trim()
  const hostname = normalizeHost(rawHost)
  if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname)) {
    return res.status(400).send('Host inválido')
  }

  let html
  const originalPath = typeof req.query?.path === 'string' ? req.query.path : req.url || '/'
  const pathname = new URL(originalPath.startsWith('/') ? originalPath : '/', 'https://' + hostname)
    .pathname

  // El HTML es un archivo estático: si llega hasta acá es porque falta, y pedirlo de nuevo
  // volvería a esta misma función.
  if (pathname === '/index.html' || pathname === SHELL_PATH)
    return res.status(404).send('No encontrado')

  // Una llamada a la API que no tomó el proxy (por ejemplo, con barra final) no es una página:
  // contestarle con el HTML de la tienda, y encima cacheado, sólo esconde el error.
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    res.setHeader('Cache-Control', SIN_CACHE)
    return res.status(404).send('No encontrado')
  }

  if (pathname === '/robots.txt') return handleRobots(req, res, hostname)
  if (pathname === '/sitemap.xml') return handleSitemap(req, res, hostname)
  if (pathname === SITEMAP_HENKART_PATH && isPlatformHost(hostname)) {
    return responder(req, res, {
      type: 'application/xml; charset=utf-8',
      cache: CACHE_SITEMAP,
      body: SITEMAP_PLATAFORMA,
    })
  }

  try {
    html = await loadStaticHtml(rawHost)

    if (isPlatformHost(hostname)) {
      return responderHtml(req, res, {
        cache: hostname === PLATFORM_HOST ? CACHE_PAGINA : SIN_CACHE,
        body: html,
      })
    }

    const restante = crearPlazo()
    const resolved = await resolveStore(hostname, restante)
    if (!resolved) {
      return responderHtml(req, res, {
        cache: SIN_CACHE,
        body: injectMetadata(html, genericStoreMetadata(hostname, pathname), true),
        headers: { 'X-Robots-Tag': 'noindex, nofollow' },
      })
    }

    const productMatch = pathname.match(/^\/product\/([^/]+)\/?$/)
    let product = null
    let productoFallo = false
    if (productMatch) {
      let productSlug
      try {
        productSlug = decodeURIComponent(productMatch[1])
      } catch {
        productSlug = ''
      }
      if (productSlug) {
        try {
          product = await resolveProduct({
            apiBase: resolved.apiBase,
            hostname,
            productSlug,
            restante,
          })
        } catch {
          // El producto puede existir: sin respuesta no se lo marca como noindex.
          productoFallo = true
        }
      }
    }

    const metadata = {
      ...buildStoreMetadata({
        hostname,
        pathname,
        theme: resolved.theme,
        tenantName: resolved.tenantName,
        product,
      }),
      googleSiteVerification: resolved.googleSiteVerification,
    }
    const productoInexistente = Boolean(productMatch && !product && !productoFallo)

    // Sin saber si hay una promoción, no se sabe qué precio ve el cliente: mejor ningún dato
    // estructurado que uno con otro precio. Se cachea poco, para que una visita de dentro de un
    // rato lo traiga sin que cada visita de ahora vuelva a cargar la API.
    let promocionFallo = false
    if (product) {
      try {
        const descuento = await resolvePromotionDiscount({
          apiBase: resolved.apiBase,
          hostname,
          productId: idDe(product._id || product.id),
          restante,
        })
        metadata.structuredData = buildProductStructuredData({
          product,
          theme: resolved.theme,
          canonical: metadata.canonical,
          storeName: metadata.siteName,
          descuento,
        })
      } catch {
        promocionFallo = true
      }
    }

    return responderHtml(req, res, {
      cache:
        productoInexistente || productoFallo
          ? SIN_CACHE
          : promocionFallo
            ? CACHE_CORTO
            : CACHE_PAGINA,
      body: injectMetadata(html, metadata, productoInexistente),
      headers: productoInexistente ? { 'X-Robots-Tag': 'noindex, nofollow' } : {},
    })
  } catch {
    if (html) {
      // Backend dormido o caído: la tienda se sirve igual, sin la identidad de Henkart y sin
      // noindex. Fail closed sólo para la identidad, no para el buscador.
      return responderHtml(req, res, {
        cache: SIN_CACHE,
        body: injectMetadata(html, genericStoreMetadata(hostname, pathname)),
        headers: { 'X-SEO-Fallback': 'unresolved-tenant' },
      })
    }
    return res.status(503).send('La tienda no está disponible temporalmente.')
  }
}
