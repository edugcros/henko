// Margen de Henkart por comercio (PlatformMarginPage).
//
// Pantalla del dueño de la plataforma: dice si el mes da ganancia o pérdida, con qué comercios
// se pierde y por qué. Lo que se fija acá es lo que le cuenta al dueño:
//
//   - qué muestra cada estado (carga, sin acceso, error, sin datos);
//   - el resultado del mes y el recorrido de la plata que lo explica;
//   - que cada comercio quede en su categoría: el que pierde, el que no pagó, la cuenta interna;
//   - que un precio o un porcentaje que no existen no se lean como cero.

import React from 'react'
import { jest } from '@jest/globals'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockGetReport = jest.fn()
const mockUpdateFixedCost = jest.fn()
const mockUpdateRevenueAssumption = jest.fn()

jest.unstable_mockModule('../services/platformService', () => ({
  getPlatformMarginReport: mockGetReport,
  updateFixedCost: mockUpdateFixedCost,
  updateRevenueAssumption: mockUpdateRevenueAssumption,
}))

const {
  default: PlatformMarginPage,
  formatArs,
  formatPercent,
  formatPeriod,
  buildPeriodOptions,
  classifyTenant,
  CATEGORY,
} = await import('./PlatformMarginPage.jsx')

const INFORME = {
  period: '2026-10',
  tenants: [
    {
      tenantId: 't1',
      name: 'Kiosco Lucía',
      plan: 'starter',
      subscriptionStatus: 'active',
      status: 'active',
      planPriceArs: 15000,
      chargedPriceArs: 15000,
      recognizedPlanRevenueArs: 15000,
      revenueBasis: 'verified_paid_subscription',
      billingExempt: false,
      taxesAndFeesArs: 3803,
      netPlanRevenueArs: 11197,
      aiCostArs: 2500.5,
      communicationsCostArs: 300,
      contributionMarginArs: 8396.5,
      estimatedMarginArs: 8396.5,
      marginPercent: 56,
      unprofitable: false,
    },
    {
      tenantId: 't2',
      name: 'Moto Repuestos Sur',
      plan: 'pro',
      subscriptionStatus: 'active',
      status: 'suspended',
      planPriceArs: 17000,
      // Se suscribió antes del aumento: paga su cuota, no el catálogo de hoy.
      chargedPriceArs: 14000,
      recognizedPlanRevenueArs: 14000,
      revenueBasis: 'verified_paid_subscription',
      billingExempt: false,
      taxesAndFeesArs: 0,
      netPlanRevenueArs: 14000,
      aiCostArs: 20000,
      communicationsCostArs: 1000,
      contributionMarginArs: -7000,
      estimatedMarginArs: -7000,
      marginPercent: -50,
      unprofitable: true,
    },
    {
      tenantId: 't3',
      name: 'Distribuidora Norte',
      plan: 'enterprise',
      status: 'active',
      planPriceArs: null,
      chargedPriceArs: null,
      recognizedPlanRevenueArs: 0,
      revenueBasis: 'no_verified_payment',
      billingExempt: false,
      taxesAndFeesArs: 0,
      netPlanRevenueArs: 0,
      aiCostArs: 100,
      communicationsCostArs: 0,
      contributionMarginArs: -100,
      estimatedMarginArs: null,
      marginPercent: null,
      unprofitable: false,
    },
    {
      tenantId: 't4',
      name: 'Tienda Propia',
      plan: 'pro',
      status: 'active',
      planPriceArs: 65000,
      chargedPriceArs: 65000,
      recognizedPlanRevenueArs: 0,
      revenueBasis: 'no_verified_payment',
      billingExempt: true,
      taxesAndFeesArs: 0,
      netPlanRevenueArs: 0,
      aiCostArs: 2048,
      communicationsCostArs: 2,
      contributionMarginArs: -2050,
      estimatedMarginArs: -2050,
      marginPercent: null,
      unprofitable: true,
    },
    {
      tenantId: 't5',
      name: 'Prueba Sin Pago',
      plan: 'starter',
      status: 'active',
      planPriceArs: 50000,
      chargedPriceArs: 50000,
      recognizedPlanRevenueArs: 0,
      revenueBasis: 'no_verified_payment',
      billingExempt: false,
      taxesAndFeesArs: 0,
      netPlanRevenueArs: 0,
      aiCostArs: 17,
      communicationsCostArs: 0,
      contributionMarginArs: -17,
      estimatedMarginArs: -17,
      marginPercent: null,
      unprofitable: true,
    },
  ],
  totals: {
    tenantCount: 5,
    totalPlanRevenueArs: 29000,
    totalNetPlanRevenueArs: 25197,
    totalTaxesAndFeesArs: 3803,
    totalAiCostArs: 22600.5,
    totalCommunicationsCostArs: 1300,
    infraCostArs: 5000,
    storageCostArs: 1000,
    totalSharedFixedCostsArs: 6000,
    totalContributionMarginArs: 1296.5,
    totalEstimatedMarginArs: -4703.5,
    unprofitableCount: 1,
    unprofitableLossArs: -7000,
    unpricedTenantCount: 1,
    unpricedTenantCostArs: 100,
    customPricingCount: 1,
    unallocatedHistoricalCostsArs: 0,
    unallocatedSharedFixedCostsArs: 0,
    salesTaxRate: 0.21,
    paymentFeeRate: 0.08,
    aiRevenueShare: 0.65,
    usdToArsRate: 1250,
    usdToArsRateVerified: true,
    byPlan: {
      starter: {
        tenantCount: 1,
        revenueRecognizedSubscriptionCount: 1,
        grossPlanRevenueArs: 15000,
        averageGrossRevenuePerRevenueRecognizedSubscriptionArs: 15000,
        averageAiCostPerRevenueRecognizedSubscriptionArs: 2500.5,
        contributionMarginPercent: 56,
        operatingResultPercent: 38.2,
        netPlanRevenueArs: 11197,
        aiCostArs: 2500.5,
        communicationsCostArs: 300,
        contributionMarginArs: 8396.5,
        sharedFixedCostAllocationArs: 2667,
        operatingResultArs: 5729.5,
        averageContributionMarginPerRevenueRecognizedSubscriptionArs: 8396.5,
      },
      pro: {
        tenantCount: 1,
        revenueRecognizedSubscriptionCount: 1,
        grossPlanRevenueArs: 14000,
        averageGrossRevenuePerRevenueRecognizedSubscriptionArs: 14000,
        averageAiCostPerRevenueRecognizedSubscriptionArs: 20000,
        contributionMarginPercent: -50,
        operatingResultPercent: -73.8,
        netPlanRevenueArs: 14000,
        aiCostArs: 20000,
        communicationsCostArs: 1000,
        contributionMarginArs: -7000,
        sharedFixedCostAllocationArs: 3333,
        operatingResultArs: -10333,
        averageContributionMarginPerRevenueRecognizedSubscriptionArs: -7000,
      },
      enterprise: {
        tenantCount: 1,
        revenueRecognizedSubscriptionCount: 0,
        grossPlanRevenueArs: 0,
        netPlanRevenueArs: 0,
        aiCostArs: 100,
        communicationsCostArs: 0,
        contributionMarginArs: -100,
        sharedFixedCostAllocationArs: 0,
        operatingResultArs: -100,
        averageContributionMarginPerRevenueRecognizedSubscriptionArs: null,
      },
    },
  },
  lifecycle: {
    newTenantsInPeriod: 2,
    activeTenantsCount: 2,
    suspendedTenantsCount: 1,
    deletedInPeriodApprox: 0,
    activeSubscriptionCount: 2,
  },
  notes: ['El margen por comercio no incluye infraestructura.', 'El costo de IA sale del libro.'],
}

