import api from '@utils/axiosConfig'

const unwrap = response => response?.data?.data || response?.data

export const getPaymentConfig = async () => {
  const response = await api.get('/payment-config')
  return unwrap(response)
}

export const updatePaymentConfig = async payload => {
  const response = await api.put('/payment-config', payload)
  return unwrap(response)
}

/** La cuenta con la que Henkart cobra las suscripciones. Solo para el dueño de la plataforma. */
export const getSubscriptionAccount = async () => {
  const response = await api.get('/platform/subscription-account')
  return unwrap(response)
}

export const updateSubscriptionAccount = async payload => {
  const response = await api.put('/platform/subscription-account', payload)
  return unwrap(response)
}

export default {
  getPaymentConfig,
  updatePaymentConfig,
  getSubscriptionAccount,
  updateSubscriptionAccount,
}
