// 📁 app.js
import { correrConCandado, TRABAJO } from './src/utils/candadoDeTrabajos.js'
import express from 'express'
import cookieParser from 'cookie-parser'
import helmet from 'helmet'
import morgan from 'morgan'
import mongoSanitize from 'express-mongo-sanitize'
import path from 'path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'url'
import cors from 'cors'

import {
  csrfExemptRoutes,
  csrfProtectionDynamic,
  handleCsrfError,
  logCsrfStatus,
} from './src/middlewares/csrfMiddleware.js'

import { env } from './config/env.js'
import { estadoDeBase } from './config/connectDB.js'
import { corsOptions } from './config/corsOptions.js'
import logger from './config/logger.js'

import { notFound, errorHandler } from './src/middlewares/errorHandler.js'
import { globalApiLimiter } from './src/middlewares/globalApiLimiter.js'
import { requestId } from './src/middlewares/requestId.js'
import apiRoutes from './src/routes/index.js'

// Los ocho trabajos periódicos, para poder dispararlos desde afuera. El
// porqué está en la sección correspondiente, más abajo.
import { runRecoveryCycle } from './src/workers/aiCartRecoveryWorker.js'
import { runInsightCycle } from './src/workers/aiInsightWorker.js'
import { sweepStaleOperations } from './src/services/ai/aiBudgetService.js'
import { runAccountingAudit } from './src/services/ai/aiAccountingService.js'
import { refreshPendingCertificates } from './src/services/tenant/tenantDomainService.js'
import { runSubscriptionAudit } from './src/services/subscriptionPaymentService.js'
import { runPriceHistoryAudit } from './src/services/pricing/priceHistoryAuditService.js'
import { runOrderReconciliation } from './src/services/paymentOrderService.js'
import { runTenantPurge } from './src/services/platform/tenantPurgeService.js'

// =======================================================
// APP INIT
// =======================================================

const app = express()

app.set('trust proxy', env.trustProxy ? 1 : false)
// =======================================================
// PATHS
// =======================================================

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// =======================================================
// TRUST PROXY
// =======================================================

app.set('trust proxy', env.trustProxy ? 1 : false)

// =======================================================
// CORS DINÁMICO MULTI-TENANT
// =======================================================

app.use(cors(corsOptions))
// Bare '*' — la sintaxis correcta para la versión vieja de path-to-regexp
// que trae Express 4 (0.1.13). PR #116 lo había cambiado a '/*splat' para
// la sintaxis nueva de path-to-regexp v7/v8 que trae Express 5 — pero
// Express se volvió a la 4.x (ver PR #117: la 5.x se coló sin querer en un
// bump de Dependabot y rompía en cadena). Confirmado con path-to-regexp
// 0.1.13 en mano: '*' matchea cualquier ruta, '/*splat' NO — solo
// matchearía una URL que terminara literalmente en "splat".
app.options('*', cors(corsOptions))

// =======================================================
// SECURITY LAYER
// =======================================================

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: false,
  }),
)

// Nada de lo que contesta este servidor es una página para el buscador. robots.txt deja que
// Google lea lo que necesita para armar las tiendas; esto evita que además lo publique.
app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex')
  next()
})

// El handshake GET del webhook de WhatsApp manda WHATSAPP_VERIFY_TOKEN como
// query param (hub.verify_token) — morgan 'combined' loguea la URL completa,
// así que sin este token quedaba el secreto en texto plano en los access logs
// cada vez que Meta (re)valida el webhook.
morgan.token('safe-url', req => {
  const url = req.originalUrl || req.url || ''
  return url.replace(/([?&]hub\.verify_token=)[^&]+/i, '$1[redacted]')
})

const PRODUCTION_LOG_FORMAT =
  ':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent"'

app.use(morgan(env.isProduction ? PRODUCTION_LOG_FORMAT : 'dev'))

// =======================================================
// BODY PARSERS
// =======================================================

app.use(
  express.json({
    limit: env.isProduction ? '1mb' : '5mb',
    verify: (req, res, buf) => {
      // Necesario para validar x-hub-signature-256 de Meta/WhatsApp.
      req.rawBody = buf
    },
  }),
)

app.use(
  express.urlencoded({
    extended: true,
    limit: env.isProduction ? '1mb' : '5mb',
  }),
)

// =======================================================
// COOKIES / SANITIZATION
// =======================================================

app.use(cookieParser(env.cookieSecret))
app.use(mongoSanitize())

// Antes de las rutas y antes del rate limiter: si una request se rechaza por
// cuota, ese rechazo también tiene que poder rastrearse.
app.use(requestId)

