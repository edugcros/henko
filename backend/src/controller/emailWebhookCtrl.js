// 📁 src/controller/emailWebhookCtrl.js
//
// Qué pasó DESPUÉS de que el proveedor aceptó el correo.
//
// POR QUÉ HACE FALTA
//
// El envío registra "aceptado por el proveedor" cuando la API contesta que sí,
// y eso solo significa "lo recibí, después veré qué hago". El rebote, el
// descarte y el bloqueo ocurren más tarde y por otro canal.
//
// Pasó en producción el 18/09/2026: un correo quedó en `Dropped` porque la
// dirección estaba en la lista de supresión de SendGrid, y en los logs figuraba
// como enviado correctamente. Sin esto, un cliente que no recibe su correo de
// verificación es indistinguible de uno que sí lo recibió.
//
// UNA RUTA POR PROVEEDOR, NO UNA QUE ADIVINE
//
// Cada proveedor firma distinto, así que el endpoint tiene que saber de
// antemano a quién le está creyendo. Un endpoint único que mirara la forma del
// cuerpo para decidir qué verificador usar le daría al atacante justamente eso:
// elegir con qué firma lo van a verificar. Por eso son dos rutas.

import crypto from 'node:crypto'

import mongoose from 'mongoose'

import logger from '../../config/logger.js'
import AiCartRecovery from '../models/aiCartRecoveryModel.js'
import Tenant from '../models/tenantModel.js'
import {
  isValidEmailOptOutSignature,
  optOutCustomer,
} from '../services/aiAgent/aiContactPolicyService.js'
import { escapeHtml } from '../services/email/emailShared.js'
import { sendResponse } from '../utils/response.js'

const SIGNATURE_HEADER = 'x-twilio-email-event-webhook-signature'
const TIMESTAMP_HEADER = 'x-twilio-email-event-webhook-timestamp'

/**
 * Eventos que significan que el correo NO llegó.
 *
 * `deferred` queda afuera a propósito: es un reintento en curso, no un fallo, y
 * tratarlo como error llenaría los logs de alarmas que se resuelven solas.
 */
const EVENTOS_DE_FALLO = new Set(['bounce', 'dropped', 'blocked', 'spamreport'])

/**
 * Cuánto se tolera de desfasaje entre el reloj de SendGrid y el nuestro.
 *
 * Sin ventana, una firma robada se puede reenviar para siempre. Diez minutos
 * cubren cualquier desfasaje razonable de relojes sin dejar la puerta abierta.
 */
const VENTANA_TOLERADA_MS = 10 * 60 * 1000

/**
 * ¿La firma es de SendGrid?
 *
 * SendGrid firma con ECDSA sobre (timestamp + cuerpo crudo). Por eso se usa
 * req.rawBody y no req.body: JSON.stringify del objeto ya parseado no
 * reproduce byte a byte lo que se firmó, y la verificación fallaría siempre.
 */
export const verifySendgridSignature = req => {
  const clavePublica = String(process.env.SENDGRID_WEBHOOK_PUBLIC_KEY || '').trim()

  if (!clavePublica) {
    // Mismo criterio que el webhook de Mercado Pago: en producción sin clave
    // no se procesa nada, porque un endpoint público sin verificar deja que
    // cualquiera invente rebotes.
    if (process.env.NODE_ENV === 'production') {
      logger.error('❌ SENDGRID_WEBHOOK_PUBLIC_KEY no configurada en producción')
      return false
    }

    logger.warn('⚠️ SENDGRID_WEBHOOK_PUBLIC_KEY sin configurar; no se verifica en desarrollo')
    return true
  }

  const firma = req.headers[SIGNATURE_HEADER]
  const timestamp = req.headers[TIMESTAMP_HEADER]

  if (!firma || !timestamp) return false

  const edad = Math.abs(Date.now() - Number(timestamp) * 1000)

  if (!Number.isFinite(edad) || edad > VENTANA_TOLERADA_MS) {
    logger.warn('[SENDGRID] Evento con timestamp fuera de ventana', { timestamp })
    return false
  }

  const cuerpo = req.rawBody

  if (!cuerpo) {
    logger.error('[SENDGRID] Falta req.rawBody: no se puede verificar la firma')
    return false
  }

  try {
    const verificador = crypto.createVerify('sha256')
    verificador.update(timestamp)
    verificador.update(cuerpo)
    verificador.end()

    return verificador.verify(
      {
        key: `-----BEGIN PUBLIC KEY-----\n${clavePublica}\n-----END PUBLIC KEY-----`,
        format: 'pem',
      },
      firma,
      'base64',
    )
  } catch (error) {
    logger.warn('[SENDGRID] No se pudo verificar la firma', { message: error.message })
    return false
  }
}

