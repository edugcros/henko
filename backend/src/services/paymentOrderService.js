import { pasadaProgramada, TRABAJO } from '../utils/candadoDeTrabajos.js'
import Order, { PAYMENT_STATUS, REFUND_STATUS } from '../models/orderModel.js'
import Tenant from '../models/tenantModel.js'
import { Money } from '../utils/money.js'
import { normalizeMpStatus } from './paymentMercadoPagoService.js'
import logger from '../../config/logger.js'

const sanitizeString = (value, fallback = '') => {
  if (typeof value !== 'string') return fallback
  const clean = value.trim()
  return clean || fallback
}

const normalizeEmail = value => sanitizeString(value).toLowerCase()

const canApplyPaymentTransition = (currentStatus, nextStatus) => {
  if (!currentStatus || currentStatus === nextStatus) return true

  const allowedTransitions = {
    [PAYMENT_STATUS.PENDING]: [
      PAYMENT_STATUS.APPROVED,
      PAYMENT_STATUS.REJECTED,
      PAYMENT_STATUS.CANCELLED,
      PAYMENT_STATUS.REFUNDED,
    ],
    [PAYMENT_STATUS.APPROVED]: [PAYMENT_STATUS.REFUNDED],
    [PAYMENT_STATUS.REJECTED]: [],
    [PAYMENT_STATUS.CANCELLED]: [],
    [PAYMENT_STATUS.REFUNDED]: [],
  }

  return allowedTransitions[currentStatus]?.includes(nextStatus) === true
}

/**
 * Comisión real y neto recibido, a partir de la respuesta de un pago de
 * Mercado Pago.
 *
 * Hasta ahora el margen de un producto se calculaba con un porcentaje de
 * comisión cargado a mano en el análisis. Estos son los números que Mercado
 * Pago efectivamente descontó, que es otra cosa: cambian por método de pago,
 * cuotas y acuerdo comercial del vendedor.
 *
 * Dos detalles del dominio que importan:
 *
 * - Solo cuentan las comisiones que paga el VENDEDOR. Mercado Pago informa
 *   también las que absorbe el comprador (fee_payer: 'payer', típicamente el
 *   costo de financiación de las cuotas); sumarlas inflaría el costo del
 *   comercio con plata que nunca puso.
 *
 * - net_received_amount se guarda además de la comisión porque no siempre es
 *   monto menos comisión: retenciones e impuestos aparecen solo ahí.
 *
 * @returns {{ providerFeeCents: number|null, netReceivedCents: number|null }}
 *   null en cada campo que el proveedor no haya informado. Nunca 0: un cero
 *   afirmaría que no hubo comisión, que es distinto de no saberla.
 */
export const extractMercadoPagoFees = mpPayment => {
  const empty = { providerFeeCents: null, netReceivedCents: null }
  if (!mpPayment || typeof mpPayment !== 'object') return empty

  const details = Array.isArray(mpPayment.fee_details) ? mpPayment.fee_details : []

  const collectorFees = details.filter(fee => fee?.fee_payer !== 'payer')

  const feeTotal = collectorFees.reduce((sum, fee) => {
    const amount = Number(fee?.amount)
    return Number.isFinite(amount) && amount > 0 ? sum + amount : sum
  }, 0)

  const net = Number(mpPayment.transaction_details?.net_received_amount)

  return {
    // Sin fee_details no se informó comisión; con detalles que suman 0 sí se
    // informó, y ese 0 es un dato real.
    providerFeeCents: collectorFees.length ? Money.fromDecimal(feeTotal) : null,
    netReceivedCents: Number.isFinite(net) && net >= 0 ? Money.fromDecimal(net) : null,
  }
}

