import { jest } from '@jest/globals'
import mongoose from 'mongoose'
import request from 'supertest'

import app from '../../app.js'
import Product, { buildVariantKeyFromAttributes } from '../models/productModel.js'
import ProductAnalysisJob from '../models/productAnalysisJobModel.js'
import User from '../models/userModel.js'
import Tenant from '../models/tenantModel.js'
import { connectTestDB, disconnectTestDB, resetCollections } from './testDB.js'
import { authHeaders, createTestTenant, createTestUser, getCSRFToken } from './testSetup.js'
import { decrementLineStock } from '../services/orderInventoryService.js'
import {
  applyStockBaselines,
  getPublishBlockers,
  normalizeAiConfidence,
  PUBLISHABLE_PRODUCT_QUERY,
} from '../controller/productCtrl.js'

describe('product controller', () => {
  let tenantContext
  let adminSession
  let csrf
  let productId

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)

    tenantContext = await createTestTenant()
    adminSession = await createTestUser({
      tenantId: tenantContext.tenant._id,
      email: 'product-admin@test.com',
      role: 'admin',
    })
    csrf = await getCSRFToken(tenantContext.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('creates a product as tenant admin', async () => {
    const res = await request(app)
      .post('/api/product')
      .set(
        authHeaders({
          token: adminSession.token,
          domain: tenantContext.adminDomain,
          csrfToken: csrf.csrfToken,
          csrfCookie: csrf.csrfCookie,
        }),
      )
      .send({
        title: 'Producto de prueba',
        description: 'Descripción de prueba',
        marca: 'PruebaBrand',
        categoria: 'TestCategory',
        subcategoria: 'General',
        price: 1000,
        stock: 10,
      })

    expect(res.statusCode).toBe(201)
    expect(res.body.success).toBe(true)
    expect(res.body.data.title).toBe('Producto de prueba')
    productId = res.body.data._id
  })

  test('returns storefront products for the resolved tenant', async () => {
    const res = await request(app)
      .get('/api/product')
      .set('x-tenant-domain', tenantContext.shopDomain)

    expect(res.statusCode).toBe(200)
    expect(res.body.success).toBe(true)
    expect(Array.isArray(res.body.data)).toBe(true)
  })

  test('returns a storefront product by id', async () => {
    const res = await request(app)
      .get(`/api/product/${productId}`)
      .set('x-tenant-domain', tenantContext.shopDomain)

    expect(res.statusCode).toBe(200)
    expect(String(res.body.data._id)).toBe(String(productId))
  })

  test('el sitemap lista los productos visibles con solo su id y su fecha', async () => {
    const oculto = await Product.create({
      tenantId: tenantContext.tenant._id,
      title: 'Producto oculto',
      slug: 'producto-oculto-sitemap',
      description: 'No tiene que llegar a Google',
      marca: 'PruebaBrand',
      categoria: 'TestCategory',
      subcategoria: 'General',
      price: 1000,
      stock: 10,
      visibility: 'hidden',
    })

    const res = await request(app)
      .get('/api/product/sitemap')
      .set('x-tenant-domain', tenantContext.shopDomain)

    expect(res.statusCode).toBe(200)
    expect(res.body.success).toBe(true)
    const ids = res.body.data.map(entry => entry.id)
    expect(ids).toContain(String(productId))
    expect(ids).not.toContain(String(oculto._id))
    // Nada de precios ni costos: es una lista pública.
    res.body.data.forEach(entry => {
      expect(Object.keys(entry).sort()).toEqual(['id', 'updatedAt'])
    })

    await Product.deleteOne({ _id: oculto._id }).setOptions({ tenantId: tenantContext.tenant._id })
  })

  test('updates a product as tenant admin', async () => {
    const res = await request(app)
      .put(`/api/product/${productId}`)
      .set(
        authHeaders({
          token: adminSession.token,
          domain: tenantContext.adminDomain,
          csrfToken: csrf.csrfToken,
          csrfCookie: csrf.csrfCookie,
        }),
      )
      .send({ price: 1500 })

    expect(res.statusCode).toBe(200)
    expect(res.body.data.price).toBe(1500)
  })

  test('el posicionamiento SEO del formulario se guarda de verdad', async () => {
    // El alta tiene una sección entera —intención, posicionamiento, audiencia,
    // enfoque, preguntas frecuentes y pilares— con un botón que avisa
    // "Posicionamiento SEO creado". El servidor los tiraba todos: el schema no
    // los declaraba y el normalizador devolvía solo cinco claves.
    const res = await request(app)
      .post('/api/product')
      .set(
        authHeaders({
          token: adminSession.token,
          domain: tenantContext.adminDomain,
          csrfToken: csrf.csrfToken,
          csrfCookie: csrf.csrfCookie,
        }),
      )
      .send({
        title: 'Producto con posicionamiento',
        description: 'Descripción',
        marca: 'PruebaBrand',
        categoria: 'TestCategory',
        subcategoria: 'General',
        price: 2000,
        stock: 5,
        seoFocusKeyword: 'motocicleta adventure',
        seoSearchIntent: 'commercial',
        seoPositioning: 'Se posiciona para búsquedas de intención comercial.',
        seoTargetAudience: 'Usuarios que buscan una moto para ruta y uso mixto',
        seoContentAngle: 'Destacar autonomía y confort',
        seoFaq: ['¿Qué motor tiene?', '¿Para qué uso sirve?'],
        seoContentPillars: ['motocicleta', 'adventure', 'ruta'],
        descripcionTecnica: 'Motor bicilíndrico, chasis de acero, tablero digital.',
      })

    expect(res.statusCode).toBe(201)

    const guardado = await Product.findById(res.body.data._id)
      .setOptions({ tenantId: String(tenantContext.tenant._id) })
      .lean()

    expect(guardado.seo.focusKeyword).toBe('motocicleta adventure')
    expect(guardado.seo.searchIntent).toBe('commercial')
    expect(guardado.seo.positioning).toContain('intención comercial')
    expect(guardado.seo.targetAudience).toContain('ruta y uso mixto')
    expect(guardado.seo.contentAngle).toBe('Destacar autonomía y confort')
    // Las preguntas conservan las mayúsculas: son texto que se lee tal cual.
    expect(guardado.seo.faq).toEqual(['¿Qué motor tiene?', '¿Para qué uso sirve?'])
    expect(guardado.seo.contentPillars).toEqual(['motocicleta', 'adventure', 'ruta'])

    // La ficha técnica que escribe una persona: la tienda la muestra en su
    // propia pestaña y hasta ahora solo sobrevivía si la había escrito la IA,
    // de rebote, dentro del JSON crudo del análisis.
    expect(guardado.technicalDescription).toContain('Motor bicilíndrico')

    // Y editar el producto desde una pantalla que NO muestra estos campos no
    // puede borrarlos.
    const editado = await request(app)
      .put(`/api/product/${res.body.data._id}`)
      .set(
        authHeaders({
          token: adminSession.token,
          domain: tenantContext.adminDomain,
          csrfToken: csrf.csrfToken,
          csrfCookie: csrf.csrfCookie,
        }),
      )
      .send({ metaTitle: 'Otro título para buscadores' })

    expect(editado.statusCode).toBe(200)
    expect(editado.body.data.seo.metaTitle).toBe('Otro título para buscadores')
    expect(editado.body.data.seo.focusKeyword).toBe('motocicleta adventure')
    expect(editado.body.data.seo.faq).toHaveLength(2)
    expect(editado.body.data.technicalDescription).toContain('Motor bicilíndrico')
  })

  test('deletes a product as tenant admin', async () => {
    const res = await request(app)
      .delete(`/api/product/${productId}`)
      .set(
        authHeaders({
          token: adminSession.token,
          domain: tenantContext.adminDomain,
          csrfToken: csrf.csrfToken,
          csrfCookie: csrf.csrfCookie,
        }),
      )

    expect(res.statusCode).toBe(200)
    expect(res.body.success).toBe(true)
  })
})

