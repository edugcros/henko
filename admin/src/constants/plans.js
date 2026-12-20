// Lo que un plan es, sin lo que cuesta.
//
// El nombre, la descripción y la lista de funciones son texto de producto y
// viven acá. El PRECIO no: lo sirve el backend en /subscriptions/plans, porque
// es lo único de esto que cambia y que tiene que coincidir con lo que se cobra.
//
// Antes estaba todo mezclado y repetido: SubscriptionPage tenía su lista con
// precios, SubscriptionManagementPage tenía otra con precios distintos —26,14
// USD contra 40.000 ARS para el mismo plan— y CheckoutPage tenía su propia copia
// del tipo de cambio. Tres pantallas del mismo panel mostrando tres números para
// una misma cosa.

import { CrownOutlined, RocketOutlined } from '@ant-design/icons'

// Los dos planes del catálogo, y nada más.
//
// Estaban también 'free' y 'enterprise'. Se sacaron del catálogo del backend
// (ver AI_PLANS en aiPlanPolicy.js) y dejarlos acá no era inofensivo: cualquier
// pantalla que mostrara el plan de un comercio los seguía sabiendo dibujar, así
// que un valor viejo en la base se veía como un plan normal en vez de saltar a
// la vista.
export const PLAN_PRESENTATION = Object.freeze({
  starter: {
    name: 'Emprendedor',
    description: 'Las herramientas esenciales para poner en marcha una tienda.',
    icon: RocketOutlined,
    features: [
      'Hasta 100 productos',
      'Dominio personalizado',
      'Panel de estadísticas esencial',
      'Soporte por correo electrónico',
    ],
    actionLabel: 'Elegir Emprendedor',
    featured: false,
  },
  pro: {
    name: 'Profesional',
    description: 'Automatización y capacidad para una operación en crecimiento.',
    icon: CrownOutlined,
    features: [
      'Productos ilimitados',
      // «Más créditos de IA» y no «Analizador de productos con IA».
      //
      // Esa línea decía que el análisis de productos era del plan Profesional, y no lo es:
      // los dos planes lo tienen, cada uno con su cupo mensual. Mostrada al lado de los
      // cupos, la pantalla de planes se contradecía a sí misma. Lo que SÍ distingue al
      // Profesional es cuánto trae: más créditos en la misma bolsa. Los números salen del
      // catálogo.
      'Más créditos de IA',
      'Múltiples administradores',
      'Reportes avanzados',
      'Soporte prioritario',
    ],
    actionLabel: 'Elegir Profesional',
    featured: true,
  },
})

/** Los que se pueden contratar desde el panel, en el orden en que se muestran. */
export const SELLABLE_PLANS = Object.freeze(['starter', 'pro'])

export const getPlanName = plan => PLAN_PRESENTATION[plan]?.name || 'Desconocido'

/**
 * Un plan sin precio configurado no se puede contratar.
 *
 * Desde que los precios no viven en el código, `null` en un plan vendible
 * significa "el dueño todavía no lo definió" — no "es gratis" y no "es a
 * medida". Ofrecer el botón igual llevaría a un checkout que no puede cobrar.
 */
export const isPlanContratable = priceArs => typeof priceArs === 'number' && priceArs > 0

/**
 * Pesos, siempre. Henkart cobra en pesos y no hay precio en dólares en ningún
 * lado: el que se mostraba era una traducción congelada de una división vieja.
 */
export const formatArs = (value, { sinPrecio = 'A definir' } = {}) => {
  if (value === null || value === undefined) return sinPrecio

  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
    maximumFractionDigits: 0,
  }).format(value)
}

/**
 * Los cupos mensuales de IA que trae cada plan, para mostrarlos junto al precio.
 *
 * Los NÚMEROS salen del catálogo del backend (`limits` en /subscriptions/plans), que es
 * lo que el medidor aplica de verdad: escribirlos acá volvería a abrir la puerta a que la
 * pantalla diga una cifra y el cobro de cupo aplique otra. Acá solo está cómo se llama
 * cada cupo. Los tokens se omiten a propósito: a quien elige un plan le dicen «cuántos
 * créditos», no «cuántos millones de tokens».
 */
