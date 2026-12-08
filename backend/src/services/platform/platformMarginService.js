// 📁 src/services/platform/platformMarginService.js
//
// Rentabilidad gerencial estimada de HENKO por comercio y por plan.
// El ingreso se infiere de suscripciones activas y del importe de Mercado Pago
// disponible (no reemplaza un libro de cobros acreditados). El costo de IA se
// imputa desde AiConsumptionLedger a tarifa de catálogo, con los impuestos del
// proveedor configurados; no es una conciliación de factura. BYOK no es gasto
// de HENKO. Las comunicaciones usan volumen de envíos medido × tarifa estimada.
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
import WishlistPromotionNotification from '../../models/wishlistPromotionNotificationModel.js'
import CommunicationSpendOperation from '../../models/communicationSpendOperationModel.js'
import { getCurrentPeriod } from '../ai/aiBudgetService.js'
import { getPeriodSpendByTenant } from '../ai/aiSpendReportService.js'
import {
  getEmailCostPerSendUsd,
  getPlanCommunicationsUsdCeiling,
  getNetRevenueArs,
  getPlanMonthlyPriceArs,
  getLastChargeTime,
  getPeriodAllowance,
  isBillingExemptTenant,
  getRevenueAssumptions,
  getUsdToArsQuote,
  getPlatformMonthlyInfraCostUsd,
  getPlatformMonthlyStorageCostUsd,
  getWhatsappCostPerSendUsd,
} from '../ai/aiPlanPolicy.js'

// Comunicaciones se calcula con tarifas por envío que suelen ser fracciones
// de centavo (ej. $0.001/email) — redondear a 2 decimales antes de sumar
// volumen puede colapsar el resultado a $0 incluso con volumen real
// (confirmado: 2 envíos × $0.001 = $0.002, que round2 lleva a $0.00).
/** @param {number} value @returns {number} */
const round4 = value => Math.round(value * 10000) / 10000

const lookupCommunicationTracking = period => [
  {
    $lookup: {
      // El primer registro durable, no AiUsage (una proyección que puede
      // reconstruirse o limpiarse), es el corte entre histórico y tracking nuevo.
      from: 'communicationspendoperations',
      let: { tenant: '$tenantId' },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [{ $eq: ['$tenantId', '$$tenant'] }, { $eq: ['$period', period] }],
            },
          },
        },
        { $group: { _id: null, startedAt: { $min: '$startedAt' } } },
      ],
      as: 'communicationTracking',
    },
  },
  {
    $addFields: {
      communicationsTrackingStartedAt: {
        $ifNull: [{ $arrayElemAt: ['$communicationTracking.startedAt', 0] }, null],
      },
    },
  },
]

const onlyPreTrackingSends = sentAtField => ({
  $match: {
    $or: [
      { communicationsTrackingStartedAt: null },
      { $expr: { $lt: [sentAtField, '$communicationsTrackingStartedAt'] } },
    ],
  },
})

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
 * @param {string} [period] Mes del reporte en formato YYYY-MM.
 * @returns {Promise<object>} Reporte de margen estimado de plataforma.
 */
