// 📁 src/test/legalPages.test.js
//
// Las páginas legales de la tienda y el botón de arrepentimiento (Disposición 954/2025).
//
// Lo que se fija es lo que la norma exige y lo que no puede fallar: que se pueda usar sin
// cuenta, que el código salga en el momento aunque el correo esté caído, que el formulario
// no sirva para mandar mensajes ajenos, y que cada tienda muestre sus propios textos.
//
// Al final, lo que cada tienda publica para los buscadores: el código de verificación de Google
// y la lista de tiendas del índice de sitemaps de Henkart.

import { jest } from '@jest/globals'

// El dominio raíz de Henkart, que es lo que define cuál es el comercio de la plataforma.
const PLATFORM_HOST = 'plataforma.test'
process.env.PUBLIC_BASE_DOMAIN = PLATFORM_HOST

const sendEmail = jest.fn()

jest.unstable_mockModule('../utils/sendEmail.js', () => ({ sendEmail }))

const { default: request } = await import('supertest')
const { ipKeyGenerator } = await import('express-rate-limit')
const { SharedRateLimitStore } = await import('../middlewares/sharedRateLimitStore.js')
const { default: app } = await import('../../app.js')
const { default: Consultas } = await import('../models/enqModel.js')
const { default: Order } = await import('../models/orderModel.js')
const { getTenantConfig } = await import('../services/paymentTenantConfigService.js')
const { default: Tenant } = await import('../models/tenantModel.js')
const { default: User } = await import('../models/userModel.js')
const { LegalAcceptance, LegalVersion } = await import('../models/legalAcceptanceModel.js')
const { getPlatformDefaults, getPlatformLegal } =
  await import('../services/platform/platformLegal.js')
const { getPublicPolicies, POLICY_KEYS, POLICY_MAX_LENGTH } =
  await import('../services/tenant/legalTexts.js')
const { connectTestDB, disconnectTestDB, esperarA, resetCollections } = await import('./testDB.js')
const { authHeaders, createTestTenant, createTestUser, getCSRFToken } =
  await import('./testSetup.js')

let tienda

const enviar = async (ruta, body, dominio) => {
  const { csrfToken, csrfCookie } = await getCSRFToken(dominio)

  return request(app)
    .post(ruta)
    .set('x-tenant-domain', dominio)
    .set('Cookie', csrfCookie || '')
    .set('X-CSRF-Token', csrfToken || '')
    .send(body)
}

const pedir = (body, dominio = tienda.shopDomain) =>
  enviar('/api/enquiry/withdrawal', body, dominio)

// Directo en la colección: acá importa encontrarla, no cómo se arma una venta.
const comprar = (tenant = tienda.tenant, cambios = {}) =>
  Order.collection.insertOne({
    tenantId: tenant._id,
    idempotencyKey: `compra-${Math.random().toString(16).slice(2)}-A1B2C3D4`,
    paymentStatus: 'approved',
    isDeleted: false,
    shippingAddress: { email: 'ana@mail.com' },
    products: [{ titleSnapshot: 'Zapatilla roja', count: 1 }],
    createdAt: new Date('2026-12-01T15:00:00Z'),
    ...cambios,
  })

const DATOS = {
  name: 'Ana Pérez',
  email: 'ana@mail.com',
  orderRef: 'A1B2C3D4',
  reason: 'No me quedó bien',
}

// Los correos salen sin esperar la respuesta, así que los de una prueba pueden caer durante
// la siguiente: se buscan por el código de SU pedido.
const correosDe = (code, cuantos = 2) =>
  esperarA(
    () => sendEmail.mock.calls.map(([args]) => args).filter(c => c.subject.includes(code)),
    correos => correos.length === cuantos,
  )

// Solo los de la tienda de ESTA prueba: los de la anterior pueden caer ahora.
const correosDeLaTienda = () =>
  sendEmail.mock.calls
    .map(([args]) => args)
    .filter(c => String(c.tenantConfig?._id) === String(tienda.tenant._id))

const guardados = tenantId => Consultas.find({ tenantId }).setOptions({ tenantId }).lean()

beforeAll(async () => {
  await connectTestDB()
  await resetCollections(Consultas, Order, Tenant, User, LegalAcceptance, LegalVersion)
})

afterAll(async () => {
  await disconnectTestDB()
})

beforeEach(async () => {
  sendEmail.mockReset()
  sendEmail.mockResolvedValue({ success: true })

  // Una tienda por prueba: el tope de pedidos se cuenta por tienda e IP.
  tienda = await createTestTenant({ name: 'Kiosco Lucía' })
  await Tenant.updateOne(
    { _id: tienda.tenant._id },
    { $set: { 'settings.store.contactEmail': 'ventas@kiosco.com' } },
  )
  await comprar()
})

