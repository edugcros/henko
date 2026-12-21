// 📁 src/pages/PlatformMarginPage.jsx
//
// Cuánto gana o pierde Henkart, en total y con cada comercio. Sin entrada en el menú lateral a
// propósito: el gate real es server-side (requirePlatformOwner), y esta pantalla solo maneja el
// 403 con un mensaje claro en vez de un error sin manejar.
//
// LA PANTALLA CONTESTA TRES PREGUNTAS, EN ESTE ORDEN
//
//   1. ¿Este mes Henkart gana o pierde, y por qué? El recorrido de la plata, renglón por renglón,
//      desde lo cobrado hasta el resultado.
//   2. ¿Con qué comercios pierde? Separados por motivo, porque cada motivo se arregla distinto:
//      el que paga y cuesta más de lo que deja, el que usa la IA sin un cobro confirmado y la
//      cuenta interna que no paga a propósito.
//   3. ¿Cómo rinde cada plan?

import React, { useCallback, useEffect, useMemo, useState } from 'react'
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
  TextField,
  Tooltip,
  Typography,
  useMediaQuery,
} from '@mui/material'
import {
  getPlatformMarginReport,
  updateFixedCost,
  updateRevenueAssumption,
} from '../services/platformService'
import {
  MARGIN_CATEGORY,
  MARGIN_CATEGORY_TEXT,
  MOTIVO_MINIMO,
  PLAN_PRESENTATION,
  classifyMarginTenant,
  motivoCorto,
  motivoSuficiente,
} from '../constants/plans'

/**
 * @typedef {Object} PlatformMarginTenant
 * @property {string} [tenantId]
 * @property {string} [name]
 * @property {string} [plan]
 * @property {string} [status]
 * @property {number|string|null} [planPriceArs]
 * @property {number|string|null} [chargedPriceArs]
 * @property {number|string|null} [recognizedPlanRevenueArs]
 * @property {number|string|null} [netPlanRevenueArs]
 * @property {number|string|null} [taxesAndFeesArs]
 * @property {number|string|null} [aiCostArs]
 * @property {number|string|null} [communicationsCostArs]
 * @property {number|string|null} [contributionMarginArs]
 * @property {number|string|null} [estimatedMarginArs]
 * @property {number|string|null} [marginPercent]
 * @property {string} [revenueBasis]
 * @property {boolean} [billingExempt]
 * @property {boolean} [unprofitable]
 */

/**
 * @typedef {Object} PlatformMarginReport
 * @property {string} [period]
 * @property {PlatformMarginTenant[]} [tenants]
 * @property {Object<string, any>} [totals]
 * @property {Object<string, number|string|null>} [lifecycle]
 * @property {string[]} [notes]
 */

// Los colores del panel. Ganancia, pérdida y advertencia van aparte del azul de la marca:
// el azul dice "esto es de Henkart", el verde y el rojo dicen "esto deja o cuesta plata".
const BRAND = {
  ink: '#050b1f',
  blue: '#0b6bff',
  blueSoft: '#eaf1ff',
  paper: '#f4f7ff',
  line: '#dfe6fb',
  muted: '#55618a',
  gain: '#067647',
  gainSoft: '#e7f6ee',
  loss: '#b42318',
  lossSoft: '#fdeceb',
  warn: '#b54708',
  warnSoft: '#fff4e5',
}

const DISPLAY_FONT = 'Montserrat, Roboto, ui-sans-serif, system-ui, sans-serif'

const PANEL_SX = { borderRadius: 4, borderColor: BRAND.line, boxShadow: 'none', bgcolor: '#fff' }

const NUMBER_SX = { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }

// El reporte está en pesos: Henkart cobra en pesos, y convertir el precio a dólares para
// emparejarlo con los costos era lo que hacía que el margen se corriera solo cada vez que se
// movía el cambio. Se convierten los COSTOS, que sí llegan en dólares, y el tipo de cambio
// usado viene en la respuesta.
//
// Sin centavos, como la pantalla de gasto de IA: el servidor redondea a pesos enteros el neto
// y cada costo, así que los dos decimales eran casi siempre «,00» y solo agregaban ruido (los
// traería únicamente un cobro de Mercado Pago con centavos, que no cambia ninguna lectura).
// El tipo de cambio sí lleva centavos: lo pide con `decimales`.
/**
 * @param {number|string|null|undefined} value
 * @param {string} [sinDato]
 * @param {number} [decimales]
 */
export const formatArs = (value, sinDato = '—', decimales = 0) => {
  if (value === null || value === undefined) return sinDato

  const numericValue = Number(value)

  if (!Number.isFinite(numericValue)) return sinDato

  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
    minimumFractionDigits: decimales,
    maximumFractionDigits: decimales,
  }).format(numericValue)
}

/** Un porcentaje con coma decimal, como el resto de los números de la pantalla. */
export const formatPercent = value => {
  if (value === null || value === undefined) return '—'

  const numericValue = Number(value)

  if (!Number.isFinite(numericValue)) return '—'

  return `${numericValue.toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`
}

// Lo que paga el comercio según Mercado Pago, que puede no ser el catálogo: quien se suscribió
// antes de un aumento sigue con su cuota. Sin ese dato, el catálogo.
const cuotaDe = tenant => tenant.chargedPriceArs ?? tenant.planPriceArs ?? null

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

const toNumber = value => {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

// ─── Por qué un comercio gana o pierde ─────────────────────────────────────────
//
// La regla y sus textos viven en constants/plans: la pantalla de gasto de IA muestra el mismo
// comercio y tiene que llamarlo igual. Acá solo se le pone color a cada categoría.

export const CATEGORY = MARGIN_CATEGORY

const CATEGORY_COLORS = {
  [CATEGORY.LOSS]: { color: BRAND.loss, soft: BRAND.lossSoft },
  [CATEGORY.UNPAID]: { color: BRAND.warn, soft: BRAND.warnSoft },
  [CATEGORY.INTERNAL]: { color: BRAND.blue, soft: BRAND.blueSoft },
  [CATEGORY.UNPRICED]: { color: BRAND.muted, soft: BRAND.paper },
  [CATEGORY.GAIN]: { color: BRAND.gain, soft: BRAND.gainSoft },
}

const CATEGORY_INFO = Object.fromEntries(
  Object.values(CATEGORY).map(category => [
    category,
    { ...MARGIN_CATEGORY_TEXT[category], ...CATEGORY_COLORS[category] },
  ]),
)

// El orden de los filtros es el de urgencia: primero lo que hay que mirar.
const FILTER_ORDER = [
  CATEGORY.LOSS,
  CATEGORY.UNPAID,
  CATEGORY.INTERNAL,
  CATEGORY.UNPRICED,
  CATEGORY.GAIN,
]

/** @param {PlatformMarginTenant} tenant */
export const classifyTenant = classifyMarginTenant

// Lo que el comercio le deja (o le cuesta) a Henkart, para ordenar de peor a mejor. Sin precio
// no hay margen, pero el costo existe: se ordena por lo que costó.
const resultadoDe = tenant =>
  tenant.estimatedMarginArs !== null && tenant.estimatedMarginArs !== undefined
    ? toNumber(tenant.estimatedMarginArs)
    : -(toNumber(tenant.aiCostArs) + toNumber(tenant.communicationsCostArs))

// ─── Piezas ────────────────────────────────────────────────────────────────────

/**
 * @param {{title: string, id: string, description?: import('react').ReactNode, action?: import('react').ReactNode, children: import('react').ReactNode}} props
 */
const Section = ({ title, id, description, action, children }) => (
  <Box component="section" aria-labelledby={id} sx={{ mb: { xs: 4, md: 5 } }}>
    <Box
      sx={{
        display: 'flex',
        flexDirection: { xs: 'column', sm: 'row' },
        justifyContent: 'space-between',
        alignItems: { xs: 'flex-start', sm: 'flex-end' },
        gap: 1.5,
        mb: 2,
      }}
    >
      <Box sx={{ minWidth: 0 }}>
        <Typography
          id={id}
          component="h2"
          sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: { xs: 19, md: 21 } }}
        >
          {title}
        </Typography>
        {description && (
          <Typography variant="body2" sx={{ color: BRAND.muted, mt: 0.5, maxWidth: 760 }}>
            {description}
          </Typography>
        )}
      </Box>
      {action}
    </Box>
    {children}
  </Box>
)

/** Etiqueta de categoría con su explicación al pasar el mouse o enfocarla. */
const CategoryChip = ({ category }) => {
  const info = CATEGORY_INFO[category]

  return (
    <Tooltip title={info.help}>
      <Chip
        size="small"
        label={info.label}
        tabIndex={0}
        sx={{
          height: 22,
          fontWeight: 700,
          color: info.color,
          bgcolor: info.soft,
          border: `1px solid ${info.color}33`,
        }}
      />
    </Tooltip>
  )
}

const StatusChip = ({ status }) => {
  const info = STATUS_LABELS[status]

  return (
    <Chip
      size="small"
      variant="outlined"
      label={info?.label || status || '—'}
      color={info?.color || 'default'}
      sx={{ height: 22 }}
    />
  )
}

/** Una proporción (0,3) escrita como porcentaje (30%), sin decimales de más. */
const topeComoPorcentaje = limit => formatPercent(Math.round(limit * 1000) / 10)

