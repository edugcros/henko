import { AsyncLocalStorage } from 'node:async_hooks'

const platformOwnerStorage = new AsyncLocalStorage()

/**
 * Contexto de servicio interno para reconciliaciones de plataforma que no
 * dependen de identidad de usuario. Solo puede abrirse desde ejecución
 * background (sin tenant request activa); nunca se deriva de datos HTTP.
 */
const platformBackgroundStorage = new AsyncLocalStorage()

export const runWithPlatformBackgroundContext = callback => {
  if (typeof callback !== 'function') {
    throw new TypeError('Platform background context requires a callback')
  }
  return platformBackgroundStorage.run(
    Object.freeze({ kind: 'background' }),
    callback,
  )
}

export const getPlatformBackgroundContext = () => platformBackgroundStorage.getStore() || null


/**
 * Marca el tramo de ejecución que pasó por requirePlatformOwner.
 *
 * No se construye desde headers, body, query params ni datos del JWT sin
 * verificar. El único emisor es el middleware que comprueba la allowlist del
 * dueño de la plataforma, después de authMiddleware e isAdmin.
 */
export const runWithPlatformOwnerContext = (actor, callback) => {
  if (typeof callback !== 'function') {
    throw new TypeError('Platform owner context requires a callback')
  }

  const identity = Object.freeze({
    userId: String(actor?.userId || ''),
    email: String(actor?.email || '').trim().toLowerCase(),
  })

  if (!identity.userId || !identity.email) {
    throw new Error('Platform owner context requires a verified actor')
  }

  return platformOwnerStorage.run(identity, callback)
}

export const getPlatformOwnerContext = () => platformOwnerStorage.getStore() || null

export const getCurrentPlatformOwnerActor = () => getPlatformOwnerContext()
