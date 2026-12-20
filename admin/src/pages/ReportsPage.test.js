// Reportes avanzados (ReportsPage).
//
// La pantalla elige el período y dibuja lo que devuelve /dash/reports. Acá se fija que pida
// las fechas correctas, que muestre cada sección y que en Emprendedor ofrezca los planes.

import React from 'react'
import { jest } from '@jest/globals'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

process.env.REACT_APP_API_BASE_URL = 'http://localhost:5000/api'

const mockGet = jest.fn()

jest.unstable_mockModule('../utils/axiosConfig', () => ({
  default: { get: mockGet },
}))

const { MemoryRouter } = await import('react-router-dom')
const { default: ReportsPage, PERIODOS } = await import('./ReportsPage.jsx')

const periodo = (from, to, extra = {}) => ({
  from,
  to,
  revenue: 45,
  orders: 2,
  averageTicket: 22.5,
  customers: 2,
  ...extra,
})

const REPORTES = {
  range: { from: '2026-11-01', to: '2026-11-30' },
  comparison: {
    current: periodo('2026-11-01', '2026-11-30'),
    previous: periodo('2026-10-02', '2026-10-31', {
      revenue: 10,
      change: { revenue: 350, orders: 100, averageTicket: -10, customers: null },
    }),
    lastYear: periodo('2025-11-01', '2025-11-30', {
      change: { revenue: null, orders: null, averageTicket: null, customers: null },
    }),
  },
  products: {
    totalSold: 2,
    top: [
      { productId: 'p1', title: 'Remera', category: 'Ropa', units: 3, orders: 2, revenue: 30 },
      { productId: 'p2', title: 'Taza', category: 'Cocina', units: 1, orders: 1, revenue: 20 },
    ],
    categories: [{ category: 'Ropa', units: 3, products: 1, revenue: 30 }],
    unsold: { count: 1, items: [{ productId: 'p3', title: 'Gorra', category: 'Ropa' }] },
  },
  customers: {
    total: 2,
    new: 1,
    returning: 1,
    returningRate: 50,
    averageDaysBetweenOrders: 21,
    top: [{ customerId: 'c1', name: 'Ana Pérez', email: 'ana@test.com', orders: 1, spent: 25 }],
  },
}

const mostrar = () =>
  render(
    <MemoryRouter>
      <ReportsPage />
    </MemoryRouter>,
  )

beforeEach(() => {
  jest.clearAllMocks()
})

test('muestra la comparación, las ventas por producto y los clientes', async () => {
  mockGet.mockResolvedValue({ data: { data: REPORTES } })
  mostrar()

  expect(await screen.findByText('Remera')).toBeInTheDocument()
  expect(screen.getByText('+350 %')).toBeInTheDocument()
  expect(screen.getAllByText('sin datos para comparar').length).toBeGreaterThan(0)
  expect(screen.getByText('Gorra')).toBeInTheDocument()
  expect(screen.getByText('Ana Pérez')).toBeInTheDocument()
  expect(screen.getByText('21 días')).toBeInTheDocument()
  expect(screen.getByText('1 (50 %)')).toBeInTheDocument()
})

test('arranca con los últimos 30 días y cambia de período con un clic', async () => {
  mockGet.mockResolvedValue({ data: { data: REPORTES } })
  mostrar()

  await screen.findByText('Remera')
  const inicial = PERIODOS['30d'].rango(new Date())
  expect(mockGet).toHaveBeenCalledWith('/dash/reports', { params: inicial })

  await userEvent.setup().click(screen.getByRole('button', { name: 'Mes pasado' }))

  const mesPasado = PERIODOS.mesPasado.rango(new Date())
  await waitFor(() =>
    expect(mockGet).toHaveBeenLastCalledWith('/dash/reports', { params: mesPasado }),
  )
})

test('el mes pasado va del primero al último día de ese mes', () => {
  expect(PERIODOS.mesPasado.rango(new Date(2026, 2, 15))).toEqual({
    from: '2026-02-01',
    to: '2026-02-28',
  })
  expect(PERIODOS.mes.rango(new Date(2026, 2, 15))).toEqual({
    from: '2026-03-01',
    to: '2026-03-15',
  })
})

test('descargar pide el archivo del período elegido', async () => {
  mockGet.mockResolvedValueOnce({ data: { data: REPORTES } })
  mockGet.mockResolvedValueOnce({ data: new Blob(['x']) })
  global.URL.createObjectURL = jest.fn(() => 'blob:x')
  global.URL.revokeObjectURL = jest.fn()
  mostrar()

  await screen.findByText('Remera')
  await userEvent.setup().click(screen.getByRole('button', { name: 'Descargar pedidos' }))

  await waitFor(() =>
    expect(mockGet).toHaveBeenLastCalledWith('/dash/reports/export', {
      params: { ...PERIODOS['30d'].rango(new Date()), type: 'pedidos' },
      responseType: 'blob',
    }),
  )
  expect(global.URL.revokeObjectURL).toHaveBeenCalledWith('blob:x')
})

test('en Emprendedor ofrece ver los planes', async () => {
  mockGet.mockRejectedValue({ response: { data: { code: 'PLAN_REQUIRED' } } })
  mostrar()

  expect(
    await screen.findByText(/Los reportes avanzados son parte del plan Profesional/),
  ).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Ver planes' })).toHaveAttribute(
    'href',
    '/admin/mi-suscripcion',
  )
})

test('si se cambia el período antes de que vuelva el pedido anterior, gana el último', async () => {
  let resolverViejo
  mockGet.mockImplementationOnce(() => new Promise(resolve => (resolverViejo = resolve)))
  const nuevo = {
    ...REPORTES,
    products: { ...REPORTES.products, top: [{ ...REPORTES.products.top[0], title: 'Buzo' }] },
  }
  mockGet.mockResolvedValueOnce({ data: { data: nuevo } })
  mostrar()

  await userEvent.setup().click(screen.getByRole('button', { name: 'Mes pasado' }))
  expect(await screen.findByText('Buzo')).toBeInTheDocument()

  // Ahora llega la respuesta del período anterior: no tiene que pisar a la nueva.
  await act(async () => {
    resolverViejo({ data: { data: REPORTES } })
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  expect(screen.getByText('Buzo')).toBeInTheDocument()
  expect(screen.queryByText('Remera')).not.toBeInTheDocument()
})
