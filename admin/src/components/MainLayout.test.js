// El aviso que le pide a un comercio aceptar las condiciones de Henkart.

import { jest } from '@jest/globals'
import React from 'react'

process.env.REACT_APP_API_BASE_URL = 'http://localhost:5000/api'
process.env.REACT_APP_NODE_ENV = 'test'
process.env.REACT_APP_PUBLIC_BASE_DOMAIN = 'henkart.com.ar'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockPendientes = jest.fn()
const mockAceptar = jest.fn()
const mockConfiguracion = jest.fn()

jest.unstable_mockModule('../features/tenant/tenantService.js', () => ({
  __esModule: true,
  default: {
    getPlatformTerms: mockPendientes,
    acceptPlatformTerms: mockAceptar,
    getTenantSettings: mockConfiguracion,
  },
}))

jest.unstable_mockModule('../app/store.js', () => ({ __esModule: true, persistor: null }))

jest.unstable_mockModule('../features/auth/authSlice.js', () => ({
  __esModule: true,
  logoutUser: jest.fn(),
  resetAuthState: jest.fn(),
}))

// El menú importa todas las pantallas del panel.
jest.unstable_mockModule('../utils/adminMenu.jsx', () => ({
  __esModule: true,
  adminMenuItems: [],
  getMenuFor: () => [],
}))

const { PlatformTermsDialog, StorePauseAlert } = await import('./MainLayout')
const { MemoryRouter } = await import('react-router-dom')

const salir = jest.fn()

const montar = (ruta = '/admin/') =>
  render(
    <MemoryRouter initialEntries={[ruta]}>
      <PlatformTermsDialog onLogout={salir} />
    </MemoryRouter>,
  )

const pendiente = respuesta => mockPendientes.mockResolvedValue(respuesta)
const PENDIENTE = { success: true, data: { pending: true, version: 'v1' } }

const aceptar = () => screen.getByRole('button', { name: 'Aceptar y seguir' })

describe('condiciones de Henkart en el panel', () => {
  test.each([
    ['ya las aceptó', { success: true, data: { pending: false, version: 'v1' } }],
    ['no se pudo averiguar', { success: false, message: 'sin red' }],
  ])('si %s, el panel abre como siempre', async (_caso, respuesta) => {
    pendiente(respuesta)
    montar()

    await waitFor(() => expect(mockPendientes).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('las pide, con los textos a mano, y al aceptarlas se va', async () => {
    const user = userEvent.setup()
    pendiente(PENDIENTE)
    mockAceptar.mockResolvedValue({ success: true, data: { pending: false } })
    montar()

    await screen.findByRole('dialog', { name: 'Aceptá las condiciones de Henkart' })
    expect(screen.getByRole('link', { name: 'condiciones' }).getAttribute('href')).toBe(
      'https://henkart.com.ar/condiciones',
    )
    expect(aceptar().disabled).toBe(true)

    // No se cierra con Escape: aceptarlas es obligatorio.
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeTruthy()

    await user.click(screen.getByRole('checkbox'))
    await user.click(aceptar())

    expect(mockAceptar).toHaveBeenCalledWith('v1')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  test('si no se pudo guardar, lo dice y no deja pasar', async () => {
    const user = userEvent.setup()
    pendiente(PENDIENTE)
    mockAceptar.mockResolvedValue({ success: false, message: 'Las condiciones cambiaron.' })
    montar()

    await user.click(await screen.findByRole('checkbox'))
    await user.click(aceptar())

    expect(await screen.findByText('Las condiciones cambiaron.')).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  test('quien no está de acuerdo puede salir o ir a cancelar su plan', async () => {
    const user = userEvent.setup()
    pendiente(PENDIENTE)
    montar()

    await user.click(await screen.findByRole('button', { name: 'Cerrar sesión' }))
    expect(salir).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'cancelar tu plan' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('aviso de tienda en pausa', () => {
  const montarAviso = storePause => {
    mockConfiguracion.mockResolvedValue({ success: true, data: { storePause } })
    render(
      <MemoryRouter initialEntries={['/admin/pedidos']}>
        <StorePauseAlert />
      </MemoryRouter>,
    )
  }

  test('al día no muestra nada', async () => {
    montarAviso(null)

    await waitFor(() => expect(mockConfiguracion).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('antes de la pausa dice la fecha', async () => {
    montarAviso({ pauseAt: '2026-12-23T15:00:00.000Z', paused: false })

    expect((await screen.findByRole('alert')).textContent).toContain(
      'queda en pausa el 23 de diciembre',
    )
  })

  test('en pausa lo dice, y lleva a pagar', async () => {
    const user = userEvent.setup()
    montarAviso({ pauseAt: '2026-12-10T15:00:00.000Z', paused: true })

    expect((await screen.findByRole('alert')).textContent).toContain('está en pausa')
    await user.click(screen.getByRole('button', { name: 'Ir a mi suscripción' }))

    // En la pantalla de la suscripción el botón sobra.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Ir a mi suscripción' })).toBeNull(),
    )
  })
})
