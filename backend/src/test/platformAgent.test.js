// 📁 src/test/platformAgent.test.js
//
// El asistente de Henkart. Henkart es el software, no una tienda: habla de planes y
// suscripciones, nunca de productos. Y el de las tiendas tiene que seguir igual que siempre.

import mongoose from 'mongoose'
import { crearReplicaEnMemoria, runAsPlatformOwner } from './testDB.js'

const PLATFORM_HOST = 'plataforma.test'
process.env.PUBLIC_BASE_DOMAIN = PLATFORM_HOST
process.env.GEMINI_API_KEY = 'clave-de-prueba'
process.env.PLAN_PRICE_ARS_STARTER = '50000'
process.env.PLAN_PRICE_ARS_PRO = '65000'

const { default: request } = await import('supertest')
const { default: app } = await import('../../app.js')
const { processAgentMessage } = await import('../services/aiAgent/aiAgentBrainService.js')
const { getPlanCatalog } = await import('../services/ai/aiPlanPolicy.js')
const { invalidateTenantAiProfile } = await import('../services/ai/aiCredentialsService.js')
const { getAiBudgetSnapshot } = await import('../services/ai/aiBudgetService.js')
const { getPlatformCommitment: getPlatformCommitmentRaw } =
  await import('../services/ai/aiSpendReportService.js')
const getPlatformCommitment = (...args) =>
  runAsPlatformOwner(() => getPlatformCommitmentRaw(...args))
const { isPlatformOptOut, validatePlatformResponse } =
  await import('../services/platform/platformAgent.js')
const { default: AiCampaignRule } = await import('../models/aiCampaignRuleModel.js')
const { default: AiAgent } = await import('../models/aiAgentModel.js')
const { default: AiKnowledge } = await import('../models/aiKnowledgeModel.js')
const { default: ContactPreference } = await import('../models/aiContactPreferenceModel.js')
const { default: Product } = await import('../models/productModel.js')
const { default: Tenant } = await import('../models/tenantModel.js')

const { authHeaders, createTestUser, getCSRFToken } = await import('./testSetup.js')

const pesos = value => `$${value.toLocaleString('es-AR')}`
const precios = getPlanCatalog().map(plan => plan.monthlyPriceArs)

const fetchReal = globalThis.fetch

let mongod
let henkart
let tienda
let respuesta
let pedidos

const crearComercio = async (name, hostname) => {
  const { insertedId } = await Tenant.collection.insertOne({
    name,
    slug: name.toLowerCase(),
    status: 'active',
    plan: 'pro',
    subscriptionStatus: 'active',
    domains: [{ hostname, normalizedHostname: hostname, status: 'active', isPrimary: true }],
    adminDomains: [
      { hostname: `admin.${hostname}`, normalizedHostname: `admin.${hostname}`, status: 'active' },
    ],
  })
  const tenant = await Tenant.findById(insertedId).lean()

  await AiAgent.collection.insertOne({
    tenantId: insertedId,
    enabled: true,
    channels: { webchat: { enabled: true } },
    guardrails: { optOutKeywords: ['baja', 'cancelar'] },
    behavior: {},
    businessContext: {},
  })
  await Product.collection.insertOne({
    tenantId: insertedId,
    title: 'Zapatilla Urbana',
    slug: `zapatilla-${insertedId}`,
    price: 120000,
    stock: 5,
    status: 'published',
    isActive: true,
  })
  await AiKnowledge.collection.insertMany([
    {
      tenantId: insertedId,
      status: 'approved',
      source: 'system',
      title: 'Cómo vender más',
      content: 'Recomendá productos del catálogo.',
    },
    {
      tenantId: insertedId,
      status: 'approved',
      source: 'admin',
      title: 'Facturación',
      content: 'La factura llega por correo.',
    },
  ])

  return tenant
}

let visitante = 0
const preguntar = (tenant, text) => {
  visitante += 1
  return processAgentMessage({
    tenantId: tenant._id,
    tenant,
    channel: 'webchat',
    externalUserId: `visitante-${visitante}`,
    text,
  })
}

const instrucciones = () => pedidos[0].system_instruction.parts.map(part => part.text).join('\n')

beforeAll(async () => {
  mongod = await crearReplicaEnMemoria()
  await mongoose.connect(mongod.getUri())
  await AiKnowledge.init()

  henkart = await crearComercio('Henkart', PLATFORM_HOST)
  tienda = await crearComercio('Kiosco', 'kiosco.test')
}, 180000)

