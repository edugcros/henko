// 📁 src/services/platform/platformMarginService.js
//
// Rentabilidad gerencial estimada de Henkart por comercio y por plan.
// El ingreso se infiere de suscripciones activas y del importe de Mercado Pago
// disponible (no reemplaza un libro de cobros acreditados). El costo de IA se
// imputa desde AiConsumptionLedger a tarifa de catálogo, con los impuestos del
// proveedor configurados; no es una conciliación de factura. BYOK no es gasto
// de Henkart. Las comunicaciones usan volumen de envíos medido × tarifa estimada.
// Infraestructura y almacenamiento son costos compartidos: se asignan a planes
// por participación del ingreso neto, nunca a un comercio individual. El
// resultado final es gerencial y no contable: no incluye soporte, nómina,
// impuestos corporativos ni otros costos no incorporados al modelo.
//
// Única query cross-tenant de todo el código. Tenant no tiene tenantPlugin
// (es la raíz del aislamiento, no puede tener su propio tenantId), pero
// AiUsage/Order/AiCartRecovery sí lo tienen y el plugin SÍ engancha aggregate
// (pre('aggregate'), ver tenantPlugin.js) — sin un tenantId en el pipeline o
// en el contexto de request, tira TENANT_INVALID. `.option({ ignoreTenant:
// true })` es el escape hatch que el propio plugin expone para este caso
// legítimo.

import Tenant from '../../models/tenantModel.js'
import Order from '../../models/orderModel.js'
import AiCartRecovery from '../../models/aiCartRecoveryModel.js'
import AiUsage from '../../models/aiUsageModel.js'
import WishlistPromotionNotification from '../../models/wishlistPromotionNotificationModel.js'
import { getCurrentPeriod } from '../ai/aiBudgetService.js'
import { getPeriodSpendByTenant } from '../ai/aiSpendReportService.js'
import {
  AI_PLANS,
  getContractedPlanPriceArs,
  getEmailCostPerSendUsd,
  getNetRevenueArs,
  getPlanCommitment,
  getPlanMonthlyPriceArs,
  getRevenueAssumptionsAt,
  getUsdToArsQuote,
  getPlatformMonthlyInfraCostUsd,
  getPlatformMonthlyStorageCostUsd,
  isPlatformFixedCostFromEnv,
  isBillingExemptTenant,
  isPeriodPaid,
} from '../ai/aiPlanPolicy.js'
import { getPlatformAiSettingAt, PLATFORM_AI_SETTINGS } from '../ai/platformAiSettingService.js'
import { isPlatformTenant } from './platformLegal.js'

// Comunicaciones se calcula con tarifas por envío que suelen ser fracciones
// de centavo (ej. $0.001/email) — redondear a 2 decimales antes de sumar
// volumen puede colapsar el resultado a $0 incluso con volumen real
// (confirmado: 2 envíos × $0.001 = $0.002, que round2 lleva a $0.00).
/** @param {number} value @returns {number} */
const round4 = value => Math.round(value * 10000) / 10000

/** 'YYYY-MM' (mismo formato que getCurrentPeriod) → límites del mes en UTC. */
/** @param {unknown} period @returns {{start: Date, end: Date} | null} */
const parsePeriodRange = period => {
  const [yearStr, monthStr] = String(period || '').split('-')
  const year = Number(yearStr)
  const month = Number(monthStr)

  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return null
  }

  return {
    start: new Date(Date.UTC(year, month - 1, 1)),
    end: new Date(Date.UTC(year, month, 1)),
  }
}

/**
 * Los servicios fijos que el dueño carga en el panel, en dólares por mes.
 *
 * `storage` dice en qué renglón del costo compartido cae: las imágenes son
 * almacenamiento y el resto es infraestructura, igual que las dos variables
 * de entorno a las que reemplazan.
 */
export const FIXED_COST_LINES = Object.freeze([
  { key: 'server', setting: PLATFORM_AI_SETTINGS.FIXED_COST_SERVER, storage: false },
  { key: 'web', setting: PLATFORM_AI_SETTINGS.FIXED_COST_WEB, storage: false },
  { key: 'database', setting: PLATFORM_AI_SETTINGS.FIXED_COST_DATABASE, storage: false },
  { key: 'images', setting: PLATFORM_AI_SETTINGS.FIXED_COST_IMAGES, storage: true },
  { key: 'other', setting: PLATFORM_AI_SETTINGS.FIXED_COST_OTHER, storage: false },
])

/**
 * Los costos fijos de la plataforma vigentes a una fecha, en dólares por mes.
 *
 * DE DÓNDE SALEN
 *
 * Con al menos un renglón cargado en el panel, mandan los renglones y el que
 * esté vacío cuenta como cero: quien cargó «Render, 7 dólares» está diciendo
 * qué paga, y sumarle encima la tarifa pública de lo que no cargó inventaría
 * un costo. Sin ninguno cargado, mandan las variables de entorno, y sin ellas
 * las tarifas públicas de aiPlanPolicy.
 *
 * Se lee la fila vigente a `asOf` y no la de hoy, igual que el tipo de cambio:
 * el margen de un mes cerrado no puede cambiar porque hoy se cargó un costo.
 *
 * @param {Date} [asOf]
 */
