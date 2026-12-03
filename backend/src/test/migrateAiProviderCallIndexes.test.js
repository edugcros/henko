import { jest } from '@jest/globals'

const { getIndexDefinitions, listIndexesOrEmpty } = await import('../scripts/migrateAiProviderCallIndexes.js')

describe('migración AiProviderCall · colección ausente', () => {
  test.each([
    [{ code: 26 }, 'código MongoDB NamespaceNotFound'],
    [{ codeName: 'NamespaceNotFound' }, 'nombre de error NamespaceNotFound'],
    [{ message: 'ns not found: henko.aiprovidercalls' }, 'mensaje NamespaceNotFound'],
  ])('trata %s como una colección sin índices (%s)', async error => {
    const collection = {
      listIndexes: () => ({
        toArray: jest.fn().mockRejectedValue(error),
      }),
    }

    await expect(listIndexesOrEmpty(collection)).resolves.toEqual([])
  })

  test('devuelve los índices cuando la colección existe', async () => {
    const indexes = [{ name: '_id_', key: { _id: 1 } }]
    const collection = {
      listIndexes: () => ({
        toArray: jest.fn().mockResolvedValue(indexes),
      }),
    }

    await expect(listIndexesOrEmpty(collection)).resolves.toEqual(indexes)
  })

  test('no oculta errores de Mongo distintos a NamespaceNotFound', async () => {
    const failure = Object.assign(new Error('not authorized'), { code: 13 })
    const collection = {
      listIndexes: () => ({
        toArray: jest.fn().mockRejectedValue(failure),
      }),
    }

    await expect(listIndexesOrEmpty(collection)).rejects.toBe(failure)
  })

  test('incluye el índice único de idempotencia y lo crea primero', () => {
    const definitions = getIndexDefinitions([
      [{ period: 1 }, {}],
      [{ tenantId: 1, operationId: 1, callId: 1 }, { unique: true }],
      [{ requestedProvider: 1 }, {}],
    ])

    expect(definitions[0]).toMatchObject({
      name: 'tenantId_1_operationId_1_callId_1',
      keys: { tenantId: 1, operationId: 1, callId: 1 },
      options: { unique: true },
    })
    expect(definitions).toHaveLength(3)
  })

  test('deriva el conjunto completo de índices desde el schema del modelo', () => {
    const definitions = getIndexDefinitions()
    const idempotency = definitions.find(
      definition => definition.name === 'tenantId_1_operationId_1_callId_1',
    )

    expect(idempotency).toBeDefined()
    expect(idempotency.options.unique).toBe(true)
    expect(definitions.some(item => item.name === 'requestedProvider_1')).toBe(true)
    expect(definitions.some(item =>
      item.name === 'period_1_requestedProvider_1_provider_1_requestedModel_1_actualModel_1',
    )).toBe(true)
  })
})
