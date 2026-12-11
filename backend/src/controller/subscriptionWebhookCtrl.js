// 📁 src/controller/subscriptionWebhookCtrl.js
// Webhook controller para eventos de Mercado Pago (suscripciones)

import Tenant from '../models/tenantModel.js'
import SubscriptionWebhookEvent, {
  WEBHOOK_EVENT_STATUS,
} from '../models/subscriptionWebhookEventModel.js'
import { sendTemplateEmail } from '../services/emailService.js'
import { getPlatformMercadoPagoAccount } from '../services/paymentTenantConfigService.js'
import { verifyMercadoPagoWebhookSignature } from '../services/paymentWebhookService.js'
import { AI_PLANS } from '../services/ai/aiPlanPolicy.js'
import { markAiRenewal } from '../services/ai/aiCredentialsService.js'
import { MP_CHARGEBACK_EVENT } from '../config/subscriptionConfig.js'
import {
  fetchPlatformPayment,
  fetchPreapproval,
  mapMercadoPagoSubscriptionStatus,
  readProviderAmountArs,
  readProviderBillingDates,
  resolveSubscriptionEventTarget,
} from '../services/subscriptionPaymentService.js'
import { env } from '../../config/env.js'
import logger from '../../config/logger.js'

// Los avisos cuyo recurso cambia de estado sin cambiar de id. Un cobro nace
// 'scheduled' y después se aprueba o se rechaza; una suscripción se autoriza y un
// día se cancela. Cada cambio llega con la misma clave, así que acá "ya procesado"
// no significa "no hay nada nuevo".
const EVENTOS_CON_ESTADO = new Set([
  'payment',
  'subscription_authorized_payment',
  'subscription_preapproval',
  MP_CHARGEBACK_EVENT,
])

// Los avisos que traen un cobro. Son los que no se pueden perder: de ellos sale lo
// cobrado, la renovación del cupo de IA y las reversiones.
const AVISOS_DE_COBRO = new Set(['payment', 'subscription_authorized_payment', MP_CHARGEBACK_EVENT])

// Cuánto se sigue pidiendo el reintento de un aviso de cobro cuya suscripción todavía
// no tiene comercio. Ver el caso «sin tenant» del webhook.
const VENTANA_DEL_ALTA_MS = 6 * 60 * 60 * 1000

// La referencia que lleva toda suscripción de la plataforma desde que se crea
// (buildMercadoPagoSubscriptionData) y que Mercado Pago copia en sus pagos.
const esReferenciaDeSuscripcion = referencia =>
  typeof referencia === 'string' && referencia.startsWith('sub:')

// Con estos estados el comercio tiene una suscripción cobrando.
const ESTADOS_DE_COBRO = ['active', 'past_due']

// Si el proceso murió con el evento en la mano, nadie más lo iba a retomar: el
// reintento de Mercado Pago lo encontraba "en curso" y contestaba 200 para siempre.
const EVENTO_EN_CURSO_MS = 10 * 60 * 1000

// Lo que se le dice al comercio. El código de Mercado Pago queda guardado tal cual
// para diagnosticar, pero 'cc_rejected_high_risk' no le dice nada a quien lo lee.
const MOTIVOS_DE_REVERSION = Object.freeze({
  refunded: 'El cobro fue reembolsado',
  charged_back: 'El cobro fue desconocido ante el emisor de la tarjeta (contracargo)',
})

// Un cobro aprobado más de esto antes que el último ya no paga el período actual.
// Es la mitad de un ciclo mensual: lejos de los reintentos de un mismo cobro y lejos
// del cobro siguiente.
const COBRO_DE_OTRO_CICLO_MS = 15 * 24 * 60 * 60 * 1000

const MOTIVOS_DE_RECHAZO = Object.freeze({
  cc_rejected_insufficient_amount: 'La tarjeta no tiene fondos suficientes',
  cc_rejected_high_risk: 'El cobro fue rechazado por prevención de fraude',
  cc_rejected_call_for_authorize: 'El banco pide que autorices el cobro',
  cc_rejected_card_disabled: 'La tarjeta está inhabilitada',
  cc_rejected_max_attempts: 'Se superó la cantidad de intentos con esta tarjeta',
  cc_rejected_bad_filled_security_code: 'El código de seguridad de la tarjeta es incorrecto',
  cc_rejected_bad_filled_date: 'La fecha de vencimiento de la tarjeta es incorrecta',
})

const sendResponse = (res, statusCode, success, message, data = null) => {
  res.status(statusCode).json({
    success,
    message,
    ...(data && { data }),
  })
}

/**
 * Clave de deduplicación del evento.
 *
 * Mercado Pago no manda un id de evento propio en el body de suscripciones, así
 * que se compone con lo que sí identifica al hecho: el tipo y el recurso. Dos
 * entregas del mismo evento producen la misma clave. Dos cambios de estado del
 * mismo recurso también: eso lo resuelve appliedState, ver EVENTOS_CON_ESTADO.
 *
 * `x-request-id` NO sirve: cambia en cada reintento, que es precisamente el
 * caso que hay que deduplicar.
 */
const buildEventId = ({ type, data }) =>
  `${String(type || '').trim()}:${String(idDelRecurso({ type, data })).trim()}`

/**
 * De qué recurso habla el aviso.
 *
 * En un contracargo no sirve `data.id`: es un número como 233000061680860000, más
 * grande que lo que JavaScript representa exacto, y JSON.parse ya lo redondeó. El
 * cobro viene aparte, en `data.payment_id`, y es todo lo que hace falta.
 */
const idDelRecurso = ({ type, data }) =>
  (type === MP_CHARGEBACK_EVENT ? data?.payment_id : data?.id) || ''

/**
 * Qué pasó con un cobro que ya no está aprobado.
 *
 * `partially_refunded` no aparece porque el cobro sigue `approved`: quedó plata
 * cobrada, y eso no deja el período sin pagar.
 *
 * Un contracargo `reimbursed` se resolvió a favor del vendedor. Cualquier otro
 * detalle cuenta como perdido: la documentación se contradice sobre `settled`.
 */
