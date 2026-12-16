// 📁 src/services/aiAgent/aiAbandonedCartDetectorService.js
import AiAgent from '../../models/aiAgentModel.js'
import AiCampaignRule from '../../models/aiCampaignRuleModel.js'
import Cart from '../../models/cartModel.js'
import Tenant from '../../models/tenantModel.js'
import AiCartRecovery from '../../models/aiCartRecoveryModel.js'
import {
  buildBlockingRecoveryFilter,
  buildCartDedupeKey,
  createCartRecoveryFromCart,
  evaluateCartRecoveryReadiness,
} from './aiCartRecoveryService.js'
import { isStorePaused } from '../platform/storePauseService.js'

const DAY_MS = 24 * 60 * 60 * 1000

// Pasado este plazo ya no se le escribe: un carrito de hace meses no está
// "abandonado", está olvidado, y el recordatorio llega como spam.
const MAX_CART_AGE_MS = 7 * DAY_MS

const CART_BATCH_SIZE = 200

const toSafeNumber = (value, fallback) => {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

const serializeId = value => {
  return value ? String(value) : null
}

const groupByTenant = items => {
  const groups = new Map()

  for (const item of items) {
    const key = String(item.tenantId)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }

  return groups
}

/**
 * Los comercios que hoy pueden recuperar carritos, y por qué no pueden los otros.
 *
 * Antes se tomaban los 50 carritos más viejos de TODA la plataforma y después se
 * miraba si servían. Bastaban 50 de un comercio sin configurar, o ya avisados, para
 * ocupar el cupo de cada pasada: nunca se llegaba a los demás.
 */
const loadTenants = async ({ tenantId }) => {
  const crossTenant = { ignoreTenant: true, platformScope: 'worker:abandoned-cart-detection' }

  const rules = await AiCampaignRule.find({
    type: 'abandoned_cart',
    enabled: true,
    ...(tenantId ? { tenantId } : {}),
  })
    .select('tenantId channel trigger.minCartAmountCents')
    .setOptions(crossTenant)
    .lean()

  const rulesByTenant = groupByTenant(rules)
  const tenantIds = [...rulesByTenant.keys()]

  if (tenantIds.length === 0) return { ready: new Map(), skipped: [] }

  const [agents, tenants] = await Promise.all([
    AiAgent.find({ tenantId: { $in: tenantIds } })
      .select('tenantId enabled channels.whatsapp.enabled')
      .setOptions(crossTenant)
      .lean(),
    Tenant.find({ _id: { $in: tenantIds }, status: 'active' })
      .setOptions(crossTenant)
      .lean(),
  ])

  const agentByTenant = new Map(agents.map(agent => [String(agent.tenantId), agent]))
  const ready = new Map()
  const skipped = []

  for (const tenant of tenants) {
    const key = String(tenant._id)

    if (isStorePaused(tenant)) {
      skipped.push({ tenantId: key, status: 'skipped', reason: 'store_paused' })
      continue
    }

    const tenantRules = rulesByTenant.get(key)
    const readiness = evaluateCartRecoveryReadiness({
      agent: agentByTenant.get(key),
      rules: tenantRules,
    })

    if (!readiness.ready) {
      // Por qué NO se recupera: sin esto, un comercio con el canal apagado es
      // indistinguible de una función rota.
      skipped.push({ tenantId: key, status: 'skipped', reason: readiness.reason })
      continue
    }

    ready.set(key, {
      tenant,
      minCartAmountCents: Math.min(
        ...tenantRules.map(rule => Number(rule.trigger?.minCartAmountCents || 0)),
      ),
    })
  }

  return { ready, skipped }
}

/** De una tanda de carritos, los que todavía no se atendieron. */
const withoutHandledCarts = async carts => {
  const handled = await AiCartRecovery.find({
    cartId: { $in: carts.map(cart => cart._id) },
    $or: [
      buildBlockingRecoveryFilter(),
      // Este mismo estado del carrito ya tuvo su intento, haya salido bien o no.
      { dedupeKey: { $in: carts.map(buildCartDedupeKey) } },
    ],
  })
    .select('cartId')
    .setOptions({ ignoreTenant: true, platformScope: 'worker:abandoned-cart-detection' })
    .lean()

  const handledIds = new Set(handled.map(recovery => String(recovery.cartId)))

  return carts.filter(cart => !handledIds.has(String(cart._id)))
}

const isBelowMinimum = ({ cart, minCartAmountCents }) => {
  const amount = Number(cart.totalAfterDiscount || cart.cartTotal || 0)

  return amount > 0 && Math.round(amount * 100) < minCartAmountCents
}

/**
 * Busca carritos abandonados y les programa el recordatorio.
 *
 * `limit` es cuántos se programan por pasada, no cuántos se miran: los que ya se
 * atendieron no le ocupan lugar a los que faltan.
 */
export const detectAbandonedCarts = async ({
  olderThanMinutes = 30,
  limit = 50,
  tenantId = null,
} = {}) => {
  const safeOlderThanMinutes = Math.min(
    Math.max(toSafeNumber(olderThanMinutes, 30), 5),
    60 * 24 * 30,
  )
  const safeLimit = Math.min(Math.max(toSafeNumber(limit, 50), 1), 250)
  const threshold = new Date(Date.now() - safeOlderThanMinutes * 60 * 1000)
  const oldest = new Date(threshold.getTime() - MAX_CART_AGE_MS)

  const { ready, skipped } = await loadTenants({ tenantId })
  const results = [...skipped]

  if (ready.size === 0) return results

  let scheduled = 0

  const processBatch = async carts => {
    const candidates = carts.filter(
      cart =>
        !isBelowMinimum({
          cart,
          minCartAmountCents: ready.get(String(cart.tenantId)).minCartAmountCents,
        }),
    )

    for (const cart of await withoutHandledCarts(candidates)) {
      if (scheduled >= safeLimit) return

      const entry = { cartId: serializeId(cart._id), tenantId: serializeId(cart.tenantId) }

      try {
        const recovery = await createCartRecoveryFromCart({
          tenantId: cart.tenantId,
          tenant: ready.get(String(cart.tenantId)).tenant,
          cart,
          userId: cart.userId || null,
        })

        if (!recovery) {
          // Todo prendido: lo que falta es del carrito. El caso típico es un
          // comprador que borró la cuenta o no dejó con qué contactarlo.
          results.push({ ...entry, status: 'skipped', reason: 'cart_without_reachable_contact' })
          continue
        }

        scheduled += 1
        results.push({ ...entry, recoveryId: serializeId(recovery._id), status: 'scheduled' })
      } catch (error) {
        results.push({ ...entry, status: 'failed', error: error?.message || 'unknown_error' })
      }
    }
  }

  const cursor = Cart.find({
    tenantId: { $in: [...ready.keys()] },
    updatedAt: { $gte: oldest, $lte: threshold },
    'products.0': { $exists: true },
  })
    .setOptions({ ignoreTenant: true, platformScope: 'worker:abandoned-cart-detection' })
    .sort({ updatedAt: 1 })
    .lean()
    .cursor({ batchSize: CART_BATCH_SIZE })

  let batch = []

  try {
    for await (const cart of cursor) {
      batch.push(cart)

      if (batch.length >= CART_BATCH_SIZE) {
        await processBatch(batch)
        batch = []
        if (scheduled >= safeLimit) break
      }
    }

    if (batch.length > 0 && scheduled < safeLimit) await processBatch(batch)
  } finally {
    await cursor.close().catch(() => null)
  }

  return results
}
