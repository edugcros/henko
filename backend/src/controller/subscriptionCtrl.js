// 📁 src/controller/subscriptionCtrl.js
// Controlador para flujo de suscripción

import Tenant from '../models/tenantModel.js'
import {
  getUserIdFromRequest,
  resolveAuthorizedTenantFromRequest,
  toObjectId,
  isValidObjectId,
} from '../utils/requestContext.js'
import {
  buildMercadoPagoSubscriptionData,
  mapMercadoPagoSubscriptionError,
  mapMercadoPagoSubscriptionStatus,
  readProviderAmountArs,
  readProviderBillingDates,
  createSubscriptionClient,
  createSubscriptionInvoiceClient,
  createAuthorizableSubscription,
  mapSubscriptionInvoice,
} from '../services/subscriptionPaymentService.js'
import { activateAuthorizedSubscription } from './subscriptionWebhookCtrl.js'
import { getTenantMercadoPagoContext } from '../services/paymentTenantConfigService.js'
import { acquirePaymentLock, releasePaymentLock } from '../services/paymentConcurrencyService.js'
import {
  AI_PLANS,
  normalizePlan,
  getPlanMonthlyPriceArs,
  getPlanCatalog,
} from '../services/ai/aiPlanPolicy.js'
import { sendTemplateEmail } from '../services/emailService.js'
import { env } from '../../config/env.js'
import logger from '../../config/logger.js'

const sendResponse = (res, statusCode, success, message, data = null) => {
  res.status(statusCode).json({
    success,
    message,
    ...(data && { data }),
  })
}

const sanitizeString = (value, fallback = '') => {
  const clean = String(value || '').trim()
  return clean || fallback
}

/**
 * El comercio, cargado de la base.
 *
 * `resolveAuthorizedTenantFromRequest` NO devuelve un documento: devuelve
 * `{ tenantId, tenantObjectId, userTenantId, source }`. Cinco handlers de este
 * archivo guardaban ese objeto en una variable llamada `tenant` y después leían
 * `tenant._id`, `tenant.plan`, `tenant.name`, `tenant.subscriptionStatus` y
 * `tenant.integrations` — todos undefined.
 *
 * El síntoma era un 400 con "Cannot read properties of undefined (reading
 * 'toString')": el alta arma el metadata de Mercado Pago con
 * `tenantId.toString()`, y ese tenantId era `tenant._id`. Los otros cuatro
 * fallaban más callados: `getCurrentSubscription` devolvía plan y estado en
 * undefined, y `changePlan` y `cancelSubscription` cortaban con "Suscripción de
 * Mercado Pago no encontrada" porque leían el id de una propiedad que no existe.
 *
 * getSubscriptionConfig ya lo hacía bien —resuelve el id y después busca el
 * documento— y es el patrón que se replica acá.
 *
 * Devuelve null en vez de propagar el error a propósito: los handlers ya tienen
 * su `if (!tenant) return 403`, y la resolución se llamaba FUERA del try, así
 * que una excepción suya terminaba en un rechazo sin capturar.
 */
const loadTenantFromRequest = async req => {
  try {
    const { tenantObjectId } = await resolveAuthorizedTenantFromRequest(req)

    if (!tenantObjectId) return null

    return await Tenant.findById(tenantObjectId)
  } catch (error) {
    logger.warn('No se pudo resolver el comercio de la request de suscripción', {
      error: error.message,
    })

    return null
  }
}

// Lo que dura una alta en curso. Mercado Pago contesta en segundos; esto solo
// evita que el lock de un proceso caído trabe al comercio mucho tiempo.
const SUBSCRIPTION_LOCK_TTL_SECONDS = 60

const YA_SUSCRIPTO = {
  code: 'ALREADY_SUBSCRIBED',
  message: 'Ya tenés una suscripción activa. Para cambiar de plan usá Mi suscripción.',
}

/**
 * Da de baja en Mercado Pago la suscripción que otra acaba de reemplazar.
 *
 * Cada comercio guarda un solo id, así que una suscripción reemplazada queda sin
 * dueño: si es un enlace pendiente y alguien lo autoriza después, Mercado Pago
 * cobra y el aviso no encuentra a ningún comercio.
 *
 * Un fallo acá no puede cambiar la respuesta: el alta ya salió bien. Va en error
 * porque esa suscripción hay que darla de baja a mano.
 */
const cancelReplacedSubscription = async ({ client, previousId, newId, tenantId }) => {
  if (!previousId || previousId === newId) return

  try {
    await client.update({ id: previousId, body: { status: 'cancelled' } })
  } catch (error) {
    logger.error('No se pudo cancelar la suscripción reemplazada', {
      tenantId: String(tenantId),
      subscriptionId: previousId,
      error: error?.message,
    })

    // QUEDA ANOTADA PARA REINTENTAR
    //
    // Antes solo quedaba este log: el comercio ya tenía guardada la suscripción
    // nueva, nadie volvía a pedir la baja, y la vieja podía seguir cobrando junto a
    // ella. La auditoría de suscripciones (cancelOrphanSubscriptions) la reintenta.
    await anotarParaCancelar(tenantId, previousId)
    return
  }

  // Ya se dio de baja: deja de estar pendiente, si una subida la había anotado.
  try {
    await Tenant.updateOne(
      { _id: tenantId },
      { $pull: { 'integrations.subscriptionMercadoPago.toCancelSubscriptionIds': previousId } },
    )
  } catch (error) {
    // Queda anotada de más: la auditoría ve que ya está cancelada y la saca.
    logger.warn('No se pudo sacar de pendientes una suscripción ya cancelada', {
      tenantId: String(tenantId),
      subscriptionId: previousId,
      error: error?.message,
    })
  }
}

