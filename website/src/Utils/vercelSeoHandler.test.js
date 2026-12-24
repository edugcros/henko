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
      return respuesta({ success: true, data: { general: { storeName } } })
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