export const applyMercadoPagoStatusToOrder = ({
  order,
  mpStatus,
  providerPaymentId,
  paymentMethodId = null,
  installments = null,
  payerEmail = null,
  statusDetail = null,
  providerRawStatus = null,
  providerFeeCents = null,
  netReceivedCents = null,
}) => {
  const normalizedPaymentStatus = normalizeMpStatus(mpStatus)

  if (!normalizedPaymentStatus) {
    throw new Error(`Estado de Mercado Pago no soportado: ${mpStatus}`)
  }

  if (!canApplyPaymentTransition(order.paymentStatus, normalizedPaymentStatus)) {
    return order
  }

  order.paymentStatus = normalizedPaymentStatus
  order.paymentIntent.status = normalizedPaymentStatus

  if (providerPaymentId) {
    order.paymentIntent.providerPaymentId = String(providerPaymentId)
  }

  if (providerRawStatus || mpStatus) {
    order.paymentIntent.providerRawStatus = sanitizeString(providerRawStatus || mpStatus)
  }

  if (statusDetail) {
    order.paymentIntent.statusDetail = sanitizeString(statusDetail)
  }

  if (paymentMethodId) {
    order.paymentIntent.method = sanitizeString(paymentMethodId).toLowerCase()
  }

  if (installments !== null && installments !== undefined) {
    order.paymentIntent.installments = Number(installments)
  }

  if (payerEmail) {
    order.paymentIntent.payerEmail = normalizeEmail(payerEmail)
  }

  // Comisión real de la pasarela. Solo se escribe cuando el proveedor la
  // informó: pisar un valor conocido con null perdería el dato en cualquier
  // reintento del webhook que llegue sin fee_details.
  if (providerFeeCents !== null && providerFeeCents !== undefined) {
    order.paymentIntent.providerFeeCents = providerFeeCents
  }

  if (netReceivedCents !== null && netReceivedCents !== undefined) {
    order.paymentIntent.netReceivedCents = netReceivedCents
  }

  if (normalizedPaymentStatus === PAYMENT_STATUS.APPROVED && !order.paidAt) {
    order.paidAt = new Date()
    order.paymentError = null
    order.paymentErrorCode = null
  }

  if (normalizedPaymentStatus === PAYMENT_STATUS.REFUNDED) {
    order.refundStatus = REFUND_STATUS.REFUNDED
  }

  if (normalizedPaymentStatus === PAYMENT_STATUS.CANCELLED) {
    order.cancellation.cancelled = true
    order.cancellation.cancelledAt = order.cancellation.cancelledAt || new Date()
    order.cancellation.reason = order.cancellation.reason || 'Cancelado por Mercado Pago'
  }

  order.syncDerivedState?.()
  return order
}

// =====================================================
// RECONCILIACIÓN FINANCIERA DE ÓRDENES
// =====================================================
//
// El único dominio con plata que no tenía ninguna auditoría. La contabilidad
// de IA tiene tres, las suscripciones una, el historial de precios otra; las
// órdenes —donde entra la plata de verdad— no tenían ninguna.
//
// QUÉ MIRA Y POR QUÉ LO MIRA AHÍ
//
// La aritmética interna (productos = original, original - descuento = cobrado)
// ya la impone un pre('save') de orderModel. Igual se vuelve a comprobar acá,
// por dos motivos: el hook solo corre al guardar el documento, así que no dice
// nada de las filas escritas antes de que existiera; y updateOne/bulkWrite
// saltean el middleware de documento por completo. Hoy los tres caminos que lo
// saltean solo tocan fechas y banderas de email, pero eso es una propiedad de
// hoy, no una garantía.
//
// Lo que NADIE miraba es el otro lado: lo que Mercado Pago dice que pasó.
//
// EL AGUJERO CONCRETO: LAS DEVOLUCIONES PARCIALES
//
// Henkart no inicia la devolución en Mercado Pago: el comerciante la ejecuta
// desde el panel del proveedor. En una devolución parcial el pago sigue
// 'approved' y Mercado Pago actualiza transaction_amount_refunded.
//
// La reconciliación ahora guarda ese acumulado en centavos, marca
// REFUND_STATUS.PARTIAL y agrega un evento auditado. Solo lo hace cuando el
// proveedor confirma un acumulado mayor, menor que el importe cobrado y con
// estado 'approved'. No cambia el estado del pago ni repone stock: eso queda
// reservado para el flujo de devolución total ya existente.
//
// Los importes de ventas y ticket promedio descuentan el acumulado registrado.
// La agrupación temporal sigue siendo por fecha de creación de la orden.
//
// Un fallo del proveedor NO cuenta como diferencia: va aparte, en
// `unverifiable`. Si no se pudo preguntar, no se sabe — que es distinto de
// saber que no coincide.

const COBRO_APROBADO = new Set([PAYMENT_STATUS.APPROVED, PAYMENT_STATUS.REFUNDED])