/**
 * POST /api/webhooks/sendgrid/events
 *
 * SendGrid manda los eventos en lotes. Se responde 204 siempre que la firma sea
 * válida: un error nuestro procesando un evento no debe hacer que SendGrid
 * reintente el lote entero en bucle.
 */
export const handleSendgridEvents = async (req, res) => {
  if (!verifySendgridSignature(req)) {
    logger.error('🔴 Webhook de SendGrid con firma inválida', {
      hasSignature: Boolean(req.headers[SIGNATURE_HEADER]),
    })

    return sendResponse(res, 401, false, 'Firma inválida')
  }

  const eventos = Array.isArray(req.body) ? req.body : []

  for (const evento of eventos) {
    const tipo = String(evento?.event || '').toLowerCase()

    const datos = {
      evento: tipo,
      to: evento?.email || null,
      // sg_message_id trae un sufijo de enrutamiento después del punto; la
      // parte anterior es el messageId que ya se registra al enviar, y es lo
      // que permite cruzar este evento con aquella línea del log.
      messageId: String(evento?.sg_message_id || '').split('.')[0] || null,
      motivo: evento?.reason || evento?.response || null,
      tipoRebote: evento?.type || null,
    }

    if (EVENTOS_DE_FALLO.has(tipo)) {
      logger.error('📭 Correo NO entregado', datos)
      continue
    }

    logger.info('📬 Evento de correo', datos)
  }

  return res.status(204).end()
}

// =====================================================
// AMAZON SES — eventos vía SNS
// =====================================================
//
// SES no postea a un endpoint: publica en un tópico de SNS y SNS lo reenvía.
// Eso agrega dos cosas que el webhook de SendGrid no tiene: un apretón de
// manos para dar de alta la suscripción, y una firma que se valida contra un
// certificado que hay que ir a buscar.

/**
 * Eventos que significan que el correo NO llegó.
 *
 * `deliverydelay` queda afuera por la misma razón que `deferred` en SendGrid:
 * es un reintento en curso, no un fallo, y tratarlo como error llenaría los
 * logs de alarmas que se resuelven solas.
 */
const EVENTOS_DE_FALLO_SES = new Set(['bounce', 'complaint', 'reject', 'rendering failure'])

const TIEMPO_DE_RED_MS = 10000

/**
 * ¿La URL es de SNS de verdad?
 *
 * ESTO ES LO QUE SOSTIENE TODO LO DEMÁS
 *
 * El propio mensaje dice con qué certificado hay que verificarlo. Si se
 * confía en esa URL sin mirarla, cualquiera manda un mensaje con
 * SigningCertURL apuntando a un certificado suyo, lo firma con su clave
 * privada, y la verificación da bien — queda inventando rebotes y quejas de
 * cualquier comercio, con los logs diciendo que vinieron de AWS.
 *
 * Por eso el host se compara contra el de AWS ANTES de ir a buscar nada.
 */
const HOST_DE_SNS = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/

const esUrlDeSns = valor => {
  try {
    const url = new URL(String(valor))

    return url.protocol === 'https:' && HOST_DE_SNS.test(url.hostname)
  } catch {
    return false
  }
}

