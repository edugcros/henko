// El precio de los planes: uno solo, en pesos, y configurable.
//
// Vivía en cuatro lugares con tres copias del tipo de cambio: acá, en
// SubscriptionPage, en SubscriptionManagementPage y en CheckoutPage. El del
// panel decía 26,14 USD — el resultado congelado de dividir 40.000 pesos por el
// dólar del 24/08/2026. Cuatro copias de un número que cambia terminan mostrando
// cosas distintas, y no hay forma de saber cuál es la buena.
//
// Y ya no hay precio en dólares. Henkart cobra en pesos a través de una cuenta de
// Mercado Pago argentina, que además solo admite ARS en una suscripción. El
// dólar nunca fue el precio: era una traducción para mostrar, y guardar la
// traducción en vez del hecho es lo que hacía que el margen se corriera solo.

import { jest } from '@jest/globals'

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

jest.unstable_mockModule('../../config/logger.js', () => ({
  default: mockLogger,
}))

const mockOverride = jest.fn()
const mockSettingAt = jest.fn()
const mockBcraQuote = jest.fn()

jest.unstable_mockModule('../services/ai/aiExchangeRateService.js', () => ({
  getBcraUsdArsQuote: mockBcraQuote,
}))

jest.unstable_mockModule('../services/ai/platformAiSettingService.js', () => ({
  getPlatformAiOverride: mockOverride,
  getPlatformAiSettingAt: mockSettingAt,
  getPlanPriceFxRate: () => null,
  PLATFORM_AI_SETTINGS: {
    MONTHLY_TOKEN_BUDGET: 'monthlyTokenBudget',
    PER_TENANT_SHARE: 'perTenantShare',
    PLAN_PRICE_STARTER: 'planPriceStarterArs',
    PLAN_PRICE_PRO: 'planPriceProArs',
    // Faltaba, y por eso el camino del panel para el tipo de cambio no se
    // ejercitaba: PLATFORM_AI_SETTINGS.USD_ARS_RATE quedaba undefined, el mock
    // devolvía null para esa clave y la prueba caía siempre en la variable de
    // entorno sin que nada lo delatara.
    USD_ARS_RATE: 'usdArsRate',
  },
}))

const {
  getPlanMonthlyPriceArs,
  getPlanPriceSource,
  getPlanCatalog,
  getUsdToArsRate,
  getUsdToArsQuote,
} = await import('../services/ai/aiPlanPolicy.js')

const CLAVES = ['PLAN_PRICE_ARS_STARTER', 'PLAN_PRICE_ARS_PRO', 'USD_ARS_RATE']

beforeEach(() => {
  jest.clearAllMocks()
  mockOverride.mockReturnValue(null)
  mockSettingAt.mockResolvedValue(null)
  mockBcraQuote.mockResolvedValue(null)
  for (const clave of CLAVES) delete process.env[clave]
})

afterAll(() => {
  for (const clave of CLAVES) delete process.env[clave]
})

describe('precio de plan · en pesos y sin conversión', () => {
  test('sin configurar, un plan vendible NO tiene precio', () => {
    // Tenían 40.000 y 151.470 escritos en el código. Un número puesto ahí meses
    // atrás y que después alguien cobra de verdad es lo que este trabajo vino a
    // sacar: el precio es una decisión del dueño y su lugar es el panel.
    expect(getPlanMonthlyPriceArs('starter')).toBeNull()
    expect(getPlanMonthlyPriceArs('pro')).toBeNull()
  })

  test('un plan sin precio no se puede vender', async () => {
    // Es la consecuencia que hace seguro no tener default: en vez de cobrar un
    // número que nadie eligió, no se cobra nada.
    const { buildMercadoPagoSubscriptionData } =
      await import('../services/subscriptionPaymentService.js')

    expect(() =>
      buildMercadoPagoSubscriptionData({
        plan: 'starter',
        tenantId: '64b7f0000000000000000001',
        userId: '64b7f0000000000000000009',
        email: 'duenio@comercio.com',
        token: 'tok',
      }),
    ).toThrow('SUBSCRIPTION_PLAN_INVALID')
  })

  test('no existe ninguna función que devuelva un precio en dólares', async () => {
    const policy = await import('../services/ai/aiPlanPolicy.js')

    expect(policy.getPlanMonthlyPriceUsd).toBeUndefined()
  })

  test('mover el tipo de cambio NO mueve ningún precio', async () => {
    // Era el comportamiento anterior y el origen del problema: el precio se
    // derivaba del dólar, así que cambiaba solo.
    process.env.PLAN_PRICE_ARS_STARTER = '40000'
    const antes = getPlanMonthlyPriceArs('starter')

    process.env.USD_ARS_RATE = '3000'

    expect(getPlanMonthlyPriceArs('starter')).toBe(antes)
  })
})