/**
 * Qué parte del ingreso neto del comercio se va en IA y correos.
 *
 * La barra tiene dos tramos: la IA y, a continuación, los correos. Juntos dicen si el
 * comercio deja plata: si pasan el 100%, cuesta más de lo que paga.
 *
 * La línea vertical es el tope de la IA: la parte del ingreso neto que el medidor le deja
 * gastar a un plan EN IA. Se compara solo contra el tramo de la IA. Comparar la suma marcaba
 * como pasado del tope a un comercio que manda muchos correos y usa poca IA, y empujaba a
 * acotarle la IA a quien no la estaba gastando.
 *
 * CADA PORCENTAJE DICE CONTRA QUÉ SE MIDE. Antes la celda decía «146,8% del neto» e «IA
 * 131,6%», y la línea negra no tenía número: no se sabía qué era el neto ni dónde estaba el
 * tope. Ahora el tope va escrito al lado de la IA.
 */
export const CostShareBar = ({ cost, ai = cost, net, limit = null }) => {
  if (!(net > 0)) {
    return (
      <Typography variant="caption" sx={{ color: BRAND.muted }}>
        Sin ingreso para comparar
      </Typography>
    )
  }

  const percent = Math.round((cost / net) * 1000) / 10
  const aiPercent = Math.round((ai / net) * 1000) / 10
  const tone =
    percent > 100 ? BRAND.loss : limit !== null && aiPercent > limit * 100 ? BRAND.warn : BRAND.gain
  // El tramo de la IA y el de los correos, recortados para que juntos no pasen la barra.
  const aiWidth = Math.min(Math.max(aiPercent, 0), 100)
  const restWidth = Math.min(Math.max(percent - aiPercent, 0), 100 - aiWidth)
  const conCorreos = percent - aiPercent > 0
  const tope = limit !== null ? topeComoPorcentaje(limit) : null
  // La segunda línea separa la IA de los correos y escribe el tope. Sin correos, la IA es
  // toda la barra: basta con decir dónde está el tope.
  const lineaDeLaIa = conCorreos
    ? `IA: ${formatPercent(aiPercent)}${tope ? ` · tope ${tope}` : ''}`
    : tope
      ? `Tope de IA: ${tope}`
      : null

  return (
    <Box sx={{ minWidth: 120 }}>
      <Box
        role="img"
        aria-label={`IA y correos se llevan el ${formatPercent(percent)} del ingreso neto${
          conCorreos ? `; la IA, el ${formatPercent(aiPercent)}` : ''
        }${tope ? `. Tope de IA: ${tope}` : ''}`}
        sx={{
          position: 'relative',
          height: 8,
          borderRadius: 4,
          bgcolor: BRAND.line,
          display: 'flex',
          overflow: 'visible',
        }}
      >
        <Box
          sx={{
            width: `${aiWidth}%`,
            minWidth: aiPercent > 0 ? 3 : 0,
            bgcolor: tone,
            borderRadius: conCorreos ? '4px 0 0 4px' : 4,
          }}
        />
        {restWidth > 0 && (
          <Box
            sx={{
              width: `${restWidth}%`,
              bgcolor: tone,
              opacity: 0.4,
              borderRadius: '0 4px 4px 0',
            }}
          />
        )}
        {limit !== null && (
          <Box
            aria-hidden
            sx={{
              position: 'absolute',
              top: -3,
              bottom: -3,
              left: `${limit * 100}%`,
              width: 2,
              borderRadius: 1,
              bgcolor: BRAND.ink,
            }}
          />
        )}
      </Box>
      <Typography
        variant="caption"
        sx={{
          display: 'block',
          mt: 0.5,
          color: tone === BRAND.gain ? BRAND.muted : tone,
          fontWeight: tone === BRAND.gain ? 500 : 700,
          ...NUMBER_SX,
        }}
      >
        {formatPercent(percent)} del ingreso neto
      </Typography>
      {lineaDeLaIa && (
        <Typography variant="caption" sx={{ display: 'block', color: BRAND.muted, ...NUMBER_SX }}>
          {lineaDeLaIa}
        </Typography>
      )}
    </Box>
  )
}

/**
 * La ganancia de un comercio, antes de los costos fijos: monto y porcentaje, con el color de su
 * categoría. El porcentaje se mide contra lo cobrado, y lo dice.
 */
const ResultCell = ({ tenant, category }) => {
  if (category === CATEGORY.UNPRICED) {
    return (
      <>
        <Typography variant="body2" sx={{ color: BRAND.muted, ...NUMBER_SX }}>
          —
        </Typography>
        <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block' }}>
          —
        </Typography>
      </>
    )
  }

  const value = toNumber(tenant.estimatedMarginArs)
  const negative = value < 0
  const color =
    category === CATEGORY.INTERNAL
      ? BRAND.blue
      : negative
        ? CATEGORY_INFO[category].color
        : BRAND.gain

  return (
    <>
      <Typography
        component="span"
        variant="body2"
        sx={{ display: 'block', fontWeight: negative ? 800 : 700, color, ...NUMBER_SX }}
      >
        {formatArs(value)}
      </Typography>
      <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', ...NUMBER_SX }}>
        {category === CATEGORY.INTERNAL
          ? 'costo interno'
          : tenant.marginPercent === null || tenant.marginPercent === undefined
            ? 'sin cobro'
            : `${formatPercent(tenant.marginPercent)} de lo cobrado`}
      </Typography>
    </>
  )
}

/** El cobro del mes. Si no entró plata, se dice, con la cuota que debería pagar. */
const CobroCell = ({ tenant, category }) => {
  const reconocido = tenant.recognizedPlanRevenueArs
  const cuota = cuotaDe(tenant)

  if (cuota === null) {
    return (
      <Typography variant="body2" sx={{ color: BRAND.muted }}>
        Sin precio cargado
      </Typography>
    )
  }

  const sinCobro =
    category === CATEGORY.UNPAID ||
    category === CATEGORY.INTERNAL ||
    (reconocido !== undefined && reconocido !== null && toNumber(reconocido) === 0)

  if (sinCobro) {
    return (
      <>
        <Typography variant="body2" sx={{ color: BRAND.muted, ...NUMBER_SX }}>
          {formatArs(0)}
        </Typography>
        <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', ...NUMBER_SX }}>
          cuota {formatArs(cuota)}
        </Typography>
      </>
    )
  }

  return (
    <Typography variant="body2" sx={NUMBER_SX}>
      {formatArs(reconocido ?? cuota)}
    </Typography>
  )
}

const costoDe = tenant => toNumber(tenant.aiCostArs) + toNumber(tenant.communicationsCostArs)

/**
 * El tope de IA de SU plan, al precio que contrató.
 *
 * Sin él no se podía saber si la IA de un comercio era mucha o poca, ni por qué uno que
 * contrató con un precio de prueba figuraba tan por encima: su tope sale de lo que paga.
 *
 * Es el del plan, sin lo que se le haya ajustado (una parte acotada, un techo a mano, un cupo
 * del mes más chico): con eso el freno corta antes, y ese tope está en Gasto de IA.
 */
const TopeDeIa = ({ tenant }) => {
  if (tenant.aiCapArs === null || tenant.aiCapArs === undefined) return null

  const pasado = toNumber(tenant.aiCostArs) > toNumber(tenant.aiCapArs)

  return (
    <Tooltip
      title={`Lo máximo que su plan le deja gastar en IA por mes${
        tenant.contractedPriceArs
          ? `, con el precio que contrató (${formatArs(tenant.contractedPriceArs)})`
          : ''
      }. Si le acotaste la IA o su cupo del mes es menor, el freno corta antes: ese tope está en Gasto de IA.`}
    >
      <Typography
        variant="caption"
        sx={{ color: pasado ? BRAND.warn : BRAND.muted, display: 'block', ...NUMBER_SX }}
      >
        tope de IA del plan: {formatArs(tenant.aiCapArs)}
        {tenant.contractedPriceArs
          ? tenant.platformAccount
            ? ` (catálogo, ${formatArs(tenant.contractedPriceArs)})`
            : ` (plan a ${formatArs(tenant.contractedPriceArs)})`
          : ''}
      </Typography>
    </Tooltip>
  )
}

const CostCell = ({ tenant }) => (
  <>
    <Typography variant="body2" sx={NUMBER_SX}>
      {formatArs(costoDe(tenant))}
    </Typography>
    <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', ...NUMBER_SX }}>
      IA {formatArs(tenant.aiCostArs)}, correos {formatArs(tenant.communicationsCostArs)}
    </Typography>
    <TopeDeIa tenant={tenant} />
  </>
)

const NetCell = ({ tenant }) => (
  <>
    <Typography variant="body2" sx={NUMBER_SX}>
      {formatArs(tenant.netPlanRevenueArs ?? 0)}
    </Typography>
    <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', ...NUMBER_SX }}>
      descontados IVA y comisión: {formatArs(tenant.taxesAndFeesArs ?? 0)}
    </Typography>
  </>
)

/**
 * La tarjeta de un comercio en el celular: los mismos datos que la fila, uno debajo del otro.
 */
