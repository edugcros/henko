// 📁 src/controller/platformCtrl.js
//
// Reportes de plataforma — cruzan todos los comercios, protegidos por
// requirePlatformOwner (ver middlewares/platformOwnerMiddleware.js), no por
// el aislamiento por tenant que usa el resto del panel admin.

import expressAsyncHandler from 'express-async-handler'
import mongoose from 'mongoose'
import Tenant from '../models/tenantModel.js'
import User from '../models/userModel.js'
import { allowlist as platformOwnerEmails } from '../middlewares/platformOwnerMiddleware.js'
import logger from '../../config/logger.js'
import { sendTemplateEmail } from '../services/emailService.js'
import {
  applyPlanPriceToSubscribers,
  dropStaleAnnouncements,
  getSubscriptionPriceStatus,
} from '../services/subscriptionPaymentService.js'
import {
  FIXED_COST_LINES,
  getPlatformFixedCosts,
  getPlatformMarginReport,
} from '../services/platform/platformMarginService.js'
import {
  getPlatformSpendSnapshot,
  getTenantSpendDetail,
} from '../services/ai/aiSpendReportService.js'
import { isValidPeriod, getCurrentPeriod } from '../services/ai/aiPeriod.js'
import {
  setPlatformAiOverride,
  getLatestPlatformAiSetting,
  getPlatformAiSettingHistory,
  setTenantAiPolicy,
  PLATFORM_AI_SETTINGS,
} from '../services/ai/platformAiSettingService.js'
import {
  AI_PLANS,
  getCreditsFxRate,
  getPlanCatalog,
  isPlatformAiDisabled,
  normalizePlan,
  getUsdToArsQuote,
  getPlanMonthlyPriceArs,
  getPlanPriceFloorArs,
  getRevenueAssumptionsAt,
  REVENUE_ASSUMPTIONS,
} from '../services/ai/aiPlanPolicy.js'

// Qué plan se puede cotizar: los dos del catálogo, porque los dos se pagan.
// El mapa se mantiene igual —y no se deriva de AI_PLANS— porque cada plan
// necesita su propia clave de ajuste, y agregar un plan sin decidir dónde se
// guarda su precio tiene que ser un error visible, no un precio que se pierde.
const PLANES_CON_PRECIO = Object.freeze({
  starter: PLATFORM_AI_SETTINGS.PLAN_PRICE_STARTER,
  pro: PLATFORM_AI_SETTINGS.PLAN_PRICE_PRO,
})

// El motivo de un cambio queda en el historial para quien lo lea dentro de
// unos meses. Con "d", "sx" o "bhkh" —que es lo que había en el de precios— no
// explica nada. Diez caracteres no garantizan un buen motivo, pero alcanzan
// para una frase corta: "dólar del BNA", "sube el costo de Google".
const MOTIVO_MINIMO = 10

const motivoCorto = motivo => motivo.length < MOTIVO_MINIMO

const pedirMotivo = pedido => `${pedido}, en al menos ${MOTIVO_MINIMO} caracteres.`

// Una baja de más de la mitad se confirma: es lo que deja un cero de menos.
const BAJA_QUE_SE_CONFIRMA = 0.5

const pesos = valor => `$ ${Math.round(valor).toLocaleString('es-AR')}`

// El piso de cada plan, para que el panel avise antes de guardar. Solo viaja en
// las respuestas del dueño: es la economía del plan, no algo para el checkout.
const pisosDePrecio = () =>
  Object.fromEntries(Object.keys(PLANES_CON_PRECIO).map(plan => [plan, getPlanPriceFloorArs(plan)]))

export const getMarginReport = expressAsyncHandler(async (req, res) => {
  const period = String(req.query.period || '').trim() || undefined
  const report = await getPlatformMarginReport(period)

  return res.status(200).json({ success: true, data: report })
})

/**
 * GET /api/platform/ai-spend
 *
 * El gasto de IA del mes contra el techo, con el desglose de qué lo consume.
 * Hasta acá el ledger se escribía y solo lo leía el aviso de presupuesto, que
 * termina en una línea de log: la información existía y no había forma de
 * mirarla sin entrar a la base.
 */
export const getAiSpendReport = expressAsyncHandler(async (req, res) => {
  const requested = String(req.query.period || '').trim()

  // Un período inválido se rechaza en vez de caer al mes actual en silencio:
  // devolver septiembre a quien pidió '2026-13' es contestar otra pregunta.
  if (requested && !isValidPeriod(requested)) {
    return res.status(400).json({
      success: false,
      message: 'Período inválido. Se espera el formato YYYY-MM.',
    })
  }

  const report = await getPlatformSpendSnapshot(requested || undefined)

  return res.status(200).json({ success: true, data: report })
})

/**
 * GET /api/platform/ai-spend/tenant/:tenantId
 *
 * UN comercio, día por día, contra el mes anterior y repartido por función.
 *
 * POR QUÉ NO VIENE EN EL REPORTE GENERAL
 *
 * Porque es una serie de treinta y un valores POR COMERCIO, y el reporte
 * general se abre para mirar el total. Con cientos de comercios, meterla
 * adentro convertiría cada apertura de la pantalla en una descarga enorme para
 * contestar una pregunta que se hace sobre uno solo. Se pide cuando se abre la
 * ficha del comercio y no antes.
 *
 * QUÉ CONTESTA QUE LA TABLA NO
 *
 * La tabla dice que un comercio triplicó. Esto dice CUÁNDO —de a poco, que es
 * un negocio que crece, o en un día, que es un bug o un abuso— y EN QUÉ, que
 * es lo que decide qué palanca se toca.
 */
