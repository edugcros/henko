// 📁 src/services/ai/aiBudgetNotifier.js
//
// Saca el aviso de presupuesto del log.
//
// El aviso anticipado que existe hoy termina en una línea de log de Render. Eso
// vale exactamente lo que valga el hábito de alguien de abrir esa pantalla — y
// el disyuntor, cuando corta, corta la IA para TODOS los comercios que comparten
// la key. Un aviso que puede no llegarle a nadie no es un aviso.
//
// A QUIÉN LE LLEGA
//
// A PLATFORM_OWNER_EMAILS, que ya es la definición de "dueño de la plataforma"
// en este sistema (ver middlewares/platformOwnerMiddleware.js). No se inventa
// una lista nueva: si esa variable decide quién puede VER el reporte financiero
// cruzado, es la misma gente que tiene que enterarse de que se está por acabar
// el presupuesto.
//
// POR QUÉ NO SE MANDA MAIL EN TODOS LOS ESCALONES
//
// El 50% a mitad de mes es normal. Un mail mensual que dice algo normal enseña
// a ignorar los mails de este remitente, y el que importa llega el día que ya
// no se lee. El log tiene los dos escalones porque una línea de log es gratis;
// el mail sale desde el 80%, y cuando el disyuntor efectivamente corta.

import logger from '../../../config/logger.js'
import { sendEmail } from '../emailService.js'

/** Desde qué escalón el aviso deja de ser informativo y pasa a ser un mail. */
export const EMAIL_THRESHOLD = 80

const clean = value => String(value || '').trim()

const getRecipients = () =>
  clean(process.env.PLATFORM_OWNER_EMAILS)
    .split(',')
    .map(email => email.trim())
    .filter(Boolean)

const money = value => `USD ${Number(value || 0).toFixed(2)}`

/**
 * Para el aviso de descuadre, donde dos decimales mienten.
 *
 * La diferencia que motiva ese correo puede ser de medio centavo —medido en
 * producción: 0.004943— y con `money` se imprime "USD 0.00": un correo que
 * afirma que no cuadra y muestra cero. Con cuatro decimales se lee la
 * magnitud real, que es justo lo que hay que decidir: si es plata o es ruido.
 */
const moneyPreciso = value => `USD ${Number(value || 0).toFixed(4)}`

const formatNumber = value => Number(value || 0).toLocaleString('es-AR')

const renderSpendRows = topSpend => {
  if (!topSpend?.length) return '<p>Sin desglose disponible.</p>'

  const rows = topSpend
    .map(
      row => `<tr>
        <td style="padding:6px 12px 6px 0">${row.metric}</td>
        <td style="padding:6px 12px 6px 0;text-align:right">${money(row.costUsd)}</td>
        <td style="padding:6px 0;text-align:right">${formatNumber(row.tokens)} tokens</td>
      </tr>`,
    )
    .join('')

  return `<table style="border-collapse:collapse;font-size:14px">${rows}</table>`
}

/**
 * Los dos controles, primero el que motivó el aviso.
 *
 * Mostrar solo tokens daba un corte por dólares que decía "50 de 1.000 tokens": parecía
 * que sobraba margen, y el número que cortó no figuraba. Un techo en cero es sin límite
 * (UNLIMITED), así que ahí se muestra lo consumido y nada más.
 */
const describeConsumption = ({ control, tokens, budget, estimatedCostUsd, usdBudget }) => {
  const volumen =
    budget > 0
      ? `${formatNumber(tokens)} de ${formatNumber(budget)} tokens`
      : `${formatNumber(tokens)} tokens`
  const plata =
    usdBudget > 0
      ? `${money(estimatedCostUsd)} de ${money(usdBudget)}`
      : `${money(estimatedCostUsd)} gastados`

  return control === 'usd' ? [plata, volumen] : [volumen, plata]
}

/**
 * Avisa al dueño de la plataforma. Nunca lanza.
 *
 * Se espera su resultado en vez de dispararlo y seguir: pasa como mucho dos
 * veces por mes, y si el proceso se apaga —el plan free de Render apaga el
 * servicio por inactividad— un envío no esperado se pierde justo cuando más
 * importaba.
 *
 * `control` dice cuál de los dos techos motivó el aviso: 'usd' o 'tokens'.
 */