const clasificarReversion = payment => {
  const estado = String(payment?.status || '').toLowerCase()

  if (estado === 'refunded') return 'refunded'
  if (estado !== 'charged_back') return null

  return String(payment?.status_detail || '').toLowerCase() === 'reimbursed'
    ? 'reimbursed'
    : 'charged_back'
}

// El estado de un cobro, a los fines de saber si un aviso trae algo nuevo. El
// contracargo se resuelve sin cambiar de estado: solo cambia el detalle.
const estadoDelCobro = payment => {
  const estado = String(payment?.status || '').toLowerCase()

  return estado === 'charged_back' ? `${estado}:${payment?.status_detail || ''}` : estado
}

/** ¿Lo firmó Mercado Pago? Con la clave del entorno o la de la cuenta cargada en el panel. */
const firmaValida = async req => {
  if (verifyMercadoPagoWebhookSignature(req, { quiet: true })) return true

  const { webhookSecret } = await getPlatformMercadoPagoAccount()

  return (
    Boolean(webhookSecret) &&
    verifyMercadoPagoWebhookSignature(req, { tenantSecret: webhookSecret, quiet: true })
  )
}

/**
 * POST /api/webhooks/mercadopago/subscription
 * Webhook para eventos de suscripción recurrente en Mercado Pago
 *
 * Tipos de eventos:
 * - subscription_preapproval: la suscripción cambió, el estado hay que consultarlo
 * - subscription_authorized_payment y payment: un cobro de la suscripción
 * - subscription_update: cambio en la suscripción
 * - subscription_preapproval_create: suscripción creada
 * - subscription_authorized: pago aprobado
 * - subscription_failed: pago rechazado
 * - subscription_canceled: suscripción cancelada
 */
