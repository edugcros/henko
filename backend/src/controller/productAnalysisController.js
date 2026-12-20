// 📁 src/controllers/productAnalysisController.js
import asyncHandler from 'express-async-handler'
import crypto from 'crypto'
import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'

import ProductAnalysisJob from '../models/productAnalysisJobModel.js'
import {
  buildClaimFilter,
  buildDueFilter,
  getProcessingLeaseMs,
} from '../services/productAnalysisLease.js'
import Product from '../models/productModel.js'
import AgentHeartbeat from '../models/agentHeartbeatModel.js'
import { getAiBudgetSnapshot, getAiUsageSnapshot } from '../services/ai/aiBudgetService.js'
import { notifyWishlistPromotions } from '../services/wishlistPromotionNotifierService.js'
import {
  getActorIdFromRequest,
  getUserIdFromRequest,
  isValidObjectId,
  resolveAuthorizedTenantFromRequest,
  toObjectId,
} from '../utils/requestContext.js'
import { escapeRegex } from '../utils/escapeRegex.js'
import { buildProductSku } from '../utils/slugService.js'
import { createProductRecord, PRODUCT_LIMIT_REACHED } from '../services/productCreationService.js'
import logger from '../../config/logger.js'
import { analyzeImage, analyzeProductImageFromUrl } from '../services/aiVisionService.js'
import { withNormalizedDraft } from '../services/autonomousProductBuilder.js'

// =====================================================
// CONSTANTES
// =====================================================

const JOB_STATUS = Object.freeze({
  PENDING: 'pending',
  SCHEDULED: 'scheduled',
  IMPORTED: 'imported',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'failed',
  APPROVED: 'approved',
  REJECTED: 'rejected',
})

const JOB_SOURCE = Object.freeze({
  MANUAL_UPLOAD: 'manual-upload',
  LOCAL_FOLDER_AGENT: 'local-folder-agent',
  API_IMPORT: 'api-import',
})

const ALLOWED_SOURCES = new Set(Object.values(JOB_SOURCE))

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

export const AUTO_PUBLISH_MIN_CONFIDENCE = Math.min(
  Math.max(Number(process.env.AI_AUTO_PUBLISH_MIN_CONFIDENCE || 0.9), 0),
  1,
)

const AUTO_PUBLISH_ENABLED =
  String(process.env.AI_AUTO_PUBLISH_ENABLED || 'false').toLowerCase() === 'true'

const SAFE_SORT_FIELDS = new Set(['createdAt', 'updatedAt', 'status', 'source', 'originalFilename'])

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '../../')

// =====================================================
// HELPERS
// =====================================================

const isAnalysisJobReusableAfterProductDeletion = async ({ job, tenantId }) => {
  if (!job) return false

  if (job.deletedAt) return true

  if (job.status === JOB_STATUS.REJECTED && !job.createdProductId) {
    return true
  }

  if (!job.createdProductId) {
    return false
  }

  const product = await Product.findOne({
    _id: job.createdProductId,
    tenantId,
    $or: [{ isDeleted: false }, { isDeleted: null }, { isDeleted: { $exists: false } }],
    deletedAt: { $exists: false },
  })
    .setOptions({ tenantId })
    .select('_id')
    .lean()

  return !product
}

export const markJobAsHidden = ({ job, userId = null, reason = '' }) => {
  job.isHidden = true
  job.hiddenAt = new Date()
  job.hiddenBy = userId || null
  job.hideReason = reason || 'Ocultado automáticamente.'
}

const isObjectId = value => isValidObjectId(value)

const createSha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex')

const ensureDir = async dir => {
  await fs.mkdir(dir, { recursive: true })
}

const getPublicBaseUrl = () => {
  return (
    normalizeString(process.env.PUBLIC_URL) ||
    normalizeString(process.env.API_PUBLIC_URL) ||
    normalizeString(process.env.BACKEND_PUBLIC_URL) ||
    ''
  )
}

const normalizeString = value => {
  if (typeof value !== 'string') return ''
  return value.trim()
}