export const PLAN_QUOTA_LABELS = Object.freeze([
  ['vision', 'análisis de imágenes con IA'],
  ['agentMessages', 'mensajes del asistente de ventas'],
  ['imageEdits', 'fondos generados con IA'],
  ['marketAnalyses', 'análisis de mercado con IA'],
])

export const formatCount = value => new Intl.NumberFormat('es-AR').format(Number(value) || 0)

// Lo que descuenta cada acción de la bolsa. El orden es el mismo de los cupos.
const CREDIT_COST_LABELS = Object.freeze({
  vision: 'por análisis de imagen',
  agentMessages: 'por mensaje del asistente',
  // Es el mínimo: una edición descuenta según el motor que la hace.
  imageEdits: 'por fondo generado, o más según el motor de la edición',
  marketAnalyses: 'por análisis de mercado',
})

/**
 * Lo que trae un plan: la bolsa de créditos y lo que descuenta cada acción.
 *
 * No se muestran cupos por función porque la bolsa es compartida: «1.333 análisis» y
 * «4.000 mensajes» se leerían como una suma, y no se pueden tener los dos.
 */
export const getPlanQuotaLines = limits => {
  const credits = Number(limits?.credits)

  if (!(credits > 0)) {
    return PLAN_QUOTA_LABELS.filter(([key]) => Number(limits?.[key]) > 0).map(([key, label]) => ({
      key,
      label,
      amount: Number(limits[key]),
    }))
  }

  const costos = PLAN_QUOTA_LABELS.filter(([key]) => Number(limits.creditCosts?.[key]) > 0).map(
    ([key]) => {
      const amount = Number(limits.creditCosts[key])

      return {
        key,
        amount,
        label: `${amount === 1 ? 'crédito' : 'créditos'} ${CREDIT_COST_LABELS[key]}`,
      }
    },
  )

  return [{ key: 'credits', amount: credits, label: 'créditos de IA por mes' }, ...costos]
}

/**
 * Días que le quedan a la prueba gratis, o null si no está en prueba o ya venció.
 *
 * Lo usan el checkout y Mi suscripción. Mi suscripción tenía su propia cuenta,
 * sin el corte en cero: con la prueba vencida decía «termina en -3 días».
 */
export const trialDaysLeft = (subscriptionStatus, trialEndsAt, now = Date.now()) => {
  if (subscriptionStatus !== 'trialing' || !trialEndsAt) return null
  const ms = new Date(trialEndsAt).getTime() - now
  if (!Number.isFinite(ms) || ms <= 0) return null
  return Math.ceil(ms / (24 * 60 * 60 * 1000))
}

// ─── Hasta cuándo dura el cupo de IA ───────────────────────────────────────
//
// El cupo sigue al cobro (getPeriodAllowance en el backend): cada cobro habilita uno, la
// prueba tiene uno solo, y quien todavía no tiene un cobro confirmado ('unverified') tiene
// una parte hasta que llegue. Sin control de suscripción, se renueva el día 1.
// `mode` es el de credits.allowance en GET /ai-agent/budget. Decirle "el mes que viene"
// a quien paga el 15 lo manda a esperar en vano.
const MODOS_CON_COBRO = ['paid', 'carry', 'unpaid']

/** Hasta cuándo alcanza lo que queda, para "te quedan N …". */
export const aiQuotaHorizon = mode => {
  if (mode === 'trial') return 'para toda la prueba'
  if (mode === 'unverified') return 'hasta que se confirme el cobro de tu plan'
  if (MODOS_CON_COBRO.includes(mode)) return 'hasta tu próximo cobro'
  return 'este mes'
}

/** Cuándo vuelve el cupo una vez que se terminó. */
export const aiQuotaRenewal = mode => {
  if (mode === 'trial') return 'se habilita completo al activar tu plan'
  if (mode === 'unverified') return 'se habilita completo cuando se confirme el cobro de tu plan'
  if (MODOS_CON_COBRO.includes(mode))
    return 'se renueva con el próximo cobro, o podés subir de plan'
  return 'se renueva el mes que viene, o podés subir de plan'
}

