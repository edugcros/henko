// 📁 src/services/subscriptionPaymentService.js
// Servicio para procesar pagos de suscripción con Mercado Pago
// Valida plan, crea PaymentIntent y maneja confirmación

import { pasadaProgramada, TRABAJO } from '../utils/candadoDeTrabajos.js'
import {
  AI_PLANS,
  normalizePlan,
  getPlanCredits,
  getPlanMonthlyPriceArs,
  getLastChargeTime,
  isBillingExemptTenant,
} from './ai/aiPlanPolicy.js'
import { Invoice, MercadoPagoConfig, PreApproval } from 'mercadopago'
import mongoose from 'mongoose'

import { MP_CHARGEBACK_EVENT } from '../config/subscriptionConfig.js'
import { env } from '../../config/env.js'
import logger from '../../config/logger.js'
import { getPlatformMercadoPagoAccount } from './paymentTenantConfigService.js'

/**
 * Cliente de SUSCRIPCIONES de Mercado Pago.
 *
 * QUÉ ESTABA MAL
 *
 * subscriptionCtrl construía su cliente con
 * `createMercadoPagoPaymentClient(tenant._id)`, y eso fallaba de tres formas a
 * la vez:
 *
 *   1. Esa función espera un TOKEN DE ACCESO y valida que empiece con
 *      `APP_USR-` o `TEST-`. Le pasaban el id del comercio, así que lanzaba
 *      MP_ACCESS_TOKEN_INVALID y el controlador devolvía 503 antes de tocar
 *      Mercado Pago.
 *   2. Devuelve un cliente de PAGOS. Las suscripciones son otro recurso.
 *   3. El código llamaba `mpClient.subscription.create(...)`, un método que el
 *      cliente de pagos no tiene.
 *
 * O sea que el alta de suscripciones nunca llegó a ejecutarse. No es que se
 * perdían: no se creaba ninguna.
 *
 * DE QUIÉN SON LAS CREDENCIALES
 *
 * De Henkart, no del comercio. Acá el comercio le paga a la plataforma, así que
 * la plata entra a la cuenta de la plataforma. Pasar `tenant._id` sugiere que
 * la intención original era usar las credenciales del propio comercio — eso
 * sería el comercio cobrándose a sí mismo, y además el token de un comercio no
 * puede crear una suscripción a favor de otro.
 */
const platformMercadoPagoConfig = async () => {
  const { accessToken } = await getPlatformMercadoPagoAccount()

  // Mismo criterio que paymentTenantConfigService: si no tiene forma de
  // credencial de Mercado Pago, no se intenta la llamada.
  if (!accessToken.startsWith('APP_USR-') && !accessToken.startsWith('TEST-')) {
    const error = new Error('MP_ACCESS_TOKEN_INVALID')
    error.statusCode = 500
    error.details = 'MP_ACCESS_TOKEN de plataforma ausente o con formato inválido'
    throw error
  }

  return new MercadoPagoConfig({ accessToken, options: { timeout: 15000 } })
}

export const createSubscriptionClient = async () =>
  new PreApproval(await platformMercadoPagoConfig())

/**
 * Cliente de los COBROS de una suscripción (authorized payments).
 *
 * El historial de pagos del panel leía `invoice_list` de la suscripción, un
 * campo que la API de preapproval no devuelve: ni está en la respuesta ni en
 * los tipos del SDK. El historial salía vacío para todos los comercios, también
 * para los que pagan hace meses. Los cobros viven en otro recurso,
 * `GET /authorized_payments/search?preapproval_id=…`, que es lo que consulta
 * este cliente. Mismas credenciales: las de la plataforma, que creó la
 * suscripción.
 */
export const createSubscriptionInvoiceClient = async () =>
  new Invoice(await platformMercadoPagoConfig())

/**
 * Un cobro de Mercado Pago, en los términos que le sirven al comercio.
 *
 * Mercado Pago informa dos estados: el del cobro (`scheduled`, `processed`,
 * `recycling`, `cancelled`) y el del pago que generó (`approved`, `rejected`,
 * …). Ninguno de los dos solo alcanza: un cobro `processed` puede tener el pago
 * aprobado o rechazado, y uno `recycling` es un rechazo que se va a reintentar.
 * Antes el panel mostraba «Pendiente» para todo lo que no fuera `approved`,
 * incluido un rechazo.
 */
export const mapSubscriptionInvoice = (invoice = {}) => {
  const invoiceStatus = sanitizeString(invoice?.status).toLowerCase()
  const paymentStatus = sanitizeString(invoice?.payment?.status).toLowerCase()

  let status = 'pending'
  if (paymentStatus === 'approved') status = 'paid'
  else if (paymentStatus === 'refunded' || paymentStatus === 'charged_back') status = 'refunded'
  else if (invoiceStatus === 'cancelled') status = 'cancelled'
  else if (invoiceStatus === 'recycling') status = 'retrying'
  else if (paymentStatus === 'rejected') status = 'failed'
  else if (invoiceStatus === 'scheduled') status = 'scheduled'

  const amount = Number(invoice?.transaction_amount)

  return {
    id: invoice?.id ? String(invoice.id) : null,
    status,
    amount: Number.isFinite(amount) ? amount : null,
    currency: sanitizeString(invoice?.currency_id, 'ARS'),
    // Para un cobro, la fecha que importa es la del débito; la de creación es
    // el respaldo.
    date: providerDate(invoice?.debit_date) || providerDate(invoice?.date_created),
    reason: sanitizeString(invoice?.reason),
    retryAttempt: Number(invoice?.retry_attempt) || 0,
  }
}

const sanitizeString = (value, fallback = '') => {
  if (typeof value !== 'string') return fallback
  return value.trim() || fallback
}

const normalizeEmail = value => sanitizeString(value).toLowerCase()

const isValidEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(value))

/**
 * Construir la suscripción recurrente de Mercado Pago.
 *
 * Los parámetros son los que /preapproval realmente usa.
 *
 * Antes recibía además paymentMethodId, issuerId, payer y autoRenew. Ninguno
 * sobrevivió al contrato real: el medio de pago y el emisor van dentro del token
 * de la tarjeta, el pagador se identifica con payer_email, y la renovación
 * automática es lo que una suscripción es. Mantenerlos en la firma sugería que
 * hacían algo.
 */
export const buildMercadoPagoSubscriptionData = ({ plan, tenantId, userId, email, token }) => {
  const normalizedPlan = normalizePlan(plan)
  const priceArs = getPlanMonthlyPriceArs(normalizedPlan)

  // Validar que el plan tenga precio definido
  if (!Number.isFinite(priceArs) || priceArs <= 0) {
    const error = new Error('SUBSCRIPTION_PLAN_INVALID')
    error.statusCode = 400
    error.details = `Plan ${normalizedPlan} no tiene precio definido`
    throw error
  }

  const payerEmail = normalizeEmail(email)

  if (!payerEmail || !isValidEmail(payerEmail)) {
    const error = new Error('PAYER_EMAIL_INVALID')
    error.statusCode = 400
    throw error
  }

  // EL CONTRATO REAL DE /preapproval
  //
  // Verificado contra los tipos del SDK (PreApprovalRequest en
  // clients/preApproval/commonTypes.d.ts). Acepta exactamente:
  // auto_recurring, back_url, card_token_id, external_reference, payer_email,
  // preapproval_plan_id, reason y status. Nada más.
  //
  // Lo que había acá mandaba `payer: { email, name, identification }`. El SDK
  // serializa el body con JSON.stringify tal cual, así que ese objeto viajaba y
  // Mercado Pago lo ignoraba: **el email del suscriptor nunca llegaba**, y es el
  // campo con el que identifica a quién le cobra.
  //
  // Faltaba también `status`. Sin él, Mercado Pago crea la suscripción en
  // 'pending' y devuelve un init_point para que el comprador la autorice a mano.
  // Con un card_token_id y status 'authorized' cobra en el acto, que es lo que
  // este checkout promete.
  //
  // `metadata` e `issuer_id` no son parte del contrato y se van: la correlación
  // con el comercio y el usuario viaja en external_reference, que sí lo es.
  const subscriptionData = {
    reason: `Suscripción Henkart Plan ${normalizedPlan}`,
    external_reference: `sub:${tenantId}:${userId}:${Date.now()}`,
    payer_email: payerEmail,
    status: 'authorized',
    auto_recurring: {
      frequency: 1,
      frequency_type: 'months',
      // En PESOS, que es lo que cobra Henkart y lo único que admite una
      // suscripción de una cuenta de Mercado Pago argentina. Mandarle USD a una
      // cuenta MLA es un rechazo asegurado, y era lo que estaba escrito.
      transaction_amount: priceArs,
      currency_id: 'ARS',
      // start_date NO se manda, y es a propósito.
      //
      // Iba `new Date().toISOString()` — "ahora". Para cuando el request llega a
      // Mercado Pago, ese "ahora" ya pasó, y su validación es estricta:
      // "Invalid value for auto_recurring.start_date, cannot be a past date".
      // Es una carrera que no se puede ganar: cualquier instante que uno escriba
      // es pasado cuando el otro lo lee.
      //
      // El campo es opcional (AutoRecurringRequest.start_date?) y omitirlo hace
      // que la suscripción arranque ya, que es lo que este checkout quiere.
      // Sumarle unos minutos de colchón sería elegir un número arbitrario para
      // esquivar el problema en vez de sacarlo.
    },
    // ADMIN_BASE_URL no existe en config/env.js: quedaba "undefined/..." y
    // Mercado Pago rechaza una back_url inválida. env.adminUrl sí es
    // obligatoria en producción. La ruta también estaba mal: el router del
    // panel no tiene /subscription/success, sí /admin/mi-suscripcion.
    back_url: process.env.SUBSCRIPTION_SUCCESS_URL || `${env.adminUrl}/admin/mi-suscripcion`,
    // notification_url NO se manda, y ahora hay prueba de por qué.
    //
    // No está en PreApprovalRequest, y se comprobó contra una suscripción real:
    // al consultar /preapproval/<id> después de crearla, Mercado Pago devuelve
    // back_url pero NO notification_url. Lo descarta.
    //
    // Los webhooks de suscripción se configuran en el panel de Mercado Pago
    // (Tus integraciones → Webhooks), apuntando a getWebhookUrl(). Mandarlo acá
    // daba la impresión de que el aviso estaba resuelto cuando no lo estaba.
  }

  // Las dos ramas que había acá ponían el mismo card_token_id, así que el
  // paymentMethodId no decidía nada. Se cobra con el token o no se cobra.
  if (token && token !== 'undefined') {
    subscriptionData.card_token_id = token
  }

  return { subscriptionData }
}

/**
 * Mapear errores de Mercado Pago a mensajes amigables
 */
export const mapMercadoPagoSubscriptionError = error => {
  const rawMessage = String(error?.message || '').toLowerCase()

  // EL CAMPO ES `causes`, Y ACÁ SE LEÍA `cause`
  //
  // La clase MercadoPagoError del SDK expone `status`, `error` y `causes` —
  // este último construido desde `body.cause` de la respuesta, pero guardado
  // en plural (ver node_modules/mercadopago/dist/utils/errors/index.js).
  // Leyendo `cause` el array quedaba SIEMPRE vacío, así que ninguna de las
  // ramas de abajo podía disparar por el detalle del proveedor: todo caía en
  // el mensaje genérico.
  //
  // Se conserva `cause` como respaldo por si otra versión del SDK lo expone
  // así: leer los dos no cuesta nada y equivocarse otra vez sí.
  const causas = Array.isArray(error?.causes)
    ? error.causes
    : Array.isArray(error?.cause)
      ? error.cause
      : []

  const causeText = causas
    .map(item => String(item?.description || item?.message || '').toLowerCase())
    .join(' | ')

  // El código del proveedor viaja en `error`, aparte del mensaje. Sin esto,
  // un rechazo cuyo motivo solo está en ese campo se clasifica como genérico.
  const providerCode = String(error?.error || '').toLowerCase()

  const combined = `${rawMessage} ${causeText} ${providerCode}`
  const status = Number(error?.status || error?.statusCode || 400)

  if (
    combined.includes('invalid access token') ||
    combined.includes('access_token') ||
    combined.includes('unauthorized')
  ) {
    return {
      status: 503,
      code: 'MP_ACCESS_TOKEN_INVALID',
      message: 'Mercado Pago no está configurado correctamente',
      details: 'Error de autenticación con Mercado Pago',
    }
  }

  if (
    combined.includes('invalid card token') ||
    combined.includes('card_token') ||
    combined.includes('token not found')
  ) {
    return {
      status: 400,
      code: 'CARD_TOKEN_INVALID',
      message: 'Token de tarjeta inválido',
      details: 'El token de pago expiró o es inválido. Intenta nuevamente.',
    }
  }

  if (combined.includes('security_code') || combined.includes('cvv')) {
    return {
      status: 400,
      code: 'CARD_CVV_INVALID',
      message: 'Código de seguridad inválido',
      details: 'Verifica el CVV de la tarjeta.',
    }
  }

  if (combined.includes('amount')) {
    return {
      status: 400,
      code: 'PAYMENT_AMOUNT_INVALID',
      message: 'Monto de pago inválido',
      details: error?.message || 'Mercado Pago rechazó el monto.',
    }
  }

  return {
    status: 400,
    code: 'SUBSCRIPTION_PAYMENT_ERROR',
    message: 'No se pudo procesar el pago de suscripción',
    details: error?.message || 'Error desconocido',
  }
}

