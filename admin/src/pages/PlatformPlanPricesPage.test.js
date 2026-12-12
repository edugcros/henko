// Precios de los planes (pantalla del dueño de la plataforma).
//
// Acá se define lo que se muestra en la pantalla de planes, en el checkout y lo que se le cobra al
// comercio, así que lo que se vigila es lo que puede costar plata: que cada plan diga de dónde sale
// su precio y si se puede contratar, que el diálogo anticipe lo que va a pasar (sobre todo con el
// vacío y el cero, que NO son planes gratis), que lo enviado sea lo escrito y que el historial diga
// a qué plan corresponde cada cambio.

import { jest } from '@jest/globals'
import React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

process.env.REACT_APP_API_BASE_URL = 'http://localhost:5000/api'

const mockGetPlanPrices = jest.fn()
const mockUpdatePlanPrice = jest.fn()
const mockApplyPlanPrice = jest.fn()

jest.unstable_mockModule('../services/platformService.js', () => ({
  getPlanPrices: mockGetPlanPrices,
  updatePlanPrice: mockUpdatePlanPrice,
  applyPlanPriceToSubscribers: mockApplyPlanPrice,
}))

const { default: PlatformPlanPricesPage } = await import('./PlatformPlanPricesPage.jsx')

const catalogo = (overrides = {}) => ({
  currency: 'ARS',
  plans: [
    { plan: 'starter', monthlyPriceArs: 15000, source: 'panel', currency: 'ARS' },
    { plan: 'pro', monthlyPriceArs: 42000, source: 'env', currency: 'ARS' },
  ],
  history: [],
  ...overrides,
})

const montar = async data => {
  mockGetPlanPrices.mockResolvedValue(data)
  render(<PlatformPlanPricesPage />)
  await screen.findByRole('heading', { level: 1, name: /precios de los planes/i })
}

const tarjeta = nombre => within(screen.getByLabelText(`Plan ${nombre}`))

