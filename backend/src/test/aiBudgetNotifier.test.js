// 📁 src/test/aiBudgetNotifier.test.js
//
// El mail del corte mostraba solo tokens. Si cortaba por dólares decía "50 de 1.000
// tokens": parecía que sobraba margen, y el número que cortó no aparecía.

import { jest } from '@jest/globals'

const sendEmail = jest.fn(async () => ({ success: true }))

jest.unstable_mockModule('../services/emailService.js', () => ({ sendEmail }))

const { notifyBudgetPressure, notifyAccountingDrift, notifyMissingSubscriptionCharges } =
  await import('../services/ai/aiBudgetNotifier.js')

const avisar = async datos => {
  await notifyBudgetPressure({
    period: '2026-11',
    percent: '100',
    tokens: 50,
    budget: 1000,
    usdBudget: 25,
    estimatedCostUsd: 25.5,
    ...datos,
  })

  return sendEmail.mock.calls.at(-1)[0]
}

beforeEach(() => {
  sendEmail.mockClear()
  process.env.PLATFORM_OWNER_EMAILS = 'dueno@henko.test'
})

afterEach(() => {
  delete process.env.PLATFORM_OWNER_EMAILS
})

describe('aviso de presupuesto de IA', () => {
  test('un corte por dólares muestra el gasto contra su techo, antes que los tokens', async () => {
    const { html, text } = await avisar({ control: 'usd', tripped: true })

    expect(html).toContain('cortó por el gasto en dólares')
    expect(html).toContain('USD 25.50 de USD 25.00 &middot; 50 de 1.000 tokens en 2026-11.')
    expect(text).toContain('cortó por el gasto en dólares')
    expect(text).toContain('USD 25.50 de USD 25.00. 50 de 1.000 tokens en 2026-11.')
  })

  test('un corte por tokens lo dice, y los tokens van primero', async () => {
    const { html, text } = await avisar({ control: 'tokens', tripped: true, tokens: 1200 })

    expect(html).toContain('cortó por el volumen de tokens')
    expect(html).toContain('1.200 de 1.000 tokens &middot; USD 25.50 de USD 25.00 en 2026-11.')
    expect(text).toContain('1.200 de 1.000 tokens. USD 25.50 de USD 25.00 en 2026-11.')
  })

  test('el aviso previo aclara de qué techo es el porcentaje', async () => {
    const enDolares = await avisar({ control: 'usd', percent: '85.0', estimatedCostUsd: 21.25 })
    const enTokens = await avisar({ control: 'tokens', percent: '85.0', tokens: 850 })

    expect(enDolares.html).toContain('va por el 85.0% del techo en dólares')
    expect(enDolares.html).toContain('USD 21.25 de USD 25.00 &middot; 50 de 1.000 tokens')
    expect(enTokens.html).toContain('va por el 85.0% del techo de tokens')
    expect(enTokens.html).toContain('850 de 1.000 tokens &middot; USD 25.50 de USD 25.00')
  })

  test('un techo sin límite no se muestra como cero', async () => {
    const sinTechoEnDolares = await avisar({ control: 'tokens', usdBudget: 0 })
    const sinTechoDeTokens = await avisar({ control: 'usd', budget: 0 })

    expect(sinTechoEnDolares.html).toContain(
      '50 de 1.000 tokens &middot; USD 25.50 gastados en 2026-11.',
    )
    expect(sinTechoEnDolares.text).not.toContain('de USD 0.00')
    expect(sinTechoDeTokens.html).toContain('USD 25.50 de USD 25.00 &middot; 50 tokens en 2026-11.')
    expect(sinTechoDeTokens.text).not.toContain('de 0 tokens')
  })

  test('sin el dato del techo en dólares, no inventa uno', async () => {
    const { html } = await avisar({ control: 'tokens', usdBudget: undefined })

    expect(html).toContain('USD 25.50 gastados')
  })
})
describe('aviso de integridad contable de IA', () => {
  test('explica los asientos recuperados, las filas pendientes y la proyección global', async () => {
    const resultado = await notifyAccountingDrift({
      period: '2026-12',
      cost: {
        ledger: 4.25,
        tenantUsage: 4.25,
        platformUsage: 4.25,
      },
      findings: [],
      ledgerRepaired: 3,
      ledgerMissing: 2,
      platformProjectionRepaired: true,
      autoRepairEnabled: true,
    })

    const { html, text, subject } = sendEmail.mock.calls.at(-1)[0]

    expect(resultado.sent).toBe(true)
    expect(subject).toContain('2026-12')
    expect(html).toContain('Se recuperaron 3 asiento(s)')
    expect(html).toContain('Al libro todavía le faltan 2 fila(s)')
    expect(html).toContain('la proyección global se reconstruyó en esta pasada')
    expect(html).toContain('No modifica automáticamente los cupos individuales')
    expect(html).not.toContain('NO se corrigió nada de forma automática')
    expect(text).toContain('Asientos recuperados desde AiProviderCall: 3')
    expect(text).toContain('Proyeccion global reconstruida: si')
  })

  test('si no hubo backfill, no afirma que se reparó el libro', async () => {
    await notifyAccountingDrift({
      period: '2026-12',
      cost: { ledger: 1, tenantUsage: 1, platformUsage: 1 },
      findings: [],
      ledgerRepaired: 0,
      ledgerMissing: 1,
      platformProjectionRepaired: false,
      autoRepairEnabled: true,
    })

    const { html, text } = sendEmail.mock.calls.at(-1)[0]

    expect(html).toContain('Al libro todavía le faltan 1 fila(s)')
    expect(html).not.toContain('Se recuperaron')
    expect(text).toContain('Proyeccion global reconstruida: no')
  })

  test('con la reposición apagada, dice que no se corrigió nada y cómo reponer sin duplicar', async () => {
    await notifyAccountingDrift({
      period: '2026-12',
      cost: { ledger: 1, tenantUsage: 1, platformUsage: 1 },
      findings: [],
      ledgerMissing: 2,
    })

    const { html, text } = sendEmail.mock.calls.at(-1)[0]

    expect(html).toContain('Al libro le faltan 2 fila(s)')
    expect(html).toContain('NO se corrigió nada de forma automática')
    expect(html).toContain('reponer una que ya estaba')
    expect(html).toContain('backfillLedgerFromProviderCalls({ period, apply: true })')
    expect(html).toContain('una vez por problema')
    expect(html).not.toContain('reconstruir la')
    expect(text).toContain('No se corrigio nada automaticamente')
    expect(text).not.toContain('Proyeccion global reconstruida')
  })
})

