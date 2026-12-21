// 📁 src/utils/cloudinary.js
import { v2 as cloudinary } from 'cloudinary'
import dotenv from 'dotenv'
import logger from '../../config/logger.js'

dotenv.config()

const requiredEnvVars = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']
const missingCloudinaryVars = requiredEnvVars.filter(key => !process.env[key])
const isCloudinaryConfigured = missingCloudinaryVars.length === 0

// Configuración de reintentos y timeout
const UPLOAD_TIMEOUT_MS = parseInt(process.env.CLOUDINARY_UPLOAD_TIMEOUT_MS || '30000', 10) // 30s default
const MAX_RETRIES = parseInt(process.env.CLOUDINARY_MAX_RETRIES || '3', 10)
const INITIAL_RETRY_DELAY_MS = 1000 // 1s inicial
const MAX_RETRY_DELAY_MS = 10000 // máximo 10s

if (isCloudinaryConfigured) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  })
} else {
  logger.warn('Cloudinary deshabilitado por configuración incompleta', {
    missing: missingCloudinaryVars,
  })
}

// ==========================================
// SI CLOUDINARY FALLA, NO HAY DISCO DE RESPALDO
// ==========================================

/**
 * ¿Las imágenes van a Cloudinary? Es lo que pasa salvo que STORAGE_DRIVER pida otra cosa.
 *
 * Con Cloudinary, una subida que falla NO se guarda en el disco del servidor. En Render
 * ese disco se borra con cada reinicio y cada despliegue, y en el plan gratis el servicio
 * se reinicia cada vez que se despierta: el comercio veía la subida bien, la dirección
 * quedaba guardada en la base y al rato la tienda mostraba el logo roto, sin aviso a
 * nadie. Con más de un servidor, la imagen existía solo en el que la recibió.
 *
 * El disco queda para quien lo pide a propósito (STORAGE_DRIVER=local, en desarrollo).
 */
export const usesCloudinaryStorage = () =>
  String(process.env.STORAGE_DRIVER || 'cloudinary')
    .trim()
    .toLowerCase() === 'cloudinary'

export const STORAGE_UNAVAILABLE = 'STORAGE_UNAVAILABLE'

export const STORAGE_UNAVAILABLE_MESSAGE =
  'No se pudo guardar la imagen. Volvé a intentar en unos minutos.'

/** El error de una subida que Cloudinary no aceptó: 503, para que se pueda reintentar. */
export const storageUnavailableError = cause => {
  const error = new Error(STORAGE_UNAVAILABLE_MESSAGE)
  error.code = STORAGE_UNAVAILABLE
  error.statusCode = 503
  if (cause) error.cause = cause
  return error
}

// ==========================================
// FUNCIONES PRIVADAS (HELPERS)
// ==========================================

/**
 * Calcula delay exponencial con jitter para reintentos
 */
const getRetryDelay = attemptNumber => {
  const exponentialDelay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attemptNumber)
  const jitteredDelay = exponentialDelay + Math.random() * 1000 // jitter de hasta 1s
  return Math.min(jitteredDelay, MAX_RETRY_DELAY_MS)
}

/**
 * Determina si un error es reintentatble
 */
const isRetryableError = error => {
  if (!error) return false

  // Errores de conexión que conviene reintentar
  const retryableErrors = [
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENOTFOUND',
    'ERR_HTTP2_STREAM_CLOSED',
  ]

  return (
    retryableErrors.includes(error.code) ||
    retryableErrors.includes(error.syscall) ||
    (error.message && retryableErrors.some(e => error.message.includes(e)))
  )
}

/**
 * Upload genérico a Cloudinary con reintentos y timeout
 */
