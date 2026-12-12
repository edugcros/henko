// Precios de los planes — pantalla del dueño de la plataforma.
//
// Existe para que el precio se cambie en UN lugar y valga en todos. Antes vivía
// en cuatro archivos con tres copias del tipo de cambio: la pantalla de planes
// decía 40.000 ARS, la de "Mi suscripción" decía 26,14 USD para el mismo plan, el
// checkout decía "Pagar USD 26,14" y el cobro salía de un quinto número. Cambiar
// un precio significaba acordarse de los cuatro.
//
// Cada cambio pide un motivo y queda con autor y fecha, igual que el techo de
// gasto de IA. No es burocracia: dentro de tres meses, "¿por qué el starter pasó
// de 40.000 a 52.000?" se contesta con la fila o no se contesta.
//
// Cambiar el precio no le cambia la cuota a quien ya está suscripto. Eso es otra
// decisión, con su propio botón en cada plan: le avisa el aumento por mail a cada
// comercio, que lo paga desde su primera renovación a más de 15 días. A quien no se le
// pudo avisar no se le aumenta. Una baja de precio rige desde el próximo cobro.
//
// Fuera del menú a propósito, como las otras pantallas de plataforma: el gate
// real es server-side (requirePlatformOwner), y mostrarle a todos los admin un
// ítem que les va a dar 403 no ayuda a nadie.