describe('botón de arrepentimiento', () => {
  test('sin cuenta, devuelve el código y lo guarda', async () => {
    const res = await pedir(DATOS)

    expect(res.status).toBe(201)
    expect(res.body.data.code).toMatch(/^ARR-[0-9A-F]{8}$/)

    const [pedido] = await guardados(tienda.tenant._id)

    expect(pedido).toMatchObject({
      kind: 'arrepentimiento',
      code: res.body.data.code,
      name: 'Ana Pérez',
      email: 'ana@mail.com',
      status: 'Submitted',
    })
    expect(pedido.comment).toContain('A1B2C3D4')
    expect(pedido.comment).toContain('No me quedó bien')
  })

  test('no exige teléfono ni motivo', async () => {
    const res = await pedir({ name: 'Ana', email: 'ana@mail.com', orderRef: 'Zapatillas' })

    expect(res.status).toBe(201)
  })

  // La expresión que tenía el modelo rechazaba estos correos.
  test.each(['ana+compras@mail.com', 'ana@tienda.info'])('acepta el correo %s', async email => {
    await comprar(tienda.tenant, { shippingAddress: { email } })
    const res = await pedir({ ...DATOS, email })

    expect(res.status).toBe(201)
  })

  test.each([
    ['nombre', { name: '' }],
    ['correo', { email: 'no-es-un-correo' }],
    ['pedido', { orderRef: '  ' }],
  ])('sin %s válido responde 400 y no guarda nada', async (_campo, cambio) => {
    const res = await pedir({ ...DATOS, ...cambio })

    expect(res.status).toBe(400)
    expect(await guardados(tienda.tenant._id)).toHaveLength(0)
  })

  test('el código sale igual aunque el correo esté caído', async () => {
    sendEmail.mockRejectedValue(new Error('sin cupo'))

    const res = await pedir(DATOS)

    expect(res.status).toBe(201)
    expect(res.body.data.code).toBeTruthy()
  })

  test('avisa al comprador con el código y al comercio con el detalle', async () => {
    const res = await pedir(DATOS)

    const correos = await correosDe(res.body.data.code)
    const alComprador = correos.find(c => c.to === 'ana@mail.com')
    const alComercio = correos.find(c => c.to === 'ventas@kiosco.com')

    expect(alComprador.html).toContain(res.body.data.code)
    expect(alComercio.html).toContain('A1B2C3D4')
    expect(alComercio.replyTo).toBe('ana@mail.com')
  })

  test('el correo al comprador no repite nada de lo escrito en el formulario', async () => {
    const res = await pedir({
      ...DATOS,
      name: 'SPAM-N',
      orderRef: 'A1B2C3D4 SPAM-P',
      reason: 'SPAM-M',
    })

    const correos = await correosDe(res.body.data.code)

    const alComprador = correos.find(c => c.to === 'ana@mail.com')

    expect(JSON.stringify(alComprador)).not.toContain('SPAM')
  })

  test('lo escrito llega escapado al correo del comercio', async () => {
    const res = await pedir({ ...DATOS, orderRef: 'A1B2C3D4 <img src=x onerror=alert(1)>' })

    const correos = await correosDe(res.body.data.code)

    const alComercio = correos.find(c => c.to === 'ventas@kiosco.com')

    expect(alComercio.html).not.toContain('<img')
  })

  test('sin correo de contacto, le avisa al administrador del comercio', async () => {
    await Tenant.updateOne(
      { _id: tienda.tenant._id },
      { $set: { 'settings.store.contactEmail': null } },
    )
    const { user } = await createTestUser({ tenantId: tienda.tenant._id, role: 'admin' })

    const res = await pedir(DATOS)

    const correos = await correosDe(res.body.data.code)

    expect(correos.map(c => c.to)).toContain(user.email)
  })

  test('enviarlo dos veces devuelve el mismo código y no repite los correos', async () => {
    const primero = await pedir(DATOS)
    const segundo = await pedir(DATOS)

    expect(segundo.body.data).toEqual({ code: primero.body.data.code, repeated: true })
    expect(await guardados(tienda.tenant._id)).toHaveLength(1)
    expect(await correosDe(primero.body.data.code)).toHaveLength(2)
  })

  // Pasó en producción el 11/12/2026: la pantalla decía "recibido" y no salía ningún correo.
  test('insistir más tarde con el mismo pedido vuelve a avisar, una sola vez', async () => {
    const { code } = (await pedir(DATOS)).body.data
    await correosDe(code)

    await Consultas.collection.updateOne(
      { code },
      { $set: { updatedAt: new Date(Date.now() - 60 * 60 * 1000) } },
    )

    expect((await pedir(DATOS)).body.data.code).toBe(code)
    expect((await pedir(DATOS)).body.data.code).toBe(code)

    const correos = await correosDe(code, 4)

    expect(correos.filter(c => c.to === 'ventas@kiosco.com')).toHaveLength(2)
    expect(await guardados(tienda.tenant._id)).toHaveLength(1)
  })

  test.each([
    ['el número', 'A1B2C3D4'],
    ['el número con # y en minúscula', 'pedido #a1b2c3d4'],
    ['el producto, aunque no lo escriba igual', 'unas Zapatillas'],
  ])('encuentra la compra por %s', async (_como, orderRef) => {
    const res = await pedir({ ...DATOS, orderRef })

    expect(res.status).toBe(201)

    const [pedido] = await guardados(tienda.tenant._id)

    expect(pedido.comment).toContain('Compra #A1B2C3D4 del 1/12/2026: Zapatilla roja (x1)')
  })

  test.each([
    ['un número que no existe', { orderRef: '99999999' }],
    ['un producto que no compró', { orderRef: 'Heladera' }],
    ['una palabra suelta que no dice qué compró', { orderRef: 'un producto' }],
    ['el correo de otra persona', { email: 'otra@mail.com' }],
  ])('%s se rechaza, sin guardar nada ni mandar correos', async (_caso, cambio) => {
    const res = await pedir({ ...DATOS, ...cambio })

    expect(res.status).toBe(404)
    expect(res.body.message).toMatch(/No encontramos esa compra/)
    expect(await guardados(tienda.tenant._id)).toHaveLength(0)
    expect(correosDeLaTienda()).toHaveLength(0)
  })

  test('una compra de otra tienda no vale, ni una con el pago rechazado', async () => {
    const otra = await createTestTenant()

    expect((await pedir(DATOS, otra.shopDomain)).status).toBe(404)

    await comprar(otra.tenant, { paymentStatus: 'rejected' })

    expect((await pedir(DATOS, otra.shopDomain)).status).toBe(404)
  })

  test('que el comercio borre la venta no le saca el derecho al comprador', async () => {
    await Order.collection.updateMany(
      { tenantId: tienda.tenant._id },
      { $set: { isDeleted: true } },
    )

    expect((await pedir(DATOS)).status).toBe(201)
  })

  test('el mismo pedido en otra tienda es otro pedido', async () => {
    const otra = await createTestTenant()
    await comprar(otra.tenant)
    const aca = await pedir(DATOS)
    const alla = await pedir(DATOS, otra.shopDomain)

    expect(alla.body.data.code).not.toBe(aca.body.data.code)
    expect(await guardados(otra.tenant._id)).toHaveLength(1)
  })

  test('tiene un tope por conexión, para que no agote el cupo de correos', async () => {
    const estados = []

    for (let i = 0; i < 6; i += 1) {
      estados.push((await pedir({ ...DATOS, orderRef: `A1B2C3D4 vez ${i}` })).status)
    }

    expect(estados.slice(0, 5).every(s => s === 201)).toBe(true)
    expect(estados[5]).toBe(429)
  })

  test('equivocarse no gasta ese tope, pero tampoco deja probar sin fin', async () => {
    for (let i = 0; i < 8; i += 1) await pedir({ ...DATOS, orderRef: '99999999' })

    expect((await pedir(DATOS)).status).toBe(201)

    const estados = []
    for (let i = 0; i < 12; i += 1) {
      estados.push((await pedir({ ...DATOS, orderRef: '99999999' })).status)
    }

    expect(estados).toContain(429)
  })
})

