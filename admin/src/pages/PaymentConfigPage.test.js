// Configuración de pagos (PaymentConfigPage).
//
// La pantalla donde el comercio conecta su cuenta de Mercado Pago: es de donde sale el dinero de las
// ventas, y maneja credenciales. No tenía tests. Lo que se fija acá:
//
//   - lo que se carga y lo que se muestra de lo ya guardado (el token y la clave del webhook NUNCA
//     vuelven al navegador: solo se sabe si existen);
//   - lo que se manda al guardar: los secretos solo viajan si se escribieron, y sin espacios;
//   - qué se le avisa a quien configura cuando algo sale bien o mal.

import React from 'react'
import { jest } from '@jest/globals'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockGet = jest.fn()
const mockUpdate = jest.fn()
const mockGetAccount = jest.fn()
const mockUpdateAccount = jest.fn()

jest.unstable_mockModule('../services/paymentConfigService.js', () => ({
  getPaymentConfig: mockGet,
  updatePaymentConfig: mockUpdate,
  getSubscriptionAccount: mockGetAccount,
  updateSubscriptionAccount: mockUpdateAccount,
}))

const {
  default: PaymentConfigPage,
  SubscriptionAccountPage,
  toForm,
  toPayload,
  getConfigWarnings,
} = await import('./PaymentConfigPage.jsx')

const CONFIG = {
  mercadopago: {
    mode: 'test',
    publicKey: 'TEST-1234-abcd',
    isEnabled: true,
    hasAccessToken: true,
    hasWebhookSecret: false,
    connectedAt: '2026-10-10T12:00:00.000Z',
    updatedAt: '2026-10-12T12:00:00.000Z',
  },
}

const montar = async (config = CONFIG) => {
  mockGet.mockResolvedValue(config)

  render(<PaymentConfigPage />)

  await screen.findByRole('textbox', { name: /public key/i })
}

const campo = nombre => screen.getByLabelText(nombre, { exact: false })

const guardar = () => screen.getAllByRole('button', { name: /guardar cambios/i })[0]

beforeEach(() => {
  jest.clearAllMocks()
  mockUpdate.mockImplementation(async payload => ({
    mercadopago: { ...CONFIG.mercadopago, ...payload.mercadopago },
  }))
})

describe('Pagos · carga', () => {
  test('mientras carga muestra un indicador', () => {
    mockGet.mockReturnValue(new Promise(() => {}))

    render(<PaymentConfigPage />)

    expect(screen.getByRole('progressbar')).toBeTruthy()
  })

  test('si falla la carga muestra el mensaje del servidor y permite reintentar', async () => {
    mockGet.mockRejectedValueOnce({ response: { data: { message: 'No hay conexión' } } })
    jest.spyOn(console, 'error').mockImplementation(() => {})

    render(<PaymentConfigPage />)

    expect(await screen.findByText('No hay conexión')).toBeTruthy()

    mockGet.mockResolvedValue(CONFIG)
    await userEvent.click(screen.getByRole('button', { name: /reintentar/i }))

    expect(await screen.findByRole('textbox', { name: /public key/i })).toBeTruthy()
    console.error.mockRestore()
  })

  test('un error sin mensaje muestra uno genérico', async () => {
    mockGet.mockRejectedValue(new Error(''))
    jest.spyOn(console, 'error').mockImplementation(() => {})

    render(<PaymentConfigPage />)

    expect(await screen.findByText('No se pudo cargar la configuración de pagos.')).toBeTruthy()
    console.error.mockRestore()
  })
})