const TenantCard = ({ tenant, category, limit }) => {
  const info = CATEGORY_INFO[category]

  return (
    <Paper
      component="article"
      variant="outlined"
      sx={{
        ...PANEL_SX,
        p: 2,
        borderLeft: `4px solid ${info.color}`,
      }}
    >
      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, mb: 1.5 }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{tenant.name}</Typography>
          <Typography variant="caption" sx={{ color: BRAND.muted }}>
            {planName(tenant.plan)}
          </Typography>
        </Box>
        <StatusChip status={tenant.status} />
      </Box>

      <Box sx={{ mb: 1.5 }}>
        <CategoryChip category={category} />
      </Box>

      <Box
        component="dl"
        sx={{
          m: 0,
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) auto',
          columnGap: 2,
          rowGap: 1,
          '& dt': { color: BRAND.muted, fontSize: 13, alignSelf: 'start' },
          '& dd': { m: 0, textAlign: 'right' },
        }}
      >
        <dt>Cobrado</dt>
        <dd>
          <CobroCell tenant={tenant} category={category} />
        </dd>
        <dt>Ingreso neto</dt>
        <dd>
          <NetCell tenant={tenant} />
        </dd>
        <dt>IA y correos</dt>
        <dd>
          <CostCell tenant={tenant} />
        </dd>
        <dt>Ganancia</dt>
        <dd>
          <ResultCell tenant={tenant} category={category} />
        </dd>
      </Box>

      <Box sx={{ mt: 1.5 }}>
        <CostShareBar
          cost={costoDe(tenant)}
          ai={toNumber(tenant.aiCostArs)}
          net={toNumber(tenant.netPlanRevenueArs)}
          limit={limit}
        />
      </Box>
    </Paper>
  )
}

/**
 * Un renglón del recorrido de la plata. La barra es proporcional al renglón más grande, así que
 * se ve a simple vista qué costo pesa y cuál no.
 */
const FlowRow = ({ label, hint, amount, scale, kind }) => {
  const isTotal = kind === 'total'
  const isSubtotal = kind === 'subtotal'
  const width = scale > 0 && amount !== 0 ? Math.max((Math.abs(amount) / scale) * 100, 0.8) : 0
  const barColor =
    kind === 'income'
      ? BRAND.gain
      : isSubtotal || isTotal
        ? amount < 0
          ? BRAND.loss
          : BRAND.gain
        : '#f1a39b'
  const amountColor = isSubtotal || isTotal ? (amount < 0 ? BRAND.loss : BRAND.gain) : BRAND.ink

  return (
    <Box
      component="li"
      sx={{
        listStyle: 'none',
        py: 1.25,
        borderTop: isSubtotal || isTotal ? `1px solid ${BRAND.line}` : 'none',
        ...(isTotal ? { borderTop: `2px solid ${BRAND.ink}`, mt: 0.5 } : null),
      }}
    >
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: 2,
        }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography
            variant="body2"
            sx={{ fontWeight: isSubtotal || isTotal ? 800 : 600, color: BRAND.ink }}
          >
            {label}
          </Typography>
          {hint && (
            <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block' }}>
              {hint}
            </Typography>
          )}
        </Box>
        <Typography
          variant="body2"
          sx={{
            fontWeight: isSubtotal || isTotal ? 800 : 600,
            color: amountColor,
            fontSize: isTotal ? 16 : undefined,
            ...NUMBER_SX,
          }}
        >
          {kind === 'cost' && amount !== 0 ? `− ${formatArs(Math.abs(amount))}` : formatArs(amount)}
        </Typography>
      </Box>
      <Box
        aria-hidden
        sx={{ mt: 0.75, height: isTotal ? 8 : 6, borderRadius: 3, bgcolor: BRAND.paper }}
      >
        <Box
          sx={{
            height: '100%',
            width: `${Math.min(width, 100)}%`,
            bgcolor: barColor,
            borderRadius: 3,
          }}
        />
      </Box>
    </Box>
  )
}

/** «56% de lo cobrado»: un porcentaje del plan siempre dice contra qué se mide. */
const deLoCobrado = percent => (percent == null ? null : `${formatPercent(percent)} de lo cobrado`)

/**
 * Un plan, de lo cobrado al resultado: los mismos renglones que el recorrido del mes.
 *
 * Los porcentajes iban pegados al monto y sin base («-$ 171-171%»): no se sabía si eran del
 * cobro, del neto o del total. Ahora van en su propia línea y dicen «de lo cobrado», que es la
 * base con la que los calcula el servidor.
 */
const PlanCard = ({ plan, group }) => {
  const resultado = toNumber(group.operatingResultArs)
  const tieneCobros = Number(group.revenueRecognizedSubscriptionCount) > 0
  const rows = [
    ['Cobrado', formatArs(group.grossPlanRevenueArs), null],
    ['Ingreso neto', formatArs(group.netPlanRevenueArs), null],
    [
      'IA y correos',
      formatArs(toNumber(group.aiCostArs) + toNumber(group.communicationsCostArs)),
      null,
    ],
    [
      'Ganancia antes de fijos',
      formatArs(group.contributionMarginArs),
      deLoCobrado(group.contributionMarginPercent),
    ],
    ['Costos fijos asignados', formatArs(group.sharedFixedCostAllocationArs), null],
  ]

  return (
    <Paper
      component="article"
      aria-label={`Plan ${planName(plan)}`}
      variant="outlined"
      sx={{ ...PANEL_SX, p: { xs: 2, md: 2.5 }, display: 'flex', flexDirection: 'column' }}
    >
      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, mb: 1.5 }}>
        <Typography sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 18 }}>
          {planName(plan)}
        </Typography>
        <Typography variant="caption" sx={{ color: BRAND.muted, textAlign: 'right' }}>
          {group.tenantCount ?? 0} {Number(group.tenantCount) === 1 ? 'comercio' : 'comercios'},{' '}
          {group.revenueRecognizedSubscriptionCount ?? 0} con cobro
        </Typography>
      </Box>

      <Box
        component="dl"
        sx={{
          m: 0,
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) auto',
          columnGap: 2,
          rowGap: 0.75,
          '& dt': { color: BRAND.muted, fontSize: 13 },
          '& dd': { m: 0, textAlign: 'right', ...NUMBER_SX, fontSize: 14 },
        }}
      >
        {rows.map(([label, value, extra]) => (
          <React.Fragment key={label}>
            <dt>{label}</dt>
            <dd>
              {value}
              {extra && (
                <Typography
                  component="span"
                  variant="caption"
                  sx={{ color: BRAND.muted, display: 'block' }}
                >
                  {extra}
                </Typography>
              )}
            </dd>
          </React.Fragment>
        ))}
      </Box>

      <Box
        sx={{
          mt: 1.5,
          pt: 1.5,
          borderTop: `1px solid ${BRAND.line}`,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: 2,
        }}
      >
        <Typography variant="body2" sx={{ fontWeight: 800 }}>
          Resultado del plan
        </Typography>
        <Box sx={{ textAlign: 'right' }}>
          <Typography
            sx={{
              fontWeight: 800,
              color: resultado < 0 ? BRAND.loss : BRAND.gain,
              ...NUMBER_SX,
            }}
          >
            {formatArs(group.operatingResultArs)}
          </Typography>
          {group.operatingResultPercent != null && (
            <Typography
              variant="caption"
              sx={{ color: BRAND.muted, display: 'block', ...NUMBER_SX }}
            >
              {deLoCobrado(group.operatingResultPercent)}
            </Typography>
          )}
        </Box>
      </Box>

      {tieneCobros && (
        <Typography variant="caption" sx={{ color: BRAND.muted, mt: 1.5 }}>
          Por cada suscripción con cobro: paga{' '}
          {formatArs(group.averageGrossRevenuePerRevenueRecognizedSubscriptionArs)}, su IA cuesta{' '}
          {formatArs(group.averageAiCostPerRevenueRecognizedSubscriptionArs)} y la ganancia antes de
          fijos es de{' '}
          {formatArs(group.averageContributionMarginPerRevenueRecognizedSubscriptionArs)}.
        </Typography>
      )}
    </Paper>
  )
}

/** «17,4% del precio»: la parte de lo que paga el comercio que se lleva cada renglón. */
const delPrecio = (amount, price) =>
  toNumber(price) > 0
    ? `${formatPercent(Math.round((toNumber(amount) / toNumber(price)) * 1000) / 10)} del precio`
    : null

/**
 * UNA SUSCRIPCIÓN, PESO POR PESO: lo que paga el comercio, en qué se va y cuánto le queda a
 * Henkart como mínimo.
 *
 * Es la pregunta «cuánto gana Henkart por suscripción», y el resto de la pantalla no la
 * contesta: suma lo cobrado en el mes, que con pocos comercios o precios de prueba no dice
 * nada de cómo está armado el plan. Acá va el precio de hoy y el tope de IA que aplica el
 * freno, que es el MENOR entre la bolsa de créditos y el 65% del ingreso neto: con los
 * precios reales casi siempre manda la bolsa, y verlo solo como «65%» hacía creer que la
 * IA se podía llevar bastante más de lo que se lleva.
 */
