// 📁 admin/src/components/aiBudget/AiBudgetPanel.jsx
//
// Consumo de IA del mes y alta de API key propia.
//
// Reemplaza a los dos campos de "cuota" que esta pantalla mostraba antes.
// Aquellos números eran editables pero ya no son el tope real (el tope lo fija
// el plan, ver backend/docs/AI_COST_CONTAINMENT.md): mostrarlos como si lo
// fueran hacía que un comercio creyera que se ampliaba el cupo escribiendo un
// número más grande.
//
// Forma elegida: un MEDIDOR por métrica, no un gráfico. Cada dato es una sola
// razón contra un tope — la relación se lee de un vistazo en una barra y se
// pierde en cualquier gráfico de torta o de barras.
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  LinearProgress,
  Link,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined'
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlined'
import WarningAmberIcon from '@mui/icons-material/WarningAmber'
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined'
import {
  deleteAiCredentials,
  getAiBudget,
  saveAiCredentials,
} from '../../services/aiBudgetService.js'
// El nombre del plan sale de un solo lugar. Acá decía "Starter" y "Pro"
// mientras la pantalla de planes del mismo panel decía "Emprendedor" y
// "Profesional" — dos nombres para el mismo plan, a dos clicks de distancia.
import { aiQuotaHorizon, aiQuotaRenewal, getPlanName } from '../../constants/plans.js'

// Orden fijo: el más caro y el más consultado primero. No se reordena por
// valor — un medidor que cambia de lugar según cuánto se usó obliga a
// releer la pantalla entera cada vez.
const METRIC_ORDER = ['agentMessages', 'agentTokens', 'vision', 'imageEdits', 'marketAnalyses']

const METRIC_TITLES = {
  agentMessages: 'Mensajes del asistente',
  agentTokens: 'Tokens del asistente',
  vision: 'Análisis de imágenes',
  imageEdits: 'Fondos generados con IA',
  marketAnalyses: 'Análisis de mercado',
}

/**
 * Un solo sistema hasta el millón: separador de miles argentino.
 *
 * Antes convivían dos. La escala corta arrancaba en 10.000, así que un tope de
 * 1.500 caía del otro lado y la misma pantalla mostraba "1.500" al lado de
 * "10K" y "50.0M" sin ninguna regla visible que explicara por qué. Peor: para
 * quien viene leyendo abreviaturas, "1.500" se lee como uno y medio.
 *
 * El escalón de miles se elimina —es el único que colisionaba— y el de millones
 * queda porque "50 M" no se puede confundir con nada, y porque es el único
 * rango donde el número completo (50.000.000) estorba más de lo que informa.
 */
const formatNumber = value => {
  const number = Number(value || 0)

  if (number >= 1_000_000) {
    // Sin decimal cuando es redondo: "50 M", no "50,0 M".
    const millones = (number / 1_000_000).toLocaleString('es-AR', {
      maximumFractionDigits: 1,
    })
    return `${millones} M`
  }

  return number.toLocaleString('es-AR')
}

/**
 * Pesos, sin centavos. Mismo criterio que la pantalla de plataforma: a estos
 * montos los centavos no cambian ninguna decisión y ensucian la lectura.
 */
const formatArs = value =>
  new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
    maximumFractionDigits: 0,
  }).format(Number(value) || 0)

/**
 * El dólar CON los decimales que haga falta.
 *
 * Esto decía `toFixed(2)`, y el chip se muestra con la condición
 * `estimatedCostUsd > 0`. La combinación mostraba «≈ USD 0.00» para un gasto
 * real de 0,004776 —un valor que existió en este proyecto y hubo que corregir a
 * mano—: un cartel que existe para informar el costo, informando cero.
 *
 * La pantalla de plataforma ya tenía escrito el criterio correcto («0,04 contra
 * 0,00 es la diferencia entre algo y nada»); lo que faltaba era aplicarlo acá.
 */
const formatUsd = value => {
  const number = Number(value) || 0
  // Por debajo del centavo, dos decimales son todos cero: ahí los decimales
  // SON el dato.
  if (number > 0 && number < 0.01) return `USD ${number.toFixed(4)}`
  return `USD ${number.toFixed(2)}`
}

/**
 * Los pesos del mes, o los dólares si no hay con qué convertir.
 *
 * El backend manda `estimatedCostArs` ya convertido y `usdToArs` para poder
 * explicarlo. Si falta el primero pero está la cotización, se calcula; si no
 * hay ninguno, se muestran dólares. Lo único inaceptable es mostrar cero.
 */