const centavosDeProveedor = valor => {
  const numero = Number(valor)
  return Number.isFinite(numero) && numero >= 0 ? Money.fromDecimal(numero) : null
}

/**
 * Persiste únicamente el acumulado de devoluciones parciales confirmado por
 * Mercado Pago. No inicia devoluciones ni restaura stock: el proveedor devuelve
 * el dinero y este snapshot actualiza el registro financiero de Henkart.
 *
 * El filtro es monotónico: un webhook/reconciliación atrasado nunca puede
 * reemplazar un acumulado mayor por uno menor. La escritura y su auditLog son
 * atómicos e idempotentes.
 */
export const syncPartialRefundFromProvider = async (order, pago, { source = 'system' } = {}) => {
  if (!order?._id || !order?.tenantId) return false
  if (normalizeMpStatus(pago?.status) !== PAYMENT_STATUS.APPROVED) return false

  const refundedAmountCents = centavosDeProveedor(pago?.transaction_amount_refunded)
  const amountCents = Number(order.paymentIntent?.amountCents)

  // Una devolución total debe llegar por el estado terminal 'refunded', que ya
  // activa el flujo existente de reposición de stock. No inferimos ese estado
  // desde un snapshot contradictorio del proveedor.
  if (
    refundedAmountCents === null ||
    refundedAmountCents <= 0 ||
    !Number.isFinite(amountCents) ||
    amountCents <= 0 ||
    refundedAmountCents >= amountCents
  ) {
    return false
  }

  const tenantId = order.tenantId
  const result = await Order.updateOne(
    {
      _id: order._id,
      tenantId,
      paymentStatus: { $in: [PAYMENT_STATUS.PENDING, PAYMENT_STATUS.APPROVED] },
      refundStatus: { $ne: REFUND_STATUS.REFUNDED },
      $or: [
        { 'paymentIntent.refundedAmountCents': { $lt: refundedAmountCents } },
        { 'paymentIntent.refundedAmountCents': { $exists: false } },
      ],
    },
    {
      $set: {
        'paymentIntent.refundedAmountCents': refundedAmountCents,
        refundStatus: REFUND_STATUS.PARTIAL,
      },
      $push: {
        auditLog: {
          action: 'refund_partial',
          performedByRole: 'system',
          reason: 'Devolución parcial confirmada por Mercado Pago',
          metadata: {
            source,
            refundedAmountCents,
            paymentAmountCents: amountCents,
            providerPaymentId: String(pago?.id || order.paymentIntent?.providerPaymentId || ''),
          },
        },
      },
    },
  ).setOptions({ tenantId })

  const modified = Number(result?.modifiedCount ?? result?.nModified ?? result?.n ?? 0) > 0
  if (!modified) return false

  // Los documentos Mongoose pueden seguir teniendo datos anteriores a la
  // escritura atómica. No los marcamos como dirty: un save posterior de otros
  // campos no debe volver a guardar un refundAmount inferior en una carrera.
  // auditOrderFinancials usa lean(), donde sí actualizamos el snapshot local
  // para que la comparación posterior vea el mismo acumulado que quedó en DB.
  if (typeof order.unmarkModified !== 'function') {
    order.paymentIntent.refundedAmountCents = refundedAmountCents
    order.refundStatus = REFUND_STATUS.PARTIAL
  }
  return true
}

/**
 * Las comprobaciones que no necesitan red.
 *
 * @returns {Array<object>} hallazgos; vacío si la orden cierra sola.
 */