export const getTenantAiSpendDetail = expressAsyncHandler(async (req, res) => {
  const { tenantId } = req.params
  const requested = String(req.query.period || '').trim()

  if (!mongoose.Types.ObjectId.isValid(String(tenantId || '').trim())) {
    return res.status(400).json({ success: false, message: 'Comercio inválido.' })
  }

  // Mismo criterio que el reporte general: un período inválido se rechaza en
  // vez de caer al mes actual en silencio.
  if (requested && !isValidPeriod(requested)) {
    return res.status(400).json({
      success: false,
      message: 'Período inválido. Se espera el formato YYYY-MM.',
    })
  }

  const detail = await getTenantSpendDetail(
    String(tenantId).trim(),
    requested || getCurrentPeriod(),
  )

  // El servicio devuelve null solo si el id no es válido, y eso ya se filtró
  // arriba. Un comercio borrado NO es null: tiene filas en el libro y esa plata
  // se pagó, así que su detalle existe igual y viene marcado.
  if (!detail) {
    return res.status(400).json({ success: false, message: 'Comercio inválido.' })
  }

  return res.status(200).json({ success: true, data: detail })
})

/**
 * Los tres frenos, con la misma maniobra.
 *
 * POR QUE LOS TRES Y NO SOLO EL DE TOKENS
 *
 * El modelo (PLATFORM_AI_SETTINGS) y el servicio (setPlatformAiOverride) ya
 * soportaban los tres desde siempre. Lo que faltaba era ESTE endpoint: leia
 * solo `tokens` y escribia solo MONTHLY_TOKEN_BUDGET, asi que el techo en
 * PLATA y el reparto por comercio solo se podian tocar por variable de entorno
 * en Render — sin motivo, sin historial y sin que quedara registrado quien lo
 * cambio.
 *
 * Y el de plata es el que importa: entre gemini-3.6-flash y 3.1-flash-lite hay
 * 5x de tarifa, asi que el mismo tope de tokens puede costar veinte dolares o
 * cien segun que modelo este respondiendo, y eso lo decide la cadena de
 * respaldo y no nosotros.
 *
 * CADA CAMPO ES OPCIONAL, Y `null` QUITA EL OVERRIDE
 *
 * Mandar solo `usd` mueve solo ese. `usd: null` quita el maximo y deja mandar al
 * freno automatico: sin eso, poner un valor aca seria irreversible sin un
 * deploy, que es exactamente lo que este endpoint vino a evitar.
 *
 * CERO NO ES UN FRENO
 *
 * Se rechaza: UNLIMITED vale 0, asi que un freno en cero no apaga la IA, deja a la
 * plataforma sin limite. Para apagarla esta updateAiSwitch.
 */
export const updateAiBudget = expressAsyncHandler(async (req, res) => {
  const { tokens, usd, perTenantShare, reason } = req.body || {}

  // Se pide el motivo y no se acepta vacio: dentro de tres meses el numero solo
  // no explica por que alguien duplico el techo un martes a las 3 de la manana,
  // y quien lo mire va a ser otra persona, o vos sin el contexto de hoy.
  const cleanReason = String(reason || '').trim()

  if (motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá por qué se cambia el techo'),
    })
  }

  /**
   * Cada freno con su validacion, porque miden cosas distintas.
   *
   * El reparto es una FRACCION y se acota entre 1% y 100%: en cero deja a
   * todos los comercios sin nada, y arriba de uno permite que uno solo se
   * lleve mas que el techo entero. Los dos techos son cantidades y tienen que
   * ser mayores a cero despues de normalizarlos: 0,4 tokens tambien seria cero.
   */
  const CAMPOS = [
    {
      valor: tokens,
      setting: PLATFORM_AI_SETTINGS.MONTHLY_TOKEN_BUDGET,
      normalizar: v => Math.floor(v),
      valido: v => Number.isFinite(v) && v > 0,
      error:
        'El freno en tokens tiene que ser mayor a cero. Para no poner un máximo, dejalo vacío. Para apagar la IA, usá el interruptor.',
    },
    {
      valor: usd,
      setting: PLATFORM_AI_SETTINGS.MONTHLY_USD_BUDGET,
      normalizar: v => Math.round(v * 100) / 100,
      valido: v => Number.isFinite(v) && v > 0,
      error:
        'El freno en dólares tiene que ser mayor a cero. Para no poner un máximo, dejalo vacío. Para apagar la IA, usá el interruptor.',
    },
    {
      valor: perTenantShare,
      setting: PLATFORM_AI_SETTINGS.PER_TENANT_SHARE,
      normalizar: v => Math.round(v * 10000) / 10000,
      valido: v => Number.isFinite(v) && v >= 0.01 && v <= 1,
      error:
        'El reparto por comercio debe estar entre 0.01 y 1, o null para volver a la variable de entorno.',
    },
  ]

  const cambios = CAMPOS.filter(campo => campo.valor !== undefined)

  if (cambios.length === 0) {
    return res.status(400).json({
      success: false,
      message: 'No se indicó ningún freno para cambiar.',
    })
  }

  for (const campo of cambios) {
    if (campo.valor === null) continue

    if (!campo.valido(campo.normalizar(Number(campo.valor)))) {
      return res.status(400).json({ success: false, message: campo.error })
    }
  }

  // Solo lo que de verdad cambia. «Usar el freno automático» manda los tres
  // frenos vacíos, y uno que ya estaba vacío dejaba en el historial una fila
  // de «variable de entorno → variable de entorno» que no dice nada. Se compara
  // contra la base y no contra la memoria, igual que el previousValue.
  const nuevos = await Promise.all(
    cambios.map(async campo => {
      const value = campo.valor === null ? null : campo.normalizar(Number(campo.valor))
      const vigente = (await getLatestPlatformAiSetting(campo.setting))?.value ?? null

      return value === vigente ? null : { setting: campo.setting, value }
    }),
  ).then(filas => filas.filter(Boolean))

  if (nuevos.length === 0) {
    return res.status(400).json({
      success: false,
      message: 'Los frenos ya tienen esos valores: no hay nada que cambiar.',
    })
  }

  // Se validan TODOS antes de escribir NINGUNO: un pedido con dos frenos donde
  // el segundo es invalido no puede dejar el primero aplicado y el otro no,
  // porque quien lo mando se entera del error y asume que no paso nada.
  for (const { setting, value } of nuevos) {
    await setPlatformAiOverride({
      setting,
      value,
      changedByEmail: req.user?.email,
      changedByUserId: req.user?._id || null,
      reason: cleanReason.slice(0, 500),
    })
  }

  // Se devuelve el reporte entero y no un ok: la pantalla tiene que mostrar el
  // efecto del cambio —el porcentaje nuevo, el corte levantado— sin una segunda
  // vuelta que pueda fallar y dejarla mostrando lo viejo.
  const report = await getPlatformSpendSnapshot()

  return res.status(200).json({ success: true, data: report })
})