const esByok = budget => budget?.credentials?.source === 'tenant'

// Con BYOK el costo de plataforma es cero, pero el libro conserva aparte lo
// que el proveedor cobra a la clave del comercio.
const costoMostradoUsd = budget => {
  const costoPropio = Number(budget?.breakdown?.totalTenantProviderCostUsd)
  if (esByok(budget) && Number.isFinite(costoPropio)) return costoPropio
  return Number(budget?.estimatedCostUsd) || 0
}

const pesosDelCosto = budget => {
  // SIN REDONDEAR, a propósito: el umbral de abajo se decide sobre el valor
  // exacto. Redondeando primero, un costo de 0,85 pesos pasaba el control de
  // «menos de un peso» convertido en 1 y se mostraba «$ 1» —un 18% de más—
  // en lugar de caer a dólares.
  const rate = Number(budget?.usdToArs)
  const usd = costoMostradoUsd(budget)
  if (Number.isFinite(rate) && rate > 0) return usd * rate

  // Sin cotización solo queda lo que ya convirtió el backend.
  const ars = Number(budget?.estimatedCostArs)
  return Number.isFinite(ars) && ars > 0 ? ars : null
}

const etiquetaDelCosto = budget => {
  const pesos = pesosDelCosto(budget)
  // Por debajo del peso ningún redondeo sirve: hacia abajo da «$ 0» —el
  // defecto original— y hacia arriba exagera. El dólar con decimales es el
  // único número honesto en ese rango.
  if (pesos === null || pesos < 1) return formatUsd(costoMostradoUsd(budget))
  return formatArs(Math.round(pesos))
}

const leyendaDelCosto = budget => {
  const base = esByok(budget)
    ? 'Consumo estimado con tu propia clave: el proveedor lo factura directamente a tu cuenta; Henkart no lo incluye en su costo de plataforma.'
    : 'Estimación de todo el consumo del mes: tokens, llamadas a herramientas y operaciones. Sirve para dimensionar el uso, no es una factura.'

  const rate = Number(budget?.usdToArs)
  if (!Number.isFinite(rate) || rate <= 0) return base

  const fuente = {
    bcra_api: 'BCRA · referencia A 3500',
    platform_setting: 'tipo de cambio manual del panel',
    platform_setting_cache: 'tipo de cambio manual en caché',
    environment: 'variable USD_ARS_RATE',
    legacy_fallback: 'fallback no verificado',
  }[budget?.usdToArsQuote?.source]
  const fecha = budget?.usdToArsQuote?.effectiveDate
    ? ` (vigente al ${budget.usdToArsQuote.effectiveDate})`
    : ''

  return `${base} Equivale a ${formatUsd(costoMostradoUsd(budget))} al cambio de ${formatArs(
    rate,
  )} por dólar${fuente ? ` · Fuente: ${fuente}${fecha}` : ''}.`
}

/**
 * Qué parte del gasto se lleva cada cosa.
 *
 * Es el renglón que faltaba. Sin él, el panel afirmaba que el costo era «una
 * estimación sobre los tokens consumidos» cuando, medido en producción el
 * 16/10/2026, los tokens eran el 1,7% y las llamadas a herramientas el 98,3%.
 * Un comercio que quería gastar menos miraba los tokens, que es la palanca que
 * no mueve nada.
 *
 * Los mismos conceptos y los mismos números que la pantalla de plataforma,
 * porque salen de la misma función sobre el mismo libro.
 */
const CONCEPTOS = [
  {
    key: 'tokens',
    titulo: 'Tokens de los modelos',
    detalle: 'Lo que cobra el proveedor por el texto que entra y sale.',
  },
  {
    key: 'toolCalls',
    titulo: 'Llamadas a herramientas',
    detalle: 'Búsquedas y extracciones web. Se cobran por llamada, no por token.',
  },
  {
    key: 'units',
    titulo: 'Operaciones por unidad',
    detalle: 'Análisis, imágenes y mensajes que se cobran de a uno.',
  },
]

