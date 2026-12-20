// Equipo (TeamPage).
//
// La pantalla muestra lo que decide el backend: quién puede invitar y quitar, y si el plan
// lo incluye. Acá se fija que dibuje cada caso y que mande lo que el dueño cargó.

import React from 'react'
import { jest } from '@jest/globals'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

process.env.REACT_APP_API_BASE_URL = 'http://localhost:5000/api'

const mockGet = jest.fn()
const mockPost = jest.fn()
const mockDelete = jest.fn()

jest.unstable_mockModule('../utils/axiosConfig', () => ({
  default: { get: mockGet, post: mockPost, delete: mockDelete },
}))

const { MemoryRouter } = await import('react-router-dom')
const { default: TeamPage } = await import('./TeamPage.jsx')

const DUENO = {
  _id: 'u1',
  firstname: 'Eva',
  lastname: 'Dueña',
  email: 'eva@tienda.test',
  isOwner: true,
  pending: false,
}
const INVITADA = {
  _id: 'u2',
  firstname: 'Ana',
  lastname: 'Equipo',
  email: 'ana@tienda.test',
  isOwner: false,
  pending: true,
}

const equipo = cambios => ({
  data: {
    data: {
      canManage: true,
      planIncludesTeam: true,
      maxMembers: 5,
      members: [DUENO, INVITADA],
      ...cambios,
    },
  },
})

const mostrar = () =>
  render(
    <MemoryRouter>
      <TeamPage />
    </MemoryRouter>,
  )

beforeEach(() => {
  jest.clearAllMocks()
})

test('el dueño ve al equipo, quién es dueño y quién no eligió su contraseña', async () => {
  mockGet.mockResolvedValue(equipo())
  mostrar()

  expect(await screen.findByText('ana@tienda.test')).toBeInTheDocument()
  expect(screen.getByText('Dueño')).toBeInTheDocument()
  expect(screen.getByText('Invitación enviada')).toBeInTheDocument()
  // Al dueño no se lo puede quitar: un solo botón, el de la invitada.
  expect(screen.getAllByRole('button', { name: 'Quitar' })).toHaveLength(1)
})

test('invitar manda lo que cargó el dueño y avisa', async () => {
  mockGet.mockResolvedValue(equipo())
  mockPost.mockResolvedValue({ data: { message: 'Le mandamos la invitación a leo@tienda.test.' } })
  mostrar()

  const user = userEvent.setup()
  await user.type(await screen.findByLabelText(/Nombre/), 'Leo')
  await user.type(screen.getByLabelText(/Apellido/), 'Nuevo')
  await user.type(screen.getByLabelText(/Correo/), 'leo@tienda.test')
  await user.type(screen.getByLabelText(/Celular/), '1122334455')
  await user.click(screen.getByRole('button', { name: 'Mandar invitación' }))

  await waitFor(() =>
    expect(mockPost).toHaveBeenCalledWith('/user/team', {
      firstname: 'Leo',
      lastname: 'Nuevo',
      email: 'leo@tienda.test',
      mobile: '1122334455',
    }),
  )
  expect(await screen.findByText(/Le mandamos la invitación/)).toBeInTheDocument()
})

test('quitar pide confirmación antes de mandar', async () => {
  mockGet.mockResolvedValue(equipo())
  mockDelete.mockResolvedValue({
    data: { message: 'ana@tienda.test ya no puede entrar al panel.' },
  })
  mostrar()

  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Quitar' }))
  expect(mockDelete).not.toHaveBeenCalled()

  const confirmar = screen.getAllByRole('button', { name: 'Quitar' }).at(-1)
  await user.click(confirmar)

  await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/user/team/u2'))
})

test('en Emprendedor no hay formulario y se ofrece ver los planes', async () => {
  mockGet.mockResolvedValue(equipo({ planIncludesTeam: false, members: [DUENO] }))
  mostrar()

  expect(
    await screen.findByText('Sumar administradores es parte del plan Profesional.'),
  ).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Ver planes' })).toHaveAttribute(
    'href',
    '/admin/mi-suscripcion',
  )
  expect(screen.queryByRole('button', { name: 'Mandar invitación' })).not.toBeInTheDocument()
})

test('un administrador invitado ve el equipo pero no lo puede cambiar', async () => {
  mockGet.mockResolvedValue(equipo({ canManage: false }))
  mostrar()

  expect(
    await screen.findByText('Solo el dueño de la tienda puede cambiar quién la administra.'),
  ).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Quitar' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Mandar invitación' })).not.toBeInTheDocument()
})

test('con el máximo cargado, avisa en vez de mostrar el formulario', async () => {
  mockGet.mockResolvedValue(equipo({ maxMembers: 2 }))
  mostrar()

  expect(await screen.findByText(/Ya son 2, el máximo/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Mandar invitación' })).not.toBeInTheDocument()
})
