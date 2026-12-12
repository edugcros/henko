import { getTenantContext } from './tenantRequestContext.js'
import { getPlatformOwnerContext, getPlatformBackgroundContext } from './platformAccessContext.js'

const ALL_TEST_OPERATIONS = [
  'find',
  'findOne',
  'countDocuments',
  'distinct',
  'aggregate',
  'findOneAndUpdate',
  'updateMany',
  'updateOne',
  'deleteMany',
  'deleteOne',
  'findOneAndDelete',
  'findOneAndReplace',
  'replaceOne',
  'insertMany',
]

/**
 * Cada escape declara modelo, operación y contexto permitido.
 * platform-owner se reserva a requests HTTP verificadas por allowlist.
 * platform-readonly puede ejecutarse desde un servicio interno sin contexto
 * tenant, pero jamás desde una request normal de comercio.
 */
const POLICIES = Object.freeze({
  'auth:admin-email-uniqueness': {
    models: ['User'],
    operations: ['findOne', 'exists'],
    access: 'admin-email-identity',
  },
  'auth:email-verification-token': {
    models: ['User'],
    operations: ['findOne'],
    access: 'one-time-token',
    tokenField: 'emailVerificationToken',
    expiryField: 'emailVerificationExpires',
  },
  'auth:password-reset-token': {
    models: ['User'],
    operations: ['findOne'],
    access: 'one-time-token',
    tokenField: 'passwordResetToken',
    expiryField: 'passwordResetExpires',
  },
  'webhook:whatsapp-agent-discovery': {
    models: ['AiAgent'],
    operations: ['findOne'],
    access: 'no-tenant-context',
  },
  'webhook:email-optout-signed': {
    models: ['AiCartRecovery'],
    operations: ['findOne'],
    access: 'no-tenant-context',
  },
  'worker:cart-recovery': {
    models: ['AiCartRecovery'],
    operations: ['findOneAndUpdate', 'updateMany'],
    access: 'no-tenant-context',
  },
  'worker:abandoned-cart-detection': {
    models: ['AiCampaignRule', 'AiCartRecovery', 'Cart'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'worker:ai-insight-cycle': {
    models: ['AiInsight'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'worker:payment-effects-recovery': {
    models: ['Order'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'worker:stale-ai-operations': {
    models: ['AiOperation'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'worker:product-analysis-scheduler': {
    models: ['ProductAnalysisJob'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'worker:price-history-audit': {
    models: ['ProductPriceHistory', 'Product'],
    operations: ['aggregate', 'find'],
    access: 'no-tenant-context',
  },
  'worker:order-financial-audit': {
    models: ['Order'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'script:reconcile-ai-accounting': {
    models: ['AiUsage'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'script:catalog-variant-backfill': {
    models: ['Product'],
    operations: ['find'],
    access: 'no-tenant-context',
  },

  'platform:cuenta-del-dueno': {
    models: ['User'],
    operations: ['findOne', 'exists'],
    access: 'platform-owner',
  },
  'worker:platform-commitment': {
    models: ['AiTenantPolicy'],
    operations: ['find'],
    access: 'platform-background',
  },
  'platform:reconciliacion-ia': {
    models: ['AiConsumptionLedger'],
    operations: ['aggregate'],
    access: 'platform-background',
  },
  'platform:relleno-libro': {
    models: ['AiProviderCall', 'AiConsumptionLedger'],
    operations: ['find'],
    access: 'platform-background',
  },
  'platform:auditoria-contable-ia': {
    models: ['AiConsumptionLedger', 'AiUsage'],
    operations: ['aggregate'],
    access: 'platform-background',
  },
  'platform:internal-readonly': {
    models: ['AiConsumptionLedger', 'AiProviderCall', 'AiUsage'],
    operations: ['find', 'findOne', 'aggregate'],
    access: 'platform-owner-or-background',
  },
  'platform:internal-spend-readonly': {
    models: ['AiConsumptionLedger', 'AiProviderCall', 'AiUsage'],
    operations: ['find', 'findOne', 'aggregate'],
    access: 'platform-readonly',
  },
  'platform:reporte-de-gasto-ia': {
    models: ['AiConsumptionLedger', 'AiProviderCall', 'AiUsage'],
    operations: ['find', 'findOne', 'aggregate'],
    access: 'platform-owner',
  },
  'platform:reporte-ruta-modelo-ia': {
    models: ['AiProviderCall'],
    operations: ['aggregate'],
    access: 'platform-owner',
  },
  'platform:detalle-de-comercio': {
    models: ['AiConsumptionLedger'],
    operations: ['aggregate'],
    access: 'platform-owner',
  },
  'platform:ai-tenant-policies': {
    models: ['AiTenantPolicy'],
    operations: ['find'],
    access: 'platform-owner',
  },
  'platform:margen': {
    models: ['Order', 'AiCartRecovery', 'WishlistPromotionNotification', 'AiUsage'],
    operations: ['find', 'aggregate'],
    access: 'platform-owner',
  },
  'test:fixture-cleanup': {
    models: ['*'],
    operations: ALL_TEST_OPERATIONS,
    access: 'test-only',
  },
})

const createBypassError = ({ scope, modelName, operation, reason }) => {
  const error = new Error(
    `[Tenant] Cross-tenant bypass rejected for ${modelName || 'unknown model'}.${operation || 'unknown operation'}: ${reason}`,
  )
  error.code = 'TENANT_BYPASS_UNAUTHORIZED'
  error.model = modelName || null
  error.operation = operation || null
  error.platformScope = scope || null
  return error
}

const getFilter = context => {
  try {
    return context?.getFilter?.() || context?.filter || {}
  } catch {
    return {}
  }
}

export const authorizeTenantBypass = ({ context, modelName, operation }) => {
  const options = context?.getOptions?.() || context?.options || {}
  const scope = String(options.platformScope || '').trim()
  const policy = POLICIES[scope]

  if (!scope || !policy) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'scope ausente o no registrado',
    })
  }

  if (
    !(policy.models.includes('*') || policy.models.includes(modelName)) ||
    !policy.operations.includes(operation)
  ) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'modelo u operación fuera del alcance registrado',
    })
  }

  const tenantContext = getTenantContext()
  const hasTenantRequest = Boolean(tenantContext?.tenantId)
  const platformOwner = getPlatformOwnerContext()
  const platformBackground = getPlatformBackgroundContext()

  if (policy.access === 'test-only') {
    if (process.env.NODE_ENV !== 'test') {
      throw createBypassError({ scope, modelName, operation, reason: 'scope exclusivo de pruebas' })
    }
    return true
  }

  if (policy.access === 'no-tenant-context' && hasTenantRequest) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'un worker/webhook no puede cruzar comercios desde una request tenant-scoped',
    })
  }

  if (
    policy.access === 'platform-readonly' &&
    hasTenantRequest &&
    !platformOwner
  ) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'la request tenant-scoped no está autorizada como dueño de plataforma',
    })
  }

  if (
    policy.access === 'platform-background' &&
    !platformBackground
  ) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'la reconciliación requiere contexto interno de plataforma',
    })
  }

  if (
    policy.access === 'platform-readonly' &&
    !hasTenantRequest &&
    !platformOwner &&
    !platformBackground
  ) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'el acceso interno requiere contexto de tarea de plataforma',
    })
  }

  if (policy.access === 'platform-owner' && !platformOwner) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'falta el contexto verificado de dueño de plataforma',
    })
  }

  if (
    policy.access === 'platform-owner-or-background' &&
    !platformOwner &&
    !platformBackground
  ) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'requiere dueño de plataforma o contexto interno verificado',
    })
  }

  if (
    policy.access === 'platform-owner-or-background' &&
    hasTenantRequest &&
    !platformOwner
  ) {
    throw createBypassError({
      scope,
      modelName,
      operation,
      reason: 'la request tenant-scoped no está autorizada para cruces globales',
    })
  }

  if (policy.access === 'one-time-token') {
    const filter = getFilter(context)
    const keys = Object.keys(filter)
    const tokenHash = filter[policy.tokenField]
    const expiry = filter[policy.expiryField]
    const validTokenHash =
      typeof tokenHash === 'string' && /^[a-f0-9]{64}$/i.test(tokenHash)
    const validExpiry =
      Boolean(expiry && expiry.$gt != null && Number.isFinite(new Date(expiry.$gt).getTime()))

    if (
      keys.length !== 2 ||
      !keys.includes(policy.tokenField) ||
      !keys.includes(policy.expiryField) ||
      !validTokenHash ||
      !validExpiry
    ) {
      throw createBypassError({
        scope,
        modelName,
        operation,
        reason: 'la búsqueda solo permite hash de token de un solo uso y fecha de expiración',
      })
    }
  }

  if (policy.access === 'admin-email-identity') {
    const filter = getFilter(context)
    const keys = Object.keys(filter)
    const email = typeof filter.email === 'string' ? filter.email.trim() : ''

    if (
      !email ||
      filter.role !== 'admin' ||
      keys.some(key => !['email', 'role'].includes(key))
    ) {
      throw createBypassError({
        scope,
        modelName,
        operation,
        reason: 'la búsqueda global solo permite email exacto y role=admin',
      })
    }
  }

  return true
}

export const tenantBypassPolicies = POLICIES