/**
 * Fecha del proveedor, o null. Nunca una inventada.
 *
 * Un valor nulo dice "Mercado Pago todavía no lo informó", y eso es un dato:
 * quien lo lee sabe que no sabe. La versión anterior escribía
 * `Date.now() + 30 días` y producía una fecha que se ve exactamente igual de
 * confiable que una real — el comercio veía "próximo cobro: 15/10" con la misma
 * tipografía viniera de donde viniera, y nadie podía distinguir el dato del
 * supuesto.
 */
const providerDate = value => {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * Ciclo de facturación tal como lo informa Mercado Pago.
 *
 * `next_payment_date` y `auto_recurring.start_date` son campos del proveedor.
 * `currentPeriodEnd` se deriva del primero y no de un calendario nuestro: en una
 * suscripción que cobra al inicio de cada período, el período vigente termina
 * cuando llega el próximo cobro. Es una definición, no una estimación — y si el
 * proveedor no informó el próximo cobro, queda nula como todo lo demás.
 */
export const readProviderBillingDates = (mpSubscription = {}) => {
  const nextBillingAt = providerDate(mpSubscription?.next_payment_date)

  return {
    currentPeriodStart:
      providerDate(mpSubscription?.summarized?.last_charged_date) ||
      providerDate(mpSubscription?.auto_recurring?.start_date),
    currentPeriodEnd: nextBillingAt,
    nextBillingAt,
  }
}

/**
 * El importe en pesos que informó Mercado Pago, o null.
 *
 * De una suscripción es la cuota (`auto_recurring.transaction_amount`); de un cobro, lo
 * cobrado (`transaction_amount`). Los reportes usaban el precio de catálogo, que no es
 * lo que paga quien se suscribió antes de un aumento ni quien tiene una baja programada.
 *
 * Solo pesos, y solo si el proveedor dijo la moneda: un importe en otra moneda sumado
 * como pesos es peor que no tenerlo, y sin importe el reporte vuelve al catálogo.
 */
export const readProviderAmountArs = (resource = {}) => {
  const origen = resource?.auto_recurring || resource
  const importe = Number(origen?.transaction_amount)
  const moneda = sanitizeString(origen?.currency_id).toUpperCase()

  return moneda === 'ARS' && Number.isFinite(importe) && importe > 0 ? importe : null
}

/**
 * Mapear estado de suscripción MP a nuestro domain
 */
export const mapMercadoPagoSubscriptionStatus = (mpStatus, mpReason) => {
  const status = sanitizeString(mpStatus).toLowerCase()
  const reason = sanitizeString(mpReason).toLowerCase()

  // Estados de MP para suscripciones: authorized, pending, processing, paused, cancelled, suspended
  const statusMap = {
    authorized: 'active', // Suscripción autorizada y activa
    pending: 'pending', // Pendiente de confirmación
    processing: 'pending', // En procesamiento
    paused: 'paused', // Pausa temporal
    cancelled: 'cancelled', // Cancelada por usuario
    suspended: 'cancelled', // Suspendida (timeout de pagos)
  }

  return statusMap[status] || 'pending'
}

/**
 * La misma suscripción, pero para que la autorice el comercio.
 *
 * QUÉ PROBLEMA RESUELVE
 *
 * El checkout cobra en el acto: tokeniza la tarjeta y manda la suscripción con
 * `status: 'authorized'` y `card_token_id`. Cuando esa tarjeta no pasa, el
 * comercio queda en un callejón — no hay forma de elegir otro medio de pago
 * desde nuestra pantalla.
 *
 * Medido el 19/09/2026 con un comercio real: el emisor rechazó una prepaga de
 * Mercado Pago once veces seguidas. El propio panel del vendedor recomendaba
 * "pague con otro medio de pago", y la plataforma no ofrecía ninguno.
 *
 * Sin `card_token_id` y con `status: 'pending'`, Mercado Pago crea la
 * suscripción y devuelve un `init_point`: el comercio entra con SU sesión de
 * Mercado Pago y elige ahí cómo pagar —otra tarjeta, dinero en cuenta, lo que
 * tenga—. Comprobado contra la cuenta de producción: devuelve 201.
 *
 * NO REEMPLAZA AL COBRO DIRECTO
 *
 * Cuando la tarjeta pasa, cobrar en el acto es mejor: una pantalla menos y el
 * comercio queda activo al instante. Esto es el rodeo para cuando no pasa.
 *
 * La suscripción nace en 'pending' y NO activa nada: la autorización llega
 * después por webhook. Devolver un init_point y dar el plan por pagado sería
 * regalar el servicio a quien abandone la pantalla de Mercado Pago.
 */
export const createAuthorizableSubscription = async ({ plan, tenantId, userId, email }) => {
  const { subscriptionData } = buildMercadoPagoSubscriptionData({
    plan,
    tenantId,
    userId,
    email,
    token: null,
  })

  const cliente = await createSubscriptionClient()

  const creada = await cliente.create({
    body: { ...subscriptionData, status: 'pending' },
  })

  return {
    id: creada?.id || null,
    status: creada?.status || null,
    // A dónde mandar al comercio. Sin esto el rodeo no existe.
    initPoint: creada?.init_point || null,
  }
}

/** La suscripción tal como está ahora en Mercado Pago. */
export const fetchPreapproval = async id => (await createSubscriptionClient()).get({ id })

/**
 * El pago, consultado con la credencial de PLATAFORMA.
 *
 * POR QUÉ HACE FALTA
 *
 * Los avisos de tipo `payment` y `subscription_authorized_payment` traen en
 * `data.id` el id de un PAGO, no el de la suscripción. El id de la suscripción
 * viaja adentro del pago, en `metadata.preapproval_id`. Sin consultarlo no hay
 * forma de saber a qué comercio corresponde el evento.
 *
 * Devuelve null si no se puede leer: un aviso que no se puede resolver no
 * puede tumbar el webhook, y arriba se distingue ese caso del de "no existe".
 */
const pedirAMercadoPago = async ruta => {
  const { accessToken } = await getPlatformMercadoPagoAccount()

  if (!accessToken) return null

  // Lo único que devuelve null es un 4xx: el recurso no existe o no es de esta
  // cuenta. Un timeout o un 5xx tienen que lanzar. Antes también daban null, y el
  // aviso terminaba en "sin tenant", contestado con 200: un reembolso se perdía para
  // siempre por un segundo de caída de Mercado Pago.
  const res = await fetch(`https://api.mercadopago.com${ruta}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10000),
  })

  if (res.status >= 500 || res.status === 429) {
    throw new Error(`Mercado Pago respondió ${res.status}`)
  }

  if (!res.ok) return null

  return res.json()
}

export const fetchPlatformPayment = async paymentId => {
  const id = sanitizeString(paymentId)
  if (!id) return null

  return pedirAMercadoPago(`/v1/payments/${encodeURIComponent(id)}`)
}

/**
 * El cobro recurrente de una suscripción.
 *
 * VIVE EN OTRO RECURSO, Y AHÍ ESTUVO EL SEGUNDO TROPIEZO
 *
 * Los avisos `subscription_authorized_payment` traen un id que NO existe en
 * /v1/payments — devuelve 404. Está en /authorized_payments, que es un recurso
 * distinto: comprobado el 19/09/2026 con el id 7032067277, 404 en el primero y
 * 200 en el segundo.
 *
 * Y ahí el dato viene mejor: `preapproval_id` es un campo de primer nivel, sin
 * tener que buscarlo adentro de point_of_interaction, y el cobro real viaja
 * anidado en `payment` con su propio status.
 */
export const fetchAuthorizedPayment = async authorizedPaymentId => {
  const id = sanitizeString(authorizedPaymentId)
  if (!id) return null

  return pedirAMercadoPago(`/authorized_payments/${encodeURIComponent(id)}`)
}

// El pago completo puede traer un campo en null que el anidado sí tenía: sin
// esto, el null pisaba el dato del anidado y el respaldo terminaba usando el
// del envoltorio, que es menos preciso.
const sinNulos = recurso =>
  Object.fromEntries(Object.entries(recurso || {}).filter(([, valor]) => valor != null))

// Los estados en que el cobro SALIÓ: el aprobado y los que lo revierten después.
// De un rechazo o un pendiente no hay importe que guardar ni fecha de cobro.
const COBRO_HECHO = new Set(['approved', 'refunded', 'charged_back'])

/**
 * Completa el pago con el importe, la moneda y la fecha del envoltorio de
 * /authorized_payments, cuando el pago no los trae y el cobro salió.
 *
 * SOLO ESOS TRES CAMPOS
 *
 * El envoltorio tiene su propio `id` (el del aviso, no el del pago), su
 * `status` ('processed') y el pago anidado. Copiarlo entero metía ese id en el
 * pago si el anidado llegaba sin el suyo, y el webhook lo guardaba como
 * lastPaymentId: la búsqueda del comercio por el aviso `payment` de ese cobro
 * dejaba de encontrarlo.
 *
 * NO SE INVENTA UNA FECHA DE APROBACIÓN
 *
 * Un cobro rechazado no tiene `date_approved`, y no se le pone la de creación:
 * el webhook la lee como la fecha del cobro. Para uno que salió y no la trae,
 * sirve la fecha programada del débito: es la del período que paga, que es lo
 * que mira el margen («un cobro de este mes o del anterior»).
 *
 * Nunca pisa lo que trajo el pago.
 */
const conRespaldoDelAviso = (pago, autorizado) => {
  if (!COBRO_HECHO.has(String(pago?.status || '').toLowerCase())) return pago

  const fecha =
    pago.date_approved || pago.date_created || autorizado?.debit_date || autorizado?.date_created

  return {
    ...pago,
    transaction_amount: pago.transaction_amount ?? autorizado?.transaction_amount,
    currency_id: pago.currency_id ?? autorizado?.currency_id,
    ...(fecha ? { date_approved: fecha } : {}),
  }
}

/**
 * De qué suscripción habla este aviso.
 *
 * EL BUG QUE CIERRA
 *
 * El webhook buscaba el comercio con `data.id` tal cual, contra
 * `integrations.subscriptionMercadoPago.subscriptionId`. Para los avisos de
 * suscripción eso está bien. Para los de PAGO no: `data.id` es un id de pago
 * —10 dígitos— y subscriptionId guarda un id de preapproval —32 caracteres
 * hex—. No coinciden nunca.
 *
 * Medido en producción el 19/09/2026 a las 04:05:
 *
 *   type=payment  data.id=179804496028
 *   -> "Tenant no encontrado para suscripción de MP"
 *
 * Y ese pago traía metadata.preapproval_id = 89dc868afe674fd39f84664aea5b5f28.
 * El dato estaba, no se miraba.
 *
 * Los avisos de pago son las RENOVACIONES MENSUALES y los PAGOS RECHAZADOS.
 * Descartarlos todos deja el ciclo de vida de la suscripción ciego justo
 * después del alta — que es el mismo agujero que se creyó cerrado al arreglar
 * el 403 del CSRF.
 *
 * Devuelve también el PAGO cuando lo hubo, para no consultarlo dos veces: el
 * mismo objeto dice de qué suscripción se trata Y si el cobro salió o no.
 *
 * @returns {Promise<{preapprovalId: string|null, payment: Object|null, preapproval: Object|null}>}
 */
export const resolveSubscriptionEventTarget = async ({ type, dataId }) => {
  const id = sanitizeString(dataId)
  if (!id) return { preapprovalId: null, payment: null, preapproval: null }

  const tipo = sanitizeString(type).toLowerCase()

  // `subscription_preapproval` avisa que la suscripción cambió, sin decir cómo: el
  // estado hay que leerlo. Es el único aviso de una autorización hecha en Mercado
  // Pago o de una baja pedida desde allá.
  if (tipo === 'subscription_preapproval') {
    const preapproval = await fetchPreapproval(id)

    return { preapprovalId: id, payment: null, preapproval }
  }

  // DOS RECURSOS DISTINTOS, Y EL MISMO ERROR DOS VECES SI SE CONFUNDEN
  //
  // `subscription_authorized_payment` es el COBRO RECURRENTE, y su id vive en
  // /authorized_payments. Buscarlo en /v1/payments da 404 — comprobado con el
  // id 7032067277 el 19/09/2026. Ahí el preapproval_id viene de primer nivel y
  // el cobro real viaja anidado en `payment`.
  if (tipo === 'subscription_authorized_payment') {
    const autorizado = await fetchAuthorizedPayment(id)
    const anidado = autorizado?.payment || null

    // EL PAGO ANIDADO NO TRAE NI IMPORTE NI FECHA
    //
    // Solo id, status y status_detail. Sin importe y sin fecha de cobro, el
    // webhook no guardaba lo cobrado ni marcaba la renovación del cupo de IA, y
    // esperaba que lo completara el aviso `payment` del mismo cobro. Ese aviso
    // no siempre dice de qué suscripción es: medido el 09/12/2026 sobre el pago
    // 193051230313, el primer cobro de una suscripción pagada con tarjeta desde
    // el panel, sin metadata ni point_of_interaction. El cobro quedaba sin
    // registrar y el comercio figuraba «sin cobro confirmado».
    //
    // El pago completo sale de /v1/payments con el id anidado. Si no se puede
    // leer (un 4xx), /authorized_payments todavía conserva el importe y la fecha
    // del débito en el envoltorio. No descartarlos: el anidado suele traer solo
    // id/estado, y perder esos campos deja el primer cobro sin registrar.
    // Un 5xx lanza y el aviso se reintenta.
    // El id llega como número, y sanitizeString descarta lo que no es texto.
    const completo = anidado?.id ? await fetchPlatformPayment(String(anidado.id)) : null

    return {
      preapprovalId: sanitizeString(autorizado?.preapproval_id) || null,
      // Se devuelve el PAGO, no el envoltorio: el que decide arriba mira
      // `payment.status`, y el del envoltorio ('processed') dice que el aviso se
      // procesó, no que el cobro haya salido.
      payment: anidado
        ? conRespaldoDelAviso({ ...anidado, ...sinNulos(completo) }, autorizado)
        : null,
      preapproval: null,
    }
  }

  if (tipo !== 'payment' && tipo !== MP_CHARGEBACK_EVENT) {
    return { preapprovalId: id, payment: null, preapproval: null }
  }

  const payment = await fetchPlatformPayment(id)

  // DÓNDE VIVE DE VERDAD EL ID DE LA SUSCRIPCIÓN
  //
  // En `point_of_interaction.transaction_data.subscription_id`. NO en
  // `metadata`: medido sobre el pago 179806584762 del 19/09/2026, metadata
  // llega vacío —`{}`— y el id está solo en esa ruta.
  //
  // La primera versión de esto leía metadata.preapproval_id y resolvía null
  // siempre. El error vino de un script de diagnóstico que imprimía
  // `metadata?.preapproval_id || point_of_interaction?...?.subscription_id`:
  // el valor salía de la segunda rama y se escribió el código contra la
  // primera.
  //
  // Se leen las dos igual. Cuál use Mercado Pago puede depender del tipo de
  // evento o de la versión de su API, y equivocarse de campo otra vez sale
  // más caro que un `||`.
  const preapprovalId =
    sanitizeString(payment?.point_of_interaction?.transaction_data?.subscription_id) ||
    sanitizeString(payment?.metadata?.preapproval_id) ||
    sanitizeString(payment?.metadata?.preapprovalId) ||
    null

  return { preapprovalId, payment, preapproval: null }
}

// ─── PRECIO NUEVO A QUIENES YA ESTÁN SUSCRIPTOS ───────────────────────────
//
// Cambiar el precio de un plan vale para las suscripciones que se crean desde
// ese momento. Las que ya existen siguen con la cuota que tienen en Mercado
// Pago: con un aumento, cada comercio viejo paga menos que el catálogo, y el
// margen de esos comercios es el de un precio que nadie les cobra.
//
// Aplicarlo es una decisión del dueño, no un efecto del cambio de precio: le
// cambia lo que le cobran a comercios que ya pagan. Por eso va aparte, con un
// botón que dice a cuántos afecta antes de tocar nada.
//
// UN AUMENTO SE AVISA ANTES, Y CADA UNO LO PAGA EN SU RENOVACIÓN
//
// El botón manda el aviso; no cobra. Cada comercio paga la cuota nueva en su
// primera renovación que caiga al menos 15 días después del aviso. Si renueva
// antes, esa renovación sale todavía con la cuota de hoy, y la nueva se le pone
// en Mercado Pago recién después (applyAnnouncedPrices, desde la auditoría).
// Sin aviso no hay aumento: si el correo no sale, sigue con su cuota. Una baja
// de precio no espera.
//
// DE A TANDAS
//
// Con miles de comercios, una sola llamada que los recorre a todos no termina
// antes del timeout del request. Cada llamada aplica una tanda y dice cuántos
// faltan; el panel repite hasta que no quede ninguno. Cada tanda vuelve a
// buscar a quienes no tienen la cuota del catálogo, así que repetirla no
// aplica dos veces a nadie.

const COBRANDO = ['active', 'past_due']
// Cada suscripción son dos llamadas a Mercado Pago y un mail, en fila: de a 10,
// cada pedido del panel tarda la mitad que de a 20 y queda más lejos del corte
// de un proxy cuando Mercado Pago o el correo andan lentos.
const TANDA_DE_PRECIO = 10
// Cuánto dura la toma de una suscripción. Alcanza de sobra para las dos
// llamadas a Mercado Pago (15 s de timeout cada una) y el mail; si el proceso
// se cae en el medio, a los 5 minutos otra tanda la retoma.
const TOMA_DE_PRECIO_MS = 5 * 60 * 1000

export const PRICE_NOTICE_DAYS = 15
const DIA_MS = 24 * 60 * 60 * 1000

// Mercado Pago corre la fecha de cobro uno o dos días según el mes (31 de enero, 28 de
// febrero). Lo que nunca se descuenta son los 15 días desde el aviso.
const MARGEN_DE_FECHA_MS = 3 * DIA_MS

const sumarUnMes = fecha => {
  const anio = fecha.getUTCFullYear()
  const mes = fecha.getUTCMonth() + 1
  const ultimoDia = new Date(Date.UTC(anio, mes + 1, 0)).getUTCDate()
  const siguiente = new Date(fecha)
  siguiente.setUTCFullYear(anio, mes, Math.min(fecha.getUTCDate(), ultimoDia))
  return siguiente
}

/** El primer cobro que cae con el aviso mínimo cumplido. Null sin fecha del próximo. */
export const firstChargeAfterNotice = (proximo, avisadoEl = Date.now()) => {
  let fecha = new Date(proximo ?? NaN)
  const minimo = avisadoEl + PRICE_NOTICE_DAYS * DIA_MS

  for (let i = 0; i < 24 && fecha.getTime() < minimo; i += 1) fecha = sumarUnMes(fecha)

  return fecha.getTime() >= minimo ? fecha : null
}

/**
 * El plan cuya cuota le corresponde: con una baja programada, el de la baja. La
 * baja ya bajó la cuota en Mercado Pago, y esa es la que tiene que seguir el
 * catálogo.
 *
 * Es la regla de referencia. `filtroDelPlan` la traduce a Mongo para que el
 * conteo y las tandas se resuelvan en la base; un test compara las dos sobre
 * planes viejos, mayúsculas y espacios.
 */
export const planDeLaCuota = tenant => {
  const pendiente = tenant.integrations?.subscriptionMercadoPago?.pendingPlan

  return AI_PLANS.includes(pendiente) ? pendiente : normalizePlan(tenant.plan)
}

/** Los que pagan una cuota en Mercado Pago, de cualquier plan. */
const PAGANDO = {
  subscriptionStatus: { $in: COBRANDO },
  'integrations.subscriptionMercadoPago.subscriptionId': { $exists: true, $ne: null },
}

// Lo que quita String#trim, que es lo que usa normalizePlan. `\s` de Mongo no
// incluye todos estos: se listan para que un " pro " con espacio duro cuente
// en pro, igual que en JavaScript.
//
// En sintaxis de PCRE (`\x{2028}`), no de JavaScript: el driver manda un
// RegExp por su `.source`, que escapa los separadores de línea U+2028 y
// U+2029 con la sintaxis de JavaScript, y Mongo
// rechaza la expresión entera. Por eso va como BSONRegExp, que viaja tal cual.
const BLANCOS = String.raw`[\s\x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]*`

/** `plan` crudo que normalizePlan lleva a `plan`: sin importar mayúsculas ni espacios. */
const planCrudo = plan => new mongoose.mongo.BSONRegExp(`^${BLANCOS}${plan}${BLANCOS}$`, 'i')

/**
 * `planDeLaCuota(tenant) === plan`, en Mongo.
 *
 * normalizePlan lleva al primer plan todo lo que no reconoce (`free`,
 * `enterprise`, vacío, sin plan): ese plan se define como "ninguno de los
 * otros", no como `plan: 'starter'`. Con el filtro literal, un plan viejo se
 * contaba como pendiente y ninguna tanda lo encontraba.
 */
const filtroDelPlan = plan => {
  const [planPorDefecto, ...otros] = AI_PLANS
  const crudo =
    plan === planPorDefecto ? { plan: { $nin: otros.map(planCrudo) } } : { plan: planCrudo(plan) }

  return {
    $or: [
      { 'integrations.subscriptionMercadoPago.pendingPlan': plan },
      {
        $and: [{ 'integrations.subscriptionMercadoPago.pendingPlan': { $nin: AI_PLANS } }, crudo],
      },
    ],
  }
}

/** Los suscriptos de un plan que cumplen `extra`. Solo el filtro: la base elige y limita. */
const suscriptosDelPlan = (plan, extra = {}) => ({ $and: [PAGANDO, filtroDelPlan(plan), extra] })

/** Ya se le avisó este precio y falta que Mercado Pago lo tenga. */
const avisoEnEspera = (plan, priceArs) => ({
  'integrations.subscriptionMercadoPago.announcedAmountArs': priceArs,
  'integrations.subscriptionMercadoPago.announcedPlan': plan,
  'integrations.subscriptionMercadoPago.announcedAppliedAt': null,
  // El aviso fue sobre una suscripción: si se dio de alta otra, no vale para ella.
  $expr: {
    $eq: [
      '$integrations.subscriptionMercadoPago.announcedSubscriptionId',
      '$integrations.subscriptionMercadoPago.subscriptionId',
    ],
  },
})

/** Las suscripciones que nadie tiene tomadas (ver TOMA_DE_PRECIO_MS). */
const sinTomar = () => ({
  $or: [
    { 'integrations.subscriptionMercadoPago.amountSyncClaimedUntil': null },
    { 'integrations.subscriptionMercadoPago.amountSyncClaimedUntil': { $lte: new Date() } },
  ],
})

const esNumeroPositivo = campo => ({ $and: [{ $isNumber: campo }, { $gt: [campo, 0] }] })

/**
 * Cuántos suscriptos de cada plan pagan la cuota del catálogo y cuántos no.
 *
 * `unknown` son los que todavía no tienen la cuota guardada —se suscribieron
 * antes de que se guardara—: al aplicar se le pregunta a Mercado Pago. `failed`
 * son los que ya se intentaron con este precio y no se pudieron: no se
 * reintentan solos, para que una suscripción rota no frene a las demás.
 * `scheduled` son los que ya tienen el aviso y lo pagan desde su renovación.
 * `decreasing`, de los que faltan, a quiénes les baja la cuota.
 *
 * Se cuenta en la base, con una agregación por plan: el panel lo pide después
 * de cada tanda, y traer a todos los suscriptos cada vez no escala.
 */
export const getSubscriptionPriceStatus = async ({ Tenant }) =>
  Promise.all(
    AI_PLANS.map(async plan => {
      const priceArs = getPlanMonthlyPriceArs(plan)
      const conPrecio = Number.isFinite(priceArs) && priceArs > 0
      const cuota = '$integrations.subscriptionMercadoPago.amountArs'
      const fallidaCon = '$integrations.subscriptionMercadoPago.amountSyncFailedForArs'
      const aviso = campo => `$integrations.subscriptionMercadoPago.${campo}`

      const igual = conPrecio ? { $eq: [cuota, priceArs] } : false
      const fallida = conPrecio
        ? { $and: [{ $ne: [cuota, priceArs] }, { $eq: [fallidaCon, priceArs] }] }
        : false
      // Con la cuota ya puesta en Mercado Pago sigue contando como avisado hasta que
      // llegue la fecha: todavía no la pagó.
      const avisado = conPrecio
        ? {
            $and: [
              { $eq: [aviso('announcedAmountArs'), priceArs] },
              { $eq: [aviso('announcedPlan'), plan] },
              { $eq: [aviso('announcedSubscriptionId'), aviso('subscriptionId')] },
              { $not: [fallida] },
              {
                $cond: [
                  igual,
                  { $gt: [aviso('announcedFrom'), new Date()] },
                  { $eq: [{ $ifNull: [aviso('announcedAppliedAt'), null] }, null] },
                ],
              },
            ],
          }
        : false
      const alDia = { $and: [igual, { $not: [avisado] }] }
      const otraCuota = {
        $and: [
          { $not: [igual] },
          { $not: [fallida] },
          { $not: [avisado] },
          esNumeroPositivo(cuota),
        ],
      }
      const leBaja = conPrecio ? { $and: [otraCuota, { $gt: [cuota, priceArs] }] } : false
      const contar = condicion => ({ $sum: { $cond: [condicion, 1, 0] } })

      const [fila] = await Tenant.aggregate([
        { $match: suscriptosDelPlan(plan) },
        {
          $group: {
            _id: null,
            subscribers: { $sum: 1 },
            aligned: contar(alDia),
            failed: contar(fallida),
            outdated: contar(otraCuota),
            scheduled: contar(avisado),
            decreasing: contar(leBaja),
          },
        },
      ])

      const subscribers = fila?.subscribers || 0
      const aligned = fila?.aligned || 0
      const failed = fila?.failed || 0
      const outdated = fila?.outdated || 0
      const scheduled = fila?.scheduled || 0
      const unknown = subscribers - aligned - failed - outdated - scheduled

      return {
        plan,
        priceArs,
        subscribers,
        aligned,
        outdated,
        unknown,
        failed,
        scheduled,
        // Los que el botón va a procesar.
        pending: outdated + unknown,
        decreasing: fila?.decreasing || 0,
      }
    }),
  )

/** Un error de Mercado Pago que conviene reintentar más tarde: límite de pedidos, caída o red. */
const esPasajero = error => {
  const status = Number(error?.status || error?.statusCode || error?.response?.status)

  return !status || status === 429 || status >= 500
}

const errorConEstado = (message, statusCode) =>
  Object.assign(new Error(message), { statusCode, expose: true })

/** Toma la suscripción si todavía cumple `filtro`. Devuelve cómo soltarla, o null. */
const tomarSuscripcion = async ({ Tenant, tenant, filtro }) => {
  // Se toma antes de leer Mercado Pago. Si otra aplicación la tiene, o ya la
  // terminó, se saltea: las dos leían la cuota vieja y las dos mandaban mail.
  const tomadaHasta = new Date(Date.now() + TOMA_DE_PRECIO_MS)
  const toma = await Tenant.updateOne(
    { $and: [{ _id: tenant._id }, filtro] },
    { $set: { 'integrations.subscriptionMercadoPago.amountSyncClaimedUntil': tomadaHasta } },
  )
  if (!toma.modifiedCount) return null

  // Solo la toma propia: si venció y la tomó otra, es de esa.
  return () =>
    Tenant.updateOne(
      {
        _id: tenant._id,
        'integrations.subscriptionMercadoPago.amountSyncClaimedUntil': tomadaHasta,
      },
      { $set: { 'integrations.subscriptionMercadoPago.amountSyncClaimedUntil': null } },
    )
}

/** El comercio tal como se leyó: si cambió de plan en el medio, su cambio ya fijó su cuota. */
const comoSeLeyo = tenant => {
  const guardada = tenant.integrations?.subscriptionMercadoPago || {}

  return {
    _id: tenant._id,
    plan: tenant.plan,
    'integrations.subscriptionMercadoPago.subscriptionId': sanitizeString(guardada.subscriptionId),
    'integrations.subscriptionMercadoPago.pendingPlan': guardada.pendingPlan ?? null,
  }
}

const motivoDe = error => String(error?.message || 'Error desconocido').slice(0, 300)

const marcarFallida = ({ Tenant, tenant, priceArs, motivo }) =>
  Tenant.updateOne(
    { _id: tenant._id },
    {
      $set: {
        'integrations.subscriptionMercadoPago.amountSyncFailedForArs': priceArs,
        'integrations.subscriptionMercadoPago.amountSyncError': motivo,
        // Reintentar empieza de nuevo, con otro aviso.
        'integrations.subscriptionMercadoPago.announcedAmountArs': null,
      },
    },
  )

/**
 * Deja la cuota en `priceArs`, en Mercado Pago y en la base. `anterior` es la que
 * informó Mercado Pago. Devuelve si quedó guardada y, si el comercio cambió de plan en
 * el medio y no se le pudo devolver la suya, por qué.
 */
const fijarCuota = async ({ Tenant, mp, tenant, priceArs, anterior, set = {} }) => {
  const id = sanitizeString(tenant.integrations?.subscriptionMercadoPago?.subscriptionId)

  if (anterior !== priceArs) {
    await mp.update({
      id,
      body: { auto_recurring: { transaction_amount: priceArs, currency_id: 'ARS' } },
    })
  }

  // Se guarda solo si el comercio sigue en el mismo plan y con la misma baja:
  // si cambió de plan en el medio, su cambio ya fijó la cuota que le toca.
  const guardado = await Tenant.findOneAndUpdate(
    comoSeLeyo(tenant),
    {
      $set: {
        'integrations.subscriptionMercadoPago.amountArs': priceArs,
        'integrations.subscriptionMercadoPago.amountSyncFailedForArs': null,
        'integrations.subscriptionMercadoPago.amountSyncError': null,
        ...set,
      },
    },
    { returnDocument: 'after' },
  )
  if (guardado) return { guardado: true, devolucionFallida: null }

  // Cambió de plan mientras se le aplicaba el precio. Si el cambio ya había
  // fijado su cuota en Mercado Pago, la de acá la pisó: se le devuelve.
  const actual = await Tenant.findById(tenant._id)
    .select('integrations.subscriptionMercadoPago.amountArs')
    .lean()
  const suya = Number(actual?.integrations?.subscriptionMercadoPago?.amountArs)

  if (anterior === priceArs || !(suya > 0) || suya === priceArs) {
    return { guardado: false, devolucionFallida: null }
  }

  try {
    await mp.update({
      id,
      body: { auto_recurring: { transaction_amount: suya, currency_id: 'ARS' } },
    })
    return { guardado: false, devolucionFallida: null }
  } catch (error) {
    logger.error('[PRECIO] No se pudo devolver la cuota de un comercio que cambió de plan', {
      tenantId: String(tenant._id),
      error: error?.message,
    })

    // Mercado Pago le quedó cobrando el precio de acá. Se guarda eso, que
    // es la verdad: con una cuota distinta de la de su plan aparece como
    // pendiente, y aplicar el precio de su plan se la corrige. Solo si su
    // cuota sigue siendo la que se leyó: si cambió de nuevo, ese cambio ya
    // la fijó.
    await Tenant.updateOne(
      { _id: tenant._id, 'integrations.subscriptionMercadoPago.amountArs': suya },
      { $set: { 'integrations.subscriptionMercadoPago.amountArs': priceArs } },
    )

    return { guardado: false, devolucionFallida: motivoDe(error) }
  }
}

/** Le avisa al comercio por correo. Devuelve por qué no salió, o null si salió. */
const avisarCuota = async ({ notify, tenant, data }) => {
  const payerEmail = tenant.integrations?.subscriptionMercadoPago?.payerEmail
  let motivo = null

  if (!payerEmail) {
    motivo = 'No tiene guardado el email de quien paga.'
  } else if (!notify) {
    motivo = 'No hay cómo mandarle el correo.'
  } else {
    try {
      // sendTemplateEmail no tira cuando el proveedor rechaza el envío:
      // devuelve { success: false }. Hay que mirar la respuesta.
      const envio = await notify({
        to: payerEmail,
        template: 'subscription-price-changed',
        data: {
          tenantName: tenant.name,
          ...data,
          actionUrl: `${env.adminUrl}/admin/mi-suscripcion`,
        },
      })

      if (envio?.success === false) {
        motivo = `El correo no salió (${envio.error || 'sin detalle'}).`
      }
    } catch (error) {
      motivo = `El correo no salió (${error?.message || 'error desconocido'}).`
    }
  }

  if (motivo) {
    logger.warn('[PRECIO] No se pudo avisar el cambio de cuota', {
      tenantId: String(tenant._id),
      error: motivo,
    })
  }

  return motivo
}

/**
 * Lleva a la cuota del catálogo una tanda de suscriptos del plan.
 *
 * `expectedPriceArs` es el precio que vio quien apretó el botón: si cambió en
 * el medio, no se aplica uno que nadie confirmó.
 *
 * Por cada suscripción se lee la cuota en Mercado Pago:
 *
 * - Si SUBE, se le avisa por mail y la paga en su primera renovación a más de
 *   15 días. Si el próximo cobro ya está a esa distancia, la cuota se cambia
 *   ahora; si no, queda en espera (applyAnnouncedPrices). Si el mail no sale, no
 *   se le aumenta: queda marcada como fallida, con el motivo.
 * - Si BAJA, se cambia ya y rige desde el próximo cobro.
 *
 * Un error pasajero de Mercado Pago corta la tanda sin marcar a nadie
 * (`retryLater`): el panel espera y vuelve a llamar. Uno definitivo marca esa
 * suscripción como fallida para este precio y sigue con las demás.
 */
export const applyPlanPriceToSubscribers = async ({
  Tenant,
  plan,
  expectedPriceArs,
  retryFailed = false,
  client = null,
  notify = null,
  limit = TANDA_DE_PRECIO,
  changedByEmail = null,
}) => {
  const rawPlan = sanitizeString(plan).toLowerCase()
  if (!AI_PLANS.includes(rawPlan)) {
    throw errorConEstado(`Plan inválido. Los planes son: ${AI_PLANS.join(', ')}.`, 400)
  }

  const priceArs = getPlanMonthlyPriceArs(rawPlan)
  if (!Number.isFinite(priceArs) || priceArs <= 0) {
    throw errorConEstado('Ese plan no tiene precio: no hay cuota que aplicar.', 400)
  }

  if (Number(expectedPriceArs) !== priceArs) {
    throw errorConEstado(
      'El precio del plan cambió mientras lo mirabas. Revisalo y volvé a aplicarlo.',
      409,
    )
  }

  // Reintentar las fallidas les borra la marca una vez y sigue como una tanda
  // común: si se las incluyera en cada tanda, una que falla siempre volvería
  // primera en todas.
  if (retryFailed) {
    await Tenant.updateMany(
      suscriptosDelPlan(rawPlan, {
        'integrations.subscriptionMercadoPago.amountSyncFailedForArs': priceArs,
      }),
      {
        $set: {
          'integrations.subscriptionMercadoPago.amountSyncFailedForArs': null,
          'integrations.subscriptionMercadoPago.amountSyncError': null,
        },
      },
    )
  }

  // Los que falta avisar o aplicar, y nadie tiene tomados. Lo usan la tanda y la
  // toma de cada suscripción: entre una y otra, otra pestaña pudo terminarla.
  const pendientes = () =>
    suscriptosDelPlan(rawPlan, {
      'integrations.subscriptionMercadoPago.amountArs': { $ne: priceArs },
      'integrations.subscriptionMercadoPago.amountSyncFailedForArs': { $ne: priceArs },
      $nor: [avisoEnEspera(rawPlan, priceArs)],
      ...sinTomar(),
    })

  // La base elige y limita: con miles de suscriptos, cada tanda lee solo la
  // tanda, no a todos.
  const tanda = await Tenant.find(pendientes())
    .sort({ _id: 1 })
    .limit(Math.max(1, Math.min(Number(limit) || TANDA_DE_PRECIO, 100)))
    .select('name plan integrations.subscriptionMercadoPago')
    .lean()

  const result = {
    plan: rawPlan,
    priceArs,
    processed: 0,
    // Aumentos avisados. De esos, `deferred` son los que antes pagan una vez
    // más la cuota de hoy, porque renuevan dentro de los 15 días.
    announced: 0,
    deferred: 0,
    // Bajas de precio aplicadas.
    updated: 0,
    alreadyAligned: 0,
    failed: 0,
    conflicts: 0,
    retryLater: false,
    failures: [],
    // Cambiaron de plan en el medio y no se les pudo devolver su cuota: Mercado
    // Pago les cobra el precio de acá, no el anterior. Aparte de `failures`,
    // que sí siguen con la cuota anterior.
    refundFailures: [],
    notified: 0,
    // A quiénes no les llegó el correo, para avisarles por otro medio. `applied`
    // dice si igual les cambió la cuota: solo una baja; un aumento sin aviso no.
    mailFailures: [],
  }

  let mp = null
  if (tanda.length) {
    try {
      mp = client || (await createSubscriptionClient())
    } catch (error) {
      logger.error('[PRECIO] Mercado Pago no está configurado', { error: error?.message })
      throw errorConEstado('Mercado Pago no está disponible. Probá de nuevo en un rato.', 503)
    }
  }

  for (const tenant of tanda) {
    const guardada = tenant.integrations?.subscriptionMercadoPago || {}
    const quien = { tenantId: String(tenant._id), name: tenant.name }
    const soltar = await tomarSuscripcion({ Tenant, tenant, filtro: pendientes() })
    if (!soltar) continue

    let avisado = false

    try {
      const preapproval = await mp.get({ id: sanitizeString(guardada.subscriptionId) })

      if (String(preapproval?.status || '').toLowerCase() !== 'authorized') {
        throw errorConEstado(
          `La suscripción no está autorizada en Mercado Pago (estado: ${preapproval?.status || 'desconocido'}).`,
          422,
        )
      }

      const anterior = readProviderAmountArs(preapproval)
      // Sin saber cuánto paga hoy, se avisa: cobrar de más sin aviso es el error caro.
      const sube = anterior === null || anterior < priceArs
      const set = {}

      if (sube) {
        const proximo =
          readProviderBillingDates(preapproval).nextBillingAt || guardada.nextBillingAt || null
        const desde = firstChargeAfterNotice(proximo)

        if (!desde) {
          throw errorConEstado('Mercado Pago no informó la fecha del próximo cobro.', 422)
        }

        const creditos = getPlanCredits(rawPlan, { priceArs })
        const masCreditos =
          anterior !== null && creditos > getPlanCredits(rawPlan, { priceArs: anterior })
        const motivo = await avisarCuota({
          notify,
          tenant,
          data: {
            plan: rawPlan,
            previousAmountArs: anterior,
            newAmountArs: priceArs,
            effectiveDate: desde,
            newCredits: masCreditos ? creditos : null,
          },
        })

        if (motivo) {
          result.processed += 1
          result.mailFailures.push({ ...quien, error: motivo, applied: false })
          await marcarFallida({ Tenant, tenant, priceArs, motivo })
          continue
        }

        result.notified += 1

        const anotado = await Tenant.findOneAndUpdate(comoSeLeyo(tenant), {
          $set: {
            'integrations.subscriptionMercadoPago.announcedAmountArs': priceArs,
            'integrations.subscriptionMercadoPago.announcedPlan': rawPlan,
            'integrations.subscriptionMercadoPago.announcedSubscriptionId': sanitizeString(
              guardada.subscriptionId,
            ),
            'integrations.subscriptionMercadoPago.announcedFrom': desde,
            'integrations.subscriptionMercadoPago.announcedAt': new Date(),
            'integrations.subscriptionMercadoPago.announcedAppliedAt': null,
            ...(anterior === null
              ? {}
              : { 'integrations.subscriptionMercadoPago.amountArs': anterior }),
          },
        })

        if (!anotado) {
          // Cambió de plan mientras se le avisaba: sigue con la cuota de su plan nuevo.
          result.processed += 1
          result.conflicts += 1
          continue
        }

        avisado = true

        if (desde > new Date(proximo)) {
          result.processed += 1
          result.announced += 1
          result.deferred += 1
          continue
        }

        set['integrations.subscriptionMercadoPago.announcedAppliedAt'] = new Date()
      } else {
        // Un aviso de un precio que ya no es deja de valer.
        set['integrations.subscriptionMercadoPago.announcedAmountArs'] = null
      }

      const { guardado, devolucionFallida } = await fijarCuota({
        Tenant,
        mp,
        tenant,
        priceArs,
        anterior,
        set,
      })
      result.processed += 1

      if (!guardado) {
        result.conflicts += 1
        if (devolucionFallida) result.refundFailures.push({ ...quien, error: devolucionFallida })
        continue
      }

      if (sube) {
        result.announced += 1
        continue
      }

      if (anterior === priceArs) {
        result.alreadyAligned += 1
        continue
      }

      result.updated += 1

      if (notify) {
        const motivo = await avisarCuota({
          notify,
          tenant,
          data: {
            plan: rawPlan,
            previousAmountArs: anterior,
            newAmountArs: priceArs,
            nextPaymentDate: guardada.nextBillingAt || null,
          },
        })

        if (motivo) result.mailFailures.push({ ...quien, error: motivo, applied: true })
        else result.notified += 1
      }
    } catch (error) {
      if (esPasajero(error)) {
        logger.warn('[PRECIO] Mercado Pago no respondió; se corta la tanda', {
          tenantId: String(tenant._id),
          error: error?.message,
        })
        result.retryLater = true
        // El aviso ya salió y no se manda otro: la cuota se la pone la auditoría.
        if (avisado) {
          result.processed += 1
          result.announced += 1
        }
        break
      }

      const motivo = motivoDe(error)
      result.processed += 1
      result.failed += 1
      result.failures.push({ ...quien, error: motivo })
      await marcarFallida({ Tenant, tenant, priceArs, motivo })
    } finally {
      await soltar()
    }
  }

  // Todos los planes, no solo este: una devolución fallida deja pendiente al
  // comercio en su plan nuevo, y esa tarjeta tiene que mostrar el botón ya.
  const estados = await getSubscriptionPriceStatus({ Tenant })
  const estado = estados.find(row => row.plan === rawPlan)

  logger.info('[PRECIO] Cuota del catálogo aplicada a suscriptos', {
    plan: rawPlan,
    priceArs,
    changedByEmail,
    processed: result.processed,
    announced: result.announced,
    deferred: result.deferred,
    updated: result.updated,
    alreadyAligned: result.alreadyAligned,
    failed: result.failed,
    conflicts: result.conflicts,
    retryLater: result.retryLater,
    notified: result.notified,
    mailFailures: result.mailFailures.length,
    refundFailures: result.refundFailures.length,
  })

  return { ...result, remaining: estado.pending, status: estado, statuses: estados }
}

/**
 * Pone en Mercado Pago los aumentos avisados que estaban esperando.
 *
 * Son los de quienes renovaban dentro de los 15 días: esa renovación sale con la cuota
 * anterior, y la nueva recién se pone cuando el PRÓXIMO cobro ya es el que se le anunció.
 * Antes no, o ese cobro saldría aumentado sin los 15 días. La corre la auditoría de
 * suscripciones, así que lo que falla por Mercado Pago se reintenta en la pasada siguiente.
 *
 * Solo si el precio anunciado sigue siendo el del plan: si el dueño lo cambió, ese aviso
 * ya no vale (dropStaleAnnouncements).
 */
export const applyAnnouncedPrices = async ({ Tenant, client = null }) => {
  const result = { applied: 0, waiting: 0, failed: 0 }
  let mp = client

  for (const plan of AI_PLANS) {
    const priceArs = getPlanMonthlyPriceArs(plan)
    if (!(priceArs > 0)) continue

    const enEspera = () =>
      suscriptosDelPlan(plan, {
        $and: [
          avisoEnEspera(plan, priceArs),
          {
            subscriptionStatus: 'active',
            'integrations.subscriptionMercadoPago.amountSyncFailedForArs': { $ne: priceArs },
            // Si falta más de un mes, antes hay otro cobro con la cuota de hoy: ni se le
            // pregunta a Mercado Pago.
            'integrations.subscriptionMercadoPago.announcedFrom': {
              $lte: new Date(Date.now() + 32 * DIA_MS),
            },
          },
          sinTomar(),
        ],
      })

    const tenants = await Tenant.find(enEspera())
      .sort({ _id: 1 })
      .select('name plan integrations.subscriptionMercadoPago')
      .lean()

    for (const tenant of tenants) {
      const guardada = tenant.integrations.subscriptionMercadoPago
      const soltar = await tomarSuscripcion({ Tenant, tenant, filtro: enEspera() })
      if (!soltar) continue

      try {
        mp = mp || (await createSubscriptionClient())

        const preapproval = await mp.get({ id: sanitizeString(guardada.subscriptionId) })
        const { nextBillingAt } = readProviderBillingDates(preapproval)
        const autorizada = String(preapproval?.status || '').toLowerCase() === 'authorized'
        const minimo = Math.max(
          new Date(guardada.announcedAt).getTime() + PRICE_NOTICE_DAYS * DIA_MS,
          new Date(guardada.announcedFrom).getTime() - MARGEN_DE_FECHA_MS,
        )

        if (!autorizada || !nextBillingAt || !(nextBillingAt.getTime() >= minimo)) {
          result.waiting += 1
          continue
        }

        const { guardado } = await fijarCuota({
          Tenant,
          mp,
          tenant,
          priceArs,
          anterior: readProviderAmountArs(preapproval),
          set: { 'integrations.subscriptionMercadoPago.announcedAppliedAt': new Date() },
        })
        if (guardado) result.applied += 1
      } catch (error) {
        if (esPasajero(error)) {
          logger.warn('[PRECIO] Mercado Pago no respondió; los aumentos avisados siguen después', {
            tenantId: String(tenant._id),
            error: error?.message,
          })
          return result
        }

        result.failed += 1
        await marcarFallida({ Tenant, tenant, priceArs, motivo: motivoDe(error) })
      } finally {
        await soltar()
      }
    }
  }

  if (result.applied || result.failed) {
    logger.info('[PRECIO] Aumentos avisados puestos en Mercado Pago', result)
  }

  return result
}

/**
 * El precio del plan cambió: los avisos de otro precio que todavía no se aplicaron ya no
 * valen. Sin esto, volver más adelante a ese precio lo cobraría con un aviso viejo.
 */
export const dropStaleAnnouncements = ({ Tenant, plan }) =>
  Tenant.updateMany(
    {
      'integrations.subscriptionMercadoPago.announcedPlan': plan,
      'integrations.subscriptionMercadoPago.announcedAppliedAt': null,
      'integrations.subscriptionMercadoPago.announcedAmountArs': {
        $nin: [null, getPlanMonthlyPriceArs(plan)],
      },
    },
    { $set: { 'integrations.subscriptionMercadoPago.announcedAmountArs': null } },
  )

// ─── AUDITORÍA CONTRA EL PROVEEDOR ─────────────────────────────────────────
//
// QUÉ PROBLEMA RESUELVE
//
// El estado de suscripción de un comercio se mantiene por eventos: el alta lo
// escribe el flujo síncrono del panel, y todo lo demás —renovaciones, pagos
// rechazados, cancelaciones— llega SOLO por webhook. Un evento perdido deja
// deriva permanente y silenciosa, y ese estado decide si el comercio puede
// usar la plataforma.
//
// No es hipotético. Medido el 19/09/2026 sobre el único comercio con
// suscripción real:
//
//   Mercado Pago   status: cancelled
//   Henkart          status: authorized · subscriptionStatus: active · plan: pro
//
// La cancelación ocurrió mientras el webhook devolvía 403 —faltaba en
// csrfExemptRoutes— y nunca llegó. Arreglar el webhook evita la deriva futura;
// no reconcilia la que ya existe, y nada la iba a encontrar.
//
// La contabilidad de IA ya tenía esto: auditAccounting compara las tres
// representaciones y avisa. Las suscripciones no tenían nada equivalente, y
// ahí lo que está en juego no son centavos sino el acceso a la plataforma.
//
// NUNCA CORRIGE
//
// Mismo criterio que aiAccountingService, y por el mismo motivo: corregir un
// estado sin que una persona haya mirado la evidencia convierte un fallo de
// lectura en pérdida de datos. Un timeout con Mercado Pago no puede dar de
// baja a un comercio que está pagando.
//
// POR QUÉ USA mapMercadoPagoSubscriptionStatus Y NO COMPARA EL CRUDO
//
// Es el MISMO mapeo que aplica el webhook al recibir un evento. Si la
// auditoría interpretara los estados por su cuenta, podría reportar una deriva
// que el webhook nunca va a cerrar —porque para él no es deriva— y el aviso
// quedaría sonando para siempre.

/** Ni hallazgo ni silencio: no se pudo preguntar. */
const NO_VERIFICABLE = 'no_verificable'

/**
 * Compara el estado guardado de cada suscripción contra el del proveedor.
 *
 * @returns {Promise<SubscriptionAudit>}
 *
 * @typedef {Object} SubscriptionAudit
 * @property {number} checked      - cuántas se pudieron consultar
 * @property {Array}  findings     - las que no coinciden
 * @property {Array}  unverifiable - las que el proveedor no contestó
 * @property {boolean} balanced
 */
// POR TANDAS
//
// Cada comercio suscripto es una consulta a Mercado Pago. Antes iban todos, de a uno, en
// cada pasada: con unos 300 ms por consulta, a los dos mil comercios la pasada ya no
// entraba en los 10 minutos que la espera el programador externo, y los del final no se
// miraban nunca. Ahora cada pasada mira una tanda, empezando por los que hace más que no
// se miran, y marca a cada uno. La siguiente sigue desde ahí.
//
// Con 500 por pasada y una pasada cada seis horas, cada comercio se mira por lo menos una
// vez por día hasta los dos mil; con más, el aviso de abajo dice que no da abasto.
export const SUBSCRIPTION_AUDIT_BATCH_SIZE = 500
// Unas pocas consultas a la vez: cinco veces más rápido sin acercarse a los límites del
// proveedor.
export const SUBSCRIPTION_AUDIT_CONCURRENCY = 5
// Un comercio que no se miró en este tiempo es señal de que la tanda quedó corta.
export const SUBSCRIPTION_AUDIT_STALE_MS = 48 * 60 * 60 * 1000

const conSuscripcionEnProveedor = () => ({
  'integrations.subscriptionMercadoPago.subscriptionId': { $exists: true, $ne: null },
})

const SELECCION_AUDITORIA =
  'slug plan subscriptionStatus integrations.subscriptionMercadoPago domains.hostname domains.status'

export const auditSubscriptions = async ({
  Tenant,
  client = null,
  batchSize = SUBSCRIPTION_AUDIT_BATCH_SIZE,
  concurrency = SUBSCRIPTION_AUDIT_CONCURRENCY,
  now = new Date(),
} = {}) => {
  if (!Tenant) throw new Error('auditSubscriptions requiere el modelo Tenant')

  // Los que hace más que no se intentan primero; los que nunca se intentaron (null) antes
  // que todos. Se ordena por el intento y no por la comparación: si no, los que Mercado
  // Pago no contesta nunca quedarían siempre adelante y, siendo 500, taparían al resto.
  const tenants = await Tenant.find(conSuscripcionEnProveedor())
    .sort({ 'integrations.subscriptionMercadoPago.auditAttemptedAt': 1, _id: 1 })
    .limit(batchSize)
    .select(SELECCION_AUDITORIA)
    .lean()

  // Los activos sin cobro verificado salen de la base, no de Mercado Pago: se miran todos
  // en cada pasada, no solo los de la tanda.
  const activosSuscriptos = await Tenant.find({
    ...conSuscripcionEnProveedor(),
    subscriptionStatus: 'active',
  })
    .select(SELECCION_AUDITORIA)
    .lean()

  // EL PUNTO CIEGO: ACTIVO SIN SUSCRIPCIÓN EN EL PROVEEDOR
  //
  // La consulta de arriba solo alcanza a quien TIENE subscriptionId. Un
  // comercio activo sin esa referencia no se compara contra nada: es
  // invisible para esta auditoría, y puede estar usando la plataforma sin que
  // nadie verifique que pagó.
  //
  // No se cuenta como hallazgo, a propósito. El comercio del propio dueño de
  // la plataforma está legítimamente en ese estado —no puede suscribirse,
  // pagador y receptor serían la misma cuenta— y convertirlo en descuadre
  // haría sonar el aviso cada hora para siempre, que es como se deja de leer.
  //
  // Se informa y queda a la vista. Un activo sin proveedor que NO sea el
  // dueño es algo que alguien tiene que mirar.
  const sinProveedor = await Tenant.find({
    subscriptionStatus: { $in: ['active', 'past_due'] },
    $or: [
      { 'integrations.subscriptionMercadoPago.subscriptionId': { $exists: false } },
      { 'integrations.subscriptionMercadoPago.subscriptionId': null },
    ],
  })
    .select('slug plan subscriptionStatus')
    .lean()

  const findings = []
  const unverifiable = []
  let checked = 0

  // Sin comercios suscriptos no hay nada que preguntar, y crear el cliente
  // igual hacía fallar la auditoría entera cuando la credencial no está
  // configurada — el caso de cualquier entorno que todavía no cobra.
  const listaSinProveedor = sinProveedor.map(t => ({
    tenantId: String(t._id),
    slug: t.slug,
    plan: t.plan,
    subscriptionStatus: t.subscriptionStatus,
  }))

  // ACTIVOS SIN UN COBRO VERIFICADO DE SU SUSCRIPCIÓN
  //
  // "Activo" lo pone la autorización de la suscripción; el cobro llega en otro aviso.
  // Sin importe + fecha de un cobro aprobado tienen la parte de la prueba y no el cupo
  // entero (getPeriodAllowance). Tampoco es un hallazgo: recién autorizado es normal, y
  // un cobro de antes de que se guardara el importe se resuelve con el próximo. Se informa
  // para que alguien mire al que siga así.
  //
  // Y los que cambiaron de plan: siguen con el cobro del plan anterior, que el cupo y el
  // margen usan hasta que se registre el del plan nuevo. Medido el 09/12/2026: el aviso de
  // ese cobro llegó sin decir de qué suscripción era, y como el comercio no figuraba «sin
  // cobro», nadie lo buscó. El margen siguió con el importe del plan anterior.
  const sinCobroVerificado = activosSuscriptos
    .filter(
      t =>
        sanitizeString(t.subscriptionStatus) === 'active' &&
        (!Number.isFinite(getLastChargeTime(t)) || cobroDeOtraSuscripcion(t)) &&
        !isBillingExemptTenant(t),
    )
    .map(t => ({
      tenantId: String(t._id),
      slug: t.slug,
      plan: t.plan,
      // Con esto la pasada busca en Mercado Pago el cobro que no se registró.
      subscriptionId: sanitizeString(t.integrations?.subscriptionMercadoPago?.subscriptionId),
      // Tiene el cobro del plan anterior: no está con la parte de la prueba.
      chargeFromAnotherSubscription: Number.isFinite(getLastChargeTime(t)),
    }))

  // Cuántos hay en total y cuántos quedaron sin mirar hace demasiado. Se cuenta DESPUÉS de
  // marcar la tanda: lo que importa es lo que queda atrasado al terminar.
  const cobertura = async () => {
    const [total, stale] = await Promise.all([
      Tenant.countDocuments(conSuscripcionEnProveedor()),
      Tenant.countDocuments({
        ...conSuscripcionEnProveedor(),
        $or: [
          { 'integrations.subscriptionMercadoPago.auditedAt': null },
          {
            'integrations.subscriptionMercadoPago.auditedAt': {
              $lt: new Date(now.getTime() - SUBSCRIPTION_AUDIT_STALE_MS),
            },
          },
        ],
      }),
    ])

    return { total, batch: tenants.length, batchSize, stale }
  }

  if (!tenants.length) {
    return {
      checked: 0,
      findings: [],
      unverifiable: [],
      withoutProvider: listaSinProveedor,
      withoutVerifiedCharge: sinCobroVerificado,
      balanced: true,
      coverage: await cobertura(),
    }
  }

  // Un solo cliente para todas: crearlo por comercio multiplicaría las
  // conexiones sin ganar nada, y si la credencial no sirve falla una vez.
  const mp = client || (await createSubscriptionClient())

  // Un resultado por comercio, en el orden de la tanda: con consultas en paralelo, empujar a
  // las listas a medida que vuelven las dejaría en un orden distinto en cada pasada.
  const resultados = new Array(tenants.length)

  const compararUno = async tenant => {
    const guardado = tenant.integrations?.subscriptionMercadoPago || {}
    const subscriptionId = sanitizeString(guardado.subscriptionId)

    let proveedor
    try {
      proveedor = await mp.get({ id: subscriptionId })
    } catch (error) {
      // No saber NO es lo mismo que estar mal. Separarlo es lo que impide que
      // una caída del proveedor se lea como una cancelación masiva.
      return {
        unverifiable: {
          tenantId: String(tenant._id),
          slug: tenant.slug,
          subscriptionId,
          reason: NO_VERIFICABLE,
          message: error?.message || 'sin respuesta',
        },
      }
    }

    const esperado = mapMercadoPagoSubscriptionStatus(proveedor?.status, proveedor?.reason || '')
    const almacenado = sanitizeString(tenant.subscriptionStatus)

    if (esperado === almacenado) return { checked: true }

    // Una suscripción sigue autorizada mientras sus cobros fallan o se revierten, y una
    // pausa queda en past_due a propósito. Nada de eso es deriva: ningún aviso la va a
    // cerrar, y el comercio figuraría como descuadre indefinidamente.
    if (almacenado === 'past_due' && ['active', 'paused'].includes(esperado)) {
      return { checked: true }
    }

    return {
      checked: true,
      finding: {
        tenantId: String(tenant._id),
        slug: tenant.slug,
        subscriptionId,
        stored: { subscriptionStatus: almacenado, plan: tenant.plan },
        provider: { status: proveedor?.status || null, mapped: esperado },
      },
    }
  }

  let siguiente = 0
  const trabajador = async () => {
    while (siguiente < tenants.length) {
      const indice = siguiente
      siguiente += 1
      resultados[indice] = await compararUno(tenants[indice])
    }
  }
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, tenants.length)) }, trabajador),
  )

  const comparados = []
  resultados.forEach((resultado, indice) => {
    if (resultado.unverifiable) unverifiable.push(resultado.unverifiable)
    if (resultado.finding) findings.push(resultado.finding)
    if (resultado.checked) {
      checked += 1
      comparados.push(tenants[indice]._id)
    }
  })

  // Toda la tanda pasa al final de la fila, contestara o no: el que falló se reintenta en la
  // próxima vuelta sin tapar a los que vienen detrás. La comparación solo se marca en los
  // que Mercado Pago contestó, así el que falla siempre sigue contando como atrasado y el
  // aviso lo muestra. Son los únicos datos que esto escribe: el estado y el plan no se tocan
  // (ver «NO corrige nada»).
  await Tenant.updateMany(
    { _id: { $in: tenants.map(t => t._id) } },
    { $set: { 'integrations.subscriptionMercadoPago.auditAttemptedAt': now } },
  )
  if (comparados.length) {
    await Tenant.updateMany(
      { _id: { $in: comparados } },
      { $set: { 'integrations.subscriptionMercadoPago.auditedAt': now } },
    )
  }

  return {
    checked,
    findings,
    unverifiable,
    withoutProvider: listaSinProveedor,
    withoutVerifiedCharge: sinCobroVerificado,
    balanced: findings.length === 0,
    coverage: await cobertura(),
  }
}

// ─── COBROS CUYO AVISO SE PERDIÓ ────────────────────────────────────────────
//
// El webhook es la vía normal, y cuando un aviso se pierde nadie lo vuelve a mandar.
// Medido el 09/12/2026: un comercio pagó su primer cobro y quedó «sin cobro
// confirmado», con la parte de la prueba del cupo, porque el aviso llegó antes de
// que Mercado Pago dejara leer el cobro (ver el caso «sin tenant» del webhook).
//
// La auditoría es lo que detecta a esos comercios. Para ellos, y solo para ellos,
// busca los cobros de su suscripción y registra el último aprobado. Es la única
// excepción a «detectar y avisar, nunca corregir»: no cambia el estado ni el plan
// de nadie, ni manda correos. Anota un cobro tal como lo informa Mercado Pago, con
// el mismo filtro que el webhook, así que nunca pisa uno más nuevo.

/**
 * ¿El último cobro registrado es de otra suscripción que la actual?
 *
 * Un cambio de plan da de alta otra suscripción y deja registrado el cobro de la
 * anterior. Los cobros registrados antes de anotar de qué suscripción eran no lo
 * dicen: para ellos decide la fecha, y uno de antes del alta de la actual es de otra.
 */
const cobroDeOtraSuscripcion = tenant => {
  const guardado = tenant?.integrations?.subscriptionMercadoPago || {}
  const delCobro = sanitizeString(guardado.lastPaymentSubscriptionId)
  if (delCobro) return delCobro !== sanitizeString(guardado.subscriptionId)

  const alta = new Date(guardado.subscribedAt || NaN).getTime()
  return Number.isFinite(alta) && getLastChargeTime(tenant) < alta
}

/**
 * Registra el último cobro aprobado de una suscripción, leído de Mercado Pago.
 *
 * Devuelve lo registrado, o null si no había un cobro aprobado o ya estaba
 * registrado uno igual o más nuevo.
 */
export const recoverLastVerifiedCharge = async ({ Tenant, tenantId, subscriptionId, client }) => {
  const suscripcion = sanitizeString(subscriptionId)
  if (!Tenant || !tenantId || !suscripcion || !client) return null

  // Una página alcanza: quien llega acá no tiene NINGÚN cobro registrado de esta
  // suscripción, así que es una nueva o una cuyo cobro se perdió hace poco.
  const respuesta = await client.search({ options: { preapproval_id: suscripcion } })
  const cobros = Array.isArray(respuesta?.results) ? respuesta.results : []

  const ultimo = cobros
    // Si la búsqueda ignorara el filtro, traería cobros de otros comercios.
    .filter(cobro => String(cobro?.preapproval_id || '') === suscripcion)
    // El estado que vale es el del pago: el del cobro ('processed') no dice si salió.
    .filter(cobro => sanitizeString(cobro?.payment?.status).toLowerCase() === 'approved')
    .map(cobro => ({
      importe: readProviderAmountArs(cobro),
      // La del débito: es la del período que paga (ver conRespaldoDelAviso).
      fecha: new Date(cobro?.debit_date || cobro?.date_created || NaN),
      paymentId: cobro?.payment?.id ? String(cobro.payment.id) : null,
    }))
    .filter(cobro => cobro.importe !== null && Number.isFinite(cobro.fecha.getTime()))
    .sort((a, b) => b.fecha - a.fecha)[0]

  if (!ultimo) return null

  // Mismo filtro que el webhook: solo si es más nuevo que lo guardado. Y solo si la
  // suscripción sigue siendo la suya: si se dio de alta otra en el medio, el cobro
  // es de la anterior.
  const registrado = await Tenant.findOneAndUpdate(
    {
      _id: tenantId,
      'integrations.subscriptionMercadoPago.subscriptionId': suscripcion,
      $or: [
        { 'integrations.subscriptionMercadoPago.lastPaymentAmountAt': null },
        { 'integrations.subscriptionMercadoPago.lastPaymentAmountAt': { $lt: ultimo.fecha } },
      ],
    },
    {
      $set: {
        'integrations.subscriptionMercadoPago.lastPaymentAmountArs': ultimo.importe,
        'integrations.subscriptionMercadoPago.lastPaymentAmountAt': ultimo.fecha,
        ...(ultimo.paymentId
          ? { 'integrations.subscriptionMercadoPago.lastPaymentId': ultimo.paymentId }
          : {}),
        'integrations.subscriptionMercadoPago.lastPaymentSubscriptionId': suscripcion,
      },
    },
  )

  if (!registrado) {
    // Si lo registrado ES el último cobro de esta suscripción —el mismo pago—, solo le
    // faltaba decir de cuál es (se guardó antes de anotarlo): sin esto se buscaría cada
    // vez. Solo con el mismo pago. Por la fecha no alcanza: la suscripción anterior puede
    // cobrar una vez más mientras se da de baja, y anotar ese cobro como de esta haría
    // que la auditoría dejara de buscar el de verdad.
    if (ultimo.paymentId) {
      await Tenant.updateOne(
        {
          _id: tenantId,
          'integrations.subscriptionMercadoPago.subscriptionId': suscripcion,
          'integrations.subscriptionMercadoPago.lastPaymentSubscriptionId': { $ne: suscripcion },
          'integrations.subscriptionMercadoPago.lastPaymentId': ultimo.paymentId,
        },
        { $set: { 'integrations.subscriptionMercadoPago.lastPaymentSubscriptionId': suscripcion } },
      )
    }
    return null
  }

  // Lo mismo que hace el webhook con un cobro: el cupo de IA nuevo arranca acá. Se
  // carga acá y no arriba para no arrastrar el stack de IA a todo consumidor de
  // este servicio. Si falla, el cobro ya quedó: el comercio sigue con la cuenta de
  // antes, que no le regala nada.
  try {
    const { markAiRenewal } = await import('./ai/aiCredentialsService.js')
    await markAiRenewal(tenantId, ultimo.fecha)
  } catch (error) {
    logger.warn('[SUSCRIPCIONES] No se pudo marcar el cobro recuperado en el cupo de IA', {
      tenantId: String(tenantId),
      error: error.message,
    })
  }

  return { amountArs: ultimo.importe, chargedAt: ultimo.fecha, paymentId: ultimo.paymentId }
}

/**
 * Recorre los activos sin cobro verificado y recupera el cobro de cada uno.
 *
 * Devuelve los ids de los comercios recuperados. Uno que falla no frena a los
 * demás, y si Mercado Pago no responde no se recupera ninguno: se reintenta en la
 * próxima pasada.
 */
export const recoverLostCharges = async ({ Tenant, tenants = [], client = null } = {}) => {
  const recuperados = new Set()
  if (!tenants.length) return recuperados

  let cliente = client
  try {
    cliente = cliente || (await createSubscriptionInvoiceClient())
  } catch (error) {
    logger.warn('[SUSCRIPCIONES] No se pueden buscar los cobros perdidos', {
      error: error.message,
    })
    return recuperados
  }

  for (const t of tenants) {
    try {
      const cobro = await recoverLastVerifiedCharge({
        Tenant,
        tenantId: t.tenantId,
        subscriptionId: t.subscriptionId,
        client: cliente,
      })

      if (cobro) {
        recuperados.add(t.tenantId)
        logger.info('[SUSCRIPCIONES] Cobro recuperado de Mercado Pago', {
          tenantId: t.tenantId,
          comercio: t.slug,
          importeArs: cobro.amountArs,
          cobradoEl: cobro.chargedAt,
          paymentId: cobro.paymentId,
        })
      }
    } catch (error) {
      logger.warn('[SUSCRIPCIONES] No se pudo buscar el cobro de un comercio', {
        tenantId: t.tenantId,
        error: error.message,
      })
    }
  }

  return recuperados
}

/**
 * Da de baja en Mercado Pago las suscripciones que quedaron anotadas para cancelar.
 *
 * Las anota subscriptionCtrl: la que reemplaza una subida de plan, en la misma
 * escritura que guarda la nueva, y cualquier baja que Mercado Pago no aceptó. Sin
 * esto, una baja fallida solo quedaba en el log y la suscripción vieja podía seguir
 * cobrando todos los meses junto a la nueva.
 *
 * Primero se pregunta cómo está: una ya cancelada no se vuelve a cancelar, solo sale
 * de la lista. La vigente del comercio nunca se cancela: si figura anotada, es un
 * error de la lista, y se saca. Una que falla queda para la próxima pasada.
 */
export const cancelOrphanSubscriptions = async ({ Tenant, client = null } = {}) => {
  const resultado = { cancelled: [], failed: [] }
  const campo = 'integrations.subscriptionMercadoPago.toCancelSubscriptionIds'

  const tenants = await Tenant.find({ [`${campo}.0`]: { $exists: true } })
    .select(
      '_id slug integrations.subscriptionMercadoPago.subscriptionId integrations.subscriptionMercadoPago.toCancelSubscriptionIds',
    )
    .lean()

  if (!tenants.length) return resultado

  let cliente = client
  try {
    cliente = cliente || (await createSubscriptionClient())
  } catch (error) {
    logger.error('[SUSCRIPCIONES] No se pueden dar de baja las suscripciones pendientes', {
      error: error.message,
    })
    return resultado
  }

  for (const t of tenants) {
    const guardada = t.integrations?.subscriptionMercadoPago || {}

    for (const id of guardada.toCancelSubscriptionIds || []) {
      try {
        if (id !== guardada.subscriptionId) {
          const suscripcion = await cliente.get({ id })

          if (String(suscripcion?.status || '').toLowerCase() !== 'cancelled') {
            await cliente.update({ id, body: { status: 'cancelled' } })
          }
        }

        await Tenant.updateOne({ _id: t._id }, { $pull: { [campo]: id } })
        resultado.cancelled.push({ tenantId: String(t._id), subscriptionId: id })
        logger.info('[SUSCRIPCIONES] Suscripción reemplazada dada de baja', {
          tenantId: String(t._id),
          comercio: t.slug,
          subscriptionId: id,
          vigente: id === guardada.subscriptionId,
        })
      } catch (error) {
        resultado.failed.push({ tenantId: String(t._id), subscriptionId: id })
        // En error: mientras siga sin baja, puede estar cobrando junto a la vigente.
        logger.error('[SUSCRIPCIONES] No se pudo dar de baja una suscripción reemplazada', {
          tenantId: String(t._id),
          comercio: t.slug,
          subscriptionId: id,
          error: error.message,
        })
      }
    }
  }

  return resultado
}

// ─── CICLO AUTOMÁTICO ───────────────────────────────────────────────────────
//
// DETECTAR → REGISTRAR → AVISAR. Nunca corregir. Mismo criterio que
// aiAccountingService, y acá lo que está en juego es más grande: el estado de
// suscripción decide si un comercio puede usar la plataforma.
//
// Las excepciones son dos, y ninguna toca estado ni plan: el cobro cuyo aviso se
// perdió (recoverLostCharges), que anota lo que Mercado Pago ya cobró, y la baja de
// una suscripción reemplazada que no se pudo hacer en su momento
// (cancelOrphanSubscriptions).

let cicloRef = null

// El timer de la pasada de arranque, guardado para poder cancelarlo: sin esto,
// detener el ciclo deja una auditoría pendiente que se dispara después — en un
// test, sobre una base ya cerrada.
let arranqueRef = null

const envEnteroPositivo = (nombre, porDefecto) => {
  const valor = Number(process.env[nombre])
  return Number.isFinite(valor) && valor > 0 ? Math.floor(valor) : porDefecto
}

/**
 * Cuánto se espera el cobro de una suscripción antes de avisar por correo. El cobro de
 * una recién autorizada llega en minutos, en otro aviso de Mercado Pago; y la auditoría
 * ya lo busca sola en cada pasada (recoverLostCharges). Un día sin aparecer ya no es
 * demora: o el cobro se rechazó, o el aviso se perdió y tampoco se encuentra.
 */
const ESPERA_DEL_COBRO_MS = 24 * 60 * 60 * 1000

/**
 * Avisa por correo al dueño de la plataforma de los comercios activos que siguen sin el
 * cobro de su suscripción: el que nunca tuvo uno, y el que cambió de plan y no tiene el
 * del plan nuevo. Hasta acá solo quedaba en el log, y nadie lo lee a diario.
 *
 * Una sola vez por suscripción (chargeAlertSubscriptionId), y solo si pasó el plazo
 * desde el alta. Se anota después de mandar: si el correo no sale, la próxima pasada
 * lo reintenta.
 *
 * @param {{Tenant: any, tenants: Array<{tenantId: string, slug: string, plan: string, subscriptionId: string, chargeFromAnotherSubscription: boolean}>, notify?: Function, now?: number}} opciones
 * @returns {Promise<{notified: string[]}>} los comercios avisados
 */
export const notifyChargesStillMissing = async ({
  Tenant,
  tenants = [],
  notify = null,
  now = Date.now(),
} = {}) => {
  if (!tenants.length) return { notified: [] }

  const espera = envEnteroPositivo('SUBSCRIPTION_CHARGE_ALERT_AFTER_MS', ESPERA_DEL_COBRO_MS)

  const guardados = await Tenant.find({ _id: { $in: tenants.map(t => t.tenantId) } })
    .select(
      'integrations.subscriptionMercadoPago.subscribedAt integrations.subscriptionMercadoPago.chargeAlertSubscriptionId',
    )
    .lean()

  const porId = new Map(
    guardados.map(guardado => [
      String(guardado._id),
      guardado.integrations?.subscriptionMercadoPago || {},
    ]),
  )

  const pendientes = tenants.filter(t => {
    const guardado = porId.get(String(t.tenantId))

    if (!guardado || !t.subscriptionId) return false
    if (guardado.chargeAlertSubscriptionId === t.subscriptionId) return false

    // Sin fecha de alta (una suscripción de antes de que se guardara) no hay de qué
    // esperar: si sigue sin cobro, ya pasó el plazo.
    const alta = new Date(guardado.subscribedAt || NaN).getTime()
    return !Number.isFinite(alta) || now - alta >= espera
  })

  if (!pendientes.length) return { notified: [] }

  // Se carga acá, como notifySubscriptionDrift: solo hace falta cuando hay algo que avisar.
  const avisar =
    notify || (await import('./ai/aiBudgetNotifier.js')).notifyMissingSubscriptionCharges
  const envio = await avisar(pendientes)

  if (!envio?.sent) return { notified: [] }

  // Con la suscripción en el filtro: si mientras tanto el comercio se suscribió a otra,
  // la marca no le tapa el aviso de la nueva.
  await Promise.all(
    pendientes.map(t =>
      Tenant.updateOne(
        {
          _id: t.tenantId,
          'integrations.subscriptionMercadoPago.subscriptionId': t.subscriptionId,
        },
        {
          $set: {
            'integrations.subscriptionMercadoPago.chargeAlertSubscriptionId': t.subscriptionId,
          },
        },
      ),
    ),
  )

  return { notified: pendientes.map(t => String(t.tenantId)) }
}

/**
 * Una pasada: compara contra el proveedor y avisa si algo no coincide.
 */
export const runSubscriptionAudit = async ({ Tenant } = {}) => {
  try {
    const modelo = Tenant || (await import('../models/tenantModel.js')).default

    // Aparte, para que un fallo acá no se lleve puesta la auditoría.
    try {
      await cancelOrphanSubscriptions({ Tenant: modelo })
    } catch (error) {
      logger.error('[SUSCRIPCIONES] Falló la baja de suscripciones pendientes', {
        error: error.message,
      })
    }

    // También aparte, por lo mismo.
    try {
      await applyAnnouncedPrices({ Tenant: modelo })
    } catch (error) {
      logger.error('[SUSCRIPCIONES] No se pudieron aplicar los aumentos avisados', {
        error: error.message,
      })
    }

    // Antes de la auditoría: si Mercado Pago no responde, los avisos salen igual.
    try {
      const { runStorePauseCycle } = await import('./platform/storePauseService.js')
      await runStorePauseCycle()
    } catch (error) {
      logger.error('[SUSCRIPCIONES] Falló la pausa de tiendas sin pago', {
        error: error.message,
      })
    }

    const auditoria = await auditSubscriptions({ Tenant: modelo })

    // Si hay comercios sin comparar hace más de dos días, la tanda quedó corta para la
    // cantidad de comercios: hay que agrandarla o correr la auditoría más seguido.
    if (auditoria.coverage?.stale > 0) {
      logger.warn('[SUSCRIPCIONES] La auditoría no da abasto: hay comercios sin comparar', {
        sinCompararHaceMasDeDosDias: auditoria.coverage.stale,
        total: auditoria.coverage.total,
        porPasada: auditoria.coverage.batchSize,
        // Los que Mercado Pago no confirmó también quedan atrasados: si son muchos, el
        // problema es el proveedor, no el tamaño de la tanda.
        sinRespuestaDeMercadoPago: auditoria.unverifiable.length,
      })
    }

    if (auditoria.withoutProvider?.length) {
      logger.warn('[SUSCRIPCIONES] Comercios activos sin suscripción en el proveedor', {
        cantidad: auditoria.withoutProvider.length,
        comercios: auditoria.withoutProvider.map(t => `${t.slug} (${t.plan})`),
        nota: 'El comercio del dueño de la plataforma está legítimamente así.',
      })
    }

    if (auditoria.withoutVerifiedCharge?.length) {
      const recuperados = await recoverLostCharges({
        Tenant: modelo,
        tenants: auditoria.withoutVerifiedCharge,
      })
      // Se informa a quien sigue sin cobro: el recuperado ya quedó en el log.
      const siguen = auditoria.withoutVerifiedCharge.filter(t => !recuperados.has(t.tenantId))
      const sinNinguno = siguen.filter(t => !t.chargeFromAnotherSubscription)
      const conElAnterior = siguen.filter(t => t.chargeFromAnotherSubscription)

      if (sinNinguno.length) {
        logger.warn(
          '[SUSCRIPCIONES] Activos sin un cobro verificado: tienen la parte de la prueba',
          {
            cantidad: sinNinguno.length,
            comercios: sinNinguno.map(t => `${t.slug} (${t.plan})`),
          },
        )
      }

      // No pierden cupo: siguen con el del plan anterior. Pero el margen tampoco cambia
      // hasta que aparezca el cobro del plan nuevo.
      if (conElAnterior.length) {
        logger.warn(
          '[SUSCRIPCIONES] Cambiaron de plan y el cobro del plan nuevo todavía no aparece',
          {
            cantidad: conElAnterior.length,
            comercios: conElAnterior.map(t => `${t.slug} (${t.plan})`),
          },
        )
      }

      // Aparte, para que un correo que no sale no se lleve puesta la auditoría.
      try {
        await notifyChargesStillMissing({ Tenant: modelo, tenants: siguen })
      } catch (error) {
        logger.error('[SUSCRIPCIONES] No se pudo avisar de los cobros que faltan', {
          error: error.message,
        })
      }
    }

    if (auditoria.unverifiable.length) {
      // No es un hallazgo, pero tampoco silencio: si esto aparece siempre, la
      // auditoría no está auditando nada y conviene enterarse.
      logger.warn('[SUSCRIPCIONES] Suscripciones que el proveedor no pudo confirmar', {
        cantidad: auditoria.unverifiable.length,
        comercios: auditoria.unverifiable.map(u => u.slug),
      })
    }

    if (auditoria.balanced) {
      logger.info('[SUSCRIPCIONES] Coinciden con Mercado Pago', {
        verificadas: auditoria.checked,
      })
      return auditoria
    }

    // Nivel error y no warn: una diferencia significa que un comercio está
    // usando la plataforma sin pagar, o pagando sin poder usarla.
    logger.error('[SUSCRIPCIONES] El estado no coincide con Mercado Pago', {
      verificadas: auditoria.checked,
      findings: auditoria.findings,
    })

    // Se carga acá y no arriba: un import estático arrastraría el stack de
    // correo a TODO consumidor de este servicio, incluido el controlador de
    // pagos, que no manda mails. Solo hace falta cuando hay algo que avisar.
    const { notifySubscriptionDrift } = await import('./ai/aiBudgetNotifier.js')
    await notifySubscriptionDrift(auditoria)

    return auditoria
  } catch (error) {
    logger.error('[SUSCRIPCIONES] La auditoría falló', { error: error.message })
    return null
  }
}

/**
 * Arranca la auditoría periódica de suscripciones.
 *
 * UNA PASADA AL ARRANCAR, Y NO ES UN DETALLE
 *
 * Es la lección que ya dejó escrita startAccountingAudit: medido en los logs
 * de producción, esa auditoría arrancó 25 veces en una noche y su tick de
 * sesenta minutos no llegó a dispararse NI UNA. Un timer largo en un servicio
 * que se reinicia seguido es un timer que no corre.
 *
 * Una vez por hora alcanza: una suscripción no cambia de estado sola, y cada
 * pasada es una llamada al proveedor por comercio suscripto.
 */
export const startSubscriptionAudit = ({ logger: log = logger } = {}) => {
  if (process.env.SUBSCRIPTION_AUDIT_ENABLED === 'false') {
    log.info?.('[SUSCRIPCIONES] Auditoría automática deshabilitada')
    return
  }

  if (cicloRef) return

  const intervalMs = envEnteroPositivo('SUBSCRIPTION_AUDIT_INTERVAL_MS', 60 * 60 * 1000)
  // Con retraso y no en el instante cero: al arrancar hay conexiones
  // abriéndose, y consultar al proveedor no tiene urgencia de segundos.
  const arranqueMs = envEnteroPositivo('SUBSCRIPTION_AUDIT_ON_START_MS', 120 * 1000)

  arranqueRef = setTimeout(() => {
    pasadaProgramada(TRABAJO.SUSCRIPCIONES, runSubscriptionAudit, intervalMs).catch(error => {
      log.error?.('[SUSCRIPCIONES] La auditoría de arranque falló', { error: error.message })
    })
  }, arranqueMs)

  arranqueRef.unref?.()

  cicloRef = setInterval(() => {
    pasadaProgramada(TRABAJO.SUSCRIPCIONES, runSubscriptionAudit, intervalMs).catch(error => {
      log.error?.('[SUSCRIPCIONES] El ciclo falló', { error: error.message })
    })
  }, intervalMs)

  cicloRef.unref?.()

  log.info?.('[SUSCRIPCIONES] Auditoría automática iniciada', {
    intervalMinutes: Math.round(intervalMs / 60000),
    primeraPasadaEnSegundos: Math.round(arranqueMs / 1000),
  })
}

export const stopSubscriptionAudit = () => {
  if (arranqueRef) {
    clearTimeout(arranqueRef)
    arranqueRef = null
  }

  if (cicloRef) {
    clearInterval(cicloRef)
    cicloRef = null
  }
}

export default {
  buildMercadoPagoSubscriptionData,
  mapMercadoPagoSubscriptionError,
  mapMercadoPagoSubscriptionStatus,
  auditSubscriptions,
  runSubscriptionAudit,
  startSubscriptionAudit,
  stopSubscriptionAudit,
}