// =======================================================
// STATIC FILES
// =======================================================

app.use(express.static(path.join(__dirname, 'public')))
app.use('/images', express.static(path.join(__dirname, 'public/images')))
app.use('/uploads', express.static(path.join(__dirname, 'uploads')))

// =======================================================
// HEALTHCHECKS
// =======================================================

// Devolvía 200 fijo, así que informaba "sano" con la base caída. Apuntar el
// health check de Render a eso es peor que no tener ninguno: deja en rotación
// un proceso que no puede contestar nada, y encima con el aval del panel.
//
// El criterio de `listo` —haberse conectado alguna vez, no estar conectado
// ahora— está explicado en `estadoDeBase`, en config/connectDB.js.
//
// Un solo manejador para las dos rutas: antes eran dos copias textuales, y una
// de las dos se iba a quedar atrás en el primer cambio.
const buildHealthPayload = base => ({
  service: env.app?.name || 'Henkart API',
  env: env.nodeEnv,
  uptime: process.uptime(),
  db: base,
})

// Compatibilidad histórica: conserva el criterio de "se conectó alguna vez".
const health = (req, res) => {
  const base = estadoDeBase()

  return res.status(base.listo ? 200 : 503).json({
    success: base.listo,
    ...buildHealthPayload(base),
  })
}

// Liveness solo responde si el proceso Node está atendiendo HTTP. No depende de
// Mongo: una caída externa de la base no debe provocar reinicios en cascada.
const healthLive = (req, res) => {
  const base = estadoDeBase()
  return res.status(200).json({
    success: true,
    live: true,
    ...buildHealthPayload(base),
  })
}

// Readiness exige que Mongoose esté conectado AHORA. Render puede usar esta
// ruta cuando corresponda configurar un health check HTTP en un plan always-on.
const healthReady = (req, res) => {
  const base = estadoDeBase()
  const ready = base.readyState === 1

  return res.status(ready ? 200 : 503).json({
    success: ready,
    ready,
    ...buildHealthPayload(base),
  })
}

app.get('/health', health)
app.get(`${env.apiPrefix}/health`, health)
app.get('/health/live', healthLive)
app.get(`${env.apiPrefix}/health/live`, healthLive)
app.get('/health/ready', healthReady)
app.get(`${env.apiPrefix}/health/ready`, healthReady)