/**
 * Un GET contra SNS, y sólo contra SNS.
 *
 * POR QUÉ LA COMPROBACIÓN VA ACÁ Y NO SÓLO EN QUIEN LLAMA
 *
 * Las dos URLs que este controlador visita —el certificado y la confirmación
 * del alta— vienen del cuerpo del mensaje, o sea de afuera. Quien llama las
 * valida antes, para poder contestar un error con sentido; pero si ésa fuera
 * la única comprobación, alcanzaría con que alguien agregue mañana una
 * tercera llamada sin validar para convertir esto en un servidor que va a
 * buscar cualquier URL que le manden.
 *
 * Acá la garantía es estructural: no hay forma de pedir algo que no sea SNS.
 */
const buscarEnSns = async valor => {
  let url

  try {
    url = new URL(String(valor))
  } catch {
    throw new Error('URL ilegible')
  }

  if (url.protocol !== 'https:' || !HOST_DE_SNS.test(url.hostname)) {
    throw new Error(`URL que no es de SNS: ${url.hostname}`)
  }

  // Se rearma desde el host ya comprobado en vez de reusar la cadena que
  // llegó: así no hay forma de que lo que se pide difiera de lo que se
  // validó.
  const destino = new URL(`https://${url.hostname}${url.pathname}${url.search}`)

  const control = new AbortController()
  const reloj = setTimeout(() => control.abort(), TIEMPO_DE_RED_MS)

  try {
    // Sin `redirect: 'error'` el allowlist se evapora: AWS contesta un 302 a
    // donde sea y fetch lo sigue solo, que es exactamente el pedido que esto
    // viene a impedir.
    return await fetch(destino, { signal: control.signal, redirect: 'error' })
  } finally {
    clearTimeout(reloj)
  }
}

// SNS rota su certificado cada tanto, pero no en cada mensaje. Cachearlo
// evita una petición de red por evento, que con miles de tiendas sería una
// por cada rebote. El conjunto de URLs distintas es de un puñado, así que no
// hace falta desalojar nada.
const certificadosDeSns = new Map()

const obtenerCertificadoDeSns = async url => {
  if (certificadosDeSns.has(url)) return certificadosDeSns.get(url)

  const respuesta = await buscarEnSns(url)

  if (!respuesta.ok) {
    throw new Error(`El certificado de SNS respondió ${respuesta.status}`)
  }

  const pem = await respuesta.text()

  certificadosDeSns.set(url, pem)

  return pem
}

/**
 * Los campos que AWS firma, en el orden exacto en que los firma.
 *
 * El orden no es estético: la firma se calcula sobre esta secuencia y
 * cualquier otra da un resultado distinto. `Subject` sólo entra si vino.
 */
const CAMPOS_FIRMADOS = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: [
    'Message',
    'MessageId',
    'SubscribeURL',
    'Timestamp',
    'Token',
    'TopicArn',
    'Type',
  ],
  UnsubscribeConfirmation: [
    'Message',
    'MessageId',
    'SubscribeURL',
    'Timestamp',
    'Token',
    'TopicArn',
    'Type',
  ],
}

const cadenaFirmada = mensaje => {
  const campos = CAMPOS_FIRMADOS[mensaje?.Type]

  if (!campos) return null

  return campos
    .filter(campo => mensaje[campo] !== undefined && mensaje[campo] !== null)
    .map(campo => `${campo}\n${mensaje[campo]}\n`)
    .join('')
}

export const verificarFirmaDeSns = async mensaje => {
  if (!esUrlDeSns(mensaje?.SigningCertURL)) {
    logger.error('🔴 SigningCertURL que no es de SNS', { url: mensaje?.SigningCertURL })
    return false
  }

  const cadena = cadenaFirmada(mensaje)

  if (!cadena || !mensaje?.Signature) return false

  // La versión 1 firma con SHA1; la 2, con SHA256. AWS está migrando a la 2,
  // así que hay que aceptar las dos en vez de asumir una.
  const algoritmo = String(mensaje.SignatureVersion) === '2' ? 'sha256' : 'sha1'

  try {
    const certificado = await obtenerCertificadoDeSns(mensaje.SigningCertURL)

    const verificador = crypto.createVerify(algoritmo)
    verificador.update(cadena, 'utf8')
    verificador.end()

    return verificador.verify(certificado, mensaje.Signature, 'base64')
  } catch (error) {
    logger.warn('[SES] No se pudo verificar la firma de SNS', { message: error.message })
    return false
  }
}

