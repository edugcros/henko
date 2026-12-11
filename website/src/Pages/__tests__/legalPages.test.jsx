/* eslint-env jest */
// Páginas legales, botón de arrepentimiento y los enlaces del pie.
//
// El pie llegó a producción con enlaces a páginas que no existían, y Contacto con la dirección
// y el teléfono de la plantilla original. Lo que se fija: que todo enlace del pie lleve a una
// ruta real, que el botón que exige la ley esté con su nombre exacto, y que nunca aparezcan
// datos que no sean de la tienda.

import React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import fs from 'fs'
import path from 'path'

import Footer from '@components/Footer'
import LegalPage from '@components/LegalPage'
import Arrepentimiento from '../Arrepentimiento'
import Contact from '../Contact'

const mockGetPolicies = jest.fn()
const mockWithdrawal = jest.fn()
let mockStoreInfo = null
let mockTheme = null

jest.mock('react-redux', () => ({
  useDispatch: () => jest.fn(),
  useSelector: selector => selector({ theme: { config: mockTheme } }),
}))
jest.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ themeConfig: { storeInfo: mockStoreInfo } }),
}))
jest.mock('../../services/tenantService', () => ({
  __esModule: true,
  default: { getPolicies: () => mockGetPolicies() },
}))
jest.mock('@features/enquiries/enquiryService', () => ({
  createWithdrawal: values => mockWithdrawal(values),
}))
jest.mock('@features/enquiries/enquirySlice', () => ({ createEnquiry: jest.fn() }))
jest.mock('@utils/adminUrl', () => ({ buildAdminUrl: () => null, SUBSCRIPTION_PATH: '' }))

const montar = elemento => render(<MemoryRouter>{elemento}</MemoryRouter>)

beforeEach(() => {
  jest.clearAllMocks()
  mockStoreInfo = null
  mockTheme = null
})

describe('pie de la tienda', () => {
  test('el botón de arrepentimiento está, con el nombre que fija la norma', () => {
    montar(<Footer />)

    expect(screen.getByRole('link', { name: 'Botón de arrepentimiento' })).toHaveAttribute(
      'href',
      '/arrepentimiento',
    )
  })

  test('todos los enlaces internos llevan a una ruta que existe', () => {
    // Se lee el archivo en vez de importarlo: importarlo arrastra todas las páginas.
    const rutas = fs.readFileSync(path.resolve(__dirname, '../../Route/routesConfig.js'), 'utf8')

    montar(<Footer />)

    const internos = screen
      .getAllByRole('link')
      .map(link => link.getAttribute('href'))
      .filter(href => href.startsWith('/'))

    expect(internos.length).toBeGreaterThan(5)
    internos.forEach(href => expect(rutas).toContain(`path: '${href}'`))
  })

  test('muestra quién vende, con lo que haya cargado', () => {
    mockStoreInfo = { legalName: 'Lucía Gómez SRL', taxId: '30-12345678-9', address: '' }
    montar(<Footer />)

    expect(screen.getByText('Lucía Gómez SRL, CUIT 30-12345678-9')).toBeInTheDocument()
  })
})

describe('contacto en el pie', () => {
  const EJEMPLO = { phone: '+1 234 567 890', email: 'contacto@mitienda.com' }

  test('los datos de ejemplo del diseño nunca se muestran', () => {
    mockTheme = { footer: EJEMPLO }
    montar(<Footer />)

    expect(screen.queryByText(EJEMPLO.phone)).not.toBeInTheDocument()
    expect(screen.queryByText(EJEMPLO.email)).not.toBeInTheDocument()
  })

  test('en su lugar van los del comercio, si los cargó', () => {
    mockTheme = { footer: EJEMPLO }
    mockStoreInfo = { contactPhone: '3585132769', contactEmail: 'ventas@kiosco.com' }
    montar(<Footer />)

    expect(screen.getByText('3585132769')).toBeInTheDocument()
    expect(screen.getByText('ventas@kiosco.com')).toBeInTheDocument()
  })

  test('lo que el comercio escribió en su diseño manda', () => {
    mockTheme = { footer: { phone: '1155550000', email: 'pie@kiosco.com' } }
    mockStoreInfo = { contactPhone: '3585132769', contactEmail: 'ventas@kiosco.com' }
    montar(<Footer />)

    expect(screen.getByText('1155550000')).toBeInTheDocument()
    expect(screen.getByText('pie@kiosco.com')).toBeInTheDocument()
  })
})