export const handleSubscriptionWebhook = async (req, res) => {
  // 1. FIRMA. El webhook de pagos ya la verificaba; este procesaba req.body
  // directo, o sea que cualquiera con la URL podía cancelar la suscripción de
  // un comercio o marcarla como pagada. Se usa la misma función, para que haya
  // un solo lugar donde esté escrito cómo se valida a Mercado Pago.
  let firmado
  try {
    firmado = await firmaValida(req)
  } catch (error) {
    // Sin la base no se sabe si es legítimo: con un 503, Mercado Pago lo reintenta.
    logger.error('🔴 No se pudo verificar la firma de un webhook de suscripción', {
      error: error.message,
    })
    return sendResponse(res, 503, false, 'No se pudo verificar la firma')
  }

  if (!firmado) {
    logger.error('🔴 Webhook de suscripción con firma inválida', {
      path: req.originalUrl,
      hasSignature: Boolean(req.headers['x-signature']),
    })
    return sendResponse(res, 401, false, 'Firma inválida')
  }

  const { type, data } = req.body || {}

  const recursoId = idDelRecurso({ type, data })

  if (!type || !recursoId) {
    logger.warn('Webhook de suscripción sin recurso', { type: type || null })
    return sendResponse(res, 400, false, 'Webhook inválido')
  }

  const eventId = buildEventId({ type, data })

  // 2. IDEMPOTENCIA. La unicidad la impone el índice, no un `if`: dos entregas
  // simultáneas del mismo evento pasarían las dos por una comprobación previa
  // antes de que ninguna escriba.
  let event

  try {
    event = await SubscriptionWebhookEvent.create({
      provider: 'mercadopago',
      eventId,
      eventType: type,
      subscriptionId: String(recursoId),
    })
  } catch (error) {
    if (error?.code !== 11000) {
      // No se pudo ni registrar el evento: es un fallo de infraestructura, y
      // decirle 200 a Mercado Pago sería perderlo. Que reintente.
      logger.error('Error registrando evento de suscripción', {
        eventId,
        error: error.message,
      })
      return sendResponse(res, 500, false, 'Error temporal')
    }

    const previo = await SubscriptionWebhookEvent.findOne({
      provider: 'mercadopago',
      eventId,
    })

    if (previo?.status === WEBHOOK_EVENT_STATUS.PROCESSED && !EVENTOS_CON_ESTADO.has(type)) {
      logger.info('Evento de suscripción duplicado, ya procesado', { eventId })
      return sendResponse(res, 200, true, 'Evento ya procesado')
    }

    const abandonado =
      previo?.updatedAt && Date.now() - new Date(previo.updatedAt).getTime() > EVENTO_EN_CURSO_MS

    if (previo?.status === WEBHOOK_EVENT_STATUS.PROCESSING && !abandonado) {
      // Otra instancia lo tiene en la mano. No se reprocesa —el objetivo es no
      // aplicar dos veces la misma transición— y se contesta 200 para no
      // provocar una tormenta de reintentos sobre algo que ya está en curso.
      logger.warn('Evento de suscripción en curso en otra instancia', { eventId })
      return sendResponse(res, 200, true, 'Evento en proceso')
    }

    // Este ES el reintento: quedó en 'failed', se abandonó en curso, o llegó otro
    // aviso de un recurso que puede haber cambiado. El filtro por estado deja
    // pasar a una sola de dos entregas simultáneas.
    event = previo

    //
    // updatedAt entra en el filtro porque 'processing' sobre 'processing' no
    // cambia el estado: sin él, dos retomas de un evento abandonado pasaban las
    // dos. Esta misma escritura lo mueve, así que solo una lo encuentra.
    const tomado = await SubscriptionWebhookEvent.updateOne(
      {
        _id: previo._id,
        status: previo.status,
        ...(previo.updatedAt ? { updatedAt: previo.updatedAt } : {}),
      },
      { $set: { status: WEBHOOK_EVENT_STATUS.PROCESSING, error: null } },
    )

    if (tomado?.matchedCount === 0) {
      return sendResponse(res, 200, true, 'Evento en proceso')
    }
  }

  try {
    logger.info('Webhook de suscripción recibido', { type, dataId: data.id, eventId })

    // `data.id` NO SIEMPRE ES EL ID DE LA SUSCRIPCIÓN
    //
    // En los avisos de tipo `payment` y `subscription_authorized_payment` es el
    // id de un PAGO. subscriptionId guarda un id de preapproval, así que
    // buscarlo con el id del pago no coincide nunca.
    //
    // Medido en producción el 19/09/2026 a las 04:05:
    //
    //   type=payment  data.id=179804496028
    //   -> "Tenant no encontrado para suscripción de MP"
    //
    // Y ese pago traía metadata.preapproval_id = 89dc868afe674fd39f84664aea5b5f28.
    // El dato estaba; no se miraba.
    //
    // Los avisos de pago son las RENOVACIONES y los PAGOS RECHAZADOS: todo el
    // ciclo de vida posterior al alta. Descartarlos deja la suscripción
    // congelada en el estado del primer día.
    const {
      preapprovalId: delAviso,
      payment,
      preapproval,
    } = await resolveSubscriptionEventTarget({
      type,
      // Como texto: el id de pago de un contracargo llega como número.
      dataId: String(recursoId),
    })

    // El estado que este aviso va a aplicar. Si es el que ya se aplicó, es una
    // entrega repetida y volver a aplicarlo mandaría los correos otra vez.
    const estadoDelRecurso = EVENTOS_CON_ESTADO.has(type)
      ? String(preapproval?.status || estadoDelCobro(payment)).toLowerCase() || null
      : null

    if (estadoDelRecurso && event.appliedState === estadoDelRecurso) {
      logger.info('Evento de suscripción duplicado, ya procesado', { eventId })
      await marcarProcesado(event._id)
      return sendResponse(res, 200, true, 'Evento ya procesado')
    }

    const tenant = delAviso
      ? await Tenant.findOne({
          'integrations.subscriptionMercadoPago.subscriptionId': delAviso,
        })
      : await comercioDelCobro(type, payment)

    // Un cobro que no dice de qué suscripción es se resolvió por el comercio: la
    // suscripción es la suya.
    const preapprovalId =
      delAviso || tenant?.integrations?.subscriptionMercadoPago?.subscriptionId || null

    if (!tenant) {
      // EL COBRO PUEDE LLEGAR ANTES QUE EL ALTA
      //
      // Con tarjeta desde el panel, Mercado Pago cobra en el mismo pedido que crea la
      // suscripción, y avisa el cobro antes de que esa respuesta vuelva y se guarde.
      // Medido el 09/12/2026: el aviso del cobro llegó a las 01:33:02.8 y la
      // suscripción quedó guardada en el comercio a las 01:33:03.3. Se cerraba como
      // «sin tenant» y el cobro no se registraba nunca.
      //
      // Un aviso de cobro que sí dice de qué suscripción es se rechaza un tiempo para
      // que Mercado Pago lo reintente: para entonces el alta ya está guardada. Pasada
      // la ventana se cierra como antes, para no reintentar para siempre el cobro de
      // una suscripción que no es de nadie.
      //
      // Y A VECES NI SIQUIERA SE SABE DE QUÉ SUSCRIPCIÓN ES
      //
      // Medido el 09/12/2026 a las 04:48:09: el aviso del cobro 7034818370 llegó en
      // el mismo segundo en que se aprobó el pago, y /authorized_payments todavía no
      // lo devolvía. Sin el recurso no hay preapproval_id, el aviso `payment` del
      // mismo cobro no trae la suscripción, y los dos se cerraban como «sin tenant».
      // Leído después, el cobro estaba aprobado y era de esa suscripción. Esos dos
      // también se reintentan dentro de la ventana: el del cobro recurrente siempre
      // es de una suscripción, y el `payment` lo es si lleva la referencia que se
      // le pone al crearla.
      const recibido = new Date(event.receivedAt || event.createdAt || Date.now()).getTime()
      const deUnaSuscripcion =
        Boolean(delAviso) ||
        type === 'subscription_authorized_payment' ||
        esReferenciaDeSuscripcion(payment?.external_reference)

      if (
        deUnaSuscripcion &&
        AVISOS_DE_COBRO.has(type) &&
        !(Date.now() - recibido > VENTANA_DEL_ALTA_MS)
      ) {
        logger.warn('Cobro de una suscripción todavía sin comercio: se pide el reintento', {
          preapprovalId: delAviso || '(Mercado Pago todavía no lo informa)',
          type,
          eventId,
        })

        await SubscriptionWebhookEvent.updateOne(
          { _id: event._id },
          {
            $set: {
              status: WEBHOOK_EVENT_STATUS.FAILED,
              error: 'La suscripción todavía no tiene comercio',
            },
          },
        )

        return sendResponse(res, 503, false, 'Suscripción todavía sin comercio')
      }

      // Sin tenant no hay nada que aplicar, y reintentar no lo va a encontrar.
      // Se cierra el evento como procesado para que un reintento no repita la
      // búsqueda, pero se registra en warn: si esto aparece seguido, la
      // suscripción se creó sin guardar su id y eso sí es un problema.
      logger.warn('Tenant no encontrado para suscripción de MP', {
        mpSubscriptionId: data.id,
        // Lo que se buscó de verdad. Sin esto, un aviso de pago se investigaba
        // con el id equivocado.
        preapprovalId: preapprovalId || '(no se pudo resolver)',
        type,
        eventId,
      })

      await marcarProcesado(event._id)
      return sendResponse(res, 200, true, 'Sin tenant asociado')
    }

    switch (type) {
      case 'subscription_preapproval':
        await handlePreapprovalChange(tenant, preapproval)
        break

      case 'subscription_update':
        await handleSubscriptionUpdate(tenant, data)
        break

      case 'subscription_authorized':
        if (await suscripcionVigente(tenant, preapprovalId)) {
          await handlePaymentAuthorized(tenant, data, null, preapprovalId)
        }
        break

      case 'subscription_failed':
        if (await suscripcionVigente(tenant, preapprovalId)) {
          await handlePaymentFailed(tenant, data)
        }
        break

      case 'subscription_canceled':
        await handleSubscriptionCanceled(tenant, data)
        break

      // LOS AVISOS DE PAGO CAIAN ACA, EN "no procesado"
      //
      // `payment` y `subscription_authorized_payment` son las RENOVACIONES y los
      // PAGOS RECHAZADOS: todo el ciclo de vida posterior al alta. No estaban en
      // el switch, así que aunque se resolviera el comercio no pasaba nada.
      //
      // El estado sale del pago que ya se consultó para resolver la suscripción;
      // no hay una segunda llamada. Sin el pago no se decide nada: marcar un
      // cobro como aprobado o rechazado sin saberlo es peor que no hacer nada.
      case 'payment':
      case 'subscription_authorized_payment':
      case MP_CHARGEBACK_EVENT: {
        const estado = String(payment?.status || '').toLowerCase()
        const reversion = clasificarReversion(payment)

        if (reversion === 'reimbursed') {
          await handleReversalReimbursed(tenant, payment)
        } else if (reversion) {
          await handlePaymentReversed(tenant, payment, reversion)
        } else if (type === MP_CHARGEBACK_EVENT) {
          // Un contracargo recién abierto puede encontrar el cobro todavía aprobado.
          // No es un cobro nuevo: pasar por la rama de abajo mandaría otro "pago
          // confirmado". Cuando el cobro cambie, llega otro aviso.
          logger.info('Contracargo sobre un cobro que no se revirtió', {
            tenantId: String(tenant._id),
            paymentId: String(payment?.id || recursoId),
            estado: estado || '(sin pago consultable)',
          })
        } else if (estado === 'approved') {
          if (await suscripcionVigente(tenant, preapprovalId)) {
            await handlePaymentAuthorized(tenant, data, payment, preapprovalId)
          }
        } else if (['rejected', 'cancelled'].includes(estado)) {
          logger.warn('Cobro de suscripción rechazado por el proveedor', {
            tenantId: String(tenant._id),
            // El motivo real: 'cc_rejected_high_risk' y compañía. Es lo que
            // permite decirle al comercio por qué, en vez de un genérico.
            statusDetail: payment?.status_detail || null,
            paymentMethod: payment?.payment_method_id || null,
            paymentType: payment?.payment_type_id || null,
          })

          if (await suscripcionVigente(tenant, preapprovalId)) {
            // El sobre del aviso solo trae el id: el motivo está en el pago.
            await handlePaymentFailed(tenant, { id: data.id, reason: payment?.status_detail })
          }
        } else {
          logger.info('Cobro de suscripción en estado no terminal', {
            tenantId: String(tenant._id),
            estado: estado || '(sin pago consultable)',
          })
        }
        break
      }

      default:
        logger.info('Tipo de evento no procesado', { type })
    }

    await marcarProcesado(event._id, tenant._id, estadoDelRecurso)

    return sendResponse(res, 200, true, 'Webhook procesado exitosamente')
  } catch (error) {
    // 3. CÓDIGO HTTP. Antes esto devolvía 200 con el comentario "para que MP no
    // reintente indefinidamente". El efecto real era decirle al proveedor que
    // un cobro se aplicó cuando no se había aplicado: la suscripción quedaba
    // sin actualizar y nadie se enteraba. Un 500 pide el reintento que hace
    // falta, y la idempotencia de arriba es lo que vuelve seguro pedirlo.
    logger.error('Error procesando webhook de suscripción', {
      eventId,
      error: error.message,
      stack: error.stack,
    })

    await SubscriptionWebhookEvent.updateOne(
      { _id: event._id },
      { $set: { status: WEBHOOK_EVENT_STATUS.FAILED, error: error.message } },
    ).catch(() => undefined)

    return sendResponse(res, 500, false, 'Error procesando el evento')
  }
}