import React, { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material'

import {
  applyPlanPriceToSubscribers,
  getPlanPrices,
  updatePlanPrice,
} from '../services/platformService.js'
import {
  PLAN_PRESENTATION,
  SELLABLE_PLANS,
  formatArs,
  isPlanContratable,
  MOTIVO_MINIMO,
  motivoCorto,
  motivoSuficiente,
} from '../constants/plans.js'
import { formatDate } from '@utils/dateFormat'

const DISPLAY_FONT = 'Montserrat, Roboto, ui-sans-serif, system-ui, sans-serif'
const GRADIENT = 'linear-gradient(100deg, #0b6bff 0%, #5b3dff 58%, #8a2cff 100%)'

const money = value => formatArs(value, { sinPrecio: 'Sin configurar' })

/** De dónde salió el número. Distinguir lo decidido de lo que quedó así. */
const SOURCE_LABEL = {
  panel: {
    text: 'Definido acá',
    color: 'primary',
    hint: 'Lo definiste desde esta pantalla.',
  },
  env: {
    text: 'Variable de entorno',
    color: 'warning',
    hint: 'Viene de una variable de entorno del servidor.',
  },
  // El caso que importa: nadie lo configuró todavía, y hasta que alguien lo haga
  // el plan no se puede contratar. Antes esto no existía porque el precio venía
  // escrito en el código.
  unset: {
    text: 'Sin configurar',
    color: 'error',
    hint: 'Nadie lo configuró todavía.',
  },
  default: {
    text: 'Por defecto',
    color: 'default',
    hint: 'Es el valor por defecto.',
  },
}

// El historial guarda el nombre de la configuración, no el del plan. Se traduce acá; si el backend
// agrega una clave que esta pantalla no conoce, se muestra tal cual en lugar de adivinar.
const PLAN_OF_SETTING = {
  planPriceStarterArs: 'starter',
  planPriceProArs: 'pro',
}

const planName = plan => PLAN_PRESENTATION[plan]?.name || plan

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`

// Si Mercado Pago no responde (límite de pedidos, caída), el servidor corta la
// tanda sin marcar a nadie. Se espera un poco más cada vez y, después de unos
// intentos, se para y se dice: lo aplicado ya quedó guardado.
const MP_RETRIES = 3
const MP_RETRY_WAIT_MS = 1000
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Qué va a pasar con el valor que está escrito en el campo, dicho antes de guardar.
 *
 * Lo del cero importa: el backend lo acepta, pero un plan en cero no se puede contratar (al crear
 * la suscripción se rechaza por «sin precio definido») y las pantallas de planes lo muestran como
 * «A definir». No hay planes gratis hoy, y el diálogo decía lo contrario.
 */
const describePrice = (raw, { floor = null, current = null } = {}) => {
  const trimmed = String(raw).trim()

  if (trimmed === '') {
    return {
      severity: 'info',
      text: 'Se quita el precio definido acá. Queda el de la variable de entorno si hay una; si no, el plan queda sin precio y no se puede contratar.',
    }
  }

  const parsed = Number(trimmed)

  if (!Number.isFinite(parsed) || parsed < 0) {
    return { severity: 'error', text: 'El precio tiene que ser un número de pesos.' }
  }

  if (parsed === 0) {
    return {
      severity: 'warning',
      text: 'Con 0 el plan se guarda, pero no se puede contratar: hoy el checkout no cobra montos en cero y las pantallas de planes lo muestran como «A definir».',
    }
  }

  // Lo mismo que el servidor pide confirmar, dicho antes de guardar.
  const avisos = [
    floor !== null &&
      parsed < floor &&
      `Con ${money(Math.round(parsed))} el plan no alcanza para pagar su bolsa de créditos: después de IVA, comisión e impuestos de Google, el mínimo es ${money(floor)} por mes.`,
    current > 0 &&
      parsed < current / 2 &&
      `Es menos de la mitad del precio de hoy (${money(current)}): revisá que no falte un cero.`,
  ].filter(Boolean)

  if (avisos.length) {
    return {
      severity: 'warning',
      text: `${avisos.join(' ')} Al guardar te va a pedir confirmarlo.`,
    }
  }

  return {
    severity: 'success',
    text: `El plan va a costar ${money(Math.round(parsed))} por mes.`,
  }
}

const PriceDialog = ({ plan, currentPrice, floor = null, onClose, onSaved }) => {
  const [price, setPrice] = useState(currentPrice === null ? '' : String(currentPrice))
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  // Lo que el servidor pidió confirmar. Con esto puesto, «Guardar igual» manda
  // la confirmación; cambiar el precio lo borra, porque era sobre otro número.
  const [toConfirm, setToConfirm] = useState('')

  const preview = describePrice(price, { floor, current: currentPrice })

  const handleSave = async () => {
    setSaving(true)
    setError('')

    try {
      // Vacío deja el plan SIN PRECIO, y sin precio no se puede contratar.
      // No es lo mismo que cero: cero se guarda, pero tampoco se puede contratar.
      const trimmed = price.trim()
      const parsed = trimmed === '' ? null : Number(trimmed)

      if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0)) {
        setError(
          'El precio tiene que ser un número de pesos, o vacío para dejar el plan sin precio.',
        )
        setSaving(false)
        return
      }

      onSaved(
        await updatePlanPrice({
          plan,
          priceArs: parsed,
          reason,
          ...(toConfirm ? { confirmLowPrice: true } : {}),
        }),
      )
      onClose()
    } catch (err) {
      if (err?.response?.data?.code === 'PLAN_PRICE_NEEDS_CONFIRMATION') {
        setToConfirm(err.response.data.message)
        return
      }
      setError(err?.response?.data?.message || err?.message || 'No se pudo guardar el precio.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800 }}>
        Precio de {planName(plan)}
      </DialogTitle>

      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {error && <Alert severity="error">{error}</Alert>}

          <TextField
            label="Precio mensual en pesos"
            value={price}
            onChange={event => {
              setPrice(event.target.value)
              setToConfirm('')
            }}
            type="number"
            fullWidth
            helperText="Vacío quita el precio definido acá."
          />

          <Alert severity={preview.severity} variant="outlined" role="status">
            {preview.text}
          </Alert>

          <TextField
            label="Por qué se cambia"
            value={reason}
            onChange={event => setReason(event.target.value)}
            fullWidth
            multiline
            rows={2}
            error={motivoCorto(reason)}
            helperText={`Al menos ${MOTIVO_MINIMO} caracteres. Queda en el historial, junto a tu nombre y la fecha.`}
          />

          {toConfirm && (
            <Alert severity="warning" role="alert">
              {toConfirm}
            </Alert>
          )}

          <Alert severity="info" variant="outlined">
            Los planes no traen precio de fábrica: hasta que definas uno acá, no se pueden
            contratar. Es a propósito — un número escrito en el código que después alguien cobra de
            verdad es lo que esto vino a evitar.
            <br />
            <br />
            El precio nuevo vale para las suscripciones que se creen de ahora en adelante. A los
            comercios que ya están suscriptos se les cobra recién después de que se lo avises con
            «Avisar el aumento», en la tarjeta del plan.
            <br />
            <br />
            Los créditos de IA suben solos con el aumento real: lo que sube el precio menos lo que
            subió el dólar del Banco Central. Nunca bajan.
          </Alert>
        </Stack>
      </DialogContent>

      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} disabled={saving}>
          Cancelar
        </Button>
        <Button
          variant="contained"
          onClick={handleSave}
          color={toConfirm ? 'warning' : 'primary'}
          disabled={saving || !motivoSuficiente(reason) || preview.severity === 'error'}
        >
          {saving ? 'Guardando...' : toConfirm ? 'Guardar igual' : 'Guardar'}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

/** Todos los que faltan pagan más que el precio de hoy: se les baja la cuota, sin aviso previo. */
const esBaja = status => status.pending > 0 && status.decreasing === status.pending

/**
 * Les avisa el precio de hoy a los suscriptos del plan, por tandas. Si es una baja, la aplica.
 *
 * El servidor procesa una tanda por llamada y dice cuántos faltan: con miles de
 * comercios, una sola llamada no terminaría antes del timeout. Se repite hasta
 * que no falte ninguno, o hasta que una tanda no avance (los que quedan fallaron
 * y no se reintentan solos).
 */
const ApplyPriceDialog = ({
  plan,
  priceArs,
  status: initialStatus,
  retryFailed,
  onClose,
  onDone,
}) => {
  // Cada tanda actualiza la tarjeta de atrás; el diálogo cuenta sobre lo que
  // había cuando se abrió, que es lo que el dueño confirmó.
  const [status] = useState(initialStatus)
  const [phase, setPhase] = useState('confirm')
  const [totals, setTotals] = useState({
    announced: 0,
    deferred: 0,
    updated: 0,
    alreadyAligned: 0,
    failed: 0,
    conflicts: 0,
    remaining: 0,
  })
  const [failures, setFailures] = useState([])
  const [mailFailures, setMailFailures] = useState([])
  const [refundFailures, setRefundFailures] = useState([])
  const [error, setError] = useState('')

  const affected = status.pending + (retryFailed ? status.failed : 0)
  const baja = esBaja(status)
  // En un aumento, al que no le llegó el mail no se le aumenta: queda para reintentar.
  const sinAviso = mailFailures.filter(failure => !failure.applied)
  const sinMailDeBaja = mailFailures.filter(failure => failure.applied)
  const done =
    totals.announced +
    totals.updated +
    totals.alreadyAligned +
    totals.failed +
    totals.conflicts +
    sinAviso.length

  const apply = async () => {
    setPhase('applying')
    setError('')

    const sum = {
      announced: 0,
      deferred: 0,
      updated: 0,
      alreadyAligned: 0,
      failed: 0,
      conflicts: 0,
      remaining: affected,
    }
    const allFailures = []
    const allMailFailures = []
    const allRefundFailures = []
    let first = true
    let retries = 0
    let lastStatuses = null

    try {
      for (;;) {
        const result = await applyPlanPriceToSubscribers({
          plan,
          priceArs,
          // Solo la primera: les borra la marca de fallidas y después son una tanda más.
          retryFailed: retryFailed && first,
        })
        first = false

        sum.announced += result.announced || 0
        sum.deferred += result.deferred || 0
        sum.updated += result.updated || 0
        sum.alreadyAligned += result.alreadyAligned || 0
        sum.failed += result.failed || 0
        sum.conflicts += result.conflicts || 0
        sum.remaining = result.remaining || 0
        allFailures.push(...(result.failures || []))
        allMailFailures.push(...(result.mailFailures || []))
        allRefundFailures.push(...(result.refundFailures || []))
        // Todos los planes: una devolución fallida deja pendiente al comercio en
        // su plan nuevo, y esa tarjeta tiene que mostrar el botón sin recargar.
        lastStatuses = result.statuses || (result.status ? [result.status] : lastStatuses)

        setTotals({ ...sum })
        setFailures([...allFailures])
        setMailFailures([...allMailFailures])
        setRefundFailures([...allRefundFailures])

        if (result.retryLater) {
          retries += 1
          if (retries > MP_RETRIES) {
            setError(
              'Mercado Pago no está respondiendo. Lo aplicado hasta acá quedó guardado: probá de nuevo en un rato para seguir con los que faltan.',
            )
            break
          }
          await wait(MP_RETRY_WAIT_MS * retries)
          continue
        }

        retries = 0
        if (!sum.remaining || !result.processed) break
      }
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'No se pudo aplicar el precio.')
    } finally {
      if (lastStatuses) onDone(lastStatuses)
      setPhase('done')
    }
  }

  const applying = phase === 'applying'

  return (
    <Dialog open onClose={applying ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800 }}>
        {baja ? 'Aplicar la baja de precio de' : 'Avisar el aumento de'} {planName(plan)}
      </DialogTitle>

      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {phase === 'confirm' && (
            <>
              <Typography>
                {plural(affected, 'comercio pasa', 'comercios pasan')} a pagar{' '}
                <strong>{money(priceArs)}</strong> por mes.
              </Typography>
              <Alert severity="info" variant="outlined">
                {baja
                  ? 'Se cambia la cuota en Mercado Pago y rige desde el próximo cobro de cada comercio. A cada uno le llega un mail.'
                  : 'A cada comercio le llega un mail con la cuota nueva y la fecha desde la que la paga: su primera renovación después de 15 días. El que renueva antes paga una vez más la cuota de hoy.'}
                {retryFailed && status.failed > 0 && (
                  <>
                    {' '}
                    Incluye{' '}
                    {plural(
                      status.failed,
                      'comercio que no se pudo',
                      'comercios que no se pudieron',
                    )}{' '}
                    actualizar la vez anterior.
                  </>
                )}
              </Alert>
              {!baja && (
                <Alert severity="warning" variant="outlined">
                  Al que no le llegue el mail no se le aumenta: te lo mostramos para que puedas
                  reintentarlo.
                </Alert>
              )}
            </>
          )}

          {phase !== 'confirm' && (
            <>
              <Box>
                <LinearProgress
                  variant="determinate"
                  value={affected ? Math.min(100, (done / affected) * 100) : 100}
                  aria-label="Progreso"
                />
                <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }} role="status">
                  {applying ? (baja ? 'Aplicando… ' : 'Avisando… ') : ''}
                  {done} de {affected} procesados.
                </Typography>
              </Box>

              {phase === 'done' && (
                <Stack spacing={1}>
                  {totals.announced > 0 && (
                    <Typography>
                      Se le avisó el aumento a {plural(totals.announced, 'comercio', 'comercios')}.
                      {totals.deferred > 0 &&
                        ` ${plural(totals.deferred, 'renueva', 'renuevan')} en menos de 15 días, así que antes ${totals.deferred === 1 ? 'paga' : 'pagan'} una vez más la cuota de hoy.`}
                    </Typography>
                  )}
                  {totals.updated > 0 && (
                    <Typography>
                      A {plural(totals.updated, 'comercio', 'comercios')} se le bajó la cuota.
                    </Typography>
                  )}
                  {totals.announced + totals.updated === 0 && (
                    <Typography>Ningún comercio cambió de cuota.</Typography>
                  )}
                  {sinAviso.length > 0 && (
                    <Alert severity="error">
                      No se les pudo avisar, así que siguen pagando la cuota de hoy. Podés
                      reintentarlos desde la tarjeta del plan:
                      <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                        {sinAviso.map(failure => (
                          <li key={failure.tenantId}>
                            {failure.name || failure.tenantId}: {failure.error}
                          </li>
                        ))}
                      </Box>
                    </Alert>
                  )}
                  {sinMailDeBaja.length > 0 && (
                    <Alert severity="warning">
                      Se les bajó la cuota, pero el mail no les llegó:
                      <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                        {sinMailDeBaja.map(failure => (
                          <li key={failure.tenantId}>
                            {failure.name || failure.tenantId}: {failure.error}
                          </li>
                        ))}
                      </Box>
                    </Alert>
                  )}
                  {totals.alreadyAligned > 0 && (
                    <Typography variant="body2" color="text.secondary">
                      {plural(totals.alreadyAligned, 'ya la tenía', 'ya la tenían')} en Mercado
                      Pago: no se les cambió nada ni se les mandó mail.
                    </Typography>
                  )}
                  {totals.conflicts - refundFailures.length > 0 && (
                    <Typography variant="body2" color="text.secondary">
                      {plural(totals.conflicts - refundFailures.length, 'cambió', 'cambiaron')} de
                      plan mientras tanto y siguen con la cuota de su plan nuevo.
                    </Typography>
                  )}
                  {refundFailures.length > 0 && (
                    <Alert severity="error">
                      Cambiaron de plan mientras tanto y no se les pudo devolver su cuota: Mercado
                      Pago les cobra {money(priceArs)}. Aparecen pendientes en su plan nuevo; aplicá
                      ese precio desde su tarjeta.
                      <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                        {refundFailures.map(failure => (
                          <li key={failure.tenantId}>
                            {failure.name || failure.tenantId}: {failure.error}
                          </li>
                        ))}
                      </Box>
                    </Alert>
                  )}
                  {failures.length > 0 && (
                    <Alert severity="warning">
                      No se pudieron actualizar:
                      <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                        {failures.map(failure => (
                          <li key={failure.tenantId}>
                            {failure.name || failure.tenantId}: {failure.error}
                          </li>
                        ))}
                      </Box>
                      Siguen pagando la cuota anterior. Podés reintentarlos desde la tarjeta del
                      plan.
                    </Alert>
                  )}
                  {/* Los toma otra aplicación (otra pestaña) o una que se cortó: la toma vence a los 5 minutos. */}
                  {!error && totals.remaining > 0 && (
                    <Typography variant="body2" color="text.secondary">
                      Faltan {totals.remaining}. Si se está aplicando desde otra pestaña, terminan
                      ahí; si no, volvé a aplicar en unos minutos.
                    </Typography>
                  )}
                </Stack>
              )}

              {error && <Alert severity="error">{error}</Alert>}
            </>
          )}
        </Stack>
      </DialogContent>

      <DialogActions sx={{ px: 3, pb: 2 }}>
        {phase === 'confirm' && (
          <>
            <Button onClick={onClose}>Cancelar</Button>
            <Button variant="contained" onClick={apply} disabled={affected === 0}>
              {baja ? 'Aplicar a' : 'Avisar a'} {plural(affected, 'comercio', 'comercios')}
            </Button>
          </>
        )}
        {phase !== 'confirm' && (
          <Button variant="contained" onClick={onClose} disabled={applying}>
            {applying ? (baja ? 'Aplicando…' : 'Avisando…') : 'Listo'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

/** A cuántos suscriptos del plan les falta el precio de hoy. Es lo que dice a cuántos afecta aplicarlo. */
const SubscribersSummary = ({ status, contratable, onApply, onRetryFailed }) => {
  if (!status) return null

  if (status.subscribers === 0) {
    return (
      <Typography variant="body2" color="text.secondary">
        Nadie está suscripto a este plan todavía.
      </Typography>
    )
  }

  return (
    <Box component="section" aria-label="Suscriptos">
      <Typography variant="body2">
        {plural(status.subscribers, 'suscripto', 'suscriptos')}:{' '}
        {plural(status.aligned, 'paga', 'pagan')} este precio
        {status.scheduled > 0 &&
          `, ${plural(status.scheduled, 'ya tiene el aviso y lo paga', 'ya tienen el aviso y lo pagan')} desde su renovación`}
        {status.outdated > 0 && `, ${plural(status.outdated, 'paga', 'pagan')} otra cuota`}
        {/* Se suscribieron antes de que se guardara la cuota: al aplicar se le pregunta a Mercado Pago. */}
        {status.unknown > 0 && `, ${status.unknown} sin cuota registrada`}.
      </Typography>

      {status.failed > 0 && (
        <Typography variant="body2" color="warning.main" sx={{ mt: 0.5 }}>
          {plural(status.failed, 'no se pudo actualizar', 'no se pudieron actualizar')} la vez
          anterior.{' '}
          <Button
            size="small"
            onClick={onRetryFailed}
            disabled={!contratable}
            sx={{ textTransform: 'none', p: 0, minWidth: 0, verticalAlign: 'baseline' }}
          >
            Reintentar
          </Button>
        </Typography>
      )}

      {status.pending > 0 && (
        <Button
          variant="outlined"
          onClick={onApply}
          disabled={!contratable}
          sx={{ mt: 1.5, textTransform: 'none', fontWeight: 700, borderRadius: 3 }}
        >
          {esBaja(status) ? 'Aplicar la baja' : 'Avisar el aumento'} ({status.pending})
        </Button>
      )}
    </Box>
  )
}

const PlanPriceCard = ({ row, status, onChange, onApply, onRetryFailed }) => {
  const presentation = PLAN_PRESENTATION[row.plan]
  const PlanIcon = presentation?.icon
  const origen = SOURCE_LABEL[row.source] || SOURCE_LABEL.default
  const contratable = isPlanContratable(row.monthlyPriceArs)
  const hasPrice = row.monthlyPriceArs !== null && row.monthlyPriceArs !== undefined

  return (
    <Paper
      component="article"
      aria-label={`Plan ${planName(row.plan)}`}
      variant="outlined"
      sx={{
        p: 3,
        borderRadius: 4,
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        borderColor: contratable ? 'divider' : 'warning.main',
      }}
    >
      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
        {PlanIcon && (
          <Box
            aria-hidden="true"
            sx={{
              width: 44,
              height: 44,
              display: 'grid',
              placeItems: 'center',
              color: '#fff',
              fontSize: 20,
              borderRadius: 3,
              background: GRADIENT,
              flexShrink: 0,
            }}
          >
            <PlanIcon />
          </Box>
        )}
        <Typography
          component="h2"
          sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 20, flex: 1 }}
        >
          {planName(row.plan)}
        </Typography>
        <Chip size="small" label={origen.text} color={origen.color} variant="outlined" />
      </Stack>

      <Box>
        <Typography
          component="p"
          sx={{
            fontFamily: DISPLAY_FONT,
            fontWeight: 800,
            fontSize: hasPrice ? 34 : 24,
            lineHeight: 1.15,
            letterSpacing: '-0.02em',
            fontVariantNumeric: 'tabular-nums',
            color: hasPrice ? 'text.primary' : 'text.secondary',
          }}
        >
          {money(row.monthlyPriceArs)}
          {hasPrice && (
            <Typography
              component="span"
              variant="body2"
              color="text.secondary"
              sx={{ ml: 0.75, fontWeight: 400, letterSpacing: 0 }}
            >
              / mes
            </Typography>
          )}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          {origen.hint}
          {contratable &&
            row.limits?.credits > 0 &&
            ` Incluye ${row.limits.credits.toLocaleString('es-AR')} créditos de IA por mes.`}
        </Typography>
      </Box>

      <Chip
        size="small"
        color={contratable ? 'success' : 'warning'}
        label={contratable ? 'Se puede contratar' : 'No se puede contratar'}
        sx={{ alignSelf: 'flex-start', fontWeight: 700 }}
      />

      <SubscribersSummary
        status={status}
        contratable={contratable}
        onApply={onApply}
        onRetryFailed={onRetryFailed}
      />

      <Button
        variant="contained"
        size="large"
        onClick={onChange}
        sx={{ mt: 'auto', textTransform: 'none', fontWeight: 700, borderRadius: 3 }}
      >
        Cambiar precio
      </Button>
    </Paper>
  )
}

const PlatformPlanPricesPage = () => {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(null)
  const [applying, setApplying] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')

    try {
      setData(await getPlanPrices())
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'No se pudieron cargar los precios.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  if (loading) {
    return (
      <Stack sx={{ alignItems: 'center', py: 6 }}>
        <CircularProgress aria-label="Cargando precios" />
      </Stack>
    )
  }

  if (error) {
    return (
      <Box sx={{ p: 3 }}>
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={load}>
              Reintentar
            </Button>
          }
        >
          {error}
        </Alert>
      </Box>
    )
  }

  // El catálogo ya son estos dos planes y los dos se cotizan. El filtro queda
  // porque esta pantalla escribe precios: si el backend algún día devuelve un
  // plan que acá no se sabe editar, es preferible no mostrarlo a ofrecer un
  // formulario que no tiene dónde guardar.
  const editable = (data?.plans || []).filter(row => SELLABLE_PLANS.includes(row.plan))
  const history = data?.history || []
  const subscriptions = data?.subscriptions || []
  const statusOf = plan => subscriptions.find(row => row.plan === plan)

  // La respuesta de cada tanda trae cómo quedaron los planes: se toma esa en
  // vez de recargar toda la pantalla.
  const replaceStatuses = statuses =>
    setData(previous => ({
      ...previous,
      subscriptions: (previous?.subscriptions || []).map(
        row => statuses.find(status => status.plan === row.plan) || row,
      ),
    }))

  return (
    <Box sx={{ p: { xs: 2, md: 4 }, maxWidth: 1000, mx: 'auto' }}>
      <Typography
        variant="overline"
        sx={{ color: 'primary.main', fontWeight: 700, letterSpacing: '0.16em' }}
      >
        PLATAFORMA
      </Typography>
      <Typography
        component="h1"
        sx={{
          fontFamily: DISPLAY_FONT,
          fontWeight: 800,
          fontSize: { xs: 26, md: 32 },
          letterSpacing: '-0.02em',
          lineHeight: 1.15,
        }}
      >
        Precios de los planes
      </Typography>
      <Typography color="text.secondary" sx={{ mt: 1, mb: 4, maxWidth: 640 }}>
        Lo que se define acá es lo que se muestra en la pantalla de planes, en el checkout y lo que
        se le cobra al comercio. En pesos.
      </Typography>

      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' },
          gap: 3,
          mb: 5,
        }}
      >
        {editable.map(row => (
          <PlanPriceCard
            key={row.plan}
            row={row}
            status={statusOf(row.plan)}
            onChange={() => setEditing({ plan: row.plan, price: row.monthlyPriceArs })}
            onApply={() => setApplying({ plan: row.plan, retryFailed: false })}
            onRetryFailed={() => setApplying({ plan: row.plan, retryFailed: true })}
          />
        ))}
      </Box>

      <Typography
        component="h2"
        sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 22, mb: 2 }}
      >
        Historial
      </Typography>

      {history.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          Todavía no se cambió ningún precio desde acá.
        </Typography>
      ) : (
        <Paper variant="outlined" sx={{ borderRadius: 3 }}>
          <TableContainer>
            <Table size="small" sx={{ minWidth: 640 }}>
              <TableHead>
                <TableRow>
                  <TableCell>Cuándo</TableCell>
                  <TableCell>Plan</TableCell>
                  <TableCell>Quién</TableCell>
                  <TableCell align="right">De</TableCell>
                  <TableCell align="right">A</TableCell>
                  <TableCell>Por qué</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {history.map(row => (
                  <TableRow key={row._id || `${row.setting}-${row.createdAt}`}>
                    <TableCell>{formatDate(row.createdAt)}</TableCell>
                    <TableCell>{planName(PLAN_OF_SETTING[row.setting] || row.setting)}</TableCell>
                    <TableCell>{row.changedByEmail}</TableCell>
                    <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                      {money(row.previousValue)}
                    </TableCell>
                    <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                      {money(row.value)}
                    </TableCell>
                    <TableCell>{row.reason || '—'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </Paper>
      )}

      {editing && (
        <PriceDialog
          plan={editing.plan}
          currentPrice={editing.price}
          floor={data?.priceFloors?.[editing.plan] ?? null}
          onClose={() => setEditing(null)}
          onSaved={setData}
        />
      )}

      {applying && statusOf(applying.plan) && (
        <ApplyPriceDialog
          plan={applying.plan}
          // El precio que se ve: si cambió en el medio, el servidor rechaza.
          priceArs={editable.find(row => row.plan === applying.plan)?.monthlyPriceArs}
          status={statusOf(applying.plan)}
          retryFailed={applying.retryFailed}
          onClose={() => setApplying(null)}
          onDone={replaceStatuses}
        />
      )}
    </Box>
  )
}

export default PlatformPlanPricesPage
