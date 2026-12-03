// Creates only the two non-unique AiProviderCall indexes reported missing
// by production. Dry-run by default; --apply is required to write.
// Never drops, renames, or modifies an existing index.

import mongoose from 'mongoose'
import { pathToFileURL } from 'node:url'
import connectDB from '../../config/connectDB.js'
import logger from '../../config/logger.js'
import AiProviderCall from '../models/aiProviderCallModel.js'

const definitions = [
  {
    name: 'requestedProvider_1',
    keys: { requestedProvider: 1 },
  },
  {
    name: 'period_1_requestedProvider_1_provider_1_requestedModel_1_actualModel_1',
    keys: {
      period: 1,
      requestedProvider: 1,
      provider: 1,
      requestedModel: 1,
      actualModel: 1,
    },
  },
]

const isNamespaceNotFound = error =>
  error?.code === 26 ||
  error?.codeName === 'NamespaceNotFound' ||
  /ns not found|namespace .* not found/i.test(String(error?.message || ''))

// listIndexes falla con NamespaceNotFound cuando la colección todavía no
// existe. Para esta migración, ese estado equivale a cero índices: --apply
// podrá crear el primero; dry-run podrá informar los dos faltantes.
export const listIndexesOrEmpty = async collection => {
  try {
    return await collection.listIndexes().toArray()
  } catch (error) {
    if (isNamespaceNotFound(error)) return []
    throw error
  }
}

const sameKeys = (left, right) => {
  const a = Object.entries(left || {})
  const b = Object.entries(right || {})
  return (
    a.length === b.length &&
    a.every(([key, value], i) => b[i]?.[0] === key && b[i]?.[1] === value)
  )
}

const isCompatible = index =>
  index.unique !== true &&
  index.sparse !== true &&
  index.hidden !== true &&
  !index.partialFilterExpression &&
  !index.expireAfterSeconds &&
  !index.collation

const run = async () => {
  const apply = process.argv.includes('--apply')
  await connectDB()

  const collection = AiProviderCall.collection
  const planned = []
  const alreadyPresent = []
  const errors = []

  try {
    for (const definition of definitions) {
      const existing = await listIndexesOrEmpty(collection)
      const sameName = existing.find(index => index.name === definition.name)

      if (sameName) {
        if (!sameKeys(sameName.key, definition.keys) || !isCompatible(sameName)) {
          errors.push({
            index: definition.name,
            reason: 'Existe un índice con el mismo nombre pero definición incompatible. No se modificó.',
          })
          continue
        }
        alreadyPresent.push(definition.name)
        continue
      }

      const equivalent = existing.find(
        index => sameKeys(index.key, definition.keys) && isCompatible(index),
      )
      if (equivalent) {
        alreadyPresent.push({ expected: definition.name, existing: equivalent.name })
        continue
      }

      planned.push(definition)
      if (apply) {
        // Releer antes de escribir para reducir carreras con otra instancia/migración.
        const latest = await listIndexesOrEmpty(collection)
        const raced = latest.find(
          index =>
            index.name === definition.name ||
            (sameKeys(index.key, definition.keys) && isCompatible(index)),
        )
        if (raced) {
          if (sameKeys(raced.key, definition.keys) && isCompatible(raced)) {
            alreadyPresent.push({ expected: definition.name, existing: raced.name })
          } else {
            errors.push({
              index: definition.name,
              reason: 'Apareció un índice incompatible durante la migración. No se modificó.',
            })
          }
          continue
        }

        const createdName = await collection.createIndex(definition.keys, {
          name: definition.name,
        })
        logger.info('[AI PROVIDER CALL INDEXES] Índice creado', {
          collection: collection.collectionName,
          index: createdName,
          keys: definition.keys,
        })
      }
    }

    logger.info('[AI PROVIDER CALL INDEXES] Resultado', {
      collection: collection.collectionName,
      mode: apply ? 'apply' : 'dry-run',
      planned: planned.map(item => ({ name: item.name, keys: item.keys })),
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