describe('Pagos · lo que se muestra de lo guardado', () => {
  test('carga el modo, la Public Key y el estado de activación', async () => {
    await montar()

    expect(campo('Modo').textContent).toBe('Test (sandbox)')
    expect(campo('Public Key').value).toBe('TEST-1234-abcd')
    expect(screen.getByRole('switch', { name: /mercado pago activado/i }).checked).toBe(true)
  })

  test('el token y la clave del webhook nunca se cargan en los campos', async () => {
    await montar()

    expect(campo('Access Token').value).toBe('')
    expect(campo('Clave secreta del webhook').value).toBe('')
  })

  test('con token guardado lo dice y avisa que se puede dejar en blanco', async () => {
    await montar()

    expect(screen.getByText('Token configurado')).toBeTruthy()
    expect(
      screen.getByText('Ya hay un token guardado. Dejá en blanco para no cambiarlo.'),
    ).toBeTruthy()
  })

  test('sin token lo dice y pide pegarlo', async () => {
    await montar({ mercadopago: { ...CONFIG.mercadopago, hasAccessToken: false } })

    expect(screen.getByText('Sin token')).toBeTruthy()
    expect(screen.getByText('Pegá el Access Token de tu aplicación de Mercado Pago.')).toBeTruthy()
  })

  test('sin clave del webhook explica para qué sirve; con clave avisa que ya hay una', async () => {
    await montar()

    expect(
      screen.getByText(/Sin ella, HENKO no puede autenticar las notificaciones de pago/),
    ).toBeTruthy()
  })

  test('con clave del webhook guardada lo dice', async () => {
    await montar({ mercadopago: { ...CONFIG.mercadopago, hasWebhookSecret: true } })

    expect(
      screen.getByText('Ya hay una clave guardada. Dejá en blanco para no cambiarla.'),
    ).toBeTruthy()
  })

  test('muestra la fecha en que se conectó', async () => {
    await montar()

    expect(screen.getByText('Conectado: 10/10/2026')).toBeTruthy()
  })

  test('desactivado dice «Mercado Pago desactivado»', async () => {
    await montar({ mercadopago: { ...CONFIG.mercadopago, isEnabled: false } })

    expect(screen.getByRole('switch', { name: /mercado pago desactivado/i }).checked).toBe(false)
  })

  test('el ejemplo de la Public Key cambia con el modo', async () => {
    await montar()

    expect(campo('Public Key').getAttribute('placeholder')).toMatch(/^TEST-/)

    await userEvent.click(campo('Modo'))
    await userEvent.click(await screen.findByRole('option', { name: 'Producción' }))

    expect(campo('Public Key').getAttribute('placeholder')).toMatch(/^APP_USR-/)
  })

  test('una cuenta sin configurar arranca en modo de prueba y desactivada', async () => {
    await montar({})

    expect(campo('Modo').textContent).toBe('Test (sandbox)')
    expect(screen.getByRole('switch', { name: /desactivado/i }).checked).toBe(false)
    expect(screen.getByText('Sin token')).toBeTruthy()
  })
})