export const checkOrderInternals = order => {
  const hallazgos = []
  const pi = order?.paymentIntent || {}

  const anotar = (kind, detalle) => hallazgos.push({ kind, ...detalle })

  const subtotalProductos = (order?.products || []).reduce(
    (suma, linea) => suma + Number(linea?.subtotalCents || 0),
    0,
  )

  if (subtotalProductos !== Number(pi.originalAmountCents)) {
    anotar('products-vs-original', {
      productos: subtotalProductos,
      original: Number(pi.originalAmountCents),
    })
  }

  const descuento = Number(pi.discountAmountCents || 0)

  if (descuento < 0 || descuento > Number(pi.originalAmountCents)) {
    anotar('discount-out-of-range', {
      descuento,
      original: Number(pi.originalAmountCents),
    })
  }

  const esperado = Number(pi.originalAmountCents) - descuento

  if (Number(pi.amountCents) !== esperado) {
    anotar('amount-mismatch', { cobrado: Number(pi.amountCents), esperado })
  }

  // Un pago aprobado sin id del proveedor no se puede auditar nunca más: es
  // plata que entró sin forma de volver a encontrarla del otro lado.
  if (COBRO_APROBADO.has(order?.paymentStatus) && pi.provider !== 'cod') {
    if (!pi.providerPaymentId) anotar('approved-without-provider-id', {})
    if (!order?.paidAt) anotar('approved-without-paid-at', {})
  }

  // Devuelta, con el stock descontado por la venta y nunca devuelto al
  // catálogo. Son unidades que existen en el depósito y que la tienda no
  // puede vender.
  //
  // restoreCommittedStockOnRefundIfNeeded lo hace ahora, pero falla abierto:
  // si la reposición revienta suelta la marca para que el próximo reintento
  // del webhook lo vuelva a intentar, y si el proveedor deja de reintentar la
  // orden se queda así sin que nadie se entere. Eso es exactamente lo que
  // pasó con la orden del 11/09, cuando la reposición directamente no existía.
  if (
    order?.paymentStatus === PAYMENT_STATUS.REFUNDED &&
    order?.stockCommittedAt &&
    !order?.stockRestoredAt
  ) {
    anotar('refunded-without-stock-restore', {
      lineas: (order?.products || []).length,
      unidades: (order?.products || []).reduce(
        (suma, linea) => suma + Number(linea?.count || 0),
        0,
      ),
    })
  }

  const comision = pi.providerFeeCents
  const neto = pi.netReceivedCents
  const cobrado = Number(pi.amountCents)

  if (comision !== null && comision !== undefined) {
    if (Number(comision) < 0 || Number(comision) > cobrado) {
      anotar('fee-out-of-range', { comision: Number(comision), cobrado })
    }
  }

  if (neto !== null && neto !== undefined) {
    if (Number(neto) < 0 || Number(neto) > cobrado) {
      anotar('net-out-of-range', { neto: Number(neto), cobrado })
    }
  }

  // El neto puede ser MENOR que cobrado - comisión, porque hay retenciones e
  // impuestos que solo aparecen en el neto. Mayor no puede ser nunca.
  if (
    comision !== null &&
    comision !== undefined &&
    neto !== null &&
    neto !== undefined &&
    Number(neto) + Number(comision) > cobrado
  ) {
    anotar('net-plus-fee-exceeds-amount', {
      neto: Number(neto),
      comision: Number(comision),
      cobrado,
    })
  }

  return hallazgos
}

/**
 * Compara una orden contra lo que informa Mercado Pago del mismo pago.
 *
 * @param {object} order
 * @param {object} pago respuesta cruda de /v1/payments/{id}
 * @returns {Array<object>}
 */
export const checkOrderAgainstProvider = (order, pago) => {
  const hallazgos = []
  const pi = order?.paymentIntent || {}
  const anotar = (kind, detalle) => hallazgos.push({ kind, ...detalle })

  const estadoProveedor = normalizeMpStatus(pago?.status)

  if (estadoProveedor && estadoProveedor !== order?.paymentStatus) {
    anotar('provider-status-mismatch', {
      henko: order?.paymentStatus,
      proveedor: pago?.status,
      proveedorMapeado: estadoProveedor,
    })
  }

  const montoProveedor = centavosDeProveedor(pago?.transaction_amount)

  if (montoProveedor !== null && montoProveedor !== Number(pi.amountCents)) {
    anotar('provider-amount-mismatch', {
      henko: Number(pi.amountCents),
      proveedor: montoProveedor,
    })
  }

  const netoProveedor = centavosDeProveedor(pago?.transaction_details?.net_received_amount)

  if (
    netoProveedor !== null &&
    pi.netReceivedCents !== null &&
    pi.netReceivedCents !== undefined &&
    netoProveedor !== Number(pi.netReceivedCents)
  ) {
    anotar('provider-net-mismatch', {
      henko: Number(pi.netReceivedCents),
      proveedor: netoProveedor,
    })
  }

  // LA DEVOLUCIÓN PARCIAL. Mercado Pago deja el pago en 'approved' y solo
  // mueve este campo, así que el webhook —que mira el status— no ve nada.
  const devuelto = centavosDeProveedor(pago?.transaction_amount_refunded) || 0
  const devueltoRegistrado = Number(pi.refundedAmountCents || 0)

  if (devuelto > devueltoRegistrado && devuelto < Number(pi.amountCents || 0)) {
    anotar('provider-refund-unrecorded', {
      devueltoEnProveedor: devuelto,
      devueltoRegistrado,
      cobrado: Number(pi.amountCents),
      total: false,
    })
  }

  // Nunca se puede haber devuelto más de lo cobrado. Si pasa, es el proveedor
  // el que no cierra, y hay que mirarlo igual.
  if (montoProveedor !== null && devuelto > montoProveedor) {
    anotar('provider-refund-exceeds-payment', {
      devuelto,
      cobrado: montoProveedor,
    })
  }

  if (
    order?.refundStatus === REFUND_STATUS.REFUNDED &&
    devuelto === 0 &&
    estadoProveedor !== PAYMENT_STATUS.REFUNDED
  ) {
    anotar('refunded-without-provider-refund', {
      henko: order?.refundStatus,
      proveedor: pago?.status,
    })
  }

  return hallazgos
}