export const notifyBudgetPressure = async ({
  period,
  control,
  percent,
  tokens,
  budget,
  usdBudget = 0,
  estimatedCostUsd,
  topSpend = [],
  tripped = false,
}) => {
  try {
    const recipients = getRecipients()

    if (!recipients.length) {
      // No es un error de este módulo: es una configuración que falta, y en
      // silencio se parecería demasiado a "ya te avisé".
      logger.warn('[AI BUDGET] Hay un aviso para enviar y PLATFORM_OWNER_EMAILS está vacío', {
        period,
        percent,
      })
      return { sent: false, reason: 'no_recipients' }
    }

    const subject = tripped
      ? `[Henkart] Se cortó la IA: presupuesto agotado (${period})`
      : `[Henkart] Presupuesto de IA al ${percent}% (${period})`

    const headline = tripped
      ? `El disyuntor cortó por ${control === 'usd' ? 'el gasto en dólares' : 'el volumen de tokens'}. La IA está detenida para todos los comercios que usan la key de la plataforma.`
      : `El consumo del mes va por el ${percent}% del techo ${control === 'usd' ? 'en dólares' : 'de tokens'}.`

    const consumo = describeConsumption({ control, tokens, budget, estimatedCostUsd, usdBudget })

    const html = `
      <div style="font-family:system-ui,sans-serif;color:#111;max-width:560px">
        <p style="font-size:16px"><strong>${headline}</strong></p>
        <p style="font-size:14px">
          ${consumo.join(' &middot; ')} en ${period}.
        </p>
        <p style="font-size:14px;margin-bottom:4px"><strong>Qué lo está consumiendo</strong></p>
        ${renderSpendRows(topSpend)}
        <p style="font-size:13px;color:#555;margin-top:20px">
          El freno se calcula solo: lo comprometido por planes más un margen. En
          el panel, en Plataforma &rarr; Gasto de IA, se puede poner un máximo más
          bajo o quitarlo, y ahí está el detalle completo. Por encima del cálculo
          automático, el freno solo sube cambiando AI_BRAKE_MARGIN en Render, y el
          servicio necesita reiniciarse para tomarlo.
          AI_PLATFORM_MONTHLY_TOKEN_BUDGET y AI_PLATFORM_MONTHLY_USD_BUDGET son
          solo el respaldo para cuando esa suma no se pudo hacer.
        </p>
      </div>`

    const text = [
      headline,
      `${consumo.join('. ')} en ${period}.`,
      ...topSpend.map(row => `- ${row.metric}: ${money(row.costUsd)}`),
    ].join('\n')

    // Un envío por destinatario: sendEmail valida UN destinatario y descarta el
    // valor entero si no es válido, así que una dirección mal escrita en la
    // lista no puede dejar sin aviso a los demás.
    const results = await Promise.all(
      recipients.map(to =>
        sendEmail({ to, subject, html, text }).catch(error => ({
          success: false,
          error: error.message,
        })),
      ),
    )

    const delivered = results.filter(result => result?.success).length

    if (!delivered) {
      logger.error('[AI BUDGET] No se pudo avisar a nadie del presupuesto', {
        period,
        percent,
        intentos: recipients.length,
      })
    }

    return { sent: delivered > 0, delivered, attempted: recipients.length }
  } catch (error) {
    // El aviso es sobre un consumo que ya se registró: su fallo no puede
    // voltear la operación que lo disparó.
    logger.error('[AI BUDGET] Falló el envío del aviso de presupuesto', {
      period,
      error: error.message,
    })
    return { sent: false, reason: 'error' }
  }
}

/**
 * Avisa que la contabilidad no cuadra. Nunca lanza.
 *
 * Va por el mismo canal que el aviso de presupuesto y a la misma gente: si
 * PLATFORM_OWNER_EMAILS es quien decide el techo de gasto, es quien tiene que
 * enterarse de que los números no cierran.
 *
 * SIEMPRE manda mail, sin escalones. El aviso de presupuesto tiene umbral
 * porque un 50% a mitad de mes es normal y un mail que dice algo normal enseña
 * a ignorar al remitente. Acá no hay nada normal: una diferencia significa que
 * alguien pagó algo que no se le cobró, o al revés.
 */