// ─── Fase 0: ida y vuelta del producto ──────────────────────────────────────
//
// Red de seguridad antes de tocar el alta y la edición. Fija lo que HAY QUE
// CONSERVAR: lo que se crea se puede leer igual, y una edición parcial no
// borra lo que no mandó. Los defectos conocidos (stock pisado al editar,
// atributos de variante perdidos, envío digital, etc.) los fija cada PR que
// los arregla, no estos tests.

describe('producto · ida y vuelta (alta → lectura → edición → lectura)', () => {
  let ctx
  let admin
  let csrfAdmin
  let otroCtx
  let otroAdmin
  let csrfOtro

  const headersDe = (session, context, token) =>
    authHeaders({
      token: session.token,
      domain: context.adminDomain,
      csrfToken: token.csrfToken,
      csrfCookie: token.csrfCookie,
    })

  const leer = id => Product.findById(id).setOptions({ tenantId: ctx.tenant._id }).lean()

  const productoCompleto = () => ({
    title: 'Campera impermeable',
    description: 'Campera para moto, impermeable y con protecciones.',
    marca: 'Henkart',
    categoria: 'Indumentaria',
    subcategoria: 'Camperas',
    condicion: 'nuevo',
    price: 50000,
    compareAtPrice: 60000,
    currency: 'ARS',
    status: 'draft',
    visibility: 'hidden',
    hasVariants: true,
    variantAttributes: [
      { name: 'color', label: 'Color', type: 'color' },
      { name: 'talle', label: 'Talle', type: 'select' },
    ],
    variants: [
      { attributes: { color: 'Negro', talle: 'M' }, price: 50000, stock: 4, sku: 'CAMP-NEG-M' },
      { attributes: { color: 'Negro', talle: 'L' }, price: 52000, stock: 6, sku: 'CAMP-NEG-L' },
    ],
    specifications: [{ key: 'material', label: 'Material', value: 'Cordura', filterable: true }],
    seo: {
      metaTitle: 'Campera impermeable para moto',
      metaDescription: 'Campera de cordura con protecciones.',
      keywords: ['campera', 'moto'],
      searchIntent: 'commercial',
    },
    logistics: { weightKg: 1.5, dimensionsCm: { length: 40, width: 30, height: 10 } },
    tags: ['moto', 'invierno'],
  })

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)

    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'ida-vuelta@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)

    otroCtx = await createTestTenant({ name: 'Otra tienda' })
    otroAdmin = await createTestUser({
      tenantId: otroCtx.tenant._id,
      email: 'otro-admin@test.com',
      role: 'admin',
    })
    csrfOtro = await getCSRFToken(otroCtx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  const crear = async (body = productoCompleto()) => {
    const res = await request(app)
      .post('/api/product')
      .set(headersDe(admin, ctx, csrfAdmin))
      .send(body)
    expect(res.statusCode).toBe(201)
    return res.body.data._id
  }

  const editar = (id, body, session = admin, context = ctx, token = csrfAdmin) =>
    request(app)
      .put(`/api/product/${id}`)
      .set(headersDe(session, context, token))
      .send(body)

  test('lo que se crea se guarda: datos, variantes, especificaciones, SEO y logística', async () => {
    const guardado = await leer(await crear())

    expect(guardado).toMatchObject({
      title: 'Campera impermeable',
      marca: 'Henkart',
      categoria: 'Indumentaria',
      subcategoria: 'Camperas',
      condicion: 'nuevo',
      price: 50000,
      compareAtPrice: 60000,
      status: 'draft',
      visibility: 'hidden',
      hasVariants: true,
      tags: ['moto', 'invierno'],
    })
    expect(guardado.slug).toBeTruthy()
    // createProduct genera un SKU de producto cuando no viene ninguno.
    expect(guardado.sku).toBeTruthy()

    expect(guardado.variants).toHaveLength(2)
    expect(guardado.variants.map(v => v.sku)).toEqual(['CAMP-NEG-M', 'CAMP-NEG-L'])
    expect(guardado.variants.map(v => v.stock)).toEqual([4, 6])
    // Con variantes, el stock del producto es la suma de las activas.
    expect(guardado.stock).toBe(10)
    expect(guardado.variantAttributes.map(a => a.name)).toEqual(['color', 'talle'])

    expect(guardado.specifications).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'material', value: 'Cordura' })]),
    )
    expect(guardado.seo).toMatchObject({
      metaTitle: 'Campera impermeable para moto',
      searchIntent: 'commercial',
    })
    expect(guardado.logistics.weightKg).toBe(1.5)
  })

  test('una edición parcial no borra lo que no mandó', async () => {
    const id = await crear()
    const antes = await leer(id)

    const res = await editar(id, { price: 55000 })
    expect(res.statusCode).toBe(200)

    const despues = await leer(id)
    expect(despues.price).toBe(55000)

    // Todo lo demás, intacto.
    for (const campo of [
      'title',
      'description',
      'marca',
      'categoria',
      'subcategoria',
      'slug',
      'sku',
      'stock',
      'tags',
    ]) {
      expect(despues[campo]).toEqual(antes[campo])
    }
    expect(despues.variants.map(v => [v.key, v.sku, v.stock, String(v._id)])).toEqual(
      antes.variants.map(v => [v.key, v.sku, v.stock, String(v._id)]),
    )
    expect(despues.specifications).toEqual(antes.specifications)
    expect(despues.seo.metaTitle).toBe(antes.seo.metaTitle)
    expect(despues.logistics.weightKg).toBe(antes.logistics.weightKg)
  })

  test('editar sin mandar stock no toca el stock', async () => {
    const id = await crear({
      ...productoCompleto(),
      hasVariants: false,
      variants: [],
      variantAttributes: [],
      stock: 7,
    })

    const res = await editar(id, { title: 'Campera impermeable 2026' })

    // La edición tiene que haber pasado de verdad: un PUT rechazado tampoco
    // tocaría el stock, y el test pasaría sin probar nada.
    expect(res.statusCode).toBe(200)
    const despues = await leer(id)
    expect(despues.title).toBe('Campera impermeable 2026')
    expect(despues.stock).toBe(7)
  })

  test('mandar stock explícito lo reemplaza (comportamiento actual que se conserva)', async () => {
    const id = await crear({
      ...productoCompleto(),
      hasVariants: false,
      variants: [],
      variantAttributes: [],
      stock: 7,
    })

    const res = await editar(id, { stock: 3 })

    expect(res.statusCode).toBe(200)
    expect((await leer(id)).stock).toBe(3)
  })

  test('otra tienda no puede editar el producto', async () => {
    const id = await crear()

    const res = await editar(id, { price: 1 }, otroAdmin, otroCtx, csrfOtro)

    expect([403, 404]).toContain(res.statusCode)
    expect((await leer(id)).price).toBe(50000)
  })
})

// ─── PR 1: una venta mientras se edita no se pisa ───────────────────────────
//
// El formulario de edición manda el stock que vio al abrirse. Si mientras
// tanto se vendía, guardar cualquier cambio devolvía el stock al valor viejo
// y se vendía lo que ya no había. Con `stockBaseline` el backend aplica la
// diferencia sobre el valor actual. Las ventas se simulan con el mismo
// decrementLineStock que usan los pedidos.

