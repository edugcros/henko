// 📁 src/controller/enqCtrl.js
import { randomBytes } from 'node:crypto'
import { env } from '../../config/env.js'
import Consultas from '../models/enqModel.js'
import Order, { PAYMENT_STATUS } from '../models/orderModel.js'
import Tenant from '../models/tenantModel.js'
import User from '../models/userModel.js'
import asyncHandler from 'express-async-handler'
import { sendEmail } from '../utils/sendEmail.js'
import validator from 'validator'
import { getTenantIdFromRequest, isValidObjectId } from '../utils/requestContext.js'
import { escapeRegex } from '../utils/escapeRegex.js'
import { normalizeHostname } from '../utils/domainUtils.js'
import { buildAdminUrl } from '../utils/frontendUrl.js'
import { escapeHtml, sanitizeString, validateEmail } from '../services/email/emailShared.js'
import { isPlatformTenant } from '../services/platform/platformLegal.js'
import logger from '../../config/logger.js'

// 🔴 HELPER: Verificar si el usuario tiene acceso al tenant
/*const hasTenantAccess = (req, enquiryTenantId) => {
  const userTenantId = getTenantIdFromRequest(req)
  const userRole = req.user?.role
  
  // Admin/manager solo ven su tenant
  if (['admin', 'manager'].includes(userRole)) {
    return String(userTenantId) === String(enquiryTenantId)
  }
  
  // Super admin podría ver todos (si lo implementas)
  return false
}*/

/** A qué correo se le avisa al comercio: el de contacto o, si no cargó uno, el de su cuenta. */
const findMerchantEmail = async tenant =>
  validateEmail(tenant.settings?.store?.contactEmail) ||
  validateEmail(
    // El dueño primero: con varios administradores, cualquiera no es lo mismo.
    (
      (tenant.ownerUserId &&
        (await User.findOne({ _id: tenant.ownerUserId, tenantId: tenant._id, role: 'admin' })
          .select('email')
          .setOptions({ tenantId: tenant._id }))) ||
      (await User.findOne({ tenantId: tenant._id, role: 'admin' })
        .sort({ createdAt: 1 })
        .select('email')
        .setOptions({ tenantId: tenant._id }))
    )?.email,
  )

// Responder consulta y enviar email
export const replyEnquiry = asyncHandler(async (req, res) => {
  const { id } = req.params
  const { message } = req.body
  const tenantId = getTenantIdFromRequest(req)

  if (!tenantId) {
    return res
      .status(401)
      .json({ success: false, message: 'No autorizado: Tenant no identificado' })
  }

  if (!message || message.trim().length < 5) {
    return res.status(400).json({ success: false, message: 'La respuesta es muy corta.' })
  }

  // 🔴 BUSCAR CONSULTA POR ID Y TENANT (aislamiento)
  const enquiry = await Consultas.findOne({ _id: id, tenantId })
  if (!enquiry) {
    return res
      .status(404)
      .json({ success: false, message: 'Consulta no encontrada o no pertenece a este tenant' })
  }

  try {
    const safeMessage = validator.escape(message.trim())
    const tenant = await Tenant.findById(tenantId).lean()
    const storeName = sanitizeString(tenant?.name, 'la tienda')

    await sendEmail({
      to: enquiry.email,
      // Sin esto salía con el nombre de la plataforma y la respuesta del cliente no le
      // llegaba al comercio.
      tenantConfig: tenant || {},
      subject: `${storeName} respondió tu ${enquiry.code ? `pedido ${enquiry.code}` : 'consulta'}`,
      text: message.trim(),
      html: `<div style="font-family: sans-serif; padding: 20px; border: 1px solid #eee;">
              <h2>Hola ${enquiry.name},</h2>
              <p>Hemos respondido a tu consulta:</p>
              <blockquote style="background: #f9f9f9; padding: 10px; border-left: 5px solid #ccc;">
                ${enquiry.comment}
              </blockquote>
              <h3>Nuestra respuesta:</h3>
              <p>${safeMessage}</p>
              <br/>
              <p>Saludos,<br/>${escapeHtml(storeName)}</p>
            </div>`,
    })

    enquiry.status = 'Resolved'
    await enquiry.save()

    logger.info(`📧 Respuesta enviada a ${enquiry.email} para consulta ${id} (tenant: ${tenantId})`)

    res.status(200).json({
      success: true,
      message: 'Respuesta enviada correctamente al cliente.',
      data: enquiry,
    })
  } catch (error) {
    logger.error(`❌ Error al enviar email de respuesta: ${error.message}`)
    res.status(500).json({ success: false, message: 'Error al enviar el correo electrónico.' })
  }
})