// Un mes del selector distinto del que muestra el informe. Elegir "la segunda opción" dependía
// del reloj: desde el 1/11/2026 la segunda opción ES 2026-10, el mes ya elegido.
const OTRO_MES = buildPeriodOptions().find(option => option.value !== INFORME.period)

const elegirOtroMes = async () => {
  await userEvent.click(screen.getByRole('combobox', { name: /período/i }))
  await userEvent.click(await screen.findByRole('option', { name: OTRO_MES.label }))
}

const montar = async (informe = INFORME) => {
  mockGetReport.mockResolvedValue(informe)

  render(<PlatformMarginPage />)

  await screen.findByRole('heading', { level: 1, name: 'Rentabilidad de Henkart por comercio' })
}

const seccion = nombre => within(screen.getByRole('region', { name: nombre }))

const fila = nombre => {
  const celda = seccion('Por comercio').getByText(nombre)
  return within(celda.closest('tr') || celda.closest('article'))
}

const renglon = nombre =>
  within(
    within(screen.getByRole('list', { name: 'Recorrido de la plata' }))
      .getByText(nombre)
      .closest('li'),
  )

beforeEach(() => {
  jest.clearAllMocks()
})

describe('Margen · estados de la pantalla', () => {
  test('mientras carga muestra un indicador y no el reporte', () => {
    mockGetReport.mockReturnValue(new Promise(() => {}))

    render(<PlatformMarginPage />)

    expect(screen.getByRole('progressbar')).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
  })

  test('pide el reporte una vez, del período actual', async () => {
    await montar()

    expect(mockGetReport).toHaveBeenCalledTimes(1)
    expect(mockGetReport).toHaveBeenCalledWith()
  })

  test('un 403 dice que no hay acceso, sin mostrar un error técnico', async () => {
    mockGetReport.mockRejectedValue({ response: { status: 403 } })

    render(<PlatformMarginPage />)

    expect(await screen.findByText('No tenés acceso a este reporte.')).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })

  test('otro error muestra el mensaje del servidor', async () => {
    mockGetReport.mockRejectedValue({
      response: { status: 500, data: { message: 'La base no responde' } },
    })

    render(<PlatformMarginPage />)

    expect(await screen.findByText('La base no responde')).toBeTruthy()
  })

  test('un error sin mensaje muestra uno genérico', async () => {
    mockGetReport.mockRejectedValue(new Error('boom'))

    render(<PlatformMarginPage />)

    expect(await screen.findByText('No se pudo cargar el reporte de margen.')).toBeTruthy()
  })

  test('si falla, se puede reintentar', async () => {
    mockGetReport.mockRejectedValueOnce(new Error('boom'))

    render(<PlatformMarginPage />)

    await userEvent.click(await screen.findByRole('button', { name: /reintentar/i }))

    mockGetReport.mockResolvedValue(INFORME)
    await waitFor(() => expect(mockGetReport).toHaveBeenCalledTimes(2))
  })

  test('sin comercios avisa que no hay datos del período', async () => {
    await montar({ ...INFORME, tenants: [], totals: { tenantCount: 0 }, lifecycle: {} })

    expect(screen.getByText('Sin datos para este período.')).toBeTruthy()
  })
})