const slugify = value => {
  const slug = normalizeString(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

  return slug || `producto-${Date.now()}`
}

const parseBoolean = value => {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return false
  return ['true', '1', 'yes', 'si', 'sí'].includes(value.toLowerCase())
}

const toNonNegativeNumberOrNull = value => {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

const pickFirstNonNegativeNumber = (...values) => {
  for (const value of values) {
    const parsed = toNonNegativeNumberOrNull(value)
    if (parsed !== null) return parsed
  }

  return null
}

const sanitizeStringArray = (value, { lower = false, maxItems = 30 } = {}) => {
  if (!Array.isArray(value)) return []

  return [
    ...new Set(
      value
        .map(item => normalizeString(String(item ?? '')))
        .filter(Boolean)
        .map(item => (lower ? item.toLowerCase() : item)),
    ),
  ].slice(0, maxItems)
}

const parseFutureDate = value => {
  if (!value) return null

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null

  return date
}

const parsePagination = query => {
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1)
  const rawLimit = Number.parseInt(query.limit, 10) || DEFAULT_LIMIT
  const limit = Math.min(Math.max(rawLimit, 1), MAX_LIMIT)
  const skip = (page - 1) * limit

  return { page, limit, skip }
}

const parseSort = query => {
  const requestedSort = normalizeString(query.sort) || '-createdAt'

  const direction = requestedSort.startsWith('-') ? -1 : 1
  const field = requestedSort.replace(/^-/, '')

  if (!SAFE_SORT_FIELDS.has(field)) {
    return { createdAt: -1 }
  }

  return { [field]: direction }
}

// Cruza el tenant resuelto por dominio (req.tenantId, que un header
// x-tenant-domain puede sobreescribir) contra el tenant real del usuario
// autenticado, igual que orderCtrl.js/paymentController.js/couponCtrl.js.
// Para agentes, authenticateAgent ya fija req.user.tenantId = req.tenantId,
// por lo que el cruce es un no-op y no afecta ese flujo.
const getTenantId = req => {
  const { tenantObjectId } = resolveAuthorizedTenantFromRequest(req, {
    requireUserTenant: true,
    missingTenantMessage: 'Tenant no resuelto.',
    missingUserTenantMessage: 'El usuario autenticado no tiene tenantId válido.',
    mismatchMessage: 'El usuario no pertenece al tenant resuelto por el dominio.',
    onMismatch: ({ domainTenantId, userTenantId }) => {
      logger.warn(
        `🚨 Tenant mismatch en análisis de imágenes | user=${getActorIdFromRequest(req, 'anonymous')} | userTenant=${userTenantId} | domainTenant=${domainTenantId} | ip=${req.ip} | endpoint=${req.method} ${req.originalUrl}`,
      )
    },
  })

  return tenantObjectId
}

const getUserId = req => {
  const userId = getUserIdFromRequest(req)

  if (!userId || !isObjectId(userId)) {
    return null
  }

  return toObjectId(userId)
}

const getRequestSource = req => {
  const source = normalizeString(req.body?.source) || JOB_SOURCE.LOCAL_FOLDER_AGENT

  if (!ALLOWED_SOURCES.has(source)) {
    return JOB_SOURCE.API_IMPORT
  }

  return source
}

export const sanitizeAnalysis = analysis => {
  if (!analysis || typeof analysis !== 'object') {
    return {
      titulo: '',
      categoria: '',
      subcategoria: '',
      marca: null,
      material: null,
      color: null,
      attributes: {},
      tags: [],
      descripcion: '',
      seoTitle: '',
      seoDescription: '',
      suggestedPrice: null,
      suggestedPriceRange: {
        min: null,
        max: null,
        currency: 'ARS',
      },
      confidence: 0,
      warnings: ['La IA no devolvió un análisis válido.'],
    }
  }

  const suggestedPriceRange =
    analysis.suggestedPriceRange && typeof analysis.suggestedPriceRange === 'object'
      ? {
          min:
            typeof analysis.suggestedPriceRange.min === 'number'
              ? analysis.suggestedPriceRange.min
              : null,
          max:
            typeof analysis.suggestedPriceRange.max === 'number'
              ? analysis.suggestedPriceRange.max
              : null,
          currency: analysis.suggestedPriceRange.currency || 'ARS',
        }
      : {
          min: null,
          max: null,
          currency: 'ARS',
        }

  return {
    titulo: normalizeString(analysis.titulo || analysis.title),
    categoria: normalizeString(analysis.categoria || analysis.category),
    subcategoria: normalizeString(analysis.subcategoria || analysis.subcategory),
    marca:
      analysis.marca || analysis.brand ? normalizeString(analysis.marca || analysis.brand) : null,
    title: normalizeString(analysis.title || analysis.titulo),
    category: normalizeString(analysis.category || analysis.categoria),
    subcategory: normalizeString(analysis.subcategory || analysis.subcategoria),
    brand:
      analysis.brand || analysis.marca ? normalizeString(analysis.brand || analysis.marca) : null,
    material: analysis.material ? normalizeString(analysis.material) : null,
    color: analysis.color || analysis.mainColor || null,
    attributes:
      analysis.attributes && typeof analysis.attributes === 'object'
        ? analysis.attributes
        : analysis.atributos && typeof analysis.atributos === 'object'
          ? analysis.atributos
          : {},
    tags: Array.isArray(analysis.tags)
      ? analysis.tags
          .map(tag => normalizeString(tag))
          .filter(Boolean)
          .slice(0, 30)
      : [],
    descripcion: normalizeString(analysis.descripcion || analysis.description),
    description: normalizeString(analysis.description || analysis.descripcion),
    // aiVisionService devuelve el SEO anidado en `seo` (metaTitle /
    // metaDescription), nunca como claves planas: leer solo analysis.seoTitle
    // dejaba estos dos campos siempre vacíos. Se mantiene la clave plana
    // primero por si algún caller la pasa así.
    // El slice respeta los maxlength del modelo (180 / 300); metaDescription
    // admite hasta 320 en el servicio y sin recortar rompería la validación.
    seoTitle: normalizeString(analysis.seoTitle || analysis.seo?.metaTitle).slice(0, 180),
    seoDescription: normalizeString(analysis.seoDescription || analysis.seo?.metaDescription).slice(
      0,
      300,
    ),
    suggestedPrice:
      typeof analysis.suggestedPrice === 'number'
        ? analysis.suggestedPrice
        : typeof analysis.precio_sugerido === 'number'
          ? analysis.precio_sugerido
          : null,
    suggestedPriceRange,
    confidence:
      typeof analysis.confidence === 'number' ? Math.min(Math.max(analysis.confidence, 0), 1) : 0,
    warnings: Array.isArray(analysis.warnings)
      ? analysis.warnings.map(warning => normalizeString(warning)).filter(Boolean)
      : [],
    hasVariants: Boolean(analysis.hasVariants),
    // El modelo que hizo el análisis. El esquema lo tiene (analysis.source)
    // pero se descartaba acá, y el producto creado desde el análisis no sabía
    // de qué modelo salió.
    source: normalizeString(analysis.source || analysis.model).slice(0, 120) || null,
  }
}

export const canAutoPublishAnalysis = analysis => {
  const price = pickFirstNonNegativeNumber(
    analysis?.suggestedPrice,
    analysis?.precio_sugerido,
    analysis?.suggestedPriceRange?.min,
  )

  const material = normalizeString(
    analysis?.material || analysis?.attributes?.material || analysis?.atributos?.material,
  )

  return Boolean(
    AUTO_PUBLISH_ENABLED &&
    analysis &&
    analysis.confidence >= AUTO_PUBLISH_MIN_CONFIDENCE &&
    normalizeString(analysis.titulo || analysis.title) &&
    normalizeString(analysis.categoria || analysis.category) &&
    price !== null &&
    material &&
    !analysis.needsReview &&
    !analysis.requiresHumanReview &&
    analysis.aiProcessed !== false,
  )
}

/**
 * Adapter de storage.
 *
 * En producción, reemplazá esta función por tu servicio real:
 * - Cloudinary
 * - S3
 * - R2
 * - Supabase Storage
 * - storage local controlado
 *
 * La idea es que este controller no dependa de Cloudinary directamente.
 */
export const uploadImageToStorage = async ({ file, tenantId }) => {
  if (!file) {
    throw new Error('Archivo requerido para subir imagen')
  }

  if (file.secure_url) return { url: file.secure_url, publicId: file.public_id || '' }
  if (file.url) return { url: file.url, publicId: file.public_id || '' }
  if (file.path && /^https?:\/\//i.test(file.path)) {
    return { url: file.path, publicId: file.public_id || '' }
  }

  if (!file.buffer) {
    throw new Error('No se pudo obtener buffer de imagen')
  }

  const { cloudinaryUploadThemeAsset, storageUnavailableError, usesCloudinaryStorage } =
    await import('../utils/cloudinary.js')
  const folder = `product-analysis/${tenantId}`

  if (usesCloudinaryStorage()) {
    try {
      const uploaded = await cloudinaryUploadThemeAsset(file.buffer, folder)

      return {
        url: uploaded.url,
        publicId: uploaded.public_id,
      }
    } catch (error) {
      // Sin disco de respaldo: el trabajo guardaría una dirección que deja de existir
      // con el próximo reinicio, y el análisis programado no encontraría la imagen.
      logger.error('[ProductAnalysis] Cloudinary no aceptó la imagen del análisis', {
        tenantId: tenantId?.toString(),
        error: error.message,
      })
      throw storageUnavailableError(error)
    }
  }

  const extension = path.extname(file.originalname || '').toLowerCase() || '.jpg'
  const safeName = `${Date.now()}-${crypto.randomUUID()}${extension}`
  const relativePath = path.posix.join('product-analysis', String(tenantId), safeName)
  const folderAbs = path.join(rootDir, 'uploads', 'product-analysis', String(tenantId))
  const fileAbs = path.join(folderAbs, safeName)

  await ensureDir(folderAbs)
  await fs.writeFile(fileAbs, file.buffer)

  const baseUrl = getPublicBaseUrl()
  if (!baseUrl) {
    // Sin código, este error caía en el comodín AI_ANALYSIS_FAILED de
    // productRoute.js y se le presentaba al comercio como "Error al analizar
    // la imagen con IA": el análisis puede haber salido perfecto y lo que
    // falta es configuración de storage. Se llega acá con STORAGE_DRIVER
    // distinto de cloudinary y sin URL pública para servir ese archivo.
    const error = new Error(
      'Falta configurar el almacenamiento de imágenes: definí PUBLIC_URL (o API_PUBLIC_URL / BACKEND_PUBLIC_URL) para servir las imágenes locales, o configurá Cloudinary.',
    )
    error.code = 'STORAGE_PUBLIC_URL_MISSING'
    error.statusCode = 503
    throw error
  }

  return {
    url: `${baseUrl}/uploads/${relativePath}`.replace(/([^:]\/)\/+/g, '$1'),
    publicId: relativePath,
  }
}

/**
 * Registra en ProductAnalysisJob una imagen analizada desde el dropzone
 * manual de AddProduct (POST /product/analyze-visual), para que quede
 * con la misma trazabilidad/historial que las imágenes que trae el
 * watcher local. NO vuelve a llamar a la IA: reutiliza el análisis que
 * el caller ya obtuvo, para no duplicar el costo/latencia de Gemini.
 * Nunca debe romper el flujo interactivo si falla: devuelve null.
 */
export const recordManualAnalysisJob = async ({
  tenantId,
  userId = null,
  file,
  originalFilename,
  analysis,
  jobId = null,
}) => {
  if (!tenantId || !file?.buffer) return null

  try {
    const sanitizedAnalysis = sanitizeAnalysis(analysis)

    // sanitizeAnalysis recorta variantes, ficha técnica, SEO y logística.
    // Guardamos además la salida cruda para que import-to-add-product pueda
    // devolverla y AddProduct autocomplete el formulario sin gastar una
    // segunda llamada a la IA sobre una imagen ya analizada.
    const rawAnalysis = analysis && typeof analysis === 'object' ? analysis : null

    // Si AddProduct está analizando un job que ya existe en la cola, hay
    // que actualizar ESE job — no crear otro. Sin esto quedaban dos
    // registros del mismo producto: el original (que la página de
    // programación mostraba en "historial") y un duplicado creado acá
    // (que aparecía en "para revisar").
    if (jobId && isObjectId(jobId)) {
      const tracked = await ProductAnalysisJob.findOne({ _id: jobId, tenantId })

      if (tracked && !tracked.deletedAt) {
        tracked.status = JOB_STATUS.COMPLETED
        tracked.analysis = sanitizedAnalysis
        // analysisRaw es Mixed y select:false — sin markModified, mongoose
        // no incluye el cambio en el $set del save().
        tracked.analysisRaw = rawAnalysis
        tracked.markModified('analysisRaw')
        tracked.processedAt = new Date()
        tracked.error = undefined
        tracked.failedAt = undefined
        await tracked.save()
        return tracked
      }
    }

    // productImgResize reemplaza file.buffer por la versión WebP y deja
    // el archivo tal cual llegó en originalBuffer. Hay que hashear el
    // original: si no, la misma foto hashea distinto según por dónde
    // entró y la deduplicación por imageHash nunca matchea.
    const imageHash = createSha256(file.originalBuffer || file.buffer)

    const existing = await ProductAnalysisJob.findOne({ tenantId, imageHash })

    if (existing) {
      existing.status = JOB_STATUS.COMPLETED
      existing.analysis = sanitizedAnalysis
      existing.analysisRaw = rawAnalysis
      existing.markModified('analysisRaw')
      existing.processedAt = new Date()
      existing.error = undefined
      existing.failedAt = undefined
      await existing.save()
      return existing
    }

    const storedImage = await uploadImageToStorage({ file, tenantId })

    return await ProductAnalysisJob.create({
      tenantId,
      source: JOB_SOURCE.MANUAL_UPLOAD,
      originalFilename: normalizeString(originalFilename) || `image-${Date.now()}`,
      imageUrl: storedImage.url,
      imagePublicId: storedImage.publicId,
      imageHash,
      status: JOB_STATUS.COMPLETED,
      analysis: sanitizedAnalysis,
      analysisRaw: rawAnalysis,
      processedAt: new Date(),
      createdBy: userId,
      metadata: {
        mimeType: file.mimetype,
        size: file.buffer.length,
        autoAnalyze: true,
        autoSaveProduct: false,
        autoPublishProduct: false,
      },
    })
  } catch (error) {
    logger.warn('[ProductAnalysis] No se pudo registrar el job de subida manual', {
      tenantId: String(tenantId),
      error: error.message,
    })
    return null
  }
}

const analyzeAndPersistJob = async ({ jobId, tenantId, file = null }) => {
  const now = new Date()

  let job = await ProductAnalysisJob.findOneAndUpdate(
    buildClaimFilter({ jobId, tenantId, now }),
    {
      $set: {
        status: JOB_STATUS.PROCESSING,
        startedAt: now,
        processingLeaseExpiresAt: new Date(now.getTime() + getProcessingLeaseMs()),
      },
      $unset: {
        error: 1,
        failedAt: 1,
      },
    },
    {
      returnDocument: 'after',
    },
  )

  if (!job) {
    job = await ProductAnalysisJob.findOne({ _id: jobId, tenantId })
    if (!job) {
      throw new Error('Job de análisis no encontrado')
    }

    logger.info('[ProductAnalysis] Job no reclamado para análisis', {
      tenantId: tenantId.toString(),
      jobId: job._id.toString(),
      status: job.status,
      deleted: Boolean(job.deletedAt),
    })
    return job
  }

  try {
    let rawAnalysis

    if (file?.buffer) {
      rawAnalysis = await analyzeImage(file.buffer, file.mimetype, tenantId)
    } else {
      rawAnalysis = await analyzeProductImageFromUrl({ tenantId, imageUrl: job.imageUrl })
    }

    if (!rawAnalysis || rawAnalysis.aiProcessed === false) {
      const error = new Error('El proveedor de IA no produjo un análisis válido')
      error.code = 'AI_ANALYSIS_FAILED'
      throw error
    }

    const analysis = sanitizeAnalysis(rawAnalysis)

    job.status = JOB_STATUS.COMPLETED
    job.analysis = analysis
    // Idem recordManualAnalysisJob: la salida cruda alimenta el
    // autocompletado de AddProduct vía import-to-add-product. Este es el
    // camino que corre cuando el job llega por su hora programada.
    job.analysisRaw = rawAnalysis && typeof rawAnalysis === 'object' ? rawAnalysis : null
    job.markModified('analysisRaw')
    job.processedAt = new Date()
    job.failedAt = undefined
    job.error = undefined
    // El permiso se libera al llegar a un estado terminal: dejarlo puesto haría
    // que un job ya resuelto siguiera figurando como reclamable al vencer.
    job.processingLeaseExpiresAt = null

    await job.save()

    if (job.autoCreateProduct && !job.createdProductId) {
      const publish =
        job.autoPublishProduct &&
        canAutoPublishAnalysis({
          ...rawAnalysis,
          ...analysis,
        })

      if (job.autoPublishProduct && !publish) {
        logger.warn('[ProductAnalysis] Auto-publicación bloqueada por calidad insuficiente', {
          tenantId: tenantId.toString(),
          jobId: job._id.toString(),
          confidence: analysis.confidence,
          minimumConfidence: AUTO_PUBLISH_MIN_CONFIDENCE,
        })
      }

      try {
        await createProductFromAnalysisJob({
          job,
          userId: job.createdBy || null,
          publish,
        })
      } catch (creationError) {
        // Sin lugar en el plan, el análisis igual sirve: queda terminado para crear el
        // producto a mano cuando haya lugar. Marcarlo fallido tiraría el trabajo (y los
        // créditos) que ya se gastaron en la imagen.
        if (creationError?.code !== PRODUCT_LIMIT_REACHED) throw creationError

        job.analysis?.warnings?.push(creationError.message)
        await job.save()
        logger.warn('[ProductAnalysis] Alta automática salteada: plan sin lugar', {
          tenantId: tenantId.toString(),
          jobId: job._id.toString(),
          limit: creationError.limit,
        })
      }
    }

    logger.info('[ProductAnalysis] Análisis completado', {
      tenantId: tenantId.toString(),
      jobId: job._id.toString(),
      confidence: analysis.confidence,
    })

    return job
  } catch (error) {
    job.status = JOB_STATUS.FAILED
    job.error = {
      message: error.message,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
      code: error.code || 'AI_ANALYSIS_FAILED',
      retryable: error.retryable === true,
    }
    job.failedAt = new Date()
    job.processingLeaseExpiresAt = null

    await job.save()

    logger.error('[ProductAnalysis] Error analizando imagen', {
      tenantId: tenantId.toString(),
      jobId: job._id.toString(),
      error: error.message,
    })

    return job
  }
}

const releaseOrAnalyzeScheduledJob = async payload => {
  const job = await ProductAnalysisJob.findOne({
    _id: payload.jobId,
    tenantId: payload.tenantId,
  })

  if (!job) {
    throw new Error('Job programado no encontrado')
  }

  if (job.deletedAt || job.status === JOB_STATUS.REJECTED) {
    logger.info('[ProductAnalysis] Job programado omitido porque fue eliminado o rechazado', {
      tenantId: payload.tenantId?.toString(),
      jobId: payload.jobId?.toString(),
      status: job.status,
    })
    return job
  }

  if (job.metadata?.autoAnalyze === false) {
    // Se cumplió el plazo programado. /admin/product-analysis solo se
    // ocupa de programar — la IA nunca corre acá en background. Lo único
    // que hace el scheduler es liberar el job a 'pending' para que
    // aparezca en la bandeja de AddProduct.js (fetchAgentQueue ya lo
    // filtra por status pending/scheduled/completed + autoAnalyze===false).
    // El análisis lo dispara recién el navegador del admin al abrirlo ahí.
    if (job.status !== JOB_STATUS.PENDING) {
      job.status = JOB_STATUS.PENDING
      await job.save()
    }

    logger.info(
      '[ProductAnalysis] Job programado liberado a AddProduct (sin analizar en background)',
      {
        tenantId: payload.tenantId?.toString(),
        jobId: payload.jobId?.toString(),
      },
    )

    return job
  }

  return analyzeAndPersistJob(payload)
}

const scheduleAnalysisJob = payload => {
  const delayMs = Math.max(
    0,
    payload.scheduledAt ? new Date(payload.scheduledAt).getTime() - Date.now() : 0,
  )

  const run = () => {
    releaseOrAnalyzeScheduledJob(payload).catch(error => {
      logger.error('[ProductAnalysis] Error fatal en job background', {
        tenantId: payload.tenantId?.toString(),
        jobId: payload.jobId?.toString(),
        error: error.message,
      })
    })
  }

  if (delayMs > 0 && delayMs <= 2147483647) {
    const timer = setTimeout(run, delayMs)
    if (typeof timer.unref === 'function') timer.unref()
    return
  }

  if (delayMs > 2147483647) {
    logger.info(
      '[ProductAnalysis] Job programado a largo plazo; se procesará por scheduler periódico',
      {
        tenantId: payload.tenantId?.toString(),
        jobId: payload.jobId?.toString(),
        scheduledAt: payload.scheduledAt,
      },
    )
    return
  }

  setImmediate(run)
}

// Cuántos jobs "vencidos" se procesan de verdad en simultáneo por tanda.
// Sin este tope, un barrido de cientos de imágenes (bulk import) dispararía
// esa misma cantidad de llamadas a Gemini/Cloudinary a la vez. No usamos
// Redis/BullMQ para esto (ver nota en releaseOrAnalyzeScheduledJob más
// arriba del archivo): Redis quedó descartado en este proyecto por
// cierres de socket recurrentes en Render. Esto logra el mismo objetivo
// (concurrencia acotada) con el patrón que este proyecto ya usa en
// producción para trabajos en background (setInterval + Mongo), sin
// agregar una dependencia de infraestructura que ya demostró fallar acá.
const schedulerConcurrency = Math.max(
  1,
  Number.parseInt(process.env.PRODUCT_ANALYSIS_SCHEDULER_CONCURRENCY, 10) || 5,
)

const processJobsWithBoundedConcurrency = async jobs => {
  for (let i = 0; i < jobs.length; i += schedulerConcurrency) {
    const batch = jobs.slice(i, i + schedulerConcurrency)

    await Promise.allSettled(
      batch.map(job =>
        releaseOrAnalyzeScheduledJob({
          jobId: job._id,
          tenantId: job.tenantId,
          originalFilename: job.originalFilename,
        }).catch(error => {
          logger.error('[ProductAnalysis] Error procesando job del barrido', {
            jobId: String(job._id),
            tenantId: String(job.tenantId),
            error: error.message,
          })
        }),
      ),
    )
  }
}

const processDueScheduledJobs = async ({ tenantId = null, limit = 10 } = {}) => {
  const jobs = await ProductAnalysisJob.find(buildDueFilter({ tenantId }))
    .sort({ scheduledAt: 1 })
    .limit(limit)
    .setOptions(
      tenantId ? {} : { ignoreTenant: true, platformScope: 'worker:product-analysis-scheduler' },
    )

  // Fire-and-forget con concurrencia acotada: no bloquea al caller (ni el
  // setInterval del scheduler, ni el botón "Ejecutar barrido ahora")
  // esperando a que termine de analizar cada imagen una por una.
  processJobsWithBoundedConcurrency(jobs).catch(error => {
    logger.error('[ProductAnalysis] Error fatal en barrido de jobs', {
      error: error.message,
    })
  })

  return jobs.length
}

export const readJobImageBuffer = async job => {
  if (job.imagePublicId) {
    const uploadsDir = path.join(rootDir, 'uploads')
    const localPath = path.resolve(uploadsDir, job.imagePublicId)

    if (localPath.startsWith(uploadsDir)) {
      try {
        return await fs.readFile(localPath)
      } catch (error) {
        logger.warn('[ProductAnalysis] Imagen local no encontrada, intentando por URL', {
          jobId: job._id.toString(),
          imagePublicId: job.imagePublicId,
          error: error.message,
        })
      }
    }
  }

  if (!job.imageUrl) {
    throw new Error('El job no tiene imagen asociada')
  }

  const response = await fetch(job.imageUrl)

  if (!response.ok) {
    throw new Error(`No se pudo descargar la imagen del job: ${response.status}`)
  }

  return Buffer.from(await response.arrayBuffer())
}

const deleteJobImageFromStorage = async job => {
  const publicId = normalizeString(job?.imagePublicId)

  if (!publicId) {
    return { deleted: false, storage: 'none' }
  }

  const uploadsDir = path.resolve(rootDir, 'uploads')
  const localPath = path.resolve(uploadsDir, publicId)
  const imageUrl = normalizeString(job?.imageUrl)
  const isInsideUploads =
    localPath === uploadsDir || localPath.startsWith(`${uploadsDir}${path.sep}`)
  const isLocalAsset =
    isInsideUploads && (imageUrl.includes('/uploads/') || Boolean(path.extname(publicId)))

  if (isLocalAsset) {
    try {
      await fs.unlink(localPath)
      return { deleted: true, storage: 'local' }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { deleted: false, storage: 'local-missing' }
      }

      throw error
    }
  }

  const { cloudinaryDeleteImg } = await import('../utils/cloudinary.js')
  const result = await cloudinaryDeleteImg(publicId)

  if (!result?.success) {
    throw new Error(`No se pudo eliminar la imagen almacenada: ${result?.result || 'sin detalle'}`)
  }

  return {
    deleted: true,
    storage: 'cloudinary',
    result: result.result,
  }
}