const abrirDialogo = async nombre => {
  const user = userEvent.setup()
  await user.click(tarjeta(nombre).getByRole('button', { name: /cambiar precio/i }))
  return { user, dialogo: within(await screen.findByRole('dialog')) }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('Precios de los planes · cada plan', () => {
  test('muestra el precio y de dónde sale', async () => {
    await montar(catalogo())

    expect(tarjeta('Emprendedor').getByText(/\$\s*15\.000/)).toBeInTheDocument()
    expect(tarjeta('Emprendedor').getByText('Definido acá')).toBeInTheDocument()
    expect(tarjeta('Profesional').getByText(/\$\s*42\.000/)).toBeInTheDocument()
    expect(tarjeta('Profesional').getByText('Variable de entorno')).toBeInTheDocument()
  })

  test('un plan con precio se puede contratar', async () => {
    await montar(catalogo())

    expect(tarjeta('Emprendedor').getByText('Se puede contratar')).toBeInTheDocument()
  })

  test('un plan sin configurar lo dice y avisa que no se puede contratar', async () => {
    await montar(
      catalogo({
        plans: [
          { plan: 'starter', monthlyPriceArs: null, source: 'unset' },
          { plan: 'pro', monthlyPriceArs: 42000, source: 'panel' },
        ],
      }),
    )

    const emprendedor = tarjeta('Emprendedor')

    expect(emprendedor.getAllByText('Sin configurar').length).toBeGreaterThan(0)
    expect(emprendedor.getByText('No se puede contratar')).toBeInTheDocument()
    expect(emprendedor.getByText(/nadie lo configuró todavía/i)).toBeInTheDocument()
  })

  test('un plan en cero tampoco se puede contratar: cero no es gratis', async () => {
    await montar(
      catalogo({
        plans: [
          { plan: 'starter', monthlyPriceArs: 0, source: 'panel' },
          { plan: 'pro', monthlyPriceArs: 42000, source: 'panel' },
        ],
      }),
    )

    expect(tarjeta('Emprendedor').getByText('No se puede contratar')).toBeInTheDocument()
  })

  test('no ofrece editar un plan que esta pantalla no sabe guardar', async () => {
    await montar(
      catalogo({
        plans: [
          { plan: 'starter', monthlyPriceArs: 15000, source: 'panel' },
          { plan: 'enterprise', monthlyPriceArs: 99000, source: 'panel' },
        ],
      }),
    )

    expect(screen.queryByLabelText(/plan enterprise/i)).not.toBeInTheDocument()
  })
})

describe('Precios de los planes · historial', () => {
  test('sin cambios, lo dice', async () => {
    await montar(catalogo())

    expect(screen.getByText(/todavía no se cambió ningún precio/i)).toBeInTheDocument()
  })

  test('cada cambio dice a qué plan corresponde, quién lo hizo y por qué', async () => {
    await montar(
      catalogo({
        history: [
          {
            _id: 'h1',
            setting: 'planPriceProArs',
            previousValue: 40000,
            value: 42000,
            changedByEmail: 'duena@henkart.com.ar',
            reason: 'Ajuste por inflación',
            createdAt: '2026-10-01T12:00:00.000Z',
          },
          {
            _id: 'h2',
            setting: 'planPriceStarterArs',
            previousValue: null,
            value: 15000,
            changedByEmail: 'duena@henkart.com.ar',
            reason: '',
            createdAt: '2026-09-18T12:00:00.000Z',
          },
        ],
      }),
    )

    const filas = screen.getAllByRole('row').slice(1)

    expect(within(filas[0]).getByText('Profesional')).toBeInTheDocument()
    expect(within(filas[0]).getByText(/\$\s*40\.000/)).toBeInTheDocument()
    expect(within(filas[0]).getByText(/\$\s*42\.000/)).toBeInTheDocument()
    expect(within(filas[0]).getByText('Ajuste por inflación')).toBeInTheDocument()

    expect(within(filas[1]).getByText('Emprendedor')).toBeInTheDocument()
    // «De» venía vacío: se lee «Sin configurar», no «$ 0».
    expect(within(filas[1]).getByText('Sin configurar')).toBeInTheDocument()
    // Sin motivo, una raya y no un hueco.
    expect(within(filas[1]).getByText('—')).toBeInTheDocument()
  })

  test('una clave que no conoce se muestra tal cual, sin adivinar', async () => {
    await montar(
      catalogo({
        history: [
          {
            _id: 'h3',
            setting: 'planPriceEnterpriseArs',
            previousValue: 1,
            value: 2,
            changedByEmail: 'x@y.z',
            createdAt: '2026-10-01T12:00:00.000Z',
          },
        ],
      }),
    )

    expect(screen.getByText('planPriceEnterpriseArs')).toBeInTheDocument()
  })
})

describe('Precios de los planes · cambiar un precio', () => {
  test('el diálogo arranca con el precio actual y no guarda sin un motivo', async () => {
    await montar(catalogo())

    const { dialogo } = await abrirDialogo('Emprendedor')

    expect(dialogo.getByLabelText(/precio mensual en pesos/i)).toHaveValue(15000)
    expect(dialogo.getByRole('button', { name: 'Guardar' })).toBeDisabled()
  })

  test('manda el plan, el precio escrito y el motivo, y la pantalla toma la respuesta', async () => {
    mockUpdatePlanPrice.mockResolvedValue(
      catalogo({
        plans: [
          { plan: 'starter', monthlyPriceArs: 52000, source: 'panel' },
          { plan: 'pro', monthlyPriceArs: 42000, source: 'env' },
        ],
      }),
    )
    await montar(catalogo())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const campo = dialogo.getByLabelText(/precio mensual en pesos/i)

    await user.clear(campo)
    await user.type(campo, '52000')
    await user.type(dialogo.getByLabelText(/por qué se cambia/i), 'Ajuste de octubre')
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))

    await waitFor(() =>
      expect(mockUpdatePlanPrice).toHaveBeenCalledWith({
        plan: 'starter',
        priceArs: 52000,
        reason: 'Ajuste de octubre',
      }),
    )
    // El diálogo se cierra y la tarjeta muestra el precio nuevo.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(tarjeta('Emprendedor').getByText(/\$\s*52\.000/)).toBeInTheDocument()
  })

  test('el campo vacío manda null: quita el precio, no lo pone en cero', async () => {
    mockUpdatePlanPrice.mockResolvedValue(catalogo())
    await montar(catalogo())

    const { user, dialogo } = await abrirDialogo('Emprendedor')

    await user.clear(dialogo.getByLabelText(/precio mensual en pesos/i))
    await user.type(dialogo.getByLabelText(/por qué se cambia/i), 'Quitar el precio')
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))

    await waitFor(() =>
      expect(mockUpdatePlanPrice).toHaveBeenCalledWith({
        plan: 'starter',
        priceArs: null,
        reason: 'Quitar el precio',
      }),
    )
  })

  test('anticipa lo que va a pasar: precio, vacío y cero', async () => {
    await montar(catalogo())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const campo = dialogo.getByLabelText(/precio mensual en pesos/i)

    expect(dialogo.getByText(/el plan va a costar \$\s*15\.000 por mes/i)).toBeInTheDocument()

    await user.clear(campo)
    expect(dialogo.getByText(/se quita el precio definido acá/i)).toBeInTheDocument()

    await user.type(campo, '0')
    expect(dialogo.getByText(/con 0 el plan se guarda, pero no se puede contratar/i)).toBeVisible()
  })

  test('no promete planes gratis: el cero no es gratis', async () => {
    await montar(catalogo())

    await abrirDialogo('Emprendedor')

    // Antes el diálogo decía «0 lo hace gratis», y un plan en cero ni se puede contratar.
    expect(document.body.textContent).not.toMatch(/gratis/i)
  })

  test('un precio negativo no se puede guardar y la vista previa dice qué corregir', async () => {
    await montar(catalogo())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const campo = dialogo.getByLabelText(/precio mensual en pesos/i)

    await user.clear(campo)
    await user.type(campo, '-5')
    await user.type(dialogo.getByLabelText(/por qué se cambia/i), 'Prueba de un negativo')

    expect(dialogo.getByText(/el precio tiene que ser un número de pesos/i)).toBeVisible()
    expect(dialogo.getByRole('button', { name: 'Guardar' })).toBeDisabled()
    expect(mockUpdatePlanPrice).not.toHaveBeenCalled()
  })

  test('si el servidor lo rechaza, lo dice y el diálogo sigue abierto', async () => {
    mockUpdatePlanPrice.mockRejectedValue({
      response: { data: { message: 'Indicá por qué se cambia el precio.' } },
    })
    await montar(catalogo())

    const { user, dialogo } = await abrirDialogo('Emprendedor')

    await user.type(dialogo.getByLabelText(/por qué se cambia/i), 'Ajuste de prueba')
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))

    expect(await dialogo.findByText('Indicá por qué se cambia el precio.')).toBeVisible()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  test('Cancelar cierra el diálogo sin guardar nada', async () => {
    await montar(catalogo())

    const { user, dialogo } = await abrirDialogo('Emprendedor')

    await user.click(dialogo.getByRole('button', { name: 'Cancelar' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mockUpdatePlanPrice).not.toHaveBeenCalled()
  })

  test('un motivo de menos de 10 caracteres no deja guardar', async () => {
    await montar(catalogo())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const motivo = dialogo.getByLabelText(/por qué se cambia/i)

    await user.type(motivo, 'ajuste')
    expect(dialogo.getByRole('button', { name: 'Guardar' })).toBeDisabled()
    expect(motivo).toHaveAttribute('aria-invalid', 'true')
    expect(dialogo.getByText(/al menos 10 caracteres/i)).toBeVisible()

    await user.type(motivo, ' de mes')
    expect(dialogo.getByRole('button', { name: 'Guardar' })).toBeEnabled()
    expect(motivo).toHaveAttribute('aria-invalid', 'false')
  })
})

