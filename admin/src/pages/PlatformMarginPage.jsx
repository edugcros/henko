// 📁 src/pages/PlatformMarginPage.jsx
//
// Margen de HENKO por comercio (Bloque 6 lo calcula, Bloque 8A le da
// pantalla). Sin entrada en el menú lateral a propósito — el gate real es
// server-side (requirePlatformOwner), esta pantalla solo maneja el 403 con
// un mensaje claro en vez de un error sin manejar.

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  FormControl,
  InputLabel,
  LinearProgress,
  MenuItem,
  Paper,
  Select,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
  useMediaQuery,
} from '@mui/material'
import { getPlatformMarginReport } from '../services/platformService'
import { PLAN_PRESENTATION } from '../constants/plans'

/**
 * @typedef {Object} PlatformMarginTenant
 * @property {string} [tenantId]
 * @property {string} [name]
 * @property {string} [plan]
 * @property {string} [status]
 * @property {number|string|null} [planPriceArs]
 * @property {number|string|null} [chargedPriceArs]
 * @property {number|string|null} [taxesAndFeesArs]
 * @property {number|string|null} [aiCostArs]
 * @property {number|string|null} [communicationsCostArs]
 * @property {number|string|null} [aiBudgetArs]
 * @property {number|string|null} [communicationsBudgetArs]
 * @property {number|string|null} [includedVariableBenefitsBudgetArs]
 * @property {number|string|null} [variableBenefitsCostArs]
 * @property {number|string|null} [variableBenefitsUtilizationPercent]
 * @property {boolean} [aiBudgetExceeded]
 * @property {boolean} [communicationsBudgetExceeded]
 * @property {boolean} [variableBenefitsBudgetExceeded]
 * @property {number|string|null} [estimatedMarginArs]
 * @property {number|string|null} [marginPercent]
 * @property {boolean} [unprofitable]
 */

/**
 * @typedef {Object} PlatformMarginReport
 * @property {string} [period]
 * @property {PlatformMarginTenant[]} [tenants]
 * @property {Object<string, number|string|null>} [totals]
 * @property {Object<string, number|string|null>} [lifecycle]
 * @property {string[]} [notes]
 */

/**
 * @typedef {Object} TileProps
 * @property {string} title
 * @property {import('react').ReactNode} value
 * @property {string} [hint]
 * @property {'default'|'danger'} [tone]
 * @property {boolean} [big]
 */

const BRAND = {
  ink: '#050b1f',
  blue: '#0b6bff',
  paper: '#f4f7ff',
  line: '#dfe6fb',
  muted: '#55618a',
  danger: '#b42318',
  dangerSoft: '#fdeceb',
}

const DISPLAY_FONT = 'Montserrat, Roboto, ui-sans-serif, system-ui, sans-serif'

const PANEL_SX = { borderRadius: 4, borderColor: BRAND.line, boxShadow: 'none', bgcolor: '#fff' }

// El reporte está en pesos: HENKO cobra en pesos, y convertir el precio a
// dólares para emparejarlo con los costos era lo que hacía que el margen se
// corriera solo cada vez que se movía el cambio. Ahora se convierten los
// COSTOS, que sí llegan en dólares, y el tipo de cambio usado viene en la
// respuesta.
/**
 * @param {number|string|null|undefined} value
 * @param {string} [sinDato]
 */
export const formatArs = (value, sinDato = '—') => {
  if (value === null || value === undefined) return sinDato

  const numericValue = Number(value)

  if (!Number.isFinite(numericValue)) return sinDato

  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(numericValue)
}

// Un plan sin precio no es «a medida»: es un plan al que el dueño todavía no le
// cargó el precio en el panel, y mientras esté así no se puede contratar.
/**
 * @param {number|string|null|undefined} value
 */
const formatPlanPrice = value => formatArs(value, 'Sin precio cargado')

// Lo que paga el comercio según Mercado Pago, que puede no ser el catálogo: quien
// se suscribió antes de un aumento sigue con su cuota. Sin ese dato, el catálogo.
/**
 * @param {PlatformMarginTenant} tenant
 */
const chargedText = tenant => formatPlanPrice(tenant.chargedPriceArs ?? tenant.planPriceArs)

const STATUS_LABELS = {
  active: { label: 'Activo', color: 'success' },
  suspended: { label: 'Suspendido', color: 'warning' },
}

const planName = plan => {
  if (PLAN_PRESENTATION[plan]?.name) return PLAN_PRESENTATION[plan].name

  const clean = String(plan || '')

  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : '—'
}

/** 'YYYY-MM' (el formato del servidor) → «Octubre de 2026». Lo que no se puede leer, tal cual. */
export const formatPeriod = period => {
  const [year, month] = String(period || '')
    .split('-')
    .map(Number)

  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return period || '—'
  }

  const text = new Date(Date.UTC(year, month - 1, 15)).toLocaleDateString('es-AR', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })

  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Los últimos 12 meses, del actual hacia atrás, como 'YYYY-MM'. */
