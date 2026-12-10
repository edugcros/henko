// 📁 src/features/user/userService.js
import Cookies from 'js-cookie'
import api, { fetchCsrfToken } from '@utils/axiosConfig'
import { env } from '../../config/env.js'

// ======================================================
// HELPERS
// ======================================================

const normalizeAuthResponse = response => {
  if (!response) return null

  const raw = response?.data || response

  return {
    user: raw?.user || raw?.data?.user || raw?.data?.profile || raw?.profile || null,

    token: raw?.token || raw?.accessToken || raw?.data?.token || raw?.data?.accessToken || null,

    refreshToken: raw?.refreshToken || raw?.data?.refreshToken || null,
  }
}

const extractApiError = (error, fallback = 'Error inesperado') => {
  return (
    error?.response?.data?.message || error?.response?.data?.error || error?.message || fallback
  )
}

const normalizeBooleanSuccess = response => {
  if (!response) {
    return {
      success: false,
      message: 'Respuesta vacía del servidor',
    }
  }

  if (response.success === false) return response

  return {
    success: true,
    ...response,
  }
}

const sanitizeText = value => {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

// ======================================================
// CSRF
// ======================================================

let cachedCsrfToken = null

const ensureCsrf = async () => {
  if (cachedCsrfToken) return cachedCsrfToken

  cachedCsrfToken = await fetchCsrfToken()
  return cachedCsrfToken
}

const resetCsrf = () => {
  cachedCsrfToken = null
}

// ======================================================
// API REQUEST
// ======================================================

const apiRequest = async (method, endpoint, data = undefined, options = {}) => {
  const normalizedMethod = String(method || 'get').toLowerCase()
  const isReadOnly = ['get', 'head', 'options'].includes(normalizedMethod)

  try {
    const shouldUseCsrf = !isReadOnly && options.skipCsrf !== true

    const csrfToken = shouldUseCsrf ? await ensureCsrf() : null

    const config = {
      method: normalizedMethod,
      url: `/user${endpoint}`,
      data,
      withCredentials: true,
      ...options,
      headers: {
        Accept: 'application/json',
        ...(data instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        ...(csrfToken ? { [env.csrfHeaderName || 'x-csrf-token']: csrfToken } : {}),
        ...(options.headers || {}),
      },
    }

    delete config.skipCsrf

    const response = await api(config)

    return normalizeBooleanSuccess(response.data)
  } catch (error) {
    const status = error?.response?.status
    const message = extractApiError(error, 'Error en la petición')

    // Sólo CSRF, no cualquier 403 que mencione un token.
    //
    // EL BUG QUE CIERRA ESTO
    //
    // La condición era /csrf|token/i, y el backend contesta el refresco sin
    // sesión con 403 "No hay token de refresco". Esa frase contiene "token",
    // así que entraba acá como si fuera un CSRF vencido y se reintentaba la
    // petición entera.
    //
    // Medido en producción el 07/10/2026, en una visita anónima a la tienda:
    //
    //   /api/user/me       401   ← el bootstrap pregunta si hay sesión
    //   /api/user/refresh  403   ← el interceptor intenta refrescar
    //   /api/user/me       401   ← ESTE reintento, por el falso positivo
    //   /api/user/refresh  403   ← y el interceptor otra vez
    //
    // Cuatro llamadas donde correspondían dos, en cada carga de cada
    // visitante que no está logueado, y cuatro errores en la consola que
    // parecían una rotura.
    //
    // El CSRF real del backend es `EBADCSRFTOKEN` con el mensaje "CSRF token
    // inválido o ausente" (csrfMiddleware.js), así que pedir "csrf" no deja
    // afuera ningún caso legítimo.
    const esErrorDeCsrf = error?.response?.data?.code === 'EBADCSRFTOKEN' || /csrf/i.test(message)

    if (status === 403 && esErrorDeCsrf && options.skipCsrf !== true) {
      try {
        resetCsrf()

        const retryCsrfToken = isReadOnly ? null : await ensureCsrf()

        const retryConfig = {
          method: normalizedMethod,
          url: `/user${endpoint}`,
          data,
          withCredentials: true,
          ...options,
          headers: {
            Accept: 'application/json',
            ...(data instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
            ...(retryCsrfToken ? { [env.csrfHeaderName || 'x-csrf-token']: retryCsrfToken } : {}),
            ...(options.headers || {}),
          },
        }

        delete retryConfig.skipCsrf

        const retryResponse = await api(retryConfig)

        return normalizeBooleanSuccess(retryResponse.data)
      } catch (retryError) {
        const retryMessage = extractApiError(retryError, message)

        console.error('User API Error Retry:', retryMessage)

        return {
          success: false,
          message: retryMessage,
          status: retryError?.response?.status,
          sinRespuesta: Boolean(!retryError?.response),
          data: retryError?.response?.data || null,
        }
      }
    }

    console.error('User API Error:', message)

    return {
      success: false,
      message,
      status,
      // `status` sale de error.response.status, así que queda undefined en dos
      // situaciones que no tienen nada que ver entre sí: el servidor contestó
      // bien y la falla ocurrió después en el navegador, o el servidor nunca
      // contestó (sin señal, timeout, DNS, CORS). Quien lea esto afuera no
      // puede distinguirlas sólo por la ausencia de status, y confundirlas
      // lleva a diagnosticar un problema de red como un bug del cliente.
      sinRespuesta: Boolean(!error?.response),
      data: error?.response?.data || null,
      errors: error?.response?.data?.errors || [],
    }
  }
}
// ======================================================
// AUTH
// ======================================================

const register = async userData => {
  const response = await apiRequest('post', '/register', userData, {
    skipCsrf: true,
  })

  if (response.success === false) return response

  const normalized = normalizeAuthResponse(response)

  return {
    success: true,
    data: {
      user: normalized?.user,
    },
  }
}

const loginUser = async userData => {
  const response = await apiRequest('post', '/login', userData, {
    skipCsrf: true,
  })

  if (response.success === false) return response

  const normalized = normalizeAuthResponse(response)

  return {
    success: true,
    data: {
      user: normalized?.user,
    },
  }
}

// loginAdmin fue borrado: no existe ninguna UI de login de admin en el
// storefront (confirmado por grep) — era código muerto sin ningún caller.

const logoutUser = async () => {
  const response = await apiRequest('post', '/logout')

  sessionStorage.removeItem('user')

  Cookies.remove('XSRF-TOKEN', { path: '/' })
  Cookies.remove('X-CSRF-Token', { path: '/' })

  resetCsrf()

  return response
}

// ======================================================
// PROFILE
// ======================================================

const getCurrentUser = async () => {
  const response = await apiRequest('get', '/me', undefined, {
    skipAuthRefresh: false,
  })

  if (response.success === false) return response

  const normalized = normalizeAuthResponse(response)

  if (!normalized?.user) {
    return {
      success: false,
      message: 'No se pudo recuperar el perfil del usuario',
    }
  }

  return {
    success: true,
    data: {
      user: normalized.user,
    },
  }
}

const updateUser = userData => {
  return apiRequest('put', '/edit-user', userData)
}

const updateUserAddress = address => {
  return apiRequest('put', '/save-address', {
    address,
  })
}

const updatePassword = passwordData => {
  return apiRequest('put', '/password', passwordData)
}

// ======================================================
// PASSWORD RESET
// ======================================================

const resendVerification = email => {
  return apiRequest('post', '/resend-verification', {
    email: sanitizeText(email).toLowerCase(),
  })
}

const requestPasswordReset = emailOrPayload => {
  const email = typeof emailOrPayload === 'string' ? emailOrPayload : emailOrPayload?.email

  return apiRequest('post', '/forgot-password', {
    email: sanitizeText(email).toLowerCase(),
  })
}

const resetPassword = payloadOrToken => {
  const payload =
    typeof payloadOrToken === 'object' && payloadOrToken !== null
      ? payloadOrToken
      : {
          token: payloadOrToken,
        }

  const token = sanitizeText(payload.token || payload.resetToken || payload.passwordResetToken)

  const finalPassword = sanitizeText(payload.newPassword || payload.password)

  const confirmPassword = sanitizeText(
    payload.confirmPassword || payload.passwordConfirm || finalPassword,
  )

  return apiRequest('put', '/reset-password', {
    token,
    resetToken: token,
    passwordResetToken: token,
    password: finalPassword,
    newPassword: finalPassword,
    confirmPassword,
    passwordConfirm: confirmPassword,
  })
}

// ======================================================
// TOKEN REFRESH
// ======================================================

const refreshToken = async () => {
  try {
    const response = await api.post(
      '/user/refresh',
      {},
      {
        withCredentials: true,
        skipAuthRefresh: true,
        skipCsrfRetry: true,
      },
    )

    if (response.data?.success === false) {
      throw new Error(response.data?.message || 'Refresh inválido')
    }

    // El refresh ya rotó y re-seteó la cookie httpOnly del access token
    // server-side (fase 1 del refactor de JWT) — no hay nada más que
    // persistir del lado del cliente.
    return {
      success: true,
      data: {},
    }
  } catch (error) {
    sessionStorage.removeItem('user')

    return {
      success: false,
      message:
        error?.response?.data?.message ||
        error?.message ||
        'Sesión expirada. Inicie sesión nuevamente.',
    }
  }
}

// ======================================================
// WISHLIST
// ======================================================

const getUserWishlist = () => {
  return apiRequest('get', '/wishlist')
}

const toggleWishlist = productId => {
  return apiRequest('put', `/wishlist/${productId}`, {})
}

// ======================================================
// CUPONES / ÓRDENES
// ======================================================

const createCashOrder = orderData => {
  return apiRequest('post', '/cart/cash-order', orderData)
}

// ======================================================
// EXPORT
// ======================================================

const userService = {
  register,
  loginUser,
  logoutUser,
  updateUser,
  updateUserAddress,
  updatePassword,
  resendVerification,
  requestPasswordReset,
  resetPassword,
  refreshToken,
  getUserWishlist,
  toggleWishlist,
  createCashOrder,
  getCurrentUser,
}

export default userService