afterAll(async () => {
  globalThis.fetch = fetchReal
  await mongoose.disconnect()
  await mongod?.stop()
})

beforeEach(() => {
  pedidos = []
  respuesta = 'Con Henkart armás tu tienda online.'
  globalThis.fetch = async (_url, opciones) => {
    pedidos.push(JSON.parse(opciones.body))

    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: respuesta }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
})

describe('el asistente de Henkart', () => {
  test('responde con los planes y no sabe de productos', async () => {
    respuesta = `El plan Emprendedor sale ${pesos(precios[0])} por mes.`
    const result = await preguntar(henkart, '¿Cuánto sale tener una tienda?')

    expect(result.reply).toBe(respuesta)
    expect(result.products).toEqual([])
    expect(result.recommendations).toEqual([])
    expect(result.actions).toEqual([])

    expect(pedidos).toHaveLength(1)
    const texto = instrucciones()
    expect(precios).toHaveLength(2)
    for (const precio of precios) expect(texto).toContain(pesos(precio))
    expect(texto).toContain('Henkart NO es una tienda')
    expect(texto).toContain(`https://${PLATFORM_HOST}/baja`)
    expect(texto).toContain('/signup')
    expect(texto).not.toContain('Zapatilla')
    expect(texto).not.toMatch(/undefined|NaN|\[object/)
  })

  test('usa lo que cargó el equipo, no lo que trae de fábrica para vender', async () => {
    await preguntar(henkart, '¿Cómo me llega la factura?')

    expect(instrucciones()).toContain('La factura llega por correo')
    expect(instrucciones()).not.toContain('Recomendá productos del catálogo')
  })

  test('no le carga conocimiento ni automatizaciones de tienda', async () => {
    await preguntar(henkart, 'Hola')

    const propios = await AiKnowledge.collection.countDocuments({ tenantId: henkart._id })
    expect(propios).toBe(2)
    const reglas = await mongoose.connection
      .collection('aicampaignrules')
      .countDocuments({ tenantId: henkart._id })
    expect(reglas).toBe(0)
  })

  test('«dar de baja mi suscripción» es una consulta, no dejar de recibir mensajes', async () => {
    respuesta = `Podés hacerlo en https://${PLATFORM_HOST}/baja cuando quieras.`

    for (const texto of ['Quiero dar de baja mi suscripción', '¿Cómo puedo cancelar?']) {
      const result = await preguntar(henkart, texto)

      expect(result.intent).not.toBe('opt_out')
      expect(result.reply).toContain('/baja')
    }

    const bajas = await ContactPreference.collection.countDocuments({
      tenantId: henkart._id,
      optedOut: true,
    })
    expect(bajas).toBe(0)
  })

  test.each([
    ['un precio que no existe', 'El plan Emprendedor sale $12.345 por mes.'],
    ['una prueba gratis', 'Tenés 14 días gratis para probarlo.'],
    ['nada', ''],
  ])('si el modelo contesta %s, responde con los planes vigentes', async (_caso, inventada) => {
    respuesta = inventada
    const result = await preguntar(henkart, '¿Cuánto sale?')

    for (const precio of precios) expect(result.reply).toContain(pesos(precio))
    expect(result.reply).not.toMatch(/12\.345|gratis|producto|talle/)
  })

  test('deriva a una persona a quien lo pide', async () => {
    const result = await preguntar(henkart, 'Quiero hablar con una persona')

    expect(result.handoffRequired).toBe(true)
    expect(result.actions).toEqual([expect.objectContaining({ type: 'request_human' })])
  })
})

describe('Henkart no se suscribe a sí misma', () => {
  const ponerEstado = async (tenant, cambios) => {
    await Tenant.collection.updateOne({ _id: tenant._id }, { $set: cambios })
    await invalidateTenantAiProfile(tenant._id)
  }

  afterEach(async () => {
    for (const tenant of [henkart, tienda]) {
      await ponerEstado(tenant, { subscriptionStatus: 'active', subscriptionPastDueAt: null })
    }
  })

  test.each(['cancelled', 'expired', 'paused', 'past_due', 'trialing'])(
    'con la suscripción en «%s» su asistente contesta y el de una tienda no',
    async subscriptionStatus => {
      const vencida = { subscriptionStatus, trialEndsAt: new Date('2026-01-01') }
      await ponerEstado(henkart, vencida)
      await ponerEstado(tienda, vencida)

      expect((await preguntar(henkart, '¿Qué es Henkart?')).reply).toBe(respuesta)
      expect(pedidos).toHaveLength(1)
      expect((await getAiBudgetSnapshot(henkart._id)).subscription.entitled).toBe(true)

      await preguntar(tienda, 'Hola, busco una zapatilla')
      expect(pedidos).toHaveLength(1)
      expect((await getAiBudgetSnapshot(tienda._id)).subscription.entitled).toBe(false)
    },
  )

  test('lo que gasta cuenta para el freno automático aunque figure cancelada', async () => {
    const antes = await getPlatformCommitment()
    await ponerEstado(henkart, { subscriptionStatus: 'cancelled' })
    expect((await getPlatformCommitment()).tenants).toBe(antes.tenants)

    await ponerEstado(tienda, { subscriptionStatus: 'cancelled' })
    expect((await getPlatformCommitment()).tenants).toBe(antes.tenants - 1)
  })
})

describe('el asistente de una tienda sigue igual', () => {
  test('vende productos y no habla de los planes de Henkart', async () => {
    respuesta = '¡Hola! ¿En qué te puedo ayudar?'
    await preguntar(tienda, 'Hola, busco una zapatilla')

    expect(instrucciones()).not.toContain('Henkart')
    expect(instrucciones()).toMatch(/cat[aá]logo/i)
  })

  test('«baja» sigue siendo dejar de recibir mensajes', async () => {
    const result = await preguntar(tienda, 'Quiero la baja')

    expect(result.intent).toBe('opt_out')
    expect(pedidos).toHaveLength(0)
  })
})

describe('el saludo y las preguntas del chat', () => {
  const publico = async hostname => {
    const { body } = await request(app).get(`/api/tenants/resolve?domains=${hostname}`)

    return body.data.aiAssistant
  }

  const entrar = async (tenant, hostname) => {
    const domain = `admin.${hostname}`
    const { token } = await createTestUser({ tenantId: tenant._id, role: 'admin' })
    const { csrfToken, csrfCookie } = await getCSRFToken(domain)
    const headers = authHeaders({ token, domain, csrfToken, csrfCookie })

    return {
      leer: async () => {
        const { body } = await request(app).get('/api/ai-agent/config').set(headers)
        return body.data.channels.webchat
      },
      guardar: async webchat => {
        const res = await request(app)
          .put('/api/ai-agent/config')
          .set(headers)
          .send({ channels: { webchat } })
        expect(res.status).toBe(200)
        return res.body.data.channels.webchat
      },
    }
  }

  test('sin tocar nada, los de una tienda hablan de compras y los de Henkart no', async () => {
    const deTienda = await publico('kiosco.test')
    expect(deTienda.enabled).toBe(true)
    expect(deTienda.greeting).toContain('asistente de la tienda')
    expect(deTienda.quickPrompts).toContain('Busco algo en oferta')

    const deHenkart = await publico(PLATFORM_HOST)
    expect(deHenkart.greeting).toContain('asistente de Henkart')
    expect(deHenkart.quickPrompts).toContain('¿Cuánto cuesta?')
    expect(JSON.stringify(deHenkart)).not.toMatch(/producto|oferta|comprar/i)
  })

  test('el comercio escribe los suyos, se ven en su chat y en ningún otro', async () => {
    const panel = await entrar(tienda, 'kiosco.test')
    const guardado = await panel.guardar({
      greeting: '  Bienvenida al kiosco ',
      quickPrompts: ['¿Abren hoy?', ' ', '¿Abren hoy?', 'a'.repeat(200), '3', '4', '5', '6', '7'],
    })

    expect(guardado.greeting).toBe('Bienvenida al kiosco')
    expect(guardado.quickPrompts).toEqual(['¿Abren hoy?', 'a'.repeat(80), '3', '4', '5', '6'])
    expect(await panel.leer()).toMatchObject(guardado)
    expect(await publico('kiosco.test')).toMatchObject(guardado)
    expect((await publico(PLATFORM_HOST)).greeting).toContain('asistente de Henkart')
  })

  test('si los borra, vuelven los originales', async () => {
    const panel = await entrar(tienda, 'kiosco.test')
    await panel.guardar({ greeting: 'Otro', quickPrompts: ['Otra'] })
    const guardado = await panel.guardar({ greeting: '', quickPrompts: [] })

    expect(guardado.greeting).toContain('asistente de la tienda')
    expect(guardado.quickPrompts).toHaveLength(4)
  })

  test('guardar otra cosa no los fija ni los pisa', async () => {
    const panel = await entrar(henkart, PLATFORM_HOST)

    // El panel manda siempre el formulario entero, con los originales ya escritos.
    await panel.guardar({ enabled: true, ...(await panel.leer()) })
    const agente = await AiAgent.collection.findOne({ tenantId: henkart._id })
    expect(agente.channels.webchat).toMatchObject({ greeting: '', quickPrompts: [] })

    await panel.guardar({ greeting: 'Hola, soy Henkart' })
    await panel.guardar({ enabled: true })
    expect((await panel.leer()).greeting).toBe('Hola, soy Henkart')
  })

  test('con el asistente apagado no se publica nada', async () => {
    await AiAgent.collection.updateOne({ tenantId: tienda._id }, { $set: { enabled: false } })
    expect(await publico('kiosco.test')).toEqual({ enabled: false })
    await AiAgent.collection.updateOne({ tenantId: tienda._id }, { $set: { enabled: true } })
  })
})

describe('el panel de Henkart', () => {
  // El panel esconde lo de vender según este dato.
  test.each([
    ['Henkart', () => henkart, PLATFORM_HOST, true],
    ['una tienda', () => tienda, 'kiosco.test', false],
  ])('sabe si la cuenta es la de la plataforma: %s', async (_caso, cuenta, hostname, esperado) => {
    const domain = `admin.${hostname}`
    const { token } = await createTestUser({ tenantId: cuenta()._id, role: 'admin' })
    const headers = authHeaders({ token, domain })

    const yo = await request(app).get('/api/user/me').set(headers)
    expect(yo.body.data.isPlatformTenant).toBe(esperado)

    const asistente = await request(app).get('/api/ai-agent/config').set(headers)
    expect(asistente.body.data.isPlatform).toBe(esperado)
  })

  // Las rutas del panel no pasan por el dominio: solo saben quién inició sesión.
  test('el asistente del panel es el mismo que el del sitio', async () => {
    const domain = `admin.${PLATFORM_HOST}`
    const { token } = await createTestUser({ tenantId: henkart._id, role: 'admin' })
    const { csrfToken, csrfCookie } = await getCSRFToken(domain)
    const headers = authHeaders({ token, domain, csrfToken, csrfCookie })
    await AiAgent.collection.updateOne(
      { tenantId: henkart._id },
      { $set: { 'channels.webchat.greeting': '', 'channels.webchat.quickPrompts': [] } },
    )

    const { body } = await request(app).get('/api/ai-agent/config').set(headers)
    expect(body.data.channels.webchat.greeting).toContain('asistente de Henkart')
    expect(body.data.channels.webchat.quickPrompts).toContain('¿Cuánto cuesta?')

    const prueba = await request(app)
      .post('/api/ai-agent/test-message')
      .set(headers)
      .send({ message: 'Hola, ¿qué ofrecen?' })
    expect(prueba.status).toBe(200)
    expect(instrucciones()).toContain('Sos el asistente de Henkart')

    // Y entrar al panel no le carga lo que trae el asistente de una tienda.
    await request(app).get('/api/ai-agent/leads/summary').set(headers)
    const reglas = AiCampaignRule.collection
    expect(await reglas.countDocuments({ tenantId: henkart._id })).toBe(0)
    expect(await reglas.countDocuments({ tenantId: tienda._id })).toBeGreaterThan(0)
  })
})

describe('los controles de Henkart', () => {
  test('por WhatsApp sí se puede pedir no recibir más mensajes', () => {
    for (const text of ['BAJA', 'stop.', 'por favor no me escribas más']) {
      expect(isPlatformOptOut({ channel: 'whatsapp', text })).toBe(true)
      expect(isPlatformOptOut({ channel: 'webchat', text })).toBe(false)
    }
    expect(isPlatformOptOut({ channel: 'whatsapp', text: 'quiero dar de baja mi plan' })).toBe(
      false,
    )
  })

  test('deja pasar los precios reales, escritos de cualquier forma', () => {
    const [chico, grande] = precios

    for (const responseText of [
      `Sale ${pesos(chico)} por mes.`,
      `Sale $ ${chico},00 por mes.`,
      `Son ${chico / 1000} mil pesos.`,
      `Por año son ${pesos(chico * 12)}.`,
      `El otro sale ${pesos(grande - chico)} más.`,
      '**Plan:** Emprendedor, con hasta 100 productos.',
      'Plan: Emprendedor',
      'Tenés 10 días corridos para arrepentirte.',
    ]) {
      expect(validatePlatformResponse({ responseText })).toMatchObject({ ok: true })
    }
  })
})
