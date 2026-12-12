import api from '@utils/axiosConfig'

const unwrap = response => response?.data?.data || response?.data

export const getPlatformMarginReport = async period => {
  const response = await api.get('/platform/margin', {
    params: period ? { period } : undefined,
  })

  return unwrap(response)
}

export const getPlatformAiSpend = async period => {
  const response = await api.get('/platform/ai-spend', {
    params: period ? { period } : undefined,
  })

  return unwrap(response)
}

/**
 * UN comercio día por día, contra el mes anterior y repartido por función.
 *
 * Aparte del reporte general y no adentro: es una serie de treinta y un valores
 * POR COMERCIO, y la pantalla se abre para mirar el total. Con cientos de
 * comercios, meterla en el reporte convertiría cada apertura en una descarga
 * enorme para contestar una pregunta que se hace sobre uno solo.
 */
export const getTenantAiSpendDetail = async (tenantId, period) => {
  const response = await api.get(`/platform/ai-spend/tenant/${tenantId}`, {
    params: period ? { period } : undefined,
  })

  return unwrap(response)
}

/**
 * Mueve el techo de gasto. `tokens: null` quita el override y devuelve el mando
 * a la variable de entorno. Responde con el reporte ya actualizado.
 */
/**
 * Mueve los frenos de gasto de IA.
 *
 * Cada campo es OPCIONAL y se manda solo si se quiere cambiar; `null` quita el
 * override y le devuelve el mando a la variable de entorno.
 *
 * Son tres y no uno porque miden cosas distintas: entre gemini-3.6-flash y
 * 3.1-flash-lite hay 5x de tarifa, asi que el mismo tope de tokens puede
 * costar veinte dolares o cien segun que modelo responda — y eso lo decide la
 * cadena de respaldo, no nosotros.
 */
export const updatePlatformAiBudget = async ({ tokens, usd, perTenantShare, reason }) => {
  const response = await api.put('/platform/ai-spend/budget', {
    // undefined no viaja en JSON, asi que un campo que no se toca no llega al
    // backend y no se escribe. Es lo que permite mover uno sin pisar los otros.
    ...(tokens !== undefined ? { tokens } : {}),
    ...(usd !== undefined ? { usd } : {}),
    ...(perTenantShare !== undefined ? { perTenantShare } : {}),
    reason,
  })

  return unwrap(response)
}

/**
 * Apaga o prende la IA de toda la plataforma. Es aparte del freno: en un freno, cero
 * significa sin límite.
 */
export const setPlatformAiSwitch = async ({ disabled, reason }) => {
  const response = await api.put('/platform/ai-spend/switch', { disabled, reason })

  return unwrap(response)
}

/**
 * Acota o apaga la IA de UN comercio.
 *
 * Las otras tres palancas son globales: para frenar a uno había que bajarle el
 * reparto a todos. `share: null` lo devuelve a la fracción global y `suspended`
 * lo apaga; cada campo es opcional, así que mover uno no pisa el otro.
 *
 * Responde con el reporte entero ya actualizado, igual que el techo: la tabla
 * tiene que mostrar el efecto sin una segunda vuelta que pueda fallar.
 */
export const updateTenantAiPolicy = async ({
  tenantId,
  share,
  usdCap,
  suspended,
  suspendedReason,
  reason,
}) => {
  const response = await api.put(`/platform/ai-spend/tenant/${tenantId}`, {
    ...(share !== undefined ? { share } : {}),
    // El techo en PLATA. Distinto del share: ese reparte proporcionalmente y
    // tiene piso de 1%, asi que no puede expresar "este comercio no me puede
    // costar mas de veinte dolares este mes".
    ...(usdCap !== undefined ? { usdCap } : {}),
    ...(suspended !== undefined ? { suspended } : {}),
    ...(suspendedReason !== undefined ? { suspendedReason } : {}),
    reason,
  })

  return unwrap(response)
}

/** Precios vigentes de los planes, con su historial de cambios. */
export const getPlanPrices = async () => {
  const response = await api.get('/platform/plan-prices')
  return unwrap(response)
}

/**
 * Cambia el precio de un plan, en pesos. `priceArs: null` quita el override y
 * devuelve el mando al valor por defecto. Responde con el catálogo actualizado.
 */