export const buildPeriodOptions = (now = new Date(), count = 12) => {
  const safeCount = Number.isInteger(count) && count > 0 ? count : 12

  return Array.from({ length: safeCount }, (_, index) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 15))
    const value = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`

    return { value, label: formatPeriod(value) }
  })
}

/**
 * @param {TileProps} props
 */
const Tile = ({ title, value, hint, tone = 'default', big = false }) => (
  <Box sx={{ p: 2, minWidth: 0 }}>
    <Typography
      component="span"
      variant="caption"
      sx={{
        display: 'block',
        color: tone === 'danger' ? BRAND.danger : BRAND.muted,
        fontWeight: 700,
        letterSpacing: '0.04em',
      }}
    >
      {title}
    </Typography>
    <Typography
      component="div"
      sx={{
        fontFamily: DISPLAY_FONT,
        fontWeight: 800,
        fontSize: big ? { xs: 22, md: 26 } : { xs: 18, md: 20 },
        lineHeight: 1.25,
        color: tone === 'danger' ? BRAND.danger : BRAND.ink,
        fontVariantNumeric: 'tabular-nums',
        overflowWrap: 'anywhere',
      }}
    >
      {value}
    </Typography>
    {hint && (
      <Typography variant="caption" sx={{ color: BRAND.muted }}>
        {hint}
      </Typography>
    )}
  </Box>
)

/**
 * @param {{title: string, children: import('react').ReactNode}} props
 */
const Section = ({ title, children }) => (
  <Box component="section" sx={{ mb: 4 }}>
    <Typography
      component="h2"
      sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 20, mb: 1.5 }}
    >
      {title}
    </Typography>
    {children}
  </Box>
)

/**
 * @param {{tenant: PlatformMarginTenant}} props
 */
const MarginCell = ({ tenant }) => (
  <Typography
    component="span"
    sx={{
      fontSize: 'inherit',
      fontWeight: tenant.unprofitable ? 800 : 500,
      color: tenant.unprofitable ? BRAND.danger : 'inherit',
      fontVariantNumeric: 'tabular-nums',
    }}
  >
    {formatArs(tenant.estimatedMarginArs)}
  </Typography>
)

/**
 * @param {PlatformMarginTenant} tenant
 */
const percentText = tenant =>
  // null = el plan no tiene precio cargado. Sin ingreso no hay porcentaje, y un
  // cero ahí se leería como "no deja nada".
  tenant.marginPercent === null || tenant.marginPercent === undefined
    ? '—'
    : `${tenant.marginPercent}%`

/**
 * @param {{tenant: PlatformMarginTenant}} props
 */
const TenantCard = ({ tenant }) => {
  const status = STATUS_LABELS[tenant.status]

  return (
    <Paper
      component="article"
      variant="outlined"
      sx={{
        ...PANEL_SX,
        p: 2,
        ...(tenant.unprofitable ? { borderColor: BRAND.danger, bgcolor: BRAND.dangerSoft } : null),
      }}
    >
      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, mb: 1.5 }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{tenant.name}</Typography>
          <Typography variant="caption" sx={{ color: BRAND.muted }}>
            {planName(tenant.plan)}
          </Typography>
        </Box>
        <Chip
          size="small"
          label={status?.label || tenant.status}
          color={status?.color || 'default'}
          sx={{ flexShrink: 0 }}
        />
      </Box>

      <Typography
        component="dl"
        variant="body2"
        sx={{
          m: 0,
          display: 'grid',
          gridTemplateColumns: 'auto 1fr',
          columnGap: 2,
          rowGap: 0.5,
          '& dt': { color: BRAND.muted, fontSize: 13 },
          '& dd': { m: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
        }}
      >
        <dt>Importe considerado para el ingreso</dt>
        <dd>{chargedText(tenant)}</dd>
        <dt>IVA y comisión</dt>
        <dd>{formatArs(tenant.taxesAndFeesArs)}</dd>
        <dt>Presupuesto variable total</dt>
        <dd>{formatArs(tenant.includedVariableBenefitsBudgetArs)}</dd>
        <dt>Presupuesto IA (60% por defecto)</dt>
        <dd>{formatArs(tenant.aiBudgetArs)}</dd>
        <dt>Costo de IA</dt>
        <dd>{formatArs(tenant.aiCostArs)}</dd>
        <dt>Presupuesto comunicaciones (5% por defecto)</dt>
        <dd>{formatArs(tenant.communicationsBudgetArs)}</dd>
        <dt>Comunicaciones estimadas</dt>
        <dd>{formatArs(tenant.communicationsCostArs)}</dd>
        <dt>Costo variable consumido</dt>
        <dd>{formatArs(tenant.variableBenefitsCostArs)}</dd>
        <dt>Uso del presupuesto variable</dt>
        <dd>
          {tenant.variableBenefitsUtilizationPercent == null
            ? '—'
            : `${tenant.variableBenefitsUtilizationPercent}%`}
          {tenant.variableBenefitsBudgetExceeded ? ' · EXCEDIDO' : ''}
        </dd>
        <dt>Margen de contribución</dt>
        <dd>
          {tenant.estimatedMarginArs === null || tenant.estimatedMarginArs === undefined ? (
            '—'
          ) : (
            <>
              <MarginCell tenant={tenant} /> · {percentText(tenant)}
            </>
          )}
        </dd>
      </Typography>
    </Paper>
  )
}

function PlanSummaryCard({ plan, group }) {
  const fields = [
    ['Comercios en el plan', group.tenantCount ?? 0],
    ['Suscripciones con ingreso estimado', group.revenueRecognizedSubscriptionCount ?? 0],
    [
      'Ingreso bruto promedio por suscripción',
      group.averageGrossRevenuePerRevenueRecognizedSubscriptionArs == null
        ? '—'
        : formatArs(group.averageGrossRevenuePerRevenueRecognizedSubscriptionArs),
    ],
    ['Ingreso bruto estimado', formatArs(group.grossPlanRevenueArs)],
    ['Ingreso neto estimado', formatArs(group.netPlanRevenueArs)],
    ['Presupuesto variable total', formatArs(group.includedVariableBenefitsBudgetArs)],
    ['Presupuesto asignado a IA', formatArs(group.aiBudgetArs)],
    ['Costo de IA para HENKO', formatArs(group.aiCostArs)],
    ['Presupuesto asignado a comunicaciones', formatArs(group.communicationsBudgetArs)],
    ['Comunicaciones estimadas', formatArs(group.communicationsCostArs)],
    ['Costo variable total', formatArs(group.variableBenefitsCostArs)],
    [
      'Uso del presupuesto variable',
      group.variableBenefitsUtilizationPercent == null
        ? '—'
        : `${group.variableBenefitsUtilizationPercent}%`,
    ],
    ['Comercios excedidos en IA', group.aiBudgetExceededCount ?? 0],
    ['Comercios excedidos en comunicaciones', group.communicationsBudgetExceededCount ?? 0],
    ['Comercios excedidos del presupuesto total', group.variableBenefitsBudgetExceededCount ?? 0],
    ['Margen de contribución', formatArs(group.contributionMarginArs)],
    [
      'Margen de contribución (%)',
      group.contributionMarginPercent == null ? '—' : `${group.contributionMarginPercent}%`,
    ],
    ['Infraestructura y almacenamiento asignados', formatArs(group.sharedFixedCostAllocationArs)],
    ['Resultado operativo del plan', formatArs(group.operatingResultArs)],
    [
      'Resultado operativo (%)',
      group.operatingResultPercent == null ? '—' : `${group.operatingResultPercent}%`,
    ],
    [
      'Costo de IA promedio por suscripción con ingreso',
      group.averageAiCostPerRevenueRecognizedSubscriptionArs == null
        ? '—'
        : formatArs(group.averageAiCostPerRevenueRecognizedSubscriptionArs),
    ],
    [
      'Margen de contribución promedio por suscripción con ingreso',
      group.averageContributionMarginPerRevenueRecognizedSubscriptionArs == null
        ? '—'
        : formatArs(group.averageContributionMarginPerRevenueRecognizedSubscriptionArs),
    ],
  ]

  return (
    <Paper variant="outlined" sx={{ ...PANEL_SX, p: 2 }}>
      <Typography sx={{ fontWeight: 800, mb: 1 }}>{planName(plan)}</Typography>
      <Box
        component="dl"
        sx={{
          m: 0,
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) auto',
          gap: 1,
          '& dt': { color: BRAND.muted, fontSize: 13 },
          '& dd': { m: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
        }}
      >
        {fields.map(([label, value]) => (
          <React.Fragment key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </React.Fragment>
        ))}
      </Box>
    </Paper>
  )
}

export default function PlatformMarginPage() {
  const isNarrow = useMediaQuery('(max-width:600px)')
  const baseOptions = useMemo(() => buildPeriodOptions(), [])

  const [period, setPeriod] = useState('')
  const [loading, setLoading] = useState(true)
  const [forbidden, setForbidden] = useState(false)
  const [error, setError] = useState('')
  /** @type {[PlatformMarginReport|null, import('react').Dispatch<import('react').SetStateAction<PlatformMarginReport|null>>]} */
  const [report, setReport] = useState(null)
  const [onlyLosing, setOnlyLosing] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false

    const load = async () => {
      setLoading(true)
      setError('')
      setForbidden(false)

      try {
        // Sin período pide el mes actual (el servidor lo resuelve).
        const data = period
          ? await getPlatformMarginReport(period)
          : await getPlatformMarginReport()
        if (!cancelled) setReport(data)
      } catch (err) {
        if (cancelled) return

        if (err?.response?.status === 403) {
          setForbidden(true)
        } else {
          const message = err?.response?.data?.message
          setError(
            typeof message === 'string' && message.trim()
              ? message
              : 'No se pudo cargar el reporte de margen.',
          )
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()
    return () => {
      cancelled = true
    }
  }, [period, reloadKey])

  const retry = useCallback(() => setReloadKey(key => key + 1), [])

  if (loading && !report) {
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, py: 10 }}>
        <CircularProgress />
        <Typography color="text.secondary">Cargando el reporte de margen…</Typography>
      </Box>
    )
  }

  if (forbidden) {
    return (
      <Box sx={{ maxWidth: 480, mx: 'auto', mt: 8, px: 2 }}>
        <Alert severity="warning">No tenés acceso a este reporte.</Alert>
      </Box>
    )
  }

  if (error) {
    return (
      <Box sx={{ maxWidth: 480, mx: 'auto', mt: 8, px: 2 }}>
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={retry}>
              Reintentar
            </Button>
          }
        >
          {error}
        </Alert>
      </Box>
    )
  }

  const tenants = Array.isArray(report?.tenants) ? report.tenants : []
  const totals = report?.totals && typeof report.totals === 'object' ? report.totals : {}
  const lifecycle =
    report?.lifecycle && typeof report.lifecycle === 'object' ? report.lifecycle : {}
  const notes = Array.isArray(report?.notes) ? report.notes : []
  const losingCount = totals.unprofitableCount || 0
  const visibleTenants = onlyLosing ? tenants.filter(tenant => tenant.unprofitable) : tenants
  const infraCostArs = Number(totals.infraCostArs ?? 0)
  const storageCostArs = Number(totals.storageCostArs ?? 0)
  const totalInfraCostArs =
    Number.isFinite(infraCostArs) && Number.isFinite(storageCostArs)
      ? infraCostArs + storageCostArs
      : null
  const marginIsNegative = Number(totals.totalEstimatedMarginArs) < 0
  // Si el servidor devuelve un mes fuera de los últimos doce, igual tiene que poder elegirse.
  const periodOptions =
    report?.period && !baseOptions.some(option => option.value === report.period)
      ? [...baseOptions, { value: report.period, label: formatPeriod(report.period) }]
      : baseOptions

  return (
    <Box sx={{ p: { xs: 2, md: 4 }, maxWidth: 1280, mx: 'auto' }}>
      <Box
        component="header"
        sx={{
          display: 'flex',
          flexDirection: { xs: 'column', sm: 'row' },
          justifyContent: 'space-between',
          alignItems: { xs: 'stretch', sm: 'flex-end' },
          gap: 2,
          mb: 4,
        }}
      >
        <Box>
          <Typography
            variant="overline"
            sx={{ color: BRAND.blue, fontWeight: 700, letterSpacing: '0.16em' }}
          >
            PLATAFORMA
          </Typography>
          <Typography
            component="h1"
            sx={{
              fontFamily: DISPLAY_FONT,
              fontWeight: 800,
              fontSize: { xs: 26, md: 34 },
              letterSpacing: '-0.02em',
              lineHeight: 1.15,
            }}
          >
            Rentabilidad de HENKO por comercio
          </Typography>
          <Typography color="text.secondary" sx={{ mt: 0.5 }}>
            Período: {formatPeriod(report?.period)}
            {totals.usdToArsRate
              ? ` · costos en dólares pasados a pesos a ${formatArs(totals.usdToArsRate)} por dólar`
              : ''}
          </Typography>
        </Box>

        <FormControl size="small" sx={{ minWidth: { sm: 220 } }}>
          <InputLabel id="margen-periodo-label">Período</InputLabel>
          <Select
            labelId="margen-periodo-label"
            label="Período"
            value={period || report?.period || ''}
            onChange={event => setPeriod(event.target.value)}
          >
            {periodOptions.map(option => (
              <MenuItem key={option.value} value={option.value}>
                {option.label}
              </MenuItem>
            ))}
          </Select>
        </FormControl>
      </Box>

      {loading && <LinearProgress sx={{ mb: 2, borderRadius: 1 }} />}

      <Alert severity="info" sx={{ mb: 3, borderRadius: 3 }}>
        Este reporte es una <strong>estimación gerencial</strong>, no una conciliación contable. Los
        ingresos se estiman desde suscripciones activas y los importes informados por Mercado Pago;
        los costos de IA, comunicaciones, infraestructura y almacenamiento se calculan con registros
        de consumo y tarifas configuradas. Las facturas y los pagos acreditados deben conciliarse
        por separado.
      </Alert>

      {totals.usdToArsRateVerified === false && (
        <Alert severity="warning" sx={{ mb: 3, borderRadius: 3 }}>
          La cotización USD/ARS usada no está verificada contra una fuente oficial. Los importes en
          pesos y los márgenes que dependen de costos en dólares deben leerse como estimaciones.
          Fuente: {totals.usdToArsRateSource || 'sin fuente'}.
          {totals.usdToArsRateEffectiveDate
            ? ` Fecha efectiva: ${totals.usdToArsRateEffectiveDate}.`
            : ''}
          {totals.usdToArsRateEffectiveAgeDays != null
            ? ` Antigüedad: ${totals.usdToArsRateEffectiveAgeDays} días (máximo vigente: ${totals.usdToArsRateMaxEffectiveAgeDays ?? 7}).`
            : ''}
        </Alert>
      )}

      {Number(totals.unpricedTenantCount) > 0 && (
        <Alert severity="warning" sx={{ mb: 3, borderRadius: 3 }}>
          Hay {totals.unpricedTenantCount}{' '}
          {totals.unpricedTenantCount === 1 ? 'comercio' : 'comercios'} sin precio cobrable en este
          período. HENKO igualmente asumió {formatArs(totals.unpricedTenantCostArs)} de costos
          variables para atenderlos; ese importe se descuenta del resultado global, aunque no exista
          un margen individual calculable contra un ingreso inexistente.
        </Alert>
      )}

      <Paper
        component="section"
        aria-label="Totales del período"
        variant="outlined"
        sx={{ ...PANEL_SX, mb: 3, overflow: 'hidden' }}
      >
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: {
              xs: 'repeat(2, 1fr)',
              md: 'repeat(3, 1fr)',
              lg: 'repeat(4, 1fr)',
            },
          }}
        >
          <Tile
            title="Comercios"
            value={totals.tenantCount ?? 0}
            hint="Comercios no eliminados con actividad o suscripción"
          />
          <Tile
            title="Ingreso bruto estimado"
            value={formatArs(totals.totalPlanRevenueArs)}
            hint={`IVA y comisión estimados: ${formatArs(totals.totalTaxesAndFeesArs)}. No equivale a cobros conciliados.`}
          />
          <Tile
            title="Ingreso neto estimado"
            value={formatArs(totals.totalNetPlanRevenueArs)}
            hint="Ingreso bruto menos IVA incluido y comisión de Mercado Pago"
          />
          {/* El gasto de IA representa el costo imputado a la key de HENKO,
              con impuestos estimados del proveedor; no incluye BYOK. */}
          <Tile
            title="Presupuesto variable total"
            value={formatArs(totals.totalVariableBenefitsBudgetArs)}
            hint={`Objetivo total: ${Math.round(Number(totals.includedRevenueShare || 0) * 100)}% del ingreso neto; máximo 70%`}
          />
          <Tile
            title="Costo de IA para HENKO"
            value={formatArs(totals.totalAiCostArs)}
            hint={
              totals.deletedTenantsAiCostArs > 0
                ? `Incluye impuestos estimados y ${formatArs(totals.deletedTenantsAiCostArs)} de comercios dados de baja`
                : 'Incluye impuestos estimados del proveedor; no incluye consumo BYOK'
            }
          />
          <Tile
            title="Comunicaciones estimadas"
            value={formatArs(totals.totalCommunicationsCostArs)}
            hint={
              totals.deletedTenantsCommunicationsCostArs > 0
                ? `Incluye ${formatArs(totals.deletedTenantsCommunicationsCostArs)} de comercios dados de baja`
                : 'Envíos medidos por volumen × tarifa configurada'
            }
          />
          <Tile
            title="Costo variable total (IA + comunicaciones)"
            value={formatArs(totals.totalVariableBenefitsCostArs)}
            hint={`${Number(totals.variableBenefitsBudgetExceededCount || 0)} comercios exceden el presupuesto total`}
            tone={
              Number(totals.variableBenefitsBudgetExceededCount || 0) > 0 ? 'danger' : 'default'
            }
          />
          <Tile
            title="Infraestructura + almacenamiento"
            value={formatArs(totalInfraCostArs)}
            hint="Costo compartido estimado; se distribuye entre planes para comparar"
          />
          <Tile
            title="Margen de contribución total"
            value={formatArs(totals.totalContributionMarginArs)}
            hint="Ingreso neto menos IA y comunicaciones; antes de costos compartidos e históricos"
          />
          <Tile
            title="Resultado operativo estimado"
            value={formatArs(totals.totalEstimatedMarginArs)}
            hint="Margen de contribución menos costos históricos y costos fijos compartidos"
            tone={marginIsNegative ? 'danger' : 'default'}
            big
          />
        </Box>
      </Paper>

      <Section title="Rentabilidad por plan">
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          El margen de contribución resta IA y comunicaciones de todos los comercios del plan. El
          resultado operativo también descuenta la parte de infraestructura y almacenamiento
          asignada según la proporción del ingreso neto reconocido. Los costos históricos de
          comercios eliminados y los costos fijos que no pudieron asignarse se descuentan del
          resultado global, no de un plan actual. Históricos no asignados:{' '}
          {formatArs(totals.unallocatedHistoricalCostsArs)} · Costos fijos sin asignar:{' '}
          {formatArs(totals.unallocatedSharedFixedCostsArs)}.
        </Typography>
        {isNarrow ? (
          <Stack spacing={1.5}>
            {Object.entries(totals.byPlan || {})
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([plan, group]) => (
                <PlanSummaryCard key={plan} plan={plan} group={group} />
              ))}
            {!Object.keys(totals.byPlan || {}).length && (
              <Paper variant="outlined" sx={{ ...PANEL_SX, p: 3, textAlign: 'center' }}>
                <Typography color="text.secondary">
                  Sin datos de rentabilidad por plan para este período.
                </Typography>
              </Paper>
            )}
          </Stack>
        ) : (
          <TableContainer
            component={Paper}
            variant="outlined"
            sx={{ ...PANEL_SX, overflowX: 'auto' }}
          >
            <Table size="small" sx={{ minWidth: 2020 }}>
              <TableHead>
                <TableRow>
                  {[
                    ['Plan', 'left'],
                    ['Comercios / suscripciones con ingreso', 'right'],
                    ['Ingreso bruto promedio / suscripción', 'right'],
                    ['Ingreso bruto', 'right'],
                    ['Ingreso neto', 'right'],
                    ['Presupuesto variable total', 'right'],
                    ['Presupuesto IA', 'right'],
                    ['Costo de IA para HENKO', 'right'],
                    ['Presupuesto comunicaciones', 'right'],
                    ['Comunicaciones estimadas', 'right'],
                    ['Costo variable total', 'right'],
                    ['Uso presupuesto variable', 'right'],
                    ['Excedidos del total', 'right'],
                    ['Margen de contribución', 'right'],
                    ['Margen de contribución (%)', 'right'],
                    ['Infraestructura + almacenamiento asignados', 'right'],
                    ['Resultado operativo estimado', 'right'],
                    ['Resultado operativo (%)', 'right'],
                    ['Costo IA promedio / suscripción', 'right'],
                    ['Margen de contribución promedio / suscripción', 'right'],
                  ].map(([label, align]) => (
                    <TableCell
                      key={label}
                      align={align}
                      sx={{ fontWeight: 700, bgcolor: BRAND.paper }}
                    >
                      {label}
                    </TableCell>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody>
                {Object.entries(totals.byPlan || {})
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([plan, group]) => (
                    <TableRow key={plan}>
                      <TableCell sx={{ fontWeight: 700 }}>{planName(plan)}</TableCell>
                      <TableCell align="right">
                        <Typography variant="body2" sx={{ fontWeight: 600 }}>
                          {group.tenantCount ?? 0}
                        </Typography>
                        <Typography variant="caption" color="text.secondary">
                          {group.revenueRecognizedSubscriptionCount ??
                            group.activeSubscriptionCount ??
                            0}{' '}
                          con ingreso estimado
                        </Typography>
                      </TableCell>
                      <TableCell align="right">
                        {group.averageGrossRevenuePerRevenueRecognizedSubscriptionArs == null
                          ? '—'
                          : formatArs(group.averageGrossRevenuePerRevenueRecognizedSubscriptionArs)}
                      </TableCell>
                      <TableCell align="right">{formatArs(group.grossPlanRevenueArs)}</TableCell>
                      <TableCell align="right">{formatArs(group.netPlanRevenueArs)}</TableCell>
                      <TableCell align="right">
                        {formatArs(group.includedVariableBenefitsBudgetArs)}
                      </TableCell>
                      <TableCell align="right">{formatArs(group.aiBudgetArs)}</TableCell>
                      <TableCell align="right">{formatArs(group.aiCostArs)}</TableCell>
                      <TableCell align="right">
                        {formatArs(group.communicationsBudgetArs)}
                      </TableCell>
                      <TableCell align="right">{formatArs(group.communicationsCostArs)}</TableCell>
                      <TableCell align="right">
                        {formatArs(group.variableBenefitsCostArs)}
                      </TableCell>
                      <TableCell align="right">
                        {group.variableBenefitsUtilizationPercent == null
                          ? '—'
                          : `${group.variableBenefitsUtilizationPercent}%`}
                      </TableCell>
                      <TableCell align="right">
                        {group.variableBenefitsBudgetExceededCount ?? 0}
                      </TableCell>
                      <TableCell align="right">{formatArs(group.contributionMarginArs)}</TableCell>
                      <TableCell align="right">
                        {group.contributionMarginPercent == null
                          ? '—'
                          : `${group.contributionMarginPercent}%`}
                      </TableCell>
                      <TableCell align="right">
                        {formatArs(group.sharedFixedCostAllocationArs)}
                      </TableCell>
                      <TableCell
                        align="right"
                        sx={{
                          fontWeight: 700,
                          color: Number(group.operatingResultArs) < 0 ? BRAND.danger : 'inherit',
                        }}
                      >
                        {formatArs(group.operatingResultArs)}
                      </TableCell>
                      <TableCell align="right">
                        {group.operatingResultPercent == null
                          ? '—'
                          : `${group.operatingResultPercent}%`}
                      </TableCell>
                      <TableCell align="right">
                        {group.averageAiCostPerRevenueRecognizedSubscriptionArs == null
                          ? '—'
                          : formatArs(group.averageAiCostPerRevenueRecognizedSubscriptionArs)}
                      </TableCell>
                      <TableCell align="right">
                        {group.averageContributionMarginPerRevenueRecognizedSubscriptionArs == null
                          ? '—'
                          : formatArs(
                              group.averageContributionMarginPerRevenueRecognizedSubscriptionArs,
                            )}
                      </TableCell>
                    </TableRow>
                  ))}
                {!Object.keys(totals.byPlan || {}).length && (
                  <TableRow>
                    <TableCell colSpan={20} align="center" sx={{ py: 3, color: 'text.secondary' }}>
                      Sin datos de rentabilidad por plan para este período.
                    </TableCell>
                  </TableRow>
                )}
                <TableRow sx={{ bgcolor: BRAND.paper }}>
                  <TableCell colSpan={7} sx={{ fontWeight: 700 }}>
                    Total de planes actuales
                  </TableCell>
                  <TableCell align="right">{formatArs(totals.totalAiCostArs)}</TableCell>
                  <TableCell align="right">—</TableCell>
                  <TableCell align="right">
                    {formatArs(totals.totalCommunicationsCostArs)}
                  </TableCell>
                  <TableCell align="right">
                    {formatArs(totals.totalVariableBenefitsCostArs)}
                  </TableCell>
                  <TableCell align="right">—</TableCell>
                  <TableCell align="right">
                    {totals.variableBenefitsBudgetExceededCount ?? 0}
                  </TableCell>
                  <TableCell align="right" sx={{ fontWeight: 700 }}>
                    {formatArs(totals.totalContributionMarginArs)}
                  </TableCell>
                  <TableCell align="right">—</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 700 }}>
                    {formatArs(totals.totalSharedFixedCostsArs)}
                  </TableCell>
                  <TableCell align="right" sx={{ fontWeight: 700 }}>
                    {formatArs(
                      Number(totals.totalContributionMarginArs || 0) -
                        Number(totals.totalSharedFixedCostsArs || 0),
                    )}
                  </TableCell>
                  <TableCell align="right">—</TableCell>
                  <TableCell align="right">—</TableCell>
                  <TableCell align="right">—</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Section>

      {/* Cuántos cuestan más de lo que pagan. Es la primera pregunta al abrir
          esta pantalla, y contarlos a ojo sobre la tabla no escala. Solo
          aparece cuando hay alguno: un cero permanente es ruido. */}
      {losingCount > 0 && (
        <Paper
          variant="outlined"
          role="alert"
          sx={{
            ...PANEL_SX,
            mb: 3,
            borderColor: BRAND.danger,
            bgcolor: BRAND.dangerSoft,
            display: 'flex',
            flexDirection: { xs: 'column', sm: 'row' },
            alignItems: { sm: 'center' },
            justifyContent: 'space-between',
            gap: 1,
          }}
        >
          <Tile
            title="Pierden plata"
            value={losingCount}
            tone="danger"
            hint={`${formatArs(totals.unprofitableLossArs)} en total`}
          />
          <Box sx={{ px: 2, pb: { xs: 2, sm: 0 } }}>
            <Button
              variant={onlyLosing ? 'contained' : 'outlined'}
              color="error"
              onClick={() => setOnlyLosing(value => !value)}
              aria-pressed={onlyLosing}
              sx={{ textTransform: 'none', fontWeight: 700, borderRadius: 3 }}
            >
              {onlyLosing ? 'Ver todos los comercios' : 'Ver solo los que pierden plata'}
            </Button>
          </Box>
        </Paper>
      )}

      <Section title="Ciclo de vida de comercios">
        <Paper variant="outlined" sx={{ ...PANEL_SX, overflow: 'hidden' }}>
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: 'repeat(2, 1fr)', md: 'repeat(5, 1fr)' },
            }}
          >
            <Tile title="Altas este período" value={lifecycle.newTenantsInPeriod ?? '—'} />
            <Tile title="Comercios activos" value={lifecycle.activeTenantsCount ?? 0} />
            <Tile title="Comercios suspendidos" value={lifecycle.suspendedTenantsCount ?? 0} />
            <Tile
              title="Bajas (aprox., este período)"
              value={lifecycle.deletedInPeriodApprox ?? '—'}
            />
            <Tile title="Con suscripción activa" value={lifecycle.activeSubscriptionCount ?? 0} />
          </Box>
        </Paper>
      </Section>

      <Section title="Por comercio">
        {isNarrow ? (
          visibleTenants.length ? (
            <Stack spacing={1.5}>
              {visibleTenants.map(tenant => (
                <TenantCard key={tenant.tenantId} tenant={tenant} />
              ))}
            </Stack>
          ) : (
            <Paper variant="outlined" sx={{ ...PANEL_SX, p: 4, textAlign: 'center' }}>
              <Typography color="text.secondary">Sin datos para este período.</Typography>
            </Paper>
          )
        ) : (
          <TableContainer
            component={Paper}
            variant="outlined"
            sx={{ ...PANEL_SX, overflowX: 'auto' }}
          >
            <Table size="small" sx={{ minWidth: 1580 }}>
              <TableHead>
                <TableRow>
                  {[
                    ['Comercio', 'left'],
                    ['Plan', 'left'],
                    ['Estado', 'left'],
                    ['Importe considerado para el ingreso', 'right'],
                    // Sin esta columna la fila no cierra: el margen sale de lo que
                    // queda después del IVA y la comisión, no de la cuota entera.
                    ['IVA y comisión', 'right'],
                    ['Presupuesto variable', 'right'],
                    ['Costo de IA', 'right'],
                    ['Comunicaciones estimadas', 'right'],
                    ['Costo variable total', 'right'],
                    ['Uso presupuesto (%)', 'right'],
                    ['Margen contribución (ARS)', 'right'],
                    // El margen en pesos no dice si el comercio es rentable: uno que
                    // deja $8.000 sobre un plan de $10.000 y otro que deja lo mismo
                    // sobre uno de $40.000 son negocios distintos y en la columna de
                    // pesos se ven idénticos.
                    ['Margen sobre cobro (%)', 'right'],
                  ].map(([label, align]) => (
                    <TableCell
                      key={label}
                      align={align}
                      sx={{
                        fontWeight: 700,
                        color: BRAND.muted,
                        fontSize: '0.75rem',
                        textTransform: 'uppercase',
                        letterSpacing: '0.06em',
                        bgcolor: BRAND.paper,
                        borderColor: BRAND.line,
                      }}
                    >
                      {label}
                    </TableCell>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody>
                {visibleTenants.map(tenant => {
                  const status = STATUS_LABELS[tenant.status]

                  return (
                    <TableRow
                      key={tenant.tenantId}
                      // La fila que cuesta más de lo que paga es la única sobre la
                      // que hay que hacer algo. Sin marcarla se pierde entre las
                      // demás: en una lista larga, un negativo es una celda más.
                      sx={tenant.unprofitable ? { bgcolor: BRAND.dangerSoft } : undefined}
                    >
                      <TableCell sx={{ fontWeight: 600 }}>{tenant.name}</TableCell>
                      <TableCell>{planName(tenant.plan)}</TableCell>
                      <TableCell>
                        <Chip
                          size="small"
                          label={status?.label || tenant.status}
                          color={status?.color || 'default'}
                        />
                      </TableCell>
                      <TableCell align="right">{chargedText(tenant)}</TableCell>
                      <TableCell align="right">{formatArs(tenant.taxesAndFeesArs)}</TableCell>
                      <TableCell align="right">
                        {formatArs(tenant.includedVariableBenefitsBudgetArs)}
                      </TableCell>
                      <TableCell align="right">{formatArs(tenant.aiCostArs)}</TableCell>
                      <TableCell align="right">{formatArs(tenant.communicationsCostArs)}</TableCell>
                      <TableCell align="right">
                        {formatArs(tenant.variableBenefitsCostArs)}
                      </TableCell>
                      <TableCell align="right">
                        {tenant.variableBenefitsUtilizationPercent == null
                          ? '—'
                          : `${tenant.variableBenefitsUtilizationPercent}%`}
                        {tenant.variableBenefitsBudgetExceeded ? (
                          <Chip size="small" color="error" label="Excedido" sx={{ ml: 0.5 }} />
                        ) : null}
                      </TableCell>
                      <TableCell align="right">
                        <MarginCell tenant={tenant} />
                      </TableCell>
                      <TableCell align="right">{percentText(tenant)}</TableCell>
                    </TableRow>
                  )
                })}
                {!visibleTenants.length && (
                  <TableRow>
                    <TableCell colSpan={12} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                      Sin datos para este período.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Section>

      {notes.length > 0 && (
        <Section title="Cómo se calcula">
          <Stack spacing={1}>
            {notes.map(note => (
              <Alert key={note} severity="info" sx={{ borderRadius: 3 }}>
                {note}
              </Alert>
            ))}
          </Stack>
        </Section>
      )}
    </Box>
  )
}
