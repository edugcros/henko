/**
 * @jest-environment node
 */
import handler from '../../api/seo.js'

const HOST = 'exito.henkart.com.ar'
const TIENDA_HTML =
  '<html><head><title>Henkart</title></head><body><div id="root"></div></body></html>'
const LOGIN_VERCEL = '<html><head><title>Login – Vercel</title></head><body></body></html>'

const respuesta = (cuerpo, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => cuerpo,
  json: async () => cuerpo,
})

const simularRed = ({ html = respuesta(TIENDA_HTML), storeName = 'Mi Tienda' } = {}) => {
  global.fetch = jest.fn(async url => {
    if (url === `https://${HOST}/index.html`) return html
    if (url.includes('/tenants/resolve')) {
      return respuesta({
        success: true,
        data: {
          tenantId: '6b18da62945ca267af3b3637',
          name: 'Exito',
          domains: [{ hostname: HOST, status: 'active', context: 'storefront' }],
        },
      })
    }
    if (url.endsWith('/theme/public/6b18da62945ca267af3b3637')) {
      return respuesta({ success: true, data: { general: { storeName } } })
    }
    // Cualquier otra dirección es la interna del deploy: Vercel contesta su login con un 200.
    return respuesta(LOGIN_VERCEL)
  })
}

const visitar = async path => {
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
  await handler({ method: 'GET', headers: { host: HOST }, query: { path }, url: path }, res)
  return res
}

describe('HTML de las tiendas en Vercel', () => {
  const fetchOriginal = global.fetch

  beforeEach(() => {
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

  it.each([
    ['una página ajena', respuesta(LOGIN_VERCEL)],
    ['una redirección', respuesta('', 302)],
  ])('no publica %s como si fuera la tienda', async (_caso, html) => {
    simularRed({ html })
    const res = await visitar('/verify-email')

    expect(res.statusCode).toBe(503)
    expect(res.body).not.toContain('Vercel')
  })

  it('no se pide a sí misma si falta index.html', async () => {
    simularRed()
    const res = await visitar('/index.html')

    expect(res.statusCode).toBe(404)
    expect(global.fetch).not.toHaveBeenCalled()
  })
})
