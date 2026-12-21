// 📁 src/services/platform/tenantPurgeService.js
//
// PURGA DE LOS COMERCIOS DADOS DE BAJA
//
// Dar de baja (platformCtrl.deleteTenant) no borra nada: saca al comercio de servicio y
// bloquea a sus usuarios. Esta purga es la que libera el espacio, a los 10 días de la baja.
// El plazo deja margen para notar una baja hecha por error antes de que no haya vuelta.
//
// QUÉ SE BORRA
//
// Todo lo que el comercio cargó o generó: usuarios (dueño, empleados y compradores),
// productos, órdenes, carritos, cupones, categorías, consultas, conversaciones y datos de
// su asistente de IA, métricas y su tema. También sus imágenes y videos en Cloudinary.
//
// QUÉ SE CONSERVA, Y POR QUÉ
//
//   - El libro de consumo de IA y las llamadas al proveedor (AiConsumptionLedger,
//     AiProviderCall, AiPlatformUsage, AiUsage, AiOperation): son lo que Henkart PAGÓ a
//     Google. Sin ellos el gasto del mes deja de cuadrar con la factura.
//   - Los avisos de Mercado Pago (SubscriptionWebhookEvent, PaymentWebhookInbox): son el
//     registro de los cobros.
//   - Las aceptaciones de los términos (LegalAcceptance): prueban qué aceptó el comercio.
//   - El documento del comercio, reducido a nombre, plan, fechas, motivo de la baja y
//     datos de su suscripción, para que los reportes viejos sigan diciendo de quién era
//     cada gasto. Pierde sus dominios y su nombre interno (slug), que quedan libres.
//
// Las colecciones con vencimiento propio de minutos u horas (intentos de pago, candados,
// registro de webhooks) no se tocan: se vacían solas.
//
// LA CUENTA DE HENKART NUNCA SE PURGA. deleteTenant ya no la deja dar de baja; esto es la
// segunda llave.

import mongoose from 'mongoose'

import logger from '../../../config/logger.js'
import ThemeConfig from '../../features/theme/themeConfigModel.js'
import AIPreference from '../../models/aIPreference.js'
import AgentHeartbeat from '../../models/agentHeartbeatModel.js'
import AiAgentEvent from '../../models/aiAgentEventModel.js'
import AiAgent from '../../models/aiAgentModel.js'
import AiCampaignRule from '../../models/aiCampaignRuleModel.js'
import AiCartRecovery from '../../models/aiCartRecoveryModel.js'
import AiContactPreference from '../../models/aiContactPreferenceModel.js'
import AiConversation from '../../models/aiConversationModel.js'
import AiInsight from '../../models/aiInsightModel.js'
import AiKnowledge from '../../models/aiKnowledgeModel.js'
import AiLead from '../../models/aiLeadModel.js'
import AiLearningSuggestion from '../../models/aiLearningSuggestionModel.js'
import AiRateWindow from '../../models/aiRateWindowModel.js'
import AiTenantPolicy from '../../models/aiTenantPolicyModel.js'
import Cart from '../../models/cartModel.js'
import CatalogCategory from '../../models/catalogCategoryModel.js'
import Color from '../../models/colorModel.js'
import CorrectionLog from '../../models/correctionLog.js'
import CouponUsage from '../../models/CouponUsageModel.js'
import Coupon from '../../models/couponModel.js'
import CouponUserUsageCounter from '../../models/couponUserUsageCounterModel.js'
import Consultas from '../../models/enqModel.js'
import Order from '../../models/orderModel.js'
import PricingPolicy from '../../models/pricingPolicyModel.js'
import ProductAnalysisJob from '../../models/productAnalysisJobModel.js'
import Product from '../../models/productModel.js'
import ProductPriceHistory from '../../models/productPriceHistoryModel.js'
import PromotionalBlock from '../../models/promotionalBlockModel.js'
import Tenant from '../../models/tenantModel.js'
import UserMetricEvent from '../../models/userMetricEventModel.js'
import User from '../../models/userModel.js'
import WishlistPromotionNotification from '../../models/wishlistPromotionNotificationModel.js'
import MarketAnalysis from '../marketIntelligence/schemas/MarketAnalysis.js'
import { cloudinaryDeleteFolderTree, usesCloudinaryStorage } from '../../utils/cloudinary.js'
import { pasadaProgramada, TRABAJO } from '../../utils/candadoDeTrabajos.js'
import { isPlatformTenant } from './platformLegal.js'