describe('Precios de los planes · lo que se confirma antes de guardar', () => {
  const conPiso = () => catalogo({ priceFloors: { starter: 35447, pro: 57601 } })

  test('debajo del piso avisa cuánto es el mínimo antes de guardar', async () => {
    await montar(conPiso())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const campo = dialogo.getByLabelText(/precio mensual en pesos/i)

    await user.clear(campo)
    await user.type(campo, '30000')

    const aviso = dialogo.getByRole('status')
    expect(aviso).toHaveTextContent(/no alcanza para pagar su bolsa de créditos/i)
    expect(aviso).toHaveTextContent(/\$\s*35\.447/)
    expect(aviso).toHaveTextContent(/te va a pedir confirmarlo/i)
  })

  test('en el piso justo no avisa nada', async () => {
    await montar(conPiso())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const campo = dialogo.getByLabelText(/precio mensual en pesos/i)

    await user.clear(campo)
    await user.type(campo, '35447')

    expect(dialogo.getByRole('status')).toHaveTextContent(/el plan va a costar \$\s*35\.447/i)
  })

  test('menos de la mitad del precio de hoy avisa que puede faltar un cero', async () => {
    await montar(catalogo())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const campo = dialogo.getByLabelText(/precio mensual en pesos/i)

    await user.clear(campo)
    await user.type(campo, '7499')
    expect(dialogo.getByRole('status')).toHaveTextContent(/revisá que no falte un cero/i)

    await user.type(campo, '{Backspace}{Backspace}{Backspace}{Backspace}7500')
    expect(dialogo.getByRole('status')).toHaveTextContent(/el plan va a costar \$\s*7\.500/i)
  })

  test('si el servidor pide confirmar, lo muestra y «Guardar igual» manda la confirmación', async () => {
    mockUpdatePlanPrice
      .mockRejectedValueOnce({
        response: {
          status: 409,
          data: {
            code: 'PLAN_PRICE_NEEDS_CONFIRMATION',
            message: 'Con $ 3.000 el plan no alcanza. Si es lo que querés, confirmalo.',
          },
        },
      })
      .mockResolvedValueOnce(catalogo())
    await montar(conPiso())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const campo = dialogo.getByLabelText(/precio mensual en pesos/i)

    await user.clear(campo)
    await user.type(campo, '3000')
    await user.type(dialogo.getByLabelText(/por qué se cambia/i), 'Precio de lanzamiento')
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))

    // No se guardó: el diálogo sigue abierto y dice lo que contestó el servidor.
    expect(await dialogo.findByText(/si es lo que querés, confirmalo/i)).toBeVisible()
    expect(mockUpdatePlanPrice).toHaveBeenLastCalledWith({
      plan: 'starter',
      priceArs: 3000,
      reason: 'Precio de lanzamiento',
    })

    await user.click(dialogo.getByRole('button', { name: 'Guardar igual' }))

    await waitFor(() =>
      expect(mockUpdatePlanPrice).toHaveBeenLastCalledWith({
        plan: 'starter',
        priceArs: 3000,
        reason: 'Precio de lanzamiento',
        confirmLowPrice: true,
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  test('cambiar el precio después de la advertencia la borra: la confirmación era por otro número', async () => {
    mockUpdatePlanPrice.mockRejectedValueOnce({
      response: {
        status: 409,
        data: { code: 'PLAN_PRICE_NEEDS_CONFIRMATION', message: 'Confirmalo, por favor.' },
      },
    })
    await montar(conPiso())

    const { user, dialogo } = await abrirDialogo('Emprendedor')
    const campo = dialogo.getByLabelText(/precio mensual en pesos/i)

    await user.clear(campo)
    await user.type(campo, '3000')
    await user.type(dialogo.getByLabelText(/por qué se cambia/i), 'Precio de lanzamiento')
    await user.click(dialogo.getByRole('button', { name: 'Guardar' }))
    expect(await dialogo.findByRole('button', { name: 'Guardar igual' })).toBeEnabled()

    await user.type(campo, '0')

    expect(dialogo.queryByText('Confirmalo, por favor.')).not.toBeInTheDocument()
    expect(dialogo.getByRole('button', { name: 'Guardar' })).toBeEnabled()
  })
})

describe('Precios de los planes · carga', () => {
  test('si no se pueden cargar, lo dice con el motivo y deja reintentar', async () => {
    mockGetPlanPrices.mockRejectedValueOnce({
      response: { data: { message: 'No sos dueño de la plataforma.' } },
    })
    render(<PlatformPlanPricesPage />)

    expect(await screen.findByText('No sos dueño de la plataforma.')).toBeInTheDocument()

    mockGetPlanPrices.mockResolvedValue(catalogo())
    await userEvent.click(screen.getByRole('button', { name: /reintentar/i }))

    expect(
      await screen.findByRole('heading', { level: 1, name: /precios de los planes/i }),
    ).toBeInTheDocument()
  })

  test('tiene un solo h1 y un encabezado por plan y por sección', async () => {
    await montar(catalogo())

    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 2, name: 'Emprendedor' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Profesional' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Historial' })).toBeInTheDocument()
  })
})

