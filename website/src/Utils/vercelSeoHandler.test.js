/**
 * @jest-environment node
 */
import handler, {
  PAGINAS_LEGALES_PLATAFORMA,
  SHELL_PATH,
  limpiarCacheParaTests,
} from '../../api/seo.js'
import { getPlatformLegalPath } from '../Pages/PlatformLanding'

const HOST = 'exito.henkart.com.ar'
const TENANT_ID = '6b18da62945ca267af3b3637'
const JSON_LD =
  '<script type="application/ld+json">{"@type":"Organization","name":"Henkart"}</script>'
const TIENDA_HTML =
  '<html><head><title>Henkart</title>' +
  '<meta property="og:image:alt" content="Henkart: plataforma"/>' +
  JSON_LD +
  '</head><body><div id="root"></div></body></html>'
const LOGIN_VERCEL = '<html><head><title>Login – Vercel</title></head><body></body></html>'

const respuesta = (cuerpo, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => cuerpo,
  json: async () => cuerpo,
})

const simularRed = ({
  html = respuesta(TIENDA_HTML),
  storeName = 'Mi Tienda',
  resolve,
  producto,
  sitemap,
  hosts,
  codigoGoogle,
  promociones,
  tema = {},
} = {}) => {
  global.fetch = jest.fn(async url => {
    if (url === `https://${HOST}${SHELL_PATH}` || url === `https://henkart.com.ar${SHELL_PATH}`) {
      return html
    }
    if (url.includes('/tenants/resolve')) {
      if (resolve) return resolve()
      return respuesta({
        success: true,
        data: {
          tenantId: TENANT_ID,
          name: 'Exito',
          domains: [{ hostname: HOST, status: 'active', context: 'storefront' }],
          settings: { seo: { googleSiteVerification: codigoGoogle } },
        },
      })
    }
    if (url.endsWith('/tenants/sitemap-hosts')) {
      if (hosts) return hosts()
      return respuesta({
        success: true,
        data: [HOST, 'otra.henkart.com.ar', 'www.henkart.com.ar', 'mitienda.com'],
      })
    }
    if (url.endsWith(`/theme/public/${TENANT_ID}`)) {
      return respuesta({
        success: true,
        data: { ...tema, general: { storeName, ...tema.general } },
      })
    }
    if (url.endsWith('/product/sitemap')) {
      if (sitemap) return sitemap()
      return respuesta({
        success: true,
        data: [
          { id: '6b18da62945ca267af3b0001', updatedAt: '2026-12-20T10:00:00.000Z' },
          { id: '<script>', updatedAt: null },
        ],
      })
    }
    if (url.includes('/promotional-blocks/public')) {
      if (promociones) return promociones()
      return respuesta({ success: true, data: [] })
    }
    if (url.includes('/product/')) {
      if (producto) return producto()
      return respuesta({ success: true, data: { title: 'Zapatilla Runner' } })
    }
    // Cualquier otra dirección es la interna del deploy: Vercel contesta su login con un 200.
    return respuesta(LOGIN_VERCEL)
  })
}

const visitar = async (path, host = HOST) => {
  const res = { headers: {}, statusCode: 0, body: undefined }
  res.setHeader = (clave, valor) => {
    res.headers[clave] = valor
  }
  res.status = codigo => {
    res.statusCode = codigo
    return res
  }
  res.send = cuerpo => {
    res.body = cuerpo
    return res
  }
  res.end = () => res
  await handler({ method: 'GET', headers: { host }, query: { path }, url: path }, res)
  return res
}

const sinRespuesta = () => Promise.reject(new Error('The operation was aborted due to timeout'))

