import crypto from 'crypto'
import { jest } from '@jest/globals'
import request from 'supertest'

import app from '../../app.js'
import User from '../models/userModel.js'
import Tenant from '../models/tenantModel.js'
import AiCampaignRule from '../models/aiCampaignRuleModel.js'
import AiCartRecovery from '../models/aiCartRecoveryModel.js'
import AiContactPreference from '../models/aiContactPreferenceModel.js'
import { buildEmailOptOutUrl } from '../services/aiAgent/aiContactPolicyService.js'
import { cacheDel } from '../utils/cache.js'
import { generateAccessToken } from '../../config/generateAccessToken.js'
import { connectTestDB, disconnectTestDB, resetCollections } from './testDB.js'
import {
  authHeaders,
  createTestTenant,
  createTestUser,
  getCSRFToken,
  registerAndLoginUser,
} from './testSetup.js'

describe('user controller', () => {
  let tenantContext

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(User, Tenant)

    tenantContext = await createTestTenant()
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('registers a storefront user in the resolved tenant', async () => {
    const { csrfToken, csrfCookie } = await getCSRFToken(tenantContext.shopDomain)

    const res = await request(app)
      .post('/api/user/register')
      .set('x-tenant-domain', tenantContext.shopDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        firstname: 'Edu',
        lastname: 'Greco',
        email: 'grecoeduardo87@gmail.com',
        password: 'Test1234!',
        mobile: '1123456789',
      })

    expect(res.statusCode).toBe(201)
    expect(res.body.success).toBe(true)
    expect(res.body.data.email).toBe('grecoeduardo87@gmail.com')

    const user = await User.findOne({
      email: 'grecoeduardo87@gmail.com',
      tenantId: tenantContext.tenant._id,
    })

    expect(user).toBeTruthy()
    user.isEmailVerified = true
    user.emailVerificationToken = undefined
    user.emailVerificationExpires = undefined
    await user.save({ validateBeforeSave: false })
  })

  test('logs in and returns an access token', async () => {
    const { csrfToken, csrfCookie } = await getCSRFToken(tenantContext.shopDomain)

    const res = await request(app)
      .post('/api/user/login')
      .set('x-tenant-domain', tenantContext.shopDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: 'grecoeduardo87@gmail.com',
        password: 'Test1234!',
      })

    expect([200, 201]).toContain(res.statusCode)
    expect(res.body.success).toBe(true)
    expect(res.body.data?.token || res.body.accessToken || res.body.token).toBeDefined()
  })

  test('returns the current authenticated user', async () => {
    const session = await registerAndLoginUser({
      shopDomain: tenantContext.shopDomain,
      email: 'profile@test.com',
    })

    const res = await request(app)
      .get('/api/user/me')
      .set(
        authHeaders({
          token: session.token,
          domain: tenantContext.shopDomain,
        }),
      )

    expect(res.statusCode).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.data.email).toBe('profile@test.com')
  })
})