describe('precio de plan · quién manda', () => {
  test('el panel gana sobre todo lo demás', () => {
    process.env.PLAN_PRICE_ARS_STARTER = '45000'
    mockOverride.mockImplementation(setting => (setting === 'planPriceStarterArs' ? 52000 : null))

    expect(getPlanMonthlyPriceArs('starter')).toBe(52000)
    expect(getPlanPriceSource('starter')).toBe('panel')
  })

  test('sin panel, manda la variable de entorno', () => {
    process.env.PLAN_PRICE_ARS_STARTER = '45000'

    expect(getPlanMonthlyPriceArs('starter')).toBe(45000)
    expect(getPlanPriceSource('starter')).toBe('env')
  })

  test("sin nada configurado, el origen lo dice: 'unset'", () => {
    // Distinguir "nadie lo configuró todavía" de "quedó el valor por defecto"
    // importa: el primero es un plan que no se puede vender y hay que decirlo.
    expect(getPlanPriceSource('starter')).toBe('unset')
  })

  test('un plan que no existe se cotiza como el más chico, no como gratis', () => {
    // El catálogo quedó en starter y pro. Antes 'free' devolvía 0 y
    // 'enterprise' null; hoy cualquier valor ajeno normaliza al plan más chico,
    // que es lo contrario de regalar: quien reciba un plan del exterior tiene
    // que validarlo CRUDO contra AI_PLANS antes de llegar acá.
    process.env.PLAN_PRICE_ARS_STARTER = '40000'

    expect(getPlanMonthlyPriceArs('free')).toBe(40000)
    expect(getPlanMonthlyPriceArs('enterprise')).toBe(40000)
    expect(getPlanPriceSource('cualquier-cosa')).toBe('env')
  })

  test('un override de cero se respeta: un plan puede volverse gratis', () => {
    // Con `|| null` en vez de una comprobación explícita, un 0 caería al default
    // y el plan seguiría cobrando.
    mockOverride.mockImplementation(setting => (setting === 'planPriceProArs' ? 0 : null))

    expect(getPlanMonthlyPriceArs('pro')).toBe(0)
  })
})

describe('catálogo de planes', () => {
  test('trae los dos planes, en pesos, con su procedencia', () => {
    const catalogo = getPlanCatalog()

    expect(catalogo.map(p => p.plan)).toEqual(['starter', 'pro'])
    expect(catalogo.every(p => p.currency === 'ARS')).toBe(true)
    expect(catalogo.find(p => p.plan === 'starter').monthlyPriceArs).toBeNull()
  })

  test('es lo que consume el panel, así que refleja el override', () => {
    mockOverride.mockImplementation(setting => (setting === 'planPriceStarterArs' ? 52000 : null))

    const starter = getPlanCatalog().find(p => p.plan === 'starter')

    expect(starter.monthlyPriceArs).toBe(52000)
    expect(starter.source).toBe('panel')
  })
})

describe('tipo de cambio · solo para costos', () => {
  test('existe, porque los costos sí llegan en dólares', () => {
    // Google, Replicate, SendGrid y Meta facturan en USD. El reporte de margen
    // resta costos a ingresos y necesita una sola unidad.
    expect(getUsdToArsRate()).toBe(1530)
  })

  test('se puede corregir por entorno', () => {
    process.env.USD_ARS_RATE = '1800'

    expect(getUsdToArsRate()).toBe(1800)
  })
})

