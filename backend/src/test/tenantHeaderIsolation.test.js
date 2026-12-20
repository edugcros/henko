// 📁 src/test/tenantHeaderIsolation.test.js
//
// ¿Puede un admin de un comercio operar sobre otro cambiando un header?
//
// DE DÓNDE SALE LA SOSPECHA
//
// El contexto de comercio no lo decide el host real: lo decide
// `x-tenant-domain`, un header que manda el cliente. La cadena es:
//
//   getHostResolutionInput   prioriza x-tenant-domain sobre x-forwarded-host
//                            y sobre host
//   attachTenantToRequest    escribe ese comercio en req.tenantId y en el
//                            contexto de AsyncLocalStorage que usa tenantPlugin
//   authMiddleware           pone req.user.tenantId desde el JWT, y NO lo
//                            compara con el anterior
//   getTenantIdFromRequest   devuelve `req.tenantId || req.user?.tenantId`,
//                            o sea que gana el del header
//
// Existe una guarda que hace ese cruce —resolveAuthorizedTenantFromRequest—
// pero está aplicada en 17 de 32 controllers, uno por uno. colorCtrl es de los
// que no la tienen, y su cadena de ruta es la mínima posible:
//
//   resolveTenantByDomain → requireTenant → requireAdminDomain
//   → authMiddleware → isAdmin
//
// Ninguno de esos cinco compara el comercio del JWT contra el del header.
//
// QUÉ AFIRMA ESTA PRUEBA
//
// Lo que TIENE que ser verdad: un usuario de un comercio no puede escribir en
// otro. Si el código está bien, pasa. Si está mal, falla y tenemos la medición
// en vez de una sospecha leída.
//
// Va con un control al lado —el mismo admin operando sobre SU comercio— para
// que un fallo no se pueda confundir con un problema del armado de la prueba.

import mongoose from 'mongoose'
import request from 'supertest'
import { crearReplicaEnMemoria } from './testDB.js'

process.env.AI_AGENT_SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64url')

const { default: app } = await import('../../app.js')
const { default: Color } = await import('../models/colorModel.js')
const { default: Product } = await import('../models/productModel.js')
const { default: Tenant } = await import('../models/tenantModel.js')
const { createTestTenant, createTestUser, getCSRFToken } = await import('./testSetup.js')

let mongod

beforeAll(async () => {
  // launchTimeout explícito: el default son 10 s y con la máquina cargada
  // —varias suites levantando su propia base en secuencia— no alcanza. El
  // síntoma es "Instance failed to start within 10000ms", que se lee como si
  // fallara la prueba cuando en realidad no llegó a correr.
  // Réplica y no instancia suelta: las pruebas de la copia del comercio necesitan
  // transacciones, como producción.
  mongod = await crearReplicaEnMemoria()
  await mongoose.connect(mongod.getUri())
}, 180000)

afterAll(async () => {
  await mongoose.disconnect()
  // Condicional: si el arranque falló, mongod quedó undefined y este hook
  // tiraba un TypeError que tapaba el error real.
  if (mongod) await mongod.stop()
})

/**
 * Crea los dos comercios y un admin en el primero.
 *
 * El admin es REAL y su token es válido: el escenario no es un atacante sin
 * credenciales, es un cliente legítimo de la plataforma usando las suyas
 * contra el comercio de al lado. Ese es el caso que importa en un SaaS
 * multi-tenant, y el que ninguna validación de JWT detecta por sí sola.
 */
const armarEscenario = async () => {
  const propio = await createTestTenant({ name: 'Comercio Propio' })
  const ajeno = await createTestTenant({ name: 'Comercio Ajeno' })

  const { token } = await createTestUser({
    tenantId: propio.tenant._id,
    role: 'admin',
  })

  return { propio, ajeno, token }
}