describe('Pagos · guardar', () => {
  test('sin escribir secretos, no los manda', async () => {
    await montar()

    await userEvent.click(guardar())

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1))
    expect(mockUpdate).toHaveBeenCalledWith({
      mercadopago: { mode: 'test', publicKey: 'TEST-1234-abcd', isEnabled: true },
    })
  })

  test('el token y la clave del webhook viajan solo si se escribieron, sin espacios', async () => {
    await montar()

    await userEvent.type(campo('Access Token'), '  APP_USR-secreto  ')
    await userEvent.type(campo('Clave secreta del webhook'), ' clave-webhook ')
    await userEvent.click(guardar())

    await waitFor(() => expect(mockUpdate).toHaveBeenCalled())
    expect(mockUpdate).toHaveBeenCalledWith({
      mercadopago: {
        mode: 'test',
        publicKey: 'TEST-1234-abcd',
        isEnabled: true,
        accessToken: 'APP_USR-secreto',
        webhookSecret: 'clave-webhook',
      },
    })
  })

  test('un token de solo espacios cuenta como vacío', async () => {
    await montar()

    await userEvent.type(campo('Access Token'), '    ')
    await userEvent.click(guardar())

    await waitFor(() => expect(mockUpdate).toHaveBeenCalled())
    expect(mockUpdate.mock.calls[0][0].mercadopago.accessToken).toBeUndefined()
  })

  test('manda el modo, la Public Key sin espacios y la activación que se eligieron', async () => {
    await montar()

    await userEvent.click(campo('Modo'))
    await userEvent.click(await screen.findByRole('option', { name: 'Producción' }))
    await userEvent.clear(campo('Public Key'))
    await userEvent.type(campo('Public Key'), '  APP_USR-1111  ')
    await userEvent.click(screen.getByRole('switch', { name: /mercado pago activado/i }))
    await userEvent.click(guardar())

    await waitFor(() => expect(mockUpdate).toHaveBeenCalled())
    expect(mockUpdate).toHaveBeenCalledWith({
      mercadopago: { mode: 'production', publicKey: 'APP_USR-1111', isEnabled: false },
    })
  })

  test('al guardar avisa, vacía los campos secretos y refleja lo que devolvió el servidor', async () => {
    await montar({ mercadopago: { ...CONFIG.mercadopago, hasAccessToken: false } })
    mockUpdate.mockResolvedValue({
      mercadopago: { ...CONFIG.mercadopago, hasAccessToken: true, hasWebhookSecret: true },
    })

    await userEvent.type(campo('Access Token'), 'APP_USR-secreto')
    await userEvent.click(guardar())

    expect(await screen.findByText('Configuración de pagos guardada.')).toBeTruthy()
    expect(campo('Access Token').value).toBe('')
    expect(screen.getByText('Token configurado')).toBeTruthy()
    expect(
      screen.getByText('Ya hay una clave guardada. Dejá en blanco para no cambiarla.'),
    ).toBeTruthy()
  })

  test('mientras guarda, los dos botones quedan bloqueados', async () => {
    await montar()
    let terminar
    mockUpdate.mockImplementation(
      () =>
        new Promise(resolve => {
          terminar = resolve
        }),
    )

    await userEvent.click(guardar())

    await waitFor(() => {
      const botones = screen.getAllByRole('button', { name: /guardando/i })

      expect(botones).toHaveLength(2)
      botones.forEach(boton => expect(boton.disabled).toBe(true))
    })
    expect(mockUpdate).toHaveBeenCalledTimes(1)

    terminar({ mercadopago: CONFIG.mercadopago })
    await screen.findByText('Configuración de pagos guardada.')
  })

  test('si falla, muestra el mensaje del servidor y conserva lo escrito', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    await montar()
    mockUpdate.mockRejectedValue({ response: { data: { message: 'Access Token inválido' } } })

    await userEvent.type(campo('Access Token'), 'malo')
    await userEvent.click(guardar())

    expect(await screen.findByText('Access Token inválido')).toBeTruthy()
    expect(campo('Access Token').value).toBe('malo')
    console.error.mockRestore()
  })

  test('un error sin mensaje muestra uno genérico', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    await montar()
    mockUpdate.mockRejectedValue(new Error(''))

    await userEvent.click(guardar())

    expect(await screen.findByText('No se pudo guardar la configuración.')).toBeTruthy()
    console.error.mockRestore()
  })

  test('la ayuda explica cómo conseguir las credenciales', async () => {
    await montar()

    const ayuda = screen.getByText(/mercadopago.com.ar\/developers/).closest('ol')

    expect(within(ayuda).getAllByRole('listitem')).toHaveLength(6)
    expect(within(ayuda).getByText(/registrá esta URL/i)).toBeTruthy()
    expect(within(ayuda).getByRole('button', { name: /copiar url/i })).toBeTruthy()
  })
})