const anotarParaCancelar = async (tenantId, subscriptionId) => {
  try {
    await Tenant.updateOne(
      { _id: tenantId },
      {
        $addToSet: {
          'integrations.subscriptionMercadoPago.toCancelSubscriptionIds': subscriptionId,
        },
      },
    )
  } catch (error) {
    logger.error('No se pudo anotar la suscripción para darla de baja: hay que hacerlo a mano', {
      tenantId: String(tenantId),
      subscriptionId,
      error: error?.message,
    })
  }
}

/**
 * GET /api/subscriptions/plans
 *
 * El catálogo de precios, que es LA fuente para el panel.
 *
 * Existe para que las pantallas dejen de tener los precios escritos a mano.
 * Estaban en tres archivos del panel, cada uno con su propia copia del tipo de
 * cambio, y uno de ellos mostraba 26,14 USD —el resultado congelado de una
 * división vieja— mientras el cobro salía de otro número.
 *
 * Es pública: la ve un visitante que todavía no tiene comercio. Lo que devuelve
 * son los precios de venta, o sea información de vidriera.
 *
 * `source` (panel/env/default) se saca acá: a quien mira precios no le dice
 * nada, y de dónde salió cada número es asunto del dueño de la plataforma. Eso
 * viaja en /platform/plan-prices, que sí está protegido.
 */
export const getSubscriptionPlans = async (req, res) => {
  return sendResponse(res, 200, true, 'Planes obtenidos', {
    currency: 'ARS',
    // Se saca `source` (panel/env/default): a quien mira precios no le dice
    // nada, y de dónde salió cada número es asunto del dueño. Las cuotas sí
    // viajan: son parte de lo que se está comprando.
    plans: getPlanCatalog().map(({ plan, monthlyPriceArs, currency, limits }) => ({
      plan,
      monthlyPriceArs,
      currency,
      limits,
    })),
  })
}

/**
 * GET /api/subscriptions/config
 * Retornar información de configuración de pago para un tenant
 */
export const getSubscriptionConfig = async (req, res) => {
  try {
    // resolveAuthorizedTenantFromRequest lanza si hay error; el tenantId debe
    // estar resuelto por resolveTenantByDomain + requireTenant en la ruta.
    const { tenantId, tenantObjectId } = await resolveAuthorizedTenantFromRequest(req)

    if (!tenantId || !tenantObjectId) {
      return sendResponse(res, 403, false, 'Tenant no resuelto')
    }

    // DOS MERCADO PAGO DISTINTOS, Y ACÁ SE EXIGÍA EL QUE NO ES
    //
    //   el del COMERCIO      cobrarle a SUS clientes en su tienda
    //   el de la PLATAFORMA  cobrarle al comercio SU suscripción a HENKO
    //
    // Esta pantalla es la segunda. Igual llamaba a getTenantMercadoPagoContext
    // y cortaba con 503 si el comercio no tenía las suyas cargadas — una
    // condición que no tiene nada que ver con poder pagar.
    //
    // El efecto sobre un comercio recién creado, medido en producción el
    // 18/09/2026 a las 20:01:
    //
    //   Error en getSubscriptionConfig: "Mercado Pago no tiene credenciales
    //   válidas para este comercio"  503
    //
    // El comercio lee "Mercado Pago no está configurado", entiende que tiene
    // que cargar SUS keys para poder suscribirse, las carga — y recién ahí el
    // checkout abre. Quedan las dos cosas enredadas para siempre, y encima si
    // sus credenciales son de la misma cuenta que cobra la plataforma, Mercado
    // Pago rechaza el pago por pagador = receptor.
    //
    // Peor: bloquea el camino de COBRAR. Un comercio que no puede suscribirse
    // hasta configurar su tienda es un comercio que no paga.
    //
    // Se informa si tiene las suyas —el panel puede sugerirlo— pero no se
    // bloquea nada con eso.
    let tenantPaymentsReady = false
    try {
      const mpContext = await getTenantMercadoPagoContext(tenantObjectId)
      tenantPaymentsReady = Boolean(mpContext?.publicKey)
    } catch {
      // Que el comercio no tenga sus credenciales es el caso NORMAL de alguien
      // que recién se da de alta. No es un error de esta pantalla.
      tenantPaymentsReady = false
    }

    // La clave pública que se devuelve es la de HENKO, no la del comercio.
    //
    // El token de tarjeta lo tiene que crear la MISMA cuenta que después lo
    // consume, y esta suscripción la cobra la plataforma con su propio access
    // token (ver subscriptionPaymentService::createSubscriptionClient). Devolver
    // la del comercio produce un token que la cuenta de HENKO no puede usar, y
    // el rechazo de Mercado Pago no dice eso: dice que el token está mal.
    const platformPublicKey = String(env.mercadoPago?.publicKey || '').trim()

    if (!platformPublicKey) {
      logger.error('MP_PUBLIC_KEY de plataforma ausente: no se puede tokenizar la tarjeta')
      return sendResponse(res, 503, false, 'Mercado Pago no está configurado')
    }

    // Obtener plan actual del tenant desde la BD
    const tenant = await Tenant.findById(tenantObjectId).select(
      'plan subscriptionStatus trialEndsAt',
    )
    if (!tenant) {
      return sendResponse(res, 404, false, 'Comercio no encontrado')
    }

    return sendResponse(res, 200, true, 'Configuración obtenida', {
      mpPublicKey: platformPublicKey,
      currentPlan: tenant.plan,
      subscriptionStatus: tenant.subscriptionStatus || 'trialing',
      trialEndsAt: tenant.trialEndsAt,
      // Informativo, NO una condición para pagar: dice si el comercio ya puede
      // cobrarle a sus propios clientes. El panel puede usarlo para sugerir el
      // siguiente paso una vez que la suscripción esté resuelta.
      tenantPaymentsReady,
    })
  } catch (error) {
    const statusCode = error?.statusCode || 500
    const message = error?.message || 'Error al obtener configuración'
    logger.error('Error en getSubscriptionConfig:', {
      error: message,
      statusCode,
      stack: error?.stack,
    })
    return sendResponse(res, statusCode, false, message)
  }
}