describe('stock · una venta mientras se edita no se pisa', () => {
  let ctx
  let admin
  let csrfAdmin

  const leer = id => Product.findById(id).setOptions({ tenantId: ctx.tenant._id }).lean()
  const editar = (id, body) =>
    request(app)
      .put(`/api/product/${id}`)
      .set(
        authHeaders({
          token: admin.token,
          domain: ctx.adminDomain,
          csrfToken: csrfAdmin.csrfToken,
          csrfCookie: csrfAdmin.csrfCookie,
        }),
      )
      .send(body)

  const crear = async extra => {
    const res = await request(app)
      .post('/api/product')
      .set(
        authHeaders({
          token: admin.token,
          domain: ctx.adminDomain,
          csrfToken: csrfAdmin.csrfToken,
          csrfCookie: csrfAdmin.csrfCookie,
        }),
      )
      .send({
        title: `Casco ${Math.random()}`,
        description: 'Casco integral',
        marca: 'Henkart',
        categoria: 'Accesorios',
        subcategoria: 'Cascos',
        price: 30000,
        status: 'active',
        visibility: 'visible',
        ...extra,
      })
    expect(res.statusCode).toBe(201)
    return res.body.data._id
  }

  const vender = (productId, count, variantId = null) =>
    decrementLineStock({
      tenantId: ctx.tenant._id,
      line: { product: productId, count, variantId, titleSnapshot: 'Casco' },
    })

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'stock-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('cambiar el precio con el formulario abierto no devuelve el stock vendido', async () => {
    const id = await crear({ stock: 10 })
    await vender(id, 2) // queda en 8 mientras el formulario muestra 10

    const res = await editar(id, { price: 32000, stock: 10, stockBaseline: 10 })

    expect(res.statusCode).toBe(200)
    expect((await leer(id)).stock).toBe(8)
    expect((await leer(id)).price).toBe(32000)
  })

  test('si el comercio suma unidades, se suman sobre lo que quedó', async () => {
    const id = await crear({ stock: 10 })
    await vender(id, 2) // 8

    await editar(id, { stock: 15, stockBaseline: 10 }) // +5 cargadas

    expect((await leer(id)).stock).toBe(13)
  })

  test('nunca queda negativo', async () => {
    const id = await crear({ stock: 5 })
    await vender(id, 3) // 2

    await editar(id, { stock: 0, stockBaseline: 5 }) // el comercio lo pone en 0

    expect((await leer(id)).stock).toBe(0)
  })

  test('con variantes: cada una conserva lo vendido y aplica su propio cambio', async () => {
    const id = await crear({
      hasVariants: true,
      variantAttributes: [{ name: 'talle', label: 'Talle', type: 'select' }],
      variants: [
        { attributes: { talle: 'M' }, price: 30000, stock: 4, sku: 'CASCO-M' },
        { attributes: { talle: 'L' }, price: 30000, stock: 6, sku: 'CASCO-L' },
      ],
    })
    const creado = await leer(id)
    const [m, l] = creado.variants
    await vender(id, 1, m._id) // M queda en 3

    const res = await editar(id, {
      hasVariants: true,
      variants: [
        {
          _id: m._id,
          attributes: { talle: 'M' },
          price: 30000,
          stock: 4,
          stockBaseline: 4,
          sku: 'CASCO-M',
        },
        {
          _id: l._id,
          attributes: { talle: 'L' },
          price: 30000,
          stock: 9,
          stockBaseline: 6,
          sku: 'CASCO-L',
        },
      ],
    })

    expect(res.statusCode).toBe(200)
    const despues = await leer(id)
    const porSku = Object.fromEntries(despues.variants.map(v => [v.sku, v.stock]))
    expect(porSku).toEqual({ 'CASCO-M': 3, 'CASCO-L': 9 })
    expect(despues.stock).toBe(12)
  })

  test('una variante nueva usa su valor tal cual', async () => {
    const id = await crear({
      hasVariants: true,
      variantAttributes: [{ name: 'talle', label: 'Talle', type: 'select' }],
      variants: [{ attributes: { talle: 'M' }, price: 30000, stock: 4, sku: 'NUEVA-M' }],
    })
    const [m] = (await leer(id)).variants

    await editar(id, {
      hasVariants: true,
      variants: [
        {
          _id: m._id,
          attributes: { talle: 'M' },
          price: 30000,
          stock: 4,
          stockBaseline: 4,
          sku: 'NUEVA-M',
        },
        { attributes: { talle: 'XL' }, price: 30000, stock: 2, stockBaseline: 99, sku: 'NUEVA-XL' },
      ],
    })

    const porSku = Object.fromEntries((await leer(id)).variants.map(v => [v.sku, v.stock]))
    expect(porSku).toEqual({ 'NUEVA-M': 4, 'NUEVA-XL': 2 })
  })

  test('applyStockBaselines no devuelve stock negativo por su cuenta', () => {
    // El modelo también lo corrige al guardar, pero la diferencia no puede
    // depender de eso: el resultado tiene que ser válido antes de llegar ahí.
    const resultado = applyStockBaselines({
      product: { stock: 2, variants: [] },
      updates: { stock: 0 },
      stockBaseline: 5,
      variantBaselines: new Map(),
    })

    expect(resultado.stock).toBe(0)
  })

  test('applyStockBaselines no acumula si la transacción se reintenta', () => {
    const product = { stock: 8, variants: [] }
    const updates = { stock: 10, price: 1 }

    const primero = applyStockBaselines({
      product,
      updates,
      stockBaseline: 10,
      variantBaselines: new Map(),
    })
    const segundo = applyStockBaselines({
      product,
      updates,
      stockBaseline: 10,
      variantBaselines: new Map(),
    })

    expect(primero.stock).toBe(8)
    expect(segundo.stock).toBe(8)
    // `updates` no se toca: es lo que se reutiliza en el reintento.
    expect(updates.stock).toBe(10)
  })
})

// ─── PR 3: los atributos de variante se guardan completos ───────────────────
//
// El controlador normalizaba values, required y sortOrder, pero el esquema
// solo declaraba name, label y type: el modo strict de Mongoose descartaba el
// resto en silencio. Se perdían el orden de los talles y los valores definidos.

describe('variantes · los atributos se guardan completos', () => {
  let ctx
  let admin
  let csrfAdmin

  const headers = () =>
    authHeaders({
      token: admin.token,
      domain: ctx.adminDomain,
      csrfToken: csrfAdmin.csrfToken,
      csrfCookie: csrfAdmin.csrfCookie,
    })
  const leer = id => Product.findById(id).setOptions({ tenantId: ctx.tenant._id }).lean()

  const atributos = [
    {
      name: 'talle',
      label: 'Talle',
      type: 'select',
      values: ['S', 'M', 'L', 'XL'],
      required: true,
      sortOrder: 0,
    },
    {
      name: 'color',
      label: 'Color',
      type: 'color',
      values: ['Negro', 'Blanco'],
      required: false,
      sortOrder: 1,
    },
  ]

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'atributos-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  const crear = async () => {
    const res = await request(app)
      .post('/api/product')
      .set(headers())
      .send({
        title: `Remera ${Math.random()}`,
        description: 'Remera de algodón',
        marca: 'Henkart',
        categoria: 'Indumentaria',
        subcategoria: 'Remeras',
        price: 15000,
        hasVariants: true,
        variantAttributes: atributos,
        variants: [
          {
            attributes: { talle: 'M', color: 'Negro' },
            price: 15000,
            stock: 3,
            sku: `R-M-${Math.random()}`,
          },
        ],
      })
    expect(res.statusCode).toBe(201)
    return res.body.data._id
  }

  test('values, required y sortOrder sobreviven al alta', async () => {
    const guardado = await leer(await crear())

    expect(guardado.variantAttributes).toEqual([
      expect.objectContaining({
        name: 'talle',
        values: ['S', 'M', 'L', 'XL'],
        required: true,
        sortOrder: 0,
      }),
      expect.objectContaining({
        name: 'color',
        values: ['Negro', 'Blanco'],
        required: false,
        sortOrder: 1,
      }),
    ])
  })

  test('una edición que no los manda los conserva', async () => {
    const id = await crear()

    const res = await request(app).put(`/api/product/${id}`).set(headers()).send({ price: 16000 })

    expect(res.statusCode).toBe(200)
    expect((await leer(id)).variantAttributes[0].values).toEqual(['S', 'M', 'L', 'XL'])
  })

  test('una edición que los manda los actualiza', async () => {
    const id = await crear()

    const res = await request(app)
      .put(`/api/product/${id}`)
      .set(headers())
      .send({
        variantAttributes: [{ ...atributos[0], values: ['M', 'L'] }, atributos[1]],
      })

    expect(res.statusCode).toBe(200)
    expect((await leer(id)).variantAttributes[0].values).toEqual(['M', 'L'])
  })
})