export const getPlatformFixedCosts = async (asOf = new Date()) => {
  const lines = await Promise.all(
    FIXED_COST_LINES.map(async ({ key, setting, storage }) => {
      const row = await getPlatformAiSettingAt(setting, asOf)
      const cargado = row?.value ?? null

      return {
        key,
        storage,
        usd: cargado,
        // De quién y cuándo, solo si hay un valor vigente: una fila que lo quitó
        // no es «cargado por».
        changedByEmail: cargado === null ? null : row.changedByEmail || null,
        updatedAt: cargado === null ? null : row.createdAt || null,
        reason: cargado === null ? null : row.reason || null,
      }
    }),
  )

  if (lines.some(line => line.usd !== null)) {
    const sumar = filtro =>
      round4(lines.filter(filtro).reduce((sum, line) => sum + (line.usd ?? 0), 0))

    return {
      source: 'panel',
      lines,
      infraUsd: sumar(line => !line.storage),
      storageUsd: sumar(line => line.storage),
    }
  }

  return {
    source: isPlatformFixedCostFromEnv() ? 'environment' : 'default',
    lines,
    infraUsd: getPlatformMonthlyInfraCostUsd(),
    storageUsd: getPlatformMonthlyStorageCostUsd(),
  }
}

/**
 * @param {string} [period] Mes del reporte en formato YYYY-MM.
 * @returns {Promise<object>} Reporte de margen estimado de plataforma.
 */