export const notifyAccountingDrift = async audit => {
  try {
    const recipients = getRecipients()

    if (!recipients.length) {
      logger.warn(
        '[AI ACCOUNTING] Hay una diferencia para avisar y PLATFORM_OWNER_EMAILS está vacío',
        {
          period: audit?.period,
        },
      )
      return { sent: false, reason: 'no_recipients' }
    }

    const {
      period,
      cost = {},
      findings = [],
      ledgerMissing = 0,
      ledgerRepaired = 0,
      platformProjectionRepaired = false,
      autoRepairEnabled = false,
    } = audit || {}

    // La fila del libro sin BYOK y la del BYOK solo aparecen cuando hay algo
    // que mostrar. Sin esto el correo ponía un total del libro al lado del
    // contador de plataforma como si fueran comparables, y no lo son: el
    // contador no incluye lo que un comercio le paga a su propio proveedor.
    const filas = [
      ['Libro (ledger)', cost.ledger],
      ...(cost.byok
        ? [
            ['  del cual, key propia del comercio', cost.byok],
            ['  libro sin key propia (base del contador)', cost.ledgerSinByok],
          ]
        : []),
      ['Suma de los comercios', cost.tenantUsage],
      ['Contador de plataforma', cost.platformUsage],
    ]
      .map(
        ([etiqueta, valor]) => `<tr>
          <td style="padding:6px 12px 6px 0">${etiqueta}</td>
          <td style="padding:6px 0;text-align:right"><strong>${moneyPreciso(valor)}</strong></td>
        </tr>`,
      )
      .join('')

    const diferencias = findings
      .map(
        f =>
          `<li>${f.between[0]} vs ${f.between[1]}: <strong>${moneyPreciso(f.difference)}</strong></li>`,
      )
      .join('')

    const subject = `[Henkart] Auditoría de integridad contable de IA (${period})`

    const html = `
      <div style="font-family:system-ui,sans-serif;color:#111;max-width:560px">
        <p style="font-size:16px"><strong>La auditoría de IA detectó un problema de integridad contable en ${period}.</strong></p>
        <table style="border-collapse:collapse;font-size:14px;margin:12px 0">${filas}</table>
        <p style="font-size:14px;margin-bottom:4px"><strong>Diferencias</strong></p>
        <ul style="font-size:14px;margin-top:4px">${diferencias}</ul>
        ${
          ledgerRepaired > 0
            ? `<p style="font-size:14px;background:#eef7ee;border-left:3px solid #2e7d32;padding:10px 14px">
              <strong>Se recuperaron ${ledgerRepaired} asiento(s)</strong> de llamadas durables
              del proveedor y se volvió a ejecutar la auditoría sobre el libro actualizado.
            </p>`
            : ''
        }
        ${
          ledgerMissing
            ? autoRepairEnabled
              ? `<p style="font-size:14px;background:#fdf0e6;border-left:3px solid #a03e12;padding:10px 14px">
              <strong>Al libro todavía le faltan ${ledgerMissing} fila(s).</strong> Siguen existiendo
              llamadas al proveedor sin asiento contable. La recuperación automática no pudo
              completarlas; requieren revisión.
            </p>`
              : `<p style="font-size:14px;background:#fdf0e6;border-left:3px solid #a03e12;padding:10px 14px">
              <strong>Al libro le faltan ${ledgerMissing} fila(s).</strong> Están en las llamadas al
              proveedor pero no llegaron al libro. Antes de reponerlas, revisar que no estén con
              otra clave (<code>:attempt:</code>, <code>:refund</code>): reponer una que ya estaba
              duplica el gasto. Se reponen con
              <code>backfillLedgerFromProviderCalls({ period, apply: true })</code>.
            </p>`
            : ''
        }
        <p style="font-size:13px;color:#555;margin-top:20px">
          ${
            autoRepairEnabled
              ? `La auditoría puede recuperar consumos respaldados por AiProviderCall y reconstruir la
          proyección global del disyuntor cuando el libro queda completo
          ${platformProjectionRepaired ? '(la proyección global se reconstruyó en esta pasada).' : '.'}`
              : `NO se corrigió nada de forma automática: la reposición está apagada
          (AI_ACCOUNTING_AUTO_BACKFILL_ENABLED).`
          }
          No modifica automáticamente los cupos individuales: esos contadores también incluyen
          reservas y devoluciones. El detalle está en el panel, en Plataforma &rarr; Gasto de IA.
        </p>
        <p style="font-size:13px;color:#555">
          Este aviso sale una vez por problema: no se repite mientras siga igual. Si se resuelve
          y vuelve, llega otro.
        </p>
      </div>`

    const text = [
      `La auditoría de IA detectó un problema de integridad contable en ${period}.`,
      `Libro: ${moneyPreciso(cost.ledger)}`,
      `Comercios: ${moneyPreciso(cost.tenantUsage)}`,
      `Plataforma: ${moneyPreciso(cost.platformUsage)}`,
      ...findings.map(f => `${f.between[0]} vs ${f.between[1]}: ${moneyPreciso(f.difference)}`),
      ...(ledgerRepaired
        ? [`Asientos recuperados desde AiProviderCall: ${ledgerRepaired}.`]
        : []),
      ...(ledgerMissing
        ? [
            autoRepairEnabled
              ? `Al libro le faltan ${ledgerMissing} fila(s) que siguen sin poder recuperarse.`
              : `Al libro le faltan ${ledgerMissing} fila(s) que si estan en las llamadas al proveedor. Revisar que no esten con otra clave antes de reponerlas con backfillLedgerFromProviderCalls({ period, apply: true }).`,
          ]
        : []),
      autoRepairEnabled
        ? `Proyeccion global reconstruida: ${platformProjectionRepaired ? 'si' : 'no'}.`
        : 'No se corrigio nada automaticamente: la reposicion esta apagada.',
      'Los cupos individuales no se modifican automaticamente porque tambien incluyen reservas y devoluciones.',
      'Este aviso sale una vez por problema: no se repite mientras siga igual.',
    ].join('\n')

    const results = await Promise.all(
      recipients.map(to =>
        sendEmail({ to, subject, html, text }).catch(error => ({
          success: false,
          error: error.message,
        })),
      ),
    )

    const delivered = results.filter(result => result?.success).length

    if (!delivered) {
      logger.error('[AI ACCOUNTING] No se pudo avisar a nadie de la diferencia', {
        period,
        intentos: recipients.length,
      })
    }

    return { sent: delivered > 0, delivered, attempted: recipients.length }
  } catch (error) {
    // El aviso es sobre una diferencia que ya existe: su fallo no puede
    // voltear la auditoría que lo disparó.
    logger.error('[AI ACCOUNTING] Falló el envío del aviso de diferencia', {
      period: audit?.period,
      error: error.message,
    })
    return { sent: false, reason: 'error' }
  }
}