// ─── PR 4: el tipo de envío se conserva ─────────────────────────────────────
//
// AddProduct manda `shipping: { type, requiresShipping }`; el controlador lo
// pasaba por normalizeText, que solo acepta texto, y un producto digital se
// guardaba como 'standard'. Y en la edición, mandar solo la garantía rearmaba
// toda la logística: tipo 'standard', peso y medidas en 0.

describe('logística · el tipo de envío y los datos guardados se conservan', () => {
  let ctx
  let admin
  let csrfAdmin

  const headers = () =>
    authHeaders({
      token: admin.token,
      domain: ctx.adminDomain,
      csrfToken: csrfAdmin.csrfToken,
      csrfCookie: csrfAdmin.csrfCookie,
    })
  const leer = id => Product.findById(id).setOptions({ tenantId: ctx.tenant._id }).lean()
  const base = () => ({
    title: `Curso ${Math.random()}`,
    description: 'Curso online de mecánica',
    marca: 'Henkart',
    categoria: 'Cursos',
    subcategoria: 'Online',
    price: 20000,
    stock: 100,
  })
  const crear = async extra => {
    const res = await request(app)
      .post('/api/product')
      .set(headers())
      .send({ ...base(), ...extra })
    expect(res.statusCode).toBe(201)
    return res.body.data._id
  }
  const editar = (id, body) => request(app).put(`/api/product/${id}`).set(headers()).send(body)

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'logistica-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('un producto digital creado desde AddProduct queda digital', async () => {
    // El payload exacto de AddProduct (buildLogisticsPayload): objeto en
    // logistics.shipping y repetido en la raíz.
    const shipping = { type: 'digital', requiresShipping: false }
    const id = await crear({
      shipping,
      weightKg: 0,
      logistics: { weightKg: 0, dimensions: { length: 0, width: 0, height: 0 }, shipping },
    })

    expect((await leer(id)).logistics.shippingType).toBe('digital')
  })

  test('el formato plano de EditProduct sigue funcionando', async () => {
    const id = await crear({ logistics: { shippingType: 'fragile', weightKg: 2 } })

    const guardado = await leer(id)
    expect(guardado.logistics.shippingType).toBe('fragile')
    expect(guardado.logistics.weightKg).toBe(2)
  })

  test('un tipo desconocido cae en standard, como antes', async () => {
    const id = await crear({ shipping: { type: 'teletransporte' } })

    expect((await leer(id)).logistics.shippingType).toBe('standard')
  })

  test('editar solo la garantía no borra el tipo de envío, el peso ni las medidas', async () => {
    const id = await crear({
      logistics: {
        shippingType: 'refrigerated',
        weightKg: 3.5,
        dimensionsCm: { length: 40, width: 30, height: 20 },
      },
    })

    const res = await editar(id, { warranty: '6 meses' })

    expect(res.statusCode).toBe(200)
    expect((await leer(id)).logistics).toMatchObject({
      shippingType: 'refrigerated',
      weightKg: 3.5,
      dimensionsCm: { length: 40, width: 30, height: 20 },
      warranty: '6 meses',
    })
  })

  test('editar con el objeto de AddProduct cambia el tipo', async () => {
    const id = await crear({ logistics: { shippingType: 'standard' } })

    await editar(id, { shipping: { type: 'digital', requiresShipping: false } })

    expect((await leer(id)).logistics.shippingType).toBe('digital')
  })

  test('vaciar la garantía o el país de origen los borra de verdad', async () => {
    const id = await crear({ logistics: { warranty: '12 meses', originCountry: 'Argentina' } })

    const res = await editar(id, { logistics: { warranty: '', originCountry: '' } })

    expect(res.statusCode).toBe(200)
    expect((await leer(id)).logistics).toMatchObject({ warranty: '', originCountry: '' })
  })

  test('mandar una sola medida conserva las otras', async () => {
    const id = await crear({ logistics: { dimensionsCm: { length: 40, width: 30, height: 20 } } })

    await editar(id, { logistics: { dimensionsCm: { length: 50 } } })

    expect((await leer(id)).logistics.dimensionsCm).toEqual({ length: 50, width: 30, height: 20 })
  })

  test('un cero explícito se respeta y no vuelve al valor guardado', async () => {
    const id = await crear({ logistics: { weightKg: 4 } })

    await editar(id, { logistics: { weightKg: 0 } })

    expect((await leer(id)).logistics.weightKg).toBe(0)
  })
})