// El tipo de cambio: el único número que cruza las dos monedas del negocio.
//
// Los planes se cobran en pesos y los proveedores de IA facturan en dólares,
// así que el margen —ingreso menos costo— es el único cálculo donde el cruce es
// inevitable. Vivía SOLO en USD_ARS_RATE, o sea que corregirlo exigía un
// deploy, y mientras nadie lo hacía el margen de todos los comercios se
// calculaba con un dólar viejo. Mal medido siempre para el mismo lado: el peso
// se devalúa, el costo real en pesos sube, y el margen se informa como si no.
describe('tipo de cambio · configurable sin deploy', () => {
  test('el panel le gana a la variable de entorno', () => {
    process.env.USD_ARS_RATE = '1200'
    mockOverride.mockImplementation(clave => (clave === 'usdArsRate' ? 1650 : null))

    expect(getUsdToArsRate()).toBe(1650)
  })

  test('sin valor en el panel manda la variable de entorno', () => {
    process.env.USD_ARS_RATE = '1200'

    expect(getUsdToArsRate()).toBe(1200)
  })

  test('sin panel ni variable queda el default', () => {
    expect(getUsdToArsRate()).toBe(1530)
  })

  test('un cero en el panel no puede apagar la conversión', () => {
    // A diferencia del precio de un plan, donde cero es una decisión válida
    // (un plan puede ser gratis), un dólar en cero convertiría cualquier costo
    // en cero pesos y haría que TODOS los comercios parezcan rentables. Si el
    // valor guardado fuera cero, se lo ignora en lugar de propagarlo.
    process.env.USD_ARS_RATE = '1200'
    mockOverride.mockImplementation(clave => (clave === 'usdArsRate' ? 0 : null))

    expect(getUsdToArsRate()).toBe(1200)
  })

  test('una variable USD_ARS_RATE igual a cero no se transforma en ARS 1', () => {
    process.env.USD_ARS_RATE = '0'

    expect(getUsdToArsRate()).toBe(1530)
  })

  test('un negativo tampoco', () => {
    mockOverride.mockImplementation(clave => (clave === 'usdArsRate' ? -500 : null))

    expect(getUsdToArsRate()).toBe(1530)
  })

  test('la cotización informa el override y su fecha histórica', async () => {
    const createdAt = new Date('2026-10-15T12:00:00.000Z')
    mockSettingAt.mockResolvedValue({
      setting: 'usdArsRate',
      value: 1775,
      changedByEmail: 'finanzas@henko.test',
      reason: 'Cierre mensual',
      createdAt,
    })

    const quote = await getUsdToArsQuote({ asOf: new Date('2026-10-31T23:59:59.999Z') })

    expect(quote).toEqual({
      rate: 1775,
      baseCurrency: 'USD',
      quoteCurrency: 'ARS',
      source: 'platform_setting',
      sourceUrl: null,
      rateType: 'manual',
      capturedAt: createdAt,
      changedBy: 'finanzas@henko.test',
      reason: 'Cierre mensual',
      historical: true,
      verified: false,
    })
    expect(mockSettingAt).toHaveBeenCalledWith(
      'usdArsRate',
      new Date('2026-10-31T23:59:59.999Z'),
    )
  })

  test('el origen por entorno queda marcado como no versionado', async () => {
    process.env.USD_ARS_RATE = '1800'

    const quote = await getUsdToArsQuote()

    expect(quote.rate).toBe(1800)
    expect(quote.source).toBe('environment')
    expect(quote.verified).toBe(false)
    expect(quote.historical).toBe(false)
  })

  test('usa BCRA REF como fuente automática cuando no hay override manual ni env', async () => {
    mockBcraQuote.mockResolvedValue({
      rate: 1515.8766,
      baseCurrency: 'USD',
      quoteCurrency: 'ARS',
      source: 'bcra_api',
      sourceCode: 'REF',
      sourceUrl: 'https://api.bcra.gob.ar/estadisticascambiarias/v1.0/Cotizaciones/REF',
      rateType: 'comunicacion_a_3500_reference',
      effectiveDate: '2026-10-30',
      capturedAt: new Date('2026-10-31T00:01:00.000Z'),
      changedBy: null,
      reason: 'Tipo de cambio de referencia BCRA, Comunicación A 3500 (mayorista).',
      historical: true,
      verified: true,
    })

    const quote = await getUsdToArsQuote({ asOf: new Date('2026-10-31T23:59:59.999Z') })

    expect(quote.source).toBe('bcra_api')
    expect(quote.sourceCode).toBe('REF')
    expect(quote.rate).toBe(1515.8766)
    expect(quote.rateType).toBe('comunicacion_a_3500_reference')
    expect(quote.effectiveDate).toBe('2026-10-30')
    expect(quote.verified).toBe(true)
    expect(mockBcraQuote).toHaveBeenCalledWith({
      asOf: new Date('2026-10-31T23:59:59.999Z'),
    })
  })

  test('el fallback legado se identifica como no verificado', async () => {
    const quote = await getUsdToArsQuote()

    expect(quote.rate).toBe(1530)
    expect(quote.source).toBe('legacy_fallback')
    expect(quote.verified).toBe(false)
  })
})