describe('consultas de los clientes', () => {
  const CONSULTA = {
    name: 'Ana <b>',
    email: 'ana@mail.com',
    mobile: '3511234567',
    comment: '¿Tienen <b>talle</b> 38?',
  }

  const consultar = (cambios = {}) =>
    enviar('/api/enquiry', { ...CONSULTA, ...cambios }, tienda.shopDomain)

  const avisos = cuantos =>
    esperarA(
      () => correosDeLaTienda().filter(c => c.to === 'ventas@kiosco.com'),
      correos => correos.length === cuantos,
    )

  test('le avisa al comercio por correo, y la respuesta le llega al cliente', async () => {
    expect((await consultar()).status).toBe(201)

    const [aviso] = await avisos(1)

    expect(aviso).toMatchObject({ replyTo: 'ana@mail.com' })
    expect(aviso.html).toContain('talle')
    expect(aviso.html).not.toContain('<b>')
    expect(aviso.tenantConfig.name).toBe('Kiosco Lucía')
  })

  test('un correo caído no hace fallar la consulta', async () => {
    sendEmail.mockRejectedValue(new Error('sin cupo'))

    expect((await consultar()).status).toBe(201)
  })

  test('una lluvia de consultas no gasta el cupo de correos', async () => {
    await Consultas.collection.insertMany(
      Array.from({ length: 10 }, (_, i) => ({
        tenantId: tienda.tenant._id,
        kind: 'consulta',
        name: `Ana ${i}`,
        createdAt: new Date(),
      })),
    )

    expect((await consultar()).status).toBe(201)

    // Se espera a que termine lo que sigue después de responder.
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(correosDeLaTienda()).toHaveLength(0)
  })

  test('la respuesta sale a nombre de la tienda, no de la plataforma', async () => {
    const { _id } = (await consultar()).body.data
    await avisos(1)

    const { token } = await createTestUser({ tenantId: tienda.tenant._id, role: 'admin' })
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.adminDomain)

    const res = await request(app)
      .post(`/api/enquiry/reply/${_id}`)
      .set(authHeaders({ token, domain: tienda.adminDomain, csrfToken, csrfCookie }))
      .send({ message: 'Sí, tenemos.' })

    expect(res.status).toBe(200)

    const respuesta = correosDeLaTienda().find(c => c.to === 'ana@mail.com')

    expect(respuesta.subject).toBe('Kiosco Lucía respondió tu consulta')
    expect(respuesta.tenantConfig.settings.store.contactEmail).toBe('ventas@kiosco.com')
  })

  // Se llama sin comercio en contexto, como cuando Mercado Pago avisa de un pago.
  test('los avisos de venta van al correo de contacto, como dice el panel', async () => {
    const { user } = await createTestUser({ tenantId: tienda.tenant._id, role: 'admin' })
    await Tenant.updateOne({ _id: tienda.tenant._id }, { $set: { ownerUserId: user._id } })

    expect((await getTenantConfig(tienda.tenant._id)).adminEmail).toBe('ventas@kiosco.com')

    await Tenant.updateOne(
      { _id: tienda.tenant._id },
      { $set: { 'settings.store.contactEmail': null } },
    )

    expect((await getTenantConfig(tienda.tenant._id)).adminEmail).toBe(user.email)
  })
})