/**
 * POST /api/subscriptions/process-payment
 *
 * Procesar pago de suscripción. Crea suscripción recurrente en Mercado Pago
 * y actualiza Tenant.subscriptionStatus a 'active' si se aprueba.
 */
export const processSubscriptionPayment = async (req, res) => {
  const userId = getUserIdFromRequest(req)
  const tenant = await loadTenantFromRequest(req)

  if (!tenant || !userId) {
    return sendResponse(res, 403, false, 'No autorizado')
  }

  const lockId = `subscription:${tenant._id}`
  let lockAcquired = false

  try {
    // paymentMethodId e issuerId los manda el Brick y NO se usan: /preapproval
    // no los acepta (ver PreApprovalRequest), la tarjeta ya los lleva dentro del
    // token. Se dejan fuera del destructuring para que no parezca que se usan.
    const { plan, token, payer } = req.body

    // Se valida el valor CRUDO contra la lista, no el normalizado.
    //
    // normalizePlan convierte cualquier cosa desconocida en el plan más chico,
    // así que validar después de normalizar aceptaría "gratis", "free" o un
    // typo y cobraría un starter que el comercio no pidió. Antes se rechazaban
    // 'free' y 'enterprise' por nombre; ahora esos no existen y la lista es la
    // que manda.
    if (
      !AI_PLANS.includes(
        String(plan || '')
          .trim()
          .toLowerCase(),
      )
    ) {
      return sendResponse(res, 400, false, 'Plan no válido para suscripción')
    }

    const normalizedPlan = normalizePlan(plan)

    // El email del pagador es lo único que Mercado Pago necesita del comprador:
    // es el campo con el que identifica a quién le cobra.
    //
    // Acá se exigía además `payer.name`, y eso rechazaba todo pago desde que el
    // formulario propio pasó a ser el Brick de Mercado Pago: el Brick manda
    // email e identificación, no un nombre suelto — el del titular viaja dentro
    // del token de la tarjeta. La validación quedó pidiendo un campo de una
    // pantalla que ya no existe.
    if (!payer?.email) {
      return sendResponse(res, 400, false, 'Falta el email del pagador')
    }

    if (!token) {
      return sendResponse(res, 400, false, 'Token de pago requerido')
    }

    logger.info('Iniciando pago de suscripción', {
      tenantId: tenant._id,
      userId,
      plan: normalizedPlan,
    })

    // Construir datos de pago
    let subscriptionPaymentData
    try {
      const { subscriptionData } = buildMercadoPagoSubscriptionData({
        plan: normalizedPlan,
        tenantId: tenant._id,
        userId,
        email: payer.email,
        token,
      })
      subscriptionPaymentData = subscriptionData
    } catch (buildError) {
      logger.error('Error construyendo datos de pago:', buildError)
      return sendResponse(
        res,
        buildError.statusCode || 400,
        false,
        buildError.details || buildError.message,
      )
    }

    // Obtener cliente de Mercado Pago
    let mpClient
    try {
      mpClient = createSubscriptionClient()
    } catch (mpError) {
      logger.error('Error obteniendo cliente MP:', mpError)
      return sendResponse(res, 503, false, 'Mercado Pago no está disponible')
    }

    // UNA SOLA SUSCRIPCIÓN POR COMERCIO
    //
    // Nada lo impedía: una segunda alta creaba otra suscripción en Mercado Pago, y
    // las dos quedaban cobrando. Un doble clic alcanzaba, por eso el lock, y por
    // eso el estado se vuelve a leer ya adentro.
    lockAcquired = await acquirePaymentLock(lockId, tenant._id, SUBSCRIPTION_LOCK_TTL_SECONDS)

    if (!lockAcquired) {
      return sendResponse(res, 409, false, 'Ya hay un pago de suscripción en curso', {
        code: 'SUBSCRIPTION_IN_PROGRESS',
      })
    }

    const actual = await Tenant.findById(tenant._id)
    const guardada = actual?.integrations?.subscriptionMercadoPago || {}
    const cobrando =
      ['active', 'past_due'].includes(actual?.subscriptionStatus) &&
      Boolean(guardada.subscriptionId)

    // SUBIR DE PLAN SE PAGA EN EL MOMENTO
    //
    // Antes subir solo cambiaba la cuota en Mercado Pago, que la cobraba recién en la
    // renovación: el comercio pasaba al plan nuevo sin haberlo pagado. Ahora se crea
    // una suscripción nueva con la tarjeta, que cobra el precio entero en el acto, y
    // recién con ese cobro aprobado cambia el plan y se da de baja la anterior. El
    // ciclo empieza de nuevo hoy; lo que quedaba del plan anterior no se devuelve, y
    // el checkout lo avisa antes de pagar.
    //
    // Solo subir: bajar sigue rigiendo desde la renovación (changeSubscriptionPlan), y
    // el mismo plan otra vez sería un segundo cobro mensual.
    const esSubida =
      cobrando && AI_PLANS.indexOf(normalizedPlan) > AI_PLANS.indexOf(normalizePlan(actual.plan))

    if (cobrando && !esSubida) {
      return sendResponse(res, 409, false, YA_SUSCRIPTO.message, { code: YA_SUSCRIPTO.code })
    }

    // Lo que queda es un enlace que todavía no se autorizó, o uno que se autorizó
    // y cuyo aviso no llegó. Hay que preguntar: en el segundo caso, cobrar acá
    // sería el segundo cobro. En una subida es la suscripción que está cobrando: se
    // da de baja cuando la nueva cobre.
    const previousId =
      guardada.subscriptionId && guardada.status !== 'cancelled' ? guardada.subscriptionId : null

    if (previousId && !esSubida) {
      let previa

      try {
        previa = await mpClient.get({ id: previousId })
      } catch (mpError) {
        logger.error('No se pudo consultar la suscripción anterior:', {
          error: mpError?.message,
          tenantId: String(tenant._id),
        })
        return sendResponse(res, 503, false, 'Mercado Pago no está disponible')
      }

      if (previa?.status === 'authorized') {
        await activateAuthorizedSubscription(actual, previa)
        return sendResponse(res, 409, false, YA_SUSCRIPTO.message, { code: YA_SUSCRIPTO.code })
      }
    }

    // Crear suscripción en Mercado Pago
    let mpSubscription
    try {
      mpSubscription = await mpClient.create({
        body: subscriptionPaymentData,
      })
    } catch (mpError) {
      // DIEZ RECHAZOS SEGUIDOS SIN SABER POR QUÉ
      //
      // Esto registraba `cause`, que en el error del SDK NO existe: la clase
      // MercadoPagoError expone `status`, `error` y `causes` (ver
      // node_modules/mercadopago/dist/utils/errors). Así que el log guardaba
      // undefined y lo único que quedaba era un mensaje de nueve caracteres.
      //
      // Medido: entre el 18 y el 19/09/2026 hubo diez rechazos CC_VAL_433 y en
      // los logs no había con qué distinguir una tarjeta rechazada por el banco
      // de un pagador igual al receptor de un problema de riesgo. Se investigó
      // a ciegas por eso.
      logger.error('Error en Mercado Pago:', {
        error: mpError.message,
        status: mpError.status,
        // El código que devuelve el proveedor, que es lo que hay que buscar en
        // su documentación.
        providerError: mpError.error || null,
        // El detalle por campo. Es un array; vacío también es información.
        causes: Array.isArray(mpError.causes) ? mpError.causes : [],
      })

      const mapped = mapMercadoPagoSubscriptionError(mpError)

      // EL RODEO: QUE LO AUTORICE DESDE MERCADO PAGO
      //
      // Cobrar en el acto es mejor cuando la tarjeta pasa. Cuando no pasa, sin
      // esto el comercio queda en un callejón: no hay forma de elegir otro
      // medio de pago desde nuestra pantalla.
      //
      // Medido el 19/09/2026: el emisor rechazó una prepaga de Mercado Pago
      // once veces seguidas, y el propio panel del vendedor recomendaba "pague
      // con otro medio de pago". La plataforma no ofrecía ninguno.
      //
      // Se crea la misma suscripción en 'pending' y se devuelve su init_point.
      // NO activa nada: la autorización llega después por webhook. Darla por
      // pagada acá sería regalar el servicio a quien abandone esa pantalla.
      let initPoint = null

      // En una subida no hay rodeo: el comercio ya tiene una suscripción cobrando, y
      // un enlace pendiente que se autorice después sería un segundo cobro mensual.
      // Rechazada la tarjeta, sigue en su plan sin cambios.
      if (esSubida) {
        return sendResponse(res, mapped.status, false, mapped.message, {
          details: mapped.details,
          code: mapped.code,
          initPoint: null,
        })
      }

      try {
        const alternativa = await createAuthorizableSubscription({
          plan: normalizedPlan,
          tenantId: tenant._id,
          userId,
          email: payer.email,
        })

        initPoint = alternativa.initPoint

        // Sin guardar el id, cuando el comercio autorice el webhook no va a
        // saber de quién es el evento y el rodeo muere en el último paso.
        //
        // Solo si no hay una suscripción activa: pisar el id de una que está
        // cobrando dejaría a la auditoría comparando contra la equivocada.
        if (initPoint && tenant.subscriptionStatus !== 'active') {
          await Tenant.findByIdAndUpdate(tenant._id, {
            'integrations.subscriptionMercadoPago.subscriptionId': alternativa.id,
            'integrations.subscriptionMercadoPago.status': alternativa.status,
            'integrations.subscriptionMercadoPago.planSelected': normalizedPlan,
            // Al autorizar desde Mercado Pago no pasa por acá: este es el email
            // al que le van a llegar los avisos de cobro.
            'integrations.subscriptionMercadoPago.payerEmail': payer.email,
          })

          await cancelReplacedSubscription({
            client: mpClient,
            previousId,
            newId: alternativa.id,
            tenantId: tenant._id,
          })
        }
      } catch (alternativaError) {
        // Que falle el rodeo no puede cambiar la respuesta del cobro: el
        // comercio tiene que enterarse igual de por qué no se pudo cobrar.
        logger.warn('No se pudo ofrecer la autorización desde Mercado Pago', {
          tenantId: String(tenant._id),
          error: alternativaError?.message,
        })
      }

      return sendResponse(res, mapped.status, false, mapped.message, {
        details: mapped.details,
        code: mapped.code,
        // El panel ofrece este enlace cuando viene. Null significa que el
        // rodeo tampoco estuvo disponible, no que no haga falta.
        initPoint,
      })
    }

    // Validar respuesta de MP
    if (!mpSubscription || !mpSubscription.id) {
      logger.error('Respuesta inválida de Mercado Pago:', mpSubscription)
      return sendResponse(res, 503, false, 'Respuesta inválida de Mercado Pago')
    }

    logger.info('Suscripción creada en MP', {
      mpSubscriptionId: mpSubscription.id,
      mpStatus: mpSubscription.status,
    })

    // Mapear estado de MP a nuestro domain
    const subscriptionStatus = mapMercadoPagoSubscriptionStatus(
      mpSubscription.status,
      mpSubscription.reason || '',
    )

    const autorizada = subscriptionStatus === 'active' || mpSubscription.status === 'authorized'

    // Una subida que Mercado Pago no aprobó en el acto no cambia nada. La suscripción
    // nueva se da de baja: si se aprobara después, el comercio pagaría dos por mes.
    if (esSubida && !autorizada) {
      await cancelReplacedSubscription({
        client: mpClient,
        previousId: mpSubscription.id,
        newId: null,
        tenantId: tenant._id,
      })

      logger.warn('Subida de plan sin cobro aprobado: sigue en su plan', {
        tenantId: String(tenant._id),
        mpStatus: mpSubscription.status,
      })

      return sendResponse(
        res,
        402,
        false,
        'Mercado Pago no aprobó el cobro en el momento. Seguís en tu plan actual: probá con otra tarjeta.',
        { code: 'UPGRADE_NOT_CHARGED', mpStatus: mpSubscription.status },
      )
    }

    if (esSubida) {
      // Campo por campo y no el objeto entero: el último cobro verificado es el del
      // plan anterior y tiene que quedar hasta que llegue el aviso del nuevo. Sin él,
      // el comercio volvía unos segundos a la parte de la prueba del cupo, y el margen
      // perdía lo que ya pagó este mes.
      const fechas = Object.fromEntries(
        Object.entries(readProviderBillingDates(mpSubscription)).map(([campo, valor]) => [
          `integrations.subscriptionMercadoPago.${campo}`,
          valor,
        ]),
      )

      await Tenant.findByIdAndUpdate(tenant._id, {
        $set: {
          plan: normalizedPlan,
          subscriptionStatus: 'active',
          subscriptionPastDueAt: null,
          trialEndsAt: null,
          'integrations.subscriptionMercadoPago.subscriptionId': mpSubscription.id,
          'integrations.subscriptionMercadoPago.status': mpSubscription.status,
          'integrations.subscriptionMercadoPago.payerEmail': payer.email,
          'integrations.subscriptionMercadoPago.planSelected': normalizedPlan,
          'integrations.subscriptionMercadoPago.subscribedAt': new Date(),
          'integrations.subscriptionMercadoPago.amountArs': readProviderAmountArs(mpSubscription),
          'integrations.subscriptionMercadoPago.updatedAt': new Date(),
          // UN REEMBOLSO DEL COBRO VIEJO NO PUEDE TOCAR LA SUSCRIPCIÓN NUEVA
          //
          // El aviso de un reembolso o contracargo que no dice de qué suscripción es
          // encuentra al comercio por este id (comercioDelCobro). Si quedaba el del
          // cobro del plan anterior, revertirlo marcaba en mora la suscripción nueva,
          // que está pagada. El importe y la fecha de ese cobro sí quedan: son los
          // que usan el cupo y el margen hasta que llegue el cobro nuevo.
          'integrations.subscriptionMercadoPago.lastPaymentId': null,
          ...fechas,
        },
        // La anterior queda anotada en la misma escritura que la reemplaza, y sale de
        // ahí cuando Mercado Pago confirma la baja. Si el proceso se corta en el medio,
        // la auditoría la da de baja igual.
        ...(previousId
          ? {
              $addToSet: {
                'integrations.subscriptionMercadoPago.toCancelSubscriptionIds': previousId,
              },
            }
          : {}),
        // Una baja pendiente era de la suscripción que se reemplaza.
        $unset: {
          'integrations.subscriptionMercadoPago.pendingPlan': '',
          'integrations.subscriptionMercadoPago.pendingPlanEffectiveAt': '',
          'integrations.subscriptionMercadoPago.pendingPlanRequestedAt': '',
          'integrations.subscriptionMercadoPago.pendingPlanSubscriptionId': '',
        },
      })

      logger.info('Subida de plan cobrada', {
        tenantId: String(tenant._id),
        oldPlan: actual.plan,
        newPlan: normalizedPlan,
        subscriptionId: mpSubscription.id,
        replacedSubscriptionId: previousId,
      })

      // Recién con la nueva guardada: el aviso de baja de la anterior ya no encuentra
      // al comercio y no lo toca.
      await cancelReplacedSubscription({
        client: mpClient,
        previousId,
        newId: mpSubscription.id,
        tenantId: tenant._id,
      })

      try {
        await sendTemplateEmail({
          to: payer.email,
          template: 'subscription-welcome',
          data: {
            tenantName: tenant.name,
            plan: normalizedPlan,
            subscriptionId: mpSubscription.id,
            nextPaymentDate: readProviderBillingDates(mpSubscription).nextBillingAt,
          },
        })
      } catch (emailError) {
        logger.warn('Error enviando email de subida de plan:', emailError)
      }

      return sendResponse(res, 200, true, 'Plan actualizado y cobrado', {
        subscriptionId: mpSubscription.id,
        plan: normalizedPlan,
        status: 'active',
        upgraded: true,
      })
    }

    // Actualizar Tenant solo si está autorizado (approved)
    if (autorizada) {
      await Tenant.findByIdAndUpdate(
        tenant._id,
        {
          plan: normalizedPlan,
          subscriptionStatus: 'active',
          subscriptionPastDueAt: null,
          // trialEndsAt NO se pisa con una fecha nueva: es el fin de la PRUEBA,
          // y escribirle hoy+30 la convertiría en "próximo cobro", que es otro
          // concepto y vive en nextBillingAt. Con el corte por suscripción
          // encendido, ese valor decidiría cuándo se le apaga la IA a un
          // comercio que está pagando.
          //
          // PERO SE BORRA, Y ANTES NI SE TOCABA
          //
          // Quien empieza a pagar ya no está en prueba, así que esa fecha deja
          // de significar algo. Dejándola, el comercio queda con un "tu prueba
          // vence el …" encima para siempre — subscriptionCtrl y
          // tenantSettingsCtrl la exponen al panel tal cual.
          //
          // Medido: Henkart quedó en plan pro, subscriptionStatus 'active', con
          // trialEndsAt el mismo día. El panel anunciaba el vencimiento y mandó
          // a intentar seis pagos seguidos por algo que no hacía falta. No
          // cortaba el servicio —el gate de aiPlanPolicy solo mira trialEndsAt
          // cuando el estado es 'trialing'— pero decía lo contrario de lo que
          // pasaba, que es el fallo que más caro sale de todos.
          trialEndsAt: null,
          'integrations.subscriptionMercadoPago': {
            subscriptionId: mpSubscription.id,
            status: mpSubscription.status,
            payerEmail: payer.email,
            planSelected: normalizedPlan,
            subscribedAt: new Date(),
            amountArs: readProviderAmountArs(mpSubscription),
            ...readProviderBillingDates(mpSubscription),
          },
        },
        { new: true },
      )

      logger.info('Tenant actualizado con suscripción activa', {
        tenantId: tenant._id,
        subscriptionId: mpSubscription.id,
      })

      await cancelReplacedSubscription({
        client: mpClient,
        previousId,
        newId: mpSubscription.id,
        tenantId: tenant._id,
      })

      // Enviar email de bienvenida
      try {
        await sendTemplateEmail({
          to: payer.email,
          template: 'subscription-welcome',
          data: {
            tenantName: tenant.name,
            plan: normalizedPlan,
            subscriptionId: mpSubscription.id,
            // La que informó Mercado Pago, o ninguna. Un email que promete un
            // cobro para una fecha inventada es peor que uno que no la menciona.
            nextPaymentDate: readProviderBillingDates(mpSubscription).nextBillingAt,
          },
        })
      } catch (emailError) {
        logger.warn('Error enviando email de bienvenida:', emailError)
        // No fallar la suscripción por error de email
      }

      return sendResponse(res, 200, true, 'Suscripción activada exitosamente', {
        subscriptionId: mpSubscription.id,
        plan: normalizedPlan,
        status: 'active',
      })
    }

    // Si el estado es pendiente, guardar pero no activar completamente
    if (subscriptionStatus === 'pending') {
      await Tenant.findByIdAndUpdate(tenant._id, {
        'integrations.subscriptionMercadoPago': {
          subscriptionId: mpSubscription.id,
          status: mpSubscription.status,
          payerEmail: payer.email,
          planSelected: normalizedPlan,
          // `createdAt` no está en el schema y se descartaba; el campo que
          // corresponde es subscribedAt. Guardar el id es lo que importa acá:
          // es lo único que le permite al webhook encontrar a este comercio
          // cuando Mercado Pago resuelva el pago pendiente.
          subscribedAt: new Date(),
          ...readProviderBillingDates(mpSubscription),
        },
      })

      await cancelReplacedSubscription({
        client: mpClient,
        previousId,
        newId: mpSubscription.id,
        tenantId: tenant._id,
      })

      return sendResponse(res, 202, true, 'Pago en proceso', {
        subscriptionId: mpSubscription.id,
        status: 'pending',
        message: 'Estamos procesando tu pago. Recibirás confirmación por email.',
      })
    }

    // Estados rechazados
    logger.warn('Suscripción en estado rechazado', {
      mpStatus: mpSubscription.status,
      mpReason: mpSubscription.reason,
    })

    return sendResponse(res, 400, false, 'Pago rechazado', {
      reason: mpSubscription.reason || 'Razón desconocida',
      mpStatus: mpSubscription.status,
    })
  } catch (error) {
    logger.error('Error procesando pago de suscripción:', {
      error: error.message,
      stack: error.stack,
      tenantId: tenant?._id,
    })

    sendResponse(res, 500, false, 'Error procesando pago')
  } finally {
    if (lockAcquired) await releasePaymentLock(lockId)
  }
}