describe('Margen · el resultado del mes', () => {
  test('dice si Henkart gana o pierde, con el monto sin doble negativo', async () => {
    await montar()

    expect(screen.getByRole('heading', { name: 'En octubre de 2026 Henkart pierde' })).toBeTruthy()
    expect(screen.getByTestId('resultado-del-mes').textContent).toMatch(/4\.704(?!,)/)
    expect(screen.getByTestId('resultado-del-mes').textContent).not.toMatch(/-/)
  })

  test('un mes con ganancia lo dice en verde', async () => {
    await montar({ ...INFORME, totals: { ...INFORME.totals, totalEstimatedMarginArs: 2500 } })

    expect(screen.getByRole('heading', { name: 'En octubre de 2026 Henkart gana' })).toBeTruthy()
    expect(getComputedStyle(screen.getByTestId('resultado-del-mes')).color).toBe('rgb(6, 118, 71)')
  })

  test('el recorrido de la plata va de lo cobrado al resultado y cierra', async () => {
    await montar()

    expect(renglon('Cobrado a los comercios').getByText(/29\.000(?!,)/)).toBeTruthy()
    expect(renglon('IVA y comisión de Mercado Pago').getByText(/− .*3\.803(?!,)/)).toBeTruthy()
    expect(
      renglon('IVA y comisión de Mercado Pago').getByText(/IVA de 21% incluido y 8% de comisión/),
    ).toBeTruthy()
    // El ingreso neto tiene renglón propio: es la base del tope de IA y de cada barra.
    expect(renglon('Ingreso neto').getByText(/25\.197(?!,)/)).toBeTruthy()
    expect(renglon('Inteligencia artificial').getByText(/− .*22\.601(?!,)/)).toBeTruthy()
    // 22.600,5 sobre 25.197, y el tope escrito como número: sin eso no se lee.
    expect(
      renglon('Inteligencia artificial').getByText(/89,7% del ingreso neto; el tope es 65%/),
    ).toBeTruthy()
    expect(renglon('Correos').getByText(/− .*1\.300(?!,)/)).toBeTruthy()
    // La ganancia = resultado + fijos: -4.703,5 + 6.000, a pesos enteros.
    expect(renglon('Ganancia de los comercios').getByText(/1\.297(?!,)/)).toBeTruthy()
    expect(screen.queryByText('Dejan los comercios')).toBeNull()
    expect(
      renglon('Servidores, base de datos e imágenes').getByText(/− .*6\.000(?!,)/),
    ).toBeTruthy()
    expect(
      renglon('Servidores, base de datos e imágenes').getByText(/no la factura real/),
    ).toBeTruthy()
    expect(renglon('Resultado del mes').getByText(/4\.704(?!,)/)).toBeTruthy()
  })

  test('dice cuánto del costo es de comercios dados de baja', async () => {
    await montar({
      ...INFORME,
      totals: {
        ...INFORME.totals,
        deletedTenantsAiCostArs: 1400,
        deletedTenantsCommunicationsCostArs: 25,
      },
    })

    expect(
      renglon('Inteligencia artificial').getByText(/Incluye .*1\.400 de comercios dados de baja/),
    ).toBeTruthy()
    expect(renglon('Correos').getByText(/Incluye .*\s25 de comercios dados de baja/)).toBeTruthy()
  })

  test('sin bajas no agrega nada al recorrido ni a los planes', async () => {
    await montar()

    expect(screen.queryByText(/dados de baja/)).toBeNull()
  })

  test('los costos que no son de ningún plan se dicen junto a los planes', async () => {
    await montar({
      ...INFORME,
      totals: { ...INFORME.totals, unallocatedHistoricalCostsArs: 1425 },
    })

    expect(seccion('Rentabilidad por plan').getByText(/dados de baja \(.*1\.425\)/)).toBeTruthy()
  })

  test('advierte si existen comercios con costos pero sin precio cobrable', async () => {
    await montar()

    expect(screen.getByText(/Hay 1 comercio sin precio cobrable en este período/)).toBeTruthy()
    expect(screen.getByText(/\s100 de costos variables/)).toBeTruthy()
  })

  test('las señales separan al que pierde, al que no pagó y a la cuenta interna', async () => {
    await montar()

    const senales = within(screen.getByRole('list', { name: 'Señales del mes' }))

    expect(senales.getByText('1 comercio que paga cuesta más de lo que deja')).toBeTruthy()
    expect(senales.getByText(/1 comercio usa la IA sin un cobro confirmado/)).toBeTruthy()
    expect(senales.getByText(/Las cuentas internas costaron .*2\.050(?!,)/)).toBeTruthy()
  })

  test('si ningún comercio que paga pierde plata, lo dice', async () => {
    const tenants = INFORME.tenants.filter(tenant => tenant.tenantId !== 't2')
    await montar({ ...INFORME, tenants })

    expect(
      screen.getByText('Ningún comercio que paga le hace perder plata a Henkart.'),
    ).toBeTruthy()
  })

  test('el tipo de cambio usado se dice junto al período', async () => {
    await montar()

    expect(screen.getByText(/Período: Octubre de 2026/)).toBeTruthy()
    expect(screen.getByText(/pasados a pesos a .*1\.250,00 por dólar/)).toBeTruthy()
  })

  test('el mes en curso avisa que la IA va sumando', async () => {
    await montar({ ...INFORME, period: buildPeriodOptions()[0].value })

    expect(screen.getByText(/Mes en curso/)).toBeTruthy()
  })

  test('un mes cerrado no lleva ese aviso', async () => {
    await montar()

    expect(screen.queryByText(/Mes en curso/)).toBeNull()
  })
})