// =======================================================
// DISPARADOR EXTERNO DE LOS TRABAJOS PERIÓDICOS
// =======================================================
//
// POR QUÉ EXISTE
//
// Los ocho trabajos de abajo se programan con `setInterval` dentro del proceso
// web (ver server.js). Eso funciona mientras el proceso viva, y en el plan
// actual de Render NO vive: el servicio se duerme por inactividad, y un
// temporizador dormido no alcanza su intervalo nunca. Cada despertar vuelve a
// arrancar la cuenta desde cero, así que un trabajo diario podía pasar semanas
// sin correr una vez entera.
//
// Hasta ahora tampoco había forma de ejecutarlos desde afuera: ninguna ruta,
// ningún comando. La única manera de que corrieran era que alguien entrara al
// sitio y esperara los dos minutos de la pasada de arranque.
//
// Esto le pone una puerta. El trabajo sigue viviendo donde vivía; lo único que
// cambia es que ahora se puede golpear desde un programador externo que sí
// está despierto. Los `setInterval` se dejan tal cual: en un plan que no
// duerma vuelven a ser el camino principal, y en desarrollo siguen siendo
// cómodos.
//
// DÓNDE ESTÁ MONTADO Y POR QUÉ ACÁ
//
// Antes del CSRF y del límite de tasa globales, igual que los health checks.
// No es casualidad: un cron no tiene cómo traer un token CSRF, y pasarlo por
// el limitador global lo dejaría sujeto al tráfico de los compradores.
//
// CÓMO SE AUTENTICA
//
// Con un secreto propio, no con una sesión: no hay “usuario” detrás de un
// cron, y las rutas de plataforma exigen un JWT de administrador que una
// máquina no puede obtener. El secreto es solo para esto —`env.js` ya valida
// que los secretos de sesión no se compartan entre sí por el mismo motivo— y
// se compara en tiempo constante.
//
// Si no está configurado, el endpoint responde 503 y no ejecuta nada. Esa es
// la razón de que `JOBS_TRIGGER_SECRET` sea opcional: olvidarse de ponerlo
// deja todo exactamente como estaba, en vez de tumbar el arranque.
//
// EL INTERRUPTOR DE CADA TRABAJO VALE TAMBIÉN DESDE ACÁ
//
// Cada trabajo tiene su variable para apagarlo, y solo la miraba la función que arranca su
// setInterval. Esta ruta llamaba al trabajo directo, así que apagar uno no apagaba nada: el
// workflow lo seguía disparando. Peor en los dos que arrancan APAGADOS salvo que se
// enciendan (carritos e insights): corrían aunque nadie los hubiera encendido. Los nombres y
// los valores por defecto son los mismos que usa cada start*.
//
//   encendidoSi: 'true'   → corre solo si la variable dice 'true'
//   apagadoSi:   'false'  → corre salvo que la variable diga 'false'
const TRABAJOS = {
  [TRABAJO.CARRITOS]: {
    correr: () => runRecoveryCycle({ logger }),
    interruptor: 'AI_CART_RECOVERY_WORKER_ENABLED',
    encendidoSi: 'true',
  },
  [TRABAJO.INSIGHTS]: {
    correr: () => runInsightCycle({ logger }),
    interruptor: 'AI_INSIGHT_WORKER_ENABLED',
    encendidoSi: 'true',
  },
  [TRABAJO.OPERACIONES_COLGADAS]: {
    correr: () => sweepStaleOperations({ logger }),
    interruptor: 'AI_STALE_SWEEPER_ENABLED',
    apagadoSi: 'false',
  },
  [TRABAJO.CONTABILIDAD_IA]: {
    correr: () => runAccountingAudit({ logger }),
    interruptor: 'AI_ACCOUNTING_AUDIT_ENABLED',
    apagadoSi: 'false',
  },
  [TRABAJO.CERTIFICADOS]: {
    correr: () => refreshPendingCertificates({ logger }),
    interruptor: 'DOMAIN_CERT_WATCHER_ENABLED',
    apagadoSi: 'false',
  },
  [TRABAJO.SUSCRIPCIONES]: {
    correr: () => runSubscriptionAudit(),
    interruptor: 'SUBSCRIPTION_AUDIT_ENABLED',
    apagadoSi: 'false',
  },
  [TRABAJO.HISTORIAL_DE_PRECIOS]: {
    correr: () => runPriceHistoryAudit(),
    interruptor: 'PRICE_HISTORY_AUDIT_ENABLED',
    apagadoSi: 'false',
  },
  [TRABAJO.ORDENES]: {
    correr: () => runOrderReconciliation(),
    interruptor: 'ORDER_RECONCILIATION_ENABLED',
    apagadoSi: 'false',
  },
  [TRABAJO.PURGA_DE_COMERCIOS]: {
    correr: () => runTenantPurge(),
    interruptor: 'TENANT_PURGE_ENABLED',
    apagadoSi: 'false',
  },
}

const trabajoEncendido = ({ interruptor, encendidoSi, apagadoSi }) => {
  const valor = process.env[interruptor]

  return encendidoSi !== undefined ? valor === encendidoSi : valor !== apagadoSi
}

// Hay dos disparadores posibles, el intervalo y esta ruta, y comparten el candado
// (utils/candadoDeTrabajos.js). El que tenía esta ruta solo la veía a ella: la pasada de
// arranque del proceso recién despertado se cruzaba con la del workflow y consultaba dos
// veces al proveedor por los mismos comercios.