export default { notifyBudgetPressure, notifyAccountingDrift, EMAIL_THRESHOLD }

/**
 * Avisa que el estado de una suscripción no coincide con Mercado Pago.
 *
 * VIVE EN ESTE ARCHIVO AUNQUE EL NOMBRE DIGA "aiBudget"
 *
 * Lo que este módulo hace es avisarle al dueño de la plataforma, y esa lista
 * —PLATFORM_OWNER_EMAILS— es la misma. Un archivo nuevo para dos funciones que
 * comparten destinatarios, formato y criterio sería duplicar el canal. El
 * nombre le quedó chico; el contenido es coherente.
 *
 * SIEMPRE manda mail. Una diferencia acá significa que un comercio está usando
 * la plataforma sin pagar, o pagando sin poder usarla. Nada de eso es normal.
 */
export const notifySubscriptionDrift = async audit => {
  try {
    const recipients = getRecipients()

    if (!recipients.length) {
      logger.warn(
        '[SUSCRIPCIONES] Hay una diferencia para avisar y PLATFORM_OWNER_EMAILS está vacío',
      )
      return { sent: false, reason: 'no_recipients' }
    }

    const { findings = [], checked = 0 } = audit || {}

    const filas = findings
      .map(
        f => `<tr>
          <td style="padding:6px 12px 6px 0"><strong>${f.slug}</strong></td>
          <td style="padding:6px 12px 6px 0">Henkart: ${f.stored?.subscriptionStatus} (${f.stored?.plan})</td>
          <td style="padding:6px 0">Mercado Pago: ${f.provider?.mapped}</td>
        </tr>`,
      )
      .join('')

    const subject = `[Henkart] ${findings.length} suscripción(es) no coinciden con Mercado Pago`

    const html = `
      <div style="font-family:system-ui,sans-serif;color:#111;max-width:620px">
        <p style="font-size:16px"><strong>El estado guardado de ${findings.length} suscripción(es) no coincide con el proveedor.</strong></p>
        <table style="border-collapse:collapse;font-size:14px;margin:12px 0">${filas}</table>
        <p style="font-size:13px;color:#555;margin-top:20px">
          Se consultaron ${checked} suscripción(es). NO se corrigió nada de forma
          automática: un estado equivocado puede dejar sin plataforma a un
          comercio que paga, así que la correcci&oacute;n se decide a mano.
          El detalle est&aacute; en el panel, en Plataforma &rarr; Suscripciones.
        </p>
      </div>`

    const text = [
      `${findings.length} suscripcion(es) no coinciden con Mercado Pago.`,
      ...findings.map(
        f =>
          `${f.slug}: Henkart dice ${f.stored?.subscriptionStatus}, Mercado Pago dice ${f.provider?.mapped}`,
      ),
      'No se corrigio nada automaticamente.',
    ].join('\n')

    const results = await Promise.all(
      recipients.map(to =>
        sendEmail({ to, subject, html, text }).catch(error => ({
          success: false,
          error: error.message,
        })),
      ),
    )

    const delivered = results.filter(result => result?.success).length

    if (!delivered) {
      logger.error('[SUSCRIPCIONES] No se pudo avisar a nadie de la diferencia', {
        intentos: recipients.length,
      })
    }

    return { sent: delivered > 0, delivered, attempted: recipients.length }
  } catch (error) {
    logger.error('[SUSCRIPCIONES] Falló el envío del aviso de diferencia', {
      error: error.message,
    })
    return { sent: false, reason: 'error' }
  }
}

/**
 * Avisa de los comercios activos que siguen sin el cobro de su suscripción.
 *
 * Lo decide notifyChargesStillMissing (subscriptionPaymentService): pasado un día del
 * alta y una sola vez por suscripción. Acá solo se arma y se manda el correo.
 *
 * @param {Array<{slug: string, plan: string, chargeFromAnotherSubscription: boolean}>} tenants
 */