describe('textos legales', () => {
  const textos = dominio =>
    request(app)
      .get('/api/tenants/policies')
      .set('x-tenant-domain', dominio || tienda.shopDomain)

  const panel = async body => {
    const { token } = await createTestUser({ tenantId: tienda.tenant._id, role: 'admin' })
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.adminDomain)

    return request(app)
      .put('/api/tenants/me/settings')
      .set(authHeaders({ token, domain: tienda.adminDomain, csrfToken, csrfCookie }))
      .send(body)
  }

  test('una tienda que no escribió nada muestra el modelo con sus datos', async () => {
    const res = await textos()

    expect(res.status).toBe(200)
    expect(Object.keys(res.body.data).sort()).toEqual([...POLICY_KEYS].sort())
    expect(res.body.data.terms).toContain('Kiosco Lucía')
    expect(res.body.data.terms).toContain('ventas@kiosco.com')
    expect(res.body.data.returns).toContain('10 días corridos')
    expect(res.body.data.privacy).toContain('AGENCIA DE ACCESO A LA INFORMACIÓN PÚBLICA')
  })

  test('lo que escribe el comercio reemplaza al modelo, y solo en su tienda', async () => {
    const res = await panel({
      settings: {
        store: { legalName: 'Lucía Gómez SRL', taxId: '30-12345678-9' },
        policies: { shipping: 'Enviamos los martes.' },
      },
    })

    expect(res.status).toBe(200)

    const { data } = (await textos()).body

    expect(data.shipping).toBe('Enviamos los martes.')
    expect(data.terms).toContain('Lucía Gómez SRL')
    expect(data.terms).toContain('30-12345678-9')

    const otra = await createTestTenant()

    expect((await textos(otra.shopDomain)).body.data.shipping).not.toContain('martes')
  })

  test('vaciar un texto vuelve al modelo', async () => {
    await panel({ settings: { policies: { terms: 'Propio' } } })
    await panel({ settings: { policies: { terms: '  ' } } })

    expect((await textos()).body.data.terms).toContain('1. Quién vende')
  })

  test('un texto demasiado largo se rechaza en vez de guardarse cortado', async () => {
    const res = await panel({
      settings: { policies: { terms: 'a'.repeat(POLICY_MAX_LENGTH + 1) } },
    })

    expect(res.status).toBe(400)
    expect((await textos()).body.data.terms).toContain('1. Quién vende')
  })

  test('los textos no viajan en la respuesta que se pide en cada visita', async () => {
    await panel({ settings: { policies: { terms: 'Propio' } } })

    const porDominio = await request(app).get(`/api/tenants/resolve?domains=${tienda.shopDomain}`)
    const porSlug = await request(app).get(`/api/tenants/resolve?slug=${tienda.tenant.slug}`)

    for (const res of [porDominio, porSlug]) {
      expect(res.status).toBe(200)
      expect(res.body.data.settings.store.contactEmail).toBe('ventas@kiosco.com')
      expect(res.body.data.settings.policies).toBeUndefined()
    }
  })

  test('sin datos cargados, los modelos no dejan huecos', () => {
    for (const texto of Object.values(getPublicPolicies({ name: 'Kiosco' }))) {
      expect(texto).not.toMatch(/undefined|null|, ,|, \.|CUIT/)
    }
  })
})

// =====================================================
// Henkart como proveedor: sus condiciones con los comercios
// =====================================================

