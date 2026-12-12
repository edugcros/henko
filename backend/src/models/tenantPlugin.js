// 📁 src/models/tenantPlugin.js
// VERSIÓN PRODUCCIÓN - AISLAMIENTO TENANT-SCOPED PARA MONGOOSE

import mongoose from 'mongoose'

import { getTenantContext } from '../utils/tenantRequestContext.js'
import { authorizeTenantBypass } from '../utils/tenantBypassPolicy.js'
import logger from '../../config/logger.js'

const { Types } = mongoose

// Las actualizaciones con pipeline ([{ $set: ... }]) están permitidas a propósito:
// el presupuesto de IA y los pagos las usan para reservar y descontar en una sola
// escritura, y applyTenantUpdateGuard las revisa igual que a un update común.
// Mongoose 9 las rechaza si no se habilitan. Se hace acá porque todo modelo con
// comercio carga este archivo, así vale igual en el servidor, los scripts y los
// tests.
mongoose.set('updatePipeline', true)

// =====================================================
// Helpers
// =====================================================

const ensureObjectId = value => {
  if (!value) return null

  if (value instanceof Types.ObjectId) {
    return value
  }

  if (!Types.ObjectId.isValid(String(value))) {
    return null
  }

  return new Types.ObjectId(String(value))
}

const createTenantError = ({ code, message, model }) => {
  const error = new Error(message)
  error.code = code
  if (model) error.model = model
  return error
}

const getQueryOptions = context => {
  return context?.getOptions?.() || context?.options || {}
}

/**
 * El aislamiento solo se saltea cuando alguien lo pide EXPLÍCITAMENTE en la
 * consulta.
 *
 * Acá vivía además `process.env.NODE_ENV === 'test'`, que apagaba el plugin
 * entero durante los tests. El efecto no era un bug: era peor. Volvía
 * indetectable una clase completa de fallo — ninguna prueba de este proyecto
 * podía descubrir una fuga entre comercios, que es la propiedad sobre la que
 * descansa todo el modelo multi-tenant. Y encima un test que INTENTARA
 * verificar el aislamiento fallaba contra código correcto, lo que invita a
 * "arreglar" algo que nunca estuvo roto.
 *
 * Se sacó después de medirlo: los 332 tests pasan igual sin ese atajo. No lo
 * necesitaba ninguno; solo quitaba seguridad.
 *
 * La salida explícita —`ignoreTenant` / `skipTenant` en las opciones de la
 * consulta— sigue estando, y es la que corresponde: un reporte de plataforma
 * que cruza comercios lo declara en el lugar donde lo hace, y se lee.
 */
const shouldIgnoreTenant = context => {
  const options = getQueryOptions(context)

  return Boolean(
    options.ignoreTenant || options.skipTenant || context?._mongooseOptions?.ignoreTenant,
  )
}

/**
 * Deja rastro cuando alguien escapa el aislamiento desde adentro de una request
 * que YA tiene tenant.
 *
 * POR QUÉ ESA CONDICIÓN Y NO OTRA
 *
 * `ignoreTenant` no se puede prohibir: hay operaciones que cruzan comercios por
 * definición —el gasto de IA de la plataforma, el worker de recuperación de
 * carritos, buscar un usuario por email antes de saber a qué comercio
 * pertenece— y sin la salida habría que reimplementarlas peor.
 *
 * Pero esos casos comparten algo: NO hay tenant en el contexto. Un worker, un
 * script y una request pre-login corren sin contexto. Cuando sí lo hay, el
 * comercio de esa request ya está determinado, y saltear el filtro significa ir
 * a buscar datos fuera de él. Ese es el único caso que hay que mirar.
 *
 * ESA REGLA TENÍA UNA EXCEPCIÓN QUE NO VI, y la encontró producción.
 *
 * El login NO corre sin contexto: resolveTenantByDomain resuelve el comercio a
 * partir del dominio ANTES de saber quién es el usuario. Así que buscar un
 * usuario por email —que es cross-tenant por definición, porque todavía no se
 * sabe a qué comercio pertenece— ocurre con un tenant ya en contexto, y la
 * guarda lo marcaba como sospechoso en cada inicio de sesión.
 *
 * Un aviso de nivel error en cada login es exactamente lo que esta guarda no
 * tenía que ser: ruido que enseña a ignorar el log. Los diez puntos del camino
 * de autenticación declaran su motivo con platformScope y ya no gritan.
 *
 * QUÉ HACE Y QUÉ NO
 *
 * Registra, no bloquea. Bloquear en runtime convertiría un uso legítimo que no
 * anticipé en una caída de producción; el objetivo acá es que un escape nuevo y
 * descuidado sea imposible de no ver, no atajarlo a ciegas.
 *
 * `platformScope` es la forma de declarar que el cruce es a propósito: se
 * escribe el motivo en el mismo lugar donde se saltea, que es exactamente lo
 * que se quiere poder leer en una revisión.
 */