export const notifyMissingSubscriptionCharges = async (tenants = []) => {
  try {
    const recipients = getRecipients()

    if (!recipients.length) {
      logger.warn(
        '[SUSCRIPCIONES] Hay cobros que faltan para avisar y PLATFORM_OWNER_EMAILS está vacío',
      )
      return { sent: false, reason: 'no_recipients' }
    }

    const describir = t =>
      t.chargeFromAnotherSubscription
        ? 'cambió de plan y falta el cobro del plan nuevo: el margen y su cupo de IA siguen con el del plan anterior'
        : 'nunca se registró un cobro: usa la plataforma con la parte de la prueba del cupo de IA'

    const filas = tenants
      .map(
        t => `<tr>
          <td style="padding:6px 12px 6px 0"><strong>${t.slug}</strong> (${t.plan})</td>
          <td style="padding:6px 0">${describir(t)}</td>
        </tr>`,
      )
      .join('')

    const subject = `[Henkart] ${tenants.length} comercio(s) sin el cobro de su suscripción`

    const html = `
      <div style="font-family:system-ui,sans-serif;color:#111;max-width:640px">
        <p style="font-size:16px"><strong>${tenants.length} comercio(s) activo(s) siguen sin el cobro de su suscripción después de un día.</strong></p>
        <table style="border-collapse:collapse;font-size:14px;margin:12px 0">${filas}</table>
        <p style="font-size:13px;color:#555;margin-top:20px">
          La auditor&iacute;a lo busc&oacute; en Mercado Pago en cada pasada y no lo
          encontr&oacute;. Mir&aacute; la suscripci&oacute;n en Mercado Pago: si el cobro
          se rechaz&oacute;, el comercio est&aacute; usando Henkart sin pagar; si se
          aprob&oacute;, el aviso se perdi&oacute; y hay que registrarlo.
        </p>
        <p style="font-size:13px;color:#555">
          Este correo sale una sola vez por suscripci&oacute;n. El estado de cada pasada
          sigue en los logs de Render.
        </p>
      </div>`

    const text = [
      `${tenants.length} comercio(s) activo(s) siguen sin el cobro de su suscripcion despues de un dia.`,
      ...tenants.map(t => `${t.slug} (${t.plan}): ${describir(t)}`),
      'Mira la suscripcion en Mercado Pago: si el cobro se rechazo, el comercio usa Henkart sin pagar.',
      'Este correo sale una sola vez por suscripcion.',
    ].join('\n')

    const results = await Promise.all(
      recipients.map(to =>
        sendEmail({ to, subject, html, text }).catch(error => ({
          success: false,
          error: error.message,
        })),
      ),
    )

    const delivered = results.filter(result => result?.success).length

    if (!delivered) {
      logger.error('[SUSCRIPCIONES] No se pudo avisar a nadie de los cobros que faltan', {
        intentos: recipients.length,
      })
    }

    return { sent: delivered > 0, delivered, attempted: recipients.length }
  } catch (error) {
    logger.error('[SUSCRIPCIONES] Falló el envío del aviso de cobros que faltan', {
      error: error.message,
    })
    return { sent: false, reason: 'error' }
  }
}

/**
 * Aviso de huecos en la cadena del historial de precios.
 *
 * Los de cabeza llevan la fila perdida entera, porque se puede reconstruir:
 * sus dos extremos son el último precio registrado y el precio de hoy. Los de
 * cadena rota no, y no hay forma de recuperarlos — el precio intermedio no
 * quedó en ningún lado. Por eso el correo los distingue: uno se puede reponer
 * a mano y el otro solo se puede saber que pasó.
 */