const DesgloseDeGasto = ({ breakdown, usdToArs, isByok = false }) => {
  if (!breakdown) return null

  // Compatibilidad con respuestas previas durante un despliegue gradual.
  const hasTenantProviderCost = Number.isFinite(Number(breakdown.totalTenantProviderCostUsd))
  const costField = isByok && hasTenantProviderCost ? 'tenantProviderCostUsd' : 'costUsd'
  let totalCostUsd = breakdown.totalCostUsd
  if (isByok && hasTenantProviderCost) {
    totalCostUsd = breakdown.totalTenantProviderCostUsd
  }
  const total = Number(totalCostUsd) || 0
  const filas = CONCEPTOS.map(concepto => ({
    ...concepto,
    ...(breakdown.byUnit?.[concepto.key] || { amount: 0, costUsd: 0 }),
  })).filter(fila => fila.amount > 0 || fila.costUsd > 0 || Number(fila.tenantProviderCostUsd) > 0)

  if (!filas.length) return null

  return (
    <Box>
      <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
        {isByok ? 'Consumo de tu proveedor' : 'De dónde sale el gasto'}
      </Typography>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1.5 }}>
        {isByok
          ? 'Importes facturados por el proveedor a tu propia clave; no forman parte del costo de plataforma de Henkart.'
          : 'Para gastar menos conviene mirar el renglón más caro, que no siempre es el de tokens.'}
      </Typography>

      <Stack spacing={1.25}>
        {filas.map(fila => {
          // Sobre el total del desglose y no sobre el contador: son el mismo
          // número, pero dividir por el que NO se está desglosando haría que
          // los porcentajes no cierren en 100 si alguna vez se separan.
          const costoUsd = Number(fila[costField]) || 0
          const porcentaje = total > 0 ? Math.round((costoUsd / total) * 100) : 0

          return (
            <Box key={fila.key}>
              <Stack
                direction="row"
                spacing={1}
                sx={{ alignItems: 'baseline', justifyContent: 'space-between' }}
              >
                <Typography variant="body2">{fila.titulo}</Typography>
                <Typography variant="body2" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                  {formatArs(costoUsd * usdToArs)}
                  <Typography component="span" variant="caption" color="text.secondary">
                    {' '}
                    ({porcentaje}%)
                  </Typography>
                </Typography>
              </Stack>
              <Typography variant="caption" color="text.secondary">
                {formatNumber(fila.amount)}{' '}
                {fila.key === 'tokens'
                  ? 'tokens'
                  : fila.key === 'toolCalls'
                    ? 'llamadas'
                    : 'operaciones'}{' '}
                · {fila.detalle}
              </Typography>
            </Box>
          )
        })}
      </Stack>
    </Box>
  )
}

/**
 * La severidad la decide el porcentaje, y siempre viaja con texto propio:
 * el color solo nunca alcanza (daltonismo, impresión, modo alto contraste).
 */
const getSeverity = (used, limit, { unlimited = !limit } = {}) => {
  if (unlimited) return { level: 'ok', color: 'primary', label: 'Sin límite' }

  // Un tope en cero no es "sin límite": es que no queda nada. Pasa con la bolsa
  // agotada, en la prueba ya gastada y sin el cobro del mes.
  if (limit <= 0) {
    return { level: 'critical', color: 'error', label: 'Sin cupo', Icon: ErrorOutlineIcon }
  }

  const ratio = used / limit

  if (ratio >= 1) {
    return {
      level: 'critical',
      color: 'error',
      label: 'Sin cupo',
      Icon: ErrorOutlineIcon,
    }
  }

  if (ratio >= 0.85) {
    return {
      level: 'warning',
      color: 'warning',
      label: 'Por agotarse',
      Icon: WarningAmberIcon,
    }
  }

  return { level: 'ok', color: 'primary', label: 'En rango' }
}

/**
 * La bolsa del mes. Va arriba porque es lo que limita: las barras de abajo dicen en qué
 * se gastó, y lo que queda en cada función sale de acá.
 */
/**
 * Por qué la bolsa es más chica que la del plan. Sale de cómo se habilita el cupo
 * (credits.allowance): la prueba tiene una parte, quien espera la confirmación del cobro
 * también, y quien todavía no tuvo el cobro sigue con lo que le quedó del anterior. Si no
 * es ninguno de esos, lo bajó Henkart.
 */