export const DIAS_HASTA_LA_PURGA = 10

const DIA_MS = 24 * 60 * 60 * 1000

// Cuántos comercios por pasada. Es un trabajo diario: si alguna vez se juntan más, la
// pasada siguiente sigue con el resto, y una sola no se come el tiempo del pedido HTTP.
const COMERCIOS_POR_PASADA = 20

/**
 * Lo que se borra, con el nombre que aparece en el resultado. Los usuarios van al final:
 * si la pasada se corta a la mitad, el dueño sigue existiendo para la siguiente.
 */
export const SE_BORRAN = Object.freeze([
  ['productos', Product],
  ['historialDePrecios', ProductPriceHistory],
  ['categorias', CatalogCategory],
  ['colores', Color],
  ['politicasDePrecio', PricingPolicy],
  ['bloquesPromocionales', PromotionalBlock],
  ['tema', ThemeConfig],
  ['ordenes', Order],
  ['carritos', Cart],
  ['cupones', Coupon],
  ['usosDeCupones', CouponUsage],
  ['contadoresDeCupones', CouponUserUsageCounter],
  ['consultas', Consultas],
  ['avisosDeListaDeDeseos', WishlistPromotionNotification],
  ['metricas', UserMetricEvent],
  ['analisisDeProductos', ProductAnalysisJob],
  ['analisisDeMercado', MarketAnalysis],
  ['correcciones', CorrectionLog],
  ['preferenciasDeIa', AIPreference],
  ['agentes', AiAgent],
  ['eventosDeAgentes', AiAgentEvent],
  ['latidosDeAgentes', AgentHeartbeat],
  ['reglasDeCampanas', AiCampaignRule],
  ['recuperacionDeCarritos', AiCartRecovery],
  ['preferenciasDeContacto', AiContactPreference],
  ['conversaciones', AiConversation],
  ['sugerencias', AiInsight],
  ['conocimiento', AiKnowledge],
  ['contactos', AiLead],
  ['aprendizajes', AiLearningSuggestion],
  ['ventanasDeUso', AiRateWindow],
  ['politicaDeIa', AiTenantPolicy],
  ['usuarios', User],
])

// Correos de pago pendientes: llevan el email del comprador. El modelo vive dentro de
// paymentEmailService, que no conviene importar acá; se borra por la colección.
const COLECCIONES_SIN_MODELO = Object.freeze([['correosPendientes', 'emailjobs']])

/**
 * Las carpetas de Cloudinary de un comercio: productos (utils/cloudinary.js), análisis
 * de productos (productAnalysisController) y las imágenes de su tema
 * (themeConfigController).
 */
export const carpetasDelComercio = tenantId => [
  `product/${tenantId}`,
  `product-analysis/${tenantId}`,
  `themes/${tenantId}`,
]

const esLaCuentaDeHenkart = tenant => Boolean(tenant?.isPlatform) || isPlatformTenant(tenant)

/**
 * Lo que queda del comercio: los campos de siempre con sus valores por defecto, salvo
 * lo que hace falta para leer los reportes viejos.
 *
 * Se arma con el modelo para que el documento tenga la forma completa. Un documento al
 * que le faltan `ai` o `settings` haría fallar a cualquier pantalla que todavía lo lea.
 */
const documentoReducido = (tenant, ahora) => {
  const id = String(tenant._id)

  const reducido = new Tenant({
    _id: tenant._id,
    slug: `baja-${id}`,
    name: tenant.name,
    status: 'deleted',
    plan: tenant.plan,
    subscriptionStatus: tenant.subscriptionStatus,
    currency: tenant.currency,
    country: tenant.country,
    suspendedAt: tenant.suspendedAt,
    suspendedReason: tenant.suspendedReason,
    suspendedByEmail: tenant.suspendedByEmail,
    purgedAt: ahora,
    integrations: {
      subscriptionMercadoPago: tenant.integrations?.subscriptionMercadoPago || {},
    },
  }).toObject({ depopulate: true })

  reducido.createdAt = tenant.createdAt || ahora
  reducido.updatedAt = ahora

  return reducido
}

/**
 * Borra los datos de un comercio dado de baja. Lanza si algo no se pudo borrar, y en ese
 * caso el comercio no queda marcado: la pasada siguiente lo intenta de nuevo, y lo que
 * ya se había borrado no molesta.
 */