describe('Margen · por comercio', () => {
  test('cada comercio con su cobro, lo que queda, el costo y el resultado', async () => {
    await montar()

    const lucia = fila('Kiosco Lucía')

    expect(lucia.getByText('Emprendedor')).toBeTruthy()
    expect(lucia.getByText('Activo')).toBeTruthy()
    expect(lucia.getByText('Gana')).toBeTruthy()
    expect(lucia.getByText(/15\.000(?!,)/)).toBeTruthy()
    expect(lucia.getByText(/11\.197(?!,)/)).toBeTruthy()
    expect(lucia.getByText(/IVA y comisión: .*3\.803(?!,)/)).toBeTruthy()
    expect(lucia.getByText(/2\.801(?!,)/)).toBeTruthy()
    expect(lucia.getByText(/IA .*2\.501, correos .*300$/)).toBeTruthy()
    expect(lucia.getByText(/8\.397(?!,)/)).toBeTruthy()
    expect(lucia.getByText('56% de lo cobrado')).toBeTruthy()
  })

  test('los encabezados de la tabla usan los mismos nombres que el recorrido', async () => {
    await montar()

    // El texto visible: el tooltip le pone su explicación como nombre accesible.
    const encabezados = seccion('Por comercio')
      .getAllByRole('columnheader')
      .map(celda => celda.textContent)

    expect(encabezados).toEqual([
      'Comercio',
      'Cobrado',
      'Ingreso neto',
      'IA y correos',
      'Ganancia',
      'Costos sobre el ingreso neto',
    ])
  })

  test('la barra dice qué parte del ingreso neto se lleva el costo', async () => {
    await montar()

    // 2.800,5 de costo sobre 11.197 de neto.
    expect(fila('Kiosco Lucía').getByText('25% del ingreso neto')).toBeTruthy()
    // El tope va con su número: «la línea negra» sola no decía dónde estaba.
    expect(fila('Kiosco Lucía').getByText('IA: 22,3% · tope 65%')).toBeTruthy()
    expect(
      fila('Kiosco Lucía').getByRole('img', {
        name: /IA y correos se llevan el 25% del ingreso neto.*Tope de IA: 65%/,
      }),
    ).toBeTruthy()
    // 21.000 sobre 14.000: cuesta más de lo que paga.
    expect(fila('Moto Repuestos Sur').getByText('150% del ingreso neto')).toBeTruthy()
  })

  test('el tope se compara solo con la IA, no con los correos', async () => {
    // Pocos pesos de IA y muchos de correos: la suma pasa el 65%, la IA no. Comparar la
    // suma lo marcaba como pasado del tope de IA y empujaba a acotarle la IA sin motivo.
    const correos = {
      ...INFORME.tenants[0],
      tenantId: 't9',
      name: 'Muchos Correos',
      netPlanRevenueArs: 10000,
      aiCostArs: 1000,
      communicationsCostArs: 6000,
      estimatedMarginArs: 3000,
      marginPercent: 20,
    }
    await montar({ ...INFORME, tenants: [correos] })

    const total = fila('Muchos Correos').getByText('70% del ingreso neto')

    expect(fila('Muchos Correos').getByText('IA: 10% · tope 65%')).toBeTruthy()
    expect(
      fila('Muchos Correos').getByRole('img', { name: /se llevan el 70% .*; la IA, el 10%/ }),
    ).toBeTruthy()
    // Gris y no naranja: no pasó el tope de la IA.
    expect(getComputedStyle(total).color).toBe('rgb(85, 97, 138)')
  })

  test('la IA sola sobre el tope sí se marca', async () => {
    const mucha = {
      ...INFORME.tenants[0],
      tenantId: 't8',
      name: 'Mucha IA',
      netPlanRevenueArs: 10000,
      aiCostArs: 7000,
      communicationsCostArs: 0,
      estimatedMarginArs: 3000,
      marginPercent: 20,
    }
    await montar({ ...INFORME, tenants: [mucha] })

    const total = fila('Mucha IA').getByText('70% del ingreso neto')

    // Sin correos no hay un segundo porcentaje que repetir: queda solo el tope.
    expect(fila('Mucha IA').queryByText(/^IA: \d+(,\d)?%/)).toBeNull()
    expect(fila('Mucha IA').getByText('Tope de IA: 65%')).toBeTruthy()
    expect(getComputedStyle(total).color).toBe('rgb(181, 71, 8)')
  })

  test('la cuota es la cobrada, no el catálogo de hoy', async () => {
    await montar()

    const moto = fila('Moto Repuestos Sur')

    expect(moto.getAllByText(/14\.000(?!,)/).length).toBeGreaterThan(0)
    expect(moto.queryByText(/17\.000/)).toBeNull()
  })

  test('el que pierde plata tiene su resultado negativo en negrita y rojo', async () => {
    await montar()

    const moto = fila('Moto Repuestos Sur')
    const resultado = moto.getByText(/-\s?\$?\s?7\.000(?!,)|\$\s?-7\.000(?!,)/)

    expect(moto.getByText('Pierde plata')).toBeTruthy()
    expect(moto.getByText('Suspendido')).toBeTruthy()
    expect(moto.getByText('-50% de lo cobrado')).toBeTruthy()
    expect(getComputedStyle(resultado).fontWeight).toBe('800')
    expect(getComputedStyle(resultado).color).toBe('rgb(180, 35, 24)')
  })

  test('la cuenta interna no figura como un cliente que pierde plata', async () => {
    await montar()

    const propia = fila('Tienda Propia')

    expect(propia.getByText('Cuenta interna')).toBeTruthy()
    expect(propia.getByText('costo interno')).toBeTruthy()
    expect(propia.queryByText('Pierde plata')).toBeNull()
    expect(propia.getByText(/cuota .*65\.000(?!,)/)).toBeTruthy()
  })

  test('el que no tiene un cobro confirmado se marca así, con la cuota que debería pagar', async () => {
    await montar()

    const prueba = fila('Prueba Sin Pago')

    expect(prueba.getByText('Sin cobro confirmado')).toBeTruthy()
    expect(prueba.getByText('sin cobro')).toBeTruthy()
    expect(prueba.getByText(/cuota .*50\.000(?!,)/)).toBeTruthy()
    expect(prueba.getByText('Sin ingreso para comparar')).toBeTruthy()
  })

  test('un plan sin precio no inventa un porcentaje', async () => {
    await montar()

    const norte = fila('Distribuidora Norte')

    expect(norte.getByText('Sin precio cargado')).toBeTruthy()
    expect(norte.getByText('Sin precio')).toBeTruthy()
    expect(norte.getAllByText('—')).toHaveLength(2)
    expect(norte.queryByText('0%')).toBeNull()
  })

  test('un plan que ya no existe se muestra con su nombre y no como «desconocido»', async () => {
    await montar()

    expect(fila('Distribuidora Norte').getByText('Enterprise')).toBeTruthy()
  })

  test('van de peor a mejor resultado', async () => {
    await montar()

    const nombres = within(screen.getByRole('table'))
      .getAllByRole('row')
      .slice(1)
      .map(row => row.querySelector('td')?.querySelector('p')?.textContent)

    expect(nombres).toEqual([
      'Moto Repuestos Sur',
      'Tienda Propia',
      'Distribuidora Norte',
      'Prueba Sin Pago',
      'Kiosco Lucía',
    ])
  })

  test('los filtros dejan solo una categoría, y se vuelve a todos', async () => {
    await montar()

    await userEvent.click(screen.getByRole('button', { name: 'Pierden plata (1)' }))

    const tabla = seccion('Por comercio')
    expect(tabla.getByText('Moto Repuestos Sur')).toBeTruthy()
    expect(tabla.queryByText('Kiosco Lucía')).toBeNull()
    expect(tabla.queryByText('Tienda Propia')).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Pierden plata (1)' }).getAttribute('aria-pressed'),
    ).toBe('true')

    await userEvent.click(screen.getByRole('button', { name: 'Cuentas internas (1)' }))
    expect(tabla.getByText('Tienda Propia')).toBeTruthy()
    expect(tabla.queryByText('Moto Repuestos Sur')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Todos (5)' }))
    expect(tabla.getByText('Kiosco Lucía')).toBeTruthy()
  })

  test('una categoría vacía no ofrece filtro', async () => {
    await montar({ ...INFORME, tenants: [INFORME.tenants[0]] })

    expect(screen.getByRole('button', { name: 'Ganan (1)' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Pierden plata/ })).toBeNull()
  })
})