/**
 * Apaga o prende la IA de toda la plataforma.
 *
 * Corta también a quien usa su propia clave: es la palanca para cuando algo anda mal,
 * no para ahorrar. En otra instancia tarda hasta 30 segundos, lo que dura su caché de
 * ajustes. Lo que ya estaba en curso termina.
 */
export const updateAiSwitch = expressAsyncHandler(async (req, res) => {
  const { disabled, reason } = req.body || {}
  const cleanReason = String(reason || '').trim()

  if (typeof disabled !== 'boolean') {
    return res.status(400).json({
      success: false,
      message: 'Indicá si la IA se apaga o se prende.',
    })
  }

  if (motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá por qué se apaga o se prende la IA'),
    })
  }

  // Un doble clic no deja dos filas en el historial.
  if (disabled !== isPlatformAiDisabled()) {
    await setPlatformAiOverride({
      setting: PLATFORM_AI_SETTINGS.AI_DISABLED,
      value: disabled ? 1 : null,
      changedByEmail: req.user?.email,
      changedByUserId: req.user?._id || null,
      reason: cleanReason.slice(0, 500),
    })

    logger.warn(`[PLATAFORMA] IA ${disabled ? 'APAGADA' : 'prendida'} para todos los comercios`, {
      changedByEmail: req.user?.email,
      reason: cleanReason.slice(0, 500),
    })
  }

  const report = await getPlatformSpendSnapshot()

  return res.status(200).json({ success: true, data: report })
})

/**
 * PUT /api/platform/ai-spend/tenant/:tenantId
 *
 * Acota o apaga la IA de UN comercio.
 *
 * QUÉ FALTABA
 *
 * Hasta acá las tres palancas eran globales: los dos techos y el reparto. Si un
 * comercio se desbocaba, la única maniobra disponible era bajarle el reparto A
 * TODOS —castigar a los diez porque uno se desbocó— o bajar el techo global, que
 * es lo mismo con otro nombre. Y el autolímite que existe en el panel del
 * comercio lo pone EL COMERCIO: puede volver a subirlo cuando quiera, así que
 * no es un control de la plataforma.
 *
 * DOS COSAS DISTINTAS, EL MISMO ENDPOINT
 *
 * `share` ACOTA: el comercio sigue trabajando con una parte de su plan. `suspended`
 * APAGA. Van juntas porque son la misma decisión sobre el mismo comercio y
 * quien la toma elige cuál de las dos: separarlas en dos endpoints obligaría a
 * dos viajes para "bajale el tope y si sigue, apagalo".
 *
 * Cada campo es opcional y se distingue ausente de null, igual que en los
 * techos: `share: null` le devuelve el plan entero, no mandarlo lo deja como está.
 */
export const updateTenantAiPolicy = expressAsyncHandler(async (req, res) => {
  const { tenantId } = req.params
  const { share, usdCap, suspended, suspendedReason, reason } = req.body || {}

  if (!mongoose.Types.ObjectId.isValid(String(tenantId || '').trim())) {
    return res.status(400).json({
      success: false,
      message: 'Comercio inválido.',
    })
  }

  // Mismo criterio que el techo: el motivo no es opcional. Apagarle la IA a un
  // comercio es la decisión más cara de esta pantalla y la que más se va a
  // tener que explicar.
  const cleanReason = String(reason || '').trim()

  if (motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá por qué se cambia la política de este comercio'),
    })
  }

  if (share === undefined && usdCap === undefined && suspended === undefined) {
    return res.status(400).json({
      success: false,
      message: 'No se indicó ningún cambio.',
    })
  }

  // Se valida ANTES de escribir, igual que los techos: un pedido con el
  // interruptor válido y la fracción inválida no puede dejar aplicada la mitad,
  // porque quien lo mandó ve el error y asume que no pasó nada.
  if (share !== undefined && share !== null) {
    const numero = Number(share)

    if (!Number.isFinite(numero) || numero < 0.01 || numero > 1) {
      return res.status(400).json({
        success: false,
        message: 'El cupo del comercio debe estar entre el 1% y el 100% de su plan.',
      })
    }
  }

  // El techo en PLATA de este comercio, en dolares del mes.
  //
  // Se valida aparte del share porque son cosas distintas: el share baja todo en
  // proporcion y tiene piso de 1%, asi que no puede expresar "este
  // comercio no me puede costar mas de veinte dolares". El cero se rechaza en
  // lugar de guardarse: dejaria al comercio sin IA, y para eso esta el
  // interruptor, que lo dice con esas palabras y se ve en la pantalla.
  if (usdCap !== undefined && usdCap !== null) {
    const numero = Number(usdCap)

    if (!Number.isFinite(numero) || numero <= 0) {
      return res.status(400).json({
        success: false,
        message:
          'El techo en dolares del comercio debe ser mayor a cero, o null para usar su fraccion.',
      })
    }
  }

  await setTenantAiPolicy({
    tenantId: String(tenantId).trim(),
    usdCap:
      usdCap === undefined
        ? undefined
        : usdCap === null
          ? null
          : Math.round(Number(usdCap) * 10000) / 10000,
    share:
      share === undefined
        ? undefined
        : share === null
          ? null
          : Math.round(Number(share) * 10000) / 10000,
    suspended: suspended === undefined ? undefined : Boolean(suspended),
    suspendedReason: String(suspendedReason || '')
      .trim()
      .slice(0, 300),
    changedByEmail: req.user?.email,
    reason: cleanReason.slice(0, 500),
  })

  // El reporte entero, igual que al mover un techo: la tabla tiene que mostrar
  // el efecto —el comercio apagado, el tope nuevo— sin una segunda vuelta que
  // pueda fallar y dejarla mostrando lo viejo.
  const report = await getPlatformSpendSnapshot()

  return res.status(200).json({ success: true, data: report })
})