const schedulerEnabled = process.env.PRODUCT_ANALYSIS_SCHEDULER_ENABLED !== 'false'
const schedulerIntervalMs = Math.max(
  Number.parseInt(process.env.PRODUCT_ANALYSIS_SCHEDULER_INTERVAL_MS, 10) || 60000,
  10000,
)
// Cuántos jobs vencidos se toman por tick del scheduler. Con carga de
// bulk import (cientos/miles de imágenes) conviene subirlo por env sin
// tocar código — el límite real de simultaneidad lo pone
// schedulerConcurrency, no este número.
const schedulerBatchSize = Math.max(
  1,
  Number.parseInt(process.env.PRODUCT_ANALYSIS_SCHEDULER_BATCH_SIZE, 10) || 20,
)

if (schedulerEnabled && process.env.NODE_ENV !== 'test') {
  setInterval(() => {
    processDueScheduledJobs({ limit: schedulerBatchSize }).catch(error => {
      logger.error('[ProductAnalysis] Error procesando cola programada', {
        error: error.message,
      })
    })
  }, schedulerIntervalMs)
}

export const buildProductDraftFromJob = ({ job, overrides = {}, userId }) => {
  const analysis = job.analysis || {}

  const titulo =
    normalizeString(overrides.titulo) ||
    normalizeString(analysis.titulo) ||
    normalizeString(job.originalFilename).replace(/\.[^/.]+$/, '') ||
    'Producto sin título'

  const descripcion =
    normalizeString(overrides.descripcion) ||
    normalizeString(analysis.descripcion) ||
    'Descripción pendiente de revisión.'

  const price =
    pickFirstNonNegativeNumber(
      overrides.price,
      overrides.precio,
      analysis.suggestedPrice,
      analysis.precio_sugerido,
      analysis.suggestedPriceRange?.min,
    ) || 0

  const category = normalizeString(overrides.categoria) || normalizeString(analysis.categoria)
  const subcategory =
    normalizeString(overrides.subcategoria) || normalizeString(analysis.subcategoria)
  const brand = normalizeString(overrides.marca) || normalizeString(analysis.marca) || 'Sin marca'
  const material =
    normalizeString(overrides.material) ||
    normalizeString(overrides.attributes?.material) ||
    normalizeString(overrides.atributos?.material) ||
    normalizeString(analysis.material) ||
    normalizeString(analysis.attributes?.material) ||
    normalizeString(analysis.atributos?.material)
  const color =
    normalizeString(overrides.color) ||
    normalizeString(overrides.attributes?.color) ||
    normalizeString(overrides.atributos?.color) ||
    normalizeString(analysis.color) ||
    normalizeString(analysis.attributes?.color) ||
    normalizeString(analysis.atributos?.color) ||
    normalizeString(analysis.color)
  const safeJobSuffix = String(job._id || Date.now()).slice(-8)

  /**
   * Este payload debe adaptarse a tu productModel real.
   * Uso campos comunes que vos venís usando:
   * - title
   * - description
   * - price
   * - images
   * - categoria
   * - subcategoria
   * - marca
   * - tags
   * - tenantId
   * - status
   * - visibility
   */
  // El SKU que cargó una persona (al aprobar, o el que mandó el agente de
  // escritorio al importar) manda; si no hay, se genera como en createProduct
  // (ver buildProductSku).
  const manualSku = normalizeString(overrides.sku || job.metadata?.sku).toUpperCase()

  return {
    tenantId: job.tenantId,

    title: titulo,
    slug: `${slugify(titulo)}-${safeJobSuffix}`,
    sku: manualSku || buildProductSku({ title: titulo, tenantId: job.tenantId }),
    description: descripcion,

    price,
    compareAtPrice: price,
    currency: analysis.suggestedPriceRange?.currency || 'ARS',

    images: [
      {
        public_id:
          job.imagePublicId || `product-analysis/${job.tenantId}/${job.imageHash || job._id}`,
        url: job.imageUrl,
        alt: titulo,
        isMain: true,
        order: 0,
        tenantId: job.tenantId,
      },
    ],

    categoria: category || 'Sin categoría',
    subcategoria: subcategory || 'Sin subcategoría',
    marca: brand,

    tags: sanitizeStringArray(Array.isArray(overrides.tags) ? overrides.tags : analysis.tags, {
      lower: true,
      maxItems: 30,
    }),

    atributos: {
      ...(analysis.attributes || {}),
      ...(overrides.attributes && typeof overrides.attributes === 'object'
        ? overrides.attributes
        : {}),
      ...(material ? { material } : {}),
      ...(color ? { color } : {}),
    },

    seo: {
      metaTitle:
        normalizeString(overrides.seoTitle) || normalizeString(analysis.seoTitle) || undefined,
      metaDescription:
        normalizeString(overrides.seoDescription) ||
        normalizeString(analysis.seoDescription) ||
        undefined,
    },

    status: 'draft',
    visibility: 'hidden',

    stock: pickFirstNonNegativeNumber(overrides.stock, analysis.stock, 0) || 0,

    iaGenerated: true,
    aiOriginalOutput: analysis,
    aiConfidence: analysis.confidence ?? null,
    // El modelo, como en createProduct. job.source es otra cosa: de dónde
    // vino la imagen (p. ej. 'local-folder-agent'); queda solo si el análisis
    // no lo dice.
    aiSource: analysis.source || analysis.model || job.source,
    aiImageHash: job.imageHash,
    aiNeedsReview: true,
    // Sin el vínculo, borrar el análisis no desenganchaba este producto
    // (deleteAnalysisJob busca por aiAgentJobId) y el alta desde el panel no
    // podía reconocer que ese análisis ya tenía producto (createProduct).
    aiAgentJobId: job._id,
    createdBy: userId || job.createdBy || null,
  }
}

