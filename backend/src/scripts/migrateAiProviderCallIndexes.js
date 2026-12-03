// Ensures every AiProviderCall schema index exists in MongoDB.
// Dry-run by default; --apply is required to write.
// Never drops, renames, or modifies an existing index.

import mongoose from 'mongoose'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import connectDB from '../../config/connectDB.js'
import logger from '../../config/logger.js'
import AiProviderCall from '../models/aiProviderCallModel.js'

const isNamespaceNotFound = error =>
  error?.code === 26 ||
  error?.codeName === 'NamespaceNotFound' ||
  /ns not found|namespace .* not found/i.test(String(error?.message || ''))

// A missing collection has no indexes. createIndex will create the collection,
// so the migration must include ALL indexes declared by the model, especially
// the unique (tenantId, operationId, callId) idempotency constraint.
export const listIndexesOrEmpty = async collection => {
  try {
    return await collection.listIndexes().toArray()
  } catch (error) {
    if (isNamespaceNotFound(error)) return []
    throw error
  }
}

const indexName = (keys, options = {}) =>
  options.name ||
  Object.entries(keys).map(([field, direction]) => `${field}_${direction}`).join('_')

export const getIndexDefinitions = (schemaIndexes = AiProviderCall.schema.indexes()) =>
  schemaIndexes
    .map(([keys, options = {}]) => ({
      name: indexName(keys, options),
      keys,
      options,
    }))
    // Create unique constraints first. If historical data violates idempotency,
    // the migration fails before adding non-unique indexes.
    .sort((left, right) => Number(right.options.unique === true) - Number(left.options.unique === true))

const sameKeys = (left, right) => {
  const a = Object.entries(left || {})
  const b = Object.entries(right || {})
  return (
    a.length === b.length &&
    a.every(([key, value], i) => b[i]?.[0] === key && b[i]?.[1] === value)
  )
}

const sameOptions = (existing, definition) => {
  const expected = definition.options || {}
  for (const key of ['unique', 'sparse', 'hidden', 'expireAfterSeconds']) {
    if ((existing[key] ?? null) !== (expected[key] ?? null)) return false
  }
  for (const key of ['partialFilterExpression', 'collation']) {
    if (!isDeepStrictEqual(existing[key] ?? null, expected[key] ?? null)) return false
  }
  return true
}

const isSameDefinition = (existing, definition) =>
  sameKeys(existing.key, definition.keys) && sameOptions(existing, definition)

const run = async () => {
  const apply = process.argv.includes('--apply')
  await connectDB()

  const collection = AiProviderCall.collection
  const definitions = getIndexDefinitions()
  const planned = []
  const alreadyPresent = []
  const errors = []

  try {
    for (const definition of definitions) {
      const existing = await listIndexesOrEmpty(collection)
      const sameName = existing.find(index => index.name === definition.name)

      if (sameName) {
        if (!isSameDefinition(sameName, definition)) {
          errors.push({
            index: definition.name,
            reason: 'Existe un índice con el mismo nombre pero definición incompatible. No se modificó.',
          })
          continue
        }
        alreadyPresent.push(definition.name)
        continue
      }

      const sameKeysIndex = existing.find(index => sameKeys(index.key, definition.keys))
      if (sameKeysIndex) {
        if (isSameDefinition(sameKeysIndex, definition)) {
          alreadyPresent.push({ expected: definition.name, existing: sameKeysIndex.name })
        } else {
          errors.push({
            index: definition.name,
            existing: sameKeysIndex.name,
            reason: 'Existe un índice con las mismas claves pero opciones incompatibles. No se modificó.',
          })
        }
        continue
      }

      planned.push(definition)
      if (apply) {
        // Releer antes de escribir para reducir carreras con otra instancia/migración.
        const latest = await listIndexesOrEmpty(collection)
        const raced = latest.find(
          index => index.name === definition.name || sameKeys(index.key, definition.keys),
        )
        if (raced) {
          if (isSameDefinition(raced, definition)) {
            alreadyPresent.push({ expected: definition.name, existing: raced.name })
          } else {
            errors.push({
              index: definition.name,
              existing: raced.name,
              reason: 'Apareció un índice incompatible durante la migración. No se modificó.',
            })
          }
          continue
        }

        const createdName = await collection.createIndex(definition.keys, {
          ...definition.options,
          name: definition.name,
        })
        logger.info('[AI PROVIDER CALL INDEXES] Índice creado', {
          collection: collection.collectionName,
          index: createdName,
          keys: definition.keys,
          unique: definition.options.unique === true,
        })
      }
    }

    logger.info('[AI PROVIDER CALL INDEXES] Resultado', {
      collection: collection.collectionName,
      mode: apply ? 'apply' : 'dry-run',
      planned: planned.map(item => ({
        name: item.name,
        keys: item.keys,
        unique: item.options.unique === true,
      })),
      alreadyPresent,
      errors,
      destructiveActions: 0,
    })

    if (errors.length) process.exitCode = 1
    else if (!apply && planned.length) process.exitCode = 2
  } finally {
    await mongoose.disconnect()
  }
}

// Importado por tests u otras herramientas no debe conectarse a Mongo ni
// ejecutar una migración. El proceso solo arranca cuando se invoca este archivo.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(async error => {
    logger.error('[AI PROVIDER CALL INDEXES] Migración fallida', {
      error: error.message,
      stack: error.stack,
    })
    await mongoose.disconnect().catch(() => {})
    process.exitCode = 1
  })
}