describe('Margen · por plan, ciclo de vida y cómo se calcula', () => {
  test('cada plan dice lo que deja y su resultado', async () => {
    await montar()

    const plan = nombre => within(screen.getByRole('article', { name: `Plan ${nombre}` }))

    expect(plan('Emprendedor').getAllByText(/8\.397(?!,)/).length).toBeGreaterThan(0)
    expect(plan('Emprendedor').getByText(/5\.730(?!,)/)).toBeTruthy()
    // Cada porcentaje en su línea y con su base: antes iban pegados al monto y sin decir
    // de qué eran («-$ 171-171%»).
    expect(plan('Emprendedor').getByText('Cobrado')).toBeTruthy()
    expect(plan('Emprendedor').getByText('Ganancia antes de fijos')).toBeTruthy()
    expect(plan('Emprendedor').getByText('56% de lo cobrado')).toBeTruthy()
    expect(plan('Emprendedor').getByText('38,2% de lo cobrado')).toBeTruthy()
    expect(plan('Profesional').getByText('-73,8% de lo cobrado')).toBeTruthy()
    expect(plan('Emprendedor').getByText(/Por cada suscripción con cobro/)).toBeTruthy()
    expect(plan('Profesional').getByText(/-\s?\$?\s?10\.333(?!,)|\$\s?-10\.333(?!,)/)).toBeTruthy()
    // Sin suscripciones con cobro no hay promedio que mostrar.
    expect(plan('Enterprise').queryByText(/Por cada suscripción con cobro/)).toBeNull()
  })

  test('qué deja una suscripción de cada plan: precio, IVA, comisión, IA hasta el tope y Henkart', async () => {
    await montar({
      ...INFORME,
      totals: {
        ...INFORME.totals,
        planEconomics: [
          {
            plan: 'starter',
            priceArs: 65000,
            salesTaxArs: 11281,
            paymentFeeArs: 5200,
            netArs: 48519,
            aiCapArs: 11616,
            aiCapCredits: 4000,
            aiCapSource: 'budget',
            henkartMinArs: 36903,
          },
          { plan: 'pro', priceArs: null },
        ],
      },
    })

    const plan = within(screen.getByRole('article', { name: 'Una suscripción Emprendedor' }))

    expect(
      screen.getByRole('heading', { level: 2, name: 'Qué deja cada suscripción' }),
    ).toBeTruthy()
    expect(plan.getByText('Paga el comercio')).toBeTruthy()
    expect(plan.getByText('IVA incluido en el precio')).toBeTruthy()
    expect(plan.getByText('Comisión de Mercado Pago')).toBeTruthy()
    expect(plan.getByText('IA, como máximo')).toBeTruthy()
    // Cada renglón dice qué parte del precio se lleva.
    expect(plan.getByText('17,4% del precio')).toBeTruthy()
    expect(plan.getByText('17,9% del precio')).toBeTruthy()
    expect(plan.getByText('Le queda a Henkart, como mínimo')).toBeTruthy()
    expect(plan.getByText(/36\.903(?!,)/)).toBeTruthy()
    expect(plan.getByText('56,8% del precio')).toBeTruthy()
    // Dice cuál de los dos topes manda.
    expect(plan.getByText(/4\.000 créditos por mes\. Manda la bolsa de créditos/)).toBeTruthy()
    // Un plan sin precio no tiene tarjeta: no hay de qué sacar porcentajes.
    expect(screen.queryByRole('article', { name: 'Una suscripción Profesional' })).toBeNull()
  })

  test('sin datos por suscripción no aparece la sección', async () => {
    await montar()

    expect(
      screen.queryByRole('heading', { level: 2, name: 'Qué deja cada suscripción' }),
    ).toBeNull()
  })

  test('cada comercio dice su tope de IA y de qué precio sale', async () => {
    await montar({
      ...INFORME,
      tenants: INFORME.tenants.map(tenant =>
        tenant.tenantId === 't1'
          ? { ...tenant, aiCapArs: 1000, contractedPriceArs: 15000 }
          : tenant,
      ),
    })

    expect(
      fila('Kiosco Lucía').getByText(/tope de IA del plan: \$\s?1\.000 \(plan a \$\s?15\.000\)/),
    ).toBeTruthy()
  })

  test('la cuenta de Henkart dice que su tope sale del catálogo', async () => {
    await montar({
      ...INFORME,
      tenants: INFORME.tenants.map(tenant =>
        tenant.tenantId === 't4'
          ? { ...tenant, aiCapArs: 20000, contractedPriceArs: 75000, platformAccount: true }
          : tenant,
      ),
    })

    expect(
      fila('Tienda Propia').getByText(
        /tope de IA del plan: \$\s?20\.000 \(catálogo, \$\s?75\.000\)/,
      ),
    ).toBeTruthy()
  })

  test('el ciclo de vida muestra altas, activos, suspendidos, bajas y suscripciones', async () => {
    await montar()

    const dato = nombre => within(screen.getByText(nombre).parentElement)

    expect(dato('Altas este período').getByText('2')).toBeTruthy()
    expect(dato('Comercios activos').getByText('2')).toBeTruthy()
    expect(dato('Comercios suspendidos').getByText('1')).toBeTruthy()
    expect(dato('Bajas (aprox., este período)').getByText('0')).toBeTruthy()
    expect(dato('Con suscripción activa').getByText('2')).toBeTruthy()
  })

  test('altas y bajas que el servidor no pudo calcular se muestran con un guion', async () => {
    await montar({
      ...INFORME,
      lifecycle: { ...INFORME.lifecycle, newTenantsInPeriod: null, deletedInPeriodApprox: null },
    })

    const dato = nombre => within(screen.getByText(nombre).parentElement)

    expect(dato('Altas este período').getByText('—')).toBeTruthy()
    expect(dato('Bajas (aprox., este período)').getByText('—')).toBeTruthy()
  })

  test('explica cada número y muestra las notas del servidor', async () => {
    await montar()

    const como = seccion('Cómo se calcula')

    expect(como.getByText('Ingreso neto')).toBeTruthy()
    expect(como.getByText('Ganancia')).toBeTruthy()
    expect(como.getByText('Resultado')).toBeTruthy()
    expect(como.getByText(/La línea negra es el tope de la IA/)).toBeTruthy()
    expect(como.getByText('El costo de IA sale del libro.')).toBeTruthy()
  })

  test('las secciones tienen su título', async () => {
    await montar()

    for (const titulo of [
      'Por comercio',
      'Rentabilidad por plan',
      'Ciclo de vida de comercios',
      'Cómo se calcula',
    ]) {
      expect(screen.getByRole('heading', { level: 2, name: titulo })).toBeTruthy()
    }
  })
})