const SuscripcionCard = ({ economia, aiRevenueShare }) => {
  const precio = economia.priceArs
  const parteDelNeto =
    aiRevenueShare !== null && aiRevenueShare !== undefined
      ? `el ${formatPercent(Math.round(aiRevenueShare * 1000) / 10)} del ingreso neto`
      : 'la parte del ingreso neto que le toca a la IA'
  const rows = [
    ['Paga el comercio', formatArs(precio), '100% del precio', 'income'],
    [
      'IVA incluido en el precio',
      `− ${formatArs(economia.salesTaxArs)}`,
      delPrecio(economia.salesTaxArs, precio),
      'cost',
    ],
    [
      'Comisión de Mercado Pago',
      `− ${formatArs(economia.paymentFeeArs)}`,
      delPrecio(economia.paymentFeeArs, precio),
      'cost',
    ],
    ['Ingreso neto', formatArs(economia.netArs), delPrecio(economia.netArs, precio), 'subtotal'],
    [
      'IA, como máximo',
      `− ${formatArs(economia.aiCapArs)}`,
      delPrecio(economia.aiCapArs, precio),
      'cost',
    ],
  ]

  return (
    <Paper
      component="article"
      aria-label={`Una suscripción ${planName(economia.plan)}`}
      variant="outlined"
      sx={{ ...PANEL_SX, p: { xs: 2, md: 2.5 }, display: 'flex', flexDirection: 'column' }}
    >
      <Typography sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 18 }}>
        {planName(economia.plan)}
      </Typography>
      <Typography variant="caption" sx={{ color: BRAND.muted, mb: 1.5 }}>
        {formatArs(precio)} por mes, precio de hoy
      </Typography>

      <Box
        component="dl"
        sx={{
          m: 0,
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) auto',
          columnGap: 2,
          rowGap: 0.75,
          '& dt': { color: BRAND.muted, fontSize: 13 },
          '& dd': { m: 0, textAlign: 'right', ...NUMBER_SX, fontSize: 14 },
        }}
      >
        {rows.map(([label, value, extra, kind]) => (
          <React.Fragment key={label}>
            <dt style={kind === 'subtotal' ? { color: BRAND.ink, fontWeight: 700 } : undefined}>
              {label}
            </dt>
            <dd style={kind === 'subtotal' ? { fontWeight: 700 } : undefined}>
              {value}
              {extra && (
                <Typography
                  component="span"
                  variant="caption"
                  sx={{ color: BRAND.muted, display: 'block' }}
                >
                  {extra}
                </Typography>
              )}
            </dd>
          </React.Fragment>
        ))}
      </Box>

      <Typography variant="caption" sx={{ color: BRAND.muted, mt: 0.75 }}>
        Son {Number(economia.aiCapCredits).toLocaleString('es-AR')} créditos por mes.{' '}
        {economia.aiCapSource === 'budget'
          ? `Manda la bolsa de créditos: es menos que ${parteDelNeto}.`
          : `Manda ${parteDelNeto}: la bolsa de créditos daría más.`}
      </Typography>

      <Box
        sx={{
          mt: 1.5,
          pt: 1.5,
          borderTop: `1px solid ${BRAND.line}`,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: 2,
        }}
      >
        <Typography variant="body2" sx={{ fontWeight: 800 }}>
          Le queda a Henkart, como mínimo
        </Typography>
        <Box sx={{ textAlign: 'right' }}>
          <Typography
            sx={{
              fontWeight: 800,
              color: toNumber(economia.henkartMinArs) < 0 ? BRAND.loss : BRAND.gain,
              ...NUMBER_SX,
            }}
          >
            {formatArs(economia.henkartMinArs)}
          </Typography>
          <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', ...NUMBER_SX }}>
            {delPrecio(economia.henkartMinArs, precio)}
          </Typography>
        </Box>
      </Box>
      <Typography variant="caption" sx={{ color: BRAND.muted, mt: 0.75 }}>
        Si el comercio usa toda su IA. Antes de los correos y de los costos fijos; si usa menos IA,
        queda más.
      </Typography>
    </Paper>
  )
}

/** Una señal del semáforo: lo que está bien o lo que hay que mirar. */
const Signal = ({ color, children }) => (
  <Box
    component="li"
    sx={{ listStyle: 'none', display: 'flex', gap: 1.25, alignItems: 'flex-start' }}
  >
    <Box
      aria-hidden
      sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: color, mt: '6px', flexShrink: 0 }}
    />
    <Typography variant="body2" sx={{ color: BRAND.ink }}>
      {children}
    </Typography>
  </Box>
)

// Un nombre por número, el mismo en toda la pantalla y en la de gasto de IA. Antes la misma
// cuenta se llamaba «Resultado» en la tabla, «Dejan los comercios» en el recorrido y «Margen
// contribución» en la otra pantalla, y «Le queda a Henkart» (el neto) se confundía con ella.
const GLOSSARY = [
  [
    'Cobrado',
    'Los cobros verificados de Mercado Pago que pagan este mes, con IVA incluido. Un comercio activo sin cobro verificado no suma ingreso.',
  ],
  [
    'Ingreso neto',
    'Lo cobrado menos el IVA incluido en el precio y la comisión de Mercado Pago, que se calcula sobre el cobro entero. Es la plata que de verdad entra.',
  ],
  [
    'IA',
    'Lo que facturan Google, Cloudflare y las búsquedas web por el uso de la clave de Henkart, con los impuestos del proveedor. No incluye a los comercios que usan su propia clave: eso lo pagan ellos.',
  ],
  [
    'Correos',
    'Cada correo enviado por el comercio o para el comercio, por la tarifa por envío configurada.',
  ],
  [
    'Ganancia',
    'Ingreso neto menos IA y correos: lo que deja cada comercio antes de los costos fijos. Si da negativo, ese comercio hace perder plata. Su porcentaje se mide contra lo cobrado: «56% de lo cobrado» quiere decir que de cada $100 que paga quedan $56.',
  ],
  [
    'Costos fijos (servidores, base de datos e imágenes)',
    'Lo que cargás por servicio en Costos fijos. Se reparten entre los planes según el ingreso neto de cada uno. Sin nada cargado, salen de las variables de Render o, sin ellas, de tarifas públicas.',
  ],
  [
    'Resultado',
    'La ganancia menos los costos fijos. Es lo que Henkart gana o pierde en el mes; en cada plan, con su parte de los costos fijos. Su porcentaje también se mide contra lo cobrado.',
  ],
  [
    'Costos sobre el ingreso neto',
    'La barra de cada comercio: primero la IA y, más claro, los correos. La línea negra es el tope de la IA: la parte del ingreso neto que un plan puede gastar en IA, y se compara solo con el tramo de la IA. Si la barra entera pasa el 100%, el comercio cuesta más de lo que paga.',
  ],
]

/**
 * Los servicios que Henkart paga por mes aunque no venda nada.
 *
 * Cada uno se carga aparte y no como un total: dentro de seis meses «¿por qué
 * subió el fijo?» se contesta mirando qué servicio cambió y con qué motivo.
 */
const SERVICIOS_FIJOS = [
  { key: 'server', label: 'Servidor', proveedor: 'Render', ejemplo: 'Render, plan Starter' },
  { key: 'web', label: 'Tienda y panel', proveedor: 'Vercel', ejemplo: 'Vercel, plan Pro' },
  {
    key: 'database',
    label: 'Base de datos',
    proveedor: 'MongoDB Atlas',
    ejemplo: 'MongoDB Atlas, cluster M10',
  },
  { key: 'images', label: 'Imágenes', proveedor: 'Cloudinary', ejemplo: 'Cloudinary, plan Plus' },
  {
    key: 'other',
    label: 'Otros',
    proveedor: 'Dominio u otro servicio que pagues por mes',
    ejemplo: 'Dominio, pago anual dividido 12',
  },
]

const ORIGEN_DE_LOS_FIJOS = {
  panel: 'Salen de lo que cargaste acá. Lo que no cargues cuenta como cero.',
  environment:
    'Hoy salen de las variables de Render. Desde que cargues el primer servicio, el margen usa solo lo que cargues acá.',
  default:
    'Hoy son tarifas públicas estimadas, no lo que pagás. Cargá cada servicio para que el resultado sea real.',
}

/** @param {number|string|null|undefined} value */
const formatUsd = value =>
  `USD ${Number(value).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`

/** @param {string|null|undefined} value */
const formatFecha = value => {
  const fecha = value ? new Date(value) : null
  return fecha && !Number.isNaN(fecha.getTime()) ? fecha.toLocaleDateString('es-AR') : null
}

/**
 * @param {{totals: Object<string, any>, editable: boolean, onSaved: () => void}} props
 */