// Códigos de error de autenticación.
//
// El mensaje es para la persona y está en castellano; el código es para el
// cliente. Sin pruebas que los fijen son decoración: nadie se entera si uno
// cambia, y el frontend que decida por ellos se rompe en silencio.
//
// Por eso se afirma sobre `code` Y sobre el status: un código correcto con el
// status equivocado manda al frontend por la rama de error errónea igual.
describe('authMiddleware · códigos de error', () => {
  let contexto

  beforeAll(async () => {
    await connectTestDB()
    contexto = await createTestTenant()
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  const pedirMiUsuario = cabeceras => request(app).get('/api/user/me').set(cabeceras)

  test('sin token · 401 AUTH_TOKEN_MISSING', async () => {
    const res = await pedirMiUsuario({
      'x-tenant-domain': contexto.shopDomain,
    })

    expect(res.status).toBe(401)
    expect(res.body.code).toBe('AUTH_TOKEN_MISSING')
    // El mensaje no cambió: agregar el código es aditivo.
    expect(res.body.message).toBe('Token de acceso ausente')
  })

  test('el string "null" cuenta como ausente, no como inválido', async () => {
    // Un cliente que serializa un token vacío manda el string. Antes caía en
    // decodeAccessToken y contestaba "token inválido", que describe otra cosa.
    const res = await pedirMiUsuario({
      'x-tenant-domain': contexto.shopDomain,
      Authorization: 'Bearer null',
    })

    expect(res.status).toBe(401)
    expect(res.body.code).toBe('AUTH_TOKEN_MISSING')
  })

  test('token ilegible · 401 AUTH_TOKEN_INVALID', async () => {
    const res = await pedirMiUsuario({
      'x-tenant-domain': contexto.shopDomain,
      Authorization: 'Bearer esto.no.es.un.jwt',
    })

    expect(res.status).toBe(401)
    expect(res.body.code).toBe('AUTH_TOKEN_INVALID')
    expect(res.body.expired).toBe(false)
  })

  test('si la base no contesta es un 503, no una sesión vencida', async () => {
    // Con un 401 el panel intentaba renovar (que también consulta la base) y mandaba al
    // login: un corte de un minuto deslogueaba a todos los comercios conectados.
    const { token } = await createTestUser({ tenantId: contexto.tenant._id })
    const caida = Object.assign(new Error('connection timed out'), {
      name: 'MongoNetworkTimeoutError',
    })
    const findById = jest.spyOn(User, 'findById').mockImplementation(() => ({
      select: () => ({ setOptions: () => Promise.reject(caida) }),
    }))

    try {
      const res = await pedirMiUsuario(authHeaders({ token, domain: contexto.shopDomain }))

      expect(res.status).toBe(503)
      expect(res.body.code).toBe('AUTH_UNAVAILABLE')
    } finally {
      findById.mockRestore()
    }

    // Y con la base de vuelta, la misma sesión sigue sirviendo.
    const res = await pedirMiUsuario(authHeaders({ token, domain: contexto.shopDomain }))
    expect(res.status).toBe(200)
  })

  test('los códigos son distintos entre sí', async () => {
    // Si dos caminos devolvieran el mismo código, el frontend no podría
    // distinguirlos — que es exactamente el problema que esto viene a resolver.
    const sinToken = await pedirMiUsuario({
      'x-tenant-domain': contexto.shopDomain,
    })
    const tokenRoto = await pedirMiUsuario({
      'x-tenant-domain': contexto.shopDomain,
      Authorization: 'Bearer esto.no.es.un.jwt',
    })

    expect(sinToken.body.code).not.toBe(tokenRoto.body.code)
  })
})

// =====================================================
// Recuperar contraseña desde el panel compartido
// =====================================================
//
// EL BUG QUE CIERRA ESTE BLOQUE
//
// `tenantMiddleware` resuelve el comercio desde la SESIÓN cuando el host es el
// panel compartido, y lo deja vacío si no hay sesión. Es correcto: por ahí
// pasa el login. Pero recuperar la contraseña es, por definición, lo que se
// hace sin sesión.
//
// `forgotPassword` exigía ese comercio y, al no tenerlo, salía en su primera
// guarda devolviendo el mismo 200 tranquilizador de siempre. Medido en
// producción: dos intentos, 200 los dos, cero correos, y NI UNA línea de log —
// ni siquiera el aviso de "email no encontrado", porque no llegaba hasta ahí.
// Recuperar contraseña desde el panel estaba muerto, en silencio.
//
// La respuesta genérica sigue siendo la misma en todos los casos: eso es
// deliberado, para no revelar qué direcciones existen.

describe('recuperar contraseña · el panel compartido no tiene sesión', () => {
  const PANEL = 'admin.henko.local'
  let contexto

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(User, Tenant)
    contexto = await createTestTenant()
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  const pedirRecuperacion = (email, dominio) =>
    request(app).post('/api/user/forgot-password').set('x-tenant-domain', dominio).send({ email })

  test('un admin que pide desde el panel llega hasta el final', async () => {
    const admin = await createTestUser({
      tenantId: contexto.tenant._id,
      role: 'admin',
    })

    const res = await pedirRecuperacion(admin.user.email, PANEL)

    expect(res.status).toBe(200)

    // El token guardado es la prueba de que el flujo avanzó: sin resolver el
    // comercio desde el email, la petición salía antes de buscar al usuario.
    // `.setOptions({ tenantId })` porque tenantPlugin rechaza toda consulta
    // sin comercio: fuera de una petición no hay contexto que heredar.
    const guardado = await User.findById(admin.user._id)
      .setOptions({ tenantId: contexto.tenant._id })
      .select('passwordResetToken passwordResetExpires')
    expect(guardado.passwordResetToken).toBeTruthy()
    expect(guardado.passwordResetExpires.getTime()).toBeGreaterThan(Date.now())
  })

  test('un comprador que pide desde la tienda sigue funcionando igual', async () => {
    const comprador = await createTestUser({ tenantId: contexto.tenant._id })

    const res = await pedirRecuperacion(comprador.user.email, contexto.shopDomain)

    expect(res.status).toBe(200)

    const guardado = await User.findById(comprador.user._id)
      .setOptions({ tenantId: contexto.tenant._id })
      .select('passwordResetToken')
    expect(guardado.passwordResetToken).toBeTruthy()
  })

  test('el email de un comprador NO resuelve comercio en el panel', async () => {
    // `resolveAdminTenantFromRequest` filtra por rol a propósito: el índice de
    // usuarios es {email, tenantId}, así que dos compradores pueden repetir
    // email entre tiendas y no habría forma de saber a cuál se refiere.
    const comprador = await createTestUser({ tenantId: contexto.tenant._id })

    const res = await pedirRecuperacion(comprador.user.email, PANEL)

    expect(res.status).toBe(200)

    const guardado = await User.findById(comprador.user._id)
      .setOptions({ tenantId: contexto.tenant._id })
      .select('passwordResetToken')
    expect(guardado.passwordResetToken).toBeFalsy()
  })

  // El reenvío del correo de activación tenía el mismo problema, y es peor: quien no
  // activó su cuenta no puede iniciar sesión por ningún otro lado.
  test('el reenvío de la activación desde el panel también llega hasta el final', async () => {
    const admin = await createTestUser({ tenantId: contexto.tenant._id, role: 'admin' })
    await User.updateOne(
      { _id: admin.user._id },
      { $set: { isEmailVerified: false }, $unset: { emailVerificationToken: 1 } },
    ).setOptions({ tenantId: contexto.tenant._id })

    const { csrfToken, csrfCookie } = await getCSRFToken(PANEL)
    const res = await request(app)
      .post('/api/user/resend-verification')
      .set('x-tenant-domain', PANEL)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ email: admin.user.email })

    expect(res.status).toBe(200)

    const guardado = await User.findById(admin.user._id)
      .setOptions({ tenantId: contexto.tenant._id })
      .select('emailVerificationToken')
    expect(guardado.emailVerificationToken).toBeTruthy()
  })

  test('un email desconocido contesta lo mismo, sin pistas', async () => {
    const res = await pedirRecuperacion('no-existe@test.com', PANEL)

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
  })

  // El alta de una tienda abre una transacción y sus primeras consultas iban en
  // Promise.all. Con el driver de MongoDB 7 eso falla: cada una manda el inicio
  // de la transacción y el servidor rechaza la segunda. Ninguna prueba pasaba
  // por esta ruta, así que la subida a Mongoose 9 no lo mostraba.
  test('da de alta una tienda nueva con su administrador', async () => {
    const { csrfToken, csrfCookie } = await getCSRFToken()

    const res = await request(app)
      .post('/api/user/register-admin')
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        firstname: 'Ana',
        lastname: 'Dueña',
        email: 'ana.alta@test.com',
        password: 'Test1234!',
        mobile: '1123456780',
        storeName: 'Tienda de Ana',
        storeSlug: 'tienda-de-ana',
      })

    expect(res.statusCode).toBe(201)

    const tenant = await Tenant.findOne({ slug: 'tienda-de-ana' }).lean()
    expect(tenant).toBeTruthy()
    const admin = await User.findOne({ email: 'ana.alta@test.com', tenantId: tenant._id })
      .setOptions({ tenantId: tenant._id })
      .lean()
    expect(admin?.role).toBe('admin')

    // Sale andando: el recordatorio de carrito por correo, sin abrir ninguna pantalla.
    const regla = await AiCampaignRule.findOne({ tenantId: tenant._id, channel: 'email' })
      .setOptions({ tenantId: tenant._id })
      .lean()
    expect(regla).toMatchObject({ type: 'abandoned_cart', enabled: true })
  })
})