const authorizeTenantBypassOrThrow = (context, { modelName, operation }) => {
  authorizeTenantBypass({ context, modelName, operation })

  // Mantener una señal de observabilidad sin generar un error por cada lectura
  // global autorizada. Los rechazos ya llevan código y contexto estructurado.
  logger.debug('[Tenant] Bypass cross-tenant autorizado', {
    model: modelName,
    operation,
    platformScope: String(getQueryOptions(context).platformScope || '').trim(),
    tenantEnContexto: getTenantContext()?.tenantId
      ? String(getTenantContext().tenantId)
      : null,
  })
}

const getTenantIdFromQueryContext = context => {
  const options = getQueryOptions(context)
  const filter = context.getFilter?.() || {}
  const requestContext = getTenantContext()

  return (
    options.tenantId || context?._tenantId || requestContext?.tenantId || filter.tenantId || null
  )
}

const getTenantIdFromDocumentContext = doc => {
  const requestContext = getTenantContext()

  return (
    doc?.$__?.saveOptions?.tenantId ||
    doc?._tenantId ||
    requestContext?.tenantId ||
    doc?.tenantId ||
    null
  )
}

// Los operadores que escriben un campo de primer nivel. $setOnInsert no está:
// se admite con el mismo comercio (assertValidTenantUpsert). Los de arrays van
// aparte (assertNoTenantMutationInNestedOperators).
const FIELD_WRITE_OPERATORS = [
  '$set',
  '$unset',
  '$rename',
  '$inc',
  '$mul',
  '$min',
  '$max',
  '$currentDate',
]

// Las etapas de un update con pipeline que pueden escribir tenantId.
const PIPELINE_WRITE_STAGES = [
  '$set',
  '$addFields',
  '$unset',
  '$project',
  '$replaceRoot',
  '$replaceWith',
]

const isExclusion = value => value === 0 || value === false

const projectDropsTenant = projection => {
  if (!projection || typeof projection !== 'object') return false

  const fields = Object.entries(projection).filter(([field]) => field !== '_id')
  const tenant = projection.tenantId

  if (tenant !== undefined) return tenant !== 1 && tenant !== true
  // Sin tenantId en la proyección: la de exclusión lo conserva, la de
  // inclusión lo descarta.
  return fields.some(([, value]) => !isExclusion(value))
}

const pipelineStageWritesTenant = stage =>
  PIPELINE_WRITE_STAGES.some(operator => {
    const value = stage?.[operator]
    if (value === undefined) return false
    // $replaceRoot/$replaceWith cambian el documento entero, y con él su
    // comercio. $unset admite un nombre o una lista.
    if (operator === '$replaceRoot' || operator === '$replaceWith') return true
    if (typeof value === 'string') return value === 'tenantId'
    if (Array.isArray(value)) return value.includes('tenantId')
    // Un $project que INCLUYE campos descarta todos los demás: si tenantId no
    // está incluido tal cual, el documento queda sin comercio aunque la etapa
    // no lo nombre.
    if (operator === '$project') return projectDropsTenant(value)
    return value?.tenantId !== undefined
  })

const hasForbiddenTenantMutation = update => {
  if (!update) return false

  // Un update con pipeline (un array de etapas) no pasa por los operadores de
  // abajo: sin esto, `[{ $set: { tenantId } }]` movía el documento.
  if (Array.isArray(update)) return update.some(pipelineStageWritesTenant)

  return Boolean(
    update.tenantId !== undefined ||
    FIELD_WRITE_OPERATORS.some(operator => update[operator]?.tenantId !== undefined),
  )
}

const assertValidTenantUpsert = ({ update, tenantId, modelName }) => {
  const upsertTenantId = update?.$setOnInsert?.tenantId

  if (upsertTenantId === undefined) return

  const normalizedContextTenantId = ensureObjectId(tenantId)
  const normalizedUpsertTenantId = ensureObjectId(upsertTenantId)

  if (
    !normalizedContextTenantId ||
    !normalizedUpsertTenantId ||
    !normalizedUpsertTenantId.equals(normalizedContextTenantId)
  ) {
    throw createTenantError({
      code: 'TENANT_MUTATION_FORBIDDEN',
      model: modelName,
      message: `[Tenant] Cannot modify tenantId for model "${modelName}"`,
    })
  }
}