describe('Margen · período', () => {
  test('se puede elegir otro mes y se vuelve a pedir el reporte de ese mes', async () => {
    await montar()

    await elegirOtroMes()

    await waitFor(() => expect(mockGetReport).toHaveBeenCalledTimes(2))
    expect(mockGetReport).toHaveBeenLastCalledWith(OTRO_MES.value)
  })

  test('mientras carga otro mes se sigue viendo el reporte anterior', async () => {
    await montar()
    mockGetReport.mockReturnValue(new Promise(() => {}))

    await elegirOtroMes()

    expect(await screen.findByRole('progressbar')).toBeTruthy()
    expect(screen.getByText('Kiosco Lucía')).toBeTruthy()
  })

  test('un mes fuera de los últimos doce igual figura entre las opciones', async () => {
    await montar({ ...INFORME, period: '2019-03' })

    expect(screen.getByRole('combobox', { name: /período/i }).textContent).toBe('Marzo de 2019')
  })
})

describe('Margen · formato y clasificación', () => {
  test('formatArs usa pesos argentinos sin centavos y un guion si no hay dato', () => {
    // Sin centavos, como la pantalla de gasto de IA: el servidor manda pesos enteros.
    expect(formatArs(1234)).toMatch(/\$\s?1\.234$/)
    expect(formatArs(1234.5)).toMatch(/\$\s?1\.235$/)
    expect(formatArs(-4000)).toMatch(/-\s?\$\s?4\.000$|\$\s?-4\.000$/)
    expect(formatArs(0)).toMatch(/\$\s?0$/)
    // El tipo de cambio sí lleva centavos.
    expect(formatArs(1450.75, '—', 2)).toMatch(/\$\s?1\.450,75$/)
    expect(formatArs(null)).toBe('—')
    expect(formatArs(undefined, 'Sin precio')).toBe('Sin precio')
  })

  test('formatPercent usa coma decimal y un guion si no hay dato', () => {
    expect(formatPercent(68.8)).toBe('68,8%')
    expect(formatPercent(-50)).toBe('-50%')
    expect(formatPercent(null)).toBe('—')
  })

  test('formatPeriod escribe el mes completo y deja tal cual lo que no entiende', () => {
    expect(formatPeriod('2026-10')).toBe('Octubre de 2026')
    expect(formatPeriod('2027-01')).toBe('Enero de 2027')
    expect(formatPeriod('2026-13')).toBe('2026-13')
    expect(formatPeriod('')).toBe('—')
    expect(formatPeriod(undefined)).toBe('—')
  })

  test('buildPeriodOptions arma los últimos doce meses, del actual hacia atrás', () => {
    const opciones = buildPeriodOptions(new Date('2026-02-10T12:00:00Z'))

    expect(opciones).toHaveLength(12)
    expect(opciones[0]).toEqual({ value: '2026-02', label: 'Febrero de 2026' })
    expect(opciones[1].value).toBe('2026-01')
    expect(opciones[2].value).toBe('2025-12')
    expect(opciones[11].value).toBe('2025-03')
  })

  test('la cuenta exenta gana sobre cualquier otra categoría', () => {
    const [, , , propia, prueba] = INFORME.tenants

    expect(classifyTenant(propia)).toBe(CATEGORY.INTERNAL)
    expect(classifyTenant(prueba)).toBe(CATEGORY.UNPAID)
    expect(classifyTenant(INFORME.tenants[1])).toBe(CATEGORY.LOSS)
    expect(classifyTenant(INFORME.tenants[0])).toBe(CATEGORY.GAIN)
    expect(classifyTenant(INFORME.tenants[2])).toBe(CATEGORY.UNPRICED)
  })

  test('un reporte viejo, sin las marcas nuevas, clasifica por el margen', () => {
    const { revenueBasis, billingExempt, ...viejo } = INFORME.tenants[1]

    expect(revenueBasis && billingExempt === false).toBe(true)
    expect(classifyTenant(viejo)).toBe(CATEGORY.LOSS)
  })
})