/**
 * SNS postea con Content-Type text/plain, así que express.json() no lo parsea
 * y req.body llega vacío. El cuerpo crudo sí está siempre —lo guarda el
 * `verify` de express.json— y de ahí se lee.
 */
const leerMensajeDeSns = req => {
  if (req.rawBody?.length) {
    try {
      return JSON.parse(String(req.rawBody))
    } catch {
      return null
    }
  }

  return req.body && typeof req.body === 'object' ? req.body : null
}

/**
 * POST /api/webhooks/ses/events
 */
export const handleSesEvents = async (req, res) => {
  const mensaje = leerMensajeDeSns(req)

  if (!mensaje?.Type) {
    return sendResponse(res, 400, false, 'Cuerpo ilegible')
  }

  const topicoEsperado = String(process.env.SES_SNS_TOPIC_ARN || '').trim()

  if (!topicoEsperado) {
    // Mismo criterio que el webhook de SendGrid: en producción, sin la
    // configuración que permite distinguir lo propio de lo ajeno, no se
    // procesa nada.
    if (process.env.NODE_ENV === 'production') {
      logger.error('❌ SES_SNS_TOPIC_ARN no configurada en producción')
      return sendResponse(res, 503, false, 'Webhook no configurado')
    }

    logger.warn('⚠️ SES_SNS_TOPIC_ARN sin configurar; no se valida el tópico en desarrollo')
  } else if (mensaje.TopicArn !== topicoEsperado) {
    // Una firma válida de AWS NO alcanza: vale para cualquier tópico de
    // cualquier cuenta de AWS. Sin esta comparación, cualquiera con una
    // cuenta puede mandar eventos firmados de verdad desde un tópico suyo y
    // ensuciar el historial de entrega de los comercios.
    logger.error('🔴 Evento de SNS de un tópico ajeno', { topic: mensaje.TopicArn })
    return sendResponse(res, 401, false, 'Tópico no autorizado')
  }

  if (!(await verificarFirmaDeSns(mensaje))) {
    logger.error('🔴 Webhook de SES con firma inválida', { type: mensaje.Type })
    return sendResponse(res, 401, false, 'Firma inválida')
  }

  if (mensaje.Type === 'SubscriptionConfirmation') {
    // El alta de una suscripción HTTPS se completa visitando esta URL: AWS no
    // la puede dar por confirmada desde su lado, justamente para probar que
    // quien contesta controla el endpoint. Por eso se confirma acá y no a
    // mano.
    if (!esUrlDeSns(mensaje.SubscribeURL)) {
      logger.error('🔴 SubscribeURL que no es de SNS', { url: mensaje.SubscribeURL })
      return sendResponse(res, 400, false, 'SubscribeURL inválida')
    }

    const respuesta = await buscarEnSns(mensaje.SubscribeURL).catch(error => {
      logger.error('[SES] No se pudo confirmar la suscripción', { message: error.message })
      return null
    })

    logger.info('[SES] Suscripción de SNS confirmada', {
      topic: mensaje.TopicArn,
      ok: Boolean(respuesta?.ok),
    })

    return res.status(204).end()
  }

  if (mensaje.Type !== 'Notification') return res.status(204).end()

  let evento

  try {
    evento = JSON.parse(mensaje.Message)
  } catch {
    logger.warn('[SES] Notificación con Message ilegible')
    return res.status(204).end()
  }

  // `eventType` lo usa la publicación por conjunto de configuración;
  // `notificationType`, la notificación directa de la identidad. Según cómo
  // esté configurado el destino llega uno u otro.
  const tipo = String(evento?.eventType || evento?.notificationType || '').toLowerCase()

  const datos = {
    evento: tipo,
    to: evento?.mail?.destination?.join(', ') || null,
    // Es el mismo id que se registra al enviar, así que este evento se cruza
    // con aquella línea del log — igual que con SendGrid.
    messageId: evento?.mail?.messageId || null,
    motivo:
      evento?.bounce?.bounceSubType ||
      evento?.complaint?.complaintFeedbackType ||
      evento?.failure?.errorMessage ||
      null,
    tipoRebote: evento?.bounce?.bounceType || null,
  }

  if (EVENTOS_DE_FALLO_SES.has(tipo)) {
    logger.error('📭 Correo NO entregado', datos)
  } else {
    logger.info('📬 Evento de correo', datos)
  }

  return res.status(204).end()
}