describe('condiciones de la plataforma', () => {
  let plataforma

  beforeAll(async () => {
    plataforma = await createTestTenant({ name: 'Henkart' })
    plataforma.tenant.domains.push({
      hostname: PLATFORM_HOST,
      normalizedHostname: PLATFORM_HOST,
      type: 'custom_domain',
      context: 'storefront',
      status: 'active',
    })
    await plataforma.tenant.save()
  })

  beforeEach(async () => {
    await publicar({ terms: '', privacy: '' })
    await LegalAcceptance.collection.deleteMany({})
    await LegalVersion.collection.deleteMany({})
  })

  const publicar = policies =>
    Tenant.updateOne(
      { _id: plataforma.tenant._id },
      {
        $set: {
          'settings.policies.platformTerms': policies.terms,
          'settings.policies.platformPrivacy': policies.privacy,
        },
      },
    )

  const TEXTOS = { terms: '1. Condiciones\nUsala bien.', privacy: '1. Datos\nLos cuidamos.' }

  const publico = doc => request(app).get(`/api/tenants/platform-legal${doc ? `?doc=${doc}` : ''}`)

  const entrar = async (comercio = tienda) => {
    const { token, user } = await createTestUser({ tenantId: comercio.tenant._id, role: 'admin' })
    const { csrfToken, csrfCookie } = await getCSRFToken(comercio.adminDomain)
    const headers = authHeaders({ token, domain: comercio.adminDomain, csrfToken, csrfCookie })

    return {
      user,
      estado: () => request(app).get('/api/tenants/me/platform-terms').set(headers),
      aceptar: version =>
        request(app).post('/api/tenants/me/platform-terms').set(headers).send({ version }),
      ajustes: () => request(app).get('/api/tenants/me/settings').set(headers),
    }
  }

  const registrar = async (slug, extra = {}) => {
    const { csrfToken, csrfCookie } = await getCSRFToken()

    return request(app)
      .post('/api/user/register-admin')
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        firstname: 'Ana',
        lastname: 'Dueña',
        email: `${slug}@test.com`,
        password: 'Test1234!',
        mobile: `11${Math.floor(10000000 + Math.random() * 89999999)}`,
        storeName: `Tienda ${slug}`,
        storeSlug: slug,
        ...extra,
      })
  }

  test('sin textos guardados no se publica nada ni se le pide nada a nadie', async () => {
    const { body } = await publico('terms')

    expect(body.data).toMatchObject({ version: null, docs: [], text: '' })
    expect((await (await entrar()).estado()).body.data.pending).toBe(false)
    expect((await registrar('sin-condiciones')).status).toBe(201)
    expect(await LegalAcceptance.collection.countDocuments()).toBe(0)
  })

  test('con un solo texto guardado se lee, pero todavía no hay qué aceptar', async () => {
    await publicar({ ...TEXTOS, privacy: '' })

    const { body } = await publico('terms')

    expect(body.data).toMatchObject({ version: null, docs: ['terms'], text: TEXTOS.terms })
  })

  test('los textos públicos no dicen el correo ni el teléfono del dueño', async () => {
    await publicar(TEXTOS)

    const { body } = await publico()

    expect(Object.keys(body.data.seller).sort()).toEqual(['address', 'legalName', 'taxId'])
    expect(body.data.text).toBeUndefined()
  })

  test('el comercio que ya existía las acepta una sola vez, y queda la constancia', async () => {
    await publicar(TEXTOS)
    const admin = await entrar()
    const { version, pending } = (await admin.estado()).body.data

    expect(pending).toBe(true)
    expect((await admin.aceptar(version)).status).toBe(200)
    expect((await admin.estado()).body.data.pending).toBe(false)

    const constancia = await LegalAcceptance.findOne({ tenantId: tienda.tenant._id })
      .setOptions({ tenantId: tienda.tenant._id })
      .lean()

    expect(constancia).toMatchObject({ version, email: admin.user.email })
    expect(String(constancia.userId)).toBe(String(admin.user._id))
    expect(constancia.acceptedAt).toBeInstanceOf(Date)
    expect(constancia.ip).toBeTruthy()

    // Y el texto que aceptó, no solo su número.
    expect(await LegalVersion.findById(version).lean()).toMatchObject(TEXTOS)

    // Repetirlo no pisa la fecha.
    await admin.aceptar(version)
    const despues = await LegalAcceptance.find({ tenantId: tienda.tenant._id })
      .setOptions({ tenantId: tienda.tenant._id })
      .lean()

    expect(despues).toHaveLength(1)
    expect(despues[0].acceptedAt).toEqual(constancia.acceptedAt)
  })

  test('que acepte un comercio no vale por otro', async () => {
    await publicar(TEXTOS)
    const admin = await entrar()
    await admin.aceptar((await getPlatformLegal()).version)

    const otro = await entrar(await createTestTenant())

    expect((await otro.estado()).body.data.pending).toBe(true)
  })

  test('si cambia el texto, hay que aceptarlo de nuevo', async () => {
    await publicar(TEXTOS)
    const admin = await entrar()
    const vieja = (await getPlatformLegal()).version
    await admin.aceptar(vieja)

    await publicar({ ...TEXTOS, terms: 'Otras condiciones' })

    expect((await admin.estado()).body.data.pending).toBe(true)
    // Aceptar la que quedó abierta en otra pestaña no vale como aceptar la nueva.
    expect((await admin.aceptar(vieja)).status).toBe(409)
    expect((await admin.estado()).body.data.pending).toBe(true)
  })

  test('el comercio de la plataforma no firma consigo mismo', async () => {
    await publicar(TEXTOS)

    expect((await (await entrar(plataforma)).estado()).body.data.pending).toBe(false)
  })

  test('solo el administrador puede aceptarlas', async () => {
    expect((await request(app).get('/api/tenants/me/platform-terms')).status).toBe(401)

    await publicar(TEXTOS)
    const { token } = await createTestUser({ tenantId: tienda.tenant._id, role: 'user' })
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.adminDomain)
    const res = await request(app)
      .post('/api/tenants/me/platform-terms')
      .set(authHeaders({ token, domain: tienda.adminDomain, csrfToken, csrfCookie }))
      .send({ version: (await getPlatformLegal()).version })

    expect(res.status).toBe(403)
    expect(await LegalAcceptance.collection.countDocuments()).toBe(0)
  })

  test('sin aceptarlas no se crea la tienda; aceptándolas, queda la constancia', async () => {
    await publicar(TEXTOS)
    const { version } = await getPlatformLegal()

    expect((await registrar('alta-sin-aceptar')).status).toBe(400)
    expect((await registrar('alta-sin-aceptar', { termsVersion: 'vieja' })).status).toBe(400)
    expect(await Tenant.exists({ slug: 'alta-sin-aceptar' })).toBeNull()

    expect((await registrar('alta-con-firma', { termsVersion: version })).status).toBe(201)

    const nueva = await Tenant.findOne({ slug: 'alta-con-firma' }).lean()
    const constancia = await LegalAcceptance.findOne({ tenantId: nueva._id })
      .setOptions({ tenantId: nueva._id })
      .lean()

    expect(constancia).toMatchObject({ version, email: 'alta-con-firma@test.com' })
  })

  test('otro comercio no puede publicar los suyos cargando el dominio sin verificarlo', async () => {
    const otro = await createTestTenant()

    await Tenant.collection.updateOne(
      { _id: otro.tenant._id },
      {
        $push: { domains: { hostname: PLATFORM_HOST, status: 'pending' } },
        $set: { 'settings.policies': { platformTerms: 'Falso', platformPrivacy: 'Falso' } },
      },
    )

    expect((await publico('terms')).body.data.docs).toEqual([])
  })

  test('el panel de la plataforma ofrece el modelo de Henkart, y el de una tienda no', async () => {
    const { data } = (await (await entrar(plataforma)).ajustes()).body

    expect(data.isPlatform).toBe(true)
    expect(Object.keys(data.policyDefaults)).toEqual(['platformTerms', 'platformPrivacy'])
    expect(data.policyDefaults.platformTerms).toContain('mantener indemnes')
    expect(data.policyDefaults.platformTerms).toContain('es un proveedor de software')

    const comun = (await (await entrar()).ajustes()).body.data

    expect(comun.isPlatform).toBe(false)
    expect(comun.policyDefaults.terms).not.toContain('indemnes')
    expect(comun.policyDefaults.platformTerms).toBeUndefined()
  })

  test('los textos de tienda de Henkart no se publican como sus condiciones', async () => {
    await Tenant.updateOne(
      { _id: plataforma.tenant._id },
      {
        $set: {
          'settings.policies.terms': 'Te vende Henkart.',
          'settings.policies.privacy': 'Tus compras.',
        },
      },
    )

    expect((await publico()).body.data).toMatchObject({ version: null, docs: [] })
    expect((await (await entrar()).estado()).body.data.pending).toBe(false)
  })

  test('Henkart guarda los suyos desde el panel; una tienda no puede', async () => {
    const guardar = async comercio => {
      const { token } = await createTestUser({ tenantId: comercio.tenant._id, role: 'admin' })
      const { csrfToken, csrfCookie } = await getCSRFToken(comercio.adminDomain)
      const res = await request(app)
        .put('/api/tenants/me/settings')
        .set(authHeaders({ token, domain: comercio.adminDomain, csrfToken, csrfCookie }))
        .send({ settings: { policies: { platformTerms: 'Uno', platformPrivacy: 'Dos' } } })

      expect(res.status).toBe(200)
      return (await Tenant.findById(comercio.tenant._id).lean()).settings.policies
    }

    expect(await guardar(plataforma)).toMatchObject({
      platformTerms: 'Uno',
      platformPrivacy: 'Dos',
    })
    expect((await guardar(tienda)).platformTerms).toBe('')
    expect((await publico('terms')).body.data).toMatchObject({ text: 'Uno' })
  })

  test('los modelos entran en el límite y no dejan huecos', () => {
    for (const tenant of [{}, { name: 'Henkart' }, plataforma.tenant]) {
      for (const texto of Object.values(getPlatformDefaults(tenant))) {
        expect(texto.length).toBeLessThan(POLICY_MAX_LENGTH)
        expect(texto).not.toMatch(/undefined|null|, ,|, \./)
      }
    }
  })

  describe('pedidos al sitio de Henkart', () => {
    const DENUNCIA = {
      ...DATOS,
      kind: 'denuncia',
      topic: 'falsificado',
      reason: 'Vende productos falsificados, soy Ana.',
    }

    beforeEach(async () => {
      await Consultas.collection.deleteMany({ tenantId: plataforma.tenant._id })
      // La cuenta de la plataforma es la misma en todas: sin esto, el tope de una prueba le
      // llega a la siguiente.
      await new SharedRateLimitStore('withdrawal').resetKey(
        `${plataforma.tenant._id}:${ipKeyGenerator('::ffff:127.0.0.1')}`,
      )
      await Tenant.updateOne(
        { _id: plataforma.tenant._id },
        { $set: { 'settings.store.contactEmail': 'soporte@plataforma.test' } },
      )
    })

    const denunciar = (cambios = {}) =>
      pedir({ ...DENUNCIA, orderRef: tienda.shopDomain, ...cambios }, PLATFORM_HOST)

    test('denuncia: da un código, avisa y le llega a Henkart y a la tienda', async () => {
      const res = await denunciar()

      expect(res.status).toBe(201)
      expect(res.body.data.code).toMatch(/^DEN-[0-9A-F]{8}$/)

      const [guardada] = await guardados(plataforma.tenant._id)

      expect(guardada).toMatchObject({ kind: 'denuncia' })
      expect(guardada.comment).toContain('Vende productos falsificados, soy Ana.')
      expect(await guardados(tienda.tenant._id)).toHaveLength(0)

      const correos = await correosDe(res.body.data.code, 3)

      expect(correos.map(c => c.to).sort()).toEqual([
        'ana@mail.com',
        'soporte@plataforma.test',
        'ventas@kiosco.com',
      ])
    })

    test('a la tienda denunciada se le dice el motivo, pero nada que delate a quien denunció', async () => {
      const { code } = (await denunciar()).body.data
      const correos = await correosDe(code, 3)
      const { tenantConfig, ...aLaTienda } = correos.find(c => c.to === 'ventas@kiosco.com')

      expect(aLaTienda.html).toContain('Vende productos falsificados')
      expect(JSON.stringify(aLaTienda)).not.toMatch(/ana/i)
      // Si contesta, le contesta a Henkart.
      expect(aLaTienda.replyTo).toBeUndefined()
      expect(String(tenantConfig._id)).toBe(String(plataforma.tenant._id))
    })

    test.each([
      ['con https y una ruta', dominio => `https://${dominio}/product/1`],
      ['con www', dominio => `www.${dominio}`],
    ])('encuentra la tienda escrita %s', async (_como, escribir) => {
      expect((await denunciar({ orderRef: escribir(tienda.shopDomain) })).status).toBe(201)
    })

    test('una tienda que no existe se rechaza y no se guarda', async () => {
      const res = await denunciar({ orderRef: 'no-existe.henkart.com.ar' })

      expect(res.status).toBe(404)
      expect(await guardados(plataforma.tenant._id)).toHaveLength(0)
    })

    test('una denuncia contra Henkart le llega una sola vez', async () => {
      const { code } = (await denunciar({ orderRef: PLATFORM_HOST })).body.data

      expect((await correosDe(code)).map(c => c.to).sort()).toEqual([
        'ana@mail.com',
        'soporte@plataforma.test',
      ])
    })

    test('una denuncia sin explicar qué pasó se rechaza', async () => {
      expect((await denunciar({ reason: '' })).status).toBe(400)
    })

    test('baja y arrepentimiento del plan', async () => {
      const baja = await pedir({ ...DATOS, kind: 'baja' }, PLATFORM_HOST)
      const arrepentimiento = await pedir({ ...DATOS, kind: 'arrepentimiento' }, PLATFORM_HOST)

      expect(baja.body.data.code).toMatch(/^BAJ-/)
      expect(arrepentimiento.body.data.code).toMatch(/^ARR-/)

      const correos = await correosDe(baja.body.data.code)

      expect(correos.find(c => c.to === 'ana@mail.com').text).toContain('Mi suscripción')
    })

    test.each(['baja', 'denuncia', 'constructor', 'consulta'])(
      'en una tienda común no se puede pedir "%s"',
      async kind => {
        const res = await pedir({ ...DENUNCIA, orderRef: tienda.shopDomain, kind })

        expect(res.status).toBe(400)
        expect(await guardados(tienda.tenant._id)).toHaveLength(0)
      },
    )
  })
})

