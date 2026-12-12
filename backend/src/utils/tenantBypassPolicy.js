import { getTenantContext } from './tenantRequestContext.js'
import { getPlatformOwnerContext } from './platformAccessContext.js'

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
 * Lista de excepciones explícitas.
 *
 * Una etiqueta arbitraria ya no autoriza un bypass. Cada scope declara qué
 * modelos y operaciones puede cruzar y bajo qué contexto. Agregar una nueva
 * excepción exige tocar esta lista y revisar el call-site en el mismo PR.
 */
const POLICIES = Object.freeze({
  // Identidad global de administradores: se limita a email + role=admin.
  // No admite filtros libres ni búsquedas por otros campos.
  'auth:admin-email-uniqueness': {
    models: ['User'],
    operations: ['findOne', 'exists'],
    access: 'admin-email-identity',
  },

  // Tokens de un solo uso: rutas públicas sin tenant middleware. El alcance
  // limita el filtro a hash opaco + expiración, nunca a una identidad elegida
  // por el cliente.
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

  // Los webhooks necesitan resolver el comercio antes de tener tenant context.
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

  // Workers globales: solo fuera de una request asociada a un comercio.
  'worker:cart-recovery': {
    models: ['AiCartRecovery'],
    operations: ['findOneAndUpdate', 'updateMany'],
    access: 'no-tenant-context',
  },
  'worker:abandoned-cart-detection': {
    models: ['AiCampaignRule', 'AiCartRecovery', 'Cart', 'AiAgent'],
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

  // Backfills explícitos, ejecutados como scripts operativos.
  'script:reconcile-ai-accounting': {
    models: ['AiUsage'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'worker:platform-commitment': {
    models: ['AiTenantPolicy'],
    operations: ['find'],
    access: 'no-tenant-context',
  },
  'script:catalog-variant-backfill': {
    models: ['Product'],
    operations: ['find'],
    access: 'no-tenant-context',
  },

  // Acceso a plataforma. En HTTP exige el contexto emitido por
  // requirePlatformOwner; ciertos procesos de reconciliación también corren
  // como jobs/CLI, siempre fuera de cualquier tenant request.
  'platform:cuenta-del-dueno': {
    models: ['User'],
    operations: ['findOne', 'exists'],
    access: 'platform-owner',
  },
  'platform:reconciliacion-ia': {
    models: ['AiConsumptionLedger'],
    operations: ['aggregate'],
    access: 'platform-owner-or-background',
  },
  'platform:relleno-libro': {
    models: ['AiProviderCall', 'AiConsumptionLedger'],
    operations: ['find'],
    access: 'platform-owner-or-background',
  },
  'platform:auditoria-contable-ia': {
    models: ['AiConsumptionLedger', 'AiUsage'],
    operations: ['aggregate'],
    access: 'platform-owner-or-background',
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

  // Exclusivo de pruebas. No existe autorización test fuera de NODE_ENV=test.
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

/**
 * Autoriza el escape del plugin. El contexto de plataforma es una segunda
 * prueba independiente de platformScope: solo lo crea requirePlatformOwner
 * después de autenticar, comprobar rol admin y validar la allowlist.
 */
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

  if (policy.access === 'one-time-token') {
    const filter = getFilter(context)
    const keys = Object.keys(filter)
    const tokenHash = filter[policy.tokenField]
    const expiry = filter[policy.expiryField]
    const validTokenHash =
      typeof tokenHash === 'string' && /^[a-f0-9]{64}$/i.test(tokenHash)
    const validExpiry = Boolean(expiry && expiry.$gt != null && Number.isFinite(new Date(expiry.$gt).getTime()))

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