export const getPlatformMarginReport = async (period = getCurrentPeriod()) => {
  const range = parsePeriodRange(period)

  const [allTenants, spendRows, emailOrderRows, adminEmailOrderRows, recoveryRows, wishlistRows, trackedCommunicationRows] = await Promise.all([
    Tenant.find({})
      .select(
        'name plan status subscriptionStatus createdAt updatedAt ' +
          'integrations.subscriptionMercadoPago.amountArs ' +
          'integrations.subscriptionMercadoPago.lastPaymentAmountArs ' +
          'integrations.subscriptionMercadoPago.lastPaymentAmountAt',
      )
      .lean(),
    // La IA se toma del ledger; comunicaciones nuevas de su registro durable
    // por envío. Los datos históricos se reconstruyen solo antes del tracking.
    getPeriodSpendByTenant(period),
    range
      ? Order.aggregate([
          { $match: { emailSent: true } },
          { $addFields: { sentAtForMargin: { $ifNull: ['$emailSentAt', '$createdAt'] } } },
          { $match: { sentAtForMargin: { $gte: range.start, $lt: range.end } } },
          ...lookupCommunicationTracking(period),
          onlyPreTrackingSends('$sentAtForMargin'),
          { $group: { _id: '$tenantId', count: { $sum: 1 } } },
        ]).option({ ignoreTenant: true, platformScope: 'platform:margen' })
      : Promise.resolve([]),
    range
      ? Order.aggregate([
          { $match: { adminEmailSent: true } },
          { $addFields: { sentAtForMargin: { $ifNull: ['$adminEmailSentAt', '$createdAt'] } } },
          { $match: { sentAtForMargin: { $gte: range.start, $lt: range.end } } },
          ...lookupCommunicationTracking(period),
          onlyPreTrackingSends('$sentAtForMargin'),
          { $group: { _id: '$tenantId', count: { $sum: 1 } } },
        ]).option({ ignoreTenant: true, platformScope: 'platform:margen' })
      : Promise.resolve([]),
    range
      ? AiCartRecovery.aggregate([
          { $match: { sentAt: { $gte: range.start, $lt: range.end } } },
          ...lookupCommunicationTracking(period),
          onlyPreTrackingSends('$sentAt'),
          { $group: { _id: { tenantId: '$tenantId', channel: '$channel' }, count: { $sum: 1 } } },
        ]).option({ ignoreTenant: true, platformScope: 'platform:margen' })
      : Promise.resolve([]),
    range
      ? WishlistPromotionNotification.aggregate([
          { $match: { status: 'sent', sentAt: { $gte: range.start, $lt: range.end } } },
          ...lookupCommunicationTracking(period),
          onlyPreTrackingSends('$sentAt'),
          { $group: { _id: { tenantId: '$tenantId', channel: 'email' }, count: { $sum: 1 } } },
        ]).option({ ignoreTenant: true, platformScope: 'platform:margen' })
      : Promise.resolve([]),
    CommunicationSpendOperation.aggregate([
      { $match: { period, status: { $in: ['sent', 'assumed_sent'] } } },
      {
        $group: {
          _id: { tenantId: '$tenantId', channel: '$channel' },
          count: { $sum: 1 },
          costUsd: { $sum: '$estimatedCostUsd' },
        },
      },
    ]).option({ ignoreTenant: true, platformScope: 'platform:margen' }),
  ])

  const tenants = allTenants.filter(tenant => tenant.status !== 'deleted')

  // Lo que paga HENKO por ese comercio. Con key propia el costo es del
  // comercio y no entra al margen de la plataforma: no lo paga HENKO.
  const costByTenant = new Map(
    spendRows.map(row => [String(row.tenantId), row.platformCostUsd || 0]),
  )

  const emailSendsByTenant = new Map(emailOrderRows.map(row => [String(row._id), row.count || 0]))
  const adminEmailSendsByTenant = new Map(
    adminEmailOrderRows.map(row => [String(row._id), row.count || 0]),
  )
  const recoveryEmailByTenant = new Map()
  const recoveryWhatsappByTenant = new Map()
  const wishlistEmailByTenant = new Map(
    wishlistRows.map(row => [String(row._id?.tenantId || ''), row.count || 0]),
  )
  const trackedEmailByTenant = new Map()
  const trackedWhatsappByTenant = new Map()
  const trackedCommunicationCostByTenant = new Map()

  for (const row of recoveryRows) {
    const tenantKey = String(row._id?.tenantId || '')
    if (!tenantKey) continue
    if (row._id.channel === 'email') {
      recoveryEmailByTenant.set(tenantKey, (recoveryEmailByTenant.get(tenantKey) || 0) + row.count)
    } else if (row._id.channel === 'whatsapp') {
      recoveryWhatsappByTenant.set(tenantKey, (recoveryWhatsappByTenant.get(tenantKey) || 0) + row.count)
    }
  }

  for (const row of trackedCommunicationRows) {
    const tenantKey = String(row._id?.tenantId || '')
    if (!tenantKey) continue
    if (row._id.channel === 'email') {
      trackedEmailByTenant.set(tenantKey, (trackedEmailByTenant.get(tenantKey) || 0) + row.count)
    } else if (row._id.channel === 'whatsapp') {
      trackedWhatsappByTenant.set(tenantKey, (trackedWhatsappByTenant.get(tenantKey) || 0) + row.count)
    }
    trackedCommunicationCostByTenant.set(
      tenantKey,
      (trackedCommunicationCostByTenant.get(tenantKey) || 0) + Number(row.costUsd || 0),
    )
  }

  const emailCostPerSend = getEmailCostPerSendUsd()
  const whatsappCostPerSend = getWhatsappCostPerSendUsd()

  // El reporte trabaja en PESOS, que es la moneda del negocio: HENKO cobra en
  // pesos. Los costos llegan en dólares (Google, Replicate, SendGrid, Meta) y se
  // convierten acá. Antes pasaba al revés —el precio del plan se convertía a
  // dólares— y por eso el margen se corría solo cada vez que se movía el cambio,
  // sin que nada avisara.
  // Los períodos cerrados usan el último tipo de cambio registrado en
  // PlatformAiSetting hasta el cierre de ese mes. El período en curso usa la
  // última configuración disponible a la fecha de consulta.
  const fxAsOf =
    period === getCurrentPeriod() || !range ? new Date() : new Date(range.end.getTime() - 1)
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

  const {
    salesTaxRate,
    paymentFeeRate,
    providerTaxRate,
    includedRevenueShare,
    aiRevenueShare,
    communicationsRevenueShare,
  } = getRevenueAssumptions()

  const tenantRows = tenants.map(tenant => {
    const tenantKey = String(tenant._id)
    const planPriceArs = getPlanMonthlyPriceArs(tenant.plan)
    const lastVerifiedChargeAt = getLastChargeTime(tenant)
    const subscriptionPaid =
      tenant.subscriptionStatus === 'active' &&
      !isBillingExemptTenant(tenant) &&
      Number.isFinite(lastVerifiedChargeAt) &&
      getPeriodAllowance(tenant, { period }).fraction > 0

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

    // Solo se estima ingreso para una suscripción cuyo estado figura activo. No
    // sustituye un libro de pagos acreditados.
    const recognizedPlanRevenueArs =
      subscriptionPaid && chargedPriceArs !== null ? chargedPriceArs : 0
    // Lo que queda después del IVA incluido en el precio y de la comisión de
    // Mercado Pago. El margen se calculaba sobre el precio con IVA: un comercio
    // podía figurar rentable dejando, en realidad, menos de lo que costaba.
    const netPlanRevenueArs = Math.round(getNetRevenueArs(recognizedPlanRevenueArs))
    // La factura de Google llega con impuestos; el libro registra precio de lista.
    const aiCostUsd = Number(costByTenant.get(tenantKey) || 0) * (1 + providerTaxRate)

    const legacyEmailSends =
      (emailSendsByTenant.get(tenantKey) || 0) +
      (adminEmailSendsByTenant.get(tenantKey) || 0) +
      (recoveryEmailByTenant.get(tenantKey) || 0) +
      (wishlistEmailByTenant.get(tenantKey) || 0)
    const legacyWhatsappSends = recoveryWhatsappByTenant.get(tenantKey) || 0
    const trackedEmailSends = trackedEmailByTenant.get(tenantKey) || 0
    const trackedWhatsappSends = trackedWhatsappByTenant.get(tenantKey) || 0
    const emailSends = legacyEmailSends + trackedEmailSends
    const whatsappSends = legacyWhatsappSends + trackedWhatsappSends
    const legacyCommunicationsCostUsd =
      legacyEmailSends * Number(emailCostPerSend) +
      legacyWhatsappSends * Number(whatsappCostPerSend)
    const communicationsCostUsd = round4(
      legacyCommunicationsCostUsd + Number(trackedCommunicationCostByTenant.get(tenantKey) || 0),
    )

    const aiCostArs = aArs(aiCostUsd)
    const communicationsCostArs = aArs(communicationsCostUsd)

    // El 65%–70% es un presupuesto TOTAL de beneficios variables, no solo IA.
    // La división por defecto reserva 60% del neto para IA y 5% para comunicaciones.
    const aiBudgetArs = Math.round(netPlanRevenueArs * aiRevenueShare)
    const communicationsBudgetUsd =
      recognizedPlanRevenueArs > 0 && chargedPriceArs !== null
        ? getPlanCommunicationsUsdCeiling(tenant.plan, { priceArs: chargedPriceArs })
        : null
    const communicationsBudgetArs =
      communicationsBudgetUsd === null ? null : aArs(communicationsBudgetUsd)
    const includedVariableBenefitsBudgetArs = Math.round(
      netPlanRevenueArs * includedRevenueShare,
    )
    const variableBenefitsCostArs = aiCostArs + communicationsCostArs
    const aiBudgetExceeded = aiCostArs > aiBudgetArs
    const communicationsBudgetExceeded =
      communicationsBudgetArs !== null && communicationsCostArs > communicationsBudgetArs
    const variableBenefitsBudgetExceeded =
      includedVariableBenefitsBudgetArs > 0 &&
      variableBenefitsCostArs > includedVariableBenefitsBudgetArs
    const variableBenefitsUtilizationPercent =
      includedVariableBenefitsBudgetArs > 0
        ? Math.round((variableBenefitsCostArs / includedVariableBenefitsBudgetArs) * 1000) / 10
        : null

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
      subscriptionPaid,
      revenueBasis: subscriptionPaid ? 'verified_active_subscription' : 'no_verified_active_subscription',
      aiCostArs,
      aiBudgetArs,
      aiBudgetExceeded,
      communicationsBudgetArs,
      communicationsBudgetExceeded,
      includedVariableBenefitsBudgetArs,
      variableBenefitsCostArs,
      variableBenefitsBudgetExceeded,
      variableBenefitsUtilizationPercent,
      emailSends,
      whatsappSends,
      legacyEmailSends,
      legacyWhatsappSends,
      trackedEmailSends,
      trackedWhatsappSends,
      communicationsCostArs,
      contributionMarginArs,
      estimatedMarginArs,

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
  // ya no está activa: el consumo que HENKO pagó no desaparece con una baja.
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
      aiBudgetArs: 0,
      communicationsBudgetArs: 0,
      includedVariableBenefitsBudgetArs: 0,
      variableBenefitsCostArs: 0,
      aiBudgetExceededCount: 0,
      communicationsBudgetExceededCount: 0,
      variableBenefitsBudgetExceededCount: 0,
      communicationsCostArs: 0,
      contributionMarginArs: 0,
      revenueRecognizedAiCostArs: 0,
      revenueRecognizedContributionMarginArs: 0,
      nominalPlanRevenueArs: 0,
    })

    group.tenantCount += 1
    if (row.subscriptionPaid) group.activeSubscriptionCount += 1
    if (row.recognizedPlanRevenueArs > 0) {
      group.revenueRecognizedSubscriptionCount += 1
      group.revenueRecognizedAiCostArs += row.aiCostArs
      group.revenueRecognizedContributionMarginArs += row.contributionMarginArs
    }
    group.grossPlanRevenueArs += row.recognizedPlanRevenueArs
    group.netPlanRevenueArs += row.netPlanRevenueArs
    group.taxesAndFeesArs += row.taxesAndFeesArs
    group.aiCostArs += row.aiCostArs
    group.aiBudgetArs += row.aiBudgetArs
    group.communicationsBudgetArs += row.communicationsBudgetArs || 0
    group.includedVariableBenefitsBudgetArs += row.includedVariableBenefitsBudgetArs
    group.variableBenefitsCostArs += row.variableBenefitsCostArs
    if (row.aiBudgetExceeded) group.aiBudgetExceededCount += 1
    if (row.communicationsBudgetExceeded) group.communicationsBudgetExceededCount += 1
    if (row.variableBenefitsBudgetExceeded) group.variableBenefitsBudgetExceededCount += 1
    group.communicationsCostArs += row.communicationsCostArs
    group.contributionMarginArs += row.contributionMarginArs
    group.nominalPlanRevenueArs += row.planPriceArs ?? 0
    return acc
  }, {})

  // LO QUE GASTARON LOS COMERCIOS DADOS DE BAJA.
  //
  // No tienen fila (no pagan ni se les puede gobernar), pero la IA y los
  // envíos que usaron antes de irse los pagó HENKO igual. Sin sumarlos acá, el
  // margen total salía mejor de lo que fue: en 2026-12 un comercio dado de baja
  // tenía ARS 14 en el reporte de gasto que el margen no contaba. Va también
  // lo que figure en el libro para un comercio que ya no existe.
  const conFila = new Set(tenants.map(tenant => String(tenant._id)))
  const deBaja = tenantKey => tenantKey && !conFila.has(tenantKey)
  const deletedAiCostUsd = spendRows
    .filter(row => row.tenantId && deBaja(String(row.tenantId)))
    .reduce((sum, row) => sum + (Number(row.platformCostUsd) || 0) * (1 + providerTaxRate), 0)
  const deletedLegacyEmailSends = [
    ...emailSendsByTenant,
    ...adminEmailSendsByTenant,
    ...recoveryEmailByTenant,
    ...wishlistEmailByTenant,
  ]
    .filter(([tenantKey]) => deBaja(tenantKey))
    .reduce((sum, [, count]) => sum + count, 0)
  const deletedLegacyWhatsappSends = [...recoveryWhatsappByTenant]
    .filter(([tenantKey]) => deBaja(tenantKey))
    .reduce((sum, [, count]) => sum + count, 0)
  const deletedTrackedCommunicationCostUsd = [...trackedCommunicationCostByTenant]
    .filter(([tenantKey]) => deBaja(tenantKey))
    .reduce((sum, [, cost]) => sum + Number(cost || 0), 0)
  const deletedTenantsAiCostArs = aArs(deletedAiCostUsd)
  const deletedTenantsCommunicationsCostArs = aArs(
    round4(
      deletedLegacyEmailSends * Number(emailCostPerSend) +
        deletedLegacyWhatsappSends * Number(whatsappCostPerSend) +
        deletedTrackedCommunicationCostUsd,
    ),
  )

  const infraCostUsd = getPlatformMonthlyInfraCostUsd()
  const storageCostUsd = getPlatformMonthlyStorageCostUsd()

  const infraCostArs = aArs(infraCostUsd)
  const storageCostArs = aArs(storageCostUsd)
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
    const [, group] = plansWithRevenue[index]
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
    group.variableBenefitsUtilizationPercent =
      group.includedVariableBenefitsBudgetArs > 0
        ? Math.round((group.variableBenefitsCostArs / group.includedVariableBenefitsBudgetArs) * 1000) / 10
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
    activeSubscriptionCount: tenantRows.filter(row => row.subscriptionPaid).length,
  }

  const unprofitable = tenantRows.filter(row => row.unprofitable)
  const unpricedTenants = tenantRows.filter(row => row.chargedPriceArs === null)
  const unpricedTenantCostArs = unpricedTenants.reduce(
    (sum, row) => sum + row.aiCostArs + row.communicationsCostArs,
    0,
  )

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
    // Con qué supuestos: se mueven por entorno cuando haya liquidación y factura reales.
    salesTaxRate,
    paymentFeeRate,
    providerTaxRate,
    // Cuántos comercios pagan una cuota distinta del catálogo de hoy.
    offCatalogCount: tenantRows.filter(
      row => row.revenueSource !== 'catalog' && row.chargedPriceArs !== row.planPriceArs,
    ).length,
    totalNominalPlanRevenueArs: billable.reduce((sum, row) => sum + row.planPriceArs, 0),
    totalAiCostArs:
      tenantRows.reduce((sum, row) => sum + row.aiCostArs, 0) + deletedTenantsAiCostArs,
    totalCommunicationsCostArs,
    totalVariableBenefitsCostArs:
      tenantRows.reduce((sum, row) => sum + row.variableBenefitsCostArs, 0) +
      deletedTenantsAiCostArs +
      deletedTenantsCommunicationsCostArs,
    totalVariableBenefitsBudgetArs: tenantRows.reduce(
      (sum, row) => sum + row.includedVariableBenefitsBudgetArs,
      0,
    ),
    variableBenefitsBudgetExceededCount: tenantRows.filter(
      row => row.variableBenefitsBudgetExceeded,
    ).length,
    aiBudgetExceededCount: tenantRows.filter(row => row.aiBudgetExceeded).length,
    communicationsBudgetExceededCount: tenantRows.filter(
      row => row.communicationsBudgetExceeded,
    ).length,
    includedRevenueShare,
    aiRevenueShare,
    communicationsRevenueShare,
    // Ya incluidos en los dos totales de arriba; van aparte para decir cuánto es.
    deletedTenantsAiCostArs,
    deletedTenantsCommunicationsCostArs,
    // Costos fijos compartidos; se asignan a planes, no a comercios.
    infraCostArs,
    storageCostArs,
    totalSharedFixedCostsArs,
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
      'estimatedMarginArs por comercio es el margen de contribución estimado: ingreso neto después de IVA y comisión de Mercado Pago, menos IA y comunicaciones atribuibles a ese comercio. Las comunicaciones nuevas salen de CommunicationSpendOperation; el histórico anterior al inicio de esa instrumentación se reconstruye desde Order, AiCartRecovery y WishlistPromotionNotification. No incluye infraestructura ni almacenamiento compartidos.',
      'totals.byPlan agrupa comercios por plan. contributionMarginArs descuenta costos variables; operatingResultArs descuenta además la parte de infraestructura y almacenamiento asignada en proporción al ingreso neto reconocido de cada plan. Es una distribución gerencial, no un costo directo medido.',
      'totalEstimatedMarginArs es el resultado operativo estimado de la plataforma: margen de contribución de comercios no eliminados, menos costos históricos de comercios dados de baja o eliminados y menos infraestructura/almacenamiento compartidos.',
      'Los costos de comercios sin precio o sin suscripción activa no desaparecen: se restan del margen agrupado y del resultado total, aunque estimatedMarginArs individual sea null cuando no existe una cuota contra la cual calcular un margen porcentual.',
      'unpricedTenantCount y unpricedTenantCostArs identifican comercios sin precio cobrable. Su gasto variable se descuenta del resultado total aunque no pueda calcularse un margen individual contra un ingreso inexistente.',
      'chargedPriceArs es lo que paga el comercio: el último cobro que informó Mercado Pago (revenueSource last_charge), si no la cuota de su suscripción (subscription_amount), y solo sin ninguno de los dos el precio de catálogo (catalog). Quien se suscribió antes de un aumento sigue pagando su cuota; offCatalogCount cuenta cuántos pagan una distinta del catálogo de hoy. Un mes pasado no usa un cobro posterior a ese mes; como no hay historial de cuotas, en ese caso usa la cuota y el catálogo vigentes.',
      'netPlanRevenueArs descuenta el IVA incluido en el precio (salesTaxRate) y la comisión de Mercado Pago sobre el cobro entero (paymentFeeRate); aiCostArs suma los impuestos de la factura de Google (providerTaxRate). Son supuestos configurables con PLAN_PRICE_TAX_RATE, SUBSCRIPTION_PAYMENT_FEE_RATE y AI_PROVIDER_TAX_RATE: cargar los reales de la liquidación y la factura.',
      'aiCostArs sale del LIBRO (AiConsumptionLedger), que es la fuente de verdad declarada, y no del contador agregado AiUsage. El contador es una proyección que puede desviarse —hay una auditoría horaria que lo reconstruye desde el libro—, así que un margen calculado contra él cambiaría solo, sin que pase nada en el negocio.',
      'aiCostArs cuenta lo que paga HENKO. El consumo de un comercio con API key propia lo paga el comercio contra Google, así que no entra a este margen; se ve aparte en el reporte de gasto de IA.',
      'marginPercent es el margen sobre lo que paga el comercio, IVA incluido. Un mismo margen en pesos sobre planes distintos son negocios distintos, y en la columna de pesos se ven iguales.',
      'Infraestructura y almacenamiento son costos compartidos estimados. No se asignan a comercios individuales; se distribuyen entre planes en proporción al ingreso neto reconocido para comparar su resultado operativo. El total global descuenta el costo compartido completo una sola vez. Los importes por defecto provienen de tarifas públicas y no son facturas reales; reemplazarlos por PLATFORM_INFRA_MONTHLY_COST_USD y PLATFORM_STORAGE_MONTHLY_COST_USD cuando estén disponibles las facturas.',
      'communicationsCostArs por comercio se atribuye a partir de CommunicationSpendOperation para los envíos instrumentados y del histórico disponible para los anteriores. El costo unitario sigue siendo estimado a partir de tarifas configuradas de SendGrid/Meta WhatsApp, no una factura conciliada; se configura con EMAIL_COST_USD_PER_SEND / WHATSAPP_COST_USD_PER_SEND.',
      'Los costos originales se mantienen en USD. Para expresarlos en ARS se usa usdToArsRate y se informa fuente, código, tipo, fecha efectiva, fecha de captura y corte en totals. bcra_api identifica la cotización oficial BCRA REF (Comunicación A 3500, mayorista) y queda congelada por fecha efectiva; platform_setting es un override manual con historial, pero no una fuente externa verificada; environment y legacy_fallback no tienen historial de cambios demostrable y el margen en ARS debe leerse como estimación.',
      'planPriceArs null significa que ese plan todavía no tiene precio cargado en el panel — no se estima uno automáticamente, y mientras esté así el plan no se puede contratar. Sin precio ni cobro informado no hay margen (estimatedMarginArs null).',
      'totalPlanRevenueArs y recognizedPlanRevenueArs estiman ingreso con lo cobrado (chargedPriceArs) cuando subscriptionStatus === active; no son conciliación de pagos acreditados. Para ingreso contable real debe agregarse una fuente de pagos/ledger con importe, moneda, período, reembolsos y estado de acreditación. totalNominalPlanRevenueArs conserva el valor de catálogo de los planes configurados.',
      'deletedTenantsAiCostArs y deletedTenantsCommunicationsCostArs son lo que usaron en el período los comercios dados de baja (o que ya no existen). No tienen fila en la tabla, pero HENKO lo pagó: están sumados en totalAiCostArs y totalCommunicationsCostArs, y restados en totalEstimatedMarginArs.',
      'lifecycle.deletedInPeriodApprox es una aproximación (no hay campo deletedAt, se infiere de updatedAt) — no un dato exacto.',
      'lifecycle.activeSubscriptionCount cuenta comercios con subscriptionStatus active. El estado de suscripción es una señal operativa; por sí solo no reemplaza la conciliación de pagos acreditados.',
    ],
  }
}

export default { getPlatformMarginReport }