/**
 * GET /api/platform/plan-prices
 *
 * Los precios vigentes y de dónde sale cada uno. El historial viene con ellos:
 * un precio sin su historia es un número, y lo que hace falta para decidir el
 * próximo es ver el anterior y por qué se cambió.
 */
export const getPlanPrices = expressAsyncHandler(async (req, res) => {
  const [plans, history, subscriptions] = await Promise.all([
    Promise.resolve(getPlanCatalog()),
    // Solo el historial de precios: el mismo registro guarda también los
    // cambios del techo de IA, que en esta pantalla son ruido.
    getPlatformAiSettingHistory(30, { settings: Object.values(PLANES_CON_PRECIO) }),
    getSubscriptionPriceStatus({ Tenant }),
  ])

  return res.status(200).json({
    success: true,
    data: {
      currency: 'ARS',
      plans,
      history,
      // Cuántos suscriptos de cada plan pagan una cuota distinta del precio de
      // hoy: es lo que dice a cuántos afecta aplicar el precio nuevo.
      subscriptions,
      priceFloors: pisosDePrecio(),
    },
  })
})

/**
 * PUT /api/platform/plan-prices
 *
 * Cambia el precio de un plan, en pesos. `priceArs: null` quita el override y
 * devuelve el mando a la variable de entorno o al default.
 */
export const updatePlanPrice = expressAsyncHandler(async (req, res) => {
  const { plan, priceArs, reason } = req.body || {}

  // Se valida el valor CRUDO, no el normalizado. normalizePlan cae al plan más
  // chico ante cualquier cosa, así que validar después de normalizar aceptaría
  // "gratis", "" o un typo y le pondría el precio al starter sin que nadie se
  // entere. La guarda de abajo dejó de ser alcanzable el día que el catálogo
  // quedó en dos planes y ambos tienen clave de precio.
  const rawPlan = String(plan || '')
    .trim()
    .toLowerCase()

  if (!AI_PLANS.includes(rawPlan)) {
    return res.status(400).json({
      success: false,
      message: `Plan inválido. Los planes con precio son: ${AI_PLANS.join(', ')}.`,
    })
  }

  const normalizedPlan = normalizePlan(rawPlan)
  const setting = PLANES_CON_PRECIO[normalizedPlan]

  if (!setting) {
    return res.status(400).json({
      success: false,
      message: `El plan ${normalizedPlan} no tiene dónde guardar su precio.`,
    })
  }

  const isRemoval = priceArs === null
  const value = isRemoval ? null : Number(priceArs)

  // Se admite el cero: un plan puede volverse gratis, y eso es una decisión
  // válida que hay que poder tomar desde acá.
  if (!isRemoval && (!Number.isFinite(value) || value < 0)) {
    return res.status(400).json({
      success: false,
      message:
        'El precio debe ser un número de pesos no negativo, o null para volver al valor por defecto.',
    })
  }

  // Mismo criterio que el techo de gasto: dentro de tres meses el número solo
  // no explica por qué alguien subió el starter un 30%.
  const cleanReason = String(reason || '').trim()

  if (motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá por qué se cambia el precio'),
    })
  }

  // Un precio que hace perder plata, o uno con un cero de menos, no se guarda de
  // una: se pide confirmarlo. En el historial hubo planes en $1, $15 y $500, y
  // con «Avisar el aumento» un error de tipeo se le cobra a todos.
  //
  // El cero queda afuera: deja el plan sin poder contratarse y no le cobra nada
  // a nadie. Quitar el precio (null) tampoco cobra.
  if (!isRemoval && value > 0 && req.body?.confirmLowPrice !== true) {
    const precio = Math.round(value)
    const piso = getPlanPriceFloorArs(normalizedPlan)
    const actual = Number(getPlanMonthlyPriceArs(normalizedPlan)) || null
    const bajoElPiso = piso !== null && precio < piso
    const bajaFuerte = actual !== null && precio < actual * (1 - BAJA_QUE_SE_CONFIRMA)

    if (bajoElPiso || bajaFuerte) {
      return res.status(409).json({
        success: false,
        code: 'PLAN_PRICE_NEEDS_CONFIRMATION',
        message: [
          bajoElPiso &&
            `Con ${pesos(precio)} el plan no alcanza para pagar su bolsa de créditos: después de IVA, comisión e impuestos de Google, el mínimo es ${pesos(piso)} por mes.`,
          bajaFuerte &&
            `Es menos de la mitad del precio de hoy (${pesos(actual)}): revisá que no falte un cero.`,
          'Si es lo que querés, confirmalo.',
        ]
          .filter(Boolean)
          .join(' '),
        floorArs: piso,
        currentPriceArs: actual,
      })
    }
  }

  await setPlatformAiOverride({
    setting,
    value: isRemoval ? null : Math.round(value),
    changedByEmail: req.user?.email,
    changedByUserId: req.user?._id || null,
    reason: cleanReason.slice(0, 500),
    // Con el dólar de hoy se fijan los créditos de este precio (getPlanCredits).
    usdArs: isRemoval ? null : await getCreditsFxRate(),
  })

  await dropStaleAnnouncements({ Tenant, plan: normalizedPlan })

  const [history, subscriptions] = await Promise.all([
    getPlatformAiSettingHistory(30, { settings: Object.values(PLANES_CON_PRECIO) }),
    getSubscriptionPriceStatus({ Tenant }),
  ])

  return res.status(200).json({
    success: true,
    data: {
      currency: 'ARS',
      plans: getPlanCatalog(),
      history,
      subscriptions,
      priceFloors: pisosDePrecio(),
    },
  })
})

