/* eslint-env jest */
import React from 'react'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import StorePausedGate from '@components/StorePausedGate'
import { useTenant } from '../../contexts/TenantContext'

jest.mock('../../contexts/TenantContext', () => ({ useTenant: jest.fn() }))

const montar = (ruta, storePaused = true) => {
  useTenant.mockReturnValue({ storePaused })

  render(
    <MemoryRouter initialEntries={[ruta]}>
      <StorePausedGate>
        <p>contenido</p>
      </StorePausedGate>
    </MemoryRouter>,
  )
}

describe('tienda en pausa', () => {
  test.each(['/', '/product', '/product/remera-azul', '/cart', '/checkout', '/wishlist'])(
    'tapa %s y deja a mano los pedidos y el contacto',
    ruta => {
      montar(ruta)

      expect(screen.queryByText('contenido')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Esta tienda está en pausa' })).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Ver mis pedidos' })).toHaveAttribute(
        'href',
        '/orders',
      )
      expect(screen.getByRole('link', { name: 'Contactar a la tienda' })).toHaveAttribute(
        'href',
        '/contact',
      )
    },
  )

  test.each(['/orders', '/contact', '/arrepentimiento', '/refund-policy', '/profile'])(
    'no tapa %s: quien ya compró lo necesita',
    ruta => {
      montar(ruta)
      expect(screen.getByText('contenido')).toBeInTheDocument()
    },
  )

  test('una tienda abierta no cambia', () => {
    montar('/', false)
    expect(screen.getByText('contenido')).toBeInTheDocument()
  })
})