// El enlace que va en cada recordatorio de carrito. La lógica se prueba en
// aiAgent.services.test.js; acá, que se pueda usar de verdad: quien llega no tiene
// sesión ni token de CSRF, y la baja en un clic la manda el servidor de Gmail.
describe('baja de recordatorios por correo', () => {
  let contexto
  let ruta

  beforeAll(async () => {
    await connectTestDB()
    contexto = await createTestTenant()

    const { insertedId } = await AiCartRecovery.collection.insertOne({
      tenantId: contexto.tenant._id,
      customer: { email: 'clienta@correo.com' },
    })
    ruta = new URL(
      buildEmailOptOutUrl({
        recoveryId: insertedId,
        checkoutUrl: `https://${contexto.shopDomain}/checkout`,
      }),
    ).pathname
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  const bajas = () =>
    AiContactPreference.collection.countDocuments({
      tenantId: contexto.tenant._id,
      destination: 'clienta@correo.com',
      optedOut: true,
    })

  test('la página se abre y el botón anda, sin sesión ni CSRF', async () => {
    const pagina = await request(app).get(ruta)

    expect(pagina.status).toBe(200)
    expect(pagina.text).toContain('Darme de baja')
    expect(await bajas()).toBe(0)

    const listo = await request(app)
      .post(ruta)
      .set('Origin', `https://${contexto.shopDomain}`)
      .type('form')
      .send('List-Unsubscribe=One-Click')

    expect(listo.status).toBe(200)
    expect(await bajas()).toBe(1)
  })

  test('con la firma tocada no hace nada', async () => {
    expect((await request(app).post(`${ruta}x`)).status).toBe(404)
  })
})

// Dos bloqueos que no se pueden confundir: el del comercio dura hasta que lo levanta; el de
// las contraseñas mal puestas vence solo. Antes compartían `isBlocked`, y como el del comercio
// no tiene fecha, el login lo tomaba por un bloqueo vencido: el cliente bloqueado volvía a
// entrar con solo iniciar sesión.
describe('bloqueo de clientes', () => {
  let tienda
  let admin

  beforeAll(async () => {
    await connectTestDB()
    tienda = await createTestTenant()
    admin = await createTestUser({ tenantId: tienda.tenant._id, role: 'admin' })
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  // Estas pruebas inician muchas sesiones desde la misma dirección, y el límite de 30 cada
  // 15 minutos de las rutas de acceso las cortaría. Se mide el bloqueo, no ese límite.
  beforeEach(async () => {
    for (const ip of ['127.0.0.1', '::/56']) {
      await cacheDel(`ratelimit:user-auth:${ip}`)
      await cacheDel(`ratelimit:user-auth:reset:${ip}`)
    }
  })

  const nuevoCliente = async () => {
    const email = `bloqueo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.com`
    const { token } = await registerAndLoginUser({ shopDomain: tienda.shopDomain, email })
    const { _id } = await User.findOne({ email })
      .select('_id')
      .setOptions({ tenantId: tienda.tenant._id })
      .lean()

    return { token, user: { _id: String(_id), email } }
  }

  const entrar = async (email, password = 'Test1234!') => {
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.shopDomain)

    return request(app)
      .post('/api/user/login')
      .set('x-tenant-domain', tienda.shopDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ email, password })
  }

  const desdeElPanel = async (accion, id) => {
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.adminDomain)

    return request(app)
      .put(`/api/user/${accion}/${id}`)
      .set(authHeaders({ token: admin.token, domain: tienda.adminDomain, csrfToken, csrfCookie }))
  }

  const leer = id =>
    User.findById(id)
      .select('isBlocked blockedUntil failedLoginAttempts')
      .setOptions({ tenantId: tienda.tenant._id })
      .lean()

  const cambiar = (id, cambios) =>
    User.updateOne({ _id: id }, { $set: cambios }).setOptions({ tenantId: tienda.tenant._id })

  const perfil = token =>
    request(app)
      .get('/api/user/me')
      .set(authHeaders({ token, domain: tienda.shopDomain }))

  test('el bloqueo del comercio no se levanta al volver a iniciar sesión', async () => {
    const { user, token } = await nuevoCliente()

    expect((await desdeElPanel('block-user', user._id)).status).toBe(200)

    for (let vez = 0; vez < 2; vez += 1) {
      const res = await entrar(user.email)
      expect(res.status).toBe(403)
      expect(res.body.code).toBe('USER_BLOCKED')
    }

    expect((await leer(user._id)).isBlocked).toBe(true)
    // La sesión que tenía abierta también queda afuera.
    expect((await perfil(token)).body.code).toBe('USER_BLOCKED')
  })

  test('a quien no sabe la contraseña no se le dice que la cuenta está bloqueada', async () => {
    const { user } = await nuevoCliente()
    await desdeElPanel('block-user', user._id)

    const res = await entrar(user.email, 'otra-clave')

    expect(res.status).toBe(401)
    expect(res.body.code).not.toBe('USER_BLOCKED')
  })

  test('las contraseñas mal puestas no convierten el bloqueo del comercio en uno que vence', async () => {
    const { user } = await nuevoCliente()
    await desdeElPanel('block-user', user._id)

    for (let vez = 0; vez < 6; vez += 1) await entrar(user.email, 'otra-clave')

    const guardado = await leer(user._id)
    expect(guardado.isBlocked).toBe(true)
    expect(guardado.blockedUntil ?? null).toBeNull()
    expect((await entrar(user.email)).body.code).toBe('USER_BLOCKED')
  })

  test('el comercio lo desbloquea y vuelve a entrar', async () => {
    const { user } = await nuevoCliente()
    await desdeElPanel('block-user', user._id)

    expect((await desdeElPanel('unblock-user', user._id)).status).toBe(200)

    expect((await entrar(user.email)).status).toBe(200)
  })

  test('cinco contraseñas mal puestas bloquean un rato, sin echar la sesión abierta', async () => {
    const { user, token } = await nuevoCliente()

    let res
    for (let vez = 0; vez < 5; vez += 1) res = await entrar(user.email, 'otra-clave')

    expect(res.status).toBe(403)
    expect(res.body.message).toContain('bloqueada 15 minutos')
    expect((await entrar(user.email)).body.message).toContain('temporalmente')

    const guardado = await leer(user._id)
    expect(guardado.isBlocked).toBe(false)
    expect(guardado.blockedUntil.getTime()).toBeGreaterThan(Date.now())
    expect((await perfil(token)).status).toBe(200)

    // Vencido el plazo, entra y la cuenta queda limpia.
    await cambiar(user._id, { blockedUntil: new Date(Date.now() - 1000) })
    expect((await entrar(user.email)).status).toBe(200)

    const despues = await leer(user._id)
    expect(despues.failedLoginAttempts).toBe(0)
    expect(despues.blockedUntil ?? null).toBeNull()
  })

  test('un bloqueo por contraseñas guardado a la manera vieja sigue venciendo solo', async () => {
    const vigente = (await nuevoCliente()).user
    await cambiar(vigente._id, { isBlocked: true, blockedUntil: new Date(Date.now() + 60000) })
    expect((await entrar(vigente.email)).body.message).toContain('temporalmente')

    const vencido = (await nuevoCliente()).user
    await cambiar(vencido._id, { isBlocked: true, blockedUntil: new Date(Date.now() - 1000) })
    expect((await entrar(vencido.email)).status).toBe(200)
    expect((await leer(vencido._id)).isBlocked).toBe(false)
  })

  test('bloquear desde el panel a quien estaba bloqueado por contraseñas lo deja bloqueado', async () => {
    const { user } = await nuevoCliente()
    await cambiar(user._id, { isBlocked: true, blockedUntil: new Date(Date.now() + 60000) })

    await desdeElPanel('block-user', user._id)
    await cambiar(user._id, { failedLoginAttempts: 0 })

    expect((await leer(user._id)).blockedUntil ?? null).toBeNull()
    expect((await entrar(user.email)).body.code).toBe('USER_BLOCKED')
  })
})

// El plan Profesional promete "Múltiples administradores". El dueño invita por correo y quita
// el acceso; los invitados entran mientras el plan lo incluya.
describe('equipo: varios administradores', () => {
  let tienda
  let dueno

  beforeAll(async () => {
    await connectTestDB()
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  beforeEach(async () => {
    for (const ip of ['127.0.0.1', '::/56']) {
      await cacheDel(`ratelimit:user-auth:${ip}`)
      await cacheDel(`ratelimit:user-auth:reset:${ip}`)
    }

    tienda = await createTestTenant()
    dueno = await createTestUser({ tenantId: tienda.tenant._id, role: 'admin' })
    await Tenant.updateOne({ _id: tienda.tenant._id }, { ownerUserId: dueno.user._id, plan: 'pro' })
  })

  const plan = valor => Tenant.updateOne({ _id: tienda.tenant._id }, { plan: valor })

  const conSesion = async (token, metodo, ruta, cuerpo) => {
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.adminDomain)
    const pedido = request(app)
      [metodo](`/api/user${ruta}`)
      .set(authHeaders({ token, domain: tienda.adminDomain, csrfToken, csrfCookie }))

    return cuerpo ? pedido.send(cuerpo) : pedido
  }

  const invitar = (token = dueno.token, datos = {}) =>
    conSesion(token, 'post', '/team', {
      firstname: 'Ana',
      lastname: 'Equipo',
      email: `equipo-${Math.random().toString(36).slice(2, 8)}@test.com`,
      mobile: `11${Math.floor(10000000 + Math.random() * 89999999)}`,
      ...datos,
    })

  const entrarAlPanel = async (email, password) => {
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.adminDomain)
    return request(app)
      .post('/api/user/admin-login')
      .set('x-tenant-domain', tienda.adminDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ email, password })
  }

  // La invitación es el enlace de "restablecer contraseña". El token viaja solo por correo,
  // así que la prueba pone uno conocido y lo usa como lo haría la persona invitada.
  const aceptar = async (email, password = 'Equipo1234!') => {
    const token = `invitacion-${Math.random().toString(36).slice(2)}`
    await User.updateOne(
      { email, tenantId: tienda.tenant._id },
      {
        passwordResetToken: crypto.createHash('sha256').update(token).digest('hex'),
        passwordResetExpires: Date.now() + 60000,
      },
    ).setOptions({ tenantId: tienda.tenant._id })

    const res = await request(app).put('/api/user/reset-password').send({ token, password })
    expect(res.statusCode).toBe(200)
    return password
  }

  // Renueva la sesión del panel con las cookies que dejó la respuesta anterior. /refresh
  // elige qué cookie leer por de dónde viene el pedido (Origin o Referer).
  const renovar = async respuestaPrevia => {
    const { csrfToken, csrfCookie } = await getCSRFToken(tienda.adminDomain)
    const sesion = (respuestaPrevia.headers['set-cookie'] || []).map(c => c.split(';')[0])

    return request(app)
      .post('/api/user/refresh')
      .set('x-tenant-domain', tienda.adminDomain)
      .set('Referer', `https://${process.env.ADMIN_BASE_DOMAIN}/admin`)
      .set('Cookie', [csrfCookie, ...sesion].join('; '))
      .set('X-CSRF-Token', csrfToken)
      .send({})
  }

  const leer = email =>
    User.findOne({ email, tenantId: tienda.tenant._id })
      .setOptions({ tenantId: tienda.tenant._id })
      .lean()

  test('el dueño invita: queda pendiente hasta que elige su contraseña, y después entra', async () => {
    const res = await invitar()
    expect(res.statusCode).toBe(201)

    const { email } = res.body.data
    expect(res.body.data.pending).toBe(true)
    expect((await leer(email)).role).toBe('admin')
    expect((await entrarAlPanel(email, 'cualquiera')).statusCode).not.toBe(200)

    const password = await aceptar(email)
    expect((await entrarAlPanel(email, password)).statusCode).toBe(200)

    const equipo = await conSesion(dueno.token, 'get', '/team')
    expect(equipo.body.data.canManage).toBe(true)
    expect(equipo.body.data.members.map(m => [m.email, m.isOwner, m.pending])).toEqual([
      [dueno.user.email, true, false],
      [email, false, false],
    ])
  })

  test('en Emprendedor no se puede invitar', async () => {
    await plan('starter')

    const res = await invitar()
    expect(res.statusCode).toBe(403)
    expect(res.body.code).toBe('TEAM_NOT_IN_PLAN')
  })

  test('si la tienda baja a Emprendedor, el invitado deja de entrar y el dueño no', async () => {
    const { email } = (await invitar()).body.data
    const password = await aceptar(email)

    await plan('starter')

    const invitado = await entrarAlPanel(email, password)
    expect(invitado.statusCode).toBe(403)
    expect(invitado.body.code).toBe('TEAM_NOT_IN_PLAN')
    expect((await entrarAlPanel(dueno.user.email, dueno.password)).statusCode).toBe(200)
  })

  test('si la tienda baja a Emprendedor, la sesión abierta del invitado no se renueva', async () => {
    const { email } = (await invitar()).body.data
    const password = await aceptar(email)

    const login = await entrarAlPanel(email, password)
    expect(login.statusCode).toBe(200)

    // Con Profesional renueva: así se sabe que lo que corta abajo es el plan.
    const renovada = await renovar(login)
    expect(renovada.statusCode).toBe(200)

    await plan('starter')

    expect((await renovar(renovada)).statusCode).toBe(403)
  })

  test('un invitado no cambia el equipo ni puede tocar al dueño desde clientes', async () => {
    const { email } = (await invitar()).body.data
    const invitado = await leer(email)
    const token = generateAccessToken(invitado._id, {
      tenantId: tienda.tenant._id,
      role: 'admin',
      email,
    })

    expect((await invitar(token)).statusCode).toBe(403)
    expect((await conSesion(token, 'delete', `/team/${dueno.user._id}`)).statusCode).toBe(403)

    expect((await conSesion(token, 'put', `/block-user/${dueno.user._id}`)).statusCode).toBe(404)
    expect((await conSesion(token, 'delete', `/delete-user/${dueno.user._id}`)).statusCode).toBe(
      404,
    )
    expect((await leer(dueno.user.email)).isBlocked).toBe(false)

    const clientes = await conSesion(token, 'get', '/all-users')
    expect(clientes.body.data.map(u => u.email)).not.toContain(dueno.user.email)
  })

  test('el dueño quita a un invitado y deja de entrar; al dueño no se lo puede quitar', async () => {
    const { _id, email } = (await invitar()).body.data
    const password = await aceptar(email)

    expect((await conSesion(dueno.token, 'delete', `/team/${dueno.user._id}`)).statusCode).toBe(400)

    expect((await conSesion(dueno.token, 'delete', `/team/${_id}`)).statusCode).toBe(200)
    expect(await leer(email)).toBeNull()
    expect((await entrarAlPanel(email, password)).statusCode).toBe(401)
  })

  test('un correo que ya administra otra tienda no se puede invitar', async () => {
    const otra = await createTestTenant()
    const ajeno = await createTestUser({ tenantId: otra.tenant._id, role: 'admin' })

    const res = await invitar(dueno.token, { email: ajeno.user.email })
    expect(res.statusCode).toBe(409)
    expect(res.body.message).toContain('ya administra una tienda')
  })

  test('hasta 5 administradores, dueño incluido', async () => {
    for (let vez = 0; vez < 4; vez += 1) expect((await invitar()).statusCode).toBe(201)

    expect((await invitar()).statusCode).toBe(409)
  })

  test('invitaciones a la vez con un solo lugar libre no pasan el tope', async () => {
    for (let vez = 0; vez < 3; vez += 1) expect((await invitar()).statusCode).toBe(201)

    const respuestas = await Promise.all([invitar(), invitar(), invitar()])
    expect(respuestas.filter(r => r.statusCode === 201).length).toBeLessThanOrEqual(1)

    const admins = await User.countDocuments({
      tenantId: tienda.tenant._id,
      role: 'admin',
    }).setOptions({ tenantId: tienda.tenant._id })
    expect(admins).toBeLessThanOrEqual(5)
  })

  test('dos tiendas invitando el mismo correo a la vez no lo dejan en las dos', async () => {
    const otra = await createTestTenant()
    const otroDueno = await createTestUser({ tenantId: otra.tenant._id, role: 'admin' })
    await Tenant.updateOne(
      { _id: otra.tenant._id },
      { ownerUserId: otroDueno.user._id, plan: 'pro' },
    )

    const email = `disputado-${Math.random().toString(36).slice(2, 8)}@test.com`
    const enLaOtra = async () => {
      const { csrfToken, csrfCookie } = await getCSRFToken(otra.adminDomain)
      return request(app)
        .post('/api/user/team')
        .set(
          authHeaders({ token: otroDueno.token, domain: otra.adminDomain, csrfToken, csrfCookie }),
        )
        .send({ firstname: 'Ana', lastname: 'Equipo', email, mobile: '1122334499' })
    }

    await Promise.all([invitar(dueno.token, { email }), enLaOtra()])

    // Directo a la colección: la consulta entre tiendas del modelo no admite contar.
    const admins = await User.collection.countDocuments({ email, role: 'admin' })
    expect(admins).toBeLessThanOrEqual(1)
  })

  test('en una tienda vieja sin dueño registrado, el dueño es quien la abrió y no un invitado', async () => {
    const { email } = (await invitar()).body.data
    const password = await aceptar(email)
    const invitado = await leer(email)
    // Como las tiendas de antes del registro de dueño.
    await Tenant.updateOne({ _id: tienda.tenant._id }, { $unset: { ownerUserId: 1 } })

    const token = generateAccessToken(invitado._id, {
      tenantId: tienda.tenant._id,
      role: 'admin',
      email,
    })
    expect((await conSesion(token, 'delete', `/team/${dueno.user._id}`)).statusCode).toBe(403)
    expect((await Tenant.findById(tienda.tenant._id).lean()).ownerUserId).toEqual(dueno.user._id)

    // Y después de bajar de plan, el invitado ya no pasa por dueño al entrar.
    await Tenant.updateOne(
      { _id: tienda.tenant._id },
      { $unset: { ownerUserId: 1 }, plan: 'starter' },
    )
    expect((await entrarAlPanel(email, password)).statusCode).toBe(403)
    expect((await entrarAlPanel(dueno.user.email, dueno.password)).statusCode).toBe(200)
  })
})