describe('Margen · en el celular', () => {
  const estrecha = () => {
    window.matchMedia = query => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    })
  }

  afterEach(() => {
    delete window.matchMedia
  })

  test('no hay tabla: cada comercio es una tarjeta con sus datos', async () => {
    estrecha()
    await montar()

    expect(screen.queryByRole('table')).toBeNull()

    const tarjetas = seccion('Por comercio').getAllByRole('article')

    expect(tarjetas).toHaveLength(5)

    const lucia = within(tarjetas[4])

    expect(lucia.getByText('Kiosco Lucía')).toBeTruthy()
    expect(lucia.getByText('Emprendedor')).toBeTruthy()
    expect(lucia.getByText('Activo')).toBeTruthy()
    expect(lucia.getByText('Cobrado')).toBeTruthy()
    expect(lucia.getByText('Ingreso neto')).toBeTruthy()
    expect(lucia.getByText('Ganancia')).toBeTruthy()
    expect(lucia.getByText(/11\.197(?!,)/)).toBeTruthy()
    expect(lucia.getByText(/8\.397(?!,)/)).toBeTruthy()
    expect(lucia.getByText('56% de lo cobrado')).toBeTruthy()
  })

  test('el que pierde plata va primero y se distingue en la tarjeta', async () => {
    estrecha()
    await montar()

    const moto = within(seccion('Por comercio').getAllByRole('article')[0])

    expect(moto.getByText('Moto Repuestos Sur')).toBeTruthy()
    expect(moto.getByText('Pierde plata')).toBeTruthy()
    expect(moto.getByText('-50% de lo cobrado')).toBeTruthy()
  })

  test('sin comercios muestra el aviso', async () => {
    estrecha()
    await montar({ ...INFORME, tenants: [], totals: { tenantCount: 0 }, lifecycle: {} })

    expect(screen.getByText('Sin datos para este período.')).toBeTruthy()
    expect(seccion('Por comercio').queryByRole('article')).toBeNull()
  })
})

describe('Margen · costos fijos', () => {
  // Se editan solo desde el mes en curso: un mes cerrado conserva los valores de entonces.
  const MES_ACTUAL = buildPeriodOptions()[0].value

  const conFijos = (fijos = {}) => ({
    ...INFORME,
    period: MES_ACTUAL,
    totals: {
      ...INFORME.totals,
      fixedCostsSource: 'panel',
      fixedCostLines: [
        {
          key: 'server',
          usd: 7,
          ars: 8750,
          changedByEmail: 'dueno@henko.test',
          updatedAt: '2026-12-01T12:00:00.000Z',
        },
        { key: 'web', usd: null, ars: null },
        { key: 'database', usd: 0, ars: 0, changedByEmail: 'dueno@henko.test' },
        { key: 'images', usd: null, ars: null },
        { key: 'other', usd: null, ars: null },
      ],
      ...fijos,
    },
  })

  const servicio = clave => within(screen.getByTestId(`costo-fijo-${clave}`))

  test('muestra cada servicio con lo cargado, el cero y lo que falta cargar', async () => {
    await montar(conFijos())

    const fijos = seccion('Costos fijos')

    expect(fijos.getByText(/Lo que no cargues cuenta como cero/)).toBeTruthy()
    expect(servicio('server').getByText('USD 7')).toBeTruthy()
    expect(servicio('server').getByText(/8\.750(?!,)/)).toBeTruthy()
    expect(servicio('server').getByText(/Cargado por dueno@henko\.test/)).toBeTruthy()
    // El cero es «plan gratis»: se ve como un monto, no como «sin cargar».
    expect(servicio('database').getByText('USD 0')).toBeTruthy()
    expect(servicio('web').getByText('Sin cargar')).toBeTruthy()
    expect(within(screen.getByTestId('costos-fijos-total')).getByText(/6\.000(?!,)/)).toBeTruthy()
  })

  test('guarda lo que se carga y vuelve a pedir el reporte', async () => {
    mockUpdateFixedCost.mockResolvedValue({})
    await montar(conFijos())
    const user = userEvent.setup()

    await user.click(servicio('web').getByRole('button', { name: 'Cargar tienda y panel' }))
    const dialogo = within(await screen.findByRole('dialog'))
    await user.type(dialogo.getByLabelText('Dólares por mes'), '20')
    await user.type(dialogo.getByLabelText('De dónde sale'), 'Vercel, plan Pro')
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))

    await waitFor(() =>
      expect(mockUpdateFixedCost).toHaveBeenCalledWith({
        line: 'web',
        usd: 20,
        reason: 'Vercel, plan Pro',
      }),
    )
    await waitFor(() => expect(mockGetReport).toHaveBeenCalledTimes(2))
  })

  test('sin motivo no guarda y dice por qué', async () => {
    await montar(conFijos())
    const user = userEvent.setup()

    await user.click(servicio('server').getByRole('button', { name: 'Cambiar servidor' }))
    const dialogo = within(await screen.findByRole('dialog'))
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))

    expect(dialogo.getByText(/de dónde sale el monto/)).toBeTruthy()
    expect(mockUpdateFixedCost).not.toHaveBeenCalled()
  })

  test('un servicio cargado se puede dejar sin cargar', async () => {
    mockUpdateFixedCost.mockResolvedValue({})
    await montar(conFijos())
    const user = userEvent.setup()

    await user.click(servicio('server').getByRole('button', { name: 'Cambiar servidor' }))
    const dialogo = within(await screen.findByRole('dialog'))
    await user.type(dialogo.getByLabelText('De dónde sale'), 'Lo di de baja en Render')
    await user.click(dialogo.getByRole('button', { name: 'Dejar sin cargar' }))

    await waitFor(() =>
      expect(mockUpdateFixedCost).toHaveBeenCalledWith({
        line: 'server',
        usd: null,
        reason: 'Lo di de baja en Render',
      }),
    )
  })

  test('un mes cerrado se ve pero no se edita', async () => {
    await montar({ ...conFijos(), period: '2026-10' })

    expect(servicio('server').getByText('USD 7')).toBeTruthy()
    expect(seccion('Costos fijos').queryByRole('button', { name: /Cargar|Cambiar/ })).toBeNull()
    expect(seccion('Costos fijos').getByText(/Este mes ya cerró/)).toBeTruthy()
  })

  test('sin nada cargado dice de dónde salen hoy', async () => {
    await montar(conFijos({ fixedCostsSource: 'environment', fixedCostLines: [] }))

    expect(seccion('Costos fijos').getByText(/salen de las variables de Render/)).toBeTruthy()
    expect(servicio('server').getByText('Sin cargar')).toBeTruthy()
  })
})

