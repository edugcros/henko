import { describe, expect, test } from '@jest/globals'
import productReducer, {
  getAllProducts,
  resetProductState,
} from './productSlice.js'

describe('productSlice · aislamiento de catálogo por tenant', () => {
  test('ignora una respuesta anterior después de cambiar de tenant', () => {
    const tenantAParams = { tenantId: 'tenant-a', limit: 100 }
    const tenantBParams = { tenantId: 'tenant-b', limit: 100 }

    let state = productReducer(undefined, { type: '@@INIT' })

    state = productReducer(state, getAllProducts.pending('request-a', tenantAParams))
    state = productReducer(state, resetProductState())
    state = productReducer(state, getAllProducts.pending('request-b', tenantBParams))

    state = productReducer(
      state,
      getAllProducts.fulfilled({ data: [{ _id: 'product-a' }] }, 'request-a', tenantAParams),
    )

    expect(state.products).toEqual([])
    expect(state.catalogTenantId).toBeNull()

    state = productReducer(
      state,
      getAllProducts.fulfilled({ data: [{ _id: 'product-b' }] }, 'request-b', tenantBParams),
    )

    expect(state.catalogTenantId).toBe('tenant-b')
    expect(state.products.map(product => product._id)).toEqual(['product-b'])
  })

  test('resetProductState limpia el catálogo y la identidad del tenant', () => {
    const params = { tenantId: 'tenant-b', limit: 100 }
    let state = productReducer(undefined, { type: '@@INIT' })

    state = productReducer(state, getAllProducts.pending('request-b', params))
    state = productReducer(
      state,
      getAllProducts.fulfilled({ data: [{ _id: 'product-b' }] }, 'request-b', params),
    )
    state = productReducer(state, resetProductState())

    expect(state.products).toEqual([])
    expect(state.catalogTenantId).toBeNull()
    expect(state.currentFetchKey).toBeNull()
  })
})