/**
 * Pagos de Mercado Pago que nombran a esta orden y que la orden no conoce.
 *
 * EL CASO: processPayment creó el pago y el proceso murió antes de guardar su
 * id. La orden figura pendiente sin `providerPaymentId`, así que ni el webhook
 * por id ni la auditoría de arriba (que solo consulta órdenes con id) la ven, y
 * el comprador está cobrado. El proveedor sí sabe: el pago lleva la orden en
 * `external_reference`.
 *
 * Los rechazados no cuentan: un intento rechazado no es plata cobrada.
 *
 * @param {object} order
 * @param {Array<object>} pagos resultados de buscar por external_reference
 */
export const checkUnlinkedProviderPayments = (order, pagos) => {
  const hallazgos = []

  if (order?.paymentIntent?.providerPaymentId) return hallazgos

  const referencia = String(order?._id || '')

  for (const pago of Array.isArray(pagos) ? pagos : []) {
    if (String(pago?.external_reference || '') !== referencia) continue

    const estado = normalizeMpStatus(pago?.status)

    if (!estado || estado === PAYMENT_STATUS.REJECTED || estado === PAYMENT_STATUS.CANCELLED) {
      continue
    }

    hallazgos.push({
      kind: 'provider-payment-unlinked',
      proveedorPaymentId: String(pago.id),
      proveedor: pago.status,
      montoProveedor: centavosDeProveedor(pago.transaction_amount),
      cobrado: Number(order?.paymentIntent?.amountCents),
    })
  }

  return hallazgos
}

// Una orden con intento de pago que lleva menos que esto sin id puede estar
// simplemente en medio de processPayment.
const HUERFANA_MIN_MS = 15 * 60 * 1000

const esCandidataHuerfana = (orden, ahora = Date.now()) =>
  orden.paymentIntent?.provider === 'mercadopago' &&
  !orden.paymentIntent?.providerPaymentId &&
  orden.paymentStatus === PAYMENT_STATUS.PENDING &&
  Boolean(orden.stockReservedAt || orden.lastPaymentAttemptAt) &&
  ahora - new Date(orden.createdAt).getTime() > HUERFANA_MIN_MS

const ALCANCE = 'worker:order-financial-audit'

const envEnteroPositivo = (nombre, porDefecto) => {
  const valor = Number(process.env[nombre])
  return Number.isFinite(valor) && valor > 0 ? valor : porDefecto
}

/**
 * Recorre las órdenes y devuelve todo lo que no cierra.
 *
 * Compara las órdenes y el proveedor. La única escritura permitida en
 * esta pasada es sincronizar el acumulado parcial confirmado de Mercado Pago;
 * no modifica estados de cobro ni efectos de inventario. Las dependencias de
 * red se inyectan para poder probar la lógica sin tocar Mercado Pago.
 *
 * @returns {Promise<{
 *   checked: number, checkedAgainstProvider: number, balanced: boolean,
 *   findings: Array<object>, unverifiable: Array<object>,
 * }>}
 */