const assertNoTenantMutationInNestedOperators = update => {
  if (!update) return

  const operators = ['$push', '$addToSet', '$pull', '$pullAll', '$pop']

  for (const operator of operators) {
    if (!update[operator]) continue

    const serialized = JSON.stringify(update[operator])

    if (serialized.includes('tenantId')) {
      throw createTenantError({
        code: 'TENANT_MUTATION_FORBIDDEN',
        message: '[Tenant] Cannot modify tenantId in nested update operators',
      })
    }
  }
}

/**
 * findOneAndReplace / replaceOne: el reemplazo es el documento entero, así que
 * su tenantId no es una "mutación" a rechazar sino el campo que tiene que
 * quedar. Sin él el documento quedaría huérfano; con otro, en otro comercio.
 */
const assertTenantReplacement = ({ query, tenantId, modelName }) => {
  const replacement = query.getUpdate?.()
  if (!replacement || typeof replacement !== 'object') return

  const normalizedTenantId = ensureObjectId(tenantId)
  const replacementTenantId = replacement.tenantId

  if (replacementTenantId === undefined) {
    if (normalizedTenantId) query.setUpdate({ ...replacement, tenantId: normalizedTenantId })
    return
  }

  const normalizedReplacement = ensureObjectId(replacementTenantId)

  if (
    !normalizedTenantId ||
    !normalizedReplacement ||
    !normalizedReplacement.equals(normalizedTenantId)
  ) {
    throw createTenantError({
      code: 'TENANT_MUTATION_FORBIDDEN',
      model: modelName,
      message: `[Tenant] Cannot modify tenantId for model "${modelName}"`,
    })
  }
}

const addTenantFilter = ({ query, tenantId, modelName }) => {
  const currentFilter = query.getFilter() || {}
  const normalizedTenantId = ensureObjectId(tenantId)

  if (!normalizedTenantId) {
    throw createTenantError({
      code: 'TENANT_INVALID',
      model: modelName,
      message: `[Tenant] Missing or invalid tenantId for model "${modelName}"`,
    })
  }

  if (currentFilter.tenantId) {
    const existingTenantId = ensureObjectId(currentFilter.tenantId)

    if (!existingTenantId || !existingTenantId.equals(normalizedTenantId)) {
      throw createTenantError({
        code: 'TENANT_MISMATCH',
        model: modelName,
        message:
          `[Tenant] Tenant mismatch for model "${modelName}": ` +
          `filter=${currentFilter.tenantId} context=${normalizedTenantId}`,
      })
    }

    return
  }

  query.setQuery({
    ...currentFilter,
    tenantId: normalizedTenantId,
  })
}

const getTenantIdFromPipeline = pipeline => {
  const tenantMatch = pipeline.find(stage => stage?.$match?.tenantId !== undefined)
  return tenantMatch?.$match?.tenantId || null
}

// Un $match de comercio solo acota si es la PRIMERA etapa. Más adelante
// —después de un $group, un $lookup o un $unionWith— llega tarde: las etapas
// anteriores ya corrieron sobre todos los comercios.
//
// Y solo si es el comercio que corresponde: `{ tenantId: null }` (o cualquier
// cosa que no sea ese id) no acota a la tienda, y omitir el filtro por eso
// devolvía filas sin comercio.
const isTenantScopedFromStart = (pipeline, tenantId) =>
  Boolean(ensureObjectId(pipeline[0]?.$match?.tenantId)?.equals(tenantId))

// =====================================================
// Plugin
// =====================================================

/**
 * Plugin de aislamiento tenant-scoped.
 *
 * IMPORTANTE:
 * Aplicar explícitamente solo en schemas raíz tenant-scoped:
 *
 *   schema.plugin(tenantPlugin)
 *
 * No registrar globalmente con mongoose.plugin().
 */