// Errores de la imagen que conviene reintentar (502) y los que son de la
// imagen que mandó el usuario (400). El resto es un 500.
const RETRYABLE_IMAGE_ERRORS = new Set([
  'GEMINI_TIMEOUT',
  'EMPTY_AI_RESPONSE',
  'IMAGE_DOWNLOAD_FAILED',
])

const CLIENT_IMAGE_ERRORS = new Set([
  'INVALID_IMAGE_BUFFER',
  'EMPTY_IMAGE_BUFFER',
  'EMPTY_IMAGE',
  'IMAGE_TOO_LARGE',
  'INVALID_IMAGE_MIME',
  'INVALID_IMAGE_URL',
  'INVALID_IMAGE_PROTOCOL',
  'INVALID_IMAGE_SIGNATURE',
  'BLOCKED_IMAGE_HOST',
  'BLOCKED_PRIVATE_IMAGE_HOST',
  'BLOCKED_PRIVATE_IMAGE_IP',
  'IMAGE_HOST_RESOLUTION_FAILED',
])

/**
 * La respuesta HTTP de un análisis de imagen que falló: código y cuerpo.
 *
 * @returns {{ status: number, body: { success: false, code: string, message: string } }}
 */
export const describeVisualAnalysisError = error => {
  const code = error?.code || 'AI_ANALYSIS_FAILED'

  if (code === 'AI_USAGE_LIMIT_EXCEEDED') {
    return { status: 429, body: { success: false, code, message: error.message } }
  }

  // Config del servidor que impide completar el pedido aunque la IA haya
  // respondido bien (no hay dónde publicar la imagen analizada, o Cloudinary no
  // la aceptó y se puede reintentar). El mensaje ya dice qué pasó, así que se pasa tal cual en vez de
  // disfrazarlo de fallo del proveedor de IA.
  if (code === 'STORAGE_PUBLIC_URL_MISSING' || code === 'STORAGE_UNAVAILABLE') {
    return {
      status: error.statusCode || 503,
      body: { success: false, code, message: error.message },
    }
  }

  // Un fallo de configuración del proveedor (key ausente o malformada) no es
  // un error del request: sin el código, en producción solo se ve un 500 opaco
  // y no hay forma de saber qué arreglar.
  if (code === 'AI_PROVIDER_DISABLED' || code === 'AI_PROVIDER_KEY_MALFORMED') {
    return {
      status: 503,
      body: {
        success: false,
        code,
        message: 'El proveedor de IA no está configurado correctamente en el servidor',
      },
    }
  }

  let status = 500
  if (RETRYABLE_IMAGE_ERRORS.has(code)) status = 502
  else if (CLIENT_IMAGE_ERRORS.has(code)) status = 400

  // El mensaje va tal cual (buildProviderError lo arma con la causa real) para
  // que el frontend pueda mostrarlo sin depender de mirar el log del backend.
  return {
    status,
    body: { success: false, code, message: error?.message || 'Error al analizar la imagen con IA' },
  }
}