const secretoValido = recibido => {
  const esperado = env.jobsTriggerSecret

  if (!esperado) return false

  const a = Buffer.from(String(recibido || ''))
  const b = Buffer.from(esperado)

  // timingSafeEqual exige el mismo largo; comparar antes no filtra nada que
  // el atacante no pueda medir probando largos.
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

app.post(`${env.apiPrefix}/internal/jobs/:nombre`, async (req, res) => {
  if (!env.jobsTriggerSecret) {
    return res.status(503).json({
      success: false,
      message: 'JOBS_TRIGGER_SECRET no está configurado; no se ejecuta nada.',
    })
  }

  if (!secretoValido(req.headers['x-jobs-secret'])) {
    logger.warn('[TRABAJOS] Intento con secreto inválido', {
      trabajo: req.params.nombre,
      ip: req.ip,
    })
    return res.status(401).json({ success: false, message: 'No autorizado' })
  }

  const { nombre } = req.params
  const trabajo = TRABAJOS[nombre]

  if (!trabajo) {
    return res.status(404).json({
      success: false,
      message: `Trabajo desconocido: ${nombre}`,
      disponibles: Object.keys(TRABAJOS),
    })
  }

  if (!trabajoEncendido(trabajo)) {
    // 200 y no un error: está apagado a propósito, y el workflow no tiene que marcarse en
    // rojo cada hora por eso.
    return res.json({
      success: true,
      trabajo: nombre,
      apagado: true,
      message: `${nombre} está apagado (${trabajo.interruptor}); no se ejecuta.`,
    })
  }

  const inicio = Date.now()

  try {
    const salida = await correrConCandado(nombre, trabajo.correr)

    if (!salida.corrio) {
      // 409 y no 200: que el programador externo lo vea como lo que es —una
      // pasada que no ocurrió— en vez de creer que corrió.
      return res.status(409).json({
        success: false,
        message: `${nombre} ya está corriendo`,
      })
    }

    const { resultado } = salida

    logger.info('[TRABAJOS] Ejecutado desde afuera', {
      trabajo: nombre,
      ms: Date.now() - inicio,
    })

    return res.json({
      success: true,
      trabajo: nombre,
      ms: Date.now() - inicio,
      resultado: resultado ?? null,
    })
  } catch (error) {
    logger.error('[TRABAJOS] Falló', {
      trabajo: nombre,
      ms: Date.now() - inicio,
      error: error.message,
    })

    // Se contesta acá en vez de delegar al manejador global para que el cron
    // reciba QUÉ trabajo falló y por qué, no un 500 genérico.
    return res.status(500).json({
      success: false,
      trabajo: nombre,
      message: error.message,
    })
  }
})

// =======================================================
// CSRF GLOBAL DINÁMICO
// =======================================================

const normalizePath = value => {
  const raw = String(value || '').split('?')[0]
  const normalized = raw.replace(/\/+$/, '')
  return normalized || '/'
}

const routePatternToRegex = pattern => {
  const normalized = normalizePath(pattern)

  const regexSource = normalized
    .split('/')
    .filter(Boolean)
    .map(segment => {
      if (segment.startsWith(':')) {
        return '[^/]+'
      }

      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')

  return new RegExp(`^/${regexSource}$`)
}

const matchesRoute = (req, route) => {
  const reqMethod = String(req.method || '').toUpperCase()
  const routeMethod = String(route.method || '').toUpperCase()

  const reqPath = normalizePath(req.originalUrl || req.path || req.url)
  const regex = routePatternToRegex(route.path)

  const matched = routeMethod === reqMethod && regex.test(reqPath)

  if (
    !env.isProduction &&
    String(process.env.PREDEPLOY_TUNNEL_MODE || '').toLowerCase() === 'true'
  ) {
    logger.debug('[CSRF ROUTE MATCH]', {
      route: route.path,
      routeMethod,
      reqMethod,
      reqPath,
      regex: String(regex),
      matched,
    })
  }

  return matched
}

const isTrustedPredeployTunnelRequest = req => {
  const origin = String(req.headers.origin || '')
    .replace(/\/+$/, '')
    .toLowerCase()

  const allowedPredeployOrigins = [env.clientUrl, env.adminFrontendUrl]
    .filter(Boolean)
    .map(u => u.replace(/\/+$/, '').toLowerCase())

  const enabled =
    !env.isProduction && String(process.env.PREDEPLOY_TUNNEL_MODE || '').toLowerCase() === 'true'

  if (enabled) {
    logger.debug('[PREDEPLOY CSRF CHECK]', {
      enabled,
      origin,
      path: req.path,
      originalUrl: req.originalUrl,
      method: req.method,
    })
  }

  return enabled && allowedPredeployOrigins.includes(origin)
}
// La lista vive en csrfMiddleware: qué rutas quedan fuera del CSRF es una
// decisión del CSRF, no del ensamblado de la app. Además así se puede probar
// sin levantar el grafo entero de rutas — que es lo que impidió, hasta ahora,
// tener un test que notara la ausencia del webhook de suscripciones.

// Solo para etapa Vercel + TryCloudflare.
const tunnelCsrfExemptRoutes = [
  // Sesión
  { method: 'POST', path: `${env.apiPrefix}/user/refresh` },
  { method: 'POST', path: `${env.apiPrefix}/user/logout` },

  // Payment
  // Payments storefront predeploy
  { method: 'POST', path: `${env.apiPrefix}/payments/process` },
  { method: 'POST', path: `${env.apiPrefix}/payments/create-preference` },
  { method: 'POST', path: `${env.apiPrefix}/payments/create-payment` },
  { method: 'POST', path: `${env.apiPrefix}/payments/confirm` },

  // Producto
  // Productos admin predeploy
  { method: 'POST', path: `${env.apiPrefix}/product` },
  { method: 'POST', path: `${env.apiPrefix}/product/` },
  { method: 'PUT', path: `${env.apiPrefix}/product/:id` },
  { method: 'PATCH', path: `${env.apiPrefix}/product/:id` },
  { method: 'DELETE', path: `${env.apiPrefix}/product/:id` },
  { method: 'POST', path: `${env.apiPrefix}/product/analyze-visual` },
  { method: 'DELETE', path: `${env.apiPrefix}/product/:productId/image` },
  { method: 'PUT', path: `${env.apiPrefix}/product/:productId/variant-image` },
  { method: 'POST', path: `${env.apiPrefix}/product/:id/upload-image` },
  { method: 'POST', path: `${env.apiPrefix}/product/:productId/upload-image` },
  // Wishlist
  { method: 'PUT', path: `${env.apiPrefix}/user/wishlist/:productId` },

  // Carrito storefront predeploy
  { method: 'POST', path: `${env.apiPrefix}/user/cart` },
  { method: 'PUT', path: `${env.apiPrefix}/user/cart` },
  { method: 'DELETE', path: `${env.apiPrefix}/user/cart` },
  { method: 'DELETE', path: `${env.apiPrefix}/user/cart/:productId` },
  { method: 'DELETE', path: `${env.apiPrefix}/user/cart/empty` },
  { method: 'POST', path: `${env.apiPrefix}/user/cart/cash-order` },

  // Órdenes
  { method: 'POST', path: `${env.apiPrefix}/order/create` },
  { method: 'POST', path: `${env.apiPrefix}/order/:orderId/resend-email` },
  { method: 'PUT', path: `${env.apiPrefix}/order/:id/status` },
  { method: 'PUT', path: `${env.apiPrefix}/order/:id/payment-status` },
  { method: 'PUT', path: `${env.apiPrefix}/order/:id/fulfillment-status` },
  { method: 'POST', path: `${env.apiPrefix}/order/:id/cancel` },
  { method: 'POST', path: `${env.apiPrefix}/order/:id/refund` },
  { method: 'DELETE', path: `${env.apiPrefix}/order/:id` },

  // Productos
  { method: 'PUT', path: `${env.apiPrefix}/product/rating/:productId` },
  { method: 'PUT', path: `${env.apiPrefix}/product/:productId/rating/:ratingId/helpful` },
]

const isCsrfExempt = req => {
  if (csrfExemptRoutes.some(route => matchesRoute(req, route))) {
    return true
  }

  if (isTrustedPredeployTunnelRequest(req)) {
    if (tunnelCsrfExemptRoutes.some(route => matchesRoute(req, route))) {
      return true
    }
  }

  return false
}

if (env.csrfEnabled) {
  app.use(logCsrfStatus)

  app.use((req, res, next) => {
    if (isCsrfExempt(req)) {
      return next()
    }

    // csrfProtectionDynamic ya distingue internamente métodos seguros
    // (setea la cookie y expone req.csrfToken sin exigir validación) de
    // los inseguros (además valida el token). Saltarlo para GET/HEAD/OPTIONS
    // dejaba a /user/csrf-token sin req.csrfToken nunca — el propio
    // endpoint que debe entregar el token quedaba siempre en 500.
    return csrfProtectionDynamic(req, res, next)
  })
}

// =======================================================
// LÍMITE DE TASA GLOBAL
// =======================================================
//
// env.rateLimit existía con sus dos valores desde hacía tiempo y no lo consumía
// nadie: configuración que PARECE protección cuando uno lee el .env y no lo es.
// O se monta o se borra; dejarla ahí es lo peor de las dos opciones.
//
// El login ya tiene bloqueo por intentos, así que la fuerza bruta estaba
// cubierta. Lo que quedaba sin techo era todo lo demás: alta de cuentas,
// recuperación de contraseña, y cualquier endpoint autenticado.
//
// Es un piso, no un reemplazo: los límites finos siguen donde estaban —el chat
// de IA, las consultas, los pagos— porque cada uno protege otra cosa y con otro
// número.

app.use(env.apiPrefix, globalApiLimiter)

// =======================================================
// API ROUTES
// =======================================================

app.use(env.apiPrefix, apiRoutes)

// =======================================================
// CSRF ERROR HANDLER
// =======================================================

app.use(handleCsrfError)

// =======================================================
// 404 + GLOBAL ERROR HANDLER
// =======================================================

app.use(notFound)
app.use(errorHandler)

// =======================================================
// EXPORT
// =======================================================

export default app