/**
 * El comercio de un cobro que no dice de qué suscripción es.
 *
 * Pasa con el primer cobro con tarjeta desde el panel: el pago no trae metadata ni
 * point_of_interaction. Ese cobro entra por el aviso del cobro recurrente, que sí
 * trae la suscripción, y ahí se guarda su id. Lo que llegue después sobre el mismo
 * pago —un reembolso, un contracargo— lo encuentra por ese id.
 */
const comercioDelCobro = (type, payment) => {
  const id = String(payment?.id || '').trim()

  if (!id || !AVISOS_DE_COBRO.has(type)) return null

  return Tenant.findOne({ 'integrations.subscriptionMercadoPago.lastPaymentId': id })
}

const marcarProcesado = (id, tenantId = null, appliedState = null) =>
  SubscriptionWebhookEvent.updateOne(
    { _id: id },
    {
      $set: {
        status: WEBHOOK_EVENT_STATUS.PROCESSED,
        processedAt: new Date(),
        ...(tenantId ? { tenantId } : {}),
        ...(appliedState ? { appliedState } : {}),
      },
    },
  )

/**
 * Activa al comercio con una suscripción que Mercado Pago ya autorizó.
 *
 * Es lo que le faltaba al camino del init_point: cuando el comercio autoriza desde
 * Mercado Pago, el plan elegido quedaba guardado y nada lo aplicaba. Seguía con el
 * plan anterior y pagando el nuevo.
 *
 * El filtro hace dos cosas: que dos avisos simultáneos no manden dos bienvenidas, y
 * que no se active con una suscripción que ya no es la del comercio.
 */