// Avisar el aumento cambia lo que se le cobra a comercios reales y les manda un mail.
// Lo que se vigila: que diga a cuántos afecta y desde cuándo antes del clic, que mande
// el precio que se ve, que diga a quién no se le pudo avisar (y que a ese no se le
// aumenta), y que recorra las tandas sin quedarse en un bucle.
const estado = (plan, overrides = {}) => ({
  plan,
  priceArs: plan === 'starter' ? 15000 : 42000,
  subscribers: 0,
  aligned: 0,
  outdated: 0,
  unknown: 0,
  failed: 0,
  scheduled: 0,
  pending: 0,
  decreasing: 0,
  ...overrides,
})

const conSuscriptos = (starter = {}, pro = {}) =>
  catalogo({ subscriptions: [estado('starter', starter), estado('pro', pro)] })

const tanda = (overrides = {}) => ({
  plan: 'starter',
  priceArs: 15000,
  processed: 0,
  announced: 0,
  deferred: 0,
  updated: 0,
  alreadyAligned: 0,
  failed: 0,
  conflicts: 0,
  retryLater: false,
  failures: [],
  remaining: 0,
  status: estado('starter', { subscribers: 5, aligned: 5 }),
  ...overrides,
})

const abrirAplicar = async nombre => {
  const user = userEvent.setup()
  await user.click(tarjeta(nombre).getByRole('button', { name: /avisar el aumento/i }))
  return { user, dialogo: within(await screen.findByRole('dialog')) }
}