export const purgeTenant = async (tenant, { ahora = new Date() } = {}) => {
  if (!tenant?._id) throw new Error('Falta el comercio a purgar.')

  if (tenant.status !== 'deleted') {
    throw new Error(`El comercio ${tenant._id} no está dado de baja.`)
  }

  if (esLaCuentaDeHenkart(tenant)) {
    throw new Error('La cuenta de Henkart no se purga.')
  }

  const tenantId = String(tenant._id)

  // Primero las imágenes: si Cloudinary falla, el comercio queda sin marcar y se
  // reintenta. Al revés, los archivos quedarían en Cloudinary sin nada que los nombre.
  const imagenes = []

  if (usesCloudinaryStorage()) {
    for (const carpeta of carpetasDelComercio(tenantId)) {
      imagenes.push(await cloudinaryDeleteFolderTree(carpeta))
    }
  }

  const borrados = {}

  for (const [nombre, Modelo] of SE_BORRAN) {
    // El comercio va en el filtro y en las opciones: el plugin acota el borrado a él, y
    // las opciones ganan sobre cualquier contexto de pedido que hubiera alrededor.
    const resultado = await Modelo.deleteMany({ tenantId }).setOptions({ tenantId })
    borrados[nombre] = resultado?.deletedCount || 0
  }

  for (const [nombre, coleccion] of COLECCIONES_SIN_MODELO) {
    const resultado = await mongoose.connection
      .collection(coleccion)
      .deleteMany({ tenantId: new mongoose.Types.ObjectId(tenantId) })
    borrados[nombre] = resultado?.deletedCount || 0
  }

  // Se reemplaza solo si sigue dado de baja y sin purgar: si otra pasada lo hizo mientras
  // tanto, esta no pisa su fecha.
  const reemplazo = await Tenant.collection.replaceOne(
    { _id: tenant._id, status: 'deleted', purgedAt: null },
    documentoReducido(tenant, ahora),
  )

  logger.warn('[PURGA] Datos del comercio dado de baja borrados', {
    tenantId,
    nombre: tenant.name,
    dadoDeBajaEl: tenant.suspendedAt,
    borrados,
    imagenes,
    documentoReducido: reemplazo?.modifiedCount === 1,
  })

  return { tenantId, nombre: tenant.name, borrados, imagenes }
}

/**
 * La pasada diaria: purga los comercios dados de baja hace 10 días o más.
 *
 * Uno que falla no frena a los demás. Devuelve siempre un resumen (nunca null): una
 * pasada con fallas igual corrió, y los fallidos se reintentan en la siguiente.
 */
export const runTenantPurge = async ({
  ahora = new Date(),
  limite = COMERCIOS_POR_PASADA,
} = {}) => {
  const corte = new Date(ahora.getTime() - DIAS_HASTA_LA_PURGA * DIA_MS)

  // Sin fecha de baja no se sabe cuándo vence el plazo: se deja para mirar a mano.
  const candidatos = await Tenant.find({
    status: 'deleted',
    purgedAt: null,
    suspendedAt: { $ne: null, $lte: corte },
  })
    .sort({ suspendedAt: 1 })
    .limit(limite)
    .lean()

  const purgados = []
  const fallidos = []

  for (const tenant of candidatos) {
    if (esLaCuentaDeHenkart(tenant)) continue

    try {
      purgados.push(await purgeTenant(tenant, { ahora }))
    } catch (error) {
      logger.error('[PURGA] No se pudo purgar un comercio dado de baja', {
        tenantId: String(tenant._id),
        nombre: tenant.name,
        error: error.message,
      })
      fallidos.push({ tenantId: String(tenant._id), nombre: tenant.name, error: error.message })
    }
  }

  return { revisados: candidatos.length, purgados, fallidos }
}

/**
 * Datos de comercios que ya no existen: los que quedan cuando un comercio se borra a mano
 * de la base, sin pasar por la baja.
 *
 * Sin `apply` solo cuenta. Con `apply` borra lo mismo que la purga (las mismas
 * colecciones y las carpetas de Cloudinary) y conserva lo mismo.
 *
 * Con `apply`, cada comercio va primero por Cloudinary y después por la base, igual que
 * la purga diaria. Al revés, si Cloudinary fallaba, los archivos quedaban para siempre:
 * la corrida siguiente ya no encontraba ninguna fila que nombrara a ese comercio. Si
 * falla, ese comercio queda entero para reintentar y se sigue con los demás.
 */