/**
 * GET /api/subscriptions/current
 * Obtener información de suscripción actual del tenant
 */
export const getCurrentSubscription = async (req, res) => {
  try {
    const tenant = await loadTenantFromRequest(req)
    if (!tenant) {
      return sendResponse(res, 403, false, 'No autorizado')
    }

    return sendResponse(res, 200, true, 'Suscripción obtenida', {
      plan: tenant.plan,
      subscriptionStatus: tenant.subscriptionStatus,
      trialEndsAt: tenant.trialEndsAt,
      subscriptionPastDueAt: tenant.subscriptionPastDueAt,
      mercadoPago: tenant.integrations?.subscriptionMercadoPago || null,
    })
  } catch (error) {
    logger.error('Error obteniendo suscripción:', error)
    sendResponse(res, 500, false, 'Error al obtener suscripción')
  }
}

/**
 * POST /api/subscriptions/change-plan
 * Cambiar el plan de suscripción actual
 */
export const changeSubscriptionPlan = async (req, res) => {
  const tenant = await loadTenantFromRequest(req)

  if (!tenant) {
    return sendResponse(res, 403, false, 'No autorizado')
  }

  try {
    const { newPlan } = req.body

    if (!newPlan) {
      return sendResponse(res, 400, false, 'Nuevo plan requerido')
    }

    const normalizedNewPlan = normalizePlan(newPlan)
    if (
      !AI_PLANS.includes(
        String(newPlan || '')
          .trim()
          .toLowerCase(),
      )
    ) {
      return sendResponse(res, 400, false, 'Plan no válido para cambio')
    }

    const mpGuardada = tenant.integrations?.subscriptionMercadoPago || {}
    const bajaPendiente = AI_PLANS.includes(mpGuardada.pendingPlan) ? mpGuardada.pendingPlan : null

    // Pedir el plan que ya tiene con una baja pendiente es arrepentirse de la baja.
    const cancelaBaja = normalizedNewPlan === tenant.plan && Boolean(bajaPendiente)

    if (normalizedNewPlan === tenant.plan && !cancelaBaja) {
      return sendResponse(res, 400, false, 'Ya estás suscrito a este plan')
    }

    /**
     * BAJAR DE PLAN RIGE DESDE LA PRÓXIMA RENOVACIÓN.
     *
     * Subir no pasa por acá: se paga en el momento desde el checkout
     * (processSubscriptionPayment), que crea la suscripción del plan nuevo y recién con
     * ese cobro aprobado cambia el plan.
     *
     * Bajar era inmediato, y eso permitía
     * usar Pro casi todo el mes y bajar a Starter justo antes de renovar: los créditos de
     * Pro se consumían pagando el precio de Starter.
     *
     * Ahora una baja actualiza ya el monto en Mercado Pago, así el próximo cobro sale al
     * precio nuevo, pero el plan queda pendiente hasta ese cobro: hasta entonces sigue con
     * lo que pagó. La aplica handlePaymentAuthorized cuando llega la renovación.
     */
    const esBaja =
      !cancelaBaja && AI_PLANS.indexOf(normalizedNewPlan) < AI_PLANS.indexOf(tenant.plan)

    if (tenant.subscriptionStatus !== 'active' && tenant.subscriptionStatus !== 'past_due') {
      return sendResponse(res, 400, false, 'No puedes cambiar de plan en este momento')
    }

    // SUBIR YA NO SE HACE SIN PAGAR
    //
    // Acá subir cambiaba el plan en el acto y le dejaba a Mercado Pago el precio nuevo
    // para la renovación: el comercio usaba el plan más caro todo el mes sin haberlo
    // pagado. Se rechaza antes de tocar Mercado Pago, también para un panel viejo que
    // todavía mande la subida a este endpoint.
    if (!esBaja && !cancelaBaja) {
      return sendResponse(
        res,
        409,
        false,
        'Para subir de plan se paga el plan nuevo en el momento, desde el checkout.',
        { code: 'UPGRADE_REQUIRES_PAYMENT', plan: normalizedNewPlan },
      )
    }

    // Obtener cliente de MP
    let mpClient
    try {
      mpClient = createSubscriptionClient()
    } catch (mpError) {
      logger.error('Error obteniendo cliente MP:', mpError)
      return sendResponse(res, 503, false, 'Mercado Pago no está disponible')
    }

    const mpSubId = tenant.integrations?.subscriptionMercadoPago?.subscriptionId
    if (!mpSubId) {
      return sendResponse(res, 400, false, 'Suscripción de Mercado Pago no encontrada')
    }

    // Actualizar el precio en MP
    const newPriceArs = getPlanMonthlyPriceArs(normalizedNewPlan)
    try {
      await mpClient.update({
        id: mpSubId,
        body: {
          auto_recurring: {
            transaction_amount: newPriceArs,
            currency_id: 'ARS',
          },
        },
      })
    } catch (mpError) {
      logger.error('Error actualizando suscripción en MP:', mpError)
      return sendResponse(res, 503, false, 'Error actualizando en Mercado Pago')
    }

    if (esBaja || cancelaBaja) {
      const efectivaDesde = esBaja ? mpGuardada.nextBillingAt || null : null

      await Tenant.findByIdAndUpdate(
        tenant._id,
        esBaja
          ? {
              $set: {
                'integrations.subscriptionMercadoPago.pendingPlan': normalizedNewPlan,
                'integrations.subscriptionMercadoPago.pendingPlanEffectiveAt': efectivaDesde,
                // Cuándo y sobre qué suscripción: la baja la aplica un cobro posterior de
                // ESTA suscripción, no de otra que la reemplace.
                'integrations.subscriptionMercadoPago.pendingPlanRequestedAt': new Date(),
                'integrations.subscriptionMercadoPago.pendingPlanSubscriptionId': mpSubId,
                // La cuota baja ya: el próximo cobro sale al precio nuevo.
                'integrations.subscriptionMercadoPago.amountArs': newPriceArs,
                'integrations.subscriptionMercadoPago.updatedAt': new Date(),
              },
            }
          : {
              $set: {
                'integrations.subscriptionMercadoPago.amountArs': newPriceArs,
                'integrations.subscriptionMercadoPago.updatedAt': new Date(),
              },
              $unset: {
                'integrations.subscriptionMercadoPago.pendingPlan': '',
                'integrations.subscriptionMercadoPago.pendingPlanEffectiveAt': '',
                'integrations.subscriptionMercadoPago.pendingPlanRequestedAt': '',
                'integrations.subscriptionMercadoPago.pendingPlanSubscriptionId': '',
              },
            },
        { new: true },
      )

      logger.info(esBaja ? 'Baja de plan programada' : 'Baja de plan cancelada', {
        tenantId: tenant._id,
        plan: tenant.plan,
        pendingPlan: esBaja ? normalizedNewPlan : null,
        effectiveAt: efectivaDesde,
      })

      return sendResponse(
        res,
        200,
        true,
        esBaja ? 'Baja de plan programada para la próxima renovación' : 'Baja de plan cancelada',
        {
          plan: tenant.plan,
          status: tenant.subscriptionStatus,
          pendingPlan: esBaja ? normalizedNewPlan : null,
          effectiveAt: efectivaDesde,
        },
      )
    }
  } catch (error) {
    logger.error('Error cambiando plan:', error)
    sendResponse(res, 500, false, 'Error al cambiar plan')
  }
}