// ─── El motivo de un cambio de plataforma ──────────────────────────────────
//
// Precio de un plan, freno, dólar, apagar la IA, gobernar, suspender o dar de
// baja un comercio: todos piden un motivo que queda en el historial, y el
// servidor rechaza los de menos de 10 caracteres (con «d» o «sx» el historial
// no explica nada). Vive acá, y no en platformService, porque los tests de las
// pantallas reemplazan ese servicio entero y así ejercitan la regla real.
export const MOTIVO_MINIMO = 10

export const motivoSuficiente = texto => String(texto || '').trim().length >= MOTIVO_MINIMO

// Para el `error` del campo: en rojo solo si ya se escribió algo y no alcanza.
export const motivoCorto = texto => {
  const largo = String(texto || '').trim().length
  return largo > 0 && largo < MOTIVO_MINIMO
}

// ─── Cómo le va a Henkart con cada comercio ─────────────────────────────────────
//
// «Pierde plata» mezclaba tres situaciones que se arreglan distinto. La cuenta interna no
// paga a propósito: su costo es un gasto de Henkart, no un cliente al que haya que subirle
// el precio. El que no tiene un cobro confirmado usa la IA con una parte reducida del plan
// mientras llega el pago: si no paga, esa plata se perdió. Y el que paga pero cuesta más de
// lo que deja es el único que dice que un precio o un tope están mal puestos.
//
// Vive acá porque la usan la pantalla de margen y la de gasto de IA, que muestran el mismo
// comercio: con una regla en cada una, la de gasto marcaba «pierde plata» a la cuenta
// interna que la de margen separaba como gasto propio.
export const MARGIN_CATEGORY = Object.freeze({
  LOSS: 'loss',
  UNPAID: 'unpaid',
  INTERNAL: 'internal',
  UNPRICED: 'unpriced',
  GAIN: 'gain',
})

/** La categoría de un comercio del reporte de margen. */
export const classifyMarginTenant = tenant => {
  if (tenant?.billingExempt) return MARGIN_CATEGORY.INTERNAL
  if (tenant?.estimatedMarginArs === null || tenant?.estimatedMarginArs === undefined) {
    return MARGIN_CATEGORY.UNPRICED
  }
  if (tenant.revenueBasis === 'no_verified_payment') return MARGIN_CATEGORY.UNPAID
  if (tenant.unprofitable) return MARGIN_CATEGORY.LOSS
  return MARGIN_CATEGORY.GAIN
}

export const MARGIN_CATEGORY_TEXT = Object.freeze({
  [MARGIN_CATEGORY.LOSS]: {
    label: 'Pierde plata',
    filterLabel: 'Pierden plata',
    help: 'Paga su plan, pero la IA y los correos le cuestan a Henkart más que su ingreso neto (lo cobrado menos IVA y comisión).',
  },
  [MARGIN_CATEGORY.UNPAID]: {
    label: 'Sin cobro confirmado',
    filterLabel: 'Sin cobro confirmado',
    help: 'No hay un cobro verificado que cubra este mes. Usa la IA con una parte reducida de su plan, y ese costo es pérdida hasta que pague.',
  },
  [MARGIN_CATEGORY.INTERNAL]: {
    label: 'Cuenta interna',
    filterLabel: 'Cuentas internas',
    help: 'Cuenta de Henkart exenta de pago. Su costo es gasto propio, no un cliente que pierde plata.',
  },
  [MARGIN_CATEGORY.UNPRICED]: {
    label: 'Sin precio',
    filterLabel: 'Sin precio',
    help: 'Su plan no tiene precio cargado: no hay un ingreso contra el cual comparar el costo.',
  },
  [MARGIN_CATEGORY.GAIN]: {
    label: 'Gana',
    filterLabel: 'Ganan',
    help: 'Su ingreso neto (lo cobrado menos IVA y comisión) cubre la IA y los correos.',
  },
})