export const tenantPlugin = (schema, options = {}) => {
  // 1. Añadimos el campo tenantId solo si no existe
  if (options.addTenantField !== false && !schema.path('tenantId')) {
    schema.add({
      tenantId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Tenant',
        required: true,
        index: true,
      },
    })
  }

  function applyTenantFilter() {
    if (shouldIgnoreTenant(this)) {
      authorizeTenantBypassOrThrow(this, {
        modelName: this.model?.modelName,
        operation: this.op || 'find',
      })
      return
    }

    addTenantFilter({
      query: this,
      tenantId: getTenantIdFromQueryContext(this),
      modelName: this.model?.modelName,
    })
  }

  function applyTenantUpdateGuard() {
    if (shouldIgnoreTenant(this)) {
      authorizeTenantBypassOrThrow(this, {
        modelName: this.model?.modelName,
        operation: this.op || 'update',
      })
      return
    }

    const update = this.getUpdate?.() || {}
    const tenantId = getTenantIdFromQueryContext(this)

    if (hasForbiddenTenantMutation(update)) {
      throw createTenantError({
        code: 'TENANT_MUTATION_FORBIDDEN',
        model: this.model?.modelName,
        message: `[Tenant] Cannot modify tenantId for model "${this.model?.modelName}"`,
      })
    }

    assertValidTenantUpsert({
      update,
      tenantId,
      modelName: this.model?.modelName,
    })
    assertNoTenantMutationInNestedOperators(update)
    addTenantFilter({
      query: this,
      tenantId,
      modelName: this.model?.modelName,
    })
  }

  function applyTenantReplaceGuard() {
    if (shouldIgnoreTenant(this)) {
      authorizeTenantBypassOrThrow(this, {
        modelName: this.model?.modelName,
        operation: this.op || 'replace',
      })
      return
    }

    const tenantId = getTenantIdFromQueryContext(this)

    assertTenantReplacement({ query: this, tenantId, modelName: this.model?.modelName })
    addTenantFilter({ query: this, tenantId, modelName: this.model?.modelName })
  }

  // Cada operación de consulta de Mongoose tiene su propio hook: la que no está
  // en estas listas corre SIN filtro de comercio. findByIdAndDelete (que es
  // findOneAndDelete), distinct y los reemplazos no estaban; hoy todos sus
  // usos pasan el tenantId a mano, y eso es lo que no puede depender de que
  // nadie se olvide.
  // `count` y `findOneAndRemove` ya no existen desde Mongoose 8.
  schema.pre(['find', 'findOne', 'countDocuments', 'distinct'], applyTenantFilter)
  schema.pre(
    ['findOneAndUpdate', 'updateMany', 'updateOne', 'deleteMany', 'deleteOne', 'findOneAndDelete'],
    applyTenantUpdateGuard,
  )
  schema.pre(['findOneAndReplace', 'replaceOne'], applyTenantReplaceGuard)

  // insertMany no dispara el hook de save: sin esto, cada fila entraba con el
  // tenantId que trajera, aunque fuera de otro comercio que el de la request.
  //
  // Se envuelve el estático en vez de usar schema.pre('insertMany'): desde
  // Mongoose 9 ese hook recibe solo los documentos, sin las opciones, y acá
  // hacen falta (tenantId, ignoreTenant, platformScope). Con el hook, un
  // insertMany con { tenantId } de otro comercio dejaría de rechazarse.
  const original = mongoose.Model.insertMany
  schema.static('insertMany', async function validateTenantOnInsertMany(docs, options = {}) {
    const modelName = this.modelName

    if (options.ignoreTenant || options.skipTenant) {
      // Como el resto de las salidas: auditTenantBypass lee platformScope de
      // las opciones del contexto que recibe.
      authorizeTenantBypassOrThrow({ options }, { modelName, operation: 'insertMany' })
      return original.call(this, docs, options)
    }

    const explicitTenantId = options.tenantId || getTenantContext()?.tenantId
    const contextTenantId = ensureObjectId(explicitTenantId)

    // Un comercio pedido pero inválido no puede tratarse como "no hay
    // comercio": las filas pasarían con el que trajeran.
    if (explicitTenantId && !contextTenantId) {
      throw createTenantError({
        code: 'TENANT_INVALID',
        model: modelName,
        message: `[Tenant] Missing or invalid tenantId for model "${modelName}"`,
      })
    }

    for (const doc of Array.isArray(docs) ? docs : [docs]) {
      if (!doc || typeof doc !== 'object') continue

      const docTenantId = ensureObjectId(doc.tenantId)

      if (!docTenantId && !contextTenantId) {
        throw createTenantError({
          code: 'TENANT_INVALID',
          model: modelName,
          message: `[Tenant] Missing or invalid tenantId for model "${modelName}"`,
        })
      }

      if (docTenantId && contextTenantId && !docTenantId.equals(contextTenantId)) {
        throw createTenantError({
          code: 'TENANT_MISMATCH',
          model: modelName,
          message: `[Tenant] Tenant mismatch for model "${modelName}": doc=${docTenantId} context=${contextTenantId}`,
        })
      }

      if (!docTenantId) doc.tenantId = contextTenantId
    }

    return original.call(this, docs, options)
  })

  // El comercio con el que se leyó cada documento, para que el save pueda
  // distinguir "le cambiaron el comercio" de "no tenía y se le completa".
  schema.post('init', function rememberLoadedTenant() {
    this.$locals.loadedTenantId = this.tenantId ?? null
  })

  schema.pre('save', function validateTenantOnSave() {
    // Un documento que ya existe conserva su comercio: el contexto de la
    // request NO se le aplica encima. Antes sí, y un documento de otro
    // comercio (leído con ignoreTenant) que se guardaba dentro de una
    // request pasaba en silencio al comercio de esa request.
    if (!this.isNew) {
      const modelName = this.constructor?.modelName

      const ownTenantId = ensureObjectId(this.tenantId)
      // El contexto ALS de la request es la autoridad. save({ tenantId }) es
      // una opción controlada por el código llamador y no puede reemplazarlo.
      // Fuera de una request, los workers/scripts pueden seguir declarando su
      // tenant explícitamente en saveOptions.
      const requestTenantId = ensureObjectId(getTenantContext()?.tenantId)
      const explicitTenantId = ensureObjectId(this.$__?.saveOptions?.tenantId || this._tenantId)
      const contextTenantId = requestTenantId || explicitTenantId

      if (this.isModified('tenantId')) {
        // Se admite un solo caso: un documento viejo que se leyó SIN
        // comercio y recibe justo el de la request, que es lo que este hook
        // le ponía antes. Cualquier otro cambio es mover el documento.
        const completesMissing =
          !ensureObjectId(this.$locals.loadedTenantId) &&
          ownTenantId &&
          contextTenantId &&
          ownTenantId.equals(contextTenantId)

        if (!completesMissing) {
          throw createTenantError({
            code: 'TENANT_MUTATION_FORBIDDEN',
            model: modelName,
            message: `[Tenant] Cannot modify tenantId for model "${modelName}"`,
          })
        }

        return
      }

      // Sin tenantId cargado (una proyección que no lo trajo) no se escribe
      // nada: el save solo manda los campos modificados y el de la base
      // queda como está.

      if (ownTenantId && contextTenantId && !ownTenantId.equals(contextTenantId)) {
        throw createTenantError({
          code: 'TENANT_MISMATCH',
          model: modelName,
          message:
            `[Tenant] Cannot save document for tenant "${ownTenantId}" inside tenant context "${contextTenantId}"`,
        })
      }

      return
    }

    const tenantId = getTenantIdFromDocumentContext(this)
    const normalizedTenantId = ensureObjectId(tenantId)

    if (!normalizedTenantId) {
      throw createTenantError({
        code: 'TENANT_INVALID',
        model: this.constructor?.modelName,
        message: `[Tenant] Missing or invalid tenantId for model "${this.constructor?.modelName}"`,
      })
    }

    this.tenantId = normalizedTenantId
  })

  schema.pre('aggregate', function applyTenantAggregation() {
    const options = this.options || {}
    if (options.ignoreTenant || options.skipTenant) {
      // Es la vía que más cruza comercios: los reportes de plataforma son
      // agregaciones. Justamente por eso también se audita.
      authorizeTenantBypassOrThrow(this, {
        modelName: this._model?.modelName || this.model?.()?.modelName,
        operation: 'aggregate',
      })
      return
    }

    const requestContext = getTenantContext()
    const pipeline = this.pipeline()
    const pipelineTenantId = getTenantIdFromPipeline(pipeline)
    const normalizedTenantId = ensureObjectId(
      options.tenantId || requestContext?.tenantId || pipelineTenantId,
    )

    if (!normalizedTenantId) {
      throw createTenantError({
        code: 'TENANT_INVALID',
        message: '[Tenant] Missing or invalid tenantId for aggregate operation',
      })
    }

    // Un $match inicial con OTRO comercio que el de la request se rechaza, como
    // en las consultas (addTenantFilter). Antes se respetaba tal cual.
    const contextTenantId = ensureObjectId(options.tenantId || requestContext?.tenantId)
    if (pipelineTenantId && contextTenantId) {
      const matchTenantId = ensureObjectId(pipelineTenantId)
      if (!matchTenantId || !matchTenantId.equals(contextTenantId)) {
        throw createTenantError({
          code: 'TENANT_MISMATCH',
          message: `[Tenant] Tenant mismatch for aggregate: match=${pipelineTenantId} context=${contextTenantId}`,
        })
      }
    }

    if (!isTenantScopedFromStart(pipeline, normalizedTenantId)) {
      pipeline.unshift({ $match: { tenantId: normalizedTenantId } })
    }
  })
}

// =====================================================
// Query helper explícito
// =====================================================