// Cada consulta le manda un correo al comercio. Pasadas tantas en una hora las demás se ven
// solo en su panel: si no, llenar el formulario gastaría el cupo de envíos de todos.
const ENQUIRY_NOTICES_PER_HOUR = 10

/** Avisa al comercio de una consulta. Nunca lanza: la consulta ya está guardada. */
const sendEnquiryNotice = async ({ tenantId, enquiry, name, comment }) => {
  try {
    const recent = await Consultas.countDocuments({
      tenantId,
      kind: 'consulta',
      createdAt: { $gt: new Date(Date.now() - 60 * 60 * 1000) },
    }).setOptions({ tenantId })

    if (recent > ENQUIRY_NOTICES_PER_HOUR) return

    const tenant = await Tenant.findById(tenantId).lean()
    const to = tenant && (await findMerchantEmail(tenant))

    if (!to) {
      logger.warn('⚠️ Consulta sin correo del comercio al que avisar', {
        tenantId: String(tenantId),
      })
      return
    }

    await sendEmail({
      to,
      tenantConfig: tenant,
      replyTo: enquiry.email,
      subject: `Nueva consulta de ${sanitizeString(name)}`,
      text: `Te escribieron desde el formulario de contacto de tu tienda.\n\nDe: ${name} (${enquiry.email}, ${enquiry.mobile})\n\n${comment}`,
      html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; line-height: 1.5;">
        <h2>Te escribieron desde tu tienda</h2>
        <p><strong>De:</strong> ${escapeHtml(name)}<br/>
        <strong>Correo:</strong> ${escapeHtml(enquiry.email)}<br/>
        <strong>Teléfono:</strong> ${escapeHtml(enquiry.mobile)}</p>
        <p style="white-space: pre-line;">${escapeHtml(comment)}</p>
        <p><a href="${escapeHtml(buildAdminUrl('/admin/consultas', null, tenant))}">Responder desde el panel</a></p>
      </div>`,
    })
  } catch (error) {
    logger.error('❌ No se pudo avisar de una consulta', {
      tenantId: String(tenantId),
      message: error?.message,
    })
  }
}

// Crear nueva consulta (pública o desde admin)
export const createEnquiry = asyncHandler(async (req, res) => {
  const { name, email, mobile, comment } = req.body

  // El tenant público debe venir del dominio resuelto por middleware, no del body.
  const tenantId = getTenantIdFromRequest(req, { allowBodyTenantId: false })

  // Si viene de un form público sin auth, el tenantId debe venir en el body
  // Si viene del admin, lo tomamos del usuario
  if (!tenantId) {
    logger.error(`❌ Intento de consulta sin tenantId desde: ${req.get('host')}`)
    return res.status(400).json({
      success: false,
      message: 'Error de contexto: No se pudo vincular la consulta a ninguna tienda.',
    })
  }

  // Validaciones de campos
  if (!name?.trim() || !email?.trim() || !mobile || !comment?.trim()) {
    return res.status(400).json({ success: false, message: 'Todos los campos son obligatorios' })
  }

  if (!validator.isEmail(email)) {
    return res.status(400).json({ success: false, message: 'Email inválido' })
  }

  const cleanMobile = String(mobile).replace(/[\s-]/g, '')
  const mobileRegex = /^\+?[0-9]{10,15}$/

  if (!mobileRegex.test(cleanMobile)) {
    return res.status(400).json({
      success: false,
      message: 'Número de teléfono inválido. Debe incluir código de área (ej: +54...)',
    })
  }

  if (comment.length > 1000) {
    return res.status(400).json({ success: false, message: 'El comentario es demasiado largo' })
  }

  const newConsulta = await Consultas.create({
    name: validator.escape(name.trim()),
    email: email.trim().toLowerCase(),
    mobile: cleanMobile,
    comment: validator.escape(comment.trim()),
    tenantId, // 🔴 Guardamos el tenantId
  })

  logger.info(`📧 Consulta creada ID: ${newConsulta._id} [Tenant: ${tenantId}]`)

  // Sin esperarlo: nunca lanza, y un proveedor lento no puede demorar al cliente.
  sendEnquiryNotice({
    tenantId,
    enquiry: newConsulta,
    name: name.trim(),
    comment: comment.trim(),
  })

  res.status(201).json({
    success: true,
    message: '¡Consulta enviada! Nos pondremos en contacto pronto.',
    data: newConsulta,
  })
})

// =====================================================
// Pedidos con código: arrepentimiento, baja y denuncia
// =====================================================
//
// El arrepentimiento lo exige la Disposición 954/2025 en toda tienda. En el sitio de la
// plataforma, además, los comercios pueden pedir la baja del servicio (misma norma) y
// cualquiera puede denunciar una tienda.

const REQUEST_DEDUPE_MS = 24 * 60 * 60 * 1000

// Repetir un pedido enseguida es un doble clic; pasado este rato es alguien que insiste
// porque no le contestaron, y hay que volver a avisar.
const REQUEST_RESEND_MS = 10 * 60 * 1000

// Lo único de una denuncia que se le cuenta a la tienda: el detalle lo escribe quien
// denuncia y puede delatarlo. Las mismas claves están en PlatformLegal.js (website).
const REPORT_TOPICS = {
  ilegal: 'Vende algo ilegal o prohibido',
  falsificado: 'Vende productos falsificados',
  contenido: 'Usa contenido de otro sin permiso',
  engano: 'Engaña a sus clientes',
  otro: 'Otro motivo',
}

const STORE_REQUESTS = {
  arrepentimiento: {
    prefix: 'ARR',
    refLabel: 'Pedido o producto',
    needsPurchase: true,
    title: 'Recibimos tu pedido de arrepentimiento',
    next: 'La tienda te va a escribir para coordinar la devolución.',
    noticeSubject: 'Pedido de arrepentimiento',
    noticeTitle: 'Un cliente se arrepintió de una compra',
    notice:
      'El comprador ya recibió el código. Escribile para coordinar la devolución: si está dentro de los 10 días corridos, la ley te obliga a aceptarla y a pagar el envío de vuelta (salvo excepciones, como los productos perecederos).',
  },
}

const PLATFORM_REQUESTS = {
  arrepentimiento: {
    prefix: 'ARR',
    refLabel: 'Tienda',
    title: 'Recibimos tu pedido de arrepentimiento',
    next: 'Te vamos a escribir para cancelar tu plan y devolverte lo que pagaste.',
    noticeSubject: 'Pedido de arrepentimiento',
    noticeTitle: 'Un comercio se arrepintió de su plan',
    notice:
      'Ya recibió el código. Comprobá que el correo sea el de la cuenta, porque cualquiera puede llenar el formulario. Si está dentro de los 10 días corridos, cancelale el plan y devolvele lo que pagó.',
  },
  baja: {
    prefix: 'BAJ',
    refLabel: 'Tienda',
    title: 'Recibimos tu pedido de baja',
    next: 'Vamos a cancelar tu plan y te avisamos. Si querés hacerlo ahora mismo, entrá a tu panel, en "Mi suscripción".',
    noticeSubject: 'Pedido de baja',
    noticeTitle: 'Un comercio pidió la baja del servicio',
    notice:
      'Ya recibió el código. Comprobá que el correo sea el de la cuenta, porque cualquiera puede llenar el formulario, y cancelale el plan.',
  },
  denuncia: {
    prefix: 'DEN',
    refLabel: 'Tienda denunciada',
    needsReason: true,
    reportsStore: true,
    title: 'Recibimos tu denuncia',
    next: 'La vamos a revisar. Si necesitamos algo más, te escribimos.',
    noticeSubject: 'Denuncia de una tienda',
    noticeTitle: 'Denunciaron una tienda',
    notice:
      'Revisala cuanto antes: si hay algo ilegal, podés ser responsable por no actuar después de saberlo. Si corresponde, suspendé la tienda desde "Gasto de IA". A la tienda ya le avisamos que la denunciaron y por qué motivo, sin decirle quién: no se lo digas vos tampoco.',
  },
}

// =====================================================
// Comprobar que la compra o la tienda existen
// =====================================================

const plain = value =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()

const compact = value => plain(value).replace(/[^a-z0-9]/g, '')

const FILLER_WORDS = new Set(
  'con del las los para pedido por producto que una unas uno unos'.split(' '),
)

const words = value =>
  plain(value)
    .split(/[^a-z0-9]+/)
    .filter(word => word.length >= 3 && !FILLER_WORDS.has(word))

// «Zapatillas» tiene que encontrar a «Zapatilla».
const sameWord = (a, b) =>
  a === b || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a)))

// El número que ve el comprador en su correo y en "Mis pedidos", y el comercio en su panel.
const orderNumber = order =>
  String(order.idempotencyKey || order._id)
    .slice(-8)
    .toUpperCase()

/**
 * La compra de ESTA tienda a la que se refiere un pedido de arrepentimiento, o null.
 *
 * Tiene que coincidir el correo. Además, el número de pedido o —como la norma no deja exigir
 * el número— alguna palabra del nombre de un producto que compró.
 *
 * Se miran también las compras que el comercio borró de su panel: borrarlas no le saca el
 * derecho al comprador.
 */
const findPurchase = async ({ tenantId, email, orderRef }) => {
  const orders = await Order.find({
    tenantId,
    paymentStatus: { $ne: PAYMENT_STATUS.REJECTED },
    $or: [
      { 'shippingAddress.email': email },
      { 'customerSnapshot.email': email },
      { 'paymentIntent.payerEmail': email },
    ],
  })
    .select('idempotencyKey createdAt products.titleSnapshot products.count')
    .sort({ createdAt: -1 })
    .limit(200)
    .setOptions({ tenantId })
    .lean()

  const ref = compact(orderRef)
  const refWords = words(orderRef)

  const byNumber = orders.find(order =>
    [order.idempotencyKey, String(order._id)]
      .map(id => compact(String(id || '').slice(-8)))
      .some(number => number.length >= 5 && ref.includes(number)),
  )

  return (
    byNumber ||
    orders.find(order =>
      order.products?.some(product =>
        words(product.titleSnapshot).some(word => refWords.some(other => sameWord(word, other))),
      ),
    ) ||
    null
  )
}

const describePurchase = order => {
  const date = new Date(order.createdAt).toLocaleDateString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires',
  })
  const products = (order.products || [])
    .map(product => `${product.titleSnapshot} (x${product.count})`)
    .join(', ')

  // Sin los caracteres que el modelo guarda convertidos a HTML: se leerían como «&amp;».
  return `Compra #${orderNumber(order)} del ${date}: ${products.replace(/[<>&]/g, ' ').slice(0, 150)}`
}

/** La tienda de una dirección escrita a mano: con https, con una ruta o solo su nombre. */
const findStoreByAddress = async address => {
  const host = normalizeHostname(address)

  if (!host) return null

  const full = host.includes('.') ? host : `${host}.${normalizeHostname(env.publicBaseDomain)}`

  return Tenant.findOne({
    domains: {
      $elemMatch: {
        status: 'active',
        $or: [{ hostname: full }, { hostname: `www.${full}` }, { normalizedHostname: full }],
      },
    },
  }).lean()
}

/** Le avisa a una tienda que la denunciaron, sin nada de lo que escribió quien denunció. */
const buildReportedStoreEmail = ({ to, tenant, store, enquiry, topic }) => {
  const storeName = sanitizeString(store.name, 'tu tienda')
  const platformName = sanitizeString(tenant.name, 'Henkart')
  const reason = REPORT_TOPICS[topic]
  const next =
    'La estamos revisando. Mientras tanto, mirá tus productos y tus textos, y corregí o sacá lo que no corresponda.'
  const reply =
    'Si creés que es un error, respondé este correo y contanos. No podemos decirte quién la hizo.'

  return {
    to,
    tenantConfig: tenant,
    subject: `Recibimos una denuncia sobre tu tienda (${enquiry.code})`,
    text: `Recibimos una denuncia sobre ${storeName}.\n\nMotivo: ${reason}\nCódigo: ${enquiry.code}\n\n${next}\n\n${reply}\n\n${platformName}`,
    html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; line-height: 1.5;">
      <h2>Recibimos una denuncia sobre ${escapeHtml(storeName)}</h2>
      <p><strong>Motivo:</strong> ${escapeHtml(reason)}<br/>
      <strong>Código:</strong> ${escapeHtml(enquiry.code)}</p>
      <p>${escapeHtml(next)}</p>
      <p>${escapeHtml(reply)}</p>
      <p>${escapeHtml(platformName)}</p>
    </div>`,
  }
}

/**
 * Avisa del pedido a quien lo hizo, al comercio y —si es una denuncia— a la tienda
 * denunciada (`store`). Nunca lanza: el pedido ya está guardado y el código ya se muestra en
 * pantalla, así que un correo caído no puede hacerlo fallar.
 */
const sendRequestEmails = async ({ tenant, enquiry, request, store = null, topic }) => {
  const tenantId = tenant._id
  const storeName = sanitizeString(tenant.name, 'la tienda')
  const safeStore = escapeHtml(storeName)

  const merchantEmail = await findMerchantEmail(tenant)

  const envios = [
    // A quien lo pide no se le repite nada de lo que escribió en el formulario: es público, y
    // si no, serviría para mandarle a cualquiera un mensaje propio desde nuestro dominio.
    sendEmail({
      to: enquiry.email,
      tenantConfig: tenant,
      subject: `${request.title} (${enquiry.code}) | ${storeName}`,
      text: `${request.title} en ${storeName}.\n\nTu código es ${enquiry.code}. Guardalo: sirve para seguir el pedido.\n\n${request.next}`,
      html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; line-height: 1.5;">
        <h2>${escapeHtml(request.title)}</h2>
        <p>Tu código en <strong>${safeStore}</strong> es:</p>
        <p style="font-size: 22px; font-weight: bold; letter-spacing: 1px;">${escapeHtml(enquiry.code)}</p>
        <p>Guardalo: sirve para seguir el pedido. ${escapeHtml(request.next)}</p>
        <p style="font-size: 0.8rem; color: #666;">Si no pediste esto, podés ignorar este correo.</p>
      </div>`,
    }),
  ]

  if (merchantEmail) {
    const panelUrl = escapeHtml(buildAdminUrl('/admin/consultas', null, tenant))

    envios.push(
      sendEmail({
        to: merchantEmail,
        tenantConfig: tenant,
        replyTo: enquiry.email,
        subject: `${request.noticeSubject} ${enquiry.code}`,
        text: `${request.noticeTitle}.\n\nCódigo: ${enquiry.code}\nDe: ${enquiry.name} (${enquiry.email})\n${enquiry.comment}\n\n${request.notice}`,
        html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; line-height: 1.5;">
          <h2>${escapeHtml(request.noticeTitle)}</h2>
          <p><strong>Código:</strong> ${escapeHtml(enquiry.code)}<br/>
          <strong>De:</strong> ${escapeHtml(enquiry.name)} (${escapeHtml(enquiry.email)})</p>
          <p>${escapeHtml(enquiry.comment)}</p>
          <p>${escapeHtml(request.notice)}</p>
          <p><a href="${panelUrl}">Ver el pedido en el panel</a></p>
        </div>`,
      }),
    )
  } else {
    logger.warn('⚠️ Pedido sin correo del comercio al que avisar', {
      tenantId: String(tenantId),
      code: enquiry.code,
    })
  }

  // Una denuncia contra la propia plataforma ya le llegó arriba.
  if (store && String(store._id) !== String(tenantId)) {
    const to = await findMerchantEmail(store)

    if (to) envios.push(sendEmail(buildReportedStoreEmail({ to, tenant, store, enquiry, topic })))
    else {
      logger.warn('⚠️ Tienda denunciada sin correo al que avisar', {
        tenantId: String(store._id),
        code: enquiry.code,
      })
    }
  }

  const results = await Promise.allSettled(envios)

  results
    .filter(result => result.status === 'rejected')
    .forEach(result =>
      logger.error('❌ No se pudo enviar el aviso de un pedido', {
        tenantId: String(tenantId),
        code: enquiry.code,
        message: result.reason?.message,
      }),
    )
}

/**
 * POST /api/enquiry/withdrawal — público y sin cuenta: la norma prohíbe pedir registro o
 * cualquier otro trámite. El código se devuelve en el momento, así que el plazo de 24
 * horas para informarlo se cumple siempre, aunque el correo no salga.
 *
 * Lo que sí se comprueba es que la compra sea de esta tienda, o que la tienda denunciada
 * exista: no le pide nada más a nadie y evita pedidos inventados.
 *
 * `kind` es opcional: una tienda solo recibe arrepentimientos.
 */
export const createWithdrawal = asyncHandler(async (req, res) => {
  const tenantId = getTenantIdFromRequest(req, {
    allowBodyTenantId: false,
    preferUserTenant: false,
  })

  const tenant = await Tenant.findById(tenantId).lean()
  const requests = isPlatformTenant(tenant) ? PLATFORM_REQUESTS : STORE_REQUESTS
  const kind = String(req.body?.kind || 'arrepentimiento')

  if (!Object.hasOwn(requests, kind)) {
    return res
      .status(400)
      .json({ success: false, message: 'Ese pedido no se hace en esta tienda.' })
  }

  const request = requests[kind]
  const name = sanitizeString(req.body?.name).slice(0, 50)
  const email = validateEmail(req.body?.email)
  const orderRef = sanitizeString(req.body?.orderRef).slice(0, 100)
  const reason = String(req.body?.reason ?? '')
    .trim()
    .slice(0, 800)

  if (name.length < 2 || !email || !validator.isEmail(email) || !orderRef) {
    return res.status(400).json({
      success: false,
      message:
        requests === STORE_REQUESTS
          ? 'Completá tu nombre, un correo válido y el número de pedido o el producto.'
          : 'Completá tu nombre, un correo válido y la dirección de la tienda.',
    })
  }

  if (request.needsReason && reason.length < 10) {
    return res.status(400).json({ success: false, message: 'Contanos qué pasó.' })
  }

  const purchase = request.needsPurchase ? await findPurchase({ tenantId, email, orderRef }) : null

  if (request.needsPurchase && !purchase) {
    return res.status(404).json({
      success: false,
      message:
        'No encontramos esa compra en esta tienda. Revisá que el correo sea el que usaste al comprar y que el número de pedido o el producto estén bien. Si sigue sin aparecer, escribinos desde Contacto.',
    })
  }

  const store = request.reportsStore ? await findStoreByAddress(orderRef) : null

  if (request.reportsStore && !store) {
    return res.status(404).json({
      success: false,
      message:
        'No encontramos ninguna tienda con esa dirección. Copiala como aparece en el navegador.',
    })
  }

  const topic = Object.hasOwn(REPORT_TOPICS, req.body?.topic) ? req.body.topic : 'otro'

  const comment = [
    `${request.refLabel}: ${orderRef}.`,
    purchase && `${describePurchase(purchase)}.`,
    store && `${REPORT_TOPICS[topic]}.`,
    reason && `Motivo: ${reason}`,
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 1000)

  // Sin esperarlo: un proveedor de correo lento no puede demorar el código.
  const notify = (enquiry, extra) => {
    sendRequestEmails({ tenant, enquiry, request, ...extra }).catch(error =>
      logger.error('❌ No se pudieron preparar los avisos de un pedido', {
        tenantId: String(tenantId),
        code: enquiry.code,
        message: error?.message,
      }),
    )
  }

  // Reenviar el formulario devuelve el mismo código. Los correos se repiten solo si pasó un
  // rato: antes no salían nunca, y quien insistía veía "recibido" sin que nadie se enterara.
  const previo = await Consultas.findOne({
    tenantId,
    kind,
    email,
    comment,
    createdAt: { $gt: new Date(Date.now() - REQUEST_DEDUPE_MS) },
  }).setOptions({ tenantId })

  if (previo) {
    const { modifiedCount } = await Consultas.updateOne(
      {
        _id: previo._id,
        tenantId,
        updatedAt: { $lt: new Date(Date.now() - REQUEST_RESEND_MS) },
      },
      { $set: { updatedAt: new Date() } },
    ).setOptions({ tenantId })

    if (modifiedCount) notify(previo)

    return res.status(200).json({ success: true, data: { code: previo.code, repeated: true } })
  }

  const enquiry = await Consultas.create({
    tenantId,
    kind,
    code: `${request.prefix}-${randomBytes(4).toString('hex').toUpperCase()}`,
    name,
    email,
    comment,
  })

  logger.info(`↩️ Pedido ${enquiry.code} (${kind}) recibido [Tenant: ${tenantId}]`)

  notify(enquiry, { store, topic })

  return res.status(201).json({ success: true, data: { code: enquiry.code } })
})

// 🔴 CORREGIDO: Obtener consultas del tenant actual (admin) con paginación
export const getAllEnquiries = asyncHandler(async (req, res) => {
  const tenantId = getTenantIdFromRequest(req)

  if (!tenantId) {
    return res
      .status(401)
      .json({ success: false, message: 'No autorizado: Tenant no identificado' })
  }

  const page = parseInt(req.query.page) || 1
  const limit = parseInt(req.query.limit) || 20
  const skip = (page - 1) * limit

  // 🔴 FILTRO POR TENANT ID (CRÍTICO)
  const filter = { tenantId }

  // Filtros opcionales adicionales
  if (req.query.status) filter.status = req.query.status
  if (req.query.q) {
    const safeRegex = escapeRegex(req.query.q)
    filter.$or = [
      { name: { $regex: safeRegex, $options: 'i' } },
      { email: { $regex: safeRegex, $options: 'i' } },
      { comment: { $regex: safeRegex, $options: 'i' } },
      { code: { $regex: safeRegex, $options: 'i' } },
    ]
  }

  const [enquiries, total] = await Promise.all([
    Consultas.find(filter).skip(skip).limit(limit).sort({ createdAt: -1 }),
    Consultas.countDocuments(filter), // 🔴 Contar solo del tenant
  ])

  logger.info(
    `📋 Consultas listadas: ${enquiries.length} de ${total} (tenant: ${tenantId}, page: ${page})`,
  )

  res.status(200).json({
    success: true,
    data: enquiries,
    pagination: {
      total,
      page,
      pages: Math.ceil(total / limit),
    },
  })
})

// 🔴 CORREGIDO: Obtener una consulta (con verificación de tenant)
export const getEnquiryById = asyncHandler(async (req, res) => {
  const { id } = req.params
  const tenantId = getTenantIdFromRequest(req)

  if (!tenantId) {
    return res.status(401).json({ success: false, message: 'No autorizado' })
  }

  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: 'ID inválido' })
  }

  // 🔴 BUSCAR POR ID Y TENANT
  const enquiry = await Consultas.findOne({ _id: id, tenantId })
  if (!enquiry) {
    return res.status(404).json({ success: false, message: 'Consulta no encontrada' })
  }

  res.status(200).json({ success: true, data: enquiry })
})

// 🔴 CORREGIDO: Actualizar estado (con verificación de tenant)
export const updateEnquiryStatus = asyncHandler(async (req, res) => {
  const { id } = req.params
  const { status } = req.body
  const tenantId = getTenantIdFromRequest(req)

  if (!tenantId) {
    return res.status(401).json({ success: false, message: 'No autorizado' })
  }

  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: 'ID inválido' })
  }

  const allowedStatuses = Consultas.schema.path('status').enumValues
  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({ success: false, message: 'Estado inválido' })
  }

  // 🔴 ACTUALIZAR SOLO SI PERTENECE AL TENANT
  const updatedEnquiry = await Consultas.findOneAndUpdate(
    { _id: id, tenantId },
    { status },
    { returnDocument: 'after', runValidators: true },
  )

  if (!updatedEnquiry) {
    return res.status(404).json({ success: false, message: 'Consulta no encontrada' })
  }

  logger.info(`📝 Consulta (ID: ${id}) actualizada a estado: ${status} (tenant: ${tenantId})`)
  res.status(200).json({ success: true, data: updatedEnquiry })
})

// 🔴 CORREGIDO: Eliminar consulta (con verificación de tenant)
export const deleteEnquiry = asyncHandler(async (req, res) => {
  const { id } = req.params
  const tenantId = getTenantIdFromRequest(req)

  if (!tenantId) {
    return res.status(401).json({ success: false, message: 'No autorizado' })
  }

  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: 'ID inválido' })
  }

  // 🔴 ELIMINAR SOLO SI PERTENECE AL TENANT
  const deletedEnquiry = await Consultas.findOneAndDelete({ _id: id, tenantId })

  if (!deletedEnquiry) {
    return res.status(404).json({ success: false, message: 'Consulta no encontrada' })
  }

  logger.warn(`🗑️ Consulta eliminada (ID: ${deletedEnquiry._id}, tenant: ${tenantId})`)
  res.status(200).json({ success: true, message: 'Consulta eliminada correctamente' })
})