// =====================================================
// RESEND — eventos firmados con Svix
// =====================================================
//
// POR QUÉ APARECE RECIÉN AHORA
//
// Los dos webhooks de arriba se escribieron para los dos proveedores que
// había. El 13/10/2026 el envío pasó a Resend —SendGrid se quedó sin créditos
// y la cadena de respaldo lo puso de principal— y con eso los rebotes dejaron
// de llegar por ningún lado: un correo descartado volvió a verse exactamente
// igual que uno entregado, que es el problema que este archivo existe para
// cerrar. Cambiar de proveedor reabrió el agujero.
//
// TERCERA RUTA, NO UN ENDPOINT QUE ADIVINE
//
// Mismo criterio que entre SendGrid y SES: Resend firma con Svix, que no se
// parece ni al ECDSA de uno ni a la cadena de SNS del otro. Un endpoint único
// que mirara el cuerpo para elegir verificador le daría al atacante justo eso.

/**
 * Eventos que significan que el correo NO llegó.
 *
 * `email.suppressed` ESTÁ EN LA LISTA, Y ES EL QUE MÁS IMPORTA.
 *
 * Es el correo que Resend ni siquiera intenta mandar porque la dirección está
 * en su lista de supresión por rebotes anteriores. Es exactamente lo que pasó
 * el 18/09/2026 con SendGrid: el correo figuraba como enviado en nuestros logs
 * y del otro lado estaba en `Dropped` por supresión. Dejarlo como evento
 * informativo repetiría ese incidente con otro proveedor — el caso que este
 * archivo entero existe para que no vuelva a pasar.
 *
 * `email.delivery_delayed` queda afuera por lo mismo que `deferred` en
 * SendGrid y `deliverydelay` en SES: es un reintento en curso, no un fallo.
 */
const EVENTOS_DE_FALLO_RESEND = new Set([
  'email.bounced',
  'email.complained',
  'email.failed',
  'email.suppressed',
])

/**
 * La ventana de reenvío tolerada, en Svix.
 *
 * Cinco minutos y no diez como en SendGrid porque es lo que recomienda la
 * propia documentación de Svix. Sin ventana, una firma capturada sirve para
 * siempre: el atacante reenvía el mismo cuerpo firmado cuando quiera.
 */
const VENTANA_SVIX_MS = 5 * 60 * 1000

/**
 * La clave de firma, en bytes.
 *
 * El secreto viene como `whsec_` + base64. Se quita el prefijo y se decodifica
 * el resto: la clave del HMAC son esos BYTES, no el texto. Usar la cadena tal
 * cual da una firma que nunca coincide, y el síntoma —"todo rebota como firma
 * inválida"— no señala para nada a este renglón.
 */
const claveDeSvix = secreto =>
  Buffer.from(secreto.startsWith('whsec_') ? secreto.slice('whsec_'.length) : secreto, 'base64')

/**
 * ¿La firma es de Resend?
 *
 * Svix firma HMAC-SHA256 sobre `id.timestamp.cuerpo`, con el CUERPO CRUDO: el
 * JSON reserializado no reproduce byte a byte lo que se firmó. Mismo motivo
 * por el que el verificador de SendGrid usa req.rawBody.
 *
 * La cabecera trae una LISTA de firmas separadas por espacios, cada una con su
 * versión adelante (`v1,<base64>`). Son varias porque durante una rotación de
 * secreto conviven la vieja y la nueva: alcanza con que UNA coincida, y
 * quedarse sólo con la primera haría fallar toda rotación.
 */