describe('Margen · impuestos y comisiones', () => {
  // Dependen de la condición fiscal del dueño: se cargan desde el mes en curso, con motivo.
  const MES_ACTUAL = buildPeriodOptions()[0].value

  const conSupuestos = (extra = {}) => ({
    ...INFORME,
    period: MES_ACTUAL,
    totals: {
      ...INFORME.totals,
      salesTaxRate: 0,
      paymentFeeRate: 0.08,
      providerTaxRate: 0.21,
      revenueAssumptionLines: [
        {
          key: 'salesTaxRate',
          rate: 0,
          source: 'panel',
          changedByEmail: 'dueno@henko.test',
          updatedAt: '2026-12-09T12:00:00.000Z',
        },
        { key: 'paymentFeeRate', rate: 0.08, source: 'environment' },
        { key: 'providerTaxRate', rate: 0.21, source: 'default' },
      ],
      ...extra,
    },
  })

  const supuesto = clave => within(screen.getByTestId(`supuesto-${clave}`))

  test('muestra cada porcentaje y de dónde sale', async () => {
    await montar(conSupuestos())

    // El cero es «monotributista»: se ve como 0%, no como un dato que falta.
    expect(supuesto('salesTaxRate').getByText('0%')).toBeTruthy()
    expect(supuesto('salesTaxRate').getByText(/Cargado por dueno@henko\.test/)).toBeTruthy()
    expect(supuesto('paymentFeeRate').getByText('8%')).toBeTruthy()
    expect(supuesto('paymentFeeRate').getByText(/Sale de Render/)).toBeTruthy()
    expect(supuesto('providerTaxRate').getByText('21%')).toBeTruthy()
    expect(supuesto('providerTaxRate').getByText(/Valor por defecto/)).toBeTruthy()
  })

  test('sin IVA, el recorrido no habla de IVA incluido', async () => {
    await montar(conSupuestos())

    expect(screen.getByText('Sin IVA y 8% de comisión')).toBeTruthy()
  })

  test('guarda el porcentaje como proporción y vuelve a pedir el reporte', async () => {
    mockUpdateRevenueAssumption.mockResolvedValue([])
    await montar(conSupuestos())
    const user = userEvent.setup()

    await user.click(
      supuesto('providerTaxRate').getByRole('button', {
        name: 'Cambiar impuestos de la factura de google',
      }),
    )
    const dialogo = within(await screen.findByRole('dialog'))
    await user.clear(dialogo.getByLabelText('Porcentaje'))
    await user.type(dialogo.getByLabelText('Porcentaje'), '0')
    await user.type(dialogo.getByLabelText('Por qué cambia'), 'El dólar cargado ya lo incluye')
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))

    await waitFor(() =>
      expect(mockUpdateRevenueAssumption).toHaveBeenCalledWith({
        key: 'providerTaxRate',
        rate: 0,
        reason: 'El dólar cargado ya lo incluye',
      }),
    )
    await waitFor(() => expect(mockGetReport).toHaveBeenCalledTimes(2))
  })

  test('un porcentaje escrito como proporción o mayor a 50 no se guarda', async () => {
    await montar(conSupuestos())
    const user = userEvent.setup()

    await user.click(
      supuesto('salesTaxRate').getByRole('button', {
        name: 'Cambiar iva incluido en el precio de los planes',
      }),
    )
    const dialogo = within(await screen.findByRole('dialog'))
    await user.clear(dialogo.getByLabelText('Porcentaje'))
    await user.type(dialogo.getByLabelText('Porcentaje'), '210')
    await user.type(dialogo.getByLabelText('Por qué cambia'), 'Paso a responsable inscripto')
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))

    expect(dialogo.getByText(/entre 0 y 50/)).toBeTruthy()
    expect(mockUpdateRevenueAssumption).not.toHaveBeenCalled()
  })

  test('lo cargado en el panel puede volver al valor de Render', async () => {
    mockUpdateRevenueAssumption.mockResolvedValue([])
    await montar(conSupuestos())
    const user = userEvent.setup()

    await user.click(
      supuesto('salesTaxRate').getByRole('button', {
        name: 'Cambiar iva incluido en el precio de los planes',
      }),
    )
    const dialogo = within(await screen.findByRole('dialog'))
    await user.type(dialogo.getByLabelText('Por qué cambia'), 'Vuelvo al valor de Render')
    await user.click(dialogo.getByRole('button', { name: 'Volver al de Render' }))

    await waitFor(() =>
      expect(mockUpdateRevenueAssumption).toHaveBeenCalledWith({
        key: 'salesTaxRate',
        rate: null,
        reason: 'Vuelvo al valor de Render',
      }),
    )
  })

  test('un mes cerrado se ve pero no se edita', async () => {
    await montar({ ...conSupuestos(), period: '2026-10' })

    const seccionSupuestos = seccion('Impuestos y comisiones')
    expect(supuesto('paymentFeeRate').getByText('8%')).toBeTruthy()
    expect(seccionSupuestos.queryByRole('button', { name: /Cambiar/ })).toBeNull()
    expect(seccionSupuestos.getByText(/Este mes ya cerró/)).toBeTruthy()
  })
})