export const auditOrderFinancials = async ({
  tenantId = null,
  since = null,
  limit = 500,
  withProvider = true,
  resolveTenantContext = null,
  fetchProviderPayment = null,
  searchProviderPayments = null,
} = {}) => {
  const filtro = { isDeleted: false }
  if (tenantId) filtro.tenantId = tenantId
  if (since) filtro.createdAt = { $gte: since }

  const ordenes = await Order.find(filtro)
    .sort({ createdAt: -1 })
    .limit(limit)
    .setOptions({ ignoreTenant: !tenantId, platformScope: ALCANCE })
    .lean()

  const findings = []
  const unverifiable = []

  const describir = orden => ({
    orderId: String(orden._id),
    tenantId: orden.tenantId ? String(orden.tenantId) : null,
    orderNumber: orden.idempotencyKey?.slice(-8)?.toUpperCase() || null,
    amountCents: Number(orden.paymentIntent?.amountCents || 0),
  })

  for (const orden of ordenes) {
    for (const hallazgo of checkOrderInternals(orden)) {
      findings.push({ ...describir(orden), ...hallazgo, source: 'internal' })
    }
  }

  if (!withProvider) {
    return {
      checked: ordenes.length,
      checkedAgainstProvider: 0,
      balanced: findings.length === 0,
      findings,
      unverifiable,
    }
  }

  // Solo las que tienen un pago del proveedor al cual preguntarle. Las de
  // efectivo contra entrega no pasan por Mercado Pago.
  const consultables = ordenes.filter(
    o => o.paymentIntent?.provider === 'mercadopago' && o.paymentIntent?.providerPaymentId,
  )

  // Las que cobraron o pudieron cobrar sin que el id llegara a guardarse.
  const huerfanas = ordenes.filter(o => esCandidataHuerfana(o))

  if (!consultables.length && !huerfanas.length) {
    return {
      checked: ordenes.length,
      checkedAgainstProvider: 0,
      balanced: findings.length === 0,
      findings,
      unverifiable,
    }
  }

  // Solo se carga el módulo del proveedor si de verdad hace falta. Con
  // fetchProviderPayment inyectado —las pruebas— no se toca: importarlo
  // arrastraría el SDK de Mercado Pago sin que nadie lo use.
  let traerContexto = resolveTenantContext
  let crearCliente = null

  if (!fetchProviderPayment || (huerfanas.length && !searchProviderPayments)) {
    const config = await import('./paymentTenantConfigService.js')
    traerContexto = traerContexto || config.getTenantMercadoPagoContext
    crearCliente = config.createMercadoPagoPaymentClient
  }

  // Un comercio, un token, un cliente. Resolverlo por orden pediría las
  // credenciales del mismo comercio una vez por orden.
  const porComercio = new Map()

  const agrupar = (orden, tipo) => {
    const clave = String(orden.tenantId)
    if (!porComercio.has(clave)) porComercio.set(clave, { conId: [], sinId: [] })
    porComercio.get(clave)[tipo].push(orden)
  }

  consultables.forEach(orden => agrupar(orden, 'conId'))
  huerfanas.forEach(orden => agrupar(orden, 'sinId'))

  let consultadas = 0

  for (const [comercio, { conId, sinId }] of porComercio) {
    let leerPago = fetchProviderPayment
    let buscarPagos = searchProviderPayments

    const todas = [...conId, ...sinId]

    const necesitaCliente = (conId.length && !leerPago) || (sinId.length && !buscarPagos)

    if (necesitaCliente) {
      try {
        const contexto = await traerContexto(comercio)

        if (!contexto?.accessToken) {
          for (const orden of todas) {
            unverifiable.push({
              ...describir(orden),
              reason: 'sin credenciales de Mercado Pago',
            })
          }
          continue
        }

        const cliente = crearCliente(contexto.accessToken)
        leerPago = leerPago || (({ paymentId }) => cliente.get({ id: paymentId }))
        buscarPagos =
          buscarPagos ||
          (async ({ externalReference }) => {
            const respuesta = await cliente.search({
              options: { external_reference: externalReference },
            })
            return respuesta?.results || []
          })
      } catch (error) {
        for (const orden of todas) {
          unverifiable.push({ ...describir(orden), reason: error.message })
        }
        continue
      }
    }

    for (const orden of conId) {
      try {
        const pago = await leerPago({
          paymentId: orden.paymentIntent.providerPaymentId,
          tenantId: comercio,
        })

        consultadas += 1

        await syncPartialRefundFromProvider(orden, pago, { source: 'reconciliation' })

        for (const hallazgo of checkOrderAgainstProvider(orden, pago)) {
          findings.push({ ...describir(orden), ...hallazgo, source: 'provider' })
        }
      } catch (error) {
        // Que el proveedor no conteste NO es una diferencia. Meterlo en
        // findings convertiría un problema de red en una alarma de plata.
        unverifiable.push({ ...describir(orden), reason: error.message })
      }
    }

    for (const orden of sinId) {
      try {
        const pagos = await buscarPagos({
          externalReference: String(orden._id),
          tenantId: comercio,
        })

        consultadas += 1

        for (const hallazgo of checkUnlinkedProviderPayments(orden, pagos)) {
          findings.push({ ...describir(orden), ...hallazgo, source: 'provider' })
        }
      } catch (error) {
        unverifiable.push({ ...describir(orden), reason: error.message })
      }
    }
  }

  return {
    checked: ordenes.length,
    checkedAgainstProvider: consultadas,
    balanced: findings.length === 0,
    findings,
    unverifiable,
  }
}