const motivoDelCupo = (credits, limit) => {
  const mode = credits?.allowance?.mode
  const contracted = formatNumber(credits?.contracted)

  if (mode === 'trial') {
    const parte = Math.round((credits?.allowance?.fraction ?? 0) * 100)
    return `Durante la prueba tenés el ${parte}% de tu plan. Al activarlo se habilitan ${contracted} por cobro.`
  }

  if (mode === 'unverified') {
    const parte = Math.round((credits?.allowance?.fraction ?? 0) * 100)
    return `Hasta que se confirme el cobro de tu plan tenés el ${parte}%. Con la confirmación se habilitan ${contracted}.`
  }

  if (mode === 'carry' || mode === 'unpaid') {
    return `Es lo que te quedó del cupo anterior. Con el próximo cobro se habilitan ${contracted}.`
  }

  return credits?.contracted > limit
    ? `Cupo ajustado por Henkart. Tu plan incluye ${contracted}.`
    : null
}

const CreditMeter = ({ credits }) => {
  const used = Number(credits?.used || 0)
  const limit = Number(credits?.limit || 0)
  // La bolsa siempre tiene tope: un cero acá es que no queda nada.
  const severity = getSeverity(used, limit, { unlimited: false })
  const percent = limit ? Math.min(100, Math.round((used / limit) * 100)) : 100
  const motivo = credits?.contracted > limit ? motivoDelCupo(credits, limit) : null

  return (
    <Box>
      <Stack
        direction="row"
        sx={{ justifyContent: 'space-between', alignItems: 'baseline', mb: 0.75 }}
        spacing={1}
      >
        <Typography variant="body2" color="text.primary" sx={{ fontWeight: 600 }}>
          Créditos de IA
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {`${formatNumber(used)} / ${formatNumber(limit)}`}
        </Typography>
      </Stack>
      <LinearProgress
        variant="determinate"
        value={percent}
        color={severity.color}
        aria-label={`Créditos de IA: ${percent}% usado`}
        sx={{ height: 8, borderRadius: 4 }}
      />
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
        Una sola bolsa para todas las funciones. Te quedan {formatNumber(credits?.remaining)}{' '}
        {aiQuotaHorizon(credits?.allowance?.mode)}.
      </Typography>

      {/* El checkout le prometió el número del plan: sin esto, un tope más bajo se lee
          como un error de facturación. */}
      {motivo && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
          {motivo}
        </Typography>
      )}
    </Box>
  )
}

const MetricMeter = ({ metric, data, allowanceMode }) => {
  const used = Number(data?.used || 0)
  const limit = Number(data?.limit || 0)
  const severity = getSeverity(used, limit, { unlimited: Boolean(data?.unlimited) })
  const percent = data?.unlimited
    ? 0
    : limit
      ? Math.min(100, Math.round((used / limit) * 100))
      : 100

  return (
    <Box>
      <Stack
        direction="row"
        sx={{ justifyContent: 'space-between', alignItems: 'baseline', mb: 0.75 }}

        spacing={1}
      >
        <Typography variant="body2" color="text.primary" sx={{ fontWeight: 600 }}>
          {METRIC_TITLES[metric] || data?.label || metric}
        </Typography>

        {/* El número usa tinta de texto, no el color del medidor: el color es
            del dato, la tipografía es de la interfaz. */}
        <Typography variant="body2" color="text.secondary">
          {data?.unlimited
            ? `${formatNumber(used)} · sin límite`
            : `${formatNumber(used)} / ${formatNumber(limit)}`}
        </Typography>
      </Stack>

      {/* Sin tope no hay razón que medir, y una barra vacía se leería como
          "0% usado" contra un límite invisible. En ese caso el dato es el
          número solo, sin medidor. */}
      {!data?.unlimited && (
        <LinearProgress
          variant="determinate"
          value={percent}
          color={severity.color}
          sx={{
            height: 8,
            borderRadius: 4,
            // La pista es un paso más claro del mismo color, para que el
            // estado se lea en toda la barra y no solo en la parte llena.
            '& .MuiLinearProgress-bar': { borderRadius: 4 },
          }}
        />
      )}

      {severity.Icon && (
        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', mt: 0.75 }}>
          <severity.Icon fontSize="small" color={severity.color} sx={{ fontSize: 16 }} />
          <Typography variant="caption" color="text.secondary">
            {severity.label}
            {severity.level === 'critical' && ` — ${aiQuotaRenewal(allowanceMode)}.`}
          </Typography>
        </Stack>
      )}

      {/* Un tope MÁS BAJO que el contratado se lee como un error de
          facturación si no se dice de dónde sale. Es el propio comercio el que
          lo puso, así que se nombra el control con el que se saca. */}
      {data?.selfLimited && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
          Autolímite tuyo. Tu plan permite {formatNumber(data.planLimit)} — se cambia más abajo, en
          Cuotas.
        </Typography>
      )}

      {data?.creditCost > 0 && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
          Descuenta {data.creditCostVaries ? 'desde ' : ''}
          {formatNumber(data.creditCost)} {data.creditCost === 1 ? 'crédito' : 'créditos'} de tu
          bolsa{data.creditCostVaries ? ', más si la edición usa un motor más caro' : ''}.
        </Typography>
      )}
    </Box>
  )
}