/**
 * POST /api/platform/plan-prices/apply
 *
 * Les avisa el precio nuevo a una tanda de suscriptos del plan: un aumento lo pagan
 * en su renovación, con 15 días de aviso; una baja rige desde el próximo cobro. Cambia
 * lo que se le cobra a comercios que ya pagan, así que solo corre cuando el dueño lo
 * pide, con el precio que vio: si el precio cambió en el medio, se rechaza.
 *
 * Devuelve cuántos faltan. El panel repite la llamada hasta que no quede
 * ninguno: con miles de comercios, una sola no terminaría antes del timeout.
 */
export const applyPlanPrice = expressAsyncHandler(async (req, res) => {
  const { plan, priceArs, retryFailed } = req.body || {}

  try {
    const result = await applyPlanPriceToSubscribers({
      Tenant,
      plan,
      expectedPriceArs: priceArs,
      retryFailed: retryFailed === true,
      notify: sendTemplateEmail,
      changedByEmail: req.user?.email || null,
    })

    return res.status(200).json({ success: true, data: result })
  } catch (error) {
    if (error.expose && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message })
    }
    throw error
  }
})

/**
 * Cuántos días hace que alguien tocó el tipo de cambio, y de dónde sale.
 *
 * El número solo no alcanza: un 1530 puesto hoy y un 1530 que quedó de hace
 * tres meses se leen igual en la pantalla y significan cosas opuestas. Lo
 * segundo es el margen de todos los comercios mal medido, y siempre para el
 * mismo lado: el peso se devalúa, el costo real en pesos sube, y el margen se
 * sigue informando como si no hubiera pasado nada.
 */
const estadoDelTipoDeCambio = async () => {
  // El estado del panel debe informar la MISMA cotización que usan el reporte
  // de margen y el snapshot de presupuesto: override, entorno y BCRA REF.
  const quote = await getUsdToArsQuote()
  const rate = Number(quote?.rate)
  const isPanel = ['platform_setting', 'platform_setting_cache'].includes(quote?.source)
  const source =
    isPanel
      ? 'panel'
      : quote?.source === 'environment'
        ? 'env'
        : quote?.source === 'bcra_api'
          ? 'bcra'
          : 'fallback'
  const capturedAt = isPanel ? quote.capturedAt : null
  const ageMs = capturedAt ? Date.now() - new Date(capturedAt).getTime() : null

  return {
    rate,
    source,
    updatedAt: capturedAt,
    updatedByEmail: isPanel ? quote.changedBy || null : null,
    ageDays: ageMs === null ? null : Math.floor(ageMs / (24 * 60 * 60 * 1000)),
    quoteSource: quote.source || null,
    sourceUrl: quote.sourceUrl || null,
    rateType: quote.rateType || null,
    effectiveDate: quote.effectiveDate || null,
    verified: Boolean(quote.verified),
  }
}

/**
 * GET /api/platform/usd-rate
 */
export const getUsdRate = expressAsyncHandler(async (_req, res) => {
  const estado = await estadoDelTipoDeCambio()

  const history = await getPlatformAiSettingHistory(30, {
    settings: [PLATFORM_AI_SETTINGS.USD_ARS_RATE],
  }).catch(() => [])

  return res.status(200).json({
    success: true,
    data: {
      ...estado,
      history,
    },
  })
})

/**
 * PUT /api/platform/usd-rate
 *
 * Carga a mano los pesos por dólar. `rate: null` devuelve el mando a la
 * variable de entorno.
 */
export const updateUsdRate = expressAsyncHandler(async (req, res) => {
  const { rate, reason } = req.body || {}

  const isRemoval = rate === null
  const value = isRemoval ? null : Number(rate)

  // Acá el cero NO se admite, a diferencia del precio de un plan: un plan puede
  // ser gratis, pero un dólar a cero convertiría cualquier costo en cero pesos
  // y haría que todos los comercios parezcan rentables.
  if (!isRemoval && (!Number.isFinite(value) || value <= 0)) {
    return res.status(400).json({
      success: false,
      message:
        'El tipo de cambio debe ser un número de pesos mayor a cero, o null para volver al valor por defecto.',
    })
  }

  const cleanReason = String(reason || '').trim()

  if (motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá de dónde sacaste el valor del dólar'),
    })
  }

  await setPlatformAiOverride({
    setting: PLATFORM_AI_SETTINGS.USD_ARS_RATE,
    value: isRemoval ? null : Math.round(value),
    changedByEmail: req.user?.email,
    changedByUserId: req.user?._id || null,
    reason: cleanReason.slice(0, 500),
  })

  const estado = await estadoDelTipoDeCambio()
  const history = await getPlatformAiSettingHistory(30, {
    settings: [PLATFORM_AI_SETTINGS.USD_ARS_RATE],
  }).catch(() => [])

  return res.status(200).json({
    success: true,
    data: {
      ...estado,
      history,
    },
  })
})

// Un tope de cordura y no un límite del negocio: un fijo de un millón de dólares
// por mes es un error de tipeo, y aceptarlo pondría el margen en rojo para siempre.
const FIJO_MAXIMO_USD = 100_000