export const getPlatformMarginReport = async (period = getCurrentPeriod()) => {
  const range = parsePeriodRange(period)

  const [
    allTenants,
    spendRows,
    emailOrderRows,
    adminEmailOrderRows,
    recoveryRows,
    wishlistRows,
    meteredRows,
  ] = await Promise.all([
    // Sin filtrar por status acá a propósito: el margen (abajo) solo mira
    // comercios no borrados, pero el ciclo de vida (más abajo) necesita ver
    // también los borrados para poder contarlos en el período.
    Tenant.find({})
      .select(
        'name plan status subscriptionStatus createdAt updatedAt ' +
          'integrations.subscriptionMercadoPago.amountArs ' +
          'integrations.subscriptionMercadoPago.lastPaymentAmountArs ' +
          'integrations.subscriptionMercadoPago.lastPaymentAmountAt ' +
          // Con una baja programada, el precio contratado es el último cobro.
          'integrations.subscriptionMercadoPago.pendingPlan ' +
          // Para reconocer a la cuenta de Henkart, que no paga (isBillingExemptTenant).
          'domains.hostname domains.status',
      )
      .lean(),
    // EL COSTO DE IA SALE DEL LIBRO, NO DEL CONTADOR.
    //
    // Acá había un AiUsage.aggregate sobre estimatedCostUsd. AiUsage es una
    // PROYECCIÓN: se escribe en paralelo al libro y puede desviarse —por eso
    // existe la auditoría contable que la reconstruye desde el ledger cada
    // hora—. Calcular el margen contra un número que otro proceso corrige
    // significa que el margen cambia solo, sin que nada haya pasado en el
    // negocio, y que dos pantallas del mismo panel dan cifras distintas para
    // el mismo comercio.
    //
    // getPeriodSpendByTenant lee el libro, que es la fuente declarada, y además
    // devuelve separado lo que paga Henkart de lo que paga el comercio con su
    // propia key — que es exactamente la distinción que un margen necesita.
    getPeriodSpendByTenant(period),
    // Emails de confirmación de compra — no cubre recuperación de carrito por
    // email, esa se cuenta aparte vía AiCartRecovery (mismo criterio: cada
    // envío real, no un estimado).
    range
      ? Order.aggregate([
          { $match: { emailSent: true, createdAt: { $gte: range.start, $lt: range.end } } },
          { $group: { _id: '$tenantId', count: { $sum: 1 } } },
        ]).option({ ignoreTenant: true, platformScope: 'platform:margen' })
      : Promise.resolve([]),
    // El aviso de la venta al dueño del comercio: otro correo de la misma orden.
    range
      ? Order.aggregate([
          { $match: { adminEmailSent: true, createdAt: { $gte: range.start, $lt: range.end } } },
          { $group: { _id: '$tenantId', count: { $sum: 1 } } },
        ]).option({ ignoreTenant: true, platformScope: 'platform:margen' })
      : Promise.resolve([]),
    range
      ? AiCartRecovery.aggregate([
          { $match: { sentAt: { $gte: range.start, $lt: range.end } } },
          { $group: { _id: { tenantId: '$tenantId', channel: '$channel' }, count: { $sum: 1 } } },
        ]).option({ ignoreTenant: true, platformScope: 'platform:margen' })
      : Promise.resolve([]),
    range
      ? WishlistPromotionNotification.aggregate([
          { $match: { status: 'sent', sentAt: { $gte: range.start, $lt: range.end } } },
          { $group: { _id: '$tenantId', count: { $sum: 1 } } },
        ]).option({ ignoreTenant: true, platformScope: 'platform:margen' })
      : Promise.resolve([]),
    // Lo que contó emailService en cada envío: incluye también los correos que las
    // fuentes de arriba no ven (verificación, contraseña, avisos de la cuenta).
    range
      ? AiUsage.find({ period, emailSends: { $gt: 0 } })
          .select('tenantId emailSends')
          .setOptions({ ignoreTenant: true, platformScope: 'platform:margen' })
          .lean()
      : Promise.resolve([]),
  ])

  const tenants = allTenants.filter(tenant => tenant.status !== 'deleted')

  // Lo que paga Henkart por ese comercio. Con key propia el costo es del
  // comercio y no entra al margen de la plataforma: no lo paga Henkart.
  const costByTenant = new Map(
    spendRows.map(row => [String(row.tenantId), row.platformCostUsd || 0]),
  )

  // CORREOS: EL MAYOR ENTRE LO MEDIDO Y LO QUE DEJARON LAS FUENTES
  //
  // emailService cuenta cada envío desde que existe el contador; el mes en que
  // empezó a contar, lo medido cubre solo una parte. Las fuentes (órdenes,
  // recuperaciones, lista de deseos) cubren el mes entero pero no todos los
  // correos. Tomar el mayor no inventa envíos y no se queda corto con ninguna.
  const sumar = (map, tenantKey, count) => {
    if (!tenantKey) return
    map.set(tenantKey, (map.get(tenantKey) || 0) + (Number(count) || 0))
  }

  const emailBySources = new Map()
  // WhatsApp sale con la cuenta de Meta de cada comercio (el token lo carga él en
  // el asistente) y se lo cobra Meta a él: se informa el volumen, no es costo de Henkart.
  const recoveryWhatsappByTenant = new Map()

  for (const row of [...emailOrderRows, ...adminEmailOrderRows, ...wishlistRows]) {
    sumar(emailBySources, String(row._id || ''), row.count)
  }

  for (const row of recoveryRows) {
    const tenantKey = String(row._id?.tenantId || '')

    if (row._id?.channel === 'email') sumar(emailBySources, tenantKey, row.count)
    else if (row._id?.channel === 'whatsapp') sumar(recoveryWhatsappByTenant, tenantKey, row.count)
  }

  const meteredEmailByTenant = new Map()
  for (const row of meteredRows)
    sumar(meteredEmailByTenant, String(row.tenantId || ''), row.emailSends)

  const emailSendsOf = tenantKey =>
    Math.max(emailBySources.get(tenantKey) || 0, meteredEmailByTenant.get(tenantKey) || 0)

  const emailCostPerSend = getEmailCostPerSendUsd()

  // El reporte trabaja en PESOS, que es la moneda del negocio: Henkart cobra en
  // pesos. Los costos llegan en dólares (Google, Replicate, SendGrid, Meta) y se
  // convierten acá. Antes pasaba al revés —el precio del plan se convertía a
  // dólares— y por eso el margen se corría solo cada vez que se movía el cambio,
  // sin que nada avisara.
  // Los períodos cerrados usan el último tipo de cambio registrado en
  // PlatformAiSetting hasta el cierre de ese mes. El período en curso usa la
  // última configuración disponible a la fecha de consulta.
  const esMesEnCurso = period === getCurrentPeriod() || !range
  const fxAsOf = esMesEnCurso ? new Date() : new Date(range.end.getTime() - 1)
  const fxQuote = await getUsdToArsQuote({ asOf: fxAsOf })
  const usdToArs = Number(fxQuote?.rate)
  if (!Number.isFinite(usdToArs) || usdToArs <= 0) {
    throw new Error('No se puede calcular el margen: la cotización USD/ARS es inválida.')
  }
  /** @param {number} usd @returns {number} */
  const aArs = usd => {
    const amount = Number(usd)
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('No se puede calcular el margen: se encontró un costo USD inválido.')
    }
    return Math.round(amount * usdToArs)
  }

  // Los del panel vigentes al cierre del mes, como el dólar: cargar hoy otro IVA no
  // cambia el margen de un mes cerrado.
  const supuestos = await getRevenueAssumptionsAt(fxAsOf)
  const { salesTaxRate, paymentFeeRate, providerTaxRate, aiRevenueShare } = supuestos

  // LO MÁXIMO QUE PUEDE GASTAR EN IA UN COMERCIO DE ESTE PLAN, EN PESOS.
  //
  // Es el tope del plan (getPlanCommitment): el MENOR entre la bolsa de créditos y la parte
  // del ingreso neto que le toca a la IA. Sin él, la pantalla solo mostraba el tope como
  // «65% del ingreso neto», y con los precios reales casi siempre manda la bolsa, que es
  // bastante menos: lo que le queda a Henkart de cada suscripción no se podía leer en
  // ningún lado.
  //
  // Es el del PLAN, sin lo que se le haya ajustado a un comercio (una parte acotada, un
  // techo puesto a mano, un cupo del mes más chico): ese tope efectivo lo muestra el
  // reporte de gasto de IA, que es donde se gobierna.
  //
  // Con los impuestos del proveedor, para compararlo con aiCostArs, que también los lleva.
  // Por defecto, en pesos al dólar del reporte, el mismo de aiCostArs.
  const topeDeIa = (plan, priceArs, { taxRate = providerTaxRate, aPesos = aArs } = {}) => {
    if (!AI_PLANS.includes(plan)) return null
    const compromiso = getPlanCommitment(plan, { priceArs })
    return {
      aiCapArs: aPesos(compromiso.usd * (1 + taxRate)),
      aiCapCredits: compromiso.credits,
      // 'budget': manda la bolsa de créditos; 'revenue': manda la parte del ingreso neto.
      aiCapSource: compromiso.usdSource,
    }
  }

  const tenantRows = tenants.map(tenant => {
    const tenantKey = String(tenant._id)
    const planPriceArs = getPlanMonthlyPriceArs(tenant.plan)
    // Activo lo pone la autorización de la suscripción, no el cobro: cuenta como ingreso
    // solo con un cobro verificado que pague este mes (el de este mes, o el del anterior
    // mientras dura ese cupo). Una cuenta exenta no paga, así que no es ingreso.
    const billingExempt = isBillingExemptTenant(tenant)
    const subscriptionPaid =
      tenant.subscriptionStatus === 'active' && !billingExempt && isPeriodPaid(tenant, { period })

    // LO COBRADO, NO EL CATÁLOGO.
    //
    // El precio de catálogo es lo que paga quien se suscribe hoy. Quien se
    // suscribió antes de un aumento sigue con su cuota, y una baja programada
    // cobra el precio nuevo desde la renovación: con el catálogo, el margen de
    // esos comercios era el de un precio que nadie les cobra. Primero el último
    // cobro que informó Mercado Pago, después la cuota de la suscripción, y
    // solo sin ninguno de los dos, el catálogo.
    //
    // El cobro tiene que ser de antes del fin del mes del reporte: el de un mes
    // pasado no puede llevar el importe de una renovación posterior. Sin fecha
    // no se sabe de cuándo es, y no se usa.
    const provider = tenant.integrations?.subscriptionMercadoPago || {}
    const chargedAt = new Date(provider.lastPaymentAmountAt || NaN).getTime()
    const chargeInRange = Number.isFinite(chargedAt) && (!range || chargedAt < range.end.getTime())
    const lastCharge = chargeInRange ? Number(provider.lastPaymentAmountArs) : NaN
    const subscriptionAmount = Number(provider.amountArs)
    let chargedPriceArs = planPriceArs
    let revenueSource = 'catalog'
    if (lastCharge > 0) {
      chargedPriceArs = lastCharge
      revenueSource = 'last_charge'
    } else if (subscriptionAmount > 0) {
      chargedPriceArs = subscriptionAmount
      revenueSource = 'subscription_amount'
    }

    // Solo se estima ingreso para una suscripción activa con un cobro verificado. No
    // sustituye un libro de pagos acreditados.
    const recognizedPlanRevenueArs =
      subscriptionPaid && chargedPriceArs !== null ? chargedPriceArs : 0
    // Lo que queda después del IVA incluido en el precio y de la comisión de
    // Mercado Pago. El margen se calculaba sobre el precio con IVA: un comercio
    // podía figurar rentable dejando, en realidad, menos de lo que costaba.
    const netPlanRevenueArs = Math.round(getNetRevenueArs(recognizedPlanRevenueArs, supuestos))
    // La factura de Google llega con impuestos; el libro registra precio de lista.
    const aiCostUsd = Number(costByTenant.get(tenantKey) || 0) * (1 + providerTaxRate)

    const emailSends = emailSendsOf(tenantKey)
    const whatsappSends = recoveryWhatsappByTenant.get(tenantKey) || 0
    const communicationsCostUsd = round4(emailSends * Number(emailCostPerSend))

    const aiCostArs = aArs(aiCostUsd)
    const communicationsCostArs = aArs(communicationsCostUsd)
    const contributionMarginArs = netPlanRevenueArs - aiCostArs - communicationsCostArs

    // La ganancia individual no se afirma cuando no hay precio, pero el
    // costo sí debe seguir entrando al total y al agrupado por plan.
    const estimatedMarginArs = chargedPriceArs === null ? null : contributionMarginArs

    return {
      tenantId: tenant._id,
      name: tenant.name,
      plan: tenant.plan,
      status: tenant.status,
      subscriptionStatus: tenant.subscriptionStatus,
      planPriceArs,
      chargedPriceArs,
      revenueSource,
      recognizedPlanRevenueArs,
      netPlanRevenueArs,
      taxesAndFeesArs: recognizedPlanRevenueArs - netPlanRevenueArs,
      revenueBasis: subscriptionPaid ? 'verified_paid_subscription' : 'no_verified_payment',
      // Cuenta propia de Henkart que no paga a propósito. El panel la separa de los
      // clientes: su costo es interno, no un comercio que pierde plata.
      billingExempt,
      // La de Henkart: su tope de IA sale del catálogo (getContractedPlanPriceArs).
      platformAccount: isPlatformTenant(tenant),
      aiCostArs,
      emailSends,
      whatsappSends,
      communicationsCostArs,
      contributionMarginArs,
      estimatedMarginArs,
      // El tope de IA de SU plan, con el precio que contrató. Un comercio que contrató con un
      // precio más bajo tiene un tope más chico. Sin sus ajustes: ver topeDeIa.
      contractedPriceArs: getContractedPlanPriceArs(tenant),
      ...topeDeIa(tenant.plan, getContractedPlanPriceArs(tenant)),

      // EL MARGEN EN PESOS NO DICE SI EL COMERCIO ES RENTABLE.
      //
      // Un comercio que deja $8.000 sobre un plan de $10.000 y otro que deja
      // $8.000 sobre uno de $40.000 son negocios completamente distintos, y en
      // la columna de pesos se ven idénticos. El porcentaje es lo que permite
      // ordenarlos y decidir si un plan está mal puesto.
      //
      // Sobre lo que paga el comercio, IVA incluido: es el número que ve.
      //
      // null cuando no hay importe: sin ingreso no hay porcentaje, y un cero
      // ahí se leería como "no deja nada".
      marginPercent:
        chargedPriceArs === null || recognizedPlanRevenueArs === 0
          ? null
          : Math.round((estimatedMarginArs / recognizedPlanRevenueArs) * 1000) / 10,

      // Cuesta más de lo que paga. Es la única fila de este reporte sobre la
      // que hay que hacer algo, y sin marcarla se pierde entre las demás: en
      // una lista ordenada por nombre, un margen negativo es una celda más.
      unprofitable: estimatedMarginArs !== null && estimatedMarginArs < 0,
    }
  })

  const billable = tenantRows.filter(row => row.planPriceArs !== null)

  // Rentabilidad agrupada por plan. El margen de contribución descuenta los
  // costos variables de TODOS los comercios del plan, incluso si la suscripción
  // ya no está activa: el consumo que Henkart pagó no desaparece con una baja.
  const byPlan = tenantRows.reduce((acc, row) => {
    const key = String(row.plan || 'sin_plan')
    const group = (acc[key] ||= {
      tenantCount: 0,
      activeSubscriptionCount: 0,
      revenueRecognizedSubscriptionCount: 0,
      grossPlanRevenueArs: 0,
      netPlanRevenueArs: 0,
      taxesAndFeesArs: 0,
      aiCostArs: 0,
      communicationsCostArs: 0,
      contributionMarginArs: 0,
      revenueRecognizedAiCostArs: 0,
      revenueRecognizedContributionMarginArs: 0,
      nominalPlanRevenueArs: 0,
    })

    group.tenantCount += 1
    if (row.subscriptionStatus === 'active') group.activeSubscriptionCount += 1
    if (row.recognizedPlanRevenueArs > 0) {
      group.revenueRecognizedSubscriptionCount += 1
      group.revenueRecognizedAiCostArs += row.aiCostArs
      group.revenueRecognizedContributionMarginArs += row.contributionMarginArs
    }
    group.grossPlanRevenueArs += row.recognizedPlanRevenueArs
    group.netPlanRevenueArs += row.netPlanRevenueArs
    group.taxesAndFeesArs += row.taxesAndFeesArs
    group.aiCostArs += row.aiCostArs
    group.communicationsCostArs += row.communicationsCostArs
    group.contributionMarginArs += row.contributionMarginArs
    group.nominalPlanRevenueArs += row.planPriceArs ?? 0
    return acc
  }, {})

  // LO QUE GASTARON LOS COMERCIOS DADOS DE BAJA.
  //
  // No tienen fila (no pagan ni se les puede gobernar), pero la IA y los
  // envíos que usaron antes de irse los pagó Henkart igual. Sin sumarlos acá, el
  // margen total salía mejor de lo que fue: en 2026-12 un comercio dado de baja
  // tenía ARS 14 en el reporte de gasto que el margen no contaba. Va también
  // lo que figure en el libro para un comercio que ya no existe.
  const conFila = new Set(tenants.map(tenant => String(tenant._id)))
  const deBaja = tenantKey => tenantKey && !conFila.has(tenantKey)
  const deletedAiCostUsd = spendRows
    .filter(row => row.tenantId && deBaja(String(row.tenantId)))
    .reduce((sum, row) => sum + (Number(row.platformCostUsd) || 0) * (1 + providerTaxRate), 0)
  const deletedEmailSends = [...new Set([...emailBySources.keys(), ...meteredEmailByTenant.keys()])]
    .filter(deBaja)
    .reduce((sum, tenantKey) => sum + emailSendsOf(tenantKey), 0)
  const deletedTenantsAiCostArs = aArs(deletedAiCostUsd)
  const deletedTenantsCommunicationsCostArs = aArs(
    round4(deletedEmailSends * Number(emailCostPerSend)),
  )

  // Al mismo corte que el tipo de cambio: lo vigente al cierre de un mes pasado,
  // lo de hoy para el mes en curso.
  const fixedCosts = await getPlatformFixedCosts(fxAsOf)

  const infraCostArs = aArs(fixedCosts.infraUsd)
  const storageCostArs = aArs(fixedCosts.storageUsd)
  const totalSharedFixedCostsArs = infraCostArs + storageCostArs

  // Los costos compartidos se distribuyen entre los planes en proporción a
  // su ingreso neto reconocido (después de IVA y comisión). Es un criterio de
  // gestión explícito, no un gasto directo medido de cada comercio. Si no hay
  // ingresos reconocidos, el costo queda sin asignar en vez de inventar una
  // distribución.
  const netRevenueForAllocation = Object.values(byPlan).reduce(
    (sum, group) => sum + group.netPlanRevenueArs,
    0,
  )
  const plansWithRevenue = Object.entries(byPlan).filter(
    ([, group]) => group.netPlanRevenueArs > 0,
  )
  let allocatedSharedFixedCostsArs = 0

  for (let index = 0; index < plansWithRevenue.length; index += 1) {
    const [plan, group] = plansWithRevenue[index]
    const allocation =
      index === plansWithRevenue.length - 1
        ? totalSharedFixedCostsArs - allocatedSharedFixedCostsArs
        : Math.round(
            totalSharedFixedCostsArs * (group.netPlanRevenueArs / netRevenueForAllocation),
          )

    group.sharedFixedCostAllocationArs = allocation
    group.operatingResultArs = group.contributionMarginArs - allocation
    allocatedSharedFixedCostsArs += allocation
  }

  for (const group of Object.values(byPlan)) {
    group.sharedFixedCostAllocationArs ??= 0
    group.operatingResultArs ??= group.contributionMarginArs
    group.averageGrossRevenuePerRevenueRecognizedSubscriptionArs =
      group.revenueRecognizedSubscriptionCount > 0
        ? Math.round(group.grossPlanRevenueArs / group.revenueRecognizedSubscriptionCount)
        : null
    group.averageAiCostPerRevenueRecognizedSubscriptionArs =
      group.revenueRecognizedSubscriptionCount > 0
        ? Math.round(group.revenueRecognizedAiCostArs / group.revenueRecognizedSubscriptionCount)
        : null
    group.averageContributionMarginPerRevenueRecognizedSubscriptionArs =
      group.revenueRecognizedSubscriptionCount > 0
        ? Math.round(group.revenueRecognizedContributionMarginArs / group.revenueRecognizedSubscriptionCount)
        : null
    group.contributionMarginPercent =
      group.grossPlanRevenueArs > 0
        ? Math.round((group.contributionMarginArs / group.grossPlanRevenueArs) * 1000) / 10
        : null
    group.operatingResultPercent =
      group.grossPlanRevenueArs > 0
        ? Math.round((group.operatingResultArs / group.grossPlanRevenueArs) * 1000) / 10
        : null
  }

  const unallocatedSharedFixedCostsArs =
    totalSharedFixedCostsArs - allocatedSharedFixedCostsArs
  const totalCommunicationsCostArs =
    tenantRows.reduce((sum, row) => sum + row.communicationsCostArs, 0) +
    deletedTenantsCommunicationsCostArs

  // Ciclo de vida de comercios — separado del cálculo de margen porque usa
  // allTenants (incluye borrados) y no depende de AiUsage/Order/AiCartRecovery.
  // Solo se reportan acá los números que realmente se pueden medir hoy:
  // altas (createdAt real) y el estado actual (status). "Cancelación" y
  // "comercio que paga" NO tienen una fuente de datos real todavía — no
  // existe flujo de cobro ni un campo que se actualice al cancelar — así que
  // no se inventan, se señalan explícitamente en notes.
  const newTenantsInPeriod = range
    ? allTenants.filter(tenant => tenant.createdAt >= range.start && tenant.createdAt < range.end)
        .length
    : null

  // Aproximación: no existe un campo deletedAt. Se infiere del updatedAt de
  // un tenant que hoy está en status:'deleted' — puede desviarse si ese
  // registro se tocó de nuevo después de borrarse, pero es la única señal
  // disponible sin agregar un campo nuevo al modelo.
  const deletedInPeriodApprox = range
    ? allTenants.filter(
        tenant =>
          tenant.status === 'deleted' &&
          tenant.updatedAt >= range.start &&
          tenant.updatedAt < range.end,
      ).length
    : null

  const lifecycle = {
    newTenantsInPeriod,
    deletedInPeriodApprox,
    activeTenantsCount: allTenants.filter(tenant => tenant.status === 'active').length,
    suspendedTenantsCount: allTenants.filter(tenant => tenant.status === 'suspended').length,
    deletedTenantsCount: allTenants.filter(tenant => tenant.status === 'deleted').length,
    // Comercios con una suscripción efectivamente activa. Antes esto contaba
    // "plan distinto de free", que desde que no existe el plan gratuito sería
    // todos. Quien paga se distingue por el estado, no por el plan.
    activeSubscriptionCount: tenants.filter(tenant => tenant.subscriptionStatus === 'active')
      .length,
  }

  const unprofitable = tenantRows.filter(row => row.unprofitable)
  const unpricedTenants = tenantRows.filter(row => row.chargedPriceArs === null)
  const unpricedTenantCostArs = unpricedTenants.reduce(
    (sum, row) => sum + row.aiCostArs + row.communicationsCostArs,
    0,
  )

  // LA TARJETA DE CADA PLAN VA ENTERA CON LO DE HOY.
  //
  // Es el precio de hoy y el tope que aplica hoy el freno. En un mes cerrado, el IVA, la
  // comisión y el dólar del reporte son los de ese mes: mezclarlos daba un número que no era
  // de ningún momento. Sin una cotización válida de hoy no hay tarjeta (null), en vez de
  // romper el reporte de un mes pasado.
  let economiaDeHoy = { supuestos, aPesos: aArs }
  if (!esMesEnCurso) {
    const ahora = new Date()
    const [supuestosDeHoy, cotizacionDeHoy] = await Promise.all([
      getRevenueAssumptionsAt(ahora),
      getUsdToArsQuote({ asOf: ahora }),
    ])
    const usdToArsDeHoy = Number(cotizacionDeHoy?.rate)
    economiaDeHoy =
      Number.isFinite(usdToArsDeHoy) && usdToArsDeHoy > 0
        ? { supuestos: supuestosDeHoy, aPesos: usd => Math.round(Number(usd) * usdToArsDeHoy) }
        : null
  }

  const totals = {
    tenantCount: tenantRows.length,
    customPricingCount: tenantRows.length - billable.length,
    // Cuántos comercios cuestan más de lo que pagan, y cuánto se pierde con
    // ellos. Va en los totales porque es la pregunta que se hace primero al
    // abrir esta pantalla, y contarlos a ojo sobre la tabla no escala.
    unprofitableCount: unprofitable.length,
    unprofitableLossArs: unprofitable.reduce((sum, row) => sum + row.estimatedMarginArs, 0),
    unpricedTenantCount: unpricedTenants.length,
    unpricedTenantCostArs,
    // Ingreso estimado asociado a suscripciones activas; no es conciliación
    // de pagos. Se informa por separado el valor nominal de catálogo.
    totalPlanRevenueArs: tenantRows.reduce(
      (sum, row) => sum + row.recognizedPlanRevenueArs,
      0,
    ),
    // Lo que queda de ese ingreso, y lo que se llevan el IVA y la comisión.
    totalNetPlanRevenueArs: tenantRows.reduce((sum, row) => sum + row.netPlanRevenueArs, 0),
    totalTaxesAndFeesArs: tenantRows.reduce((sum, row) => sum + row.taxesAndFeesArs, 0),
    // Con qué supuestos, y de dónde sale cada uno (panel, environment o default), para
    // que la pantalla los muestre y los deje editar.
    salesTaxRate,
    paymentFeeRate,
    providerTaxRate,
    revenueAssumptionLines: supuestos.lines,
    // Qué parte de lo que deja un cobro puede llevarse la IA. Es el tope que aplica el
    // medidor: el panel lo dibuja como la línea que un comercio no debería cruzar.
    aiRevenueShare,
    // UNA SUSCRIPCIÓN DE CADA PLAN, AL PRECIO DE HOY: en qué se va cada peso que paga y
    // cuánto le queda a Henkart como mínimo, con la IA usada hasta el tope. Es la respuesta
    // a «cuánto gana Henkart por suscripción», que el resto del reporte (lo cobrado en el
    // mes) no da cuando hay pocos comercios o precios de prueba.
    planEconomics: economiaDeHoy && AI_PLANS.map(plan => {
      const priceArs = getPlanMonthlyPriceArs(plan)
      if (priceArs === null) return { plan, priceArs: null }

      const { supuestos: hoy, aPesos } = economiaDeHoy
      const salesTaxArs = Math.round(priceArs - priceArs / (1 + hoy.salesTaxRate))
      const paymentFeeArs = Math.round(priceArs * hoy.paymentFeeRate)
      // Restado y no recalculado: así los renglones suman exactamente el precio.
      const netArs = priceArs - salesTaxArs - paymentFeeArs
      const tope = topeDeIa(plan, priceArs, { taxRate: hoy.providerTaxRate, aPesos })

      return {
        plan,
        priceArs,
        salesTaxArs,
        paymentFeeArs,
        netArs,
        ...tope,
        henkartMinArs: netArs - tope.aiCapArs,
      }
    }),
    // Cuántos comercios pagan una cuota distinta del catálogo de hoy.
    offCatalogCount: tenantRows.filter(
      row => row.revenueSource !== 'catalog' && row.chargedPriceArs !== row.planPriceArs,
    ).length,
    totalNominalPlanRevenueArs: billable.reduce((sum, row) => sum + row.planPriceArs, 0),
    totalAiCostArs:
      tenantRows.reduce((sum, row) => sum + row.aiCostArs, 0) + deletedTenantsAiCostArs,
    totalCommunicationsCostArs,
    // Ya incluidos en los dos totales de arriba; van aparte para decir cuánto es.
    deletedTenantsAiCostArs,
    deletedTenantsCommunicationsCostArs,
    // Costos fijos compartidos; se asignan a planes, no a comercios.
    infraCostArs,
    storageCostArs,
    totalSharedFixedCostsArs,
    // De dónde salen (panel, environment o default) y cada servicio cargado,
    // para que la pantalla los muestre y los deje editar.
    fixedCostsSource: fixedCosts.source,
    fixedCostLines: fixedCosts.lines.map(({ key, usd, changedByEmail, updatedAt, reason }) => ({
      key,
      usd,
      ars: usd === null ? null : aArs(usd),
      changedByEmail,
      updatedAt,
      reason,
    })),
    totalContributionMarginArs: tenantRows.reduce(
      (sum, row) => sum + row.contributionMarginArs,
      0,
    ),
    unallocatedHistoricalCostsArs:
      deletedTenantsAiCostArs + deletedTenantsCommunicationsCostArs,
    unallocatedSharedFixedCostsArs,
    fixedCostAllocationBasis: 'net_subscription_revenue_share',
    totalEstimatedMarginArs:
      tenantRows.reduce((sum, row) => sum + row.contributionMarginArs, 0) -
      deletedTenantsAiCostArs -
      deletedTenantsCommunicationsCostArs -
      totalSharedFixedCostsArs,
    // La tasa aplicada y su procedencia acompañan cada resultado en ARS.
    usdToArsRate: usdToArs,
    usdToArsBaseCurrency: fxQuote.baseCurrency,
    usdToArsQuoteCurrency: fxQuote.quoteCurrency,
    usdToArsRateSource: fxQuote.source,
    usdToArsRateSourceCode: fxQuote.sourceCode ?? null,
    usdToArsRateSourceUrl: fxQuote.sourceUrl,
    usdToArsRateType: fxQuote.rateType,
    usdToArsRateEffectiveDate: fxQuote.effectiveDate ?? null,
    usdToArsRateEffectiveAgeDays: fxQuote.effectiveAgeDays ?? null,
    usdToArsRateMaxEffectiveAgeDays: fxQuote.maxEffectiveAgeDays ?? null,
    usdToArsRateCapturedAt: fxQuote.capturedAt,
    usdToArsRateChangedBy: fxQuote.changedBy,
    usdToArsRateReason: fxQuote.reason,
    usdToArsRateHistorical: fxQuote.historical,
    usdToArsRateVerified: fxQuote.verified,
    usdToArsRateAsOf: fxAsOf,
    byPlan,
  }

  return {
    period,
    tenants: tenantRows,
    totals,
    lifecycle,
    notes: [
      'estimatedMarginArs por comercio es el margen de contribución estimado: ingreso neto después de IVA y comisión de Mercado Pago, menos IA y comunicaciones atribuibles a ese comercio. No incluye infraestructura ni almacenamiento compartidos.',
      'totals.byPlan agrupa comercios por plan. contributionMarginArs descuenta costos variables; operatingResultArs descuenta además la parte de infraestructura y almacenamiento asignada en proporción al ingreso neto reconocido de cada plan. Es una distribución gerencial, no un costo directo medido.',
      'totalEstimatedMarginArs es el resultado operativo estimado de la plataforma: margen de contribución de comercios no eliminados, menos costos históricos de comercios dados de baja o eliminados y menos infraestructura/almacenamiento compartidos.',
      'Los costos de comercios sin precio o sin suscripción activa no desaparecen: se restan del margen agrupado y del resultado total, aunque estimatedMarginArs individual sea null cuando no existe una cuota contra la cual calcular un margen porcentual.',
      'unpricedTenantCount y unpricedTenantCostArs identifican comercios sin precio cobrable. Su gasto variable se descuenta del resultado total aunque no pueda calcularse un margen individual contra un ingreso inexistente.',
      'chargedPriceArs es lo que paga el comercio: el último cobro que informó Mercado Pago (revenueSource last_charge), si no la cuota de su suscripción (subscription_amount), y solo sin ninguno de los dos el precio de catálogo (catalog). Quien se suscribió antes de un aumento sigue pagando su cuota; offCatalogCount cuenta cuántos pagan una distinta del catálogo de hoy. Un mes pasado no usa un cobro posterior a ese mes; como no hay historial de cuotas, en ese caso usa la cuota y el catálogo vigentes.',
      'netPlanRevenueArs descuenta el IVA incluido en el precio (salesTaxRate) y la comisión de Mercado Pago sobre el cobro entero (paymentFeeRate); aiCostArs suma los impuestos de la factura de Google (providerTaxRate). Son supuestos que el dueño carga en el panel, con autor y motivo (revenueAssumptionLines, source panel); sin cargar, salen de PLAN_PRICE_TAX_RATE, SUBSCRIPTION_PAYMENT_FEE_RATE y AI_PROVIDER_TAX_RATE (environment) o de 21%, 8% y 21% (default). Un mes cerrado usa los vigentes a su cierre.',
      'aiCostArs sale del LIBRO (AiConsumptionLedger), que es la fuente de verdad declarada, y no del contador agregado AiUsage. El contador es una proyección que puede desviarse —hay una auditoría horaria que lo reconstruye desde el libro—, así que un margen calculado contra él cambiaría solo, sin que pase nada en el negocio.',
      'aiCostArs cuenta lo que paga Henkart. El consumo de un comercio con API key propia lo paga el comercio contra Google, así que no entra a este margen; se ve aparte en el reporte de gasto de IA.',
      'marginPercent es el margen sobre lo que paga el comercio, IVA incluido. Un mismo margen en pesos sobre planes distintos son negocios distintos, y en la columna de pesos se ven iguales.',
      'Infraestructura y almacenamiento son costos compartidos estimados. No se asignan a comercios individuales; se distribuyen entre planes en proporción al ingreso neto reconocido para comparar su resultado operativo. El total global descuenta el costo compartido completo una sola vez. Salen de lo que el dueño carga por servicio en el panel (fixedCostsSource panel, el renglón vacío cuenta como cero); sin ninguno cargado, de PLATFORM_INFRA_MONTHLY_COST_USD y PLATFORM_STORAGE_MONTHLY_COST_USD (environment), y sin esas, de tarifas públicas que no son facturas reales (default).',
      'communicationsCostArs por comercio sí es medible: son los correos que salieron a su nombre (el mayor entre lo que cuenta el envío y lo que dejaron órdenes, recuperaciones y lista de deseos). La tarifa por envío es una estimación configurable con EMAIL_COST_USD_PER_SEND. WhatsApp no entra: sale con la cuenta de Meta de cada comercio y se lo cobra Meta a él; whatsappSends es solo el volumen.',
      'Los costos originales se mantienen en USD. Para expresarlos en ARS se usa usdToArsRate y se informa fuente, código, tipo, fecha efectiva, fecha de captura y corte en totals. bcra_api identifica la cotización oficial BCRA REF (Comunicación A 3500, mayorista) y queda congelada por fecha efectiva; platform_setting es un override manual con historial, pero no una fuente externa verificada; environment y legacy_fallback no tienen historial de cambios demostrable y el margen en ARS debe leerse como estimación.',
      'planPriceArs null significa que ese plan todavía no tiene precio cargado en el panel — no se estima uno automáticamente, y mientras esté así el plan no se puede contratar. Sin precio ni cobro informado no hay margen (estimatedMarginArs null).',
      'totalPlanRevenueArs y recognizedPlanRevenueArs estiman ingreso con lo cobrado (chargedPriceArs) cuando subscriptionStatus === active y hay un cobro verificado (importe + fecha) de este mes o del anterior; una cuenta exenta (AI_BILLING_EXEMPT_TENANT_IDS) no suma ingreso; no son conciliación de pagos acreditados. Para ingreso contable real debe agregarse una fuente de pagos/ledger con importe, moneda, período, reembolsos y estado de acreditación. totalNominalPlanRevenueArs conserva el valor de catálogo de los planes configurados.',
      'deletedTenantsAiCostArs y deletedTenantsCommunicationsCostArs son lo que usaron en el período los comercios dados de baja (o que ya no existen). No tienen fila en la tabla, pero Henkart lo pagó: están sumados en totalAiCostArs y totalCommunicationsCostArs, y restados en totalEstimatedMarginArs.',
      'lifecycle.deletedInPeriodApprox es una aproximación (no hay campo deletedAt, se infiere de updatedAt) — no un dato exacto.',
      'lifecycle.activeSubscriptionCount cuenta comercios con subscriptionStatus active. El estado de suscripción es una señal operativa; por sí solo no reemplaza la conciliación de pagos acreditados.',
    ],
  }
}

export default { getPlatformMarginReport }