const ByokSection = ({ credentials, onSaved, onCleared }) => {
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const handleSave = async () => {
    setBusy(true)
    setError('')

    try {
      const budget = await saveAiCredentials(apiKey.trim())
      setApiKey('')
      onSaved(budget)
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'No se pudo guardar la API key.')
    } finally {
      setBusy(false)
    }
  }

  const handleClear = async () => {
    setBusy(true)
    setError('')

    try {
      const budget = await deleteAiCredentials()
      onCleared(budget)
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'No se pudo desactivar la API key.')
    } finally {
      setBusy(false)
    }
  }

  if (!credentials?.byokAllowed) {
    return (
      <Alert severity="info" variant="outlined" sx={{ borderRadius: 2 }}>
        Tu plan no permite conectar una cuenta propia de Google.
      </Alert>
    )
  }

  if (credentials?.hasTenantKey) {
    return (
      <Stack spacing={1.5}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <CheckCircleOutlineIcon color="success" fontSize="small" />
          <Typography variant="body2" color="text.primary">
            {credentials.source === 'tenant'
              ? 'Estás usando tu propia API key. Los mensajes y análisis se facturan en tu cuenta de Google hasta que se renueve tu plan.'
              : 'Tu API key está lista. Se va a usar solo cuando se terminen los créditos de tu plan.'}
          </Typography>
        </Stack>

        {error && (
          <Alert severity="error" variant="outlined" sx={{ borderRadius: 2 }}>
            {error}
          </Alert>
        )}

        <Box>
          <Button
            variant="outlined"
            color="inherit"
            size="small"
            onClick={handleClear}
            disabled={busy}
            sx={{ borderRadius: 2, textTransform: 'none' }}
          >
            {busy ? 'Quitando...' : 'Quitar mi API key'}
          </Button>
        </Box>
      </Stack>
    )
  }

  return (
    <Stack spacing={1.5}>
      <Typography variant="body2" color="text.secondary">
        Cuando se terminen tus créditos podés seguir con tu propia cuenta de Google hasta que se
        renueve tu plan: mensajes y análisis se facturan ahí. Los fondos y los análisis de mercado
        esperan a la renovación. Con una cuenta gratuita, Google puede usar el contenido para
        mejorar sus productos. La key se guarda cifrada y no se vuelve a mostrar.{' '}
        <Link href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">
          Obtener una API key
        </Link>
      </Typography>

      {error && (
        <Alert severity="error" variant="outlined" sx={{ borderRadius: 2 }}>
          {error}
        </Alert>
      )}

      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
        <TextField
          fullWidth
          size="small"
          type="password"
          label="API key de Google AI"
          placeholder="AIza..."
          value={apiKey}
          onChange={event => setApiKey(event.target.value)}
          autoComplete="off"
        />
        <Button
          variant="contained"
          onClick={handleSave}
          disabled={busy || !apiKey.trim()}
          startIcon={busy ? <CircularProgress size={16} color="inherit" /> : <KeyOutlinedIcon />}
          sx={{ borderRadius: 2, textTransform: 'none', whiteSpace: 'nowrap' }}
        >
          {busy ? 'Verificando...' : 'Conectar'}
        </Button>
      </Stack>
    </Stack>
  )
}