const CostosFijos = ({ totals, editable, onSaved }) => {
  const [editando, setEditando] = useState(null)
  const [valor, setValor] = useState('')
  const [motivo, setMotivo] = useState('')
  const [guardando, setGuardando] = useState(false)
  const [error, setError] = useState('')

  const lineas = Array.isArray(totals.fixedCostLines) ? totals.fixedCostLines : []
  const deLinea = key => lineas.find(linea => linea.key === key) || { key, usd: null, ars: null }
  const servicio = SERVICIOS_FIJOS.find(item => item.key === editando) || null
  const cargado = editando ? deLinea(editando).usd != null : false
  const origen = ORIGEN_DE_LOS_FIJOS[totals.fixedCostsSource] || ORIGEN_DE_LOS_FIJOS.default

  const abrir = key => {
    const { usd } = deLinea(key)
    setValor(usd == null ? '' : String(usd))
    setMotivo('')
    setError('')
    setEditando(key)
  }

  const cerrar = () => {
    if (!guardando) setEditando(null)
  }

  const guardar = async quitar => {
    const numero = Number(String(valor).replace(',', '.'))

    if (!quitar && (String(valor).trim() === '' || !Number.isFinite(numero) || numero < 0)) {
      setError('Poné cuántos dólares pagás por mes. Si está en el plan gratis, 0.')
      return
    }

    if (!motivoSuficiente(motivo)) {
      setError(`Indicá de dónde sale el monto, en al menos ${MOTIVO_MINIMO} caracteres.`)
      return
    }

    setGuardando(true)
    setError('')

    try {
      await updateFixedCost({ line: editando, usd: quitar ? null : numero, reason: motivo.trim() })
      setEditando(null)
      onSaved?.()
    } catch (err) {
      setError(err?.response?.data?.message || 'No se pudo guardar el costo.')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <>
      <Paper variant="outlined" sx={{ ...PANEL_SX, overflow: 'hidden' }}>
        <Box sx={{ px: { xs: 2.5, md: 3 }, pt: 2.5, pb: 1 }}>
          <Typography variant="body2" sx={{ color: BRAND.ink }}>
            {origen}
          </Typography>
          <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', mt: 0.5 }}>
            En dólares por mes, como los debita la tarjeta, con impuestos. Gemini y los correos no
            van acá: se cobran por uso y ya están en el recorrido de arriba.
            {editable
              ? ''
              : ' Este mes ya cerró y conserva los valores de entonces: para cambiarlos, elegí el mes actual.'}
          </Typography>
        </Box>

        <Box component="ul" aria-label="Costos fijos por servicio" sx={{ m: 0, p: 0 }}>
          {SERVICIOS_FIJOS.map(item => {
            const linea = deLinea(item.key)
            const tieneValor = linea.usd != null
            const fecha = formatFecha(linea.updatedAt)

            return (
              <Box
                component="li"
                key={item.key}
                data-testid={`costo-fijo-${item.key}`}
                sx={{
                  listStyle: 'none',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 1.5,
                  px: { xs: 2.5, md: 3 },
                  py: 1.5,
                  borderTop: `1px solid ${BRAND.line}`,
                }}
              >
                <Box sx={{ minWidth: 0, flex: '1 1 220px' }}>
                  <Typography variant="body2" sx={{ fontWeight: 700, color: BRAND.ink }}>
                    {item.label}
                  </Typography>
                  <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block' }}>
                    {item.proveedor}
                    {tieneValor && linea.changedByEmail
                      ? `. Cargado por ${linea.changedByEmail}${fecha ? ` el ${fecha}` : ''}`
                      : ''}
                  </Typography>
                </Box>

                <Box sx={{ textAlign: 'right', minWidth: 120 }}>
                  {tieneValor ? (
                    <>
                      <Typography variant="body2" sx={{ fontWeight: 700, ...NUMBER_SX }}>
                        {formatUsd(linea.usd)}
                      </Typography>
                      <Typography variant="caption" sx={{ color: BRAND.muted, ...NUMBER_SX }}>
                        {formatArs(linea.ars)}
                      </Typography>
                    </>
                  ) : (
                    <Typography variant="body2" sx={{ color: BRAND.muted }}>
                      Sin cargar
                    </Typography>
                  )}
                </Box>

                {editable && (
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => abrir(item.key)}
                    aria-label={`${tieneValor ? 'Cambiar' : 'Cargar'} ${item.label.toLowerCase()}`}
                    sx={{ textTransform: 'none', fontWeight: 700, borderRadius: 3 }}
                  >
                    {tieneValor ? 'Cambiar' : 'Cargar'}
                  </Button>
                )}
              </Box>
            )
          })}
        </Box>

        <Box
          sx={{
            display: 'flex',
            justifyContent: 'space-between',
            gap: 2,
            px: { xs: 2.5, md: 3 },
            py: 1.75,
            borderTop: `2px solid ${BRAND.ink}`,
          }}
        >
          <Typography variant="body2" sx={{ fontWeight: 800 }}>
            Total por mes
          </Typography>
          <Typography
            variant="body2"
            data-testid="costos-fijos-total"
            sx={{ fontWeight: 800, ...NUMBER_SX }}
          >
            {formatArs(totals.totalSharedFixedCostsArs)}
          </Typography>
        </Box>
      </Paper>

      <Dialog open={Boolean(servicio)} onClose={cerrar} fullWidth maxWidth="xs">
        <DialogTitle>{servicio ? `${servicio.label} (${servicio.proveedor})` : ''}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Lo que te debita la tarjeta por mes, en dólares y con impuestos. Si está en el plan
            gratis, poné 0: no es lo mismo que dejarlo sin cargar.
          </Typography>

          {error && (
            <Alert severity="error" sx={{ my: 1 }}>
              {error}
            </Alert>
          )}

          <TextField
            label="Dólares por mes"
            value={valor}
            onChange={event => setValor(event.target.value)}
            fullWidth
            margin="normal"
            type="number"
            slotProps={{ htmlInput: { min: 0, step: 0.01 } }}
          />

          <TextField
            label="De dónde sale"
            placeholder={servicio?.ejemplo}
            value={motivo}
            onChange={event => setMotivo(event.target.value)}
            fullWidth
            margin="normal"
            multiline
            minRows={2}
            error={motivoCorto(motivo)}
            helperText={`Al menos ${MOTIVO_MINIMO} caracteres. Queda guardado con tu nombre y la fecha.`}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={cerrar} disabled={guardando}>
            Cancelar
          </Button>
          {cargado && (
            <Button onClick={() => guardar(true)} disabled={guardando}>
              Dejar sin cargar
            </Button>
          )}
          <Button variant="contained" onClick={() => guardar(false)} disabled={guardando}>
            {guardando ? <CircularProgress size={22} /> : <span>Guardar</span>}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}

/**
 * Los porcentajes con los que un cobro se vuelve lo que le queda a Henkart.
 *
 * No son técnicos: dependen de la condición fiscal del dueño y de lo que cobran Mercado
 * Pago y la tarjeta. Por eso se cargan acá, con motivo, y no en Render.
 */
const SUPUESTOS = [
  {
    key: 'salesTaxRate',
    label: 'IVA incluido en el precio de los planes',
    ayuda: 'Monotributista: 0%. Responsable inscripto: 21%.',
    ejemplo: 'Soy monotributista: no cobro IVA',
  },
  {
    key: 'paymentFeeRate',
    label: 'Comisión de Mercado Pago',
    ayuda: 'Lo que Mercado Pago descuenta de cada cobro de suscripción.',
    ejemplo: 'Liquidación de Mercado Pago de noviembre',
  },
  {
    key: 'providerTaxRate',
    label: 'Impuestos de la factura de Google',
    ayuda: 'El IVA de servicios digitales que suma la tarjeta al pagar Google.',
    ejemplo: 'IVA de servicios digitales del resumen de la tarjeta',
  },
]

const ORIGEN_DEL_SUPUESTO = {
  environment: 'Sale de Render',
  default: 'Valor por defecto',
}

/** Una proporción (0.21) escrita como porcentaje (21%). */
const comoPorcentaje = rate =>
  rate === null || rate === undefined ? '—' : formatPercent(Math.round(rate * 10_000) / 100)

/**
 * @param {{totals: Object<string, any>, editable: boolean, onSaved: () => void}} props
 */
const ImpuestosYComisiones = ({ totals, editable, onSaved }) => {
  const [editando, setEditando] = useState(null)
  const [valor, setValor] = useState('')
  const [motivo, setMotivo] = useState('')
  const [guardando, setGuardando] = useState(false)
  const [error, setError] = useState('')

  const lineas = Array.isArray(totals.revenueAssumptionLines) ? totals.revenueAssumptionLines : []
  const deLinea = key =>
    lineas.find(linea => linea.key === key) || { key, rate: null, source: 'default' }
  const supuesto = SUPUESTOS.find(item => item.key === editando) || null
  const delPanel = editando ? deLinea(editando).source === 'panel' : false

  const abrir = key => {
    const { rate } = deLinea(key)
    setValor(rate == null ? '' : String(Math.round(rate * 10_000) / 100))
    setMotivo('')
    setError('')
    setEditando(key)
  }

  const cerrar = () => {
    if (!guardando) setEditando(null)
  }

  const guardar = async quitar => {
    const numero = Number(String(valor).replace(',', '.'))

    if (
      !quitar &&
      (String(valor).trim() === '' || !Number.isFinite(numero) || numero < 0 || numero > 50)
    ) {
      setError('Poné un porcentaje entre 0 y 50. Si no corresponde, 0.')
      return
    }

    if (!motivoSuficiente(motivo)) {
      setError(`Indicá por qué cambia, en al menos ${MOTIVO_MINIMO} caracteres.`)
      return
    }

    setGuardando(true)
    setError('')

    try {
      await updateRevenueAssumption({
        key: editando,
        rate: quitar ? null : numero / 100,
        reason: motivo.trim(),
      })
      setEditando(null)
      onSaved?.()
    } catch (err) {
      setError(err?.response?.data?.message || 'No se pudo guardar el porcentaje.')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <>
      <Paper variant="outlined" sx={{ ...PANEL_SX, overflow: 'hidden' }}>
        <Box sx={{ px: { xs: 2.5, md: 3 }, pt: 2.5, pb: 1 }}>
          <Typography variant="body2" sx={{ color: BRAND.ink }}>
            Con estos porcentajes, lo cobrado se vuelve ingreso neto. También deciden cuánta IA
            recibe cada plan: el tope de IA es una parte del ingreso neto.
          </Typography>
          {!editable && (
            <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', mt: 0.5 }}>
              Este mes ya cerró y conserva los valores de entonces: para cambiarlos, elegí el mes
              actual.
            </Typography>
          )}
        </Box>

        <Box component="ul" aria-label="Impuestos y comisiones" sx={{ m: 0, p: 0 }}>
          {SUPUESTOS.map(item => {
            const linea = deLinea(item.key)
            const fecha = formatFecha(linea.updatedAt)
            const origen =
              linea.source === 'panel'
                ? `Cargado por ${linea.changedByEmail || 'el panel'}${fecha ? ` el ${fecha}` : ''}`
                : ORIGEN_DEL_SUPUESTO[linea.source] || ORIGEN_DEL_SUPUESTO.default

            return (
              <Box
                component="li"
                key={item.key}
                data-testid={`supuesto-${item.key}`}
                sx={{
                  listStyle: 'none',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 1.5,
                  px: { xs: 2.5, md: 3 },
                  py: 1.5,
                  borderTop: `1px solid ${BRAND.line}`,
                }}
              >
                <Box sx={{ minWidth: 0, flex: '1 1 220px' }}>
                  <Typography variant="body2" sx={{ fontWeight: 700, color: BRAND.ink }}>
                    {item.label}
                  </Typography>
                  <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block' }}>
                    {item.ayuda} {origen}.
                  </Typography>
                </Box>

                <Typography
                  variant="body2"
                  sx={{ fontWeight: 700, minWidth: 80, textAlign: 'right', ...NUMBER_SX }}
                >
                  {comoPorcentaje(linea.rate)}
                </Typography>

                {editable && (
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => abrir(item.key)}
                    aria-label={`Cambiar ${item.label.toLowerCase()}`}
                    sx={{ textTransform: 'none', fontWeight: 700, borderRadius: 3 }}
                  >
                    Cambiar
                  </Button>
                )}
              </Box>
            )
          })}
        </Box>
      </Paper>

      <Dialog open={Boolean(supuesto)} onClose={cerrar} fullWidth maxWidth="xs">
        <DialogTitle>{supuesto?.label || ''}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            {supuesto?.ayuda} Se aplica en el acto al margen y al tope de IA de cada plan.
          </Typography>

          {error && (
            <Alert severity="error" sx={{ my: 1 }}>
              {error}
            </Alert>
          )}

          <TextField
            label="Porcentaje"
            value={valor}
            onChange={event => setValor(event.target.value)}
            fullWidth
            margin="normal"
            type="number"
            slotProps={{ htmlInput: { min: 0, max: 50, step: 0.1 } }}
          />

          <TextField
            label="Por qué cambia"
            placeholder={supuesto?.ejemplo}
            value={motivo}
            onChange={event => setMotivo(event.target.value)}
            fullWidth
            margin="normal"
            multiline
            minRows={2}
            error={motivoCorto(motivo)}
            helperText={`Al menos ${MOTIVO_MINIMO} caracteres. Queda guardado con tu nombre y la fecha.`}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={cerrar} disabled={guardando}>
            Cancelar
          </Button>
          {delPanel && (
            <Button onClick={() => guardar(true)} disabled={guardando}>
              Volver al de Render
            </Button>
          )}
          <Button variant="contained" onClick={() => guardar(false)} disabled={guardando}>
            {guardando ? <CircularProgress size={22} /> : <span>Guardar</span>}
          </Button>
        </DialogActions>
      </Dialog>
    </>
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
  const [filter, setFilter] = useState('all')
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

  const tenants = useMemo(
    () =>
      (Array.isArray(report?.tenants) ? report.tenants : [])
        .map(tenant => ({ tenant, category: classifyTenant(tenant) }))
        .sort((a, b) => resultadoDe(a.tenant) - resultadoDe(b.tenant)),
    [report],
  )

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

  const totals = report?.totals && typeof report.totals === 'object' ? report.totals : {}
  const lifecycle =
    report?.lifecycle && typeof report.lifecycle === 'object' ? report.lifecycle : {}
  const notes = Array.isArray(report?.notes) ? report.notes : []
  const limit =
    Number.isFinite(Number(totals.aiRevenueShare)) && Number(totals.aiRevenueShare) > 0
      ? Number(totals.aiRevenueShare)
      : null

  // Si el servidor devuelve un mes fuera de los últimos doce, igual tiene que poder elegirse.
  const periodOptions =
    report?.period && !baseOptions.some(option => option.value === report.period)
      ? [...baseOptions, { value: report.period, label: formatPeriod(report.period) }]
      : baseOptions
  const isCurrentMonth = report?.period === baseOptions[0]?.value

  // EL RECORRIDO DE LA PLATA. Cada renglón sale del servidor; el subtotal se deriva del
  // resultado y de los fijos para que cierre exacto con el número de arriba.
  const cobrado = toNumber(totals.totalPlanRevenueArs)
  const impuestos = toNumber(totals.totalTaxesAndFeesArs)
  const ia = toNumber(totals.totalAiCostArs)
  const correos = toNumber(totals.totalCommunicationsCostArs)
  const fijos =
    totals.totalSharedFixedCostsArs !== undefined && totals.totalSharedFixedCostsArs !== null
      ? toNumber(totals.totalSharedFixedCostsArs)
      : toNumber(totals.infraCostArs) + toNumber(totals.storageCostArs)
  const resultado = toNumber(totals.totalEstimatedMarginArs)
  const dejan = resultado + fijos
  // El ingreso neto, como renglón propio: es la base del tope de IA y de la barra de cada
  // comercio, y sin verlo en el recorrido esos porcentajes no tenían contra qué leerse.
  const neto =
    totals.totalNetPlanRevenueArs !== undefined && totals.totalNetPlanRevenueArs !== null
      ? toNumber(totals.totalNetPlanRevenueArs)
      : cobrado - impuestos
  const iaSobreNeto = neto > 0 ? formatPercent(Math.round((ia / neto) * 1000) / 10) : null
  const flujo = [
    {
      key: 'cobrado',
      kind: 'income',
      label: 'Cobrado a los comercios',
      hint:
        totals.salesTaxRate === 0
          ? 'Cobros verificados que pagan este mes'
          : 'Cobros verificados que pagan este mes, IVA incluido',
      amount: cobrado,
    },
    {
      key: 'impuestos',
      kind: 'cost',
      label:
        totals.salesTaxRate === 0 ? 'Comisión de Mercado Pago' : 'IVA y comisión de Mercado Pago',
      hint:
        totals.salesTaxRate === 0 && totals.paymentFeeRate != null
          ? `Sin IVA y ${comoPorcentaje(totals.paymentFeeRate)} de comisión`
          : totals.salesTaxRate != null && totals.paymentFeeRate != null
            ? `IVA de ${comoPorcentaje(totals.salesTaxRate)} incluido y ${comoPorcentaje(totals.paymentFeeRate)} de comisión`
            : 'IVA incluido en el precio y comisión sobre el cobro',
      amount: -impuestos,
    },
    {
      key: 'neto',
      kind: 'subtotal',
      label: 'Ingreso neto',
      hint: 'Lo que de verdad entra: la base del tope de IA',
      amount: neto,
    },
    {
      key: 'ia',
      kind: 'cost',
      label: 'Inteligencia artificial',
      hint: [
        toNumber(totals.deletedTenantsAiCostArs) > 0
          ? `Con impuestos del proveedor. Incluye ${formatArs(totals.deletedTenantsAiCostArs)} de comercios dados de baja`
          : 'Google, Cloudflare y búsquedas web, con impuestos del proveedor',
        iaSobreNeto
          ? `Es el ${iaSobreNeto} del ingreso neto${limit !== null ? `; el tope es ${topeComoPorcentaje(limit)}` : ''}`
          : null,
      ]
        .filter(Boolean)
        .join('. '),
      amount: -ia,
    },
    {
      key: 'correos',
      kind: 'cost',
      label: 'Correos',
      hint:
        toNumber(totals.deletedTenantsCommunicationsCostArs) > 0
          ? `Incluye ${formatArs(totals.deletedTenantsCommunicationsCostArs)} de comercios dados de baja`
          : 'Cada envío por la tarifa configurada',
      amount: -correos,
    },
    {
      key: 'dejan',
      kind: 'subtotal',
      label: 'Ganancia de los comercios',
      hint: 'Ingreso neto menos IA y correos, antes de los costos fijos',
      amount: dejan,
    },
    {
      key: 'fijos',
      kind: 'cost',
      label: 'Servidores, base de datos e imágenes',
      hint:
        totals.fixedCostsSource === 'panel'
          ? 'Lo que cargaste en Costos fijos, más abajo'
          : totals.fixedCostsSource === 'environment'
            ? 'De las variables de Render; podés cargarlos en Costos fijos, más abajo'
            : 'Costo fijo estimado con tarifas públicas, no la factura real',
      amount: -fijos,
    },
    {
      key: 'resultado',
      kind: 'total',
      label: 'Resultado del mes',
      hint: null,
      amount: resultado,
    },
  ]
  const scale = Math.max(...flujo.map(row => Math.abs(row.amount)), 0)

  // EL SEMÁFORO. La meta es que Henkart no pierda plata con nadie que paga: esto dice en una
  // línea si se cumple y, si no, con quién no.
  const porCategoria = FILTER_ORDER.reduce((acc, category) => {
    acc[category] = tenants.filter(row => row.category === category)
    return acc
  }, {})
  const costoDeLos = rows =>
    rows.reduce((sum, row) => sum + Math.min(0, resultadoDe(row.tenant)), 0)
  const perdidas = porCategoria[CATEGORY.LOSS]
  const sinCobro = porCategoria[CATEGORY.UNPAID].filter(row => costoDe(row.tenant) > 0)
  const internas = porCategoria[CATEGORY.INTERNAL]
  const visibleTenants = filter === 'all' ? tenants : porCategoria[filter] || []
  const verbo = resultado < 0 ? 'pierde' : 'gana'

  return (
    <Box sx={{ p: { xs: 2, md: 4 }, maxWidth: 1240, mx: 'auto' }}>
      <Box
        component="header"
        sx={{
          display: 'flex',
          flexDirection: { xs: 'column', sm: 'row' },
          justifyContent: 'space-between',
          alignItems: { xs: 'stretch', sm: 'flex-end' },
          gap: 2,
          mb: 3,
        }}
      >
        <Box sx={{ minWidth: 0 }}>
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
            Rentabilidad de Henkart por comercio
          </Typography>
          <Typography sx={{ mt: 0.75, color: BRAND.muted }}>
            Período: {formatPeriod(report?.period)}
            {totals.usdToArsRate
              ? `. Los costos en dólares pasados a pesos a ${formatArs(totals.usdToArsRate, '—', 2)} por dólar.`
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

      <Stack spacing={1.5} sx={{ mb: 3 }}>
        {isCurrentMonth && (
          <Alert severity="info" sx={{ borderRadius: 3 }}>
            Mes en curso: la IA y los correos suman lo gastado hasta hoy, pero los cobros y los
            costos fijos son del mes completo. El resultado va a cambiar hasta que cierre el mes.
          </Alert>
        )}

        {totals.usdToArsRateVerified === false && (
          <Alert severity="warning" sx={{ borderRadius: 3 }}>
            La cotización del dólar no está verificada contra una fuente oficial, así que los costos
            en pesos son estimados. Fuente: {totals.usdToArsRateSource || 'sin fuente'}.
            {totals.usdToArsRateEffectiveDate
              ? ` Fecha efectiva: ${totals.usdToArsRateEffectiveDate}.`
              : ''}
            {totals.usdToArsRateEffectiveAgeDays != null
              ? ` Antigüedad: ${totals.usdToArsRateEffectiveAgeDays} días (máximo vigente: ${totals.usdToArsRateMaxEffectiveAgeDays ?? 7}).`
              : ''}
          </Alert>
        )}

        {Number(totals.unpricedTenantCount) > 0 && (
          <Alert severity="warning" sx={{ borderRadius: 3 }}>
            Hay {totals.unpricedTenantCount}{' '}
            {Number(totals.unpricedTenantCount) === 1 ? 'comercio' : 'comercios'} sin precio
            cobrable en este período. Henkart igualmente pagó{' '}
            {formatArs(totals.unpricedTenantCostArs)} de costos variables para atenderlos, y ese
            importe se descuenta del resultado.
          </Alert>
        )}
      </Stack>

      {/* EL VEREDICTO Y CÓMO SE LLEGA A ÉL. Es lo primero que hay que poder leer: si el mes da
          ganancia o pérdida, y qué renglón la explica. */}
      <Paper
        component="section"
        aria-labelledby="resultado-del-mes"
        variant="outlined"
        sx={{ ...PANEL_SX, mb: { xs: 4, md: 5 }, overflow: 'hidden' }}
      >
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 5fr) minmax(0, 6fr)' },
          }}
        >
          <Box
            sx={{
              p: { xs: 2.5, md: 4 },
              bgcolor: resultado < 0 ? BRAND.lossSoft : BRAND.gainSoft,
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
          >
            <Box>
              <Typography
                id="resultado-del-mes"
                component="h2"
                sx={{ fontWeight: 700, color: BRAND.muted, fontSize: 15 }}
              >
                En {formatPeriod(report?.period).toLowerCase()} Henkart {verbo}
              </Typography>
              <Typography
                data-testid="resultado-del-mes"
                sx={{
                  fontFamily: DISPLAY_FONT,
                  fontWeight: 800,
                  fontSize: { xs: 34, sm: 42, md: 46 },
                  letterSpacing: '-0.03em',
                  lineHeight: 1.05,
                  mt: 0.5,
                  color: resultado < 0 ? BRAND.loss : BRAND.gain,
                  overflowWrap: 'anywhere',
                  ...NUMBER_SX,
                  whiteSpace: 'normal',
                }}
              >
                {formatArs(Math.abs(resultado))}
              </Typography>
              <Typography variant="body2" sx={{ mt: 1, color: BRAND.ink }}>
                Es el resultado del mes: la ganancia de los comercios menos los costos fijos. Antes
                de los costos fijos, los comercios{' '}
                {dejan < 0 ? 'dejan una pérdida' : 'dejan una ganancia'} de{' '}
                <strong>{formatArs(Math.abs(dejan))}</strong>.
              </Typography>
            </Box>

            <Box
              component="ul"
              aria-label="Señales del mes"
              sx={{ m: 0, p: 0, display: 'grid', gap: 1 }}
            >
              {perdidas.length > 0 ? (
                <Signal color={BRAND.loss}>
                  <strong>
                    {perdidas.length === 1
                      ? '1 comercio que paga cuesta más de lo que deja'
                      : `${perdidas.length} comercios que pagan cuestan más de lo que dejan`}
                  </strong>
                  : {formatArs(costoDeLos(perdidas))} este mes.
                </Signal>
              ) : (
                <Signal color={BRAND.gain}>
                  Ningún comercio que paga le hace perder plata a Henkart.
                </Signal>
              )}
              {sinCobro.length > 0 && (
                <Signal color={BRAND.warn}>
                  {sinCobro.length === 1
                    ? '1 comercio usa la IA sin un cobro confirmado'
                    : `${sinCobro.length} comercios usan la IA sin un cobro confirmado`}
                  : {formatArs(costoDeLos(sinCobro))}.
                </Signal>
              )}
              {internas.length > 0 && (
                <Signal color={BRAND.blue}>
                  Las cuentas internas costaron {formatArs(-costoDeLos(internas))}. Es gasto propio,
                  no de clientes.
                </Signal>
              )}
            </Box>
          </Box>

          <Box sx={{ p: { xs: 2.5, md: 4 } }}>
            <Typography sx={{ fontWeight: 800, mb: 0.5 }}>De dónde sale el resultado</Typography>
            <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', mb: 1 }}>
              Cada barra mide el renglón contra el más grande.
            </Typography>
            <Box component="ol" aria-label="Recorrido de la plata" sx={{ m: 0, p: 0 }}>
              {flujo.map(row => (
                <FlowRow key={row.key} {...row} scale={scale} />
              ))}
            </Box>
          </Box>
        </Box>
      </Paper>

      {Array.isArray(totals.planEconomics) &&
        totals.planEconomics.some(economia => economia.priceArs !== null) && (
          <Section
            id="por-suscripcion"
            title="Qué deja cada suscripción"
            description="Una suscripción de cada plan, al precio de hoy: lo que paga el comercio, en qué se va y cuánto le queda a Henkart. La IA se cuenta hasta el tope del plan; un comercio que contrató a otro precio tiene el tope de ese precio."
          >
            <Box
              sx={{
                display: 'grid',
                gap: 2,
                gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' },
              }}
            >
              {totals.planEconomics
                .filter(economia => economia.priceArs !== null)
                .map(economia => (
                  <SuscripcionCard
                    key={economia.plan}
                    economia={economia}
                    aiRevenueShare={totals.aiRevenueShare}
                  />
                ))}
            </Box>
          </Section>
        )}

      <Section
        id="por-comercio"
        title="Por comercio"
        description="Ordenados de peor a mejor ganancia. Cada porcentaje dice contra qué se mide: la ganancia, contra lo cobrado; la barra, contra el ingreso neto."
      >
        <Box
          role="group"
          aria-label="Filtrar comercios"
          sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 2 }}
        >
          <Button
            size="small"
            variant={filter === 'all' ? 'contained' : 'outlined'}
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
            sx={{ textTransform: 'none', fontWeight: 700, borderRadius: 3 }}
          >
            Todos ({tenants.length})
          </Button>
          {FILTER_ORDER.filter(category => porCategoria[category].length > 0).map(category => {
            const info = CATEGORY_INFO[category]
            const active = filter === category

            return (
              <Button
                key={category}
                size="small"
                variant="outlined"
                aria-pressed={active}
                onClick={() => setFilter(active ? 'all' : category)}
                sx={{
                  textTransform: 'none',
                  fontWeight: 700,
                  borderRadius: 3,
                  color: active ? '#fff' : info.color,
                  bgcolor: active ? info.color : 'transparent',
                  borderColor: `${info.color}66`,
                  '&:hover': { bgcolor: active ? info.color : info.soft, borderColor: info.color },
                }}
              >
                {info.filterLabel} ({porCategoria[category].length})
              </Button>
            )
          })}
        </Box>

        {isNarrow ? (
          visibleTenants.length ? (
            <Stack spacing={1.5}>
              {visibleTenants.map(({ tenant, category }) => (
                <TenantCard
                  key={tenant.tenantId}
                  tenant={tenant}
                  category={category}
                  limit={limit}
                />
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
            <Table size="small" sx={{ minWidth: 900 }}>
              <TableHead>
                <TableRow>
                  {[
                    ['Comercio', 'left', null],
                    ['Cobrado', 'right', 'Lo que pagó por su plan este mes, IVA incluido.'],
                    [
                      'Ingreso neto',
                      'right',
                      'Lo cobrado menos el IVA incluido y la comisión de Mercado Pago.',
                    ],
                    ['IA y correos', 'right', 'Lo que Henkart pagó para atender a este comercio.'],
                    [
                      'Ganancia',
                      'right',
                      'Ingreso neto menos IA y correos, antes de los costos fijos. El porcentaje es sobre lo cobrado.',
                    ],
                    [
                      'Costos sobre el ingreso neto',
                      'left',
                      'Qué parte del ingreso neto se va en IA y, más claro, en correos. La línea negra es el tope de la IA y se compara solo con la IA.',
                    ],
                  ].map(([label, align, help]) => (
                    <TableCell
                      key={label}
                      align={align}
                      sx={{
                        fontWeight: 700,
                        color: BRAND.muted,
                        fontSize: 13,
                        bgcolor: BRAND.paper,
                        borderColor: BRAND.line,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {help ? (
                        <Tooltip title={help}>
                          <span
                            tabIndex={0}
                            style={{ borderBottom: `1px dotted ${BRAND.muted}`, cursor: 'help' }}
                          >
                            {label}
                          </span>
                        </Tooltip>
                      ) : (
                        label
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody>
                {visibleTenants.map(({ tenant, category }) => (
                  <TableRow
                    key={tenant.tenantId}
                    hover
                    sx={{
                      '& td': { borderColor: BRAND.line, verticalAlign: 'top', py: 1.5 },
                      '& td:first-of-type': {
                        boxShadow: `inset 4px 0 0 ${CATEGORY_INFO[category].color}`,
                      },
                    }}
                  >
                    <TableCell sx={{ minWidth: 200 }}>
                      <Typography variant="body2" sx={{ fontWeight: 700 }}>
                        {tenant.name}
                      </Typography>
                      <Box
                        sx={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          gap: 0.75,
                          mt: 0.75,
                        }}
                      >
                        <Typography variant="caption" sx={{ color: BRAND.muted }}>
                          {planName(tenant.plan)}
                        </Typography>
                        <StatusChip status={tenant.status} />
                        <CategoryChip category={category} />
                      </Box>
                    </TableCell>
                    <TableCell align="right">
                      <CobroCell tenant={tenant} category={category} />
                    </TableCell>
                    <TableCell align="right">
                      <NetCell tenant={tenant} />
                    </TableCell>
                    <TableCell align="right">
                      <CostCell tenant={tenant} />
                    </TableCell>
                    <TableCell align="right">
                      <ResultCell tenant={tenant} category={category} />
                    </TableCell>
                    <TableCell sx={{ minWidth: 150 }}>
                      <CostShareBar
                        cost={costoDe(tenant)}
                        ai={toNumber(tenant.aiCostArs)}
                        net={toNumber(tenant.netPlanRevenueArs)}
                        limit={limit}
                      />
                    </TableCell>
                  </TableRow>
                ))}
                {!visibleTenants.length && (
                  <TableRow>
                    <TableCell colSpan={6} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                      Sin datos para este período.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Section>

      <Section
        id="por-plan"
        title="Rentabilidad por plan"
        description={
          <>
            La ganancia de los comercios de cada plan y su parte de los costos fijos, repartidos
            según el ingreso neto de cada plan. Los porcentajes son sobre lo cobrado.
            {toNumber(totals.unallocatedHistoricalCostsArs) > 0 ||
            toNumber(totals.unallocatedSharedFixedCostsArs) > 0
              ? ` Los costos de comercios dados de baja (${formatArs(totals.unallocatedHistoricalCostsArs)}) y los fijos que no se pudieron repartir (${formatArs(totals.unallocatedSharedFixedCostsArs)}) se descuentan del resultado total, no de un plan.`
              : ''}
          </>
        }
      >
        {Object.keys(totals.byPlan || {}).length ? (
          <Box
            sx={{
              display: 'grid',
              gap: 2,
              gridTemplateColumns: {
                xs: '1fr',
                sm: 'repeat(2, minmax(0, 1fr))',
                lg: 'repeat(3, minmax(0, 1fr))',
              },
            }}
          >
            {Object.entries(totals.byPlan)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([plan, group]) => (
                <PlanCard key={plan} plan={plan} group={group} />
              ))}
          </Box>
        ) : (
          <Paper variant="outlined" sx={{ ...PANEL_SX, p: 3, textAlign: 'center' }}>
            <Typography color="text.secondary">
              Sin datos de rentabilidad por plan para este período.
            </Typography>
          </Paper>
        )}
      </Section>

      <Section
        id="costos-fijos"
        title="Costos fijos"
        description="Lo que Henkart paga por mes aunque no venda nada. Cuando empieces a pagar un servicio, cargalo acá y el resultado del mes lo descuenta."
      >
        <CostosFijos totals={totals} editable={isCurrentMonth} onSaved={retry} />
      </Section>

      <Section
        id="impuestos-y-comisiones"
        title="Impuestos y comisiones"
        description="El IVA de tus planes, lo que se lleva Mercado Pago y lo que suma la tarjeta al pagar Google. Cambian con tu condición fiscal y con las tarifas: cargalos acá cuando cambien."
      >
        <ImpuestosYComisiones totals={totals} editable={isCurrentMonth} onSaved={retry} />
      </Section>

      <Section id="ciclo-de-vida" title="Ciclo de vida de comercios">
        <Paper variant="outlined" sx={{ ...PANEL_SX, overflow: 'hidden' }}>
          <Box
            component="dl"
            sx={{
              m: 0,
              display: 'grid',
              gridTemplateColumns: {
                xs: 'repeat(2, minmax(0, 1fr))',
                md: 'repeat(5, minmax(0, 1fr))',
              },
              '& > div': { p: 2, borderColor: BRAND.line },
              '& dt': { color: BRAND.muted, fontSize: 13 },
              '& dd': {
                m: 0,
                fontFamily: DISPLAY_FONT,
                fontWeight: 800,
                fontSize: 22,
                ...NUMBER_SX,
              },
            }}
          >
            {[
              ['Altas este período', lifecycle.newTenantsInPeriod ?? '—'],
              ['Comercios activos', lifecycle.activeTenantsCount ?? 0],
              ['Comercios suspendidos', lifecycle.suspendedTenantsCount ?? 0],
              ['Bajas (aprox., este período)', lifecycle.deletedInPeriodApprox ?? '—'],
              ['Con suscripción activa', lifecycle.activeSubscriptionCount ?? 0],
            ].map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </Box>
        </Paper>
        <Typography variant="caption" sx={{ color: BRAND.muted, display: 'block', mt: 1 }}>
          «Con suscripción activa» cuenta el estado de la suscripción, no los cobros verificados.
        </Typography>
      </Section>

      <Section id="como-se-calcula" title="Cómo se calcula">
        <Paper variant="outlined" sx={{ ...PANEL_SX, p: { xs: 2, md: 3 } }}>
          <Box
            component="dl"
            sx={{
              m: 0,
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' },
              columnGap: 4,
              rowGap: 2,
              '& dt': { fontWeight: 700, fontSize: 14 },
              '& dd': { m: 0, mt: 0.25, color: BRAND.muted, fontSize: 14, lineHeight: 1.55 },
            }}
          >
            {GLOSSARY.map(([term, definition]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>{definition}</dd>
              </div>
            ))}
          </Box>

          <Typography variant="body2" sx={{ mt: 3, color: BRAND.ink }}>
            Es una estimación para decidir, no una conciliación contable: las facturas de los
            proveedores y los pagos acreditados se concilian aparte.
          </Typography>

          {/* Las notas del servidor documentan la API: nombran campos como estimatedMarginArs.
              Sirven para auditar el cálculo, no para leer la pantalla, así que van plegadas. */}
          {notes.length > 0 && (
            <Box component="details" sx={{ mt: 2, color: BRAND.muted }}>
              <Box
                component="summary"
                sx={{ cursor: 'pointer', fontSize: 14, fontWeight: 700, color: BRAND.ink }}
              >
                Notas técnicas del cálculo
              </Box>
              <Box component="ul" sx={{ mt: 1.5, mb: 0, pl: 2.5 }}>
                {notes.map(note => (
                  <Typography component="li" variant="body2" key={note} sx={{ mb: 0.75 }}>
                    {note}
                  </Typography>
                ))}
              </Box>
            </Box>
          )}
        </Paper>
      </Section>
    </Box>
  )
}