describe('Precios de los planes · aplicar a los suscriptos', () => {
  test('la tarjeta dice cuántos suscriptos pagan otra cuota', async () => {
    await montar(conSuscriptos({ subscribers: 5, aligned: 2, outdated: 2, unknown: 1, pending: 3 }))

    expect(
      tarjeta('Emprendedor').getByText(
        /5 suscriptos: 2 pagan este precio, 2 pagan otra cuota, 1 sin cuota registrada\./,
      ),
    ).toBeInTheDocument()
    expect(
      tarjeta('Emprendedor').getByRole('button', { name: 'Avisar el aumento (3)' }),
    ).toBeEnabled()
    expect(tarjeta('Profesional').getByText(/nadie está suscripto/i)).toBeInTheDocument()
    expect(
      tarjeta('Profesional').queryByRole('button', { name: /avisar el aumento/i }),
    ).not.toBeInTheDocument()
  })

  test('si todos pagan el precio, no ofrece aplicarlo', async () => {
    await montar(conSuscriptos({ subscribers: 4, aligned: 4 }))

    expect(
      tarjeta('Emprendedor').getByText(/4 suscriptos: 4 pagan este precio\./),
    ).toBeInTheDocument()
    expect(
      tarjeta('Emprendedor').queryByRole('button', { name: /avisar el aumento/i }),
    ).not.toBeInTheDocument()
  })

  test('un plan que no se puede contratar no deja aplicar su precio', async () => {
    await montar(
      catalogo({
        plans: [
          { plan: 'starter', monthlyPriceArs: 0, source: 'panel' },
          { plan: 'pro', monthlyPriceArs: 42000, source: 'panel' },
        ],
        subscriptions: [
          estado('starter', { subscribers: 2, outdated: 2, pending: 2 }),
          estado('pro'),
        ],
      }),
    )

    expect(
      tarjeta('Emprendedor').getByRole('button', { name: /avisar el aumento/i }),
    ).toBeDisabled()
  })

  test('antes del clic dice a cuántos, cuánto, desde cuándo, y que les llega un mail', async () => {
    await montar(conSuscriptos({ subscribers: 5, aligned: 2, outdated: 3, pending: 3 }))

    const { user, dialogo } = await abrirAplicar('Emprendedor')

    expect(dialogo.getByText(/3 comercios pasan a pagar/)).toBeInTheDocument()
    expect(dialogo.getByText(/\$\s*15\.000/)).toBeInTheDocument()
    expect(dialogo.getByText(/a cada comercio le llega un mail/i)).toBeInTheDocument()
    expect(dialogo.getByText(/su primera renovación después de 15 días/i)).toBeInTheDocument()
    expect(dialogo.getByText(/al que no le llegue el mail no se le aumenta/i)).toBeInTheDocument()

    await user.click(dialogo.getByRole('button', { name: 'Cancelar' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mockApplyPlanPrice).not.toHaveBeenCalled()
  })

  test('recorre las tandas hasta que no falta ninguno y la tarjeta queda al día', async () => {
    mockApplyPlanPrice
      .mockResolvedValueOnce(tanda({ processed: 2, announced: 2, remaining: 1 }))
      .mockResolvedValueOnce(tanda({ processed: 1, alreadyAligned: 1, remaining: 0 }))
    await montar(conSuscriptos({ subscribers: 5, aligned: 2, outdated: 3, pending: 3 }))

    const { user, dialogo } = await abrirAplicar('Emprendedor')
    await user.click(dialogo.getByRole('button', { name: 'Avisar a 3 comercios' }))

    expect(await dialogo.findByText(/Se le avisó el aumento a 2 comercios\./)).toBeInTheDocument()
    expect(dialogo.getByText(/1 ya la tenía en Mercado Pago/)).toBeInTheDocument()
    expect(dialogo.getByText(/3 de 3 procesados/)).toBeInTheDocument()
    expect(mockApplyPlanPrice).toHaveBeenCalledTimes(2)
    // El precio que se ve, para que el servidor rechace si cambió en el medio.
    expect(mockApplyPlanPrice).toHaveBeenNthCalledWith(1, {
      plan: 'starter',
      priceArs: 15000,
      retryFailed: false,
    })

    await user.click(dialogo.getByRole('button', { name: 'Listo' }))

    expect(
      tarjeta('Emprendedor').getByText(/5 suscriptos: 5 pagan este precio\./),
    ).toBeInTheDocument()
  })

  test('si una tanda no avanza, para: no se queda en un bucle', async () => {
    mockApplyPlanPrice.mockResolvedValueOnce(
      tanda({
        processed: 1,
        failed: 1,
        remaining: 1,
        failures: [{ tenantId: 't1', name: 'Tienda Rota', error: 'preapproval not found' }],
      }),
    )
    mockApplyPlanPrice.mockResolvedValueOnce(tanda({ processed: 0, remaining: 1 }))
    await montar(conSuscriptos({ subscribers: 2, outdated: 2, pending: 2 }))

    const { user, dialogo } = await abrirAplicar('Emprendedor')
    await user.click(dialogo.getByRole('button', { name: 'Avisar a 2 comercios' }))

    expect(await dialogo.findByText(/Tienda Rota: preapproval not found/)).toBeInTheDocument()
    expect(dialogo.getByText(/siguen pagando la cuota anterior/i)).toBeInTheDocument()
    expect(
      dialogo.getByText(/^Faltan 1\. Si se está aplicando desde otra pestaña/),
    ).toBeInTheDocument()
    expect(mockApplyPlanPrice).toHaveBeenCalledTimes(2)
  })

  test('si Mercado Pago no responde, espera y sigue', async () => {
    mockApplyPlanPrice
      .mockResolvedValueOnce(tanda({ retryLater: true, remaining: 1 }))
      .mockResolvedValueOnce(tanda({ processed: 1, announced: 1, remaining: 0 }))
    await montar(conSuscriptos({ subscribers: 1, outdated: 1, pending: 1 }))

    const { user, dialogo } = await abrirAplicar('Emprendedor')
    await user.click(dialogo.getByRole('button', { name: 'Avisar a 1 comercio' }))

    expect(
      await dialogo.findByText(/Se le avisó el aumento a 1 comercio\./, {}, { timeout: 3000 }),
    ).toBeInTheDocument()
    expect(mockApplyPlanPrice).toHaveBeenCalledTimes(2)
  })

  test('reintentar las fallidas lo pide solo en la primera tanda', async () => {
    mockApplyPlanPrice
      .mockResolvedValueOnce(tanda({ processed: 1, announced: 1, remaining: 1 }))
      .mockResolvedValueOnce(tanda({ processed: 1, announced: 1, remaining: 0 }))
    await montar(conSuscriptos({ subscribers: 3, aligned: 1, failed: 1, outdated: 1, pending: 1 }))

    const user = userEvent.setup()
    expect(tarjeta('Emprendedor').getByText(/1 no se pudo actualizar/)).toBeInTheDocument()
    await user.click(tarjeta('Emprendedor').getByRole('button', { name: 'Reintentar' }))
    const dialogo = within(await screen.findByRole('dialog'))

    expect(dialogo.getByText(/2 comercios pasan a pagar/)).toBeInTheDocument()
    await user.click(dialogo.getByRole('button', { name: 'Avisar a 2 comercios' }))

    await dialogo.findByText(/Se le avisó el aumento a 2 comercios\./)
    expect(mockApplyPlanPrice.mock.calls.map(([args]) => args.retryFailed)).toEqual([true, false])
  })

  test('si el precio cambió mientras miraba, lo dice y no sigue', async () => {
    mockApplyPlanPrice.mockRejectedValue({
      response: {
        data: {
          message: 'El precio del plan cambió mientras lo mirabas. Revisalo y volvé a aplicarlo.',
        },
      },
    })
    await montar(conSuscriptos({ subscribers: 1, outdated: 1, pending: 1 }))

    const { user, dialogo } = await abrirAplicar('Emprendedor')
    await user.click(dialogo.getByRole('button', { name: 'Avisar a 1 comercio' }))

    expect(await dialogo.findByText(/el precio del plan cambió/i)).toBeInTheDocument()
    expect(dialogo.getByText('Ningún comercio cambió de cuota.')).toBeInTheDocument()
    expect(mockApplyPlanPrice).toHaveBeenCalledTimes(1)
  })

  test('el diálogo de precio dice que a los suscriptos se les aplica aparte', async () => {
    await montar(catalogo())

    const { dialogo } = await abrirDialogo('Emprendedor')

    expect(
      dialogo.getByText(/se les cobra recién después de que se lo avises/i),
    ).toBeInTheDocument()
  })

  test('al que no le llegó el mail no se le aumenta, y lo dice', async () => {
    mockApplyPlanPrice.mockResolvedValueOnce(
      tanda({
        processed: 3,
        announced: 2,
        deferred: 1,
        notified: 2,
        mailFailures: [
          {
            tenantId: 't9',
            name: 'Tienda Sin Mail',
            error: 'El correo no salió (SIN_CREDITOS).',
            applied: false,
          },
        ],
        remaining: 0,
      }),
    )
    await montar(conSuscriptos({ subscribers: 3, outdated: 3, pending: 3 }))

    const { user, dialogo } = await abrirAplicar('Emprendedor')
    await user.click(dialogo.getByRole('button', { name: 'Avisar a 3 comercios' }))

    expect(
      await dialogo.findByText(
        /Se le avisó el aumento a 2 comercios\. 1 renueva en menos de 15 días, así que antes paga una vez más/,
      ),
    ).toBeInTheDocument()
    expect(dialogo.getByText(/3 de 3 procesados/)).toBeInTheDocument()
    expect(
      dialogo.getByText(/no se les pudo avisar, así que siguen pagando la cuota de hoy/i),
    ).toBeInTheDocument()
    expect(
      dialogo.getByText('Tienda Sin Mail: El correo no salió (SIN_CREDITOS).'),
    ).toBeInTheDocument()
  })

  test('los que ya tienen el aviso se muestran, y no se les ofrece avisarles de nuevo', async () => {
    await montar(conSuscriptos({ subscribers: 5, aligned: 2, scheduled: 3 }))

    expect(
      tarjeta('Emprendedor').getByText(
        /5 suscriptos: 2 pagan este precio, 3 ya tienen el aviso y lo pagan desde su renovación\./,
      ),
    ).toBeInTheDocument()
    expect(
      tarjeta('Emprendedor').queryByRole('button', { name: /avisar el aumento/i }),
    ).not.toBeInTheDocument()
  })

  test('si el precio bajó, lo que se ofrece es aplicar la baja', async () => {
    mockApplyPlanPrice.mockResolvedValueOnce(tanda({ processed: 2, updated: 2, remaining: 0 }))
    await montar(conSuscriptos({ subscribers: 2, outdated: 2, pending: 2, decreasing: 2 }))

    const user = userEvent.setup()
    await user.click(tarjeta('Emprendedor').getByRole('button', { name: 'Aplicar la baja (2)' }))
    const dialogo = within(await screen.findByRole('dialog'))

    expect(dialogo.getByText(/rige desde el próximo cobro/i)).toBeInTheDocument()
    expect(dialogo.queryByText(/15 días/)).not.toBeInTheDocument()
    await user.click(dialogo.getByRole('button', { name: 'Aplicar a 2 comercios' }))

    expect(await dialogo.findByText(/A 2 comercios se le bajó la cuota\./)).toBeInTheDocument()
  })

  test('una devolución fallida se distingue: Mercado Pago le cobra el precio aplicado', async () => {
    mockApplyPlanPrice.mockResolvedValueOnce(
      tanda({
        processed: 2,
        announced: 1,
        conflicts: 1,
        remaining: 0,
        refundFailures: [{ tenantId: 't7', name: 'Tienda Cruzada', error: 'Bad gateway' }],
        status: estado('starter', { subscribers: 1, aligned: 1 }),
        statuses: [
          estado('starter', { subscribers: 1, aligned: 1 }),
          estado('pro', { subscribers: 1, outdated: 1, pending: 1 }),
        ],
      }),
    )
    await montar(conSuscriptos({ subscribers: 2, outdated: 2, pending: 2 }))

    const { user, dialogo } = await abrirAplicar('Emprendedor')
    await user.click(dialogo.getByRole('button', { name: 'Avisar a 2 comercios' }))

    expect(
      await dialogo.findByText(
        /no se les pudo devolver su cuota: Mercado Pago les cobra \$\s*15\.000/,
      ),
    ).toBeInTheDocument()
    expect(dialogo.getByText('Tienda Cruzada: Bad gateway')).toBeInTheDocument()
    // No se dice que sigue con la cuota anterior ni con la de su plan nuevo.
    expect(dialogo.queryByText(/siguen pagando la cuota anterior/i)).not.toBeInTheDocument()
    expect(dialogo.queryByText(/siguen con la cuota de su plan nuevo/i)).not.toBeInTheDocument()

    await user.click(dialogo.getByRole('button', { name: 'Listo' }))

    // La tarjeta del plan nuevo se entera sin recargar: ya ofrece aplicar su precio.
    expect(
      tarjeta('Profesional').getByRole('button', { name: 'Avisar el aumento (1)' }),
    ).toBeEnabled()
  })

  test('un cambio de plan en el medio que sí se devolvió sigue diciéndose así', async () => {
    mockApplyPlanPrice.mockResolvedValueOnce(tanda({ processed: 1, conflicts: 1, remaining: 0 }))
    await montar(conSuscriptos({ subscribers: 1, outdated: 1, pending: 1 }))

    const { user, dialogo } = await abrirAplicar('Emprendedor')
    await user.click(dialogo.getByRole('button', { name: 'Avisar a 1 comercio' }))

    expect(
      await dialogo.findByText(
        /1 cambió de plan mientras tanto y siguen con la cuota de su plan nuevo/,
      ),
    ).toBeInTheDocument()
    expect(dialogo.queryByText(/no se les pudo devolver/i)).not.toBeInTheDocument()
  })
})