export const verificarFirmaDeResend = req => {
  const secreto = String(process.env.RESEND_WEBHOOK_SECRET || '').trim()

  if (!secreto) {
    // Mismo criterio que los otros dos: en producción, sin con qué verificar,
    // no se procesa nada. Un endpoint público sin firma deja que cualquiera
    // invente rebotes y ensucie el historial de entrega de los comercios.
    if (process.env.NODE_ENV === 'production') {
      logger.error('❌ RESEND_WEBHOOK_SECRET no configurada en producción')
      return false
    }

    logger.warn('⚠️ RESEND_WEBHOOK_SECRET sin configurar; no se verifica en desarrollo')
    return true
  }

  const id = req.headers['svix-id']
  const timestamp = req.headers['svix-timestamp']
  const firmas = req.headers['svix-signature']

  if (!id || !timestamp || !firmas) return false

  const edad = Math.abs(Date.now() - Number(timestamp) * 1000)

  if (!Number.isFinite(edad) || edad > VENTANA_SVIX_MS) {
    logger.warn('[RESEND] Evento con timestamp fuera de ventana', { timestamp })
    return false
  }

  const cuerpo = req.rawBody

  if (!cuerpo) {
    logger.error('[RESEND] Falta req.rawBody: no se puede verificar la firma')
    return false
  }

  try {
    const esperada = crypto
      .createHmac('sha256', claveDeSvix(secreto))
      .update(`${id}.${timestamp}.${cuerpo}`, 'utf8')
      .digest()

    return String(firmas)
      .split(' ')
      .some(entrada => {
        // `v1,<base64>`. Se parte en la PRIMERA coma y no con split(','),
        // porque el base64 no lleva comas pero la versión sí podría cambiar.
        const coma = entrada.indexOf(',')
        if (coma === -1) return false

        const recibida = Buffer.from(entrada.slice(coma + 1), 'base64')

        // Longitudes distintas hacen que timingSafeEqual LANCE en vez de
        // devolver false, así que se compara antes. Y la comparación es en
        // tiempo constante: con `===` sobre el base64, el tiempo de respuesta
        // filtra cuántos bytes acertó quien está probando firmas.
        return recibida.length === esperada.length && crypto.timingSafeEqual(recibida, esperada)
      })
  } catch (error) {
    logger.warn('[RESEND] No se pudo verificar la firma', { message: error.message })
    return false
  }
}

/**
 * POST /api/webhooks/resend/events
 *
 * Resend manda UN evento por pedido, a diferencia de los lotes de SendGrid.
 * Se responde 204 con firma válida: un error nuestro procesando no tiene que
 * hacer que Resend reintente en bucle.
 */
export const handleResendEvents = async (req, res) => {
  if (!verificarFirmaDeResend(req)) {
    logger.error('🔴 Webhook de Resend con firma inválida', {
      hasSignature: Boolean(req.headers['svix-signature']),
    })

    return sendResponse(res, 401, false, 'Firma inválida')
  }

  // Con el cuerpo crudo disponible se parsea de ahí, igual que en SES: es lo
  // mismo que se verificó, y no depende de que express haya parseado este
  // content-type.
  let evento = req.body

  if (req.rawBody?.length) {
    try {
      evento = JSON.parse(String(req.rawBody))
    } catch {
      logger.warn('[RESEND] Cuerpo ilegible pese a firma válida')
      return res.status(204).end()
    }
  }

  const tipo = String(evento?.type || '').toLowerCase()
  const datos = {
    evento: tipo,
    to: Array.isArray(evento?.data?.to) ? evento.data.to.join(', ') : evento?.data?.to || null,
    // El mismo id que queda registrado al enviar («Email aceptado por el
    // proveedor»), así que este evento se cruza con aquella línea del log.
    messageId: evento?.data?.email_id || null,
    motivo: evento?.data?.bounce?.message || evento?.data?.reason || null,
    tipoRebote: evento?.data?.bounce?.type || evento?.data?.bounce?.subType || null,
  }

  if (EVENTOS_DE_FALLO_RESEND.has(tipo)) {
    logger.error('📭 Correo NO entregado', datos)
  } else {
    logger.info('📬 Evento de correo', datos)
  }

  return res.status(204).end()
}