/**
 * POST /api/subscriptions/cancel
 * Cancelar suscripción actual
 */
export const cancelSubscription = async (req, res) => {
  const tenant = await loadTenantFromRequest(req)

  if (!tenant) {
    return sendResponse(res, 403, false, 'No autorizado')
  }

  try {
    if (tenant.subscriptionStatus === 'cancelled') {
      return sendResponse(res, 400, false, 'La suscripción ya fue cancelada')
    }

    if (tenant.subscriptionStatus === 'expired') {
      return sendResponse(res, 400, false, 'La suscripción ya expiró')
    }

    const mpSubId = tenant.integrations?.subscriptionMercadoPago?.subscriptionId
    if (!mpSubId) {
      return sendResponse(res, 400, false, 'No hay suscripción activa')
    }

    // Obtener cliente de MP
    let mpClient
    try {
      mpClient = createSubscriptionClient()
    } catch (mpError) {
      logger.error('Error obteniendo cliente MP:', mpError)
      return sendResponse(res, 503, false, 'Mercado Pago no está disponible')
    }

    // Cancelar en MP
    try {
      await mpClient.update({
        id: mpSubId,
        body: {
          status: 'cancelled',
        },
      })
    } catch (mpError) {
      logger.error('Error cancelando suscripción en MP:', mpError)
      return sendResponse(res, 503, false, 'Error cancelando en Mercado Pago')
    }

    // Actualizar tenant
    await Tenant.findByIdAndUpdate(
      tenant._id,
      {
        subscriptionStatus: 'cancelled',
        // El plan NO se toca al cancelar. Antes se bajaba a 'free', que ya no
        // existe: quien deja de pagar conserva el plan que tenía y lo pierde
        // por el estado, que es lo que getSubscriptionState mira. Guardar cuál
        // era además permite reactivarlo sin volver a elegirlo.
        'integrations.subscriptionMercadoPago.status': 'cancelled',
        'integrations.subscriptionMercadoPago.cancelledAt': new Date(),
      },
      { new: true },
    )

    logger.info('Suscripción cancelada', {
      tenantId: tenant._id,
      plan: tenant.plan,
    })

    // Enviar email de cancelación
    try {
      const payerEmail = tenant.integrations?.subscriptionMercadoPago?.payerEmail
      if (payerEmail) {
        await sendTemplateEmail({
          to: payerEmail,
          template: 'subscription-cancelled',
          data: {
            tenantName: tenant.name,
          },
        })
      }
    } catch (emailError) {
      logger.warn('Error enviando email de cancelación:', emailError)
    }

    return sendResponse(res, 200, true, 'Suscripción cancelada exitosamente', {
      status: 'cancelled',
      // Se devuelve el plan que el comercio conserva, no uno inventado: cancelar
      // ya no cambia de plan, cambia el estado.
      plan: tenant.plan,
    })
  } catch (error) {
    logger.error('Error cancelando suscripción:', error)
    sendResponse(res, 500, false, 'Error al cancelar suscripción')
  }
}