/**
 * POST /product/analyze-visual: el análisis de la foto que se sube en
 * AddProduct. Responde el análisis con el borrador para el formulario y deja
 * el trabajo registrado en la cola (recordManualAnalysisJob).
 */
export const analyzeVisualProduct = asyncHandler(async (req, res) => {
  const { file } = req
  const tenantId = req.user?.tenantId

  if (!file) {
    return res.status(400).json({
      success: false,
      message: 'No se subió imagen',
    })
  }

  try {
    const analysis = await analyzeImage(file.buffer, file.mimetype, tenantId)

    const job = await recordManualAnalysisJob({
      tenantId,
      userId: req.user?._id || req.user?.id || null,
      file,
      originalFilename: file.originalname,
      analysis,
      // AddProduct manda el id cuando está analizando un job que ya está en
      // la cola, para que se actualice ese y no se cree un duplicado del
      // mismo producto.
      jobId: req.body?.jobId || null,
    })

    return res.json({
      success: true,
      // Con el borrador para el formulario: el mismo que recibe el import de
      // un análisis de la cola (ver withNormalizedDraft).
      data: withNormalizedDraft(analysis, {
        onError: error =>
          logger.warn('[ANALYZE VISUAL] No se pudo normalizar el análisis', {
            error: error.message,
          }),
      }),
      jobId: job?._id || null,
    })
  } catch (error) {
    logger.error('[ANALYZE VISUAL ERROR]', {
      code: error.code || 'UNKNOWN',
      name: error.name,
      message: error.message,
      status: error.status ?? error.statusCode ?? null,
      tenantId,
      mimeType: file.mimetype,
      imageBytes: file.buffer?.length ?? 0,
      stack: error.stack,
    })

    const { status, body } = describeVisualAnalysisError(error)
    return res.status(status).json(body)
  }
})

export const createProductFromAnalysisJob = async ({
  job,
  overrides = {},
  userId = null,
  publish = false,
}) => {
  if (job.createdProductId) return null

  const productPayload = buildProductDraftFromJob({
    job,
    overrides,
    userId,
  })

  if (publish) {
    productPayload.status = 'active'
    productPayload.visibility = 'visible'
    productPayload.aiNeedsReview = false
  }

  // Por el mismo servicio que el alta del panel: slug único, aviso al catálogo
  // del agente de IA, plantilla de la subcategoría, y si ese análisis ya tiene
  // producto (aiAgentJobId), se usa ese en vez de crear otro. Antes era un
  // Product.create pelado.
  const { product } = await createProductRecord({
    tenantId: job.tenantId,
    userId,
    data: productPayload,
  })

  job.status = JOB_STATUS.APPROVED
  job.createdProductId = product._id
  job.approvedAt = new Date()
  job.approvedBy = userId

  markJobAsHidden({
    job,
    userId,
    reason: publish
      ? 'Producto auto-publicado desde análisis IA.'
      : 'Producto auto-creado como borrador desde análisis IA.',
  })

  await job.save()

  return product
}

const ensureJobBelongsToTenant = async ({ jobId, tenantId, select = null }) => {
  if (!isObjectId(jobId)) {
    const error = new Error('ID de análisis inválido')
    error.statusCode = 400
    throw error
  }

  let query = ProductAnalysisJob.findOne({
    _id: jobId,
    tenantId,
  })

  if (select) query = query.select(select)

  const job = await query

  if (!job) {
    const error = new Error('Análisis no encontrado para este comercio')
    error.statusCode = 404
    throw error
  }

  return job
}

// =====================================================
// CONTROLLERS
// =====================================================

/**
 * PATCH /api/product-analysis/:jobId/hide
 *
 * Oculta un análisis de la bandeja principal sin eliminarlo.
 */
export const hideAnalysisJob = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)
  const userId = getUserId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  if (job.deletedAt) {
    return res.status(404).json({
      success: false,
      message: 'El análisis fue eliminado.',
    })
  }

  if (job.isHidden) {
    return res.status(200).json({
      success: true,
      message: 'El análisis ya estaba oculto.',
      job,
    })
  }

  markJobAsHidden({
    job,
    userId,
    reason: normalizeString(req.body?.reason) || 'Ocultado manualmente por administrador.',
  })

  await job.save()

  return res.status(200).json({
    success: true,
    message: 'Análisis ocultado correctamente.',
    job,
  })
})

/**
 * PATCH /api/product-analysis/:jobId/unhide
 *
 * Restaura un análisis oculto a la bandeja principal.
 */
export const unhideAnalysisJob = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  if (job.deletedAt) {
    return res.status(404).json({
      success: false,
      message: 'El análisis fue eliminado.',
    })
  }

  job.isHidden = false
  job.hiddenAt = null
  job.hiddenBy = null
  job.hideReason = ''

  await job.save()

  return res.status(200).json({
    success: true,
    message: 'Análisis restaurado correctamente.',
    job,
  })
})

/**
 * POST /api/product-analysis/import
 *
 * Recibe una imagen desde:
 * - admin manual
 * - agente local watcher
 * - API externa
 *
 * Requiere:
 * - resolveTenantByDomain antes de este controller
 * - authMiddleware/isAdmin o apiKeyMiddleware antes de este controller
 * - multer.single('image')
 */