// =====================================================
// BAJA DE RECORDATORIOS POR CORREO
// =====================================================

const paginaDeBaja = (res, status, { titulo, texto, boton = '' }) =>
  res
    .status(status)
    // helmet manda no-referrer, y con eso el navegador envía el formulario con
    // `Origin: null`, que el CORS rechaza.
    .set('Referrer-Policy', 'same-origin')
    .set('X-Robots-Tag', 'noindex')
    .set('Cache-Control', 'no-store')
    .type('html').send(`<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${titulo}</title>
</head>
<body style="font-family:Arial,sans-serif;max-width:480px;margin:15vh auto;padding:0 24px;line-height:1.5;color:#111;text-align:center">
<h1 style="font-size:22px">${titulo}</h1>
<p>${texto}</p>
${
  boton
    ? `<form method="post"><button type="submit" style="font:inherit;font-weight:bold;color:#fff;background:#111;border:0;border-radius:6px;padding:12px 24px;cursor:pointer">${boton}</button></form>`
    : ''
}
</body>
</html>`)

const ENLACE_NO_VALIDO = {
  titulo: 'Este enlace no es válido',
  texto: 'Abrilo de nuevo desde el correo que recibiste, sin modificarlo.',
}

/** La recuperación del enlace, o null si la firma no corresponde. */
const recuperacionDelEnlace = async ({ recoveryId, firma }) => {
  if (!mongoose.isValidObjectId(recoveryId)) return null
  if (!isValidEmailOptOutSignature({ recoveryId, signature: firma })) return null

  const recovery = await AiCartRecovery.findById(recoveryId)
    .select('tenantId customer.email')
    .setOptions({ ignoreTenant: true, platformScope: 'baja-de-correo:enlace-firmado' })
    .lean()

  return recovery?.tenantId && recovery?.customer?.email ? recovery : null
}

const nombreDeLaTienda = async tenantId => {
  const tenant = await Tenant.findById(tenantId)
    .select('name')
    .setOptions({ ignoreTenant: true })
    .lean()

  return escapeHtml(tenant?.name || 'la tienda')
}

/**
 * GET: pregunta, no da de baja. Los antivirus de correo abren todos los enlaces de
 * un mensaje; si alcanzara con abrirlo, darían de baja a gente que no lo pidió.
 */
export const showEmailOptOut = async (req, res, next) => {
  try {
    const recovery = await recuperacionDelEnlace(req.params)
    if (!recovery) return paginaDeBaja(res, 404, ENLACE_NO_VALIDO)

    const tienda = await nombreDeLaTienda(recovery.tenantId)

    return paginaDeBaja(res, 200, {
      titulo: '¿Dejar de recibir recordatorios?',
      texto: `No te vamos a mandar más recordatorios del carrito de ${tienda}. Los correos de tus compras siguen llegando.`,
      boton: 'Darme de baja',
    })
  } catch (error) {
    return next(error)
  }
}

/** POST: el botón de la página, y también la baja en un clic del buzón (RFC 8058). */
export const confirmEmailOptOut = async (req, res, next) => {
  try {
    const recovery = await recuperacionDelEnlace(req.params)
    if (!recovery) return paginaDeBaja(res, 404, ENLACE_NO_VALIDO)

    await optOutCustomer({
      tenantId: recovery.tenantId,
      channel: 'email',
      destination: recovery.customer.email,
      reason: 'email_unsubscribe_link',
    })

    const tienda = await nombreDeLaTienda(recovery.tenantId)

    return paginaDeBaja(res, 200, {
      titulo: 'Listo, te diste de baja',
      texto: `No vas a recibir más recordatorios del carrito de ${tienda}.`,
    })
  } catch (error) {
    return next(error)
  }
}

export default {
  handleSendgridEvents,
  verifySendgridSignature,
  handleSesEvents,
  verificarFirmaDeSns,
  handleResendEvents,
  verificarFirmaDeResend,
}