export const activateAuthorizedSubscription = async (tenant, preapproval) => {
  const guardada = tenant.integrations?.subscriptionMercadoPago || {}
  const payerEmail = guardada.payerEmail || preapproval?.payer_email || null
  const fechas = readProviderBillingDates(preapproval)

  const activado = await Tenant.findOneAndUpdate(
    {
      _id: tenant._id,
      subscriptionStatus: { $nin: ESTADOS_DE_COBRO },
      'integrations.subscriptionMercadoPago.subscriptionId': preapproval.id,
    },
    {
      ...(AI_PLANS.includes(guardada.planSelected) ? { plan: guardada.planSelected } : {}),
      subscriptionStatus: 'active',
      subscriptionPastDueAt: null,
      // Mismo motivo que en subscriptionCtrl: quien paga ya no está en prueba.
      trialEndsAt: null,
      'integrations.subscriptionMercadoPago.status': preapproval.status,
      'integrations.subscriptionMercadoPago.payerEmail': payerEmail,
      'integrations.subscriptionMercadoPago.subscribedAt': new Date(),
      'integrations.subscriptionMercadoPago.updatedAt': new Date(),
      'integrations.subscriptionMercadoPago.nextBillingAt': fechas.nextBillingAt,
      'integrations.subscriptionMercadoPago.currentPeriodEnd': fechas.currentPeriodEnd,
      'integrations.subscriptionMercadoPago.currentPeriodStart': fechas.currentPeriodStart,
      // Una suscripción nueva no hereda la baja que se pidió sobre otra.
      'integrations.subscriptionMercadoPago.pendingPlan': null,
      'integrations.subscriptionMercadoPago.pendingPlanEffectiveAt': null,
      'integrations.subscriptionMercadoPago.pendingPlanRequestedAt': null,
      'integrations.subscriptionMercadoPago.pendingPlanSubscriptionId': null,
      // La cuota es la de esta suscripción, y lo cobrado por otra no cuenta para ella.
      'integrations.subscriptionMercadoPago.amountArs': readProviderAmountArs(preapproval),
      'integrations.subscriptionMercadoPago.lastPaymentAmountArs': null,
      'integrations.subscriptionMercadoPago.lastPaymentAmountAt': null,
      'integrations.subscriptionMercadoPago.lastPaymentId': null,
      'integrations.subscriptionMercadoPago.lastPaymentSubscriptionId': null,
    },
    { returnDocument: 'after' },
  )

  if (!activado) return null

  if (payerEmail) {
    try {
      await sendTemplateEmail({
        to: payerEmail,
        template: 'subscription-welcome',
        data: {
          tenantName: activado.name,
          plan: activado.plan,
          subscriptionId: preapproval.id,
          nextPaymentDate: fechas.nextBillingAt,
        },
      })
    } catch (emailError) {
      logger.warn('Error enviando email de bienvenida:', emailError)
    }
  }

  return activado
}

/**
 * Decide si un aviso de cobro le corresponde a la suscripción de este comercio.
 *
 * Los avisos no llegan en orden. El de un cobro puede llegar después de una baja, y
 * aplicarlo reactivaba a un comercio cancelado o lo dejaba con el pago pendiente,
 * que además le impide volver a suscribirse. Y puede llegar antes que el de la
 * autorización: el comercio quedaba activo y el plan elegido no se aplicaba nunca.
 *
 * Con un cobro en curso no hay nada que preguntar. Si no, decide Mercado Pago.
 * Si no contesta, el error pide el reintento: no se decide sin saber.
 */
const suscripcionVigente = async (tenant, preapprovalId) => {
  if (ESTADOS_DE_COBRO.includes(tenant.subscriptionStatus)) return true

  const preapproval = await fetchPreapproval(preapprovalId)
  const estado = mapMercadoPagoSubscriptionStatus(preapproval?.status, preapproval?.reason || '')

  if (estado !== 'active') {
    logger.warn('Aviso de cobro de una suscripción que no está vigente', {
      tenantId: String(tenant._id),
      preapprovalId,
      estado: preapproval?.status || null,
    })

    return false
  }

  await activateAuthorizedSubscription(tenant, { ...preapproval, id: preapprovalId })

  return true
}

/**
 * La suscripción cambió de estado en Mercado Pago.
 *
 * Se decide con lo que dice la suscripción consultada, nunca con el aviso.
 *
 * Con 'authorized' no se toca a quien ya está cobrando: una suscripción sigue
 * autorizada mientras sus cobros fallan, y activarla le borraría el past_due. Una
 * baja solo aplica a quien tenía un cobro en curso: si lo que se canceló es un
 * enlace que nunca se autorizó, cortarlo le terminaría la prueba al comercio.
 */
const handlePreapprovalChange = async (tenant, preapproval) => {
  if (!preapproval?.status) {
    throw new Error('Mercado Pago no informó el estado de la suscripción')
  }

  const estado = mapMercadoPagoSubscriptionStatus(preapproval.status, preapproval.reason || '')
  const cobrando = ESTADOS_DE_COBRO.includes(tenant.subscriptionStatus)

  if (estado === 'cancelled' && cobrando) {
    await handleSubscriptionCanceled(tenant, preapproval)
    return
  }

  if (estado === 'active' && !cobrando) {
    await activateAuthorizedSubscription(tenant, preapproval)
    return
  }

  if (estado === 'paused' && cobrando) {
    await handleSubscriptionPaused(tenant, preapproval)
    return
  }

  const guardada = tenant.integrations?.subscriptionMercadoPago || {}

  if (estado === 'active' && guardada.status === 'paused') {
    await handleSubscriptionResumed(tenant, preapproval)
    return
  }

  const fechas = readProviderBillingDates(preapproval)
  // Un cambio de cuota también llega por acá: un cambio de plan o un precio nuevo.
  const cuota = readProviderAmountArs(preapproval)

  await Tenant.findByIdAndUpdate(tenant._id, {
    'integrations.subscriptionMercadoPago.status': preapproval.status,
    'integrations.subscriptionMercadoPago.updatedAt': new Date(),
    ...(cuota === null ? {} : { 'integrations.subscriptionMercadoPago.amountArs': cuota }),
    ...(fechas.nextBillingAt
      ? {
          'integrations.subscriptionMercadoPago.nextBillingAt': fechas.nextBillingAt,
          'integrations.subscriptionMercadoPago.currentPeriodEnd': fechas.currentPeriodEnd,
        }
      : {}),
  })
}

/**
 * El comercio pausó la suscripción en Mercado Pago.
 *
 * Una suscripción pausada no cobra, y ningún aviso más iba a llegar: el comercio
 * quedaba activo para siempre, con acceso completo y sin pagar.
 *
 * Lo pagado se respeta: la mora arranca cuando termina el período, y recién ahí corre
 * la gracia. Si ya debía, su fecha no se mueve. Sin fecha del proveedor, o con una
 * vencida, arranca hoy.
 *
 * El filtro por el estado crudo vuelve idempotente la escritura: cada aviso de una
 * suscripción pausada trae lo mismo, y solo el primero avisa al comercio.
 */
