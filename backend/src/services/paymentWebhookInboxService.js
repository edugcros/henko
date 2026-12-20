import crypto, { randomUUID } from 'node:crypto'
import os from 'node:os'

import PaymentWebhookInbox, {
  PAYMENT_WEBHOOK_INBOX_STATUS,
} from '../models/paymentWebhookInboxModel.js'
import logger from '../../config/logger.js'
import Tenant from '../models/tenantModel.js'

const WORKER_ID = `payment-webhook:${os.hostname()}:${process.pid}:${randomUUID()}`
const DEFAULT_POLL_MS = 2000
const DEFAULT_LEASE_MS = 60 * 1000
const DEFAULT_BATCH_SIZE = 10
const DEFAULT_MAX_ATTEMPTS = 12

let inboxIndexReady = false

const positiveInt = (value, fallback) => {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

const eventKeyFor = (paymentId, requestId) =>
  crypto.createHash('sha256').update(`mercadopago:${paymentId}:${requestId}`).digest('hex')

// La unicidad del eventKey es una garantía financiera, no una optimización.
// autoIndex está desactivado en producción: no se habilita el worker ni se acepta
// el webhook si la migración previa no dejó instalado este índice.
export const assertPaymentWebhookInboxIndex = async () => {
  inboxIndexReady = false
  // En desarrollo autoIndex puede crear el índice declarado; en producción está
  // desactivado y esta espera no sustituye la migración explícita.
  await PaymentWebhookInbox.init()
  const indexes = await PaymentWebhookInbox.collection.listIndexes().toArray()
  const uniqueEventKey = indexes.some(
    index =>
      index.unique === true &&
      Object.keys(index.key || {}).length === 1 &&
      index.key?.eventKey === 1,
  )

  if (!uniqueEventKey) {
    throw new Error(
      '[MP WEBHOOK INBOX] Falta el índice único eventKey_1. Ejecutá ' +
        'npm run migrate:payment-webhook-inbox-indexes:prod antes de iniciar el backend.',
    )
  }

  inboxIndexReady = true
  return true
}

export const enqueuePaymentWebhook = async ({
  paymentId,
  requestId,
  payload,
  query = {},
}) => {
  if (!inboxIndexReady) {
    const error = new Error('La inbox de Mercado Pago no está lista; falta verificar el índice único')
    error.code = 'PAYMENT_WEBHOOK_INBOX_NOT_READY'
    throw error
  }

  const normalizedPaymentId = String(paymentId || '').trim()
  const normalizedRequestId = String(requestId || '').trim()
  if (!normalizedPaymentId || !normalizedRequestId) {
    const error = new Error('Webhook sin identificadores requeridos')
    error.code = 'PAYMENT_WEBHOOK_ENVELOPE_INVALID'
    error.statusCode = 400
    throw error
  }

  const eventKey = eventKeyFor(normalizedPaymentId, normalizedRequestId)

  try {
    const event = await PaymentWebhookInbox.create({
      eventKey,
      paymentId: normalizedPaymentId,
      requestId: normalizedRequestId,
      payload,
      query,
    })

    return { event, duplicate: false }
  } catch (error) {
    if (error?.code !== 11000) throw error

    const event = await PaymentWebhookInbox.findOne({ eventKey })
    if (!event) throw error

    return { event, duplicate: true }
  }
}

const claimNext = async leaseMs => {
  const now = new Date()
  return PaymentWebhookInbox.findOneAndUpdate(
    {
      $or: [
        {
          status: { $in: [PAYMENT_WEBHOOK_INBOX_STATUS.PENDING, PAYMENT_WEBHOOK_INBOX_STATUS.RETRY] },
          nextAttemptAt: { $lte: now },
        },
        {
          status: PAYMENT_WEBHOOK_INBOX_STATUS.PROCESSING,
          leaseUntil: { $lte: now },
        },
      ],
    },
    {
      $set: {
        status: PAYMENT_WEBHOOK_INBOX_STATUS.PROCESSING,
        workerId: WORKER_ID,
        leaseUntil: new Date(now.getTime() + leaseMs),
        lastError: null,
      },
      $inc: { attempts: 1 },
    },
    {
      sort: { receivedAt: 1 },
      returnDocument: 'after',
    },
  ).lean()
}

const backoffMs = attempts => Math.min(60 * 60 * 1000, 5000 * 2 ** Math.min(attempts - 1, 10))

const processOne = async (event, processEvent, maxAttempts, leaseMs) => {
  const owned = { _id: event._id, status: PAYMENT_WEBHOOK_INBOX_STATUS.PROCESSING, workerId: WORKER_ID }
  const heartbeatMs = Math.max(1000, Math.floor(leaseMs / 3))
  const heartbeat = setInterval(() => {
    PaymentWebhookInbox.updateOne(owned, {
      $set: { leaseUntil: new Date(Date.now() + leaseMs) },
    }).catch(error => {
      logger.warn('[MP WEBHOOK INBOX] No se pudo renovar el lease', {
        eventId: String(event._id),
        error: error.message,
      })
    })
  }, heartbeatMs)
  heartbeat.unref?.()

  try {
    const result = await processEvent(event)

    if (result?.retryable) {
      throw Object.assign(new Error(result.reason || 'El evento todavía no puede aplicarse'), {
        retryable: true,
      })
    }

    const terminal = Boolean(result?.terminal)
    await PaymentWebhookInbox.updateOne(owned, {
      $set: {
        status: terminal ? PAYMENT_WEBHOOK_INBOX_STATUS.DEAD : PAYMENT_WEBHOOK_INBOX_STATUS.PROCESSED,
        processedAt: terminal ? null : new Date(),
        deadAt: terminal ? new Date() : null,
        tenantId: result?.tenantId || null,
        orderId: result?.orderId || null,
        lastError: terminal ? String(result.reason || 'Evento rechazado por validación de negocio').slice(0, 2000) : null,
        leaseUntil: null,
        workerId: null,
      },
    })

    if (terminal) {
      avisarEnSegundoPlano()
      logger.error('[MP WEBHOOK INBOX] Evento enviado a dead-letter por validación de negocio', {
        eventId: String(event._id),
        paymentId: event.paymentId,
        tenantId: result?.tenantId ? String(result.tenantId) : null,
        orderId: result?.orderId ? String(result.orderId) : null,
        reason: result.reason || 'Evento rechazado por validación de negocio',
      })
    }
  } catch (error) {
    const attempts = Number(event.attempts || 1)
    const exhausted = attempts >= maxAttempts
    const permanent = error?.retryable === false
    const dead = exhausted || permanent
    const update = {
      $set: {
        status: dead ? PAYMENT_WEBHOOK_INBOX_STATUS.DEAD : PAYMENT_WEBHOOK_INBOX_STATUS.RETRY,
        nextAttemptAt: dead ? new Date() : new Date(Date.now() + backoffMs(attempts)),
        leaseUntil: null,
        workerId: null,
        lastError: String(error?.message || error).slice(0, 2000),
        deadAt: dead ? new Date() : null,
      },
    }

    await PaymentWebhookInbox.updateOne(owned, update)

    if (dead) avisarEnSegundoPlano()

    logger[dead ? 'error' : 'warn']?.('[MP WEBHOOK INBOX] Falló el procesamiento', {
      eventId: String(event._id),
      paymentId: event.paymentId,
      attempts,
      dead,
      error: error?.message || String(error),
    })
  } finally {
    clearInterval(heartbeat)
  }
}

// UN AVISO DE PAGO MUERTO TIENE QUE LLEGARLE A ALGUIEN
//
// Un evento muere cuando agota los reintentos o cuando una regla de negocio lo rechaza. Detrás
// suele haber un comprador que pagó y una orden que no se enteró: el comercio no despacha y
// nadie sabe por qué. Hasta acá eso quedaba en una línea de log de Render que nadie lee.
//
// Ahora se manda un correo a PLATFORM_OWNER_EMAILS con los eventos muertos que todavía no se
// avisaron. Dos disparadores:
//
//   - apenas muere uno, pero no más de un correo por hora: si Mercado Pago se cae, mueren
//     decenas seguidos y un correo por cada uno enseña a ignorar al remitente;
//   - la reconciliación de órdenes (cada 6 h), que barre lo que quedó sin avisar por esa
//     pausa, sin esperar la hora.
//
// Cada evento se marca (deadNotifiedAt) ANTES de mandar, para que dos pasadas a la vez no lo
// avisen dos veces. Si el correo no sale, la marca se saca y el siguiente intento lo vuelve a
// tomar.
const AVISO_MUERTOS_CADA_MS = 60 * 60 * 1000
const AVISO_MUERTOS_TOPE = 200

let ultimoAvisoDeMuertos = 0
let avisandoMuertos = false

export const notifyDeadPaymentEvents = async ({ barrido = false } = {}) => {
  if (avisandoMuertos) return { sent: false, reason: 'en-curso' }
  if (!barrido && Date.now() - ultimoAvisoDeMuertos < AVISO_MUERTOS_CADA_MS) {
    return { sent: false, reason: 'pausa' }
  }

  avisandoMuertos = true
  let marcados = null
  const marca = new Date()

  // Saca la marca de los que tomó esta pasada, para que el próximo intento los vuelva a avisar.
  const desmarcar = () =>
    PaymentWebhookInbox.updateMany(
      { _id: { $in: marcados }, deadNotifiedAt: marca },
      { $set: { deadNotifiedAt: null } },
    )

  try {
    const pendientes = await PaymentWebhookInbox.find({
      status: PAYMENT_WEBHOOK_INBOX_STATUS.DEAD,
      deadNotifiedAt: null,
    })
      .sort({ deadAt: 1 })
      .limit(AVISO_MUERTOS_TOPE)
      .select('_id paymentId tenantId orderId attempts lastError deadAt')
      .lean()

    if (!pendientes.length) return { sent: false, reason: 'nada' }

    marcados = pendientes.map(evento => evento._id)

    await PaymentWebhookInbox.updateMany(
      { _id: { $in: marcados }, deadNotifiedAt: null },
      { $set: { deadNotifiedAt: marca } },
    )

    const tenantIds = [...new Set(pendientes.filter(e => e.tenantId).map(e => String(e.tenantId)))]
    const comercios = tenantIds.length
      ? await Tenant.find({ _id: { $in: tenantIds } })
          .select('_id name slug')
          .lean()
      : []

    const { notifyDeadPaymentEvents: enviar } = await import('./ai/aiBudgetNotifier.js')
    const resultado = await enviar(pendientes, comercios)

    if (resultado?.sent) {
      ultimoAvisoDeMuertos = Date.now()
    } else {
      await desmarcar()
    }

    return { ...resultado, eventos: pendientes.length }
  } catch (error) {
    logger.error('[MP WEBHOOK INBOX] No se pudo avisar de los eventos muertos', {
      error: error.message,
    })
    if (marcados) await desmarcar().catch(() => null)
    return { sent: false, reason: 'error' }
  } finally {
    avisandoMuertos = false
  }
}

// El procesamiento no espera al correo ni se entera si falla.
const avisarEnSegundoPlano = () => {
  void notifyDeadPaymentEvents().catch(() => null)
}

/** Solo para pruebas: olvida cuándo fue el último correo. */
export const olvidarAvisoDeMuertos = () => {
  ultimoAvisoDeMuertos = 0
}

let timer = null
let running = false
let stopped = true

export const runPaymentWebhookInboxBatch = async ({ processEvent, batchSize, maxAttempts } = {}) => {
  if (typeof processEvent !== 'function') throw new TypeError('processEvent es obligatorio')
  if (running) return { skipped: true, processed: 0 }

  running = true
  let processed = 0

  try {
    const leaseMs = positiveInt(process.env.PAYMENT_WEBHOOK_LEASE_MS, DEFAULT_LEASE_MS)
    const limit = positiveInt(batchSize ?? process.env.PAYMENT_WEBHOOK_BATCH_SIZE, DEFAULT_BATCH_SIZE)
    const retries = positiveInt(maxAttempts ?? process.env.PAYMENT_WEBHOOK_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS)

    for (let index = 0; index < limit; index += 1) {
      const event = await claimNext(leaseMs)
      if (!event) break
      await processOne(event, processEvent, retries, leaseMs)
      processed += 1
    }
  } finally {
    running = false
  }

  return { skipped: false, processed }
}

export const startPaymentWebhookInboxWorker = ({ logger: log = logger, processEvent } = {}) => {
  if (timer) return
  if (!inboxIndexReady) {
    throw new Error('No se puede iniciar el worker: la inbox no tiene el índice único verificado')
  }
  if (typeof processEvent !== 'function') {
    throw new TypeError('processEvent es obligatorio para iniciar el worker')
  }

  stopped = false
  const intervalMs = positiveInt(process.env.PAYMENT_WEBHOOK_POLL_MS, DEFAULT_POLL_MS)

  const tick = async () => {
    if (stopped || running) return

    try {
      const result = await runPaymentWebhookInboxBatch({ processEvent })

      if (result.processed) {
        log.info?.('[MP WEBHOOK INBOX] Lote procesado', result)
      }
    } catch (error) {
      log.error?.('[MP WEBHOOK INBOX] Falló el worker', { error: error.message })
    }
  }

  timer = setInterval(tick, intervalMs)
  timer.unref?.()
  void tick()

  log.info?.('[MP WEBHOOK INBOX] Worker iniciado', { intervalMs })
}

export const stopPaymentWebhookInboxWorker = () => {
  stopped = true
  if (timer) clearInterval(timer)
  timer = null
}