export const updatePlanPrice = async ({ plan, priceArs, reason, confirmLowPrice = false }) => {
  const response = await api.put('/platform/plan-prices', {
    plan,
    priceArs,
    reason,
    // Solo después de que el servidor pidió confirmar (409 con
    // PLAN_PRICE_NEEDS_CONFIRMATION): un precio bajo el piso o una baja de más
    // de la mitad no se guardan de una.
    ...(confirmLowPrice ? { confirmLowPrice: true } : {}),
  })

  return unwrap(response)
}

/**
 * Les avisa el precio nuevo a una tanda de suscriptos del plan: un aumento lo pagan en
 * su renovación, con 15 días de aviso; una baja rige ya. `priceArs` es
 * el precio que se ve en pantalla: si cambió en el medio, el servidor rechaza
 * con 409 en vez de aplicar uno que nadie confirmó. Devuelve cuántos faltan;
 * quien llama repite hasta que no quede ninguno.
 */
export const applyPlanPriceToSubscribers = async ({ plan, priceArs, retryFailed = false }) => {
  const response = await api.post('/platform/plan-prices/apply', {
    plan,
    priceArs,
    retryFailed,
  })

  return unwrap(response)
}

export default {
  getPlatformMarginReport,
  getPlatformAiSpend,
  getTenantAiSpendDetail,
  updatePlatformAiBudget,
  setPlatformAiSwitch,
  updateTenantAiPolicy,
  getPlanPrices,
  updatePlanPrice,
  applyPlanPriceToSubscribers,
}

/**
 * El tipo de cambio con el que se convierten los costos de IA a pesos.
 *
 * Trae además de dónde sale, quién lo puso y hace cuántos días. El número solo
 * no alcanza: un 1530 cargado hoy y un 1530 que quedó de hace tres meses se
 * leen igual en la pantalla y significan cosas opuestas.
 */
export const getUsdRate = async () => {
  const response = await api.get('/platform/usd-rate')

  return unwrap(response)
}

/** Carga a mano los pesos por dólar. `rate: null` vuelve al valor por defecto. */
export const updateUsdRate = async ({ rate, reason }) => {
  const response = await api.put('/platform/usd-rate', { rate, reason })

  return unwrap(response)
}

/**
 * Lo que Henkart paga por mes por un servicio fijo, en dólares. `usd: null` lo deja
 * sin cargar. Los valores vigentes vienen en el reporte de margen.
 */
export const updateFixedCost = async ({ line, usd, reason }) => {
  const response = await api.put('/platform/fixed-costs', { line, usd, reason })

  return unwrap(response)
}

/**
 * El IVA de los planes, la comisión de Mercado Pago o los impuestos de Google, como
 * proporción (0.21 = 21%). `rate: null` vuelve al valor de Render. Los valores vigentes
 * vienen en el reporte de margen.
 */
export const updateRevenueAssumption = async ({ key, rate, reason }) => {
  const response = await api.put('/platform/revenue-assumptions', { key, rate, reason })

  return unwrap(response)
}

/**
 * Suspende o reactiva un comercio ENTERO.
 *
 * No borra nada: mueve `status` entre 'active' y 'suspended'. El corte lo aplica
 * tenantMiddleware, que resuelve únicamente comercios activos, así que un
 * suspendido deja de responder tanto en su tienda como en su panel — y sus
 * productos, órdenes, clientes e historial quedan intactos.
 *
 * Distinto de updateTenantAiPolicy({ suspended }), que corta SOLO la IA y deja
 * al comercio vendiendo.
 */
export const updateTenantStatus = async ({ tenantId, suspended, reason }) => {
  const response = await api.put(`/platform/tenant/${tenantId}/status`, { suspended, reason })

  return unwrap(response)
}

/**
 * Da de baja un comercio. Es la única operación de la pantalla que no se
 * deshace con un clic, y por eso exige el nombre escrito.
 *
 * NO borra el libro de consumo de IA: esas filas registran lo que Henkart pagó,
 * y sin ellas el gasto mensual de la plataforma dejaría de cuadrar con lo que
 * facturó el proveedor. El comercio sigue apareciendo en el reporte de gasto,
 * marcado como dado de baja.
 */
export const deleteTenant = async ({ tenantId, confirmName, reason }) => {
  const response = await api.delete(`/platform/tenant/${tenantId}`, {
    data: { confirmName, reason },
  })

  return unwrap(response)
}