const AiBudgetPanel = () => {
  const [budget, setBudget] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')

    try {
      setBudget(await getAiBudget())
    } catch (err) {
      console.error('[AI_BUDGET_LOAD_ERROR]', err)
      setError(
        err?.response?.data?.message || err?.message || 'No se pudo cargar el consumo de IA.',
      )
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const metrics = useMemo(() => {
    if (!budget?.metrics) return []

    return METRIC_ORDER.filter(metric => budget.metrics[metric]).map(metric => ({
      metric,
      data: budget.metrics[metric],
    }))
  }, [budget])

  if (loading) {
    return (
      <Stack sx={{ alignItems: 'center', py: 3 }}>
        <CircularProgress size={24} />
      </Stack>
    )
  }

  if (error) {
    return (
      <Alert severity="error" variant="outlined" sx={{ borderRadius: 2 }}>
        {error}
      </Alert>
    )
  }

  if (!budget) return null

  const usingOwnKey = budget.credentials?.source === 'tenant'

  return (
    <Stack spacing={2.5}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }} useFlexGap>
        <Chip
          size="small"
          label={`Plan ${getPlanName(budget.plan)}`}
          color="primary"
          variant="outlined"
        />
        <Chip size="small" label={`Período ${budget.period}`} variant="outlined" />
        {usingOwnKey && (
          <Chip
            size="small"
            color="success"
            variant="outlined"
            icon={<KeyOutlinedIcon />}
            label="API key propia"
          />
        )}
        {costoMostradoUsd(budget) > 0 && (
          // PESOS ADELANTE Y DÓLARES ATRÁS, igual que la pantalla de
          // plataforma: el comercio decide en la moneda en la que cobra.
          //
          // La leyenda decía «estimación sobre los tokens consumidos» y era
          // falsa — los tokens pueden ser una fracción mínima del total. Ahora
          // dice de dónde sale de verdad, y el detalle está abajo.
          //
          // EL CARTEL NUNCA PUEDE DECIR CERO. Solo aparece cuando el costo es
          // mayor que cero, así que un «$ 0» es siempre un error de formato, no
          // un dato: es el mismo defecto que este cambio vino a corregir
          // (toFixed(2) sobre 0,004776). Si la conversión no está disponible
          // —respuesta vieja, cotización ausente— cae a dólares con decimales
          // en vez de mostrar pesos en cero.
          <Tooltip title={leyendaDelCosto(budget)}>
            <Chip size="small" variant="outlined" label={`≈ ${etiquetaDelCosto(budget)}`} />
          </Tooltip>
        )}
      </Stack>

      {!budget.subscription?.entitled && (
        <Alert severity="warning" variant="outlined" sx={{ borderRadius: 2 }}>
          Las funciones de IA están pausadas porque la suscripción no está al día. El resto de la
          tienda sigue funcionando con normalidad.
        </Alert>
      )}

      {usingOwnKey ? (
        <Alert severity="success" variant="outlined" sx={{ borderRadius: 2 }}>
          Se terminaron los créditos de tu plan. Los mensajes y análisis corren por tu cuenta de
          Google hasta que se renueve. Los fondos y los análisis de mercado esperan a la renovación.
        </Alert>
      ) : null}

      {/* Sin esto, el comercio sin clave solo ve la barra en rojo y el rechazo, y no
          sabe que tiene una salida para seguir hoy. `planExhausted` viene con la misma
          regla con la que el medidor pasa a su clave. Con la suscripción sin pagar o la
          IA suspendida no es una salida: el medidor corta antes de llegar a su clave. */}
      {!usingOwnKey &&
      budget.subscription?.entitled &&
      !budget.suspended &&
      budget.credits?.planExhausted &&
      budget.credentials?.byokAllowed &&
      !budget.credentials?.hasTenantKey ? (
        <Alert severity="warning" variant="outlined" sx={{ borderRadius: 2 }}>
          Se terminaron los créditos de tu plan. Para seguir usando la IA ahora, conectá tu propia
          API key de Google más abajo: lo que uses se factura en tu cuenta de Google hasta que se
          renueve el plan. Los fondos y los análisis de mercado esperan a la renovación.
        </Alert>
      ) : null}

      {budget.credits && <CreditMeter credits={budget.credits} />}

      <Stack spacing={2.25}>
        {metrics.map(({ metric, data }) => (
          <MetricMeter
            key={metric}
            metric={metric}
            data={data}
            allowanceMode={budget.credits?.allowance?.mode}
          />
        ))}
      </Stack>

      {budget.breakdown && (
        <>
          <Divider />
          <DesgloseDeGasto
            breakdown={budget.breakdown}
            usdToArs={budget.usdToArs}
            isByok={esByok(budget)}
          />
        </>
      )}

      <Divider />

      <ByokSection credentials={budget.credentials} onSaved={setBudget} onCleared={setBudget} />
    </Stack>
  )
}

export default AiBudgetPanel