/**
 * PUT /api/platform/fixed-costs
 *
 * Carga lo que Henkart paga por mes por un servicio fijo —servidor, base de
 * datos, imágenes—, en dólares. `usd: null` lo vacía; cuando quedan todos
 * vacíos, el margen vuelve a las variables de entorno.
 *
 * A diferencia del dólar, acá el cero SÍ vale: es lo que se carga mientras un
 * servicio está en el plan gratis, y es distinto de «sin cargar».
 */
export const updateFixedCost = expressAsyncHandler(async (req, res) => {
  const { line, usd, reason } = req.body || {}

  const linea = FIXED_COST_LINES.find(item => item.key === line)

  if (!linea) {
    return res.status(400).json({
      success: false,
      message: `Servicio desconocido. Se espera uno de: ${FIXED_COST_LINES.map(item => item.key).join(', ')}.`,
    })
  }

  const isRemoval = usd === null
  const value = isRemoval ? null : Number(usd)

  if (
    !isRemoval &&
    (usd === '' || !Number.isFinite(value) || value < 0 || value > FIJO_MAXIMO_USD)
  ) {
    return res.status(400).json({
      success: false,
      message: `El costo debe ser un monto en dólares entre 0 y ${FIJO_MAXIMO_USD.toLocaleString('es-AR')}, o null para dejarlo sin cargar.`,
    })
  }

  const cleanReason = String(reason || '').trim()

  if (motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá de dónde sale el monto'),
    })
  }

  await setPlatformAiOverride({
    setting: linea.setting,
    // Al centavo: las facturas de estos servicios vienen con centavos.
    value: isRemoval ? null : Math.round(value * 100) / 100,
    changedByEmail: req.user?.email,
    changedByUserId: req.user?._id || null,
    reason: cleanReason.slice(0, 500),
  })

  return res.status(200).json({ success: true, data: await getPlatformFixedCosts() })
})

// Un tope de cordura y no un límite del negocio: ningún IVA, comisión o impuesto de la
// tarjeta llega a la mitad, y uno más alto es un error de tipeo (21 en lugar de 0,21).
const SUPUESTO_MAXIMO = 0.5

/**
 * PUT /api/platform/revenue-assumptions
 *
 * Carga uno de los supuestos con los que un cobro se vuelve neto: el IVA incluido en el
 * precio de los planes, la comisión de Mercado Pago o los impuestos de la factura de
 * Google. `rate` va como proporción (0,21 = 21%); `null` lo vacía y vuelve a mandar la
 * variable de entorno.
 *
 * Acá el cero SÍ vale: un monotributista no paga IVA, y es distinto de «sin cargar».
 *
 * No solo mueve el margen: el tope de IA de cada plan sale del neto, así que se aplica
 * al medidor en el acto (ver REVENUE_ASSUMPTIONS).
 */
export const updateRevenueAssumption = expressAsyncHandler(async (req, res) => {
  const { key, rate, reason } = req.body || {}

  const supuesto = REVENUE_ASSUMPTIONS.find(item => item.key === key)

  if (!supuesto) {
    return res.status(400).json({
      success: false,
      message: `Supuesto desconocido. Se espera uno de: ${REVENUE_ASSUMPTIONS.map(item => item.key).join(', ')}.`,
    })
  }

  const isRemoval = rate === null
  const value = isRemoval ? null : Number(rate)

  if (
    !isRemoval &&
    (rate === '' || !Number.isFinite(value) || value < 0 || value > SUPUESTO_MAXIMO)
  ) {
    return res.status(400).json({
      success: false,
      message: `El porcentaje debe estar entre 0 y ${SUPUESTO_MAXIMO * 100}%, o null para volver al valor de Render.`,
    })
  }

  const cleanReason = String(reason || '').trim()

  if (motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá por qué cambia'),
    })
  }

  await setPlatformAiOverride({
    setting: supuesto.setting,
    // A la centésima de punto: 0,2100 y no 0,21000000004 por la división del panel.
    value: isRemoval ? null : Math.round(value * 10_000) / 10_000,
    changedByEmail: req.user?.email,
    changedByUserId: req.user?._id || null,
    reason: cleanReason.slice(0, 500),
  })

  const { lines } = await getRevenueAssumptionsAt(new Date())
  return res.status(200).json({ success: true, data: lines })
})

/**
 * PUT /api/platform/tenant/:tenantId/status
 *
 * Suspende o reactiva un comercio entero.
 *
 * QUÉ HACE Y QUÉ NO HACE
 *
 * Mueve `status` entre 'active' y 'suspended'. No borra NADA: los productos,
 * las órdenes, los clientes y el historial de facturación quedan intactos.
 *
 * El corte ya estaba implementado y no hace falta nada más: tenantMiddleware
 * resuelve únicamente comercios con status 'active', así que un suspendido deja
 * de responder tanto en su tienda como en su panel. Esto solo mueve la perilla.
 *
 * POR QUÉ SUSPENDER Y NO BORRAR
 *
 * El caso que motiva esta pantalla es un comercio que cuesta más de lo que
 * paga, y para eso frenarlo alcanza. Borrarlo sería irreversible justo con los
 * datos que harían falta si después discute un cobro o reclama. El enum del
 * modelo ya tiene 'deleted' para el día que haya un pedido concreto de baja de
 * datos; eso es otra operación y merece su propia confirmación.
 */