export const notifyPriceHistoryGaps = async audit => {
  try {
    const recipients = getRecipients()

    if (!recipients.length) {
      logger.warn('[PRICE HISTORY] Hay huecos para avisar y PLATFORM_OWNER_EMAILS está vacío')
      return { sent: false, reason: 'no_recipients' }
    }

    const { gaps = [], chains = 0, rows = 0 } = audit || {}

    const describir = gap =>
      gap.kind === 'head-mismatch'
        ? `falta el último cambio: de $${gap.lost?.previousPrice} a $${gap.lost?.newPrice}`
        : `la cadena se corta: la fila dice que venía de $${gap.actualPrevious} y la anterior terminó en $${gap.expectedPrevious}`

    const filas = gaps
      .slice(0, 30)
      .map(
        gap => `<tr>
          <td style="padding:6px 12px 6px 0"><strong>${gap.title || gap.productId}</strong></td>
          <td style="padding:6px 12px 6px 0">${gap.variantId || 'precio del producto'}</td>
          <td style="padding:6px 0">${describir(gap)}</td>
        </tr>`,
      )
      .join('')

    const reconstruibles = gaps.filter(gap => gap.kind === 'head-mismatch').length

    const subject = `[Henkart] ${gaps.length} cambio(s) de precio sin registro en el historial`

    const html = `
      <div style="font-family:system-ui,sans-serif;color:#111;max-width:680px">
        <p style="font-size:16px"><strong>El historial de precios tiene ${gaps.length} hueco(s).</strong></p>
        <table style="border-collapse:collapse;font-size:14px;margin:12px 0">${filas}</table>
        ${gaps.length > 30 ? `<p style="font-size:13px;color:#555">y ${gaps.length - 30} m&aacute;s.</p>` : ''}
        <p style="font-size:13px;color:#555;margin-top:20px">
          Se revisaron ${chains} cadena(s) y ${rows} fila(s). De los huecos,
          ${reconstruibles} son del &uacute;ltimo cambio y se pueden reponer a
          mano: sus dos extremos son el &uacute;ltimo precio registrado y el
          precio actual. El resto son cortes en el medio de la cadena y el
          precio intermedio no qued&oacute; en ninguna parte.
        </p>
        <p style="font-size:13px;color:#555">
          NO se repuso nada autom&aacute;ticamente: una fila reconstruida
          llevar&iacute;a una fecha inventada y un autor que no existi&oacute;,
          y el historial es justamente contra lo que despu&eacute;s se mide si
          una recomendaci&oacute;n de precio sirvi&oacute;.
        </p>
      </div>`

    const text = [
      `${gaps.length} hueco(s) en el historial de precios.`,
      ...gaps.slice(0, 30).map(gap => `${gap.title || gap.productId}: ${describir(gap)}`),
      `${reconstruibles} son del ultimo cambio y se pueden reponer a mano.`,
      'No se repuso nada automaticamente.',
    ].join('\n')

    const results = await Promise.all(
      recipients.map(to =>
        sendEmail({ to, subject, html, text }).catch(error => ({
          success: false,
          error: error.message,
        })),
      ),
    )

    const delivered = results.filter(result => result?.success).length

    if (!delivered) {
      logger.error('[PRICE HISTORY] No se pudo avisar a nadie de los huecos', {
        intentos: recipients.length,
      })
    }

    return { sent: delivered > 0, delivered, attempted: recipients.length }
  } catch (error) {
    logger.error('[PRICE HISTORY] Falló el envío del aviso de huecos', {
      error: error.message,
    })
    return { sent: false, reason: 'error' }
  }
}

/**
 * Aviso de órdenes que no cierran contra Mercado Pago.
 *
 * Se agrupa por tipo y no por orden: veinte órdenes con la misma devolución
 * parcial sin registrar son un problema, no veinte. El detalle por orden va
 * igual, pero debajo del recuento.
 */
export const notifyOrderReconciliation = async audit => {
  try {
    // `money` de arriba formatea en USD, que es la moneda del gasto de IA.
    // Las órdenes son en pesos: reusarlo etiquetaría pesos como dólares.
    const pesos = centavos =>
      `$${(Number(centavos || 0) / 100).toLocaleString('es-AR', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`

    const recipients = getRecipients()

    if (!recipients.length) {
      logger.warn('[ORDENES] Hay diferencias para avisar y PLATFORM_OWNER_EMAILS está vacío')
      return { sent: false, reason: 'no_recipients' }
    }

    const { findings = [], checked = 0, checkedAgainstProvider = 0 } = audit || {}

    const TITULOS = {
      'products-vs-original': 'las líneas no suman el importe original',
      'discount-out-of-range': 'el descuento no entra en el importe',
      'amount-mismatch': 'el cobrado no es original menos descuento',
      'approved-without-provider-id': 'aprobada sin id de pago del proveedor',
      'approved-without-paid-at': 'aprobada sin fecha de cobro',
      'fee-out-of-range': 'la comisión no entra en el cobrado',
      'net-out-of-range': 'el neto no entra en el cobrado',
      'net-plus-fee-exceeds-amount': 'neto más comisión supera el cobrado',
      'provider-status-mismatch': 'el estado no coincide con Mercado Pago',
      'provider-amount-mismatch': 'el importe no coincide con Mercado Pago',
      'provider-net-mismatch': 'el neto no coincide con Mercado Pago',
      'provider-refund-unrecorded': 'DEVOLUCIÓN en Mercado Pago sin registrar acá',
      'provider-refund-exceeds-payment': 'el proveedor devolvió más de lo cobrado',
      'refunded-without-provider-refund': 'devuelta acá pero no en Mercado Pago',
      'refunded-without-stock-restore': 'devuelta sin devolver el stock al catálogo',
    }

    const porTipo = findings.reduce((acc, f) => {
      acc[f.kind] = (acc[f.kind] || 0) + 1
      return acc
    }, {})

    const resumen = Object.entries(porTipo)
      .sort((a, b) => b[1] - a[1])
      .map(
        ([kind, n]) => `<tr>
          <td style="padding:6px 12px 6px 0"><strong>${n}</strong></td>
          <td style="padding:6px 0">${TITULOS[kind] || kind}</td>
        </tr>`,
      )
      .join('')

    const detalle = findings
      .slice(0, 25)
      .map(
        f => `<tr>
          <td style="padding:4px 12px 4px 0">${f.orderNumber || f.orderId}</td>
          <td style="padding:4px 12px 4px 0">${pesos(f.amountCents)}</td>
          <td style="padding:4px 0">${TITULOS[f.kind] || f.kind}</td>
        </tr>`,
      )
      .join('')

    const subject = `[Henkart] ${findings.length} diferencia(s) entre órdenes y Mercado Pago`

    const html = `
      <div style="font-family:system-ui,sans-serif;color:#111;max-width:680px">
        <p style="font-size:16px"><strong>${findings.length} diferencia(s) en ${checked} orden(es) revisada(s).</strong></p>
        <table style="border-collapse:collapse;font-size:14px;margin:12px 0">${resumen}</table>
        <p style="font-size:14px;margin-top:18px"><strong>Detalle</strong></p>
        <table style="border-collapse:collapse;font-size:13px;margin:6px 0">${detalle}</table>
        ${findings.length > 25 ? `<p style="font-size:13px;color:#555">y ${findings.length - 25} m&aacute;s.</p>` : ''}
        <p style="font-size:13px;color:#555;margin-top:20px">
          Se le pregunt&oacute; a Mercado Pago por ${checkedAgainstProvider} pago(s).
          NO se corrigi&oacute; nada: un estado de pago escrito autom&aacute;ticamente
          puede despachar una orden que se devolvi&oacute;, o retener una que se
          cobr&oacute; bien.
        </p>
      </div>`

    const text = [
      `${findings.length} diferencia(s) en ${checked} orden(es).`,
      ...Object.entries(porTipo).map(([kind, n]) => `${n}: ${TITULOS[kind] || kind}`),
      'No se corrigio nada automaticamente.',
    ].join('\n')

    const results = await Promise.all(
      recipients.map(to =>
        sendEmail({ to, subject, html, text }).catch(error => ({
          success: false,
          error: error.message,
        })),
      ),
    )

    const delivered = results.filter(result => result?.success).length

    if (!delivered) {
      logger.error('[ORDENES] No se pudo avisar a nadie de las diferencias', {
        intentos: recipients.length,
      })
    }

    return { sent: delivered > 0, delivered, attempted: recipients.length }
  } catch (error) {
    logger.error('[ORDENES] Falló el envío del aviso de diferencias', {
      error: error.message,
    })
    return { sent: false, reason: 'error' }
  }
}

