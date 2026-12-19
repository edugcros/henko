// Servicio de cupones del panel.
//
// Lo que se fija acá es que el cupón llegue al formulario con su marca de "Mostrar en la tienda":
// la normalización la descartaba, el formulario la recibía vacía y, al guardar, un cupón visible
// quedaba privado sin que el comercio lo notara.

import { jest } from '@jest/globals'

const mockGetById = jest.fn()

jest.unstable_mockModule('../../services/couponApi', () => ({
  couponApi: { getById: mockGetById },
}))

const { couponService } = await import('./couponService')

const cupon = cambios => ({
  _id: '64b000000000000000000001',
  code: 'VERANO10',
  description: 'Verano',
  discountType: 'percentage',
  discountValue: 10,
  isActive: true,
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2027-01-01T00:00:00.000Z',
  ...cambios,
})

describe('couponService · marca de mostrar en la tienda', () => {
  test('un cupón visible llega visible al formulario', async () => {
    mockGetById.mockResolvedValueOnce({ data: cupon({ isPublic: true }) })

    expect((await couponService.getById('64b000000000000000000001')).isPublic).toBe(true)
  })

  test('uno privado, o de antes de la marca, llega privado', async () => {
    mockGetById.mockResolvedValueOnce({ data: cupon({ isPublic: false }) })
    expect((await couponService.getById('64b000000000000000000001')).isPublic).toBe(false)

    mockGetById.mockResolvedValueOnce({ data: cupon() })
    expect((await couponService.getById('64b000000000000000000001')).isPublic).toBe(false)
  })
})