export const purgeOrphanTenantData = async ({
  apply = false,
  // Solo para pruebas: reemplazan a Cloudinary sin tocar la cuenta real.
  conCloudinary = usesCloudinaryStorage(),
  borrarCarpeta = cloudinaryDeleteFolderTree,
} = {}) => {
  const existentes = new Set((await Tenant.collection.distinct('_id')).map(id => String(id)))

  const colecciones = [
    ...SE_BORRAN.map(([nombre, Modelo]) => [nombre, Modelo.collection]),
    ...COLECCIONES_SIN_MODELO.map(([nombre, coleccion]) => [
      nombre,
      mongoose.connection.collection(coleccion),
    ]),
  ]

  // Por comercio: cuántas filas hay en cada colección y con qué valor exacto de tenantId.
  // El valor se guarda tal cual: en una colección es ObjectId y en otra texto.
  const porComercio = new Map()

  for (const [nombre, coleccion] of colecciones) {
    // distinct sobre la colección y no sobre el modelo: el plugin de comercio exige un
    // comercio en cada consulta, y esta busca justamente los que no existen.
    const ids = await coleccion.distinct('tenantId')

    for (const id of ids) {
      if (!id || existentes.has(String(id))) continue

      const comercio = porComercio.get(String(id)) || { colecciones: {}, filas: [] }
      comercio.colecciones[nombre] = await coleccion.countDocuments({ tenantId: id })
      comercio.filas.push([coleccion, id])
      porComercio.set(String(id), comercio)
    }
  }

  const imagenes = []
  const fallidos = []

  if (apply) {
    for (const [tenantId, comercio] of porComercio) {
      try {
        if (conCloudinary && mongoose.Types.ObjectId.isValid(tenantId)) {
          for (const carpeta of carpetasDelComercio(tenantId)) {
            imagenes.push(await borrarCarpeta(carpeta))
          }
        }

        for (const [coleccion, id] of comercio.filas) {
          await coleccion.deleteMany({ tenantId: id })
        }
      } catch (error) {
        logger.error('[PURGA HUÉRFANOS] No se pudo limpiar un comercio que ya no existe', {
          tenantId,
          error: error.message,
        })
        fallidos.push({ tenantId, error: error.message })
      }
    }
  }

  return {
    aplicado: apply,
    comercios: [...porComercio.entries()].map(([tenantId, comercio]) => ({
      tenantId,
      colecciones: comercio.colecciones,
    })),
    imagenes,
    fallidos,
  }
}

const envEnteroPositivo = (nombre, porDefecto) => {
  const valor = Number(process.env[nombre])
  return Number.isFinite(valor) && valor > 0 ? valor : porDefecto
}

let cicloRef = null
let arranqueRef = null

/**
 * El reloj interno. En el plan actual de Render el servicio se duerme y esto casi no
 * llega a correr: el camino principal es el workflow de trabajos periódicos, que llama a
 * /internal/jobs/purga-de-comercios una vez por día. Los dos comparten el candado.
 */
export const startTenantPurge = ({ logger: log = logger } = {}) => {
  if (process.env.TENANT_PURGE_ENABLED === 'false') {
    log.info?.('[PURGA] Purga de comercios dados de baja deshabilitada')
    return
  }

  if (cicloRef) return

  const intervalMs = envEnteroPositivo('TENANT_PURGE_INTERVAL_MS', DIA_MS)
  const arranqueMs = envEnteroPositivo('TENANT_PURGE_ON_START_MS', 240 * 1000)

  const pasada = etiqueta => () => {
    pasadaProgramada(TRABAJO.PURGA_DE_COMERCIOS, runTenantPurge, intervalMs).catch(error => {
      log.error?.(`[PURGA] ${etiqueta} falló`, { error: error.message })
    })
  }

  arranqueRef = setTimeout(pasada('La pasada de arranque'), arranqueMs)
  arranqueRef.unref?.()

  cicloRef = setInterval(pasada('El ciclo'), intervalMs)
  cicloRef.unref?.()

  log.info?.('[PURGA] Purga de comercios dados de baja iniciada', {
    intervalHours: Math.round(intervalMs / 3600000),
    diasHastaLaPurga: DIAS_HASTA_LA_PURGA,
  })
}

export const stopTenantPurge = () => {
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
  runTenantPurge,
  purgeTenant,
  purgeOrphanTenantData,
  startTenantPurge,
  stopTenantPurge,
}