describe('textos legales', () => {
  test('muestra el texto de la tienda, con los títulos como títulos', async () => {
    mockGetPolicies.mockResolvedValue({
      success: true,
      data: { terms: '1. Quién vende\nTe vende Kiosco Lucía.\n\n<b>hola</b>' },
    })
    montar(<LegalPage policy="terms" title="Términos y condiciones" />)

    expect(await screen.findByRole('heading', { name: '1. Quién vende' })).toBeInTheDocument()
    expect(screen.getByText('Te vende Kiosco Lucía.')).toBeInTheDocument()
    // Lo escribe el comercio: se muestra como texto, nunca como HTML.
    expect(screen.getByText('<b>hola</b>')).toBeInTheDocument()
  })

  test('si falla, lo dice y deja reintentar', async () => {
    mockGetPolicies.mockResolvedValueOnce({ success: false })
    mockGetPolicies.mockResolvedValueOnce({ success: true, data: { privacy: 'Tus datos' } })
    montar(<LegalPage policy="privacy" title="Política de privacidad" />)

    await userEvent.click(await screen.findByRole('button', { name: 'Reintentar' }))

    expect(await screen.findByText('Tus datos')).toBeInTheDocument()
  })
})

describe('botón de arrepentimiento', () => {
  const completar = async () => {
    await userEvent.type(screen.getByLabelText('Nombre y apellido'), 'Ana Pérez')
    await userEvent.type(screen.getByLabelText('Correo con el que compraste'), 'ana@mail.com')
    await userEvent.type(screen.getByLabelText('Número de pedido o producto'), 'A1B2')
  }
  const enviar = () => userEvent.click(screen.getByRole('button', { name: 'Pedir la devolución' }))

  test('manda el pedido y muestra el código', async () => {
    mockWithdrawal.mockResolvedValue({ success: true, data: { code: 'ARR-1A2B3C4D' } })
    montar(<Arrepentimiento />)

    await completar()
    await enviar()

    expect(await screen.findByText('ARR-1A2B3C4D')).toBeInTheDocument()
    expect(mockWithdrawal).toHaveBeenCalledWith({
      name: 'Ana Pérez',
      email: 'ana@mail.com',
      orderRef: 'A1B2',
      reason: '',
    })
  })

  test('si falla, muestra el motivo y no pierde lo escrito', async () => {
    mockWithdrawal.mockResolvedValue({ success: false, message: 'Esperá una hora' })
    montar(<Arrepentimiento />)

    await completar()
    await enviar()

    expect(await screen.findByText('Esperá una hora')).toBeInTheDocument()
    expect(screen.getByLabelText('Nombre y apellido')).toHaveValue('Ana Pérez')
  })

  test('sin completar no manda nada', async () => {
    montar(<Arrepentimiento />)

    await enviar()

    await waitFor(() => expect(screen.getByText('Escribí tu nombre')).toBeInTheDocument())
    expect(mockWithdrawal).not.toHaveBeenCalled()
  })
})

describe('contacto', () => {
  test('muestra los datos de la tienda', () => {
    mockStoreInfo = { address: 'Calle 1 123', contactPhone: '3585132769', contactEmail: 'a@b.com' }
    montar(<Contact />)

    expect(screen.getByText('Calle 1 123')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'a@b.com' })).toBeInTheDocument()
  })

  test('sin datos cargados no inventa ninguno', () => {
    const { container } = montar(<Contact />)

    expect(screen.queryByText('Datos de contacto')).not.toBeInTheDocument()
    expect(container.querySelector('iframe, a[href^="tel:"], a[href^="mailto:"]')).toBeNull()
  })
})