// =====================================================
// Buscadores
// =====================================================

describe('buscadores', () => {
  const CODIGO = 'AbCdEf_123-xyzXYZ0987654321qwertyQWERTY000'

  const panel = async body => {
    const { token } = await createTestUser({ tenantId: tienda.tenant._id, role: 'admin' })
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.adminDomain)

    return request(app)
      .put('/api/tenants/me/settings')
      .set(authHeaders({ token, domain: tienda.adminDomain, csrfToken, csrfCookie }))
      .send(body)
  }

  const codigo = body => panel({ settings: { seo: { googleSiteVerification: body } } })

  const guardado = async () =>
    (await Tenant.findById(tienda.tenant._id).lean()).settings?.seo?.googleSiteVerification

  test('la etiqueta que da Google se guarda como su código y llega a la tienda', async () => {
    // Como los comercios que ya existían: sin el campo en la base.
    await Tenant.collection.updateOne(
      { _id: tienda.tenant._id },
      { $unset: { 'settings.seo': '' } },
    )

    const res = await codigo(`<meta name="google-site-verification" content="${CODIGO}" />`)

    expect(res.status).toBe(200)
    expect(await guardado()).toBe(CODIGO)

    const tiendaPublica = await request(app).get(
      `/api/tenants/resolve?domains=${tienda.shopDomain}`,
    )

    expect(tiendaPublica.body.data.settings.seo.googleSiteVerification).toBe(CODIGO)
  })

  test('también se puede pegar el código solo, y vaciarlo lo borra', async () => {
    expect((await codigo(`  ${CODIGO}  `)).status).toBe(200)
    expect(await guardado()).toBe(CODIGO)

    expect((await codigo('')).status).toBe(200)
    expect(await guardado()).toBeNull()
  })

  test.each([
    ['el registro TXT del DNS', `google-site-verification=${CODIGO}`],
    ['la etiqueta de otro sitio', `<meta name="facebook-domain-verification" content="${CODIGO}">`],
    ['una etiqueta con código inventado', '<meta name="google-site-verification" content="a b">'],
    ['algo que no es un código', 'mi tienda'],
  ])('%s se rechaza sin borrar el código guardado', async (_caso, valor) => {
    await codigo(CODIGO)
    const res = await codigo(valor)

    expect(res.status).toBe(400)
    expect(res.body.message).toContain('Etiqueta HTML')
    expect(await guardado()).toBe(CODIGO)
  })

  test('el índice lista las tiendas en su subdominio y saltea las que no van', async () => {
    const conDominioPropio = await createTestTenant()
    await Tenant.updateOne(
      { _id: conDominioPropio.tenant._id },
      {
        $push: {
          domains: {
            hostname: `propio-${conDominioPropio.tenant.slug}.com`,
            normalizedHostname: `propio-${conDominioPropio.tenant.slug}.com`,
            type: 'custom_domain',
            context: 'storefront',
            status: 'active',
          },
        },
      },
    )

    const suspendida = await createTestTenant()
    await Tenant.updateOne({ _id: suspendida.tenant._id }, { $set: { status: 'suspended' } })

    const enPausa = await createTestTenant()
    const dia = 24 * 60 * 60 * 1000
    await Tenant.updateOne(
      { _id: enPausa.tenant._id },
      {
        $set: {
          subscriptionStatus: 'trialing',
          trialEndsAt: new Date(Date.now() - dia),
          'storePause.firstNoticeAt': new Date(Date.now() - 8 * dia),
          'storePause.pauseAt': new Date(Date.now() - dia),
        },
      },
    )

    // La cuenta de Henkart: la crea la parte de sus condiciones, o esta prueba si corre sola.
    let plataforma = await Tenant.findOne({ 'domains.hostname': PLATFORM_HOST, status: 'active' })
    if (!plataforma) {
      plataforma = (await createTestTenant({ name: 'Henkart' })).tenant
      plataforma.domains.push({
        hostname: PLATFORM_HOST,
        normalizedHostname: PLATFORM_HOST,
        type: 'custom_domain',
        context: 'storefront',
        status: 'active',
      })
      await plataforma.save()
    }
    const subdominioDeHenkart = plataforma.domains.find(d => d.type === 'platform_subdomain')

    const res = await request(app).get('/api/tenants/sitemap-hosts')

    expect(res.status).toBe(200)
    expect(res.body.data).toContain(tienda.shopDomain)
    expect(res.body.data).not.toContain(conDominioPropio.shopDomain)
    expect(res.body.data).not.toContain(suspendida.shopDomain)
    expect(res.body.data).not.toContain(enPausa.shopDomain)
    expect(res.body.data).not.toContain(subdominioDeHenkart.hostname)
    expect(res.body.data).not.toContain(PLATFORM_HOST)
    // Solo las direcciones de la tienda, nunca la del panel.
    expect(res.body.data).not.toContain(tienda.adminDomain)
  })
})
