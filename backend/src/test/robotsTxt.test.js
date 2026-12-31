// Qué deja leer a los buscadores el robots.txt de la API (api.henkart.com.ar).
//
// Las tiendas se arman en el navegador con lo que piden a la API, y Google respeta robots.txt
// también para esas lecturas. Con "Disallow: /" a secas armaba cada tienda vacía: sin
// productos, sin precios y sin el nombre del comercio. Lo que se fija acá son las dos mitades:
// que se puedan leer las lecturas públicas de una página de la tienda, y que el resto de la API
// siga cerrado.

import request from 'supertest'
import app from '../../app.js'

// Cómo decide Google: de las reglas que coinciden con la dirección gana la más larga, y si
// empatan gana Allow. "*" es cualquier texto y "$" marca el final.
// https://developers.google.com/search/docs/crawling-indexing/robots/robots_txt
const leerReglas = texto =>
  texto
    .split('\n')
    .map(linea => linea.replace(/#.*/, '').trim())
    .map(linea => linea.match(/^(allow|disallow):\s*(\S*)$/i))
    .filter(Boolean)
    .map(([, tipo, ruta]) => ({ permite: tipo.toLowerCase() === 'allow', ruta }))
    .filter(regla => regla.ruta)

const coincide = (ruta, url) => {
  const conFinal = ruta.endsWith('$')
  const patron = (conFinal ? ruta.slice(0, -1) : ruta)
    .split('*')
    .map(parte => parte.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp('^' + patron + (conFinal ? '$' : '')).test(url)
}

const sePuedeLeer = (reglas, url) => {
  const ganadora = reglas
    .filter(regla => coincide(regla.ruta, url))
    .sort((a, b) => b.ruta.length - a.ruta.length || Number(b.permite) - Number(a.permite))[0]
  return ganadora ? ganadora.permite : true
}

// Lo que pide la tienda para mostrar cada página, tomado del navegador en una tienda real
// (inicio, catálogo, producto, contacto y páginas legales).
const LECTURAS_DE_LA_TIENDA = [
  '/api/user/csrf-token',
  '/api/tenants/resolve?domains=mitienda.henkart.com.ar',
  '/api/tenants/policies',
  '/api/theme/public/6b2da3d0b05cb38bcc009b43',
  '/api/theme/public/6b2da3d0b05cb38bcc009b43?v=2',
  '/api/product',
  '/api/product?page=1&limit=12&sort=-createdAt',
  '/api/product/categories',
  '/api/product/categories/cascos/config',
  '/api/product/6b2da4b2b05cb38bcc009b54',
  '/api/product/casco-integral-arai',
  '/api/promotional-blocks/public',
  '/api/promotional-blocks/public?placement=home',
  '/api/promotional-blocks/public/hot-sale',
]

const CERRADO = [
  '/',
  '/health',
  '/api/health',
  '/api/products',
  '/api/product/admin/list',
  '/api/product/admin/drafts',
  '/api/tenants/me/settings',
  '/api/tenants/sitemap-hosts',
  '/api/theme/admin',
  '/api/user/me',
  '/api/user/wishlist',
  '/api/user/login',
  '/api/metrics/events',
  '/api/promotional-blocks/',
  '/api/order',
  '/api/internal/jobs/precios',
  '/uploads/product-analysis/123/foto.jpg',
]

describe('robots.txt de la API', () => {
  let reglas

  beforeAll(async () => {
    const res = await request(app).get('/robots.txt')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/^text\/plain/)
    expect(res.text).toMatch(/^User-agent: \*$/m)
    reglas = leerReglas(res.text)
  })

  test.each(LECTURAS_DE_LA_TIENDA)('deja leer %s, que la tienda necesita', url => {
    expect(sePuedeLeer(reglas, url)).toBe(true)
  })

  test.each(CERRADO)('no deja leer %s', url => {
    expect(sePuedeLeer(reglas, url)).toBe(false)
  })
})

describe('X-Robots-Tag', () => {
  test('ninguna respuesta de la API se indexa, aunque se pueda leer', async () => {
    const res = await request(app).get('/api/ruta-que-no-existe')
    expect(res.headers['x-robots-tag']).toBe('noindex')
  })

  test('tampoco el robots.txt ni los archivos sueltos', async () => {
    const res = await request(app).get('/robots.txt')
    expect(res.headers['x-robots-tag']).toBe('noindex')
  })
})