let cicloRef = null
let arranqueRef = null

// TIENDAS QUE COBRAN SIN LA CLAVE DE WEBHOOKS
//
// Sin la clave secreta de webhooks de su aplicación de Mercado Pago, la firma de cada aviso de
// esa tienda no se puede verificar y el aviso se rechaza (401). Las tarjetas aprobadas en el
// momento se registran igual, pero todo lo que Mercado Pago confirma después —un pago en
// efectivo, uno en revisión, una devolución, un contracargo— no llega nunca: la orden sigue
// como pendiente y nadie se entera.
//
// Hoy no se puede activar Mercado Pago sin la clave (paymentConfigCtrl), pero las tiendas
// configuradas antes de esa regla siguen activas sin ella. La única que puede arreglarlo es
// la tienda, pegando la clave en su panel; lo que hace falta es que alguien se lo diga.
//
// Se avisa a la plataforma una vez por semana por tienda, no en cada pasada de seis horas.
const AVISO_SIN_CLAVE_CADA_MS = 7 * 24 * 60 * 60 * 1000

export const notifyTenantsWithoutWebhookSecret = async ({ ahora = new Date() } = {}) => {
  const tiendas = await Tenant.find({
    status: 'active',
    'integrations.mercadopago.isEnabled': true,
    'integrations.mercadopago.webhookSecret': { $in: [null, ''] },
    $or: [
      { 'integrations.mercadopago.webhookSecretMissingNotifiedAt': null },
      {
        'integrations.mercadopago.webhookSecretMissingNotifiedAt': {
          $lt: new Date(ahora.getTime() - AVISO_SIN_CLAVE_CADA_MS),
        },
      },
    ],
  })
    .select('_id name slug integrations.mercadopago.mode')
    .limit(200)
    .lean()

  if (!tiendas.length) return { sent: false, reason: 'nada', tiendas: 0 }

  logger.warn('[ORDENES] Tiendas con Mercado Pago activo y sin clave de webhooks', {
    tiendas: tiendas.map(t => t.slug),
  })

  const { notifyTenantsWithoutWebhookSecret: enviar } = await import('./ai/aiBudgetNotifier.js')
  const resultado = await enviar(tiendas)

  if (resultado?.sent) {
    await Tenant.updateMany(
      { _id: { $in: tiendas.map(t => t._id) } },
      { $set: { 'integrations.mercadopago.webhookSecretMissingNotifiedAt': ahora } },
    )
  }

  return { ...resultado, tiendas: tiendas.length }
}