describe('Pagos · funciones', () => {
  test('toForm vacía los secretos y arranca en modo de prueba, desactivado', () => {
    expect(toForm(undefined)).toMatchObject({
      mode: 'test',
      publicKey: '',
      accessToken: '',
      webhookSecret: '',
      isEnabled: false,
      hasAccessToken: false,
      hasWebhookSecret: false,
    })
    expect(toForm(CONFIG)).toMatchObject({ publicKey: 'TEST-1234-abcd', hasAccessToken: true })
  })

  test('toPayload manda los secretos solo si hay algo escrito, sin espacios', () => {
    const base = { mode: 'production', publicKey: ' APP_USR-1 ', isEnabled: true }

    expect(toPayload({ ...base, accessToken: '', webhookSecret: '   ' })).toEqual({
      mercadopago: { mode: 'production', publicKey: 'APP_USR-1', isEnabled: true },
    })
    expect(toPayload({ ...base, accessToken: ' tok ', webhookSecret: ' sec ' })).toEqual({
      mercadopago: {
        mode: 'production',
        publicKey: 'APP_USR-1',
        isEnabled: true,
        accessToken: 'tok',
        webhookSecret: 'sec',
      },
    })
  })

  const guardado = { hasAccessToken: true, hasWebhookSecret: true }

  test('sin avisos cuando todo está en orden', () => {
    expect(
      getConfigWarnings(
        {
          isEnabled: true,
          mode: 'production',
          publicKey: 'APP_USR-1',
          accessToken: '',
          webhookSecret: '',
        },
        guardado,
      ),
    ).toEqual([])
  })

  test('activado sin token avisa que nadie va a poder pagar; escribir el token lo resuelve', () => {
    const form = {
      isEnabled: true,
      mode: 'test',
      publicKey: 'TEST-1',
      accessToken: '',
      webhookSecret: '',
    }

    expect(
      getConfigWarnings(form, { hasAccessToken: false, hasWebhookSecret: false }).map(w => w.key),
    ).toEqual(['sin-token', 'sin-webhook'])
    expect(
      getConfigWarnings(
        { ...form, accessToken: 'APP_USR-x' },
        { hasAccessToken: false, hasWebhookSecret: false },
      ).map(w => w.key),
    ).toEqual(['sin-webhook'])
  })

  test('desactivado sin token no avisa nada', () => {
    expect(
      getConfigWarnings(
        { isEnabled: false, mode: 'test', publicKey: '', accessToken: '', webhookSecret: '' },
        { hasAccessToken: false, hasWebhookSecret: false },
      ),
    ).toEqual([])
  })

  test('modo Producción con una Public Key de prueba avisa, sin importar mayúsculas', () => {
    const form = { isEnabled: false, mode: 'production', accessToken: '', webhookSecret: '' }

    expect(
      getConfigWarnings({ ...form, publicKey: 'TEST-1234' }, guardado).map(w => w.key),
    ).toEqual(['clave-de-prueba'])
    expect(
      getConfigWarnings({ ...form, publicKey: ' test-1234' }, guardado).map(w => w.key),
    ).toEqual(['clave-de-prueba'])
    expect(getConfigWarnings({ ...form, publicKey: 'APP_USR-1' }, guardado)).toEqual([])
  })

  test('una clave de prueba en modo de prueba es lo normal', () => {
    expect(
      getConfigWarnings(
        { isEnabled: false, mode: 'test', publicKey: 'TEST-1', accessToken: '', webhookSecret: '' },
        guardado,
      ),
    ).toEqual([])
  })

  test('activado y sin clave del webhook, advierte que no se puede habilitar la integración', () => {
    const form = {
      isEnabled: true,
      mode: 'production',
      publicKey: 'APP_USR-1',
      accessToken: '',
      webhookSecret: '',
    }

    expect(
      getConfigWarnings(form, { hasAccessToken: true, hasWebhookSecret: false })[0],
    ).toMatchObject({ key: 'sin-webhook', severity: 'warning' })
    expect(
      getConfigWarnings(
        { ...form, webhookSecret: 'clave' },
        { hasAccessToken: true, hasWebhookSecret: false },
      ),
    ).toEqual([])
  })
})