const handleSubscriptionPaused = async (tenant, preapproval) => {
  const guardada = tenant.integrations?.subscriptionMercadoPago || {}
  const fechas = readProviderBillingDates(preapproval)
  const pagadoHasta = fechas.nextBillingAt || guardada.nextBillingAt || null
  const finDelPeriodo = new Date(Math.max(Date.now(), new Date(pagadoHasta || 0).getTime()))

  const updated = await Tenant.findOneAndUpdate(
    {
      _id: tenant._id,
      subscriptionStatus: { $in: ESTADOS_DE_COBRO },
      'integrations.subscriptionMercadoPago.status': { $ne: 'paused' },
    },
    {
      subscriptionStatus: 'past_due',
      subscriptionPastDueAt: tenant.subscriptionPastDueAt || finDelPeriodo,
      'integrations.subscriptionMercadoPago.status': 'paused',
      'integrations.subscriptionMercadoPago.pausedFromStatus': tenant.subscriptionStatus,
      'integrations.subscriptionMercadoPago.updatedAt': new Date(),
    },
    { returnDocument: 'after' },
  )

  if (!updated) return

  logger.warn('Suscripción pausada en Mercado Pago', {
    tenantId: String(tenant._id),
    pagadoHasta,
  })

  try {
    const payerEmail = updated.integrations?.subscriptionMercadoPago?.payerEmail

    if (payerEmail) {
      await sendTemplateEmail({
        to: payerEmail,
        template: 'subscription-paused',
        data: {
          tenantName: updated.name,
          paidUntil: finDelPeriodo,
          actionUrl: `${env.adminUrl}/admin/mi-suscripcion`,
        },
      })
    }
  } catch (emailError) {
    logger.warn('Error enviando email de suscripción pausada:', emailError)
  }
}

/**
 * La suscripción pausada se reactivó: el comercio vuelve a como estaba.
 *
 * Quien estaba al día queda al día, y quien debía sigue debiendo: una suscripción
 * autorizada no dice que un cobro haya salido.
 */
const handleSubscriptionResumed = async (tenant, preapproval) => {
  const guardada = tenant.integrations?.subscriptionMercadoPago || {}
  const fechas = readProviderBillingDates(preapproval)

  await Tenant.findByIdAndUpdate(tenant._id, {
    ...(guardada.pausedFromStatus === 'active'
      ? { subscriptionStatus: 'active', subscriptionPastDueAt: null }
      : {}),
    'integrations.subscriptionMercadoPago.status': preapproval.status,
    'integrations.subscriptionMercadoPago.pausedFromStatus': null,
    'integrations.subscriptionMercadoPago.updatedAt': new Date(),
    ...(fechas.nextBillingAt
      ? {
          'integrations.subscriptionMercadoPago.nextBillingAt': fechas.nextBillingAt,
          'integrations.subscriptionMercadoPago.currentPeriodEnd': fechas.currentPeriodEnd,
        }
      : {}),
  })
}

/**
 * Manejar actualización de suscripción (cambio de plan, etc)
 */
const handleSubscriptionUpdate = async (tenant, data) => {
  logger.info('Procesando subscription_update', {
    tenantId: tenant._id,
    mpSubscriptionId: data.id,
  })

  // Actualizar estado y fecha de último cambio
  await Tenant.findByIdAndUpdate(
    tenant._id,
    {
      'integrations.subscriptionMercadoPago.status': data.status,
      'integrations.subscriptionMercadoPago.updatedAt': new Date(),
    },
    { returnDocument: 'after' },
  )
}

/**
 * Manejar pago autorizado (aprobado)
 */