export const runOrderReconciliation = async ({ since = null } = {}) => {
  try {
    // Por defecto solo las de los últimos 30 días: una devolución parcial
    // vieja ya se detectó en su momento, y preguntarle al proveedor por el
    // historial entero en cada pasada es una llamada por orden sin fecha de
    // vencimiento.
    const dias = envEnteroPositivo('ORDER_RECONCILIATION_DAYS', 30)
    const desde = since || new Date(Date.now() - dias * 86400000)

    // Antes de auditar, así la auditoría ve las órdenes ya terminadas. Import
    // dinámico por lo mismo que el SDK: este módulo lo importan muchos.
    try {
      const { recoverInterruptedPayments } = await import('../controller/paymentController.js')
      const recuperacion = await recoverInterruptedPayments()

      if (recuperacion.revisadas) {
        logger.warn('[ORDENES] Había pagos aprobados a medias', recuperacion)
      }
    } catch (error) {
      logger.error('[ORDENES] No se pudieron recuperar los pagos a medias', {
        error: error.message,
      })
    }

    // Barrido de los avisos de pago muertos que quedaron sin avisar por la pausa de una hora
    // entre correos. Aparte, para que un fallo acá no se lleve puesta la auditoría.
    try {
      const { notifyDeadPaymentEvents } = await import('./paymentWebhookInboxService.js')
      await notifyDeadPaymentEvents({ barrido: true })
    } catch (error) {
      logger.error('[ORDENES] No se pudo barrer los avisos de pago muertos', {
        error: error.message,
      })
    }

    try {
      await notifyTenantsWithoutWebhookSecret()
    } catch (error) {
      logger.error('[ORDENES] No se pudo revisar las tiendas sin clave de webhooks', {
        error: error.message,
      })
    }

    const auditoria = await auditOrderFinancials({ since: desde })

    if (auditoria.balanced && !auditoria.unverifiable.length) {
      logger.info('[ORDENES] Todo cierra contra Mercado Pago', {
        revisadas: auditoria.checked,
        consultadasAlProveedor: auditoria.checkedAgainstProvider,
      })
      return auditoria
    }

    if (auditoria.unverifiable.length) {
      logger.warn('[ORDENES] Hubo órdenes que no se pudieron verificar', {
        cantidad: auditoria.unverifiable.length,
        motivos: [...new Set(auditoria.unverifiable.map(u => u.reason))].slice(0, 5),
      })
    }

    if (!auditoria.balanced) {
      logger.error('[ORDENES] Hay órdenes que no cierran', {
        revisadas: auditoria.checked,
        diferencias: auditoria.findings.length,
        porTipo: auditoria.findings.reduce((acc, f) => {
          acc[f.kind] = (acc[f.kind] || 0) + 1
          return acc
        }, {}),
        detalle: auditoria.findings.slice(0, 20),
      })

      const { notifyOrderReconciliation } = await import('./ai/aiBudgetNotifier.js')
      await notifyOrderReconciliation(auditoria)
    }

    return auditoria
  } catch (error) {
    logger.error('[ORDENES] La reconciliación falló', { error: error.message })
    return null
  }
}

export const startOrderReconciliation = ({ logger: log = logger } = {}) => {
  if (process.env.ORDER_RECONCILIATION_ENABLED === 'false') {
    log.info?.('[ORDENES] Reconciliación automática deshabilitada')
    return
  }

  if (cicloRef) return

  // Cada seis horas: cada pasada es una llamada a Mercado Pago por orden
  // reciente, y una devolución parcial no es una urgencia de minutos.
  const intervalMs = envEnteroPositivo('ORDER_RECONCILIATION_INTERVAL_MS', 6 * 60 * 60 * 1000)
  const arranqueMs = envEnteroPositivo('ORDER_RECONCILIATION_ON_START_MS', 240 * 1000)

  arranqueRef = setTimeout(() => {
    pasadaProgramada(TRABAJO.ORDENES, runOrderReconciliation, intervalMs).catch(error => {
      log.error?.('[ORDENES] La pasada de arranque falló', { error: error.message })
    })
  }, arranqueMs)

  arranqueRef.unref?.()

  cicloRef = setInterval(() => {
    pasadaProgramada(TRABAJO.ORDENES, runOrderReconciliation, intervalMs).catch(error => {
      log.error?.('[ORDENES] El ciclo falló', { error: error.message })
    })
  }, intervalMs)

  cicloRef.unref?.()

  log.info?.('[ORDENES] Reconciliación automática iniciada', {
    intervalHours: Math.round(intervalMs / 3600000),
    primeraPasadaEnSegundos: Math.round(arranqueMs / 1000),
  })
}

export const stopOrderReconciliation = () => {
  if (arranqueRef) {
    clearTimeout(arranqueRef)
    arranqueRef = null
  }

  if (cicloRef) {
    clearInterval(cicloRef)
    cicloRef = null
  }
}
