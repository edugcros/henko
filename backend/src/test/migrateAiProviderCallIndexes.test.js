import { jest } from '@jest/globals'

const { listIndexesOrEmpty } = await import('../scripts/migrateAiProviderCallIndexes.js')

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
})