const uploadToCloudinary = (buffer, folder, options = {}) => {
  if (!isCloudinaryConfigured) {
    throw new Error(`Cloudinary no configurado: faltan ${missingCloudinaryVars.join(', ')}`)
  }

  return new Promise((resolve, reject) => {
    let attemptNumber = 0

    const attemptUpload = () => {
      attemptNumber++
      const resourceType = options.resource_type || 'image'
      const uploadOptions = {
        folder,
        resource_type: 'image',
        overwrite: false,
        ...options,
        transformation:
          resourceType === 'video'
            ? options.transformation || []
            : [
                { quality: 'auto:good', fetch_format: 'auto' },
                { width: 2000, crop: 'limit' },
                ...(options.transformation || []),
              ],
      }

      let timeoutHandle = null
      let streamEnded = false

      const stream = cloudinary.uploader.upload_stream(uploadOptions, (error, result) => {
        clearTimeout(timeoutHandle)
        streamEnded = true

        if (error) {
          logger.warn(`⚠️ Cloudinary upload attempt ${attemptNumber}/${MAX_RETRIES} failed:`, {
            code: error.code,
            message: error.message,
            syscall: error.syscall,
          })

          // Si es reintentatble y no hemos alcanzado el límite, reintentar
          if (isRetryableError(error) && attemptNumber < MAX_RETRIES) {
            const delayMs = getRetryDelay(attemptNumber - 1)
            logger.info(
              `🔄 Reintentando en ${delayMs}ms (intento ${attemptNumber + 1}/${MAX_RETRIES})`,
            )
            setTimeout(attemptUpload, delayMs)
          } else {
            // Error no reintentatble o agotamos reintentos
            logger.error(`❌ Cloudinary upload falló (${attemptNumber} intentos):`, error)
            reject(error)
          }
          return
        }

        // Success
        logger.info(`✅ Imagen subida exitosamente (intento ${attemptNumber}): ${result.public_id}`)
        resolve(result)
      })

      // Timeout: si no termina en UPLOAD_TIMEOUT_MS, abortar
      timeoutHandle = setTimeout(() => {
        if (!streamEnded) {
          logger.warn(
            `⏱️ Cloudinary upload timeout (${UPLOAD_TIMEOUT_MS}ms) en intento ${attemptNumber}`,
          )
          stream.destroy()

          // Si no hemos alcanzado el límite de reintentos, reintentar
          if (attemptNumber < MAX_RETRIES) {
            const delayMs = getRetryDelay(attemptNumber - 1)
            logger.info(
              `🔄 Reintentando en ${delayMs}ms (intento ${attemptNumber + 1}/${MAX_RETRIES})`,
            )
            setTimeout(attemptUpload, delayMs)
          } else {
            reject(new Error(`Cloudinary upload timeout después de ${MAX_RETRIES} intentos`))
          }
        }
      }, UPLOAD_TIMEOUT_MS)

      // Manejo de errores del stream
      stream.on('error', error => {
        clearTimeout(timeoutHandle)
        if (!streamEnded) {
          streamEnded = true
          logger.warn(`⚠️ Stream error en intento ${attemptNumber}:`, error.message)

          if (isRetryableError(error) && attemptNumber < MAX_RETRIES) {
            const delayMs = getRetryDelay(attemptNumber - 1)
            logger.info(
              `🔄 Reintentando en ${delayMs}ms (intento ${attemptNumber + 1}/${MAX_RETRIES})`,
            )
            setTimeout(attemptUpload, delayMs)
          } else {
            reject(error)
          }
        }
      })

      stream.end(buffer)
    }

    // Iniciar primer intento
    attemptUpload()
  })
}

// ==========================================
// FUNCIONES PÚBLICAS - UPLOAD
// ==========================================

/**
 * Subir imagen de producto con reintentos automáticos
 * @param {Buffer} buffer - Buffer de la imagen
 * @param {string} productId - ID del producto
 * @param {string} tenantId - ID del tenant (para organización)
 */
export const cloudinaryUploadImg = async (buffer, productId, tenantId) => {
  try {
    const folder = `product/${tenantId}/${productId}`
    const result = await uploadToCloudinary(buffer, folder)

    return {
      url: result.secure_url,
      asset_id: result.asset_id,
      public_id: result.public_id,
      width: result.width,
      height: result.height,
      format: result.format,
      size: result.bytes,
    }
  } catch (error) {
    logger.error('❌ Error subiendo imagen a Cloudinary después de reintentos:', {
      error: error.message,
      code: error.code,
      productId,
      tenantId,
    })
    // `cause` conserva el error original: sin eso, el stack que llega arriba
    // arranca en esta línea y se pierde qué falló adentro de Cloudinary.
    throw new Error(`Error al subir imagen: ${error.message || 'Cloudinary no disponible'}`, {
      cause: error,
    })
  }
}

/**
 * Subir video de producto con reintentos automáticos
 * @param {Buffer} buffer - Buffer del video
 * @param {string} productId - ID del producto
 * @param {string} tenantId - ID del tenant (para organización)
 */
export const cloudinaryUploadVideo = async (buffer, productId, tenantId) => {
  try {
    const folder = `product/${tenantId}/${productId}/video`
    const result = await uploadToCloudinary(buffer, folder, {
      resource_type: 'video',
    })

    const thumbnailUrl = cloudinary.url(result.public_id, {
      resource_type: 'video',
      format: 'jpg',
      secure: true,
      transformation: [{ start_offset: '0', width: 800, crop: 'limit' }],
    })

    return {
      url: result.secure_url,
      asset_id: result.asset_id,
      public_id: result.public_id,
      duration: result.duration,
      format: result.format,
      size: result.bytes,
      thumbnailUrl,
    }
  } catch (error) {
    logger.error('❌ Error subiendo video a Cloudinary después de reintentos:', {
      error: error.message,
      code: error.code,
      productId,
      tenantId,
    })
    throw new Error(`Error al subir video: ${error.message || 'Cloudinary no disponible'}`, {
      cause: error,
    })
  }
}