export const importImageForAnalysis = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)
  const userId = getUserId(req)
  const file = req.file

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto. Verificá x-tenant-domain o el dominio del request.',
    })
  }

  if (!file) {
    return res.status(400).json({
      success: false,
      message: 'Imagen requerida. Enviar archivo en el campo multipart "image".',
    })
  }

  if (!file.buffer || !Buffer.isBuffer(file.buffer)) {
    return res.status(400).json({
      success: false,
      message: 'El archivo debe llegar en memoria. Revisá configuración de multer.memoryStorage().',
    })
  }

  const originalFilename =
    normalizeString(req.body?.originalFilename) ||
    normalizeString(file.originalname) ||
    `image-${Date.now()}`

  const imageHash = createSha256(file.buffer)
  const source = getRequestSource(req)
  // /admin/product-analysis (source: manual-upload) solo programa — nunca
  // debe poder disparar análisis IA en el backend, sin importar qué mande
  // el body. Esto se refuerza acá, no solo en el frontend, porque el
  // endpoint es alcanzable directo por API.
  const autoAnalyze =
    source === JOB_SOURCE.MANUAL_UPLOAD
      ? false
      : req.body?.autoAnalyze === undefined
        ? true
        : parseBoolean(req.body.autoAnalyze)
  const scheduledAt = parseFutureDate(req.body?.scheduledAt)
  const shouldSchedule = Boolean(scheduledAt && scheduledAt.getTime() > Date.now())
  const autoCreateProduct = parseBoolean(req.body?.autoCreateProduct)
  const autoPublishProduct = parseBoolean(req.body?.autoPublishProduct)
  const autoSaveProduct = parseBoolean(req.body?.autoSaveProduct)

  const existing = await ProductAnalysisJob.findOne({
    tenantId,
    imageHash,
  })

  if (existing) {
    const canRetryExistingAnalysis =
      autoAnalyze &&
      existing.status === JOB_STATUS.FAILED &&
      existing.error?.retryable === true &&
      !existing.deletedAt

    if (canRetryExistingAnalysis) {
      const retriedJob = await analyzeAndPersistJob({
        jobId: existing._id,
        tenantId,
        file: {
          buffer: Buffer.from(file.buffer),
          mimetype: file.mimetype,
        },
      })
      const retrySucceeded =
        retriedJob.status === JOB_STATUS.COMPLETED || retriedJob.status === JOB_STATUS.APPROVED

      return res.status(retrySucceeded ? 200 : retriedJob.error?.retryable ? 503 : 422).json({
        success: retrySucceeded,
        code: retrySucceeded ? undefined : retriedJob.error?.code,
        message: retrySucceeded
          ? 'Imagen reanalizada correctamente.'
          : retriedJob.error?.message || 'La IA no pudo completar el reanálisis.',
        job: retriedJob,
      })
    }

    const isDiscardedLegacyJob = await isAnalysisJobReusableAfterProductDeletion({
      job: existing,
      tenantId,
    })

    if (isDiscardedLegacyJob) {
      await ProductAnalysisJob.deleteOne({
        _id: existing._id,
        tenantId,
      })

      try {
        await deleteJobImageFromStorage(existing)
      } catch (error) {
        logger.warn('[ProductAnalysis] No se pudo limpiar la imagen del duplicado heredado', {
          jobId: String(existing._id),
          tenantId: String(tenantId),
          error: error.message,
        })
      }
    } else {
      return res.status(409).json({
        success: false,
        code: 'PRODUCT_ANALYSIS_DUPLICATE',
        message: 'La imagen ya fue importada para análisis en este comercio.',
        job: existing,
      })
    }
  }

  const storedImage = await uploadImageToStorage({
    file,
    tenantId,
  })

  let job

  try {
    job = await ProductAnalysisJob.create({
      tenantId,
      source,
      originalFilename,
      imageUrl: storedImage.url,
      imagePublicId: storedImage.publicId,
      imageHash,
      status: shouldSchedule ? JOB_STATUS.SCHEDULED : JOB_STATUS.PENDING,
      scheduledAt,
      autoCreateProduct,
      autoPublishProduct,
      createdBy: userId,
      metadata: {
        mimeType: file.mimetype,
        size: file.size,
        sourcePath: normalizeString(req.body?.sourcePath),
        sku: normalizeString(req.body?.sku),
        autoAnalyze,
        autoSaveProduct,
        AddProductAt: shouldSchedule ? scheduledAt : null,
        uploadedFromIp: req.ip,
        userAgent: req.get('user-agent'),
      },
    })
  } catch (error) {
    if (error?.code === 11000) {
      try {
        await deleteJobImageFromStorage({
          imagePublicId: storedImage.publicId,
          imageUrl: storedImage.url,
        })
      } catch (cleanupError) {
        logger.warn('[ProductAnalysis] No se pudo limpiar imagen de importación duplicada', {
          tenantId: String(tenantId),
          error: cleanupError.message,
        })
      }

      return res.status(409).json({
        success: false,
        code: 'PRODUCT_ANALYSIS_DUPLICATE',
        message: 'La imagen ya fue importada para análisis en este comercio.',
      })
    }

    throw error
  }

  logger.info('[ProductAnalysis] Imagen importada', {
    tenantId: tenantId.toString(),
    jobId: job._id.toString(),
    source,
    originalFilename,
    autoAnalyze,
    scheduledAt,
    autoCreateProduct,
  })

  if (shouldSchedule) {
    scheduleAnalysisJob({
      jobId: job._id,
      tenantId,
      scheduledAt,
      originalFilename,
    })

    return res.status(202).json({
      success: true,
      message: autoAnalyze
        ? 'Imagen importada y programada para análisis.'
        : 'Imagen importada y programada para AddProduct.',
      job,
    })
  }

  if (!autoAnalyze) {
    // Sin análisis automático — con o sin hora programada, con o sin
    // autoSaveProduct — el job siempre queda 'pending' esperando a que
    // un admin lo abra en AddProduct.js. El backend nunca corre la IA
    // por su cuenta acá; autoSaveProduct/autoPublishProduct quedan
    // guardados en metadata y los honra AddProduct del lado del cliente
    // una vez que sí analiza (ver processAutoAgentQueue en AddProduct.js).
    return res.status(201).json({
      success: true,
      message: 'Imagen importada. Análisis pendiente en AddProduct.',
      job,
    })
  }

  const processedJob = await analyzeAndPersistJob({
    jobId: job._id,
    tenantId,
    file: {
      buffer: Buffer.from(file.buffer),
      mimetype: file.mimetype,
    },
  })

  const analysisSucceeded =
    processedJob.status === JOB_STATUS.COMPLETED || processedJob.status === JOB_STATUS.APPROVED

  const failureStatus = processedJob.error?.retryable ? 503 : 422

  return res.status(analysisSucceeded ? 201 : failureStatus).json({
    success: analysisSucceeded,
    message: analysisSucceeded
      ? 'Imagen importada y analizada correctamente.'
      : processedJob.error?.message || 'La IA no pudo completar el análisis.',
    job: processedJob,
  })
})

/**
 * POST /api/product-analysis/bulk-import
 *
 * Carga masiva para catálogos grandes: crea muchos ProductAnalysisJob de
 * una sola vez y responde de inmediato. Regla no negociable de esta
 * plataforma: AddProduct.js es el ÚNICO lugar que dispara análisis de
 * IA — así que, a diferencia de una versión anterior de este endpoint,
 * el backend NUNCA analiza estos jobs por su cuenta (autoAnalyze y
 * autoCreateProduct quedan forzados a false, sin excepción).
 *
 * Cada imagen queda 'pending' en la bandeja de AddProduct, con
 * metadata.autoSaveProduct=true — así que si el admin tiene "Auto
 * activo" prendido ahí (con la pestaña abierta), AddProduct las analiza
 * y las deja listas para aprobar en bloque en su propia cola de
 * revisión "AutoSave". Sigue siendo rápido para catálogos grandes, pero
 * el análisis siempre lo dispara AddProduct, nunca este endpoint.
 * autoPublishProduct queda forzado a false sin excepción — publicar en
 * volumen sigue siendo una decisión humana explícita desde la bandeja
 * de borradores.
 */
export const bulkImportImagesForAnalysis = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)
  const userId = getUserId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const files = Array.isArray(req.files) ? req.files : []

  if (!files.length) {
    return res.status(400).json({
      success: false,
      message: 'Se requiere al menos una imagen en el campo "images".',
    })
  }

  const batchId = normalizeString(req.body?.batchId) || undefined
  const results = { imported: 0, duplicates: 0, failed: 0 }
  const jobIds = []

  for (const file of files) {
    try {
      if (!file?.buffer || !Buffer.isBuffer(file.buffer)) {
        results.failed += 1
        continue
      }

      const imageHash = createSha256(file.buffer)
      const originalFilename = normalizeString(file.originalname) || `bulk-image-${Date.now()}`

      const existing = await ProductAnalysisJob.findOne({ tenantId, imageHash })

      if (existing) {
        results.duplicates += 1
        continue
      }

      const storedImage = await uploadImageToStorage({ file, tenantId })

      const job = await ProductAnalysisJob.create({
        tenantId,
        source: JOB_SOURCE.MANUAL_UPLOAD,
        originalFilename,
        imageUrl: storedImage.url,
        imagePublicId: storedImage.publicId,
        imageHash,
        status: JOB_STATUS.PENDING,
        autoCreateProduct: false,
        autoPublishProduct: false,
        createdBy: userId,
        metadata: {
          mimeType: file.mimetype,
          size: file.buffer.length,
          autoAnalyze: false,
          autoSaveProduct: true,
          autoPublishProduct: false,
          importBatchId: batchId,
          uploadedFromIp: req.ip,
          userAgent: req.get('user-agent'),
        },
      })

      results.imported += 1
      jobIds.push(job._id)
    } catch (error) {
      if (error?.code === 11000) {
        results.duplicates += 1
      } else {
        results.failed += 1
        logger.warn('[ProductAnalysis] Error en import masivo', {
          tenantId: String(tenantId),
          filename: file?.originalname,
          error: error.message,
        })
      }
    }
  }

  logger.info('[ProductAnalysis] Import masivo recibido', {
    tenantId: tenantId.toString(),
    total: files.length,
    rejected: req.rejectedFiles?.length || 0,
    ...results,
  })

  return res.status(201).json({
    success: true,
    message: `${results.imported} imágenes en cola, esperando a AddProduct para analizarse.`,
    ...results,
    rejectedFiles: req.rejectedFiles || [],
    jobIds,
  })
})