describe('HTML de las tiendas en Vercel', () => {
  const fetchOriginal = global.fetch

  beforeEach(() => {
    limpiarCacheParaTests()
    process.env.VERCEL_URL = 'henko-abc123-eduardos-projects.vercel.app'
  })

  afterEach(() => {
    delete process.env.VERCEL_URL
    global.fetch = fetchOriginal
  })

  it('el enlace de activación abre la tienda y no el login de Vercel', async () => {
    simularRed()
    const res = await visitar('/verify-email')

    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('id="root"')
    expect(res.body).not.toContain('Vercel')
  })

  it('reconoce la tienda y no la marca como noindex', async () => {
    simularRed()
    const res = await visitar('/product')

    expect(res.headers['X-Robots-Tag']).toBeUndefined()
    expect(res.body).not.toContain('noindex')
    expect(res.body).toContain('<title>Exito</title>')
  })

  it('usa el nombre del tema cuando el comercio lo personalizó', async () => {
    simularRed({ storeName: 'Éxito Deportes' })
    expect((await visitar('/product')).body).toContain('<title>Éxito Deportes</title>')
  })

  it('la portada de la tienda sale con su nombre y sin los datos de Henkart', async () => {
    simularRed()
    const res = await visitar('/')

    expect(res.body).toContain('<title>Exito</title>')
    expect(res.body).toContain(`<link rel="canonical" href="https://${HOST}/" />`)
    expect(res.body).not.toContain('application/ld+json')
    expect(res.body).not.toContain('og:image:alt')
  })

  it('el código de Google que cargó el comercio sale en su tienda', async () => {
    simularRed({ codigoGoogle: 'AbCdEf_123-xyz0987654321' })
    const res = await visitar('/')

    expect(res.body).toContain(
      '<meta name="google-site-verification" content="AbCdEf_123-xyz0987654321" />',
    )
  })

  it('un código que no es de Google no se publica, y el de Henkart nunca', async () => {
    const conCodigo = TIENDA_HTML.replace(
      '</head>',
      '<meta name="google-site-verification" content="CodigoDeHenkart123"/></head>',
    )
    simularRed({ html: respuesta(conCodigo), codigoGoogle: '"><script>alert(1)</script>' })
    const res = await visitar('/')

    expect(res.body).not.toContain('google-site-verification')
    expect(res.body).not.toContain('<script>alert')
  })

  it('no deja ningún ícono de Henkart en la tienda, aunque el build agregue dos', async () => {
    const conIconos = TIENDA_HTML.replace(
      '</head>',
      '<link rel="icon" href="/favicon.ico" sizes="16x16"/><link rel="apple-touch-icon" ' +
        'href="/logo192.png"/><link rel="icon" href="/favicon.ico"></head>',
    )
    simularRed({ html: respuesta(conIconos) })
    const res = await visitar('/')

    expect(res.body).not.toContain('favicon.ico')
    expect(res.body).not.toContain('logo192.png')
  })

  it('cachea la página de la tienda en la CDN, una copia por dominio', async () => {
    simularRed()
    const res = await visitar('/')

    expect(res.headers['Cache-Control']).toContain('s-maxage=300')
    expect(res.headers['Cache-Control']).toContain('stale-while-revalidate')
    expect(res.headers.Vary).toBe('Host')
  })

  it('pide el HTML una sola vez por instancia', async () => {
    simularRed()
    await visitar('/')
    await visitar('/product')

    const pedidosDelHtml = global.fetch.mock.calls.filter(([url]) => url.endsWith(SHELL_PATH))
    expect(pedidosDelHtml).toHaveLength(1)
  })

  it.each([
    ['no contesta', sinRespuesta],
    ['contesta con un error suyo', () => respuesta({ success: false }, 502)],
    ['frena por exceso de pedidos', () => respuesta({ success: false }, 429)],
  ])(
    'si el backend %s, sirve la tienda sin noindex y sin la identidad de Henkart',
    async (_caso, resolve) => {
      simularRed({ resolve })
      const res = await visitar('/')

      expect(res.statusCode).toBe(200)
      expect(res.body).toContain('id="root"')
      expect(res.body).not.toContain('noindex')
      expect(res.headers['X-Robots-Tag']).toBeUndefined()
      expect(res.body).not.toContain('application/ld+json')
      expect(res.body).toContain('<title>Tienda online</title>')
      expect(res.headers['X-SEO-Fallback']).toBe('unresolved-tenant')
      expect(res.headers['Cache-Control']).toBe('no-store')
    },
  )

  it('una tienda que no existe sale con noindex', async () => {
    simularRed({ resolve: () => respuesta({ success: false }, 404) })
    const res = await visitar('/')

    expect(res.headers['X-Robots-Tag']).toBe('noindex, nofollow')
    expect(res.body).toContain('noindex, nofollow')
    expect(res.headers['Cache-Control']).toBe('no-store')
  })

  it('un producto que existe sale con su nombre', async () => {
    simularRed()
    const res = await visitar('/product/6b18da62945ca267af3b0001')

    expect(res.body).toContain('<title>Zapatilla Runner</title>')
    expect(res.headers['X-Robots-Tag']).toBeUndefined()
  })

  it('un producto que no existe sale con noindex', async () => {
    simularRed({ producto: () => respuesta({ success: false }, 404) })
    const res = await visitar('/product/no-existe')

    expect(res.headers['X-Robots-Tag']).toBe('noindex, nofollow')
    expect(res.headers['Cache-Control']).toBe('no-store')
  })

  it('si el producto no llega a tiempo, no se lo marca como noindex', async () => {
    simularRed({ producto: sinRespuesta })
    const res = await visitar('/product/6b18da62945ca267af3b0001')

    expect(res.statusCode).toBe(200)
    expect(res.headers['X-Robots-Tag']).toBeUndefined()
    expect(res.body).not.toContain('noindex')
    expect(res.body).toContain('<title>Exito</title>')
    expect(res.headers['Cache-Control']).toBe('no-store')
  })

  it('henkart.com.ar sale tal cual, con sus datos estructurados', async () => {
    simularRed()
    const res = await visitar('/', 'henkart.com.ar')

    expect(res.body).toBe(TIENDA_HTML)
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['una página ajena', respuesta(LOGIN_VERCEL)],
    ['una redirección', respuesta('', 302)],
  ])('no publica %s como si fuera la tienda', async (_caso, html) => {
    simularRed({ html })
    const res = await visitar('/verify-email')

    expect(res.statusCode).toBe(503)
    expect(res.body).not.toContain('Vercel')
  })

  it.each(['/index.html', SHELL_PATH])('no se pide a sí misma si falta %s', async path => {
    simularRed()
    const res = await visitar(path)

    expect(res.statusCode).toBe(404)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('a una llamada a la API que no tomó el proxy no le contesta con la tienda', async () => {
    simularRed()
    const res = await visitar('/api/product/')

    expect(res.statusCode).toBe(404)
    expect(res.headers['Cache-Control']).toBe('no-store')
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('datos estructurados del producto', () => {
  const fetchOriginal = global.fetch
  const PRODUCTO_ID = '6b18da62945ca267af3b0001'
  const URL_PRODUCTO = `/product/${PRODUCTO_ID}`

  const casco = (cambios = {}) => ({
    _id: PRODUCTO_ID,
    title: 'Casco Integral Tricolor',
    description: 'Casco integral de policarbonato.',
    price: 350000,
    stock: 10,
    currency: 'ARS',
    sku: 'CASCO-001',
    marca: 'Arai',
    categoria: 'Deportes',
    subcategoria: 'Cascos',
    condicion: 'nuevo',
    status: 'active',
    images: [{ url: 'https://res.cloudinary.com/demo/casco.jpg' }, { url: 'http://inseguro.jpg' }],
    ratings: [],
    ...cambios,
  })

  const conProducto = (producto, opciones = {}) =>
    simularRed({ producto: () => respuesta({ success: true, data: producto }), ...opciones })

  const bloque = (item, cambios = {}) =>
    respuesta({
      success: true,
      data: [{ isActive: true, visibility: 'public', products: [item], ...cambios }],
    })

  const datosDe = res => {
    const bloques = [
      ...res.body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g),
    ]
    return bloques.map(([, json]) => JSON.parse(json))
  }

  beforeEach(() => limpiarCacheParaTests())
  afterEach(() => {
    global.fetch = fetchOriginal
  })

  it('un producto sale con su precio, su stock y su marca, y sin los datos de Henkart', async () => {
    conProducto(casco())
    const res = await visitar(URL_PRODUCTO)
    const datos = datosDe(res)

    expect(datos).toHaveLength(1)
    expect(datos[0]).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: 'Casco Integral Tricolor',
      url: `https://${HOST}${URL_PRODUCTO}`,
      description: 'Casco integral de policarbonato.',
      image: ['https://res.cloudinary.com/demo/casco.jpg'],
      sku: 'CASCO-001',
      brand: { '@type': 'Brand', name: 'Arai' },
      category: 'Deportes > Cascos',
      offers: {
        '@type': 'Offer',
        price: 350000,
        url: `https://${HOST}${URL_PRODUCTO}`,
        priceCurrency: 'ARS',
        availability: 'https://schema.org/InStock',
        itemCondition: 'https://schema.org/NewCondition',
        seller: { '@type': 'Organization', name: 'Exito' },
      },
    })
    expect(res.body).not.toContain('"name":"Henkart"')
    expect(res.headers['Cache-Control']).toContain('s-maxage=300')
  })

  it('pide las promociones de la tienda en la que entró la visita', async () => {
    conProducto(casco())
    await visitar(URL_PRODUCTO)

    const pedido = global.fetch.mock.calls.find(([url]) =>
      url.includes('/promotional-blocks/public'),
    )
    expect(pedido[0]).toContain('placement=home')
    expect(pedido[1].headers['x-tenant-domain']).toBe(HOST)
  })

  it('con una promoción activa sale el precio con descuento, como en la página', async () => {
    conProducto(casco(), {
      promociones: () => bloque({ productId: { _id: PRODUCTO_ID }, discountPercentage: 15 }),
    })
    const [datos] = datosDe(await visitar(URL_PRODUCTO))

    expect(datos.offers.price).toBe(297500)
  })

  it('el precio sale redondeado como lo muestra la página, sin centavos', async () => {
    conProducto(casco({ price: 999.99 }), {
      promociones: () => bloque({ productId: PRODUCTO_ID, discountPercentage: 33 }),
    })
    const [datos] = datosDe(await visitar(URL_PRODUCTO))

    // 999.99 menos 33% es 669.99: la página muestra $670.
    expect(datos.offers.price).toBe(670)
  })

  it.each([
    ['la moneda general del tema', { general: { currency: 'USD' } }, 'USD'],
    ['la moneda de la sección de comercio del tema', { commerce: { currency: 'usd' } }, 'USD'],
    ['pesos si el tema no dice', {}, 'ARS'],
    [
      'pesos si el tema trae algo que no es una moneda',
      { general: { currency: 'dólares' } },
      'ARS',
    ],
  ])('la moneda es %s, no la del producto', async (_caso, tema, esperada) => {
    conProducto(casco({ currency: 'EUR' }), { tema })
    const [{ offers }] = datosDe(await visitar(URL_PRODUCTO))

    expect(offers.priceCurrency).toBe(esperada)
  })

  it('un "$" del comercio entra tal cual en el título y en los datos', async () => {
    const nombre = "Remera $' oferta $& y $` a $$500"
    conProducto(casco({ title: nombre, description: nombre }))
    const res = await visitar(URL_PRODUCTO)

    expect(res.body.match(/<body>/g)).toHaveLength(1)
    expect(res.body).toContain('<title>Remera $&#39; oferta $&amp; y $` a $$500</title>')
    const [datos] = datosDe(res)
    expect(datos.name).toBe(nombre)
    expect(datos.description).toBe(nombre)
  })

  it('pide las promociones una vez por tienda y no en cada producto', async () => {
    conProducto(casco())
    await visitar(URL_PRODUCTO)
    await visitar(URL_PRODUCTO)

    const pedidos = global.fetch.mock.calls.filter(([url]) =>
      url.includes('/promotional-blocks/public'),
    )
    expect(pedidos).toHaveLength(1)
  })

  it('si las promociones no llegaron, las vuelve a pedir en la próxima visita', async () => {
    let intentos = 0
    conProducto(casco(), {
      promociones: () => {
        intentos += 1
        return intentos === 1
          ? sinRespuesta()
          : bloque({ productId: PRODUCTO_ID, discountPercentage: 10 })
      },
    })
    const primera = await visitar(URL_PRODUCTO)
    const segunda = await visitar(URL_PRODUCTO)

    expect(datosDe(primera)).toHaveLength(0)
    expect(datosDe(segunda)[0].offers.price).toBe(315000)
  })

  it.each([
    ['el bloque está apagado', { isActive: true }, { isActive: false }],
    ['el bloque es privado', { isActive: true }, { visibility: 'hidden' }],
    ['el producto está apagado en el bloque', { isActive: false }, {}],
  ])('si %s, sale el precio de lista', async (_caso, cambiosDelItem, cambiosDelBloque) => {
    conProducto(casco(), {
      promociones: () =>
        bloque(
          { productId: { _id: PRODUCTO_ID }, discountPercentage: 15, ...cambiosDelItem },
          cambiosDelBloque,
        ),
    })
    const [datos] = datosDe(await visitar(URL_PRODUCTO))

    expect(datos.offers.price).toBe(350000)
  })

  it('una promoción de otro producto no cambia el precio', async () => {
    conProducto(casco(), {
      promociones: () => bloque({ productId: { _id: 'otro' }, discountPercentage: 50 }),
    })
    const [datos] = datosDe(await visitar(URL_PRODUCTO))

    expect(datos.offers.price).toBe(350000)
  })

  it.each([
    ['no contestaron', sinRespuesta],
    ['frenaron por exceso de pedidos', () => respuesta({ success: false }, 429)],
  ])('si las promociones %s, no publica un precio y cachea poco', async (_caso, promociones) => {
    conProducto(casco(), { promociones })
    const res = await visitar(URL_PRODUCTO)

    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('<title>Casco Integral Tricolor</title>')
    expect(res.body).not.toContain('application/ld+json')
    expect(res.headers['Cache-Control']).toBe('public, max-age=0, s-maxage=60')
  })

  it('con variantes de distinto precio sale el rango, sin contar las apagadas', async () => {
    conProducto(
      casco({
        hasVariants: true,
        variants: [
          { price: 300000, stock: 0 },
          { price: 380000, stock: 2 },
          { price: 900000, stock: 5, isActive: false },
        ],
      }),
    )
    const [{ offers }] = datosDe(await visitar(URL_PRODUCTO))

    expect(offers).toMatchObject({
      '@type': 'AggregateOffer',
      lowPrice: 300000,
      highPrice: 380000,
      offerCount: 2,
      availability: 'https://schema.org/InStock',
    })
    expect(offers.price).toBeUndefined()
  })

  it('con variantes del mismo precio sale una sola oferta', async () => {
    conProducto(
      casco({
        hasVariants: true,
        variants: [
          { price: 300000, stock: 1 },
          { price: 300000, stock: 1 },
        ],
      }),
    )
    const [{ offers }] = datosDe(await visitar(URL_PRODUCTO))

    expect(offers).toMatchObject({ '@type': 'Offer', price: 300000 })
  })

  it.each([
    ['sin stock', { stock: 0 }],
    ['marcado como agotado', { status: 'out-of-stock' }],
    ['con todas las variantes en cero', { hasVariants: true, variants: [{ price: 1, stock: 0 }] }],
  ])('un producto %s sale agotado', async (_caso, cambios) => {
    conProducto(casco(cambios))
    const [{ offers }] = datosDe(await visitar(URL_PRODUCTO))

    expect(offers.availability).toBe('https://schema.org/OutOfStock')
  })

  it.each([
    ['usado', 'https://schema.org/UsedCondition'],
    ['reacondicionado', 'https://schema.org/RefurbishedCondition'],
  ])('un producto %s lo declara', async (condicion, esperado) => {
    conProducto(casco({ condicion }))
    const [{ offers }] = datosDe(await visitar(URL_PRODUCTO))

    expect(offers.itemCondition).toBe(esperado)
  })

  it('con opiniones suma la calificación; sin opiniones no inventa una', async () => {
    conProducto(casco({ ratings: [{ star: 5 }, { star: 4 }, { star: 4 }, { star: 9 }] }))
    const [conOpiniones] = datosDe(await visitar(URL_PRODUCTO))

    expect(conOpiniones.aggregateRating).toEqual({
      '@type': 'AggregateRating',
      ratingValue: 4.3,
      ratingCount: 3,
      bestRating: 5,
      worstRating: 1,
    })

    limpiarCacheParaTests()
    conProducto(casco({ totalrating: 5 }))
    const [sinOpiniones] = datosDe(await visitar(URL_PRODUCTO))
    expect(sinOpiniones.aggregateRating).toBeUndefined()
  })

  it('un producto sin precio no publica datos estructurados', async () => {
    conProducto(casco({ price: 0 }))
    const res = await visitar(URL_PRODUCTO)

    expect(res.body).not.toContain('application/ld+json')
  })

  it('un texto del comercio no puede cerrar el bloque ni meter código', async () => {
    const nombre = 'Casco </script><script>alert(1)</script> & <b>más</b>'
    // Sin ">" la etiqueta no se borra: es el serializador el que la tiene que desarmar.
    const descripcion = 'Vale menos de 5 </script x \u2028 fin'
    conProducto(casco({ title: nombre, description: descripcion }))
    const res = await visitar(URL_PRODUCTO)

    expect(res.body).not.toContain('<script>alert(1)')
    expect(res.body).not.toContain('</script x')
    const [datos] = datosDe(res)
    expect(datos.name).toBe('Casco alert(1) & más')
    expect(datos.description).toBe('Vale menos de 5 </script x fin')
  })

  it('las páginas que no son de un producto no publican un producto', async () => {
    conProducto(casco())
    const res = await visitar('/contact')

    expect(res.body).not.toContain('application/ld+json')
    expect(global.fetch.mock.calls.some(([url]) => url.includes('/promotional-blocks'))).toBe(false)
  })
})

describe('robots.txt y sitemap.xml', () => {
  const fetchOriginal = global.fetch

  beforeEach(() => {
    limpiarCacheParaTests()
  })

  afterEach(() => {
    global.fetch = fetchOriginal
  })

  it('cada tienda declara su propio sitemap y no consulta al backend', async () => {
    simularRed()
    const res = await visitar('/robots.txt')

    expect(res.statusCode).toBe(200)
    expect(res.headers['Content-Type']).toContain('text/plain')
    expect(res.body).toContain(`Sitemap: https://${HOST}/sitemap.xml`)
    expect(res.body).toContain('Disallow: /cart')
    expect(res.body).toContain('Disallow: /checkout')
    expect(res.body).not.toContain('https://henkart.com.ar/sitemap.xml')
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('henkart.com.ar publica el mismo robots.txt que antes', async () => {
    simularRed()
    const res = await visitar('/robots.txt', 'henkart.com.ar')

    expect(res.body).toBe(
      'User-agent: *\nAllow: /\n\nDisallow: /admin/\nDisallow: /api/\n\n' +
        'Sitemap: https://henkart.com.ar/sitemap.xml\n',
    )
  })

  it('el índice de henkart.com.ar lista su mapa y el de cada tienda en su subdominio', async () => {
    simularRed()
    const res = await visitar('/sitemap.xml', 'henkart.com.ar')

    expect(res.statusCode).toBe(200)
    expect(res.headers['Content-Type']).toContain('application/xml')
    expect(res.body).toContain('<sitemapindex')
    expect(res.body).toContain('<loc>https://henkart.com.ar/sitemap-henkart.xml</loc>')
    expect(res.body).toContain(`<loc>https://${HOST}/sitemap.xml</loc>`)
    expect(res.body).toContain('<loc>https://otra.henkart.com.ar/sitemap.xml</loc>')
    // www es Henkart, y un dominio ajeno no puede entrar en el índice de henkart.com.ar.
    expect(res.body).not.toContain('www.henkart.com.ar')
    expect(res.body).not.toContain('mitienda.com')
    expect(res.headers['Cache-Control']).toContain('s-maxage=3600')
  })

  it('con un backend que todavía no tiene la lista, el índice sale con el mapa de Henkart', async () => {
    simularRed({ hosts: () => respuesta({ success: false }, 404) })
    const res = await visitar('/sitemap.xml', 'henkart.com.ar')

    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('<loc>https://henkart.com.ar/sitemap-henkart.xml</loc>')
    expect(res.body).not.toContain(HOST)
    expect(res.headers['Cache-Control']).toBe('no-store')
  })

  it('con el backend dormido el índice contesta 503 y no uno sin las tiendas', async () => {
    simularRed({ hosts: sinRespuesta })
    const res = await visitar('/sitemap.xml', 'henkart.com.ar')

    expect(res.statusCode).toBe(503)
    expect(res.headers['Retry-After']).toBe('600')
    expect(res.headers['Cache-Control']).toBe('no-store')
  })

  it('una tienda no publica el mapa de Henkart', async () => {
    simularRed()
    const res = await visitar('/sitemap-henkart.xml')

    expect(res.body).toContain('id="root"')
    expect(res.body).not.toContain('<urlset')
  })

  it('el mapa de henkart.com.ar lista la portada y sus páginas legales', async () => {
    simularRed()
    const res = await visitar('/sitemap-henkart.xml', 'henkart.com.ar')

    expect(res.body).toContain('<loc>https://henkart.com.ar/</loc>')
    ;['condiciones', 'privacidad', 'arrepentimiento', 'baja', 'denunciar'].forEach(ruta => {
      expect(res.body).toContain(`<loc>https://henkart.com.ar/${ruta}</loc>`)
    })
    expect(res.body).not.toContain('/product')
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('cada página legal del sitemap es una que la landing sirve de verdad', () => {
    PAGINAS_LEGALES_PLATAFORMA.forEach(ruta => {
      expect(getPlatformLegalPath(ruta)).toBe(ruta)
    })
  })

  it('el sitemap de la tienda lista sus páginas y sus productos', async () => {
    simularRed()
    const res = await visitar('/sitemap.xml')

    expect(res.statusCode).toBe(200)
    expect(res.headers['Content-Type']).toContain('application/xml')
    expect(res.body).toContain(`<loc>https://${HOST}/</loc>`)
    expect(res.body).toContain(`<loc>https://${HOST}/product</loc>`)
    expect(res.body).toContain(`<loc>https://${HOST}/product/6b18da62945ca267af3b0001</loc>`)
    expect(res.body).toContain('<lastmod>2026-12-20</lastmod>')
    // Un id raro no entra: el sitemap tiene que ser XML válido.
    expect(res.body).not.toContain('script')
    expect(res.headers['Cache-Control']).toContain('s-maxage=3600')
    expect(res.headers.Vary).toBe('Host')

    const productos = global.fetch.mock.calls.find(([url]) => url.endsWith('/product/sitemap'))
    expect(productos[1].headers['x-tenant-domain']).toBe(HOST)
  })

  it('con un backend que todavía no tiene la lista, sale con las páginas fijas', async () => {
    simularRed({ sitemap: () => respuesta({ success: false }, 404) })
    const res = await visitar('/sitemap.xml')

    expect(res.statusCode).toBe(200)
    expect(res.body).toContain(`<loc>https://${HOST}/product</loc>`)
    expect(res.body).not.toContain('/product/')
    expect(res.headers['Cache-Control']).toBe('no-store')
  })

  it('una tienda que no existe no tiene sitemap', async () => {
    simularRed({ resolve: () => respuesta({ success: false }, 404) })
    const res = await visitar('/sitemap.xml')

    expect(res.statusCode).toBe(404)
    expect(res.headers['X-Robots-Tag']).toBe('noindex')
  })

  it('con el backend dormido contesta 503, para que Google vuelva después', async () => {
    simularRed({ resolve: sinRespuesta })
    const res = await visitar('/sitemap.xml')

    expect(res.statusCode).toBe(503)
    expect(res.headers['Retry-After']).toBe('600')
    expect(res.headers['Cache-Control']).toBe('no-store')
  })
})