describe('alta recuperable · reintentar no duplica el producto', () => {
  let ctx
  let admin
  let csrfAdmin

  const headers = () =>
    authHeaders({
      token: admin.token,
      domain: ctx.adminDomain,
      csrfToken: csrfAdmin.csrfToken,
      csrfCookie: csrfAdmin.csrfCookie,
    })
  const base = () => ({
    title: 'Casco integral AGV',
    description: 'Casco de prueba',
    marca: 'AGV',
    categoria: 'Cascos',
    subcategoria: 'Integrales',
    price: 150000,
    stock: 3,
  })
  const crear = extra =>
    request(app)
      .post('/api/product')
      .set(headers())
      .send({ ...base(), ...extra })
  const contar = filtro =>
    Product.countDocuments({ tenantId: ctx.tenant._id, ...filtro }).setOptions({
      tenantId: ctx.tenant._id,
    })

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)
    await ProductAnalysisJob.deleteMany({}).setOptions({ ignoreTenant: true, platformScope: 'test:fixture-cleanup' })
    await Product.createIndexes()
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'alta-recuperable-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('el mismo clientRequestId devuelve el producto ya creado, no otro', async () => {
    const clientRequestId = 'alta-1111-2222-3333'

    const primero = await crear({ clientRequestId })
    const reintento = await crear({ clientRequestId, title: 'Otro título' })

    expect(primero.statusCode).toBe(201)
    expect(reintento.statusCode).toBe(200)
    expect(reintento.body.replayed).toBe(true)
    expect(reintento.body.data._id).toBe(primero.body.data._id)
    expect(await contar({ clientRequestId })).toBe(1)
  })

  test('intentos distintos crean productos distintos', async () => {
    const a = await crear({ clientRequestId: 'alta-aaaa-0001' })
    const b = await crear({ clientRequestId: 'alta-bbbb-0002' })

    expect(a.statusCode).toBe(201)
    expect(b.statusCode).toBe(201)
    expect(b.body.data._id).not.toBe(a.body.data._id)
  })

  test('un clientRequestId con formato inválido se ignora y no bloquea el alta', async () => {
    const a = await crear({ clientRequestId: 'x' })
    const b = await crear({ clientRequestId: 'x' })

    expect(a.statusCode).toBe(201)
    expect(b.statusCode).toBe(201)
    expect(a.body.data.clientRequestId).toBeUndefined()
  })

  test('dos pedidos simultáneos del mismo intento dejan un solo producto', async () => {
    const clientRequestId = 'alta-doble-clic-0001'

    const respuestas = await Promise.all([crear({ clientRequestId }), crear({ clientRequestId })])

    expect(respuestas.map(r => r.statusCode).sort()).toEqual([200, 201])
    expect(respuestas[0].body.data._id).toBe(respuestas[1].body.data._id)
    expect(await contar({ clientRequestId })).toBe(1)
  })

  test('un análisis ya convertido en producto no crea un segundo producto', async () => {
    const aiAgentJobId = new mongoose.Types.ObjectId().toString()

    const primero = await crear({ aiAgentJobId })
    const reintento = await crear({ aiAgentJobId })

    expect(primero.statusCode).toBe(201)
    expect(reintento.statusCode).toBe(200)
    expect(reintento.body.data._id).toBe(primero.body.data._id)
  })

  test('reconoce el producto que el servidor creó solo desde ese análisis', async () => {
    const existente = await Product.create({
      ...base(),
      tenantId: ctx.tenant._id,
      slug: `creado-por-el-servidor-${Date.now()}`,
      sku: `SERVIDOR-${Date.now()}`,
      status: 'draft',
      visibility: 'hidden',
    })
    const [job] = await ProductAnalysisJob.create(
      [
        {
          tenantId: ctx.tenant._id,
          imageUrl: 'https://res.cloudinary.com/demo/image/upload/casco.jpg',
          createdProductId: existente._id,
        },
      ],
      { tenantId: ctx.tenant._id },
    )

    const res = await crear({ aiAgentJobId: String(job._id) })

    expect(res.statusCode).toBe(200)
    expect(res.body.data._id).toBe(String(existente._id))
  })

  test('si el producto de ese análisis se borró, se puede crear de nuevo', async () => {
    const aiAgentJobId = new mongoose.Types.ObjectId().toString()
    const primero = await crear({ aiAgentJobId })
    await Product.updateOne(
      { _id: primero.body.data._id },
      { $set: { isDeleted: true } },
    ).setOptions({ tenantId: ctx.tenant._id })

    const otra = await crear({ aiAgentJobId })

    expect(otra.statusCode).toBe(201)
    expect(otra.body.data._id).not.toBe(primero.body.data._id)
  })

  test('reintentar una subida de imagen que ya se guardó no la duplica', async () => {
    const sharp = (await import('sharp')).default
    const fs = await import('fs/promises')
    const path = await import('path')
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 0, b: 0 } },
    })
      .png()
      .toBuffer()
    const previousDriver = process.env.STORAGE_DRIVER
    process.env.STORAGE_DRIVER = 'local'

    const creado = await crear({ status: 'draft', visibility: 'hidden' })
    const id = creado.body.data._id
    const subir = clientUploadId =>
      request(app)
        .post(`/api/product/${id}/upload-image`)
        .set(headers())
        .field('clientUploadId', clientUploadId)
        .attach('images', png, 'casco.png')

    try {
      const primera = await subir('alta-imagenes-0001:rc-upload-1')
      const reintento = await subir('alta-imagenes-0001:rc-upload-1')
      const otra = await subir('alta-imagenes-0001:rc-upload-2')

      expect(primera.statusCode).toBe(201)
      expect(reintento.statusCode).toBe(200)
      expect(reintento.body.replayed).toBe(true)
      expect(reintento.body.data).toHaveLength(1)
      expect(otra.statusCode).toBe(201)
      expect(otra.body.data.map(image => image.clientUploadId)).toEqual([
        'alta-imagenes-0001:rc-upload-1',
        'alta-imagenes-0001:rc-upload-2',
      ])
    } finally {
      if (previousDriver === undefined) delete process.env.STORAGE_DRIVER
      else process.env.STORAGE_DRIVER = previousDriver
      await fs.rm(path.resolve('uploads', 'products', String(id)), {
        recursive: true,
        force: true,
      })
    }
  })

  test('publicar el borrador lo deja visible, y un borrador borrado no se publica', async () => {
    const borrador = await crear({ status: 'draft', visibility: 'hidden' })
    const borrado = await crear({ status: 'draft', visibility: 'hidden' })
    // Completos: con foto, para que la regla de publicación no los frene.
    // Directo a la colección: el plugin de tenant no deja tocar tenantId
    // dentro de un $push, y la foto lo lleva.
    await Product.collection.updateMany(
      {
        _id: {
          $in: [borrador.body.data._id, borrado.body.data._id].map(
            id => new mongoose.Types.ObjectId(id),
          ),
        },
      },
      {
        $push: {
          images: { url: 'https://cdn.test/a.webp', public_id: 'a', tenantId: ctx.tenant._id },
        },
      },
    )
    await Product.updateOne(
      { _id: borrado.body.data._id },
      { $set: { isDeleted: true } },
    ).setOptions({ tenantId: ctx.tenant._id })

    const res = await request(app)
      .put('/api/product/admin/drafts/bulk-publish')
      .set(headers())
      .send({ productIds: [borrador.body.data._id, borrado.body.data._id] })

    expect(res.statusCode).toBe(200)
    expect(res.body.published).toBe(1)
    const publicado = await Product.findById(borrador.body.data._id)
      .setOptions({ tenantId: ctx.tenant._id })
      .lean()
    expect(publicado.status).toBe('active')
    expect(publicado.visibility).toBe('visible')
    expect(publicado.publishedAt).toBeTruthy()
  })
})