/**
 * Si el comercio aloja una cuenta de dueño de la plataforma.
 *
 * POR QUÉ NO SE PUEDE APAGAR
 *
 * La cuenta del dueño vive en un comercio como cualquier otra: el panel de
 * plataforma pide sesión de admin en un comercio activo, además del email en
 * PLATFORM_OWNER_EMAILS. Suspender o dar de baja ese comercio deja al dueño
 * afuera de la única pantalla desde la que se podría deshacer.
 *
 * Pasó el 09/12/2026: se dio de baja Henkart —el comercio de la plataforma, que
 * no vende— y el login respondió «sin comercio resoluble» hasta que se corrigió
 * el estado a mano en la base.
 *
 * Cuenta el comercio de quien opera y el de cualquier otro dueño: apagar el de
 * otro dueño también lo deja afuera.
 */
const alojaAlDuenoDeLaPlataforma = async (tenantId, req) => {
  if (req.user?.tenantId && String(req.user.tenantId) === String(tenantId)) return true

  const emails = platformOwnerEmails()

  if (!emails.length) return false

  // Solo cuentas admin: el mismo email puede ser comprador en otra tienda, y esa
  // cuenta no da acceso al panel. Mismo filtro que resolveAdminTenantFromRequest.
  const cuenta = await User.exists({ tenantId, email: { $in: emails }, role: 'admin' }).setOptions({
    ignoreTenant: true,
    platformScope: 'platform:cuenta-del-dueno',
  })

  return Boolean(cuenta)
}

const NO_SE_APAGA_LA_CASA =
  'Este comercio aloja la cuenta del dueño de la plataforma: apagarlo te deja sin acceso al panel.'

export const updateTenantStatus = expressAsyncHandler(async (req, res) => {
  const { tenantId } = req.params
  const { suspended, reason } = req.body || {}

  if (!mongoose.Types.ObjectId.isValid(String(tenantId || ''))) {
    return res.status(400).json({ success: false, message: 'Comercio inválido.' })
  }

  if (typeof suspended !== 'boolean') {
    return res.status(400).json({
      success: false,
      message: 'Indicá si el comercio queda suspendido (true) o activo (false).',
    })
  }

  const cleanReason = String(reason || '').trim()

  // Se exige motivo para suspender y no para reactivar: frenar a un comercio
  // que paga es lo que alguien va a discutir después, y sin motivo ni autor no
  // hay con qué responder. Volver a habilitarlo no necesita defensa.
  if (suspended && motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá por qué se suspende el comercio'),
    })
  }

  // Lectura con lean y escritura con findByIdAndUpdate: las dos esquivan el
  // hook pre('save') del modelo a propósito.
  //
  // normalizeTenant recorre this.domains, así que un documento cargado con
  // select parcial lo hace explotar con "Cannot read properties of undefined
  // (reading 'filter')" al guardar. Cargar el documento completo lo evitaría,
  // pero haría que un cambio de estado dispare además la normalización entera
  // de dominios — efectos que nadie pidió en una operación que mueve un campo.
  const tenant = await Tenant.findById(tenantId)
    
    .select('name status')
    .lean()

  if (!tenant) {
    return res.status(404).json({ success: false, message: 'El comercio no existe.' })
  }

  // Un comercio ya borrado no se reactiva desde acá: esa es una decisión
  // distinta y esta pantalla no es el lugar para tomarla sin querer.
  if (tenant.status === 'deleted') {
    return res.status(409).json({
      success: false,
      message: 'El comercio está dado de baja. Reactivarlo no se hace desde esta pantalla.',
    })
  }

  if (suspended && (await alojaAlDuenoDeLaPlataforma(tenantId, req))) {
    return res.status(409).json({ success: false, message: NO_SE_APAGA_LA_CASA })
  }

  const estadoAnterior = tenant.status

  // Al reactivar se limpian los tres campos: un comercio activo con un motivo
  // de suspensión colgado se lee como si siguiera suspendido.
  const cambios = {
    status: suspended ? 'suspended' : 'active',
    suspendedAt: suspended ? new Date() : null,
    suspendedReason: suspended ? cleanReason.slice(0, 500) : null,
    suspendedByEmail: suspended ? req.user?.email || null : null,
  }

  const actualizado = await Tenant.findByIdAndUpdate(
    tenantId,
    { $set: cambios },
    { returnDocument: 'after' },
  )

    .select('name status suspendedAt suspendedReason suspendedByEmail')
    .lean()

  // Entre la lectura de arriba y esta escritura hay una ventana: si el comercio
  // se borro en el medio, findByIdAndUpdate devuelve null. Sin esta guarda la
  // linea siguiente tiraba TypeError y el manejador lo convertia en un 500
  // generico, dejando a quien lo ejecuto sin saber si el comercio quedo
  // suspendido o no. En un endpoint que corta servicio, eso no se adivina.
  if (!actualizado) {
    return res.status(404).json({ success: false, message: 'El comercio no existe.' })
  }

  // Nivel warn y no info: cortarle el servicio a un comercio que paga es un
  // evento que alguien va a querer encontrar en los logs sin filtrar ruido.
  logger.warn('[PLATAFORMA] Estado de comercio cambiado', {
    tenantId: String(actualizado._id),
    nombre: actualizado.name,
    de: estadoAnterior,
    a: actualizado.status,
    porEmail: req.user?.email || null,
    motivo: actualizado.suspendedReason,
  })

  return res.status(200).json({
    success: true,
    data: {
      tenantId: String(actualizado._id),
      name: actualizado.name,
      status: actualizado.status,
      suspendedAt: actualizado.suspendedAt,
      suspendedReason: actualizado.suspendedReason,
      suspendedByEmail: actualizado.suspendedByEmail,
    },
  })
})