/**
 * GET /api/product-analysis
 */
export const listAnalysisJobs = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const { page, limit, skip } = parsePagination(req.query)
  const sort = parseSort(req.query)

  const status = normalizeString(req.query.status)
  const source = normalizeString(req.query.source)
  const search = normalizeString(req.query.search)
  const showHidden = parseBoolean(req.query.showHidden)
  const onlyHidden = parseBoolean(req.query.onlyHidden)

  const filter = {
    tenantId,
    $and: [
      {
        $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
      },
    ],
  }

  if (onlyHidden) {
    filter.isHidden = true
  } else if (!showHidden) {
    filter.isHidden = { $ne: true }
  }

  if (status) {
    filter.status = status
  }

  if (source) {
    filter.source = source
  }

  if (search) {
    const safeRegex = escapeRegex(search)
    filter.$and.push({
      $or: [
        { originalFilename: { $regex: safeRegex, $options: 'i' } },
        { 'analysis.titulo': { $regex: safeRegex, $options: 'i' } },
        { 'analysis.categoria': { $regex: safeRegex, $options: 'i' } },
        { 'analysis.marca': { $regex: safeRegex, $options: 'i' } },
      ],
    })
  }

  const [items, total] = await Promise.all([
    ProductAnalysisJob.find(filter).sort(sort).skip(skip).limit(limit).lean(),
    ProductAnalysisJob.countDocuments(filter),
  ])

  return res.status(200).json({
    success: true,
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
    count: items.length,
    items,
    showHidden,
    onlyHidden,
  })
})

/**
 * GET /api/product-analysis/:jobId
 */
export const getAnalysisJobById = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  return res.status(200).json({
    success: true,
    job,
  })
})

/**
 * POST /api/product-analysis/process-due
 */
export const processDueAnalysisJobs = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const count = await processDueScheduledJobs({ tenantId })

  return res.status(202).json({
    success: true,
    message: count
      ? `${count} imagen(es) programada(s) procesadas.`
      : 'No hay imágenes programadas vencidas.',
    count,
  })
})

/**
 * GET /api/product-analysis/agent/status
 *
 * Estado operativo del agente de análisis: si el scheduler está activo,
 * cada cuánto barre la cola, y un resumen en vivo de la cola de este tenant.
 * Es la fuente de verdad que el panel admin usa para mostrar "Agente activo".
 */
export const getAnalysisAgentStatus = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const baseFilter = {
    tenantId,
    $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
  }

  const [scheduled, processing, pendingReview, failed, pending, nextJob] = await Promise.all([
    ProductAnalysisJob.countDocuments({ ...baseFilter, status: JOB_STATUS.SCHEDULED }),
    ProductAnalysisJob.countDocuments({ ...baseFilter, status: JOB_STATUS.PROCESSING }),
    ProductAnalysisJob.countDocuments({
      ...baseFilter,
      status: JOB_STATUS.COMPLETED,
      createdProductId: null,
    }),
    ProductAnalysisJob.countDocuments({ ...baseFilter, status: JOB_STATUS.FAILED }),
    ProductAnalysisJob.countDocuments({ ...baseFilter, status: JOB_STATUS.PENDING }),
    ProductAnalysisJob.findOne({ ...baseFilter, status: JOB_STATUS.SCHEDULED })
      .sort({ scheduledAt: 1 })
      .select('scheduledAt originalFilename')
      .lean(),
  ])

  return res.status(200).json({
    success: true,
    agent: {
      enabled: schedulerEnabled,
      pollIntervalMs: schedulerIntervalMs,
      now: new Date(),
    },
    queue: {
      scheduled,
      processing,
      pendingReview,
      failed,
      pending,
    },
    nextRun: nextJob
      ? {
          jobId: String(nextJob._id),
          scheduledAt: nextJob.scheduledAt,
          originalFilename: nextJob.originalFilename,
        }
      : null,
  })
})

// =====================================================
// AGENT HEARTBEAT (proceso local de la carpeta watcher)
// =====================================================

const MAX_HEARTBEAT_STRING_LENGTH = 128

const sanitizeHeartbeatString = (value, maxLength = MAX_HEARTBEAT_STRING_LENGTH) => {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, maxLength)
}

export const reportAgentHeartbeat = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)
  const body = req.body || {}

  const update = {
    state: sanitizeHeartbeatString(body.state, 32) || 'running',
    version: sanitizeHeartbeatString(body.version, 32),
    hostname: sanitizeHeartbeatString(body.hostname),
    lastHeartbeatAt: new Date(),
    queue: {
      pending: Math.max(0, Number(body.queue?.pending) || 0),
      active: Math.max(0, Number(body.queue?.active) || 0),
    },
    counters:
      body.counters && typeof body.counters === 'object' && !Array.isArray(body.counters)
        ? body.counters
        : {},
    lastError: sanitizeHeartbeatString(body.lastError, 500),
  }

  await AgentHeartbeat.findOneAndUpdate(
    { tenantId },
    { $set: update },
    { upsert: true, setDefaultsOnInsert: true },
  ).setOptions({ tenantId })

  return res.status(200).json({ success: true })
})

export const getAgentHeartbeat = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  const heartbeat = await AgentHeartbeat.findOne({ tenantId }).setOptions({ tenantId }).lean()

  return res.status(200).json({
    success: true,
    data: heartbeat || null,
  })
})

/**
 * GET /api/product-analysis/ai-usage
 */
export const getAiUsage = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  // Se devuelven las dos formas: `data` mantiene el contrato viejo que ya
  // consume ProductAnalysisPage (solo análisis de imagen) y `budget` trae el
  // mes completo — todas las métricas, la suscripción y de qué API key sale
  // el gasto — para que el panel pueda migrar sin un deploy coordinado.
  const [usage, budget] = await Promise.all([
    getAiUsageSnapshot(tenantId),
    getAiBudgetSnapshot(tenantId),
  ])

  return res.status(200).json({
    success: true,
    data: usage,
    budget,
  })
})

/**
 * POST /api/product-analysis/:jobId/run-now
 *
 * Fuerza la ejecución inmediata de un trabajo en cola (pendiente o
 * programado), sin esperar al scheduler periódico ni a la hora programada.
 * Reutiliza el mismo camino que dispara el scheduler cuando se cumple la
 * hora, así el resultado es idéntico a esperar.
 */
export const runAnalysisJobNow = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  if (![JOB_STATUS.PENDING, JOB_STATUS.SCHEDULED, JOB_STATUS.FAILED].includes(job.status)) {
    return res.status(409).json({
      success: false,
      message: 'Solo se pueden ejecutar ahora trabajos pendientes, programados o fallidos.',
      currentStatus: job.status,
    })
  }

  const processedJob = await releaseOrAnalyzeScheduledJob({
    jobId: job._id,
    tenantId,
    originalFilename: job.originalFilename,
  })

  const succeeded = [JOB_STATUS.COMPLETED, JOB_STATUS.APPROVED, JOB_STATUS.PENDING].includes(
    processedJob.status,
  )

  return res.status(succeeded ? 200 : processedJob.error?.retryable ? 503 : 422).json({
    success: succeeded,
    message: succeeded
      ? 'Trabajo ejecutado ahora.'
      : processedJob.error?.message || 'La IA no pudo completar el análisis.',
    job: processedJob,
  })
})

/**
 * PATCH /api/product-analysis/:jobId/reschedule
 *
 * Cambia la hora programada de un trabajo que todavía está en cola
 * (pendiente o programado). Rearma el timer en memoria igual que al
 * importar la imagen, para no depender únicamente del barrido periódico.
 */
export const rescheduleAnalysisJob = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  if (![JOB_STATUS.PENDING, JOB_STATUS.SCHEDULED].includes(job.status)) {
    return res.status(409).json({
      success: false,
      message: 'Solo se pueden reprogramar trabajos pendientes o programados.',
      currentStatus: job.status,
    })
  }

  const scheduledAt = parseFutureDate(req.body?.scheduledAt)

  if (!scheduledAt || scheduledAt.getTime() <= Date.now()) {
    return res.status(400).json({
      success: false,
      message: 'scheduledAt debe ser una fecha futura válida.',
    })
  }

  job.status = JOB_STATUS.SCHEDULED
  job.scheduledAt = scheduledAt

  if (job.metadata) {
    job.metadata.AddProductAt =
      job.metadata.autoAnalyze === false ? scheduledAt : job.metadata.AddProductAt
  }

  await job.save()

  scheduleAnalysisJob({
    jobId: job._id,
    tenantId,
    scheduledAt,
    originalFilename: job.originalFilename,
  })

  logger.info('[ProductAnalysis] Trabajo reprogramado', {
    tenantId: tenantId.toString(),
    jobId: job._id.toString(),
    scheduledAt,
  })

  return res.status(200).json({
    success: true,
    message: 'Trabajo reprogramado correctamente.',
    job,
  })
})