describe('publicación · una sola regla para publicar, y los borradores se guardan incompletos', () => {
  let ctx
  let admin
  let csrfAdmin

  const headers = () =>
    authHeaders({
      token: admin.token,
      domain: ctx.adminDomain,
      csrfToken: csrfAdmin.csrfToken,
      csrfCookie: csrfAdmin.csrfCookie,
    })
  const foto = () => ({ url: 'https://cdn.test/casco.webp', public_id: 'casco' })
  const completo = (extra = {}) => ({
    title: 'Casco integral AGV',
    description: 'Casco con visor',
    categoria: 'Cascos',
    subcategoria: 'Integrales',
    marca: 'AGV',
    images: [foto()],
    price: 150000,
    stock: 3,
    ...extra,
  })
  // El alta ignora `images` (las fotos se suben aparte): por eso ponerFoto.
  const crearBorrador = async extra => {
    const res = await request(app)
      .post('/api/product')
      .set(headers())
      .send({ ...completo(), status: 'draft', visibility: 'hidden', ...extra })
    expect(res.statusCode).toBe(201)
    return res.body.data._id
  }
  // Directo a la colección: el plugin de tenant no deja tocar tenantId dentro
  // de un $push, y la foto lo lleva.
  const ponerFoto = id =>
    Product.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $push: { images: { ...foto(), tenantId: ctx.tenant._id } } },
    )
  const leer = id => Product.findById(id).setOptions({ tenantId: ctx.tenant._id }).lean()
  const publicar = productIds =>
    request(app).put('/api/product/admin/drafts/bulk-publish').set(headers()).send({ productIds })

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'publicacion-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  describe('la regla', () => {
    test('un producto completo se puede publicar', () => {
      expect(getPublishBlockers(completo())).toEqual([])
    })

    test('dice todo lo que falta, con los mismos textos que el formulario', () => {
      expect(
        getPublishBlockers({ title: 'Producto sin título', images: [], price: 0, stock: 0 }),
      ).toEqual([
        'El título es obligatorio',
        'La descripción comercial es obligatoria',
        'La categoría es obligatoria',
        'La subcategoría es obligatoria',
        'La marca es obligatoria',
        'Debes subir al menos una imagen',
        'El precio debe ser mayor a 0.',
        'La cantidad en stock debe ser mayor a 0.',
      ])
    })

    test('con variantes: todas las activas con precio y al menos una con stock', () => {
      const variante = extra => ({ price: 1000, stock: 0, isActive: true, ...extra })
      const conVariantes = variants => completo({ hasVariants: true, stock: 0, variants })

      expect(getPublishBlockers(conVariantes([variante({ stock: 2 }), variante()]))).toEqual([])
      expect(getPublishBlockers(conVariantes([variante(), variante()]))).toEqual([
        'Al menos una variante activa necesita stock mayor a 0.',
      ])
      expect(getPublishBlockers(conVariantes([variante({ stock: 2, price: 0 })]))).toEqual([
        'Todas las variantes activas necesitan un precio mayor a 0.',
      ])
      expect(
        getPublishBlockers(conVariantes([variante({ stock: 5, price: 0, isActive: false })])),
      ).toEqual(['El producto necesita al menos una variante activa.'])
    })
  })

  // Lo mínimo de un borrador lo pone el modelo: título, descripción, marca,
  // categoría y subcategoría. Precio, stock y fotos recién para publicar.
  test('un borrador se guarda sin stock, sin precio y sin fotos', async () => {
    const id = await crearBorrador({ price: 0, stock: 0 })

    const guardado = await leer(id)
    expect(guardado.status).toBe('draft')
    expect(guardado.stock).toBe(0)
  })

  test('publicar en bloque publica lo completo y devuelve qué le falta al resto', async () => {
    const listo = await crearBorrador()
    await ponerFoto(listo)
    const sinStock = await crearBorrador({ stock: 0 })
    await ponerFoto(sinStock)
    const sinFoto = await crearBorrador()

    const res = await publicar([listo, sinStock, sinFoto])

    expect(res.statusCode).toBe(200)
    expect(res.body.published).toBe(1)
    expect(res.body.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          productId: String(sinStock),
          blockers: ['La cantidad en stock debe ser mayor a 0.'],
        }),
        expect.objectContaining({
          productId: String(sinFoto),
          blockers: ['Debes subir al menos una imagen'],
        }),
      ]),
    )
    expect(res.body.skipped).toHaveLength(2)
    expect((await leer(listo)).status).toBe('active')
    expect((await leer(sinStock)).status).toBe('draft')
    expect((await leer(sinFoto)).status).toBe('draft')
  })

  test('el filtro de la escritura y la regla dicen lo mismo sobre los mismos productos', async () => {
    const variante = extra => ({ key: `k${Math.random()}`, price: 1000, stock: 0, ...extra })
    const casos = {
      completo: completo(),
      sinFoto: completo({ images: [] }),
      sinStock: completo({ stock: 0 }),
      precioCero: completo({ price: 0 }),
      marcaEnBlanco: completo({ marca: '   ' }),
      tituloPorDefecto: completo({ title: 'Producto sin título' }),
      variantesOk: completo({
        hasVariants: true,
        stock: 0,
        variants: [variante({ stock: 2 }), variante()],
      }),
      variantesSinStock: completo({ hasVariants: true, stock: 0, variants: [variante()] }),
      variantePrecioCero: completo({
        hasVariants: true,
        variants: [variante({ stock: 2 }), variante({ price: 0 })],
      }),
      soloInactivaConStock: completo({
        hasVariants: true,
        variants: [variante({ stock: 5, isActive: false })],
      }),
      inactivaSinPrecio: completo({
        hasVariants: true,
        variants: [variante({ stock: 2 }), variante({ price: 0, isActive: false })],
      }),
    }
    const tag = `paridad-${Date.now()}`
    const ids = {}
    for (const [nombre, datos] of Object.entries(casos)) {
      const { insertedId } = await Product.collection.insertOne({
        ...datos,
        images: datos.images.map(image => ({ ...image, tenantId: ctx.tenant._id })),
        tenantId: ctx.tenant._id,
        slug: `${tag}-${nombre}`,
        tags: [tag],
        status: 'draft',
      })
      ids[nombre] = String(insertedId)
    }

    const porFiltro = new Set(
      (
        await Product.find({ tags: tag, ...PUBLISHABLE_PRODUCT_QUERY })
          .setOptions({ tenantId: ctx.tenant._id })
          .lean()
      ).map(product => String(product._id)),
    )
    const porRegla = new Set(
      Object.entries(casos)
        .filter(([, datos]) => getPublishBlockers(datos).length === 0)
        .map(([nombre]) => ids[nombre]),
    )

    expect([...porFiltro].sort()).toEqual([...porRegla].sort())
    expect(porRegla).toEqual(new Set([ids.completo, ids.variantesOk, ids.inactivaSinPrecio]))
  })

  test('un borrador que quedó incompleto entre la lectura y la escritura no se publica', async () => {
    const id = await crearBorrador({ stock: 0 })
    await ponerFoto(id)
    // La lectura ve una versión vieja y completa; en la base ya tiene stock 0.
    const vieja = { ...completo(), _id: new mongoose.Types.ObjectId(id), hasVariants: false }
    const find = jest.spyOn(Product, 'find').mockImplementationOnce(() => ({
      select: () => ({ setOptions: () => ({ lean: async () => [vieja] }) }),
    }))

    try {
      const res = await publicar([id])

      expect(res.body.published).toBe(0)
      expect(res.body.skipped).toEqual([
        expect.objectContaining({
          productId: id,
          blockers: ['La cantidad en stock debe ser mayor a 0.'],
        }),
      ])
      expect((await leer(id)).status).toBe('draft')
    } finally {
      find.mockRestore()
    }
  })

  test('pasar un borrador incompleto a activo desde la edición se rechaza y no cambia nada', async () => {
    const id = await crearBorrador({ stock: 0 })

    const res = await request(app)
      .put(`/api/product/${id}`)
      .set(headers())
      .send({ status: 'active', visibility: 'visible' })

    expect(res.statusCode).toBe(400)
    expect(res.body.message).toMatch(/Debes subir al menos una imagen/)
    expect(res.body.message).toMatch(/stock debe ser mayor a 0/)
    expect((await leer(id)).status).toBe('draft')
  })

  test('un borrador completo sí pasa a activo desde la edición', async () => {
    const id = await crearBorrador()
    await ponerFoto(id)

    const res = await request(app)
      .put(`/api/product/${id}`)
      .set(headers())
      .send({ status: 'active', visibility: 'visible' })

    expect(res.statusCode).toBe(200)
    expect((await leer(id)).status).toBe('active')
  })

  test('un producto ya publicado que no cumple la regla se sigue pudiendo editar', async () => {
    const res = await request(app)
      .post('/api/product')
      .set(headers())
      .send({ ...completo(), status: 'active', visibility: 'visible' })
    const id = res.body.data._id

    const edicion = await request(app)
      .put(`/api/product/${id}`)
      .set(headers())
      .send({ description: 'Casco con visor y pinlock', status: 'active' })

    expect(edicion.statusCode).toBe(200)
    expect((await leer(id)).description).toBe('Casco con visor y pinlock')
  })
})