// `payment` es el cobro ya consultado, cuando el aviso es de un cobro. Su fecha es la que
// decide si entra una baja de plan pendiente.
// subscriptionId: la suscripción de este cobro, la que confirmó suscripcionVigente.
const handlePaymentAuthorized = async (tenant, data, payment = null, subscriptionId = null) => {
  logger.info('Procesando pago autorizado', {
    tenantId: tenant._id,
    mpSubscriptionId: data.id,
  })

  // Las fechas salen de lo que informó el proveedor. Si el evento no las trae,
  // quedan nulas: es preferible no saber la fecha del próximo cobro a mostrar
  // una inventada, que se lee igual de segura y no lo es.
  const ciclo = readProviderBillingDates(data)

  // Lo cobrado de verdad. El aviso del cobro recurrente trae el pago completo (ver
  // resolveSubscriptionEventTarget); si no se pudo leer, viene sin importe y no pisa lo
  // guardado. Se guarda más abajo, con su fecha.
  const cobrado = readProviderAmountArs(payment)

  // El aviso de un cobro de antes de la pausa puede llegar después. Lo dejaba activo
  // con la suscripción pausada: nadie más le iba a cobrar. Lo que devuelve al día es
  // reactivarla.
  const pausada = tenant.integrations?.subscriptionMercadoPago?.status === 'paused'

  // LA BAJA DE PLAN PENDIENTE ENTRA CON EL COBRO DE LA RENOVACIÓN.
  //
  // Se decide con la FECHA DEL COBRO, no con la hora en que llega el aviso: un aviso
  // atrasado o reintentado del cobro anterior puede llegar después de la renovación, y
  // con la hora del aviso bajaba al comercio antes de pagar el precio nuevo. Sin fecha
  // de cobro —el aviso de autorización no trae pago— no se aplica: espera al aviso del
  // cobro.
  //
  // Tiene que ser además el cobro de la suscripción en la que se pidió la baja. Si el
  // comercio canceló y volvió a suscribirse, la baja vieja no puede bajar la nueva.
  //
  // El cobro tiene que ser posterior al pedido, y si se conoce la fecha de renovación,
  // no anterior a ella: el medio día cubre la diferencia entre lo que informó Mercado
  // Pago y el débito real.
  const guardada = tenant.integrations?.subscriptionMercadoPago || {}
  const fechaDelCobro = new Date(payment?.date_approved || payment?.date_created || NaN).getTime()
  const pedida = new Date(guardada.pendingPlanRequestedAt || NaN).getTime()
  const desde = new Date(guardada.pendingPlanEffectiveAt || NaN).getTime()
  const aplicaBaja =
    AI_PLANS.includes(guardada.pendingPlan) &&
    // Las bajas pedidas antes de guardar la suscripción no la traen: esas valen, porque
    // activar una suscripción nueva ya borra cualquier baja pendiente.
    (!guardada.pendingPlanSubscriptionId ||
      guardada.pendingPlanSubscriptionId === guardada.subscriptionId) &&
    Number.isFinite(fechaDelCobro) &&
    (!Number.isFinite(pedida) || fechaDelCobro > pedida) &&
    (!Number.isFinite(desde) || fechaDelCobro >= desde - 12 * 60 * 60 * 1000)

  const updated = await Tenant.findByIdAndUpdate(
    tenant._id,
    {
      ...(aplicaBaja
        ? {
            plan: guardada.pendingPlan,
            'integrations.subscriptionMercadoPago.planSelected': guardada.pendingPlan,
            'integrations.subscriptionMercadoPago.pendingPlan': null,
            'integrations.subscriptionMercadoPago.pendingPlanEffectiveAt': null,
            'integrations.subscriptionMercadoPago.pendingPlanRequestedAt': null,
            'integrations.subscriptionMercadoPago.pendingPlanSubscriptionId': null,
          }
        : {}),
      ...(pausada
        ? {}
        : {
            subscriptionStatus: 'active',
            subscriptionPastDueAt: null,
            // Mismo motivo que en subscriptionCtrl: quien pasa a pagar ya no está en
            // prueba, y esa fecha la exponen los dos controladores al panel. Dejarla
            // deja un "tu prueba vence el …" encima de un comercio que paga.
            trialEndsAt: null,
          }),
      'integrations.subscriptionMercadoPago.status': data.status,
      'integrations.subscriptionMercadoPago.lastPaymentAt': new Date(),
      'integrations.subscriptionMercadoPago.updatedAt': new Date(),
      ...(ciclo.nextBillingAt
        ? {
            'integrations.subscriptionMercadoPago.nextBillingAt': ciclo.nextBillingAt,
            'integrations.subscriptionMercadoPago.currentPeriodEnd': ciclo.currentPeriodEnd,
          }
        : {}),
      ...(ciclo.currentPeriodStart
        ? {
            'integrations.subscriptionMercadoPago.currentPeriodStart': ciclo.currentPeriodStart,
          }
        : {}),
    },
    { returnDocument: 'after' },
  )

  // LO COBRADO SE GUARDA CON LA FECHA DEL COBRO, Y SOLO SI ES MÁS NUEVO.
  //
  // Los avisos de cobros distintos llegan desordenados: uno atrasado de un cobro anterior
  // reemplazaba el importe de la última renovación por el viejo. Lo decide la base con
  // el filtro, así dos avisos simultáneos tampoco se pisan. Sin fecha de cobro no se
  // guarda: no hay con qué ordenarlo.
  if (cobrado !== null && Number.isFinite(fechaDelCobro)) {
    const cobradoEl = new Date(fechaDelCobro)

    const esElUltimo = await Tenant.findOneAndUpdate(
      {
        _id: tenant._id,
        $or: [
          { 'integrations.subscriptionMercadoPago.lastPaymentAmountAt': null },
          { 'integrations.subscriptionMercadoPago.lastPaymentAmountAt': { $lt: cobradoEl } },
        ],
      },
      {
        $set: {
          'integrations.subscriptionMercadoPago.lastPaymentAmountArs': cobrado,
          'integrations.subscriptionMercadoPago.lastPaymentAmountAt': cobradoEl,
          ...(payment?.id
            ? { 'integrations.subscriptionMercadoPago.lastPaymentId': String(payment.id) }
            : {}),
          // Sin esto, la auditoría no sabe si este cobro es de la suscripción actual o
          // del plan anterior a un cambio (ver cobroDeOtraSuscripcion).
          ...(subscriptionId
            ? { 'integrations.subscriptionMercadoPago.lastPaymentSubscriptionId': subscriptionId }
            : {}),
        },
      },
    )

    // El cupo de IA nuevo arranca con este cobro: lo gastado antes en el mes salió del
    // anterior. Si la marca falla, el comercio sigue con la cuenta de antes, que no le
    // regala nada; no puede tumbar la confirmación del pago.
    if (esElUltimo) {
      await markAiRenewal(tenant._id, cobradoEl).catch(error =>
        logger.warn('[SUBSCRIPTION] No se pudo marcar el cobro en el cupo de IA', {
          tenantId: tenant._id,
          error: error.message,
        }),
      )
    }
  }

  // Enviar email de confirmación de pago
  try {
    const payerEmail = updated.integrations?.subscriptionMercadoPago?.payerEmail
    const plan = updated.plan
    if (payerEmail) {
      await sendTemplateEmail({
        to: payerEmail,
        template: 'subscription-payment-confirmed',
        data: {
          tenantName: updated.name,
          plan,
          paymentDate: new Date(),
          nextPaymentDate: ciclo.nextBillingAt,
        },
      })
    }
  } catch (emailError) {
    logger.warn('Error enviando email de pago confirmado:', emailError)
  }
}

/**
 * Manejar pago rechazado
 */
const handlePaymentFailed = async (tenant, data) => {
  logger.info('Procesando pago rechazado', {
    tenantId: tenant._id,
    mpSubscriptionId: data.id,
    reason: data.reason,
  })

  const updated = await Tenant.findByIdAndUpdate(
    tenant._id,
    {
      subscriptionStatus: 'past_due',
      // La mora corre desde el primer rechazo. Mercado Pago reintenta cada pocos días:
      // con la fecha de hoy en cada uno, la gracia no se terminaba nunca.
      subscriptionPastDueAt: tenant.subscriptionPastDueAt || new Date(),
      'integrations.subscriptionMercadoPago.status': data.status,
      'integrations.subscriptionMercadoPago.reversalReason': null,
      'integrations.subscriptionMercadoPago.failureReason': data.reason,
      'integrations.subscriptionMercadoPago.lastFailureAt': new Date(),
    },
    { returnDocument: 'after' },
  )

  // Enviar email de pago fallido
  try {
    const payerEmail = updated.integrations?.subscriptionMercadoPago?.payerEmail
    if (payerEmail) {
      await sendTemplateEmail({
        to: payerEmail,
        template: 'subscription-payment-failed',
        data: {
          tenantName: updated.name,
          failureReason:
            MOTIVOS_DE_RECHAZO[data.reason] || 'El emisor de la tarjeta rechazó el cobro',
          // Misma razón que en subscriptionPaymentService: ADMIN_BASE_URL no
          // existe en la config, el link del email salía "undefined/...".
          actionUrl: `${env.adminUrl}/admin/mi-suscripcion`,
        },
      })
    }
  } catch (emailError) {
    logger.warn('Error enviando email de pago fallido:', emailError)
  }
}