describe('Pagos · resumen y avisos en pantalla', () => {
  const resumen = () => screen.getByRole('region', { name: /estado de la conexión/i })

  test('el resumen muestra lo que está guardado', async () => {
    await montar()

    expect(within(resumen()).getByText('Activado')).toBeTruthy()
    expect(within(resumen()).getByText('Prueba')).toBeTruthy()
    expect(within(resumen()).getByText('Configurado')).toBeTruthy()
    expect(within(resumen()).getByText('Sin clave')).toBeTruthy()
    expect(within(resumen()).getByText('10/10/2026')).toBeTruthy()
  })

  test('el resumen no cambia mientras se escribe: solo cuando se guarda', async () => {
    await montar()

    await userEvent.click(screen.getByRole('switch', { name: /mercado pago activado/i }))

    expect(within(resumen()).getByText('Activado')).toBeTruthy()

    await userEvent.click(guardar())

    await waitFor(() => expect(within(resumen()).getByText('Desactivado')).toBeTruthy())
  })

  test('sin conectar nunca, la fecha es un guion', async () => {
    await montar({ mercadopago: { ...CONFIG.mercadopago, connectedAt: null } })

    expect(within(resumen()).getByText('—')).toBeTruthy()
  })

  test('activar sin token avisa en el momento, antes de guardar', async () => {
    await montar({
      mercadopago: { ...CONFIG.mercadopago, isEnabled: false, hasAccessToken: false },
    })

    expect(screen.queryByText(/todavía no hay un Access Token/)).toBeNull()

    await userEvent.click(screen.getByRole('switch', { name: /mercado pago desactivado/i }))

    expect(await screen.findByText(/todavía no hay un Access Token/)).toBeTruthy()

    await userEvent.type(campo('Access Token'), 'APP_USR-x')

    await waitFor(() => expect(screen.queryByText(/todavía no hay un Access Token/)).toBeNull())
  })

  test('cambiar a Producción con una Public Key de prueba avisa', async () => {
    await montar()

    await userEvent.click(campo('Modo'))
    await userEvent.click(await screen.findByRole('option', { name: 'Producción' }))

    expect(await screen.findByText(/parece de prueba \(empieza con TEST-\)/)).toBeTruthy()
  })

  test('los avisos no impiden guardar', async () => {
    await montar({ mercadopago: { ...CONFIG.mercadopago, hasAccessToken: false } })

    expect(screen.getByText(/todavía no hay un Access Token/)).toBeTruthy()

    await userEvent.click(guardar())

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1))
  })
})

describe('Pagos · largo máximo de los campos', () => {
  // En MUI 9 `inputProps` se ignora sin avisar, así que el atributo tiene que estar en el <input>
  // real o el tope no existe.
  test('la Public Key limita a 300 caracteres', async () => {
    await montar()

    expect(campo('Public Key').getAttribute('maxlength')).toBe('300')
  })
})