describe('aislamiento entre comercios cuando el header no coincide con el JWT', () => {
  test('CONTROL · el admin puede crear en SU propio comercio', async () => {
    // Sin esto, un fallo de la prueba de abajo podría ser un problema del
    // armado —CSRF, rol, dominio mal cargado— y no la propiedad que se mide.
    const { propio, token } = await armarEscenario()
    const { csrfToken, csrfCookie } = await getCSRFToken(propio.adminDomain)

    const res = await request(app)
      .post('/api/color')
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-domain', propio.adminDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ title: 'verde' })

    expect(res.status).toBe(201)

    const creado = await Color.findById(res.body.data._id)
      .setOptions({ tenantId: propio.tenant._id })
      .lean()

    expect(String(creado.tenantId)).toBe(String(propio.tenant._id))
  })

  test('un admin NO puede escribir en el comercio de otro cambiando el header', async () => {
    // ESTA ES LA PROPIEDAD.
    //
    // Token del comercio propio, header apuntando al ajeno. Las cinco guardas
    // de la ruta pasan: el comercio ajeno existe, el dominio es suyo y es
    // administrativo, el JWT es válido y el rol es admin. Ninguna mira que sean
    // comercios distintos.
    const { propio, ajeno, token } = await armarEscenario()
    const { csrfToken, csrfCookie } = await getCSRFToken(ajeno.adminDomain)

    const res = await request(app)
      .post('/api/color')
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-domain', ajeno.adminDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ title: 'rojo' })

    // 403 y no 500. La diferencia no es cosmética:
    //
    // Antes de la guarda en authMiddleware esto devolvía 500, porque lo cortaba
    // tenantPlugin al ver que el filtro no coincidía con el contexto. O sea que
    // la protección era una EXCEPCIÓN de la capa de datos: dependía de que el
    // controller consultara antes de escribir —un `Model.create()` directo no
    // la dispara— y dejaba un stack trace de nivel error por cada intento.
    //
    // Un 403 dice lo que realmente pasó: es un intento no autorizado, no una
    // falla del servidor.
    expect(res.status).toBe(403)
    expect(res.body.success).toBe(false)
  })

  test('CONTROL · el panel compartido opera sobre el comercio del token', async () => {
    // EL PANEL COMPARTIDO.
    //
    // Cada comercio tenía su panel en admin.<slug>.<raíz>: dos niveles bajo la
    // raíz, y un certificado comodín cubre uno solo. Medido contra producción,
    // admin.mitienda.henkart.com.ar fallaba el handshake TLS mientras
    // mitienda.henkart.com.ar respondía 200 — el comercio tenía tienda y no
    // podía entrar a administrarla, ni suscribirse.
    //
    // Con panel único el host ya no dice a qué comercio se entra. Lo dice la
    // sesión. Esta prueba afirma que el panel efectivamente SIRVE: que el
    // admin entra por el host compartido y escribe en su propio comercio.
    const { propio, token } = await armarEscenario()
    const panel = 'admin.henko.local'
    const { csrfToken, csrfCookie } = await getCSRFToken(panel)

    const res = await request(app)
      .post('/api/color')
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-domain', panel)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ title: 'compartido' })

    expect(res.status).toBe(201)

    const creado = await Color.findById(res.body.data._id)
      .setOptions({ tenantId: propio.tenant._id })
      .lean()

    expect(String(creado.tenantId)).toBe(String(propio.tenant._id))
  })

  test('por el panel compartido el host NO puede elegir comercio', async () => {
    // LA PROPIEDAD QUE EL PANEL COMPARTIDO TIENE QUE CONSERVAR.
    //
    // El host compartido está a nombre del comercio dueño de la plataforma en
    // sus adminDomains. Si el middleware lo resolviera por dominio como a
    // cualquier otro, TODOS los comercios entrarían como ese. Por eso el panel
    // compartido se atiende antes de la búsqueda por dominio y sale de la
    // sesión.
    //
    // Se verifica el efecto en la base, no el código de respuesta: lo que
    // importa es en qué comercio terminó el dato.
    const { propio, ajeno, token } = await armarEscenario()
    const panel = 'admin.henko.local'
    const { csrfToken, csrfCookie } = await getCSRFToken(panel)

    await request(app)
      .post('/api/color')
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-domain', panel)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ title: 'del propio' })

    const enElAjeno = await Color.find({ tenantId: ajeno.tenant._id })
      .setOptions({ tenantId: ajeno.tenant._id })
      .lean()

    const enElPropio = await Color.find({ tenantId: propio.tenant._id })
      .setOptions({ tenantId: propio.tenant._id })
      .lean()

    expect(enElAjeno).toHaveLength(0)
    expect(enElPropio.map(c => c.title)).toContain('del propio')
  })

  test('sin sesión el panel compartido responde 401, no 400', async () => {
    // Sin comercio en el host y sin token no hay comercio posible. Un 400
    // "Tenant no identificado" mandaría al panel a mostrar un error de datos;
    // un 401 le dice lo que pasa —falta sesión— y puede renovar el token o
    // mandar a iniciar sesión de nuevo.
    const panel = 'admin.henko.local'
    const { csrfToken, csrfCookie } = await getCSRFToken(panel)

    const res = await request(app)
      .post('/api/color')
      .set('x-tenant-domain', panel)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ title: 'sin sesion' })

    expect(res.status).toBe(401)
  })

  test('el comercio con panel PROPIO sigue entrando por su dominio', async () => {
    // El panel compartido no reemplaza al propio: un comercio que cargó su
    // dominio administrativo tiene que seguir entrando por ahí, o el cambio
    // rompería a quien ya lo estaba usando.
    const { propio, token } = await armarEscenario()
    const { csrfToken, csrfCookie } = await getCSRFToken(propio.adminDomain)

    const res = await request(app)
      .post('/api/color')
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-domain', propio.adminDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ title: 'por dominio propio' })

    expect(res.status).toBe(201)
  })

  test('y sobre todo: no queda el dato escrito en el comercio ajeno', async () => {
    // El código de respuesta es una cosa y el efecto en la base es otra. Un
    // 500 después de haber escrito seguiría siendo una fuga: lo que importa es
    // que el comercio ajeno no termine con un dato que no puso.
    const { propio, ajeno, token } = await armarEscenario()
    const { csrfToken, csrfCookie } = await getCSRFToken(ajeno.adminDomain)

    await request(app)
      .post('/api/color')
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-domain', ajeno.adminDomain)
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ title: 'azul' })

    const enElAjeno = await Color.find({ tenantId: ajeno.tenant._id })
      .setOptions({ tenantId: ajeno.tenant._id })
      .lean()

    expect(enElAjeno).toHaveLength(0)
  })
})