/**
 * Un cobro aprobado se deshizo: reembolso o contracargo.
 *
 * Mercado Pago deja la suscripción autorizada, así que sin esto el comercio seguía
 * activo con un período que nadie pagó. Queda en past_due, igual que con un rechazo:
 * corre la gracia y el próximo cobro aprobado lo regulariza.
 *
 * Solo importa el cobro del período actual. Revertir uno de otro ciclo no deja nada
 * sin pagar, porque el comercio ya pagó uno posterior: queda en el log para que
 * alguien lo mire, sin tocarle el acceso.
 *
 * El filtro es lo que lo hace idempotente: el mismo cobro llega como `payment`, como
 * `subscription_authorized_payment` y como contracargo. A quien no tiene un cobro en
 * curso no se le hace nada: una baja no vuelve a past_due.
 */
const handlePaymentReversed = async (tenant, payment, motivo) => {
  const paymentId = String(payment?.id || '')

  if (!paymentId) throw new Error('Mercado Pago no informó el cobro revertido')

  // El pago anidado de un cobro recurrente puede no traer la fecha.
  const cobro = payment.date_approved ? payment : await fetchPlatformPayment(paymentId)
  const aprobadoEl = new Date(cobro?.date_approved || NaN).getTime()
  const guardada = tenant.integrations?.subscriptionMercadoPago || {}
  const ultimoCobro = new Date(guardada.lastPaymentAt || NaN).getTime()
  const deOtroCiclo = ultimoCobro - aprobadoEl > COBRO_DE_OTRO_CICLO_MS

  logger.warn('Cobro de suscripción revertido', {
    tenantId: String(tenant._id),
    paymentId,
    motivo,
    statusDetail: payment.status_detail || null,
    deOtroCiclo,
  })

  if (deOtroCiclo) return

  const updated = await Tenant.findOneAndUpdate(
    {
      _id: tenant._id,
      subscriptionStatus: { $in: ESTADOS_DE_COBRO },
      'integrations.subscriptionMercadoPago.reversedPaymentId': { $ne: paymentId },
    },
    {
      subscriptionStatus: 'past_due',
      subscriptionPastDueAt: tenant.subscriptionPastDueAt || new Date(),
      'integrations.subscriptionMercadoPago.reversedPaymentId': paymentId,
      'integrations.subscriptionMercadoPago.reversalReason': motivo,
      'integrations.subscriptionMercadoPago.reversedAt': new Date(),
      'integrations.subscriptionMercadoPago.updatedAt': new Date(),
    },
    { returnDocument: 'after' },
  )

  if (!updated) return

  try {
    const payerEmail = updated.integrations?.subscriptionMercadoPago?.payerEmail

    if (payerEmail) {
      await sendTemplateEmail({
        to: payerEmail,
        template: 'subscription-payment-reversed',
        data: {
          tenantName: updated.name,
          reversalReason: MOTIVOS_DE_REVERSION[motivo],
          actionUrl: `${env.adminUrl}/admin/mi-suscripcion`,
        },
      })
    }
  } catch (emailError) {
    logger.warn('Error enviando email de cobro revertido:', emailError)
  }
}

/**
 * El contracargo se resolvió a favor del vendedor: la plata volvió.
 *
 * Deshace lo que hizo ese contracargo y nada más. El filtro exige que la mora siga
 * siendo por este cobro: si después hubo un rechazo, el motivo ya no está y el
 * comercio sigue debiendo.
 */
const handleReversalReimbursed = async (tenant, payment) => {
  const restaurado = await Tenant.findOneAndUpdate(
    {
      _id: tenant._id,
      subscriptionStatus: 'past_due',
      'integrations.subscriptionMercadoPago.reversedPaymentId': String(payment?.id || ''),
      'integrations.subscriptionMercadoPago.reversalReason': { $ne: null },
    },
    {
      subscriptionStatus: 'active',
      subscriptionPastDueAt: null,
      'integrations.subscriptionMercadoPago.reversedPaymentId': null,
      'integrations.subscriptionMercadoPago.reversalReason': null,
      'integrations.subscriptionMercadoPago.reversedAt': null,
      'integrations.subscriptionMercadoPago.updatedAt': new Date(),
    },
    { returnDocument: 'after' },
  )

  logger.info('Contracargo resuelto a favor del vendedor', {
    tenantId: String(tenant._id),
    paymentId: String(payment?.id || ''),
    restaurado: Boolean(restaurado),
  })
}

/**
 * Manejar cancelación de suscripción
 */
const handleSubscriptionCanceled = async (tenant, data) => {
  logger.info('Procesando cancelación de suscripción', {
    tenantId: tenant._id,
    mpSubscriptionId: data.id,
  })

  const updated = await Tenant.findByIdAndUpdate(
    tenant._id,
    {
      subscriptionStatus: 'cancelled',
      // El plan no se toca: ver el comentario del mismo caso en
      // subscriptionCtrl::cancelSubscription.
      'integrations.subscriptionMercadoPago.status': 'cancelled',
      'integrations.subscriptionMercadoPago.cancelledAt': new Date(),
    },
    { returnDocument: 'after' },
  )

  // Enviar email de cancelación confirmada
  try {
    const payerEmail = updated.integrations?.subscriptionMercadoPago?.payerEmail
    if (payerEmail) {
      await sendTemplateEmail({
        to: payerEmail,
        template: 'subscription-cancelled-webhook',
        data: {
          tenantName: updated.name,
          cancelDate: new Date(),
        },
      })
    }
  } catch (emailError) {
    logger.warn('Error enviando email de cancelación:', emailError)
  }
}

export default {
  handleSubscriptionWebhook,
}