describe('SEO · un solo slug y las intenciones del formulario se guardan', () => {
  let ctx
  let admin
  let csrfAdmin

  const headers = () =>
    authHeaders({
      token: admin.token,
      domain: ctx.adminDomain,
      csrfToken: csrfAdmin.csrfToken,
      csrfCookie: csrfAdmin.csrfCookie,
    })
  const base = () => ({
    title: 'Casco integral AGV K1',
    description: 'Casco con visor',
    marca: 'AGV',
    categoria: 'Cascos',
    subcategoria: 'Integrales',
    price: 150000,
    stock: 3,
  })
  const crear = async extra => {
    const res = await request(app)
      .post('/api/product')
      .set(headers())
      .send({ ...base(), ...extra })
    expect(res.statusCode).toBe(201)
    return res.body.data._id
  }
  const editar = (id, body) => request(app).put(`/api/product/${id}`).set(headers()).send(body)
  const leer = id => Product.findById(id).setOptions({ tenantId: ctx.tenant._id }).lean()

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'seo-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('el «Slug URL» del alta es el slug del producto, no solo el del SEO', async () => {
    const id = await crear({ slug: 'casco-agv-k1-pista', seo: { slug: 'casco-agv-k1-pista' } })

    const producto = await leer(id)
    expect(producto.slug).toBe('casco-agv-k1-pista')
    expect(producto.seo.slug).toBe('casco-agv-k1-pista')
  })

  test('si el slug está ocupado se hace único, y el del SEO es el mismo', async () => {
    const id = await crear({ slug: 'casco-agv-k1-pista' })

    const producto = await leer(id)
    expect(producto.slug).not.toBe('casco-agv-k1-pista')
    expect(producto.slug).toMatch(/^casco-agv-k1-pista-\d+$/)
    expect(producto.seo.slug).toBe(producto.slug)
  })

  test('sin slug cargado sale del título', async () => {
    const id = await crear({ title: 'Guantes Alpinestars SP-8' })

    const producto = await leer(id)
    expect(producto.slug).toBe('guantes-alpinestars-sp-8')
    expect(producto.seo.slug).toBe(producto.slug)
  })

  test('cambiar el slug en la edición cambia el del producto', async () => {
    const id = await crear({ title: 'Campera Dainese Racing' })

    const res = await editar(id, { slug: 'campera-dainese-racing-4' })

    expect(res.statusCode).toBe(200)
    const producto = await leer(id)
    expect(producto.slug).toBe('campera-dainese-racing-4')
    expect(producto.seo.slug).toBe('campera-dainese-racing-4')
  })

  test('cambiar el título con el slug de siempre lo regenera, y el del SEO lo sigue', async () => {
    const id = await crear({ title: 'Botas TCX Clima' })
    const antes = await leer(id)

    // Lo que manda EditProduct: el título nuevo y el slug que mostraba.
    const res = await editar(id, {
      title: 'Botas TCX Clima 2 Gore-Tex',
      slug: antes.slug,
      seo: { slug: antes.seo.slug, metaTitle: 'Botas TCX' },
    })

    expect(res.statusCode).toBe(200)
    const producto = await leer(id)
    expect(producto.slug).toBe('botas-tcx-clima-2-gore-tex')
    expect(producto.seo.slug).toBe('botas-tcx-clima-2-gore-tex')
  })

  test.each(['comparative', 'local', 'brand', 'commercial', 'informational'])(
    'la intención «%s» que ofrece el formulario se guarda',
    async intent => {
      const id = await crear({ title: `Casco ${intent}`, seoSearchIntent: intent })

      expect((await leer(id)).seo.searchIntent).toBe(intent)
    },
  )

  test('una intención desconocida se descarta, no rompe el alta', async () => {
    const id = await crear({ title: 'Casco intención rara', seoSearchIntent: 'viral' })

    expect((await leer(id)).seo.searchIntent).toBe('')
  })
})

describe('procedencia · qué hizo la IA y qué una persona', () => {
  let ctx
  let admin
  let csrfAdmin

  const headers = () =>
    authHeaders({
      token: admin.token,
      domain: ctx.adminDomain,
      csrfToken: csrfAdmin.csrfToken,
      csrfCookie: csrfAdmin.csrfCookie,
    })
  const base = () => ({
    title: `Casco ${Math.random()}`,
    description: 'Casco con visor',
    marca: 'AGV',
    categoria: 'Cascos',
    subcategoria: 'Integrales',
    price: 150000,
    stock: 3,
  })
  const crear = extra =>
    request(app)
      .post('/api/product')
      .set(headers())
      .send({ ...base(), ...extra })
  const leer = id => Product.findById(id).setOptions({ tenantId: ctx.tenant._id }).lean()

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'procedencia-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('la confianza queda entre 0 y 1, y el 0 es un valor real', () => {
    expect(normalizeAiConfidence(0)).toBe(0)
    expect(normalizeAiConfidence(0.72)).toBe(0.72)
    expect(normalizeAiConfidence(85)).toBe(0.85)
    expect(normalizeAiConfidence('0.4')).toBe(0.4)
    expect(normalizeAiConfidence(150)).toBe(1)
    expect(normalizeAiConfidence(-3)).toBe(0)
    expect(normalizeAiConfidence('alta')).toBeNull()
    expect(normalizeAiConfidence(null)).toBeNull()
    expect(normalizeAiConfidence(undefined)).toBeNull()
  })

  test('un producto cargado a mano no queda marcado como hecho por la IA', async () => {
    // Lo que mandaba el panel sin análisis: aiSource 'gemini' por defecto.
    const res = await crear({ iaGenerated: false, aiSource: 'gemini', aiConfidence: null })

    expect(res.statusCode).toBe(201)
    const producto = await leer(res.body.data._id)
    expect(producto.iaGenerated).toBe(false)
    expect(producto.aiSource).toBeNull()
    expect(producto.audit.createdSource).toBe('manual')
  })

  test('con análisis guarda el modelo y la confianza aunque sea 0', async () => {
    const res = await crear({
      aiOriginalOutput: JSON.stringify({ confidence: 0, source: 'gemini-3.1-flash-lite' }),
    })

    expect(res.statusCode).toBe(201)
    const producto = await leer(res.body.data._id)
    expect(producto.iaGenerated).toBe(true)
    expect(producto.aiConfidence).toBe(0)
    expect(producto.aiSource).toBe('gemini-3.1-flash-lite')
  })

  test('el borrador del formulario no se guarda como si fuera salida de la IA', async () => {
    const res = await crear({
      aiOriginalOutput: JSON.stringify({
        titulo: 'Casco',
        confidence: 0.8,
        normalized: { fields: { titulo: 'Casco' }, variants: [] },
      }),
    })

    expect(res.statusCode).toBe(201)
    const guardado = (await leer(res.body.data._id)).aiOriginalOutput
    expect(guardado).toMatchObject({ titulo: 'Casco', confidence: 0.8 })
    expect(guardado).not.toHaveProperty('normalized')
  })

  test('una confianza en porcentaje ya no hace fallar el alta', async () => {
    const res = await crear({ iaGenerated: true, aiConfidence: 85, aiSource: 'gemini' })

    expect(res.statusCode).toBe(201)
    expect((await leer(res.body.data._id)).aiConfidence).toBe(0.85)
  })
})

