import { describe, expect, test } from '@jest/globals'
import promotionalBlocksReducer, {
  clearPublicPromotionalBlocks,
  fetchPublicPromotionalBlocks,
} from './promotionalBlocksSlice.js'

describe('promotionalBlocksSlice · aislamiento entre tenants', () => {
  test('ignora la respuesta de una tienda anterior después de limpiar el estado', () => {
    let state = promotionalBlocksReducer(undefined, { type: '@@INIT' })

    state = promotionalBlocksReducer(
      state,
      fetchPublicPromotionalBlocks.pending('request-old', { placement: 'home' }),
    )
    state = promotionalBlocksReducer(state, clearPublicPromotionalBlocks())
    state = promotionalBlocksReducer(
      state,
      fetchPublicPromotionalBlocks.pending('request-current', { placement: 'home' }),
    )

    state = promotionalBlocksReducer(
      state,
      fetchPublicPromotionalBlocks.fulfilled([{ _id: 'old-block' }], 'request-old', {
        placement: 'home',
      }),
    )

    expect(state.publicBlocks).toEqual([])

    state = promotionalBlocksReducer(
      state,
      fetchPublicPromotionalBlocks.fulfilled([{ _id: 'current-block' }], 'request-current', {
        placement: 'home',
      }),
    )

    expect(state.publicBlocks.map(block => block._id)).toEqual(['current-block'])
  })
})