const escaparHtml = valor =>
  String(valor ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/**
 * Aviso de pagos de Mercado Pago que no se pudieron aplicar.
 *
 * Cada fila es un aviso de pago que agotó sus reintentos o que una regla de negocio
 * rechazó. Lo que hay que hacer con cada uno es mirarlo en Mercado Pago: si el pago quedó
 * aprobado, la orden del comercio puede seguir como no pagada.
 */
export const notifyDeadPaymentEvents = async (eventos = [], comercios = []) => {
  try {
    const recipients = getRecipients()

    if (!recipients.length) {
      logger.warn('[MP WEBHOOK INBOX] Hay pagos sin aplicar y PLATFORM_OWNER_EMAILS está vacío', {
        eventos: eventos.length,
      })
      return { sent: false, reason: 'no_recipients' }
    }

    const nombreDe = new Map(comercios.map(t => [String(t._id), t.slug || t.name]))
    const fecha = valor =>
      valor
        ? new Date(valor).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })
        : '—'

    // Todos, sin recortar: cada evento de la lista queda marcado como avisado, así que uno que
    // no aparezca acá no aparece en ningún otro correo. El tope está en quien elige (200).
    const filas = eventos
      .map(
        e => `<tr>
          <td style="padding:4px 12px 4px 0">${escaparHtml(e.paymentId)}</td>
          <td style="padding:4px 12px 4px 0">${escaparHtml(nombreDe.get(String(e.tenantId)) || e.tenantId || '—')}</td>
          <td style="padding:4px 12px 4px 0">${escaparHtml(fecha(e.deadAt))}</td>
          <td style="padding:4px 12px 4px 0">${Number(e.attempts || 0)}</td>
          <td style="padding:4px 0">${escaparHtml(String(e.lastError || '').slice(0, 200))}</td>
        </tr>`,
      )
      .join('')

    const subject = `[Henkart] ${eventos.length} pago(s) de Mercado Pago sin aplicar`

    const html = `
      <div style="font-family:system-ui,sans-serif;color:#111;max-width:760px">
        <p style="font-size:16px"><strong>${eventos.length} aviso(s) de pago de Mercado Pago no se pudieron aplicar.</strong></p>
        <p style="font-size:14px">
          Detr&aacute;s de cada uno puede haber un comprador que pag&oacute; y una orden que sigue
          como no pagada. Busc&aacute; cada pago en Mercado Pago: si est&aacute; aprobado, revis&aacute;
          la orden del comercio.
        </p>
        <table style="border-collapse:collapse;font-size:13px;margin:12px 0">
          <tr>
            <th style="text-align:left;padding:4px 12px 4px 0">Pago</th>
            <th style="text-align:left;padding:4px 12px 4px 0">Comercio</th>
            <th style="text-align:left;padding:4px 12px 4px 0">Cu&aacute;ndo</th>
            <th style="text-align:left;padding:4px 12px 4px 0">Intentos</th>
            <th style="text-align:left;padding:4px 0">&Uacute;ltimo error</th>
          </tr>
          ${filas}
        </table>
      </div>`

    const text = [
      `${eventos.length} aviso(s) de pago de Mercado Pago no se pudieron aplicar.`,
      'Busca cada pago en Mercado Pago: si esta aprobado, revisa la orden del comercio.',
      ...eventos.map(
        e =>
          `${e.paymentId} | ${nombreDe.get(String(e.tenantId)) || e.tenantId || '-'} | ${String(e.lastError || '').slice(0, 200)}`,
      ),
    ].join('\n')

    const results = await Promise.all(
      recipients.map(to =>
        sendEmail({ to, subject, html, text }).catch(error => ({
          success: false,
          error: error.message,
        })),
      ),
    )

    const delivered = results.filter(result => result?.success).length

    if (!delivered) {
      logger.error('[MP WEBHOOK INBOX] No se pudo avisar a nadie de los pagos sin aplicar', {
        intentos: recipients.length,
      })
    }

    return { sent: delivered > 0, delivered, attempted: recipients.length }
  } catch (error) {
    logger.error('[MP WEBHOOK INBOX] Falló el envío del aviso de pagos sin aplicar', {
      error: error.message,
    })
    return { sent: false, reason: 'error' }
  }
}