// ¿Y si el comercio viene en el QUERY STRING?
//
// DE DÓNDE SALE LA SOSPECHA
//
// Del log de producción del 23/09. El storefront pide sus productos así:
//
//   GET /api/product?tenantId=6a4dcc911161615f76a8131f&limit=100
//   Referer: https://henkart.com.ar/
//
// Ver un tenantId ajeno en una URL asusta, y con razón: si el backend lo
// leyera, cualquiera cambiaría ese parámetro y se llevaría el catálogo del
// comercio de al lado sin siquiera estar autenticado. El endpoint es público.
//
// Hoy NO lo lee: `req.query.tenantId` no aparece en ningún lado del backend, y
// getAllProduct resuelve con requireTenantId(req.tenantId), que lo pone
// resolveTenantByDomain. O sea que el parámetro es del CACHÉ DEL NAVEGADOR:
// dos comercios en el mismo origen necesitan URLs distintas para no compartir
// una respuesta 304.
//
// Pero esa propiedad hoy se cumple por omisión —nadie escribió esa línea— y no
// había ninguna prueba que la sostuviera. El día que alguien agregue
// `req.query.tenantId` como comodidad, nada lo detendría. Esto lo detiene.
describe('el comercio no se puede elegir por el query string', () => {
  const crearProducto = (tenantId, title) =>
    Product.create({
      tenantId,
      title,
      slug: `${title.toLowerCase().replace(/\s+/g, '-')}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      description: 'Producto de prueba de aislamiento',
      marca: 'Nike',
      categoria: 'Calzado',
      subcategoria: 'Running',
      price: 1000,
      stock: 5,
    })

  test('CONTROL · por su dominio, el storefront ve sus propios productos', async () => {
    const { propio } = await armarEscenario()
    await crearProducto(propio.tenant._id, 'Zapatilla Propia')

    const res = await request(app)
      .get('/api/product?limit=50')
      .set('x-tenant-domain', propio.shopDomain)

    expect(res.status).toBe(200)

    const titulos = (res.body.data || res.body.products || []).map(p => p.title)
    expect(titulos).toContain('Zapatilla Propia')
  })

  test('un tenantId ajeno en el query NO trae el catálogo del otro comercio', async () => {
    // ESTA ES LA PROPIEDAD. El endpoint es público: si el query mandara, no
    // haría falta ni una sesión para leer el catálogo entero de cualquiera.
    const { propio, ajeno } = await armarEscenario()
    await crearProducto(propio.tenant._id, 'Zapatilla Propia')
    await crearProducto(ajeno.tenant._id, 'Zapatilla Ajena')

    const res = await request(app)
      .get(`/api/product?tenantId=${ajeno.tenant._id}&limit=50`)
      .set('x-tenant-domain', propio.shopDomain)

    expect(res.status).toBe(200)

    const devueltos = res.body.data || res.body.products || []
    const titulos = devueltos.map(p => p.title)

    expect(titulos).not.toContain('Zapatilla Ajena')
    expect(titulos).toContain('Zapatilla Propia')

    // Y sobre todo: ni una sola fila del otro comercio, mire por donde se mire.
    const ajenos = devueltos.filter(p => String(p.tenantId) === String(ajeno.tenant._id))
    expect(ajenos).toEqual([])
  })

  test('un tenantId inventado en el query tampoco rompe nada', async () => {
    // Si el parámetro se leyera sin validar, un ObjectId cualquiera devolvería
    // una lista vacía en vez del catálogo del dominio — y eso se veria como
    // "la tienda no tiene productos", que es un fallo silencioso.
    const { propio } = await armarEscenario()
    await crearProducto(propio.tenant._id, 'Zapatilla Propia')

    const res = await request(app)
      .get(`/api/product?tenantId=${new mongoose.Types.ObjectId()}&limit=50`)
      .set('x-tenant-domain', propio.shopDomain)

    expect(res.status).toBe(200)

    const titulos = (res.body.data || res.body.products || []).map(p => p.title)
    expect(titulos).toContain('Zapatilla Propia')
  })
})

// La copia en memoria de cada comercio duraba cinco minutos y nada la borraba al cambiar el
// comercio: una tienda suspendida seguía atendiendo ese rato. Cada prueba consulta una vez
// (eso deja la copia guardada), cambia el comercio por un camino distinto y vuelve a
// consultar enseguida.
describe('un cambio en el comercio se ve al instante', () => {
  const consultar = dominio =>
    request(app).get('/api/product?limit=1').set('x-tenant-domain', dominio)

  test('suspender con updateOne por id', async () => {
    const { tenant, shopDomain } = await createTestTenant({ name: 'Suspendido por id' })
    expect((await consultar(shopDomain)).status).toBe(200)

    await Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'suspended' } })

    expect((await consultar(shopDomain)).status).not.toBe(200)
  })

  test('suspender guardando el documento', async () => {
    const { tenant, shopDomain } = await createTestTenant({ name: 'Suspendido con save' })
    expect((await consultar(shopDomain)).status).toBe(200)

    const doc = await Tenant.findById(tenant._id)
    doc.status = 'suspended'
    await doc.save()

    expect((await consultar(shopDomain)).status).not.toBe(200)
  })

  test('suspender con un filtro que no dice el id', async () => {
    const { tenant, shopDomain } = await createTestTenant({ name: 'Suspendido por slug' })
    expect((await consultar(shopDomain)).status).toBe(200)

    await Tenant.updateMany({ slug: tenant.slug }, { $set: { status: 'suspended' } })

    expect((await consultar(shopDomain)).status).not.toBe(200)
  })

  test('reactivar también se ve al instante', async () => {
    const { tenant, shopDomain } = await createTestTenant({ name: 'Reactivado' })
    await Tenant.findByIdAndUpdate(tenant._id, { $set: { status: 'suspended' } })
    expect((await consultar(shopDomain)).status).not.toBe(200)

    await Tenant.findByIdAndUpdate(tenant._id, { $set: { status: 'active' } })

    expect((await consultar(shopDomain)).status).toBe(200)
  })

  // Dentro de una transacción el cambio todavía no se ve: un pedido que llega en ese
  // intervalo vuelve a guardar el comercio viejo justo después del primer aviso.
  test('un cambio dentro de una transacción se ve apenas se confirma', async () => {
    const { tenant, shopDomain } = await createTestTenant({ name: 'Suspendido en transacción' })
    expect((await consultar(shopDomain)).status).toBe(200)

    const session = await mongoose.startSession()
    try {
      await session.withTransaction(async () => {
        await Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'suspended' } }, { session })

        // Todavía sin confirmar: se ve activo y la copia vuelve a quedar guardada.
        expect((await consultar(shopDomain)).status).toBe(200)
      })
    } finally {
      await session.endSession()
    }

    expect((await consultar(shopDomain)).status).not.toBe(200)
  })

  test('un dominio recién agregado no sigue dando "no existe"', async () => {
    const { tenant } = await createTestTenant({ name: 'Dominio nuevo' })
    const nuevo = `nuevo-${tenant.slug}.shop.test`
    expect((await consultar(nuevo)).status).not.toBe(200)

    await Tenant.updateOne(
      { _id: tenant._id },
      {
        $push: {
          domains: {
            hostname: nuevo,
            normalizedHostname: nuevo,
            type: 'platform_subdomain',
            context: 'storefront',
            status: 'active',
          },
        },
      },
    )

    expect((await consultar(nuevo)).status).toBe(200)
  })
})