// Un comercio cobra una vez por mes: 24 son dos años de historial. Se recorta
// acá y NO se manda como `limit`: /authorized_payments/search lo rechaza con
// 400 "Invalid value for limit" (medido en producción el 01/11/2026), y el
// historial entero salía como "Error obteniendo facturación".
const INVOICE_HISTORY_LIMIT = 24

// Sin `limit`, cada página trae 20 cobros (paging.limit en la referencia de
// Mercado Pago) y no se sabe en qué orden vienen: para tener seguro los 24
// más recientes hay que leer todas. Cinco páginas son 100 cobros, ocho años.
const INVOICE_MAX_PAGES = 5

/**
 * GET /api/subscriptions/invoices
 * Obtener historial de pagos/facturas
 */
export const getSubscriptionInvoices = async (req, res) => {
  const tenant = await loadTenantFromRequest(req)

  if (!tenant) {
    return sendResponse(res, 403, false, 'No autorizado')
  }

  try {
    const mpSubId = tenant.integrations?.subscriptionMercadoPago?.subscriptionId
    if (!mpSubId) {
      return sendResponse(res, 200, true, 'Sin facturas', {
        invoices: [],
      })
    }

    let invoiceClient
    try {
      invoiceClient = createSubscriptionInvoiceClient()
    } catch (mpError) {
      logger.error('Error obteniendo cliente MP:', mpError)
      return sendResponse(res, 503, false, 'Mercado Pago no está disponible')
    }

    // Los cobros NO vienen adentro de la suscripción: se leía `invoice_list`
    // de GET /preapproval, que no existe, y el historial salía vacío para
    // todos. Viven en /authorized_payments/search (ver
    // createSubscriptionInvoiceClient).
    const results = []
    try {
      const first = await invoiceClient.search({ options: { preapproval_id: mpSubId } })
      results.push(...(Array.isArray(first?.results) ? first.results : []))

      const total = Number(first?.paging?.total) || 0
      for (let page = 1; page < INVOICE_MAX_PAGES && results.length < total; page += 1) {
        // Una página siguiente que falla no tira el historial: se muestra lo
        // que ya llegó, que siempre incluye la primera.
        try {
          const next = await invoiceClient.search({
            options: { preapproval_id: mpSubId, offset: results.length },
          })
          const rows = Array.isArray(next?.results) ? next.results : []
          if (!rows.length) break
          results.push(...rows)
        } catch (pageError) {
          logger.warn('No se pudo leer otra página de cobros de la suscripción', {
            error: pageError?.message,
            status: pageError?.status,
            offset: results.length,
          })
          break
        }
      }
    } catch (mpError) {
      logger.error('Error obteniendo cobros de la suscripción en MP:', {
        error: mpError?.message,
        status: mpError?.status,
      })
      return sendResponse(res, 503, false, 'Error obteniendo facturación')
    }

    const invoices = results
      // Si la búsqueda ignorara el filtro, la respuesta traería cobros de
      // otras suscripciones de la plataforma: los de otros comercios.
      .filter(invoice => String(invoice?.preapproval_id || '') === String(mpSubId))
      .map(mapSubscriptionInvoice)
      .sort((a, b) => (b.date?.getTime() || 0) - (a.date?.getTime() || 0))
      .slice(0, INVOICE_HISTORY_LIMIT)

    return sendResponse(res, 200, true, 'Facturas obtenidas', {
      invoices,
      subscriptionId: mpSubId,
    })
  } catch (error) {
    logger.error('Error obteniendo facturas:', error)
    sendResponse(res, 500, false, 'Error al obtener facturas')
  }
}

export default {
  getSubscriptionConfig,
  processSubscriptionPayment,
  getCurrentSubscription,
  changeSubscriptionPlan,
  cancelSubscription,
  getSubscriptionInvoices,
}