describe('variantes · la clave la decide el backend', () => {
  let ctx
  let admin
  let csrfAdmin

  const headers = () =>
    authHeaders({
      token: admin.token,
      domain: ctx.adminDomain,
      csrfToken: csrfAdmin.csrfToken,
      csrfCookie: csrfAdmin.csrfCookie,
    })
  const variante = (attributes, extra = {}) => ({ attributes, price: 1000, stock: 2, ...extra })
  const crear = variants =>
    request(app)
      .post('/api/product')
      .set(headers())
      .send({
        title: `Campera ${Math.random()}`,
        description: 'Campera',
        marca: 'Henkart',
        categoria: 'Indumentaria',
        subcategoria: 'Camperas',
        price: 1000,
        hasVariants: true,
        variants,
      })
  const leer = id => Product.findById(id).setOptions({ tenantId: ctx.tenant._id }).lean()

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, User, Tenant)
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'variantes-clave-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('la clave no depende de mayúsculas, acentos ni del orden de los atributos', () => {
    expect(buildVariantKeyFromAttributes({ Talle: 'M', Color: 'Azul Marino' })).toBe(
      'color:azul-marino|talle:m',
    )
    expect(buildVariantKeyFromAttributes({ color: 'Azúl marino', talle: 'm' })).toBe(
      'color:azul-marino|talle:m',
    )
    expect(buildVariantKeyFromAttributes({ color: 'Negro', talle: '' })).toBe('color:negro')
    expect(buildVariantKeyFromAttributes({})).toBe('')
  })

  test('la clave que arma AddProduct se guarda igual', async () => {
    const res = await crear([
      variante({ color: 'Azul Marino', talle: 'M' }, { key: 'color:azul-marino|talle:m' }),
    ])

    expect(res.statusCode).toBe(201)
    expect((await leer(res.body.data._id)).variants[0].key).toBe('color:azul-marino|talle:m')
  })

  test('la clave de EditProduct (con espacios) pasa a la canónica al guardar', async () => {
    const res = await crear([variante({ color: 'Azul Marino' })])
    const id = res.body.data._id
    const [guardada] = (await leer(id)).variants

    const edicion = await request(app)
      .put(`/api/product/${id}`)
      .set(headers())
      .send({
        hasVariants: true,
        variants: [
          {
            _id: String(guardada._id),
            key: 'color:azul marino',
            attributes: { color: 'Azul Marino' },
            price: 1200,
            stock: 2,
          },
        ],
      })

    expect(edicion.statusCode).toBe(200)
    const [editada] = (await leer(id)).variants
    expect(editada.key).toBe('color:azul-marino')
    expect(String(editada._id)).toBe(String(guardada._id))
  })

  test('sin clave, el backend la calcula', async () => {
    const res = await crear([variante({ color: 'Rojo' })])

    expect((await leer(res.body.data._id)).variants[0].key).toBe('color:rojo')
  })

  test('dos variantes con la misma combinación se rechazan aunque cambie la escritura', async () => {
    const res = await crear([variante({ color: 'Negro' }), variante({ color: 'negro ' })])

    expect(res.statusCode).toBe(400)
    expect(res.body.message).toMatch(/duplicadas con la misma combinación/)
  })
})

describe('analyze-visual · el contexto de admin', () => {
  let ctx
  let admin

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(User, Tenant)
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'analyze-visual-admin@test.com',
      role: 'admin',
    })
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  const analizar = async domain => {
    const csrf = await getCSRFToken(domain)
    return request(app)
      .post('/api/product/analyze-visual')
      .set(authHeaders({ token: admin.token, domain, ...csrf }))
  }

  // Lo que sigue al contexto (el cupo de IA, la imagen) depende del entorno:
  // sin key de IA configurada, requireAiEntitlement corta con 503. Por eso se
  // compara contra la respuesta exacta de requireAdminDomain y no contra el
  // código final.
  const RECHAZO_DE_DOMINIO = 'Acceso solo desde dominio administrativo'

  test('desde el dominio de admin pasa el contexto de admin', async () => {
    const res = await analizar(ctx.adminDomain)

    expect(res.body.message).not.toBe(RECHAZO_DE_DOMINIO)
  })

  test('desde el dominio de la tienda se rechaza, como el resto de las rutas de admin', async () => {
    const res = await analizar(ctx.shopDomain)

    expect(res.statusCode).toBe(403)
    expect(res.body.message).toBe(RECHAZO_DE_DOMINIO)
  })
})

// El plan Emprendedor promete "Hasta 100 productos" y no se aplicaba en ningún lado.
describe('tope de productos por plan', () => {
  let ctx
  let admin
  let csrfAdmin

  const alta = extra =>
    request(app)
      .post('/api/product')
      .set(
        authHeaders({
          token: admin.token,
          domain: ctx.adminDomain,
          csrfToken: csrfAdmin.csrfToken,
          csrfCookie: csrfAdmin.csrfCookie,
        }),
      )
      .send({
        title: `Remera ${Math.random().toString(36).slice(2, 8)}`,
        description: 'Remera de prueba',
        marca: 'Henkart',
        categoria: 'Indumentaria',
        subcategoria: 'Remeras',
        price: 10000,
        stock: 1,
        ...extra,
      })

  // Directo a la colección: lo que se mide es el conteo, no cien altas.
  const cargar = (cantidad, extra = {}) =>
    Product.collection.insertMany(
      Array.from({ length: cantidad }, (_, i) => ({
        tenantId: ctx.tenant._id,
        title: `Relleno ${i}`,
        slug: `relleno-${i}-${Math.random().toString(36).slice(2, 8)}`,
        ...extra,
      })),
    )

  const plan = valor => Tenant.updateOne({ _id: ctx.tenant._id }, { plan: valor })

  beforeAll(async () => {
    await connectTestDB()
    ctx = await createTestTenant()
    admin = await createTestUser({
      tenantId: ctx.tenant._id,
      email: 'tope-productos-admin@test.com',
      role: 'admin',
    })
    csrfAdmin = await getCSRFToken(ctx.adminDomain)
  })

  beforeEach(async () => {
    await Product.deleteMany({ tenantId: ctx.tenant._id }).setOptions({ tenantId: ctx.tenant._id })
    await plan('starter')
    delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
  })

  afterAll(async () => {
    delete process.env.AI_BILLING_EXEMPT_TENANT_IDS
    await disconnectTestDB()
  })

  test('Emprendedor carga hasta el producto 100 y el 101 se rechaza con el motivo', async () => {
    await cargar(99)
    expect((await alta()).statusCode).toBe(201)

    const res = await alta()
    expect(res.statusCode).toBe(403)
    expect(res.body.code).toBe('PRODUCT_LIMIT_REACHED')
    expect(res.body.message).toContain('hasta 100 productos')
  })

  test('los borradores cuentan; los borrados, no', async () => {
    await cargar(100, { status: 'draft' })
    expect((await alta()).statusCode).toBe(403)

    await Product.deleteMany({ tenantId: ctx.tenant._id }).setOptions({ tenantId: ctx.tenant._id })
    await cargar(99)
    await cargar(5, { isDeleted: true })
    expect((await alta()).statusCode).toBe(201)
  })

  test('Profesional no tiene tope', async () => {
    await plan('pro')
    await cargar(150)

    expect((await alta()).statusCode).toBe(201)
  })

  test('una cuenta a la que Henkart no le cobra no tiene tope', async () => {
    process.env.AI_BILLING_EXEMPT_TENANT_IDS = String(ctx.tenant._id)
    await cargar(100)

    expect((await alta()).statusCode).toBe(201)
  })

  test('reintentar un alta que ya se hizo devuelve el producto aunque el plan esté lleno', async () => {
    await cargar(99)
    const primero = await alta({ clientRequestId: 'tope-reintento-0001' })
    expect(primero.statusCode).toBe(201)

    const reintento = await alta({ clientRequestId: 'tope-reintento-0001' })
    expect(reintento.statusCode).toBe(200)
    expect(reintento.body.data._id).toBe(primero.body.data._id)
  })
})