/**
 * Aviso de tiendas que cobran con Mercado Pago sin la clave de webhooks.
 *
 * Lo tiene que arreglar cada tienda en su panel; el correo es para que la plataforma sepa a
 * quién avisarle y por qué es urgente.
 */
export const notifyTenantsWithoutWebhookSecret = async (tiendas = []) => {
  try {
    const recipients = getRecipients()

    if (!recipients.length) {
      logger.warn('[ORDENES] Tiendas sin clave de webhooks y PLATFORM_OWNER_EMAILS vacío', {
        tiendas: tiendas.length,
      })
      return { sent: false, reason: 'no_recipients' }
    }

    const modo = t => (t.integrations?.mercadopago?.mode === 'production' ? 'producción' : 'prueba')

    const filas = tiendas
      .map(
        t => `<tr>
          <td style="padding:4px 12px 4px 0"><strong>${escaparHtml(t.slug)}</strong></td>
          <td style="padding:4px 12px 4px 0">${escaparHtml(t.name)}</td>
          <td style="padding:4px 0">${modo(t)}</td>
        </tr>`,
      )
      .join('')

    const subject = `[Henkart] ${tiendas.length} tienda(s) cobran con Mercado Pago sin la clave de webhooks`

    const html = `
      <div style="font-family:system-ui,sans-serif;color:#111;max-width:680px">
        <p style="font-size:16px"><strong>${tiendas.length} tienda(s) tienen Mercado Pago activo y no cargaron la clave secreta de webhooks.</strong></p>
        <p style="font-size:14px">
          Sin esa clave se rechazan todos los avisos de Mercado Pago de la tienda. Las tarjetas
          aprobadas en el momento se registran igual, pero un pago en efectivo, uno en revisi&oacute;n,
          una devoluci&oacute;n o un contracargo no llegan: la orden queda pendiente.
        </p>
        <table style="border-collapse:collapse;font-size:14px;margin:12px 0">${filas}</table>
        <p style="font-size:14px">
          Cada tienda tiene que copiar la clave secreta de webhooks de su aplicaci&oacute;n de
          Mercado Pago y pegarla en su panel, en Pagos.
        </p>
        <p style="font-size:13px;color:#555">Este aviso se repite una vez por semana mientras siga faltando.</p>
      </div>`

    const text = [
      `${tiendas.length} tienda(s) tienen Mercado Pago activo sin la clave secreta de webhooks.`,
      'Sus pagos en efectivo, en revision, devoluciones y contracargos no se registran.',
      ...tiendas.map(t => `${t.slug} (${t.name || '-'}) - ${modo(t)}`),
      'Cada tienda tiene que pegar la clave en su panel, en Pagos.',
    ].join('\n')

    const results = await Promise.all(
      recipients.map(to =>
        sendEmail({ to, subject, html, text }).catch(error => ({
          success: false,
          error: error.message,
        })),
      ),
    )

    const delivered = results.filter(result => result?.success).length

    if (!delivered) {
      logger.error('[ORDENES] No se pudo avisar a nadie de las tiendas sin clave de webhooks', {
        intentos: recipients.length,
      })
    }

    return { sent: delivered > 0, delivered, attempted: recipients.length }
  } catch (error) {
    logger.error('[ORDENES] Falló el envío del aviso de tiendas sin clave de webhooks', {
      error: error.message,
    })
    return { sent: false, reason: 'error' }
  }
}