/**
 * GET /api/product-analysis/:jobId/image-file
 *
 * Devuelve la imagen original para que AddProduct la cargue como File
 * y dispare el análisis IA desde su propio flujo.
 */
export const downloadAnalysisJobImage = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  if (job.deletedAt) {
    return res.status(404).json({
      success: false,
      message: 'La imagen fue eliminada.',
    })
  }

  const imageBuffer = await readJobImageBuffer(job)
  const mimeType = job.metadata?.mimeType || 'image/jpeg'

  res.setHeader('Content-Type', mimeType)
  res.setHeader('Content-Length', imageBuffer.length)
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${encodeURIComponent(job.originalFilename || 'agent-image.jpg')}"`,
  )

  return res.status(200).send(imageBuffer)
})

/**
 * POST /api/product-analysis/:jobId/import-to-add-product
 *
 * Marca la imagen como tomada por AddProduct. No ejecuta IA.
 */
export const markAnalysisJobImportedToAddProduct = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)
  const userId = getUserId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
    select: '+analysisRaw',
  })

  if (job.deletedAt) {
    return res.status(404).json({
      success: false,
      message: 'La imagen fue eliminada.',
    })
  }

  // El módulo AddProduct ya la analizó solo (llegó su hora programada, o
  // se subió con autosave). No hay que re-analizarla ni tocar su estado
  // — sigue disponible para aprobar desde la cola — solo le devolvemos
  // el análisis ya calculado para que el formulario se autocomplete sin
  // gastar una llamada más a la IA.
  if (job.status === JOB_STATUS.COMPLETED) {
    return res.status(200).json({
      success: true,
      message: 'La imagen ya fue analizada automáticamente. Cargando en AddProduct.',
      job,
      analysis: job.analysisRaw ? withNormalizedDraft(job.analysisRaw) : null,
    })
  }

  if (job.status !== JOB_STATUS.PENDING) {
    return res.status(409).json({
      success: false,
      message:
        job.status === JOB_STATUS.SCHEDULED
          ? 'La imagen todavía está programada. Va a estar disponible en el horario indicado.'
          : 'La imagen ya fue tomada o procesada.',
      currentStatus: job.status,
    })
  }

  job.status = JOB_STATUS.IMPORTED
  job.importedAt = new Date()
  job.importedBy = userId
  job.rejectionReason = ''

  await job.save()

  return res.status(200).json({
    success: true,
    message: 'Imagen enviada a AddProduct.',
    job,
    analysis: null,
  })
})

/**
 * POST /api/product-analysis/:jobId/complete-add-product
 *
 * Vincula el job con el producto creado desde AddProduct.
 */
export const completeAddProductJob = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)
  const userId = getUserId(req)
  const productId = normalizeString(req.body?.productId)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  if (!isObjectId(productId)) {
    return res.status(400).json({
      success: false,
      message: 'productId inválido.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  if (job.deletedAt) {
    return res.status(404).json({
      success: false,
      message: 'La imagen fue eliminada.',
    })
  }

  if (job.status === JOB_STATUS.APPROVED && String(job.createdProductId || '') === productId) {
    return res.status(200).json({
      success: true,
      message: 'El trabajo ya estaba vinculado al producto.',
      job,
    })
  }

  job.status = JOB_STATUS.APPROVED
  job.createdProductId = toObjectId(productId)
  job.approvedAt = new Date()
  job.approvedBy = userId
  job.rejectionReason = ''

  markJobAsHidden({
    job,
    userId,
    reason: 'Producto creado desde AddProduct.',
  })

  await job.save()

  return res.status(200).json({
    success: true,
    message: 'Trabajo completado y vinculado al producto.',
    job,
  })
})

/**
 * POST /api/product-analysis/:jobId/retry
 *
 * Reintenta análisis.
 * Ideal para imágenes que quedaron failed.
 *
 * Nota:
 * Si imageUrl es Cloudinary/S3, tu aiVisionService debería soportar analyzeProductImageFromUrl.
 */
export const retryAnalysisJob = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  if ([JOB_STATUS.APPROVED, JOB_STATUS.REJECTED].includes(job.status)) {
    return res.status(409).json({
      success: false,
      message: 'No se puede reanalizar un análisis aprobado o rechazado.',
    })
  }

  if (!job.imageUrl) {
    return res.status(400).json({
      success: false,
      message: 'El análisis no tiene imagen asociada.',
    })
  }

  // /admin/product-analysis solo programa: nunca corre la IA por su
  // cuenta. "Reintentar" libera el job a 'pending' (forzando
  // autoAnalyze:false) para que AddProduct lo vuelva a analizar
  // client-side, igual que cualquier otro job de esta bandeja.
  job.status = JOB_STATUS.PENDING
  job.error = undefined
  job.failedAt = undefined
  job.metadata.autoAnalyze = false
  await job.save()

  logger.info('[ProductAnalysis] Job liberado a AddProduct para reintentar', {
    tenantId: tenantId.toString(),
    jobId: job._id.toString(),
  })

  return res.status(200).json({
    success: true,
    message: 'Job liberado para reintentar desde AddProduct.',
    job,
  })
})

/**
 * POST /api/product-analysis/:jobId/reject
 */
export const rejectAnalysisJob = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)
  const userId = getUserId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  if (job.status === JOB_STATUS.APPROVED) {
    return res.status(409).json({
      success: false,
      message: 'No se puede rechazar un análisis ya aprobado.',
    })
  }

  job.status = JOB_STATUS.REJECTED
  job.rejectedAt = new Date()
  job.rejectedBy = userId
  job.rejectionReason = normalizeString(req.body?.reason) || 'Rechazado por administrador.'

  await job.save()

  return res.status(200).json({
    success: true,
    message: 'Análisis rechazado correctamente.',
    job,
  })
})

/**
 * DELETE /api/product-analysis/:jobId
 *
 * Eliminación permanente del trabajo y su imagen.
 * No elimina un producto creado; sólo remueve su referencia al trabajo.
 */
export const deleteAnalysisJob = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)

  if (!tenantId) {
    return res.status(400).json({
      success: false,
      message: 'Tenant no resuelto.',
    })
  }

  const job = await ensureJobBelongsToTenant({
    jobId: req.params.jobId,
    tenantId,
  })

  const unlinkResult = await Product.updateMany(
    {
      tenantId,
      aiAgentJobId: job._id,
    },
    {
      $unset: {
        aiAgentJobId: 1,
      },
    },
  )

  const deleteResult = await ProductAnalysisJob.deleteOne({
    _id: job._id,
    tenantId,
  })

  if (deleteResult.deletedCount !== 1) {
    return res.status(409).json({
      success: false,
      message: 'El análisis cambió o ya fue eliminado. Actualizá la bandeja.',
    })
  }

  let storageResult = {
    deleted: false,
    storage: 'not-attempted',
  }
  let storageWarning = null

  try {
    storageResult = await deleteJobImageFromStorage(job)
  } catch (error) {
    storageWarning = error.message
    logger.warn('[ProductAnalysis] Trabajo eliminado; imagen pendiente de limpieza', {
      jobId: String(job._id),
      tenantId: String(tenantId),
      error: error.message,
    })
  }

  logger.info('[ProductAnalysis] Trabajo eliminado permanentemente', {
    jobId: String(job._id),
    tenantId: String(tenantId),
    storage: storageResult.storage,
    imageDeleted: storageResult.deleted,
    unlinkedProducts: unlinkResult.modifiedCount || 0,
  })

  return res.status(200).json({
    success: true,
    message: 'Análisis e imagen eliminados permanentemente.',
    data: {
      jobId: String(job._id),
      imageDeleted: storageResult.deleted,
      storage: storageResult.storage,
      storageWarning,
      unlinkedProducts: unlinkResult.modifiedCount || 0,
    },
  })
})

export const runWishlistPromotionNotifications = asyncHandler(async (req, res) => {
  const tenantId = getTenantId(req)
  const dryRun =
    req.body?.dryRun === true ||
    String(req.body?.dryRun || req.query?.dryRun || '').toLowerCase() === 'true'
  const limit = Number(req.body?.limit || req.query?.limit || 100)

  const result = await notifyWishlistPromotions({
    tenantId,
    dryRun,
    limit,
  })

  return res.status(200).json(result)
})

export { JOB_STATUS, JOB_SOURCE }