/**
 * DELETE /api/platform/tenant/:tenantId
 *
 * Da de baja un comercio.
 *
 * QUÉ BORRA Y QUÉ NO
 *
 * Pone `status` en 'deleted'. Eso lo saca de toda operación —tenantMiddleware
 * resuelve únicamente comercios activos, así que deja de responder su tienda y
 * su panel, y sus dominios dejan de resolver— y lo saca del reporte de margen,
 * que ya filtra los borrados.
 *
 * NO borra el libro de consumo de IA, y eso es a propósito: esas filas son el
 * registro de lo que Henkart PAGÓ. Si desaparecieran, el gasto mensual de la
 * plataforma dejaría de cuadrar con lo que facturó Google y el historial del
 * disyuntor quedaría mal. El comercio sigue apareciendo en el reporte de gasto
 * marcado como dado de baja, que es lo correcto: el gasto ocurrió.
 *
 * Tampoco borra órdenes ni facturación en el momento: eso lo hace la purga
 * (services/platform/tenantPurgeService.js) a los 10 días, y conserva el libro
 * de IA y los cobros. El plazo deja margen para notar una baja hecha por error.
 *
 * SUS USUARIOS QUEDAN BLOQUEADOS
 *
 * Todos los del comercio —dueño, empleados y compradores— quedan con
 * `isBlocked` y sin sesiones abiertas. Con el comercio fuera de servicio ya no
 * podían entrar; así queda dicho en cada usuario y no depende de una sola
 * llave. La purga los borra junto con el resto.
 *
 * POR QUÉ PIDE EL NOMBRE ESCRITO
 *
 * Es la única operación de esta pantalla que no se deshace con un clic. Un
 * botón de confirmación se aprieta por inercia; escribir el nombre obliga a
 * mirar cuál comercio es. Mismo criterio que usan las plataformas para borrar
 * un repositorio.
 */
export const deleteTenant = expressAsyncHandler(async (req, res) => {
  const { tenantId } = req.params
  const { confirmName, reason } = req.body || {}

  if (!mongoose.Types.ObjectId.isValid(String(tenantId || ''))) {
    return res.status(400).json({ success: false, message: 'Comercio inválido.' })
  }

  const cleanReason = String(reason || '').trim()

  if (motivoCorto(cleanReason)) {
    return res.status(400).json({
      success: false,
      message: pedirMotivo('Indicá por qué se da de baja el comercio'),
    })
  }

  const tenant = await Tenant.findById(tenantId)
    
    .select('name status')
    .lean()

  if (!tenant) {
    return res.status(404).json({ success: false, message: 'El comercio no existe.' })
  }

  if (tenant.status === 'deleted') {
    return res.status(409).json({
      success: false,
      message: 'El comercio ya está dado de baja.',
    })
  }

  if (await alojaAlDuenoDeLaPlataforma(tenantId, req)) {
    return res.status(409).json({ success: false, message: NO_SE_APAGA_LA_CASA })
  }

  // La comparación es exacta salvo espacios al borde. No se normaliza de más
  // —ni acentos ni mayúsculas— porque el punto es que quien confirma haya
  // mirado el nombre, no que adivine una forma aproximada.
  if (String(confirmName || '').trim() !== tenant.name) {
    return res.status(400).json({
      success: false,
      message: `Para confirmar, escribí el nombre exacto del comercio: ${tenant.name}`,
    })
  }

  const actualizado = await Tenant.findByIdAndUpdate(
    tenantId,
    {
      $set: {
        status: 'deleted',
        // Se reusan los campos de suspensión en lugar de agregar otros tres:
        // responden la misma pregunta —por qué, cuándo y quién dejó a este
        // comercio fuera de servicio— y el estado ya distingue los dos casos.
        suspendedAt: new Date(),
        suspendedReason: cleanReason.slice(0, 500),
        suspendedByEmail: req.user?.email || null,
      },
    },
    { returnDocument: 'after' },
  )

    .select('name status suspendedAt suspendedReason suspendedByEmail')
    .lean()

  if (!actualizado) {
    return res.status(404).json({ success: false, message: 'El comercio no existe.' })
  }

  // Si esto falla, la baja ya está hecha y el comercio ya no resuelve: sus
  // usuarios igual no entran. Se registra y se sigue; la purga los borra.
  let usuariosBloqueados = null

  try {
    // El comercio va también en las opciones: si el pedido trae el contexto de
    // otro comercio (el de quien opera el panel), el plugin usaría ese y
    // rechazaría el filtro por no coincidir.
    const bloqueo = await User.updateMany(
      { tenantId },
      { $set: { isBlocked: true, refreshSessions: [], refreshToken: null } },
    ).setOptions({ tenantId })
    usuariosBloqueados = bloqueo?.modifiedCount ?? 0
  } catch (error) {
    logger.error('[PLATAFORMA] No se pudo bloquear a los usuarios del comercio dado de baja', {
      tenantId: String(actualizado._id),
      error: error.message,
    })
  }

  // Nivel warn, igual que la suspensión: es el evento que alguien va a buscar
  // en los logs cuando pregunte qué pasó con un comercio.
  logger.warn('[PLATAFORMA] Comercio dado de baja', {
    tenantId: String(actualizado._id),
    nombre: actualizado.name,
    porEmail: req.user?.email || null,
    motivo: actualizado.suspendedReason,
    usuariosBloqueados,
    nota: 'Sus datos se purgan a los 10 días; el libro de consumo de IA se conserva.',
  })

  return res.status(200).json({
    success: true,
    data: {
      tenantId: String(actualizado._id),
      name: actualizado.name,
      status: actualizado.status,
      deletedAt: actualizado.suspendedAt,
      reason: actualizado.suspendedReason,
      byEmail: actualizado.suspendedByEmail,
      usersBlocked: usuariosBloqueados,
    },
  })
})

export default {
  getMarginReport,
  getAiSpendReport,
  getTenantAiSpendDetail,
  updateAiBudget,
  getUsdRate,
  updateUsdRate,
  updateFixedCost,
  updateRevenueAssumption,
  updateTenantStatus,
  deleteTenant,
  getPlanPrices,
  updatePlanPrice,
  applyPlanPrice,
}