/**
 * Subir asset de tema con reintentos automáticos
 */
export const cloudinaryUploadThemeAsset = async (buffer, folder = 'themes') => {
  try {
    const result = await uploadToCloudinary(buffer, folder, {
      transformation: [{ quality: 'auto:eco' }],
    })

    return {
      url: result.secure_url,
      public_id: result.public_id,
    }
  } catch (error) {
    logger.error('❌ Error subiendo theme asset:', {
      error: error.message,
      code: error.code,
      folder,
    })
    throw error
  }
}

// ==========================================
// FUNCIONES PÚBLICAS - DELETE
// ==========================================

/**
 * Eliminar imagen de Cloudinary por public_id
 * @param {string} publicId - public_id de la imagen en Cloudinary
 */
export const cloudinaryDeleteImg = async publicId => {
  try {
    if (!publicId || typeof publicId !== 'string') {
      throw new Error('public_id inválido')
    }

    // Limpiar el public_id si viene con URL completa
    const cleanPublicId = publicId.includes('cloudinary.com')
      ? publicId.split('/').slice(-2).join('/').split('.')[0]
      : publicId

    const result = await cloudinary.uploader.destroy(cleanPublicId, {
      resource_type: 'image',
    })

    if (result.result === 'ok' || result.result === 'not found') {
      logger.info(`🗑️ Imagen eliminada: ${cleanPublicId}`)
      return { success: true, result: result.result }
    } else {
      logger.warn(`⚠️ Resultado inesperado al eliminar: ${result.result}`)
      return { success: false, result: result.result }
    }
  } catch (error) {
    logger.error('❌ Error eliminando imagen de Cloudinary:', {
      error: error.message,
      publicId,
    })
    throw error
  }
}

/**
 * Eliminar video de Cloudinary por public_id
 * @param {string} publicId - public_id del video en Cloudinary
 */
export const cloudinaryDeleteVideo = async publicId => {
  try {
    if (!publicId || typeof publicId !== 'string') {
      throw new Error('public_id inválido')
    }

    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: 'video',
    })

    if (result.result === 'ok' || result.result === 'not found') {
      logger.info(`🗑️ Video eliminado: ${publicId}`)
      return { success: true, result: result.result }
    } else {
      logger.warn(`⚠️ Resultado inesperado al eliminar video: ${result.result}`)
      return { success: false, result: result.result }
    }
  } catch (error) {
    logger.error('❌ Error eliminando video de Cloudinary:', {
      error: error.message,
      publicId,
    })
    throw error
  }
}

// ==========================================
// FUNCIONES ADICIONALES ÚTILES
// ==========================================

// Cloudinary borra hasta 1000 archivos por llamada y avisa con `partial` que quedan más.
// El tope corta un bucle que no avanza: 50 vueltas son 50.000 archivos de un comercio.
const MAX_VUELTAS_POR_CARPETA = 50

/**
 * Borra todo lo que esté debajo de una carpeta, imágenes y videos.
 *
 * Se usa para la purga de un comercio dado de baja (`product/<tenantId>`). La barra
 * final va siempre: el prefijo es texto, y sin ella `product/abc` también borraría
 * `product/abcd`.
 *
 * Lanza si Cloudinary no está configurado o si la carpeta no terminó de vaciarse, para
 * que quien llama no dé por borrado lo que sigue ahí.
 */
export const cloudinaryDeleteFolderTree = async folder => {
  if (!isCloudinaryConfigured) {
    throw new Error('Cloudinary no está configurado: no se pueden borrar archivos.')
  }

  const limpio = String(folder || '')
    .trim()
    .replace(/\/+$/, '')

  // Una carpeta de primer nivel sola (`product`) borraría los archivos de todos.
  if (!limpio.includes('/')) {
    throw new Error(`Carpeta inválida para borrar: "${folder}"`)
  }

  const prefijo = `${limpio}/`
  let borrados = 0

  for (const resource_type of ['image', 'video']) {
    let vueltas = 0
    let quedan = true

    while (quedan) {
      if (vueltas >= MAX_VUELTAS_POR_CARPETA) {
        throw new Error(`La carpeta ${prefijo} no terminó de vaciarse (${resource_type}).`)
      }

      const respuesta = await cloudinary.api.delete_resources_by_prefix(prefijo, {
        resource_type,
      })

      borrados += Object.keys(respuesta?.deleted || {}).length
      quedan = Boolean(respuesta?.partial)
      vueltas += 1
    }
  }

  return { prefijo, borrados }
}

// ==========================================
// EXPORT DEFAULT
// ==========================================

export default cloudinary