describe('aviso de comercios sin el cobro de su suscripción', () => {
  const comercios = [
    { slug: 'kiosco', plan: 'starter', chargeFromAnotherSubscription: false },
    { slug: 'libreria', plan: 'pro', chargeFromAnotherSubscription: true },
  ]

  test('dice cuál nunca tuvo un cobro y cuál cambió de plan sin el cobro nuevo', async () => {
    const resultado = await notifyMissingSubscriptionCharges(comercios)
    const { to, subject, html, text } = sendEmail.mock.calls.at(-1)[0]

    expect(resultado).toMatchObject({ sent: true, delivered: 1 })
    expect(to).toBe('dueno@henko.test')
    expect(subject).toBe('[Henkart] 2 comercio(s) sin el cobro de su suscripción')
    expect(html).toContain('<strong>kiosco</strong> (starter)')
    expect(html).toContain('nunca se registró un cobro')
    expect(html).toContain('falta el cobro del plan nuevo')
    expect(text).toContain('libreria (pro): cambió de plan')
    expect(text).toContain('una sola vez por suscripcion')
  })

  test('sin destinatarios no lo da por avisado', async () => {
    delete process.env.PLATFORM_OWNER_EMAILS

    expect(await notifyMissingSubscriptionCharges(comercios)).toMatchObject({ sent: false })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  test('si el correo no sale no lo da por avisado', async () => {
    sendEmail.mockResolvedValueOnce({ success: false })

    expect(await notifyMissingSubscriptionCharges(comercios)).toMatchObject({ sent: false })
  })
})