// La misma pantalla, para que Henkart elija con qué cuenta les cobra a los comercios.
describe('Cobro de suscripciones', () => {
  const CUENTA = {
    mercadopago: { mode: 'production', publicKey: '', isEnabled: false },
    charging: { source: 'env', accountId: '111', nickname: 'HENKART', verified: true },
    effectiveCredentials: {
      accessTokenConfigured: true,
      accessTokenSource: 'env',
      publicKeyConfigured: true,
      publicKeySource: 'env',
      webhookSecretConfigured: true,
      webhookSecretSources: ['env'],
    },
    subscribers: 0,
    webhookUrl: 'https://api.henkart.test/api/webhooks/mercadopago/subscription',
  }

  const abrir = async (cambios = {}) => {
    mockGetAccount.mockResolvedValue({ ...CUENTA, ...cambios })

    render(<SubscriptionAccountPage />)

    await screen.findByRole('heading', { name: 'Cobro de suscripciones' })
  }

  const estado = () => within(screen.getByRole('region', { name: 'Estado de la conexión' }))

  test('dice qué cuenta cobra hoy, de dónde sale y cuántos comercios pagan', async () => {
    await abrir()

    expect(estado().getByText('HENKART')).toBeTruthy()
    expect(estado().getAllByText('Render').length).toBeGreaterThan(0)
    expect(estado().getByText('0')).toBeTruthy()
    expect(mockGet).not.toHaveBeenCalled()
  })

  test('identifica la cuenta recaudadora de HENKO y no deja elegir el modo de prueba', async () => {
    await abrir()

    expect(screen.queryByLabelText('Modo')).toBeNull()
    expect(
      screen.getByText(/No es la cuenta con la que cada tienda cobra a sus clientes/),
    ).toBeTruthy()
    expect(campo('Public Key').getAttribute('placeholder')).toMatch(/^APP_USR-/)
  })

  test('muestra la dirección que hay que cargar en Mercado Pago', async () => {
    await abrir()

    expect(screen.getByText(CUENTA.webhookUrl)).toBeTruthy()
  })

  test('muestra el origen efectivo de las credenciales, aunque no estén guardadas en el panel', async () => {
    await abrir()

    const status = estado()
    expect(status.getAllByText('Render').length).toBeGreaterThan(0)
    expect(screen.getByText(/La cuenta que cobra hoy usa el Access Token de Render/)).toBeTruthy()
    expect(
      screen.getByText(/Hoy las notificaciones se pueden validar con una clave de Render/),
    ).toBeTruthy()
  })

  test('advierte cuando no hay una clave de webhook efectiva', async () => {
    await abrir({
      effectiveCredentials: {
        ...CUENTA.effectiveCredentials,
        webhookSecretConfigured: false,
        webhookSecretSources: [],
      },
    })

    expect(
      screen.getByText(/No hay una clave secreta de webhook efectiva en Render ni en este panel/),
    ).toBeTruthy()
  })

  test('guarda las tres claves en la cuenta de cobro, no en los pagos de una tienda', async () => {
    mockUpdateAccount.mockResolvedValue({
      ...CUENTA,
      mercadopago: { ...CUENTA.mercadopago, isEnabled: true, hasAccessToken: true },
      effectiveCredentials: {
        accessTokenConfigured: true,
        accessTokenSource: 'panel',
        publicKeyConfigured: true,
        publicKeySource: 'panel',
        webhookSecretConfigured: true,
        webhookSecretSources: ['panel'],
      },
      charging: { source: 'panel', accountId: '222', nickname: 'OTRA', verified: true },
    })
    await abrir()

    await userEvent.click(screen.getByRole('switch', { name: /cobrar con la cuenta/i }))
    await userEvent.type(campo('Public Key'), 'APP_USR-publica')
    await userEvent.type(campo('Access Token'), 'APP_USR-token')
    await userEvent.type(campo('Clave secreta del webhook'), 'clave-del-webhook')
    await userEvent.click(guardar())

    expect(await screen.findByText('Cuenta recaudadora de HENKO guardada.')).toBeTruthy()
    expect(mockUpdateAccount).toHaveBeenCalledWith({
      mercadopago: {
        mode: 'production',
        publicKey: 'APP_USR-publica',
        isEnabled: true,
        accessToken: 'APP_USR-token',
        webhookSecret: 'clave-del-webhook',
      },
    })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(estado().getByText('OTRA')).toBeTruthy()
    expect(estado().getAllByText('Este panel').length).toBeGreaterThan(0)
    expect(campo('Access Token').value).toBe('')
  })

  test('con comercios suscriptos avisa que no se puede pasar a otra cuenta', async () => {
    await abrir({ subscribers: 3 })

    expect(screen.getByText(/Hay 3 comercios suscriptos/)).toBeTruthy()
  })

  test('si Mercado Pago no contesta, muestra el número de cuenta y lo avisa', async () => {
    await abrir({ charging: { source: 'env', accountId: '111', nickname: null, verified: false } })

    expect(estado().getByText('Cuenta 111')).toBeTruthy()
    expect(screen.getByText(/No pudimos verificar la cuenta con Mercado Pago/)).toBeTruthy()
  })

  test('si no se puede guardar, muestra por qué y la cuenta que cobra no cambia', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    await abrir()
    mockUpdateAccount.mockRejectedValue({
      response: { data: { message: 'No se puede cambiar de cuenta' } },
    })

    await userEvent.click(guardar())

    expect(await screen.findByText('No se puede cambiar de cuenta')).toBeTruthy()
    expect(estado().getByText('HENKART')).toBeTruthy()
    console.error.mockRestore()
  })
})
