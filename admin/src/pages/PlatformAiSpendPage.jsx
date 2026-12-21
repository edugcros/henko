// 📁 src/pages/PlatformAiSpendPage.jsx
//
// Gasto de IA de la plataforma contra el techo del mes.
//
// Hasta acá el ledger se escribía y lo leía una sola cosa: el aviso de
// presupuesto, que termina en una línea de log de Render. La información
// existía y no había forma de mirarla sin entrar a la base.
//
// Sin entrada en el menú lateral, igual que PlatformMarginPage: el gate real es
// server-side (requirePlatformOwner, allowlist de email) y no tiene sentido
// mostrarle a todos los admins un ítem que les va a devolver 403.

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  LinearProgress,
  Paper,
  Stack,
  Switch,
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
import ExpandMoreIcon from '@mui/icons-material/ExpandMore'
import {
  getPlatformAiSpend,
  getTenantAiSpendDetail,
  updatePlatformAiBudget,
  setPlatformAiSwitch,
  updateTenantAiPolicy,
  getUsdRate,
  updateUsdRate,
  getPlatformMarginReport,
  updateTenantStatus,
  deleteTenant,
} from '../services/platformService'
import {
  MARGIN_CATEGORY,
  MARGIN_CATEGORY_TEXT,
  MOTIVO_MINIMO,
  classifyMarginTenant,
  motivoCorto,
  motivoSuficiente,
} from '../constants/plans.js'
import { formatDate } from '@utils/dateFormat'

/**
 * LAS DOS MONEDAS SE IMPRIMEN CON SU CÓDIGO, NUNCA CON EL SÍMBOLO.
 *
 * Con `currencyDisplay: 'symbol'`, que es el default, Intl imprime:
 *
 *   dólares   $1,530.00
 *   pesos     $ 1.530
 *
 * Son dos montos que difieren 1.530 veces y se distinguen por una coma contra
 * un punto. En una pantalla que además CAMBIA de moneda según si llegó la
 * cotización, eso es ilegible: el mismo lugar puede decir una cosa o la otra y
 * nada lo aclara. Con 'code' quedan «USD 1,530.00» y «ARS 1.530», y el número
 * se explica solo sin depender del encabezado ni de que el lector recuerde en
 * qué estado está la pantalla.
 */
const formatUsd = value =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: 'code',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(value) || 0)

/**
 * Pesos, sin centavos.
 *
 * Los centavos no aportan nada aca: un costo de IA de 4.237,18 pesos se decide
 * igual que uno de 4.237, y la columna con decimales es mas dificil de barrer
 * con la vista. El dolar si los lleva, porque ahi los montos son chicos y 0,04
 * contra 0,00 es la diferencia entre "algo" y "nada".
 */
const formatArs = value =>
  new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
    currencyDisplay: 'code',
    maximumFractionDigits: 0,
  }).format(Number(value) || 0)

/**
 * Un costo en dolares, mostrado en pesos.
 *
 * POR QUE PESOS ADELANTE Y NO SOLO DOLARES
 *
 * Esta pantalla estaba entera en dolares, que es la moneda en la que facturan
 * los proveedores de IA pero no la del negocio. Los planes se cobran en pesos,
 * asi que "este comercio me costo USD 3,80" no se puede comparar mentalmente
 * con "me paga 40.000 pesos" sin hacer la cuenta en la cabeza con un dolar que
 * uno cree recordar.
 *
 * POR QUE EL DOLAR NO SE BORRA
 *
 * Porque es lo que el proveedor factura de verdad. El peso es una conversion
 * nuestra, hecha con un tipo de cambio que alguien cargo a mano y puede estar
 * viejo. Sin tipo de cambio no se inventa una conversion: se muestra el dolar.
 */
const formatMoney = (valorUsd, rate) => {
  if (!Number.isFinite(rate) || rate <= 0) return formatUsd(valorUsd)

  return formatArs((Number(valorUsd) || 0) * rate)
}

/**
 * El tipo de cambio vigente, para todo lo que esta pantalla muestra.
 *
 * Va en un contexto y no en props porque los montos aparecen en media docena de
 * lugares anidados —el dialogo de politica, las tablas, el pronostico— y hacer
 * bajar el mismo numero por cada nivel es la clase de cableado que despues nadie
 * mantiene: alcanza con que un componente nuevo se olvide de recibirlo para que
 * muestre dolares donde todo lo demas muestra pesos.
 */
/**
 * EN QUÉ ESTADO ESTÁ LA COTIZACIÓN, Y NO SOLO CUÁNTO VALE.
 *
 * Antes el contexto era el número a secas, así que `null` significaba dos
 * cosas incompatibles: «todavía no llegó» y «falló y no va a llegar». La
 * pantalla trataba a las dos igual —mostraba dólares— y el resultado era que
 * el primer render salía en dólares y saltaba a pesos al resolverse la
 * llamada, sin que el salto se anunciara. Con el símbolo `$` en ambas monedas,
 * ese salto era invisible y cambiaba el número 1.530 veces.
 */
const FX = Object.freeze({
  CARGANDO: 'cargando',
  LISTO: 'listo',
  SIN_CAMBIO: 'sin-cambio',
})

const TipoDeCambioContext = createContext({ rate: null, estado: FX.CARGANDO })

/**
 * Las dos formas de mostrar plata, separadas por la UNIDAD DE ORIGEN.
 *
 * `dinero(x)`     x viene en DÓLARES. Lo convierte si hay cotización.
 * `dineroArs(x)`  x YA viene en pesos. No se convierte nada.
 *
 * La distinción no es cosmética. El margen de un comercio nace en pesos
 * —lo cobrado sin IVA ni comisión, menos los costos convertidos— y volver a
 * pasarlo por `dinero` lo multiplicaría otra vez por el cambio. El backend ya
 * documenta por qué el margen se calcula en pesos: cuando se calculaba en
 * dólares, se corría solo cada vez que se movía el tipo de cambio. Tener dos
 * helpers con nombre impide que alguien elija el equivocado sin darse cuenta.
 *
 * Mientras la cotización está en vuelo, `dinero` devuelve un guion en vez de
 * un número: es preferible esperar medio segundo a mostrar dólares y que se
 * conviertan en pesos a continuación.
 */
const useDinero = () => {
  const { rate, estado } = useContext(TipoDeCambioContext)

  return useMemo(
    () => ({
      dinero: valorUsd => (estado === FX.CARGANDO ? '—' : formatMoney(valorUsd, rate)),
      dineroArs: valorArs => formatArs(valorArs),
      rate,
      estado,
      // En qué moneda está la pantalla AHORA. Lo usan los encabezados para no
      // contradecir a sus propias celdas.
      moneda: rate ? 'ARS' : 'USD',
    }),
    [rate, estado],
  )
}

const formatTokens = value => new Intl.NumberFormat('es-AR').format(Number(value) || 0)

// El tipo de cambio, con dos decimales como mucho: el BCRA lo publica con más («1.622,943»)
// y el tercero no cambia ninguna lectura.
const formatCambio = value =>
  new Intl.NumberFormat('es-AR', { maximumFractionDigits: 2 }).format(Number(value) || 0)

// Con coma decimal, como el resto de los números de la pantalla y como la de margen: con
// «62.5%» al lado de «1.234» el punto se lee una vez como miles y otra como decimales.
// El servidor ya los redondea a un decimal.
const formatPercent = value =>
  `${Number(value).toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`

// Qué ajuste cambió, para el historial. Sin esto la fila decía «50 → 200.000.000»
// y no se sabía si era un freno, un reparto o una velocidad.
const LIMIT_SETTING_LABELS = {
  monthlyTokenBudget: 'Freno en tokens',
  monthlyUsdBudget: 'Freno en plata',
  perTenantShare: 'Reparto por comercio',
  ratePerMinute: 'Velocidad por minuto',
  ratePerHour: 'Velocidad por hora',
  aiDisabled: 'Interruptor de la IA',
}

/**
 * Un valor del historial con su unidad. `null` no es lo mismo en todos: en los
 * frenos es «sin máximo», y manda el automático; en el resto, la variable de
 * entorno. En el interruptor, 1 es apagada y null prendida.
 */
const valorDelAjuste = (setting, value, dinero) => {
  if (setting === 'aiDisabled') return value ? 'apagada' : 'prendida'

  if (value === null || value === undefined) {
    return setting === 'monthlyTokenBudget' || setting === 'monthlyUsdBudget'
      ? 'freno automático'
      : 'variable de entorno'
  }

  if (setting === 'monthlyTokenBudget') return `${formatTokens(value)} tokens`
  if (setting === 'monthlyUsdBudget') return dinero(value)
  if (setting === 'perTenantShare') return `${formatTokens(Math.round(value * 10000) / 100)}%`
  if (setting === 'ratePerMinute') return `${formatTokens(value)} operaciones por minuto`
  if (setting === 'ratePerHour') return `${formatTokens(value)} operaciones por hora`

  return formatTokens(value)
}

// Las etiquetas de las métricas del backend. Se escriben acá y no se derivan
// del nombre: 'agentTokens' no le dice nada a nadie que no haya leído el código.
const METRIC_LABELS = {
  vision: 'Análisis de imágenes',
  agentMessages: 'Mensajes del agente',
  agentTokens: 'Tokens del agente',
  imageEdits: 'Ediciones de imagen',
  marketAnalyses: 'Análisis de mercado',
  marketTokens: 'Tokens de mercado',
}

const metricLabel = metric => METRIC_LABELS[metric] || metric

/** Verde hasta el primer escalón de aviso, ámbar hasta el segundo, rojo después. */
const usageColor = percent => {
  if (percent === null) return 'info'
  if (percent >= 80) return 'error'
  if (percent >= 50) return 'warning'
  return 'success'
}

// Por qué el cupo de este mes es más chico que el plan. Cada cobro habilita un cupo: sin
// esta marca, un comercio en prueba o sin cobro figuraba con un tope que no se entendía.
// Con el cobro de este mes, o en un mes cerrado, no hay nada que señalar.
const cupoDelMes = allowance => {
  // El porcentaje de la marca es la parte del plan que tiene: «prueba 15%» no decía de qué.
  if (allowance?.mode === 'trial') {
    return {
      label: `prueba: ${Math.round((allowance.fraction ?? 1) * 100)}% del plan`,
      title: 'En prueba: tiene esta parte de su plan para toda la prueba.',
    }
  }
  if (allowance?.mode === 'unverified') {
    return {
      label: `sin cobro confirmado: ${Math.round((allowance.fraction ?? 1) * 100)}% del plan`,
      title:
        'Figura activo pero no hay un cobro aprobado registrado: tiene la parte de la prueba hasta que llegue el aviso del cobro.',
    }
  }
  if (allowance?.mode === 'carry') {
    return {
      label: 'cupo anterior',
      title:
        'Su último cobro fue el mes pasado: sigue con lo que le quedó de ese cupo hasta el próximo cobro.',
    }
  }
  if (allowance?.mode === 'unpaid') {
    return {
      label: 'sin cobro',
      title: 'Sin cobro este mes ni el anterior: no tiene cupo de IA hasta que pague.',
    }
  }
  return null
}

const SinCupo = () => (
  <Tooltip title="Este mes no tiene cupo: el medidor le niega la IA.">
    <Typography variant="body2" color="error.main" sx={{ fontWeight: 600 }}>
      sin cupo
    </Typography>
  </Tooltip>
)

/** Una barra finita debajo de un porcentaje de uso, con el mismo color que el número. */
const BarraDeUso = ({ percent }) => (
  <LinearProgress
    variant="determinate"
    aria-hidden
    value={Math.min(100, Math.max(0, Number(percent) || 0))}
    color={usageColor(percent)}
    sx={{ height: 4, borderRadius: 2, mt: 0.5, width: 64, ml: 'auto' }}
  />
)

/**
 * Un freno de la plataforma: su nombre y el porcentaje en la misma línea, la barra y, debajo,
 * de dónde sale el porcentaje.
 */
// `unidad` nombra la barra para un lector de pantalla sin repetir «Freno en tokens», que ya es
// el nombre del campo del diálogo donde se edita ese freno.
const MedidorDelFreno = ({ etiqueta, unidad, percent, detalle }) => (
  <Box>
    <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'baseline', gap: 2 }}>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>
        {etiqueta}
      </Typography>
      <Typography
        variant="body2"
        color={`${usageColor(percent)}.main`}
        sx={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}
      >
        {formatPercent(percent)} usado
      </Typography>
    </Stack>
    <LinearProgress
      variant="determinate"
      aria-label={`${unidad}: ${formatPercent(percent)} del freno usado`}
      value={Math.min(100, Math.max(0, Number(percent) || 0))}
      color={usageColor(percent)}
      sx={{ height: 8, borderRadius: 4, mt: 0.5 }}
    />
    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
      {detalle}
    </Typography>
  </Box>
)

// ─── Lo que muestra cada comercio ──────────────────────────────────────────────
//
// La tabla y las tarjetas del celular muestran lo mismo de cada comercio. Cada dato
// es un componente para que las dos vistas no se puedan separar: una marca que se
// agrega en la tabla y se olvida en la tarjeta es un comercio que en el celular se
// ve sano cuando no lo está.

/** Las marcas del comercio: plan, clave propia, baja, pausa, tope propio y cupo. */
function ChipsDelComercio({ row }) {
  const cupo = cupoDelMes(row.allowance)

  return (
    <Stack direction="row" useFlexGap sx={{ mt: 0.5, gap: 0.5, flexWrap: 'wrap' }}>
      {row.plan && <Chip size="small" variant="outlined" label={row.plan} />}
      {/* Con key propia el comercio le paga a Google, no a
          Henkart: ver un cero en la columna de costo sin esta
          marca se lee como un error. */}
      {row.usesOwnKey && (
        <Tooltip title="Usa su propia clave: parte de su consumo no le cuesta a Henkart">
          <Chip size="small" color="info" variant="outlined" label="key propia" />
        </Tooltip>
      )}
      {/* COMERCIO QUE YA NO ESTÁ.

          Esta tabla se arma desde el LIBRO, no desde la lista
          de comercios, así que un comercio borrado sigue
          apareciendo: esa plata Henkart ya la pagó y si la fila
          desapareciera el total del mes dejaría de cuadrar
          con lo que facturó el proveedor.

          Pero sin marcarla se lee como una fila viva, y la
          tabla le ofrecía "Gobernar" a algo que no existe.
          Esto es historia, no algo sobre lo que actuar. */}
      {(row.tenantGone || row.tenantStatus === 'deleted') && (
        <Tooltip
          title={
            row.tenantGone
              ? 'No existe en la base: lo borraron a mano. Su gasto queda porque esa plata se pagó.'
              : 'Dado de baja. Su gasto queda porque esa plata se pagó.'
          }
        >
          <Chip
            size="small"
            variant="outlined"
            label={row.tenantGone ? 'no existe' : 'dado de baja'}
          />
        </Tooltip>
      )}
      {/* Un comercio apagado deja de consumir, así que sus
          números de la fila son ceros y sin esta marca se
          leería como un comercio que simplemente no usó la
          IA. La diferencia es que a este lo apagamos
          nosotros. */}
      {row.suspended && (
        <Tooltip
          title={row.suspendedReason || 'Sin motivo cargado: el comercio ve un mensaje genérico'}
        >
          <Chip size="small" color="error" label="pausado" />
        </Tooltip>
      )}
      {/* Solo cuando tiene fracción propia: un comercio con
          la global no tiene nada que señalar. */}
      {row.share !== null && row.share !== undefined && (
        <Tooltip title="Le bajaste el cupo desde «Gobernar»: tiene esta parte de su plan">
          <Chip
            size="small"
            color="warning"
            variant="outlined"
            label={`acotado al ${Math.round(row.share * 100)}% del plan`}
          />
        </Tooltip>
      )}
      {cupo && (
        <Tooltip title={cupo.title}>
          <Chip size="small" variant="outlined" label={cupo.label} />
        </Tooltip>
      )}
    </Stack>
  )
}

/** Lo que Henkart pagó por el comercio y, si usó su clave, lo que le cobró el proveedor. */
function PagaHenkart({ row }) {
  const { dinero } = useDinero()
  // «con su key» solo si este mes usó su clave: la diferencia con lo que pagó Henkart la pagó
  // el comercio. Mirar solo que los dos montos difieran no alcanzaba: en producción también
  // difieren para comercios que nunca cargaron una clave, y la línea afirmaba algo falso.
  const usoSuClave = row.usesOwnKey || (row.keySources || []).includes('tenant')

  return (
    <>
      <Typography variant="body2" sx={{ fontWeight: 500 }}>
        {dinero(row.platformCostUsd)}
      </Typography>
      {usoSuClave && row.tenantProviderCostUsd > row.platformCostUsd && (
        <Tooltip title="Todo lo que cobró el proveedor por su consumo, contando lo que pagó el comercio con su propia clave.">
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            {dinero(row.tenantProviderCostUsd)} en total, con su key
          </Typography>
        </Tooltip>
      )}
    </>
  )
}

/**
 * CUÁNTO USÓ DE SU CUPO DEL MES, EN PLATA Y EN CRÉDITOS, CADA UNO CON SU NOMBRE.
 *
 * Eran dos columnas separadas, «De su techo» y «De su plan», con un porcentaje suelto cada
 * una: no se sabía cuál era cuál ni contra qué se medía. Son dos topes del mismo cupo, y el
 * comercio se corta con el primero que llega al 100%.
 */
function CupoUsado({ row }) {
  const fila = (etiqueta, valor) => (
    <>
      <Typography variant="caption" color="text.secondary" sx={{ pt: '2px', whiteSpace: 'nowrap' }}>
        {etiqueta}
      </Typography>
      <Box sx={{ textAlign: 'right' }}>{valor}</Box>
    </>
  )

  return (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: 'auto auto',
        justifyContent: 'end',
        columnGap: 1.5,
        rowGap: 0.75,
      }}
    >
      {fila('En plata', <TechoEnPlata row={row} />)}
      {fila('En créditos', <DeSuPlan row={row} />)}
      <DeDondeSaleElCupo row={row} />
    </Box>
  )
}

/**
 * DE QUÉ PRECIO SALE EL CUPO, Y POR QUÉ PUEDE PASAR DEL 100%.
 *
 * Un comercio al 3.150% no se entendía: parecía que el freno no había andado. Lo gastado se
 * mide contra el cupo de HOY, y el cupo baja cuando baja el precio que paga o cuando se lo
 * acota a mano: lo que gastó antes, con un cupo más grande, cuenta igual. Pasó en 12/2026
 * con suscripciones de prueba a $15 y $100. No se afirma cuál de las dos causas fue: el
 * reporte no sabe qué cambió.
 */
function DeDondeSaleElCupo({ row }) {
  const precio = Number(row.contractedPriceArs)
  const pasado = Number(row.percentOfUsdCap) > 100 || Number(row.percentOfCap) > 100

  if (!(precio > 0) && !pasado) return null

  return (
    <Typography
      variant="caption"
      color={pasado ? 'warning.main' : 'text.secondary'}
      sx={{ gridColumn: '1 / -1', textAlign: 'right', maxWidth: 260, justifySelf: 'end' }}
    >
      {precio > 0 &&
        (row.platformAccount
          ? `Cuenta de Henkart: sale del plan a precio de catálogo, ${formatArs(precio)} por mes.`
          : `Sale de su plan a ${formatArs(precio)} por mes.`)}
      {pasado &&
        ` Pasó del 100%: lo gastado se mide contra su cupo de hoy, que puede ser más chico que cuando lo gastó (bajó el precio que paga o se lo acotaron). El freno corta lo que viene.`}
    </Typography>
  )
}

/**
 * CUÁNTO LLEVA DE SU TECHO EN PLATA.
 *
 * Va al lado del costo porque es lo que convierte el monto en una decisión: USD 4 no
 * dice nada solo, "USD 4 de un techo de USD 5" dice que a este comercio le quedan horas.
 *
 * El porcentaje de tokens («De su plan») no contesta esto: entre modelos de la cadena
 * hay 5x de tarifa, así que un comercio puede ir al 40% de sus tokens y al 95% de su
 * plata.
 */
function TechoEnPlata({ row }) {
  const { dinero } = useDinero()

  if (row.percentOfUsdCap === null || row.percentOfUsdCap === undefined) {
    return (
      <Typography variant="caption" color="text.disabled">
        sin techo
      </Typography>
    )
  }

  if (row.usdCap === 0) return <SinCupo />

  return (
    <Tooltip
      title={`${dinero(row.usdUsedForCap ?? row.platformCostUsd)} de un techo de ${dinero(row.usdCap)}${
        row.usdCapOverride
          ? ' (puesto a mano)'
          : row.allowance
            ? ' (su cupo de este mes)'
            : ' (su plan)'
      }`}
    >
      <Box>
        <Typography
          variant="body2"
          sx={{ fontWeight: row.percentOfUsdCap >= 80 ? 600 : 400 }}
          color={usageColor(row.percentOfUsdCap)}
        >
          {formatPercent(row.percentOfUsdCap)}
        </Typography>
        <BarraDeUso percent={row.percentOfUsdCap} />
      </Box>
    </Tooltip>
  )
}

/**
 * El porcentaje de SU parte, no del total de la plataforma. Es el número que anticipa el
 * corte: un comercio al 90% de su parte se queda sin IA aunque la plataforma vaya al 30%.
 */
function DeSuPlan({ row }) {
  if (row.percentOfCap === null || row.percentOfCap === undefined) {
    return (
      <Typography variant="body2" color="text.secondary">
        sin tope
      </Typography>
    )
  }

  if (row.creditCap === 0) return <SinCupo />

  return (
    <>
      <Typography
        variant="body2"
        sx={{ fontWeight: row.percentOfCap >= 80 ? 600 : 400 }}
        color={
          row.percentOfCap >= 80
            ? 'error.main'
            : row.percentOfCap >= 50
              ? 'warning.main'
              : 'text.secondary'
        }
      >
        {formatPercent(row.percentOfCap)}
      </Typography>
      <BarraDeUso percent={row.percentOfCap} />
    </>
  )
}

/**
 * Los tokens y, debajo, las llamadas a herramientas y las operaciones. Cada número dice qué
 * cuenta: eran tres columnas de números sueltos y solo la primera tenía unidad en el título.
 */
function ConsumoDelComercio({ row }) {
  return (
    <>
      {formatTokens(row.tokens)} tokens
      {/* LAS LLAMADAS A HERRAMIENTAS, DEBAJO DE LOS TOKENS.
          El backend las venía calculando y ninguna de las dos
          pantallas las mostraba, así que el gasto parecía ser
          todo de tokens. Medido el 16/10/2026: 1.605 tokens
          costaban USD 0,000553 y cuatro llamadas a Tavily USD
          0,032 — el 98,3% del total estaba fuera de la única
          columna visible. */}
      {row.toolCalls > 0 && (
        <Tooltip title="Búsquedas y extracciones web. Se cobran por llamada y suelen pesar más que los tokens.">
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            + {formatTokens(row.toolCalls)} llamadas
          </Typography>
        </Tooltip>
      )}
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
        {formatTokens(row.operations)} {Number(row.operations) === 1 ? 'operación' : 'operaciones'}
      </Typography>
    </>
  )
}

/**
 * La franja de color de la fila: roja para el que paga y cuesta más de lo que deja, naranja
 * para el que usa la IA sin un cobro confirmado. La cuenta interna no lleva: no paga a
 * propósito, y marcarla en rojo la confundía con un cliente que pierde plata.
 */
const franjaDelComercio = (margen, estilo) => {
  if (!margen) return null
  const categoria = classifyMarginTenant(margen)
  if (categoria === MARGIN_CATEGORY.LOSS) return estilo('error.main')
  if (categoria === MARGIN_CATEGORY.UNPAID && Number(margen.estimatedMarginArs) < 0) {
    return estilo('warning.main')
  }
  return null
}

/**
 * Un comercio en el celular: los mismos datos que la fila de la tabla, uno debajo del
 * otro, con la acción arriba. Una tabla de siete columnas en una pantalla de 375 px
 * obliga a deslizar de costado y a perder de vista el nombre del comercio.
 */
function TarjetaDelComercio({ row, margen, comparison, onGobernar }) {
  const { moneda } = useDinero()
  const datos = [
    [`Costo de IA (${moneda})`, <PagaHenkart key="paga" row={row} />],
    ['Cupo del mes usado', <CupoUsado key="cupo" row={row} />],
    ['vs mes anterior', <TendenciaDelComercio key="tendencia" row={row} comparison={comparison} />],
    ['Ganancia (ARS)', <MargenDelComercio key="margen" margen={margen} />],
    ['Consumo', <ConsumoDelComercio key="consumo" row={row} />],
  ]

  return (
    <Paper
      component="article"
      variant="outlined"
      aria-label={row.name}
      sx={{
        p: 2,
        borderRadius: 3,
        ...franjaDelComercio(margen, franja => ({
          borderLeft: '4px solid',
          borderLeftColor: franja,
        })),
      }}
    >
      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1 }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
            {row.name}
          </Typography>
          <ChipsDelComercio row={row} />
        </Box>
        <Box>
          <Button size="small" onClick={() => onGobernar(row)}>
            {row.tenantGone || row.tenantStatus === 'deleted' ? 'Ver' : 'Gobernar'}
          </Button>
        </Box>
      </Box>

      <Box
        component="dl"
        sx={{
          m: 0,
          mt: 1.5,
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) auto',
          columnGap: 2,
          rowGap: 1,
          '& dt': { color: 'text.secondary', fontSize: 13 },
          '& dd': { m: 0, textAlign: 'right', fontSize: 14 },
        }}
      >
        {datos.map(([etiqueta, valor]) => (
          <React.Fragment key={etiqueta}>
            <dt>{etiqueta}</dt>
            <dd>{valor}</dd>
          </React.Fragment>
        ))}
      </Box>
    </Paper>
  )
}

/**
 * LA IA CONTRA LO QUE DEJAN LOS COBROS.
 *
 * El freno dice cuánto se gastó contra un máximo, pero no si ese gasto deja plata: un mes
 * puede ir al 20% del freno y aun así costar más de lo que entró. Esto pone el gasto de IA
 * del mes al lado de lo que dejan los cobros del mismo mes.
 *
 * Los dos números salen del reporte de margen, el mismo de la pantalla de rentabilidad:
 * no se recalcula nada. Por eso la IA de acá incluye los impuestos del proveedor y puede
 * diferir del gasto de arriba, que es el importe imputado a la clave.
 */
function IaContraCobros({ totales, comercios }) {
  const { dineroArs } = useDinero()

  if (!totales || typeof totales !== 'object') return null

  const neto = Number(totales.totalNetPlanRevenueArs) || 0
  const ia = Number(totales.totalAiCostArs) || 0

  if (neto <= 0 && ia <= 0) return null

  const tope = Number(totales.aiRevenueShare) > 0 ? Number(totales.aiRevenueShare) : null
  const sumaIa = filas => filas.reduce((suma, fila) => suma + (Number(fila.aiCostArs) || 0), 0)
  const iaInternas = sumaIa(comercios.filter(fila => fila.billingExempt))
  const iaSinCobro = sumaIa(
    comercios.filter(fila => !fila.billingExempt && fila.revenueBasis === 'no_verified_payment'),
  )
  // Ya sumado en el total de IA: no tienen fila, pero Henkart lo pagó igual.
  const iaDeBaja = Number(totales.deletedTenantsAiCostArs) || 0
  const porcentaje = neto > 0 ? Math.round((ia / neto) * 1000) / 10 : null
  const color =
    porcentaje === null || porcentaje > 100
      ? 'error'
      : tope !== null && porcentaje > tope * 100
        ? 'warning'
        : 'success'
  const queda = neto - ia

  return (
    <Paper
      component="section"
      aria-labelledby="ia-contra-cobros"
      variant="outlined"
      sx={{ p: { xs: 2, md: 2.5 }, mb: 3, borderRadius: 3 }}
    >
      <Typography id="ia-contra-cobros" variant="subtitle1" sx={{ fontWeight: 700 }}>
        La IA contra el ingreso neto
      </Typography>

      {porcentaje === null ? (
        <Typography variant="body2" sx={{ mt: 1 }}>
          Este mes no entró ningún cobro verificado, así que ningún ingreso cubre los{' '}
          <strong>{dineroArs(ia)}</strong> de IA: por ahora es todo costo.
        </Typography>
      ) : (
        <>
          <Typography
            sx={{ mt: 1, fontWeight: 700, fontSize: { xs: 20, md: 24 } }}
            color={`${color}.main`}
          >
            La IA se lleva el {formatPercent(porcentaje)} del ingreso neto
          </Typography>
          <Box
            role="img"
            aria-label={`La IA se lleva el ${formatPercent(porcentaje)} del ingreso neto${
              tope !== null ? `, con un tope de ${Math.round(tope * 100)}%` : ''
            }`}
            sx={{ position: 'relative', mt: 1.5, mb: 1 }}
          >
            <LinearProgress
              variant="determinate"
              value={Math.min(100, porcentaje)}
              color={color}
              sx={{ height: 10, borderRadius: 5 }}
            />
            {tope !== null && (
              <Box
                aria-hidden
                sx={{
                  position: 'absolute',
                  top: -4,
                  bottom: -4,
                  left: `${tope * 100}%`,
                  width: 2,
                  bgcolor: 'text.primary',
                  borderRadius: 1,
                }}
              />
            )}
          </Box>
          {tope !== null && (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
              La línea negra es el tope de la IA: el {Math.round(tope * 100)}% del ingreso neto.
            </Typography>
          )}
          <Typography variant="body2" color="text.secondary">
            Ingreso neto del mes (lo cobrado menos IVA y comisión):{' '}
            <strong>{dineroArs(neto)}</strong>. IA, con los impuestos del proveedor:{' '}
            <strong>{dineroArs(ia)}</strong>.{' '}
            {queda >= 0 ? (
              <>
                Quedan <strong>{dineroArs(queda)}</strong> para correos y costos fijos.
              </>
            ) : (
              <>
                Faltan <strong>{dineroArs(-queda)}</strong> solo para cubrir la IA.
              </>
            )}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
            El total de arriba no suma los impuestos del proveedor: por eso los dos montos de IA no
            coinciden.
          </Typography>
        </>
      )}

      {(iaInternas > 0 || iaSinCobro > 0 || iaDeBaja > 0) && (
        <Box component="ul" sx={{ m: 0, mt: 1.5, pl: 2.5 }}>
          {iaInternas > 0 && (
            <Typography component="li" variant="body2" color="text.secondary">
              {dineroArs(iaInternas)} son de cuentas internas de Henkart, que no pagan a propósito.
            </Typography>
          )}
          {iaSinCobro > 0 && (
            <Typography component="li" variant="body2" color="text.secondary">
              {dineroArs(iaSinCobro)} son de comercios sin un cobro confirmado este mes.
            </Typography>
          )}
          {iaDeBaja > 0 && (
            <Typography component="li" variant="body2" color="text.secondary">
              {dineroArs(iaDeBaja)} son de comercios dados de baja, que ya no figuran en la tabla.
            </Typography>
          )}
        </Box>
      )}

      <Button size="small" href="/admin/plataforma/margen" sx={{ mt: 1.5, ml: -0.75 }}>
        Ver la rentabilidad por comercio
      </Button>
    </Paper>
  )
}

// De dónde sale el techo vigente. Se muestra porque un override que le gana en
// silencio a la variable de entorno convierte "ya lo cambié en Render y no pasa
// nada" en un misterio que cuesta media hora.
const BUDGET_SOURCE_LABEL = {
  auto: 'freno automático: lo comprometido por planes más un margen',
  panel: 'freno limitado desde el panel',
  env: 'freno tomado de la variable de entorno',
  default: 'freno de emergencia predeterminado',
  none: 'sin freno configurado',
}

const MENSAJE_FRENO_INVALIDO =
  'Tiene que ser mayor a cero. Dejalo vacío para no poner un máximo. Para apagar la IA, usá «Apagar la IA».'

/**
 * Cambiar el techo mueve un límite de seguridad, así que no es un campo suelto
 * en la pantalla: es un diálogo que pide el motivo y muestra qué implica.
 */
function BudgetDialog({ open, budget, onClose, onSaved }) {
  // El techo se ESCRIBE en dólares —es la unidad en la que el backend lo
  // compara contra el gasto— pero el resto de la pantalla lo MUESTRA en pesos.
  // Sin cerrar ese viaje de ida y vuelta, se escribe «100» y más tarde se lee
  // «ARS 153.000» en otra parte sin forma de relacionar los dos números.
  const { rate } = useDinero()
  // Lo que se edita es el máximo a mano, no el freno que rige: ese se calcula solo.
  const manual = budget.overrides || budget
  const hayMaximoAMano = budget.source === 'panel' || budget.usdSource === 'panel'
  const [tokens, setTokens] = useState('')
  const [usd, setUsd] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // Los valores vigentes al abrir, para poder comparar y mandar SOLO lo que
  // cambió. Sin esto, abrir el diálogo y guardar reescribiría los dos frenos
  // con el mismo motivo, ensuciando el historial con cambios que no ocurrieron.
  useEffect(() => {
    if (!open) return
    setTokens(manual.tokens === null ? '' : String(manual.tokens))
    setUsd(manual.usd === null || manual.usd === undefined ? '' : String(manual.usd))
    setReason('')
    setError('')
  }, [open, manual.tokens, manual.usd])

  /**
   * Un campo vacío significa "sin máximo": manda el freno automático.
   *
   * Cero no se acepta. En un freno, cero significa sin límite, y escrito acá se lee
   * como lo contrario: que la IA se apaga. `00000` da lo mismo, y es lo que queda al
   * borrar a medias. Para apagarla está el interruptor.
   */
  const valorDe = texto => (String(texto).trim() === '' ? null : Number(texto))
  const noEsMaximo = texto => String(texto).trim() !== '' && !(Number(texto) > 0)
  const tokensInvalido = noEsMaximo(tokens)
  const usdInvalido = noEsMaximo(usd)

  const submit = async ({ remove = false } = {}) => {
    setSaving(true)
    setError('')

    try {
      const data = await updatePlatformAiBudget(
        remove
          ? { tokens: null, usd: null, perTenantShare: null, reason }
          : {
              // Solo lo que se movió. Un campo que no cambió no viaja, así que
              // el historial registra el cambio que ocurrió y no tres.
              ...(String(tokens) !== String(manual.tokens ?? '')
                ? { tokens: valorDe(tokens) }
                : {}),
              ...(String(usd) !== String(manual.usd ?? '') ? { usd: valorDe(usd) } : {}),
              reason,
            },
      )
      onSaved(data)
      onClose()
    } catch (err) {
      setError(err?.response?.data?.message || 'No se pudo cambiar el freno.')
    } finally {
      setSaving(false)
    }
  }

  // El motivo es obligatorio del lado del servidor también; acá solo evita el
  // viaje de ida y vuelta.
  //
  // NO se exige además que algo haya cambiado, aunque el submit solo mande lo
  // que se movió. Un botón deshabilitado sin decir por qué es más confuso que
  // el caso que evitaría: si no se cambió nada, el backend contesta «No se
  // indicó ningún freno para cambiar», que dice exactamente qué pasó.
  const canSubmit = motivoSuficiente(reason) && !saving
  // Liberar no lee los campos, así que un valor inválido no lo traba.
  const canSave = canSubmit && !tokensInvalido && !usdInvalido

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Cambiar el freno de emergencia</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          El freno se calcula solo con lo comprometido por planes. Acá podés ponerle un máximo: solo
          lo baja. Rige de inmediato y queda registrado con tu email y el motivo.
        </Typography>

        <TextField
          label="Freno en tokens"
          type="number"
          fullWidth
          value={tokens}
          onChange={event => setTokens(event.target.value)}
          sx={{ mb: 2 }}
          error={tokensInvalido}
          helperText={
            tokensInvalido
              ? MENSAJE_FRENO_INVALIDO
              : 'Vacío = sin máximo: manda el freno automático.'
          }
        />

        {/* El techo en PLATA, que es el que importa de verdad: el mismo tope de
            tokens puede costar veinte dólares o cien según qué modelo esté
            respondiendo, y eso lo decide la cadena de respaldo. Hasta ahora
            solo se podía tocar por variable de entorno en Render, sin motivo
            ni historial. */}
        <TextField
          label="Freno en dólares (USD)"
          type="number"
          fullWidth
          value={usd}
          onChange={event => setUsd(event.target.value)}
          sx={{ mb: 2 }}
          error={usdInvalido}
          helperText={
            // El equivalente aparece MIENTRAS se escribe, que es cuando sirve
            // para decidir. Solo si hay cotización: sin ella, inventar una
            // conversión sería peor que no mostrarla.
            usdInvalido
              ? MENSAJE_FRENO_INVALIDO
              : Number(usd) > 0 && rate
                ? `Equivale a ${formatArs(Number(usd) * rate)} al cambio de hoy. Corta cuando el gasto del mes llega acá, aunque sobren tokens.`
                : 'Vacío = sin máximo: manda el freno automático.'
          }
        />

        <TextField
          label="Motivo"
          fullWidth
          multiline
          minRows={2}
          value={reason}
          onChange={event => setReason(event.target.value)}
          placeholder="Ej.: cortó a las 3am por un bulk import de 4.000 imágenes"
          error={motivoCorto(reason)}
          helperText={`Obligatorio, de al menos ${MOTIVO_MINIMO} caracteres. Dentro de tres meses el número solo no explica nada.`}
        />

        {hayMaximoAMano && (
          <Alert severity="info" sx={{ mt: 2 }}>
            Hoy manda un máximo fijado desde el panel. «Usar el freno automático» quita todos los
            máximos a la vez, sin tener que vaciar los campos.
          </Alert>
        )}

        {error && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          Cancelar
        </Button>
        {hayMaximoAMano && (
          <Button onClick={() => submit({ remove: true })} disabled={!canSubmit}>
            Usar el freno automático
          </Button>
        )}
        <Button variant="contained" onClick={() => submit()} disabled={!canSave}>
          Guardar
        </Button>
      </DialogActions>
    </Dialog>
  )
}

/**
 * Apaga o prende la IA de todos los comercios.
 *
 * Es un diálogo propio y no un campo del freno porque es otra decisión: un freno
 * limita, esto corta. Tenerlos juntos fue lo que hizo que un cero pareciera apagar la
 * IA cuando en realidad la dejaba sin límite.
 */
function AiSwitchDialog({ disabled, onClose, onSaved }) {
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    setSaving(true)
    setError('')

    try {
      onSaved(await setPlatformAiSwitch({ disabled: !disabled, reason }))
      onClose()
    } catch (err) {
      setError(err?.response?.data?.message || 'No se pudo cambiar el estado de la IA.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>
        {disabled ? 'Prender la IA' : 'Apagar la IA para todos los comercios'}
      </DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          {disabled
            ? 'La IA vuelve a funcionar para todos los comercios, con sus cupos y frenos de siempre.'
            : 'Se corta toda la IA, también para quienes usan su propia clave: asistentes, análisis de imagen, fondos y análisis de mercado. El resto de la tienda sigue funcionando. Lo que ya estaba en curso termina, y sigue apagada hasta que alguien la prenda.'}
        </Typography>

        <TextField
          label="Motivo"
          fullWidth
          multiline
          minRows={2}
          value={reason}
          onChange={event => setReason(event.target.value)}
          error={motivoCorto(reason)}
          helperText={`Obligatorio, de al menos ${MOTIVO_MINIMO} caracteres. Queda registrado con tu email.`}
        />

        {error && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          Cancelar
        </Button>
        <Button
          variant="contained"
          color={disabled ? 'primary' : 'error'}
          onClick={submit}
          disabled={!motivoSuficiente(reason) || saving}
        >
          {disabled ? 'Prender la IA' : 'Apagar la IA'}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

/**
 * Las dos palancas sobre UN comercio: acotarlo o apagarlo.
 *
 * POR QUÉ ES UN DIÁLOGO Y NO UN SWITCH EN LA FILA
 *
 * Apagarle la IA a un comercio es la acción más cara de esta pantalla y la
 * única irreversible desde el lado del comercio: él no puede volver a
 * prenderla. Un switch en la tabla la pone a un click de distancia de cualquier
 * scroll desprolijo, y sin motivo escrito no queda nadie que pueda explicar la
 * decisión dentro de tres meses.
 *
 * LAS DOS JUNTAS, Y NO EN DOS DIÁLOGOS
 *
 * Son la misma decisión sobre el mismo comercio, tomada con la misma
 * información a la vista. Separarlas obligaría a dos viajes para "bajale el
 * tope, y si sigue así apagalo".
 */
/**
 * El margen de un comercio, en pesos y en porcentaje.
 *
 * POR QUÉ LOS DOS NÚMEROS Y NO UNO
 *
 * Un comercio que deja $8.000 sobre un plan de $10.000 y otro que deja $8.000
 * sobre uno de $40.000 son negocios completamente distintos, y en la columna de
 * pesos se ven idénticos. El porcentaje es lo que permite ordenarlos y decidir
 * si un plan está mal puesto.
 *
 * `null` no es cero: quiere decir que el plan no tiene precio cargado, así que
 * no hay ingreso contra el que restar. Mostrar un cero ahí se leería como "no
 * deja nada", que es una afirmación sobre el negocio que nadie hizo.
 */
function MargenDelComercio({ margen }) {
  // `dineroArs` y no `dinero`: este número YA viene en pesos del backend, que
  // lo calcula restándole al precio del plan —nativo en pesos— los costos ya
  // convertidos. Pasarlo por `dinero` lo multiplicaría una segunda vez por el
  // tipo de cambio.
  const { dineroArs } = useDinero()

  if (!margen) {
    return (
      <Tooltip title="Este comercio no aparece en el reporte de margen">
        <Typography variant="body2" color="text.disabled">
          —
        </Typography>
      </Tooltip>
    )
  }

  const categoria = classifyMarginTenant(margen)
  const texto = MARGIN_CATEGORY_TEXT[categoria]

  if (categoria === MARGIN_CATEGORY.UNPRICED) {
    return (
      <Tooltip title={texto.help}>
        <Typography variant="body2" color="text.disabled">
          sin precio
        </Typography>
      </Tooltip>
    )
  }

  // EL MISMO NOMBRE QUE EN LA PANTALLA DE MARGEN.
  //
  // Antes cualquier número negativo decía «pierde plata», y el porcentaje nulo decía «sobre
  // plan sin precio». Las dos cosas estaban mal: la cuenta interna de Henkart no paga a
  // propósito (es gasto propio, no un cliente que pierde), y el porcentaje es nulo también
  // cuando el plan tiene precio pero no entró el cobro del mes.
  const color = {
    [MARGIN_CATEGORY.LOSS]: 'error.main',
    [MARGIN_CATEGORY.UNPAID]: 'warning.main',
    [MARGIN_CATEGORY.INTERNAL]: 'info.main',
    [MARGIN_CATEGORY.GAIN]: 'success.main',
  }[categoria]
  // Con su base escrita, como en la pantalla de margen: «-37%» solo no decía de qué.
  const porcentaje =
    margen.marginPercent === null || margen.marginPercent === undefined
      ? null
      : `${formatPercent(margen.marginPercent)} de lo cobrado`
  const detalle = [
    // El porcentaje solo con un cobro contra el cual medirlo: sin cobro no hay porcentaje.
    porcentaje,
    categoria === MARGIN_CATEGORY.GAIN ? null : texto.label.toLowerCase(),
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <Tooltip title={texto.help}>
      <Box>
        <Typography variant="body2" sx={{ fontWeight: 600 }} color={color}>
          {dineroArs(margen.estimatedMarginArs)}
        </Typography>
        {detalle && (
          <Typography variant="caption" color="text.secondary">
            {detalle}
          </Typography>
        )}
      </Box>
    </Tooltip>
  )
}

/**
 * Cuánto subió o bajó este comercio contra el mes anterior.
 *
 * POR QUÉ ESTA COLUMNA Y NO MÁS PORCENTAJES DE TECHO
 *
 * Todas las demás comparan contra un TOPE, y eso deja ciego al caso que más
 * plata cuesta: el comercio que se desliza. Duplica su consumo todos los meses
 * y sigue lejos de su techo, así que no enciende ninguna alarma hasta que ya se
 * comió el presupuesto. Acá se lo compara contra SÍ MISMO.
 *
 * Es distinto del detector de anomalías, que mira un día contra los días del
 * mismo mes y sirve para el salto brusco. Esto ve la pendiente.
 */
const TRIPLICO = 100
const SUBIO_FUERTE = 25

function TendenciaDelComercio({ row, comparison }) {
  const { dinero } = useDinero()

  // Sin días cerrados —el día 1 del mes— o sin gasto el mes pasado no hay
  // porcentaje que calcular. Son dos situaciones distintas y se dicen distinto:
  // la primera es "todavía no se puede saber", la segunda es "antes no gastaba".
  if (row.comparableUsd === null || row.comparableUsd === undefined) {
    return (
      <Tooltip title="Recién empieza el mes: todavía no hay ningún día cerrado contra el cual comparar">
        <Typography variant="body2" color="text.disabled">
          —
        </Typography>
      </Tooltip>
    )
  }

  const dias = comparison?.days
  const ventana = dias
    ? `los primeros ${dias} ${dias === 1 ? 'día' : 'días'} de cada mes`
    : 'el mismo tramo de cada mes'

  if (row.changePercent === null || row.changePercent === undefined) {
    // Gasta ahora y no gastaba antes. No hay múltiplo —dividir por cero daría
    // infinito— pero el caso es real y es justo el que hay que mirar.
    if (row.comparableUsd > 0) {
      return (
        <Tooltip title={`No tenía consumo en ${ventana} del mes anterior`}>
          <Chip size="small" color="warning" variant="outlined" label="nuevo" />
        </Tooltip>
      )
    }

    return (
      <Typography variant="body2" color="text.disabled">
        —
      </Typography>
    )
  }

  const subio = row.changePercent > 0
  const color =
    row.changePercent >= TRIPLICO
      ? 'error.main'
      : row.changePercent >= SUBIO_FUERTE
        ? 'warning.main'
        : row.changePercent <= -SUBIO_FUERTE
          ? 'success.main'
          : 'text.secondary'

  return (
    <Tooltip
      title={`${dinero(row.comparableUsd)} contra ${dinero(row.previousComparableUsd)} en ${ventana}. El mes anterior completo fueron ${dinero(row.previousUsd)}.`}
    >
      <Typography
        variant="body2"
        color={color}
        sx={{ fontWeight: Math.abs(row.changePercent) >= SUBIO_FUERTE ? 600 : 400 }}
      >
        {/* El signo se escribe a mano: un "+" adelante es lo que hace que la
            columna se barra con la vista sin leer el número. */}
        {subio ? '+' : ''}
        {formatPercent(row.changePercent)}
      </Typography>
    </Tooltip>
  )
}

/**
 * Suspender el comercio entero, o reactivarlo.
 *
 * QUÉ HACE Y QUÉ NO
 *
 * Mueve el estado del comercio. NO borra nada: productos, órdenes, clientes e
 * historial de facturación quedan intactos, y se puede volver atrás en un clic.
 *
 * El corte ya estaba implementado: tenantMiddleware resuelve únicamente
 * comercios activos, así que un suspendido deja de responder tanto en su tienda
 * como en su panel.
 *
 * POR QUÉ SUSPENDER Y NO BORRAR
 *
 * El caso que motiva esta pantalla es un comercio que cuesta más de lo que
 * paga, y para eso frenarlo alcanza. Borrarlo sería irreversible justo con los
 * datos que harían falta si después discute un cobro o reclama. Es la decisión
 * que se puede deshacer, y para algo que le corta el servicio a alguien que
 * paga, poder deshacerla vale más que ahorrar espacio.
 */
function SuspensionDelComercio({ row, onSaved, onClose }) {
  const [abierto, setAbierto] = useState(false)
  const [motivo, setMotivo] = useState('')
  const [guardando, setGuardando] = useState(false)
  const [error, setError] = useState('')

  // El reporte de gasto no trae el estado del comercio, así que lo que se sabe
  // acá es lo que el margen informó. Sin ese dato se asume activo: ofrecer
  // "suspender" sobre un comercio ya suspendido es un error recuperable, y el
  // backend lo deja en el mismo estado.
  const estaSuspendido = row?.tenantStatus === 'suspended'

  const aplicar = async () => {
    if (!estaSuspendido && !motivoSuficiente(motivo)) {
      setError(
        `Indicá por qué se suspende, en al menos ${MOTIVO_MINIMO} caracteres. Queda con tu email, por si el comercio reclama.`,
      )
      return
    }

    setGuardando(true)
    setError('')

    try {
      await updateTenantStatus({
        tenantId: row.tenantId,
        suspended: !estaSuspendido,
        reason: motivo.trim(),
      })
      setAbierto(false)
      await onSaved?.()
      onClose?.()
    } catch (err) {
      setError(err?.response?.data?.message || 'No se pudo cambiar el estado del comercio.')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <>
      <Paper variant="outlined" sx={{ p: 2, mt: 2, borderColor: 'error.light' }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
          {estaSuspendido ? 'Comercio suspendido' : 'Suspender el comercio entero'}
        </Typography>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1.5 }}>
          {estaSuspendido
            ? 'Hoy no puede vender ni entrar a su panel. Sus datos están intactos y se reactiva en un clic.'
            : 'Deja de vender y de entrar a su panel. No se borra nada: productos, órdenes, clientes e historial quedan intactos, y se puede volver atrás.'}
        </Typography>

        <Button
          variant="outlined"
          color={estaSuspendido ? 'success' : 'error'}
          onClick={() => {
            setMotivo('')
            setError('')
            setAbierto(true)
          }}
        >
          {estaSuspendido ? 'Reactivar el comercio' : 'Suspender el comercio'}
        </Button>
      </Paper>

      <Dialog open={abierto} onClose={() => setAbierto(false)} fullWidth maxWidth="xs">
        <DialogTitle>
          {estaSuspendido ? '¿Reactivar el comercio?' : '¿Suspender el comercio?'}
        </DialogTitle>
        <DialogContent>
          <Alert severity={estaSuspendido ? 'success' : 'warning'} sx={{ mb: 2 }}>
            {estaSuspendido ? (
              <>
                <strong>{row?.name}</strong> vuelve a vender y a poder entrar a su panel.
              </>
            ) : (
              <>
                <strong>{row?.name}</strong> deja de vender y de poder entrar a su panel, desde
                ahora. No se borra nada y se puede revertir.
              </>
            )}
          </Alert>

          {error && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {error}
            </Alert>
          )}

          {/* Sólo al suspender: volver a habilitar a alguien no hay que
              defenderlo ante nadie. */}
          {!estaSuspendido && (
            <TextField
              label="Por qué se suspende"
              fullWidth
              multiline
              minRows={2}
              value={motivo}
              onChange={event => setMotivo(event.target.value)}
              placeholder="Ej.: cuesta más de lo que paga desde junio y no respondió los avisos"
              error={motivoCorto(motivo)}
              helperText={`Al menos ${MOTIVO_MINIMO} caracteres. Queda con tu email y la fecha. Es lo que te va a permitir responder si el comercio reclama.`}
            />
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAbierto(false)} disabled={guardando}>
            Cancelar
          </Button>
          <Button
            variant="contained"
            color={estaSuspendido ? 'success' : 'error'}
            onClick={aplicar}
            disabled={guardando}
          >
            {guardando ? (
              <CircularProgress size={22} />
            ) : (
              <span>{estaSuspendido ? 'Reactivar' : 'Suspender'}</span>
            )}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}

/**
 * Dar de baja un comercio.
 *
 * SEPARADO DE LA SUSPENSIÓN, Y NO POR ORDEN VISUAL
 *
 * Suspender se deshace con un clic; esto no. Compartir botón, o incluso
 * compartir bloque sin una frontera clara, invita a confundir una operación
 * reversible con una que no lo es.
 *
 * QUÉ BORRA Y QUÉ NO
 *
 * Saca al comercio de toda operación y del reporte de margen. NO borra el libro
 * de consumo de IA: esas filas registran lo que Henkart PAGÓ, y sin ellas el
 * gasto mensual de la plataforma dejaría de cuadrar con lo que facturó el
 * proveedor. Tampoco borra órdenes ni facturación, que es documentación que hay
 * que poder mostrar si alguien discute un cobro.
 *
 * El comercio va a seguir apareciendo en la tabla de gasto, marcado como dado
 * de baja. Eso no es un defecto: el gasto ocurrió.
 *
 * POR QUÉ PIDE EL NOMBRE ESCRITO
 *
 * Un botón de confirmación se aprieta por inercia. Escribir el nombre obliga a
 * mirar cuál comercio es.
 */
function BajaDelComercio({ row, onSaved, onClose }) {
  const [abierto, setAbierto] = useState(false)
  const [nombre, setNombre] = useState('')
  const [motivo, setMotivo] = useState('')
  const [borrando, setBorrando] = useState(false)
  const [error, setError] = useState('')

  const nombreCoincide = nombre.trim() === row?.name

  const aplicar = async () => {
    setBorrando(true)
    setError('')

    try {
      await deleteTenant({
        tenantId: row.tenantId,
        confirmName: nombre.trim(),
        reason: motivo.trim(),
      })
      setAbierto(false)
      await onSaved?.()
      onClose?.()
    } catch (err) {
      setError(err?.response?.data?.message || 'No se pudo dar de baja el comercio.')
    } finally {
      setBorrando(false)
    }
  }

  return (
    <>
      <Paper variant="outlined" sx={{ p: 2, mt: 2, borderColor: 'error.main' }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 600, color: 'error.main' }}>
          Dar de baja el comercio
        </Typography>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1.5 }}>
          Lo saca de toda operación y del reporte de margen. No se deshace desde esta pantalla. Su
          gasto de IA sigue en la tabla, marcado: ese dinero ya se pagó.
        </Typography>

        <Button
          variant="contained"
          color="error"
          onClick={() => {
            setNombre('')
            setMotivo('')
            setError('')
            setAbierto(true)
          }}
        >
          Dar de baja
        </Button>
      </Paper>

      <Dialog open={abierto} onClose={() => setAbierto(false)} fullWidth maxWidth="xs">
        <DialogTitle>¿Dar de baja {row?.name}?</DialogTitle>
        <DialogContent>
          <Alert severity="error" sx={{ mb: 2 }}>
            <strong>Esto no se deshace desde acá.</strong> El comercio deja de operar, sus dominios
            dejan de resolver y sale del reporte de margen.
          </Alert>

          <Alert severity="info" sx={{ mb: 2 }}>
            Lo que <strong>no</strong> se borra: su gasto de IA, sus órdenes y su facturación. Son
            el registro de lo que se pagó y de lo que él pagó — hacen falta si después discute un
            cobro.
          </Alert>

          {error && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {error}
            </Alert>
          )}

          <TextField
            label="Por qué se da de baja"
            fullWidth
            multiline
            minRows={2}
            value={motivo}
            onChange={event => setMotivo(event.target.value)}
            placeholder="Ej.: pidió la baja por mail el 11/10"
            error={motivoCorto(motivo)}
            helperText={`Al menos ${MOTIVO_MINIMO} caracteres. Queda con tu email y la fecha.`}
          />

          <TextField
            label={`Escribí "${row?.name}" para confirmar`}
            fullWidth
            value={nombre}
            onChange={event => setNombre(event.target.value)}
            sx={{ mt: 2 }}
            helperText="Un botón se aprieta por inercia; escribir el nombre obliga a mirar cuál comercio es."
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAbierto(false)} disabled={borrando}>
            Cancelar
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={aplicar}
            // El nombre tiene que coincidir Y tiene que haber motivo. El backend
            // valida los dos igual; esto es para no hacer ir y volver.
            disabled={borrando || !nombreCoincide || !motivoSuficiente(motivo)}
          >
            {borrando ? <CircularProgress size={22} /> : <span>Dar de baja</span>}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}

/** A partir de cuántos días un tipo de cambio deja de ser confiable. */
const DIAS_PARA_AVISAR = 15

/**
 * El tipo de cambio: de dónde sale, hace cuánto se cargó y poder corregirlo.
 *
 * POR QUE LA ANTIGUEDAD ES TAN IMPORTANTE COMO EL NUMERO
 *
 * Un 1530 cargado hoy y un 1530 que quedo de hace tres meses se leen identicos
 * en la pantalla y significan cosas opuestas. El segundo quiere decir que el
 * margen de todos los comercios esta mal medido, y siempre para el mismo lado:
 * el peso se devalua, el costo real en pesos sube, y el margen se sigue
 * informando como si no hubiera pasado nada. Es el modo de falla silencioso
 * tipico: nada se rompe, los numeros simplemente mienten.
 *
 * DE DÓNDE SALE
 *
 * El servidor elige en este orden: el valor cargado acá, la variable
 * USD_ARS_RATE de Render, la cotización oficial del BCRA (Comunicación A 3500)
 * y, si esa no se pudo leer, un respaldo fijo. Solo la del BCRA es verificada:
 * se actualiza sola y queda guardada por fecha. Un valor cargado a mano gana
 * siempre, así que sin un botón para quitarlo el reporte quedaba marcado como
 * «no verificado» para siempre.
 */
const ORIGEN_DEL_CAMBIO = {
  bcra: fx =>
    `Cotización oficial del BCRA (Comunicación A 3500)${
      fx?.effectiveDate ? ` del ${fx.effectiveDate}` : ''
    }. Se actualiza sola.`,
  env: () =>
    'Viene de la variable USD_ARS_RATE de Render, sin verificar. Si la borrás, se usa la del BCRA.',
  fallback: () => 'Es un valor de respaldo del servidor: no se pudo leer la cotización del BCRA.',
}

function TipoDeCambioCard({ fx, onSaved }) {
  // null: cerrado. 'manual': cargar un valor. 'oficial': volver a la del BCRA.
  const [modo, setModo] = useState(null)
  const [valor, setValor] = useState('')
  const [motivo, setMotivo] = useState('')
  const [guardando, setGuardando] = useState(false)
  const [error, setError] = useState('')

  const rate = fx?.rate ?? null
  const dias = fx?.ageDays ?? null
  const manual = fx?.source === 'panel'
  const viejo = manual && Number.isFinite(dias) && dias >= DIAS_PARA_AVISAR
  // Sin verificar y sin que nadie lo haya cargado: la variable de entorno o el respaldo.
  const sinVerificar = !manual && fx?.source !== 'bcra'

  const abrir = nuevoModo => {
    setValor(rate ? String(rate) : '')
    setMotivo('')
    setError('')
    setModo(nuevoModo)
  }

  const cerrar = () => setModo(null)

  const guardar = async () => {
    const oficial = modo === 'oficial'
    const numero = Number(valor)

    if (!oficial && (!Number.isFinite(numero) || numero <= 0)) {
      setError('Poné cuántos pesos vale un dólar hoy.')
      return
    }

    if (!motivoSuficiente(motivo)) {
      setError(
        oficial
          ? `Indicá por qué volvés a la cotización oficial, en al menos ${MOTIVO_MINIMO} caracteres.`
          : `Indicá de dónde sacaste el valor, en al menos ${MOTIVO_MINIMO} caracteres, para que dentro de tres meses se entienda.`,
      )
      return
    }

    setGuardando(true)
    setError('')

    try {
      // `rate: null` quita el valor cargado a mano: el servidor vuelve a elegir solo.
      await updateUsdRate({ rate: oficial ? null : Math.round(numero), reason: motivo.trim() })
      setModo(null)
      await onSaved?.()
    } catch (err) {
      setError(err?.response?.data?.message || 'No se pudo guardar el tipo de cambio.')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <>
      <Paper variant="outlined" sx={{ p: 2, mb: 2, borderRadius: 3 }}>
        <Box
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 2,
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="caption" color="text.secondary">
              Tipo de cambio para expresar los costos en pesos
            </Typography>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
              <Typography variant="h6" sx={{ fontWeight: 600 }}>
                {rate ? `$${formatCambio(rate)} por dólar` : 'sin cargar'}
              </Typography>
              <Chip
                size="small"
                variant="outlined"
                color={fx?.verified ? 'success' : 'warning'}
                label={fx?.verified ? 'verificado' : 'sin verificar'}
              />
            </Box>
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
              {manual
                ? `Cargado a mano ${dias === 0 ? 'hoy' : `hace ${dias} ${dias === 1 ? 'día' : 'días'}`}${
                    fx?.updatedByEmail ? ` por ${fx.updatedByEmail}` : ''
                  }. Mientras esté cargado, gana sobre la cotización del BCRA.`
                : (ORIGEN_DEL_CAMBIO[fx?.source] || ORIGEN_DEL_CAMBIO.fallback)(fx)}
            </Typography>
          </Box>

          <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap' }}>
            {manual && (
              <Button variant="outlined" onClick={() => abrir('oficial')}>
                Volver a la cotización del BCRA
              </Button>
            )}
            <Button variant="contained" onClick={() => abrir('manual')}>
              {manual ? 'Actualizar' : 'Cargar a mano'}
            </Button>
          </Stack>
        </Box>

        {(viejo || sinVerificar) && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {viejo ? (
              <>
                <strong>Este valor tiene {dias} días.</strong> Si el dólar se movió, cada peso de
                esta pantalla está mal — y hacia el mismo lado: el costo real es más alto y el
                margen se ve mejor de lo que es. Volviendo a la cotización del BCRA se actualiza
                sola.
              </>
            ) : (
              <>
                <strong>El tipo de cambio no está verificado.</strong> Los pesos de esta pantalla
                salen de un valor que no es la cotización oficial, así que el margen de cada
                comercio puede estar lejos de la realidad.
              </>
            )}
          </Alert>
        )}
      </Paper>

      <Dialog open={modo !== null} onClose={cerrar} fullWidth maxWidth="xs">
        <DialogTitle>
          {modo === 'oficial' ? 'Volver a la cotización del BCRA' : 'Tipo de cambio'}
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            {modo === 'oficial'
              ? 'Se quita el valor cargado a mano y el reporte pasa a usar la cotización oficial del BCRA, que se actualiza sola y queda verificada. Si en Render está la variable USD_ARS_RATE, manda esa: para usar la del BCRA hay que borrarla.'
              : 'Cuántos pesos vale un dólar hoy. Se usa para mostrar en pesos los costos que los proveedores de IA facturan en dólares, y para el margen de cada comercio. No toca los precios de los planes, que ya están en pesos. Un valor cargado acá gana sobre la cotización del BCRA y figura como no verificado.'}
          </Typography>

          {error && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {error}
            </Alert>
          )}

          {modo === 'manual' && (
            <TextField
              label="Pesos por dólar"
              value={valor}
              onChange={event => setValor(event.target.value)}
              fullWidth
              margin="normal"
              type="number"
              slotProps={{ htmlInput: { min: 1 } }}
            />
          )}

          <TextField
            label={modo === 'oficial' ? 'Por qué' : 'De dónde sale'}
            placeholder={
              modo === 'oficial'
                ? 'El valor manual quedó viejo; uso la cotización oficial'
                : 'Dólar MEP del 11/10, pantalla de Ámbito'
            }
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
          <Button variant="contained" onClick={guardar} disabled={guardando}>
            {guardando ? (
              <CircularProgress size={22} />
            ) : (
              <span>{modo === 'oficial' ? 'Usar la del BCRA' : 'Guardar'}</span>
            )}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}

/**
 * El mes de UN comercio, día por día.
 *
 * QUÉ CONTESTA QUE LA TABLA NO
 *
 * La tabla dice que un comercio triplicó. Eso no alcanza para decidir: un
 * negocio que creció de a poco se cobra, y un salto de un día es un bug o un
 * abuso. Las dos cosas suman el mismo total y se resuelven distinto.
 *
 * POR QUÉ LA LÍNEA PUNTEADA
 *
 * Es el promedio diario del mes anterior. Sin una referencia, una serie de
 * barras es un dibujo: todas las series de gasto tienen picos. Con la línea, un
 * pico es "tres veces lo que gastaba por día el mes pasado", que ya es una
 * afirmación. Es el mismo criterio que usa el detector de anomalías —comparar
 * al comercio contra sí mismo— pero sobre el mes y no sobre el día.
 *
 * SE PIDE AL ABRIR ESTE DIÁLOGO Y NO CON EL REPORTE: son treinta y un valores
 * por comercio, y la pantalla general se abre para mirar el total.
 */
function EvolucionDelComercio({ tenantId, period }) {
  const { dinero } = useDinero()
  const [estado, setEstado] = useState({ cargando: true, error: '', detalle: null })

  useEffect(() => {
    const signal = { cancelled: false }

    setEstado({ cargando: true, error: '', detalle: null })

    getTenantAiSpendDetail(tenantId, period)
      .then(detalle => {
        if (signal.cancelled) return

        // Una respuesta vacía se trata como una falla y no como un detalle en
        // blanco: destructurar `undefined` tumbaría el diálogo entero, y lo
        // que se viene a hacer acá —acotar, pausar— no depende del gráfico.
        setEstado({
          cargando: false,
          error: detalle ? '' : 'No se pudo cargar la evolución de este comercio.',
          detalle: detalle || null,
        })
      })
      .catch(err => {
        if (signal.cancelled) return

        setEstado({
          cargando: false,
          error: err?.response?.data?.message || 'No se pudo cargar la evolución de este comercio.',
          detalle: null,
        })
      })

    return () => {
      signal.cancelled = true
    }
  }, [tenantId, period])

  if (estado.cargando) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
        <CircularProgress size={24} />
      </Box>
    )
  }

  // Que falle la evolución no puede dejar sin usar el diálogo: lo que se viene
  // a hacer acá es acotar o pausar, y eso no depende de este gráfico.
  if (estado.error) {
    return (
      <Alert severity="warning" sx={{ mb: 2 }}>
        {estado.error}
      </Alert>
    )
  }

  // Con los valores por defecto puestos acá y no en cada uso: un backend más
  // viejo que esta pantalla puede no mandar alguna de las listas, y que falte
  // una no puede dejar el diálogo sin abrir.
  const {
    daily = [],
    previousDaily = [],
    previousTotals = { costUsd: 0 },
    comparison = {},
    byMetric = [],
  } = estado.detalle

  const maximo = Math.max(...daily.map(d => d.costUsd), 0)

  if (maximo <= 0) {
    return (
      <Alert severity="info" sx={{ mb: 2 }}>
        Sin consumo registrado en el período.
        {previousTotals.costUsd > 0 &&
          ` El mes anterior gastó ${dinero(previousTotals.costUsd)}: dejó de consumir.`}
      </Alert>
    )
  }

  const promedioAnterior = previousDaily.length ? previousTotals.costUsd / previousDaily.length : 0
  const peorDia = daily.reduce((peor, d) => (d.costUsd > peor.costUsd ? d : peor), daily[0])

  return (
    <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
      <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
        Cómo gastó el mes
      </Typography>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1.5 }}>
        {comparison.days > 0 && comparison.previousCostUsd !== null
          ? `${dinero(comparison.costUsd)} en los primeros ${comparison.days} días, contra ${dinero(comparison.previousCostUsd)} en los mismos días de ${estado.detalle.previousPeriod}.`
          : 'Todavía no hay días cerrados para comparar contra el mes anterior.'}{' '}
        Día más caro: el {peorDia.day}, {dinero(peorDia.costUsd)}.
      </Typography>

      <Box
        sx={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: '2px',
          height: 96,
          mb: 0.5,
          position: 'relative',
        }}
      >
        {/* El promedio diario del mes anterior, para que cada barra se lea
            contra algo. Solo se dibuja si entra en el gráfico: con un pico que
            la deja muy abajo, la línea pegada al piso no dice nada, y arriba
            del máximo quedaría fuera del recuadro. */}
        {promedioAnterior > 0 && promedioAnterior <= maximo && (
          <Box
            sx={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: `${(promedioAnterior / maximo) * 100}%`,
              borderTop: '1px dashed',
              borderColor: 'warning.main',
              pointerEvents: 'none',
            }}
          />
        )}
        {daily.map(dia => (
          <Tooltip
            key={dia.day}
            title={`Día ${dia.day}: ${dinero(dia.costUsd)} · ${formatTokens(dia.operations)} operaciones`}
          >
            <Box
              sx={{
                flex: 1,
                minWidth: 0,
                alignSelf: 'flex-end',
                // Los días en cero dejan una marca de 2px en vez de nada: una
                // barra ausente y una barra de valor chico se tienen que poder
                // distinguir, o el eje no se puede leer.
                height: dia.costUsd > 0 ? `${Math.max(4, (dia.costUsd / maximo) * 100)}%` : '2px',
                bgcolor: dia.costUsd > 0 ? 'primary.main' : 'divider',
                borderRadius: '2px 2px 0 0',
              }}
            />
          </Tooltip>
        ))}
      </Box>

      {/* La referencia va en texto y no solo como línea: una línea punteada sin
          leyenda es decoración. */}
      <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
        <Typography variant="caption" color="text.secondary">
          Día 1
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {promedioAnterior > 0
            ? `Promedio diario de ${estado.detalle.previousPeriod}: ${dinero(promedioAnterior)}`
            : `Sin consumo en ${estado.detalle.previousPeriod}`}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          Día {daily.length}
        </Typography>
      </Stack>

      {/* EN QUÉ se le fue. El mismo total repartido en análisis de mercado o en
          mensajes del agente lleva a palancas distintas: una se apaga, la otra
          se cambia de modelo. */}
      {byMetric.length > 0 && (
        <Stack spacing={0.25} sx={{ mt: 1.5 }}>
          {byMetric.slice(0, 4).map(fila => (
            <Stack key={fila.metric} direction="row" sx={{ justifyContent: 'space-between' }}>
              <Typography variant="caption" color="text.secondary">
                {metricLabel(fila.metric)}
              </Typography>
              <Typography variant="caption" sx={{ fontWeight: 500 }}>
                {dinero(fila.costUsd)}
              </Typography>
            </Stack>
          ))}
        </Stack>
      )}
    </Paper>
  )
}

// Lo que el diálogo muestra al abrir: la fracción guardada, en porcentaje.
const porcentajeInicial = row =>
  row.share === null || row.share === undefined ? '' : String(Math.round(row.share * 10000) / 100)

function TenantPolicyDialog({ row, period, onClose, onSaved }) {
  const { dinero } = useDinero()
  const [share, setShare] = useState('')
  const [usdCap, setUsdCap] = useState('')
  const [suspended, setSuspended] = useState(false)
  const [suspendedReason, setSuspendedReason] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // Los valores vigentes al abrir, para poder comparar y mandar SOLO lo que
  // cambió — mismo criterio que el diálogo del techo.
  useEffect(() => {
    if (!row) return
    setShare(porcentajeInicial(row))
    setUsdCap(
      row.usdCapOverride === null || row.usdCapOverride === undefined
        ? ''
        : String(row.usdCapOverride),
    )
    setSuspended(row.suspended === true)
    setSuspendedReason(row.suspendedReason || '')
    setReason('')
    setError('')
  }, [row])

  // La página lo monta solo con comercio elegido; esto cubre cualquier otro
  // llamador. Va DESPUÉS de todos los hooks: un return temprano arriba
  // cambiaría la cantidad de hooks entre renders y rompe el orden.
  if (!row) return null

  // Se escribe en porcentaje y viaja como fracción. Vacío significa "el plan
  // entero", no cero: el backend distingue null de no mandar el campo.
  const shareValue = String(share).trim() === '' ? null : Math.round(Number(share) * 100) / 10000

  // El tope que resulta, en tokens: es lo que se compara contra lo que el comercio
  // ya consumió, que está en la misma fila.
  const porcentajeDelPlan = shareValue === null ? 100 : Math.round(shareValue * 10000) / 100
  const topeResultante = row.planCredits ? Math.floor(row.planCredits * (shareValue ?? 1)) : null

  // Vacío = el tope de su plan. Igual que el cupo, el backend distingue null de no
  // mandar el campo.
  const usdCapValue = String(usdCap).trim() === '' ? null : Number(usdCap)

  const submit = async () => {
    setSaving(true)
    setError('')

    try {
      const data = await updateTenantAiPolicy({
        tenantId: row.tenantId,
        ...(String(share) !== porcentajeInicial(row) ? { share: shareValue } : {}),
        ...(String(usdCap) !== String(row.usdCapOverride ?? '') ? { usdCap: usdCapValue } : {}),
        ...(suspended !== row.suspended
          ? { suspended, suspendedReason }
          : // El motivo visible puede cambiar sin que cambie el interruptor.
            suspended && suspendedReason !== (row.suspendedReason || '')
            ? { suspended: true, suspendedReason }
            : {}),
        reason,
      })

      onSaved(data)
      onClose()
    } catch (err) {
      setError(err?.response?.data?.message || 'No se pudo cambiar la política de este comercio.')
    } finally {
      setSaving(false)
    }
  }

  const canSubmit = motivoSuficiente(reason) && !saving

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{row.name}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Este comercio lleva {formatTokens(row.tokens)} tokens
          {row.toolCalls > 0
            ? `, ${formatTokens(row.toolCalls)} llamadas a herramientas`
            : ''} y {dinero(row.platformCostUsd)} a cargo de Henkart en el período. Los cambios
          rigen de inmediato y solo afectan a este comercio.
        </Typography>

        {/* ARRIBA DE LAS PALANCAS, A PROPÓSITO.
            Lo que se decide acá —acotarlo, pausarlo— depende de si el comercio
            creció de a poco o se desbocó un día, y ese es justo el dato que la
            tabla no tiene. Con el gráfico debajo de los campos, la decisión se
            toma antes de verlo. */}
        <EvolucionDelComercio tenantId={row.tenantId} period={period} />

        <TextField
          label="Su cupo del plan (%)"
          type="number"
          fullWidth
          value={share}
          onChange={event => setShare(event.target.value)}
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { step: 1, min: 1, max: 100 } }}
          helperText={
            topeResultante
              ? `${porcentajeDelPlan}% de su plan = ${formatTokens(topeResultante)} créditos al mes. Solo se puede bajar. Vacío = el plan entero.`
              : 'Entre 1 y 100. Solo se puede bajar. Vacío = el plan entero.'
          }
        />

        {/* EL TECHO EN PLATA, al lado del de tokens y no en su lugar.

            El de arriba acota CANTIDADES, y el catálogo de precios explica por qué
            eso no controla el gasto: entre un modelo y otro de la cadena hay 5x
            de diferencia de tarifa, así que el mismo tope de tokens puede costar
            veinte dólares o cien según quién conteste — y eso lo decide la
            cadena de respaldo, no una política.

            Van los dos porque miden cosas distintas y las dos sirven: el cupo baja
            todo en proporción, esto pone un número. */}
        <TextField
          label="Su techo en dólares del mes"
          type="number"
          fullWidth
          value={usdCap}
          onChange={event => setUsdCap(event.target.value)}
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { step: 'any', min: 0.01 } }}
          helperText={
            usdCapValue
              ? `Este comercio no va a costar más de USD ${usdCapValue} este mes. No puede superar el tope de su plan.`
              : `Vacío = el tope de su plan (este mes, ${row.usdCap === null ? 'sin tope' : `USD ${row.usdCap}`}). Poné un número para bajarlo.`
          }
        />

        {/* El interruptor. Se separa visualmente del campo de arriba porque son
            decisiones de peso distinto: una acota, la otra apaga. */}
        <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
          <FormControlLabel
            control={
              <Switch
                checked={suspended}
                onChange={event => setSuspended(event.target.checked)}
                color="error"
              />
            }
            label="Pausar las funciones de IA de este comercio"
          />
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            No se repone el mes que viene ni se levanta solo: lo tenés que volver a prender vos.
            Corta también si el comercio usa su propia clave.
          </Typography>

          {suspended && (
            <TextField
              label="Qué va a ver el comercio"
              fullWidth
              value={suspendedReason}
              onChange={event => setSuspendedReason(event.target.value)}
              sx={{ mt: 2 }}
              placeholder="Ej.: factura de agosto impaga"
              helperText="Se le muestra al comercio cuando intente usar la IA. Sin esto abre un ticket para preguntar qué pasó."
            />
          )}
        </Paper>

        <TextField
          label="Motivo"
          fullWidth
          multiline
          minRows={2}
          value={reason}
          onChange={event => setReason(event.target.value)}
          placeholder="Ej.: consumió el 60% del presupuesto del mes en tres días"
          error={motivoCorto(reason)}
          helperText={`Obligatorio, de al menos ${MOTIVO_MINIMO} caracteres, y es para adentro: queda con tu email en el registro del cambio.`}
        />

        {error && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}

        {/* SUSPENDER EL COMERCIO ENTERO: aparte de todo lo de arriba.

            Va en su propio bloque, abajo, y con su propio botón, porque es una
            decisión de otra naturaleza. Lo de arriba acota o apaga la IA y el
            comercio sigue vendiendo; esto lo deja sin tienda y sin panel.

            Si compartiera el botón "Guardar" con el resto, alguien que vino a
            ajustar una fracción podría cortarle el servicio a un comercio que
            paga sin haberlo decidido. */}
        {/* Un comercio que ya no existe no se suspende ni se da de baja: no hay
            nada que hacerle. Su fila sigue en la tabla porque el gasto ocurrió,
            pero ofrecerle acciones sería prometer algo que no se puede. */}
        {row?.tenantGone || row?.tenantStatus === 'deleted' ? (
          <Alert severity="info" sx={{ mt: 2 }}>
            {row.tenantGone
              ? 'Este comercio no existe en la base: alguien lo borró a mano. Su gasto sigue acá porque esa plata se pagó, pero no hay nada que gobernar.'
              : 'Este comercio está dado de baja. Su gasto sigue acá porque esa plata se pagó.'}
          </Alert>
        ) : (
          <>
            <SuspensionDelComercio row={row} onSaved={onSaved} onClose={onClose} />
            <BajaDelComercio row={row} onSaved={onSaved} onClose={onClose} />
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          Cancelar
        </Button>
        <Button variant="contained" onClick={submit} disabled={!canSubmit}>
          Guardar
        </Button>
      </DialogActions>
    </Dialog>
  )
}

function ContenidoDelGasto({ fx, fxEstado, onFxSaved }) {
  const { dinero, moneda } = useDinero()
  const [loading, setLoading] = useState(true)
  // El margen por comercio. Es el MISMO reporte que la pantalla de margen, no
  // un calculo nuevo: dos calculos del mismo numero terminarian dando cifras
  // distintas para el mismo comercio en dos pantallas del mismo panel.
  const [margen, setMargen] = useState([])
  // Los totales del mismo reporte: lo que dejan los cobros contra lo que costó la IA.
  const [margenTotales, setMargenTotales] = useState(null)
  // En el celular la tabla de comercios pasa a tarjetas.
  const angosta = useMediaQuery('(max-width:700px)')
  const [forbidden, setForbidden] = useState(false)
  const [error, setError] = useState('')
  const [report, setReport] = useState(null)
  const [editing, setEditing] = useState(false)
  const [switching, setSwitching] = useState(false)
  // El comercio cuya política se está editando, o null. Se guarda la fila
  // entera y no el id: el diálogo muestra su consumo para poder decidir con el
  // número a la vista, y volver a buscarlo en el reporte sería reconstruir algo
  // que ya se tenía en la mano.
  const [governing, setGoverning] = useState(null)
  // Los dados de baja siguen en el reporte porque su gasto se pagó, pero no hay nada que
  // hacer con ellos: van cerrados para que no tapen a los que sí se gobiernan.
  const [mostrarDadosDeBaja, setMostrarDadosDeBaja] = useState(false)

  const load = useCallback(async ({ signal } = {}) => {
    setLoading(true)
    setError('')
    setForbidden(false)

    try {
      const [gasto, reporteMargen] = await Promise.allSettled([
        getPlatformAiSpend(),
        getPlatformMarginReport(),
      ])

      if (signal?.cancelled) return

      if (gasto.status === 'rejected') throw gasto.reason

      setReport(gasto.value)
      // Si falla el margen, la columna queda en guiones y el resto de la
      // pantalla sirve igual. Al reves no: sin gasto no hay nada que mirar.
      setMargen(reporteMargen.status === 'fulfilled' ? reporteMargen.value?.tenants || [] : [])
      setMargenTotales(
        reporteMargen.status === 'fulfilled' ? reporteMargen.value?.totals || null : null,
      )
    } catch (err) {
      if (signal?.cancelled) return

      if (err?.response?.status === 403) {
        setForbidden(true)
      } else {
        setError(err?.response?.data?.message || 'No se pudo cargar el gasto de IA.')
      }
    } finally {
      if (!signal?.cancelled) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const signal = { cancelled: false }
    load({ signal })
    return () => {
      signal.cancelled = true
    }
  }, [load])

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
        <CircularProgress />
      </Box>
    )
  }

  if (forbidden) {
    return (
      <Box sx={{ maxWidth: 480, mx: 'auto', mt: 8 }}>
        <Alert severity="warning">No tenés acceso a este reporte.</Alert>
      </Box>
    )
  }

  if (error) {
    return (
      <Box sx={{ maxWidth: 480, mx: 'auto', mt: 8 }}>
        <Alert severity="error">{error}</Alert>
      </Box>
    )
  }

  if (!report) return null

  const {
    budget,
    commitment,
    consumption,
    breaker,
    byMetric,
    byModel = [],
    byModelRoute = [],
    quality,
    byTenant,
    forecast,
    degradation,
    aiSwitch,
    anomalies,
    // Contra qué se comparó cada comercio. Sin esto, el porcentaje de la
    // columna «vs anterior» no se puede leer: «+180%» significa una cosa si
    // son doce días contra doce y otra si es un mes entero contra otro.
    comparison,
    settingHistory,
  } = report
  const percent = consumption.percentUsed
  // El freno en plata, contra lo gastado MÁS lo reservado: es la suma que mira el corte.
  const percentUsd =
    consumption.percentUsdUsed === null || consumption.percentUsdUsed === undefined
      ? null
      : consumption.percentUsdUsed
  const gastadoUsd =
    (Number(consumption.estimatedCostUsd) || 0) + (Number(consumption.reservedCostUsd) || 0)

  // Indexado por comercio: recorrer el array del margen por cada fila de la
  // tabla seria cuadratico, y con cientos de comercios eso se nota.
  const margenPorComercio = new Map(margen.map(fila => [String(fila.tenantId), fila]))
  const esDeBaja = row => Boolean(row.tenantGone || row.tenantStatus === 'deleted')
  const dadosDeBaja = (byTenant || []).filter(esDeBaja)
  const comerciosVisibles = mostrarDadosDeBaja
    ? byTenant || []
    : (byTenant || []).filter(row => !esDeBaja(row))

  // Contra qué se mide la barra de cada función. Solo lo positivo: un ajuste negativo
  // (una devolución del proveedor) no es una función que consuma.
  const costoDeLasFunciones = (byMetric || []).reduce(
    (suma, fila) => suma + Math.max(0, Number(fila.costUsd) || 0),
    0,
  )

  return (
    <Box sx={{ p: { xs: 2, md: 4 }, maxWidth: 1180, mx: 'auto' }}>
      <Typography
        component="h1"
        sx={{
          fontFamily: 'Montserrat, Roboto, ui-sans-serif, system-ui, sans-serif',
          fontWeight: 800,
          fontSize: { xs: 26, md: 32 },
          letterSpacing: '-0.02em',
          lineHeight: 1.15,
        }}
      >
        Gasto de IA de la plataforma
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75, mb: 3 }}>
        Período {report.period} · lo que paga Henkart por los comercios que usan la key compartida.
        {/* TRES ESTADOS Y NO DOS. Esto miraba `fx?.rate`, que es null tanto
            mientras la cotización viaja como cuando falló, así que durante la
            carga afirmaba «no hay tipo de cambio cargado» —y se desdecía medio
            segundo después—. */}
        {fxEstado === FX.CARGANDO
          ? ' Cargando el tipo de cambio…'
          : fx?.rate
            ? ` Los montos están en pesos (ARS), a $${formatCambio(fx.rate)} por dólar.`
            : ' Los montos están en dólares (USD): no hay tipo de cambio cargado.'}
      </Typography>

      <Alert severity="info" sx={{ mb: 3, borderRadius: 3 }}>
        <strong>Cómo leer este reporte:</strong> costo de IA es el importe imputado a la clave de
        Henkart según el uso registrado y el catálogo de precios; puede ser estimado y no equivale a
        una factura conciliada. Los tokens y las llamadas son unidades de consumo, no dinero. Las
        herramientas externas (por ejemplo, búsquedas web) se muestran separadas porque pueden
        costar más que los tokens. Las reservas son presupuesto comprometido todavía no liquidado.
        El consumo con clave propia (BYOK) lo paga el comercio y se informa separado del gasto de
        Henkart.
      </Alert>

      {/* Arriba de todo porque es el número del que depende el resto: si está
          viejo, cada peso de esta pantalla está mal. */}
      <TipoDeCambioCard fx={fx} onSaved={onFxSaved} />

      {/* LA COTIZACIÓN NO CARGÓ, Y HAY QUE DECIRLO.

          Hasta ahora este caso era silencioso: fallaba la llamada, los montos
          caían a dólares y nada lo anunciaba. Con el símbolo `$` en las dos
          monedas, la pantalla pasaba a mostrar números 1.530 veces más chicos
          sin ninguna señal — y la columna de margen, que nace en pesos, seguía
          en pesos al lado. La fila quedaba mezclada e incomparable, que es
          justo la comparación para la que existe esta tabla. */}
      {fxEstado === FX.SIN_CAMBIO && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          <strong>No se pudo cargar el tipo de cambio.</strong> Los costos se muestran en dólares
          (USD), que es como los factura el proveedor. La columna «Margen» sigue en pesos (ARS)
          porque nace en pesos: en esta tabla las dos monedas conviven, y cada número lleva su
          código adelante.
        </Alert>
      )}

      {breaker.tripped && (
        <Alert severity="error" sx={{ mb: 2 }}>
          <strong>El disyuntor cortó el {formatDate(breaker.trippedAt)}.</strong> La IA está
          detenida para todos los comercios sobre la key de la plataforma. Los que tienen key propia
          siguen funcionando.
        </Alert>
      )}

      {/* EN QUÉ ESCALÓN DE SERVICIO ESTÁ.

          El servicio se degrada solo antes de cortar, y eso tiene que ser
          visible: un asistente que de golpe contesta peor, sin nada en pantalla
          que lo explique, se diagnostica como un bug del agente y se busca
          durante horas en el lugar equivocado.

          Solo aparece cuando hay degradación: en modo normal no hay nada que
          contar. */}
      {aiSwitch?.disabled && (
        <Alert severity="error" sx={{ mb: 2 }}>
          <strong>La IA está apagada para todos los comercios.</strong>
          {aiSwitch.changedByEmail &&
            ` La apagó ${aiSwitch.changedByEmail}${aiSwitch.changedAt ? ` el ${formatDate(aiSwitch.changedAt)}` : ''}.`}
          {aiSwitch.reason && ` Motivo: ${aiSwitch.reason}`}
        </Alert>
      )}

      {degradation && degradation.level !== 'normal' && !breaker.tripped && (
        <Alert severity={degradation.level === 'essential' ? 'error' : 'warning'} sx={{ mb: 2 }}>
          <strong>
            {degradation.level === 'essential' ? 'Solo lo esencial.' : 'Modo economía.'}
          </strong>{' '}
          El gasto va por el {formatPercent(degradation.percentUsed)} del freno (el más alto de los
          dos, plata o tokens), así que se está respondiendo con el modelo más barato de la cadena.
          {degradation.level === 'essential'
            ? ' Además están pospuestos el análisis de mercado y las ediciones de imagen. El asistente de las tiendas sigue contestando.'
            : ` A partir del ${degradation.essentialAt}% se posponen además el análisis de mercado y las ediciones de imagen.`}{' '}
          Se levanta solo cuando baja el consumo o arranca el mes.
        </Alert>
      )}

      {/* HACIA DÓNDE VA EL MES.

          Va arriba de todo —solo debajo del corte, que ya ocurrió— porque es lo
          único de esta pantalla que mira adelante. El resto dice cuánto se
          gastó, y para cuando ese número alarma, ya se gastó.

          Solo se muestra si va a pasarse: un cartel que aparece todos los
          meses diciendo «vas bien» enseña a no leerlo, y el porcentaje de
          consumo que está justo abajo ya cubre el caso tranquilo. */}
      {forecast?.willExhaust && !breaker.tripped && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          <strong>
            {forecast.exhaustionDay
              ? `Al ritmo actual, el freno se alcanza el día ${forecast.exhaustionDay}.`
              : 'Al ritmo actual, el mes cierra por encima del freno.'}
          </strong>{' '}
          Proyección: {dinero(forecast.projectedUsd)} sobre un freno de {dinero(budget.usd)} (
          {formatPercent(forecast.projectedPercent)}).{' '}
          {forecast.basis === 'recent'
            ? `Calculado con el ritmo de los últimos ${forecast.recentWindowDays} días (${dinero(forecast.recentAvgUsd)} por día), que viene más alto que el promedio del mes (${dinero(forecast.dailyAvgUsd)}).`
            : `Calculado con el promedio del mes, ${dinero(forecast.dailyAvgUsd)} por día.`}
        </Alert>
      )}

      {/* Sin techo configurado no hay nada que medir, y es una situación
          distinta de "el techo es cero". El backend manda null justamente para
          poder distinguirlas acá. */}
      {!budget.configured && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          No hay freno de emergencia configurado (<code>AI_PLATFORM_MONTHLY_TOKEN_BUDGET</code>).
          Cada comercio sigue limitado por su plan, pero <strong>nada corta el gasto total</strong>.
        </Alert>
      )}

      {/* El freno corta para TODOS. Por debajo de lo vendido, puede dejar sin IA a un
          comercio con cupo disponible: es el único caso en que frena a quien pagó. */}
      {(commitment?.brakeBelowTokens || commitment?.brakeBelowUsd) && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          <strong>El freno está por debajo de lo vendido.</strong> Los planes comprometen{' '}
          {formatTokens(commitment.tokens)} tokens y hasta {dinero(commitment.usd)} al mes. Al
          llegar al freno la IA se corta para todos, aunque tengan cupo disponible.
        </Alert>
      )}

      <Paper variant="outlined" sx={{ p: { xs: 2, md: 3 }, mb: 3, borderRadius: 3 }}>
        <Typography variant="body2" color="text.secondary" sx={{ fontWeight: 600 }}>
          Lo que pagó Henkart por la IA este mes
        </Typography>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          sx={{
            justifyContent: 'space-between',
            alignItems: { xs: 'flex-start', sm: 'baseline' },
          }}
        >
          <Typography
            sx={{
              fontFamily: 'Montserrat, Roboto, ui-sans-serif, system-ui, sans-serif',
              fontWeight: 800,
              fontSize: { xs: 32, md: 40 },
              letterSpacing: '-0.02em',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {dinero(consumption.estimatedCostUsd)}
          </Typography>
        </Stack>

        {/* LOS DOS FRENOS, CADA UNO CON SU NOMBRE.

            Debajo del gasto en plata había un solo porcentaje, «0,3% del freno», que era el de
            TOKENS. El de plata no se mostraba, y es el que corta primero cuando la cadena de
            respaldo entrega un modelo caro: en diciembre de 2026 la pantalla decía 0,3% mientras
            el aviso del 80% ya había salido por el freno en plata. */}
        {(percentUsd !== null || percent !== null) && (
          <Stack spacing={1.5} sx={{ mt: 2 }}>
            {percentUsd !== null && (
              <MedidorDelFreno
                etiqueta="Freno en plata"
                unidad="Plata"
                percent={percentUsd}
                detalle={`${dinero(gastadoUsd)} de ${dinero(budget.usd)}${
                  Number(consumption.reservedCostUsd) > 0
                    ? `, con ${dinero(consumption.reservedCostUsd)} reservados por operaciones en curso`
                    : ''
                }`}
              />
            )}
            {percent !== null && (
              <MedidorDelFreno
                etiqueta="Freno en tokens"
                unidad="Tokens"
                percent={percent}
                detalle={`${formatTokens(consumption.tokens)} de ${formatTokens(budget.tokens)} tokens · quedan ${formatTokens(consumption.remainingTokens)}`}
              />
            )}
            <Typography variant="caption" color="text.secondary">
              La IA con la clave de Henkart se corta cuando cualquiera de los dos llega al 100%.
              Avisos al 50% y al 80% del que vaya más alto
              {budget.alertedThreshold > 0
                ? ` · último enviado: ${budget.alertedThreshold}%`
                : ' · ninguno enviado todavía'}
              .
            </Typography>
          </Stack>
        )}

        {/* Lo que crece solo con cada comercio. No corta nada: lo que limita a cada uno
            es su plan. */}
        {commitment && (
          <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
            Comprometido por planes: {formatTokens(commitment.credits)} créditos,{' '}
            {formatTokens(commitment.tokens)} tokens y hasta {dinero(commitment.usd)} al mes, en{' '}
            {commitment.tenants} {commitment.tenants === 1 ? 'comercio' : 'comercios'}.
          </Typography>
        )}

        <Stack
          direction="row"
          useFlexGap
          sx={{
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            rowGap: 1,
            mt: 2,
          }}
        >
          <Typography variant="caption" color="text.secondary">
            Última actividad: {formatDate(consumption.lastActivityAt)}
            {' · '}
            {BUDGET_SOURCE_LABEL[budget.source] || budget.source}
            {/* El ritmo diario también cuando NO alarma: es el número contra el
                que se compara cualquier cambio, y verlo solo el día que salta
                la alerta no deja con qué compararlo. */}
            {forecast?.dailyAvgUsd > 0 && (
              <>
                {' · '}
                {dinero(forecast.dailyAvgUsd)} por día en {forecast.daysElapsed}{' '}
                {forecast.daysElapsed === 1 ? 'día cerrado' : 'días cerrados'}
                {forecast.projectedUsd !== null &&
                  ` · proyectado al cierre: ${dinero(forecast.projectedUsd)}`}
              </>
            )}
          </Typography>
          <Stack direction="row" spacing={1} sx={{ ml: 'auto' }}>
            <Button size="small" onClick={() => setEditing(true)}>
              Cambiar freno
            </Button>
            <Button
              size="small"
              color={aiSwitch?.disabled ? 'primary' : 'error'}
              onClick={() => setSwitching(true)}
            >
              {aiSwitch?.disabled ? 'Prender la IA' : 'Apagar la IA'}
            </Button>
          </Stack>
        </Stack>
      </Paper>

      {/* El freno dice cuánto se gastó; esto dice si ese gasto deja plata. */}
      <IaContraCobros totales={margenTotales} comercios={margen} />

      <BudgetDialog
        open={editing}
        budget={budget}
        onClose={() => setEditing(false)}
        onSaved={setReport}
      />

      {/* Se monta al abrirlo para que el motivo nazca vacío cada vez. */}
      {switching && (
        <AiSwitchDialog
          disabled={Boolean(aiSwitch?.disabled)}
          onClose={() => setSwitching(false)}
          onSaved={setReport}
        />
      )}

      {/* Se MONTA solo cuando hay comercio elegido, en vez de estar siempre
          montado con un `open`. Así el formulario nace limpio en cada apertura
          y no puede arrastrar lo tipeado para otro comercio — que sería el peor
          error posible acá, porque el cambio se aplicaría sobre el equivocado. */}
      {governing && (
        <TenantPolicyDialog
          // El estado del comercio lo manda la fila de GASTO, que ahora lo
          // trae, y el margen queda como respaldo.
          //
          // El orden importa y estaba al revés: la clave explícita gana sobre
          // el spread, así que el margen sobrescribía el estado de la fila. Y
          // el reporte de margen EXCLUYE los comercios dados de baja
          // (platformMarginService:95), o sea que para uno de ésos devolvía
          // undefined y el fallback lo dejaba en 'active'. Resultado: la guarda
          // de abajo no se activaba y el diálogo ofrecía suspender y dar de
          // baja a un comercio que ya estaba dado de baja.
          row={{
            ...governing,
            tenantStatus:
              governing.tenantStatus || margenPorComercio.get(governing.tenantId)?.status || null,
          }}
          // El período que se está mirando, para que la evolución del comercio
          // sea la del mismo mes que la tabla y no la del mes actual.
          period={report.period}
          onClose={() => setGoverning(null)}
          // Al suspender hay que recargar las dos cosas: el gasto por el
          // cambio de política, y el margen porque de ahí sale el estado.
          onSaved={load}
        />
      )}

      {/* COMERCIOS FUERA DE SU PROPIA COSTUMBRE.

          Va arriba de la tabla de consumo porque contesta una pregunta que esa
          tabla no puede: la tabla ordena por cuánto gastan, y el desborde
          típico es un comercio CHICO que multiplicó por cincuenta lo suyo y
          sigue en la mitad de abajo de la lista.

          Solo aparece cuando hay algo: una sección vacía que está siempre
          enseña a saltearla. */}
      {anomalies?.length > 0 && (
        <Alert severity="warning" sx={{ mb: 3 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 0.5 }}>
            {anomalies.length === 1
              ? 'Un comercio está gastando fuera de lo habitual'
              : `${anomalies.length} comercios están gastando fuera de lo habitual`}
          </Typography>
          <Stack spacing={0.5}>
            {anomalies.map(row => (
              <Typography variant="body2" key={row.tenantId}>
                <strong>{row.name}</strong>: {dinero(row.todayUsd)} hoy en{' '}
                {formatTokens(row.todayOperations)}{' '}
                {row.todayOperations === 1 ? 'operación' : 'operaciones'}
                {/* factor null = venía de cero. No hay múltiplo que calcular y
                    decir "infinitas veces más" no ayuda a nadie. */}
                {row.factor === null
                  ? ', cuando no venía consumiendo nada'
                  : `, ${row.factor}× su habitual de ${dinero(row.typicalUsd)} por día`}
                .
              </Typography>
            ))}
          </Stack>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
            Se compara contra la mediana de sus propios días del mes, no contra el techo: un
            comercio chico puede multiplicar por cincuenta lo suyo y seguir lejísimos de su tope.
            Con «Gobernar», en la tabla de abajo, se lo acota o se lo pausa.
          </Typography>
        </Alert>
      )}

      {/* QUIÉN se lo gastó.

          Es la tabla que convierte un total en algo sobre lo que se puede
          actuar. Todo el resto de la pantalla es agregado, y ninguna de esas
          vistas contesta la pregunta que uno se hace cuando el disyuntor
          corta.

          Va ARRIBA de "qué lo consume" a propósito: con un techo compartido,
          saber quién antes que qué es lo que decide si hay que hablar con
          alguien o cambiar de modelo. */}
      {byTenant?.length > 0 && (
        <>
          <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 0.5 }}>
            Quién lo consume
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
            Franja roja: paga, pero su IA y sus correos cuestan más que su ingreso neto. Franja
            naranja: sin un cobro confirmado, ya le cuesta plata a Henkart.
          </Typography>
          {dadosDeBaja.length > 0 && (
            <Button
              size="small"
              onClick={() => setMostrarDadosDeBaja(abierto => !abierto)}
              sx={{ mb: 1.5 }}
            >
              {mostrarDadosDeBaja
                ? 'Ocultar dados de baja'
                : `Mostrar dados de baja (${dadosDeBaja.length})`}
            </Button>
          )}
          {comerciosVisibles.length === 0 ? null : angosta ? (
            <Stack spacing={1.5} sx={{ mb: 3 }}>
              {comerciosVisibles.map(row => (
                <TarjetaDelComercio
                  key={row.tenantId}
                  row={row}
                  margen={margenPorComercio.get(row.tenantId)}
                  comparison={comparison}
                  onGobernar={setGoverning}
                />
              ))}
            </Stack>
          ) : (
            <TableContainer
              component={Paper}
              variant="outlined"
              sx={{ mb: 3, borderRadius: 3, overflowX: 'auto' }}
            >
              <Table size="small" sx={{ minWidth: 860 }}>
                <TableHead>
                  <TableRow>
                    <TableCell>Comercio</TableCell>
                    {/* LA MONEDA EN EL ENCABEZADO, Y CALCULADA, NO ESCRITA.

                      Estas columnas cambian de moneda según si cargó la
                      cotización, así que un «(USD)» fijo acá contradiría a sus
                      propias celdas la mitad del tiempo. `moneda` sale del
                      mismo contexto que las formatea, de modo que encabezado y
                      celda no se pueden separar. */}
                    <TableCell align="right">
                      <Tooltip title="Lo que pagó Henkart por la IA de este comercio en el mes.">
                        <span>Costo de IA ({moneda})</span>
                      </Tooltip>
                    </TableCell>
                    {/* Los dos topes de SU cupo, rotulados en la celda: en plata y en
                      créditos. Eran dos columnas con un porcentaje suelto cada una, y
                      no se sabía cuál era cuál. */}
                    <TableCell align="right">
                      <Tooltip title="Cuánto usó de su cupo de este mes, medido en plata y en créditos. Se le corta la IA cuando cualquiera de los dos llega al 100%.">
                        <span>Cupo del mes usado</span>
                      </Tooltip>
                    </TableCell>
                    {/* CONTRA SÍ MISMO, no contra un techo.

                      Las demás columnas comparan contra un tope, y eso deja
                      ciego al comercio que se desliza: duplica su consumo
                      todos los meses y sigue lejos del suyo, así que no
                      enciende ninguna alarma hasta que ya se comió el
                      presupuesto. */}
                    <TableCell align="right">
                      <Tooltip
                        title={
                          comparison?.partial
                            ? `Contra los mismos ${comparison?.days ?? 0} días de ${comparison?.previousPeriod}: el mes en curso va por la mitad y compararlo entero mostraría a todos cayendo.`
                            : `Contra ${comparison?.previousPeriod || 'el mes anterior'}, mes completo.`
                        }
                      >
                        <span>vs mes anterior</span>
                      </Tooltip>
                    </TableCell>
                    {/* EL MARGEN, AL LADO DEL COSTO.

                      Vivía en otra pantalla, y ésa es la razón por la que no
                      servía: la decisión que esta tabla habilita —acotar,
                      pausar, suspender— se toma comparando lo que un comercio
                      cuesta contra lo que paga, y con los dos números en
                      pantallas distintas hay que recordar uno mientras se mira
                      el otro.

                      No se recalcula nada: es el mismo reporte de margen de
                      siempre, unido por tenantId. Dos cálculos del mismo número
                      terminarían dando cifras distintas para el mismo
                      comercio. */}
                    {/* Fijo y no dinámico, a diferencia de «Paga Henkart»: el
                      margen SIEMPRE está en pesos porque nace en pesos. Es la
                      única columna de plata que no depende de la cotización, y
                      marcarlo es lo que evita leerla como si fuera dólares
                      cuando el resto de la fila sí lo es. */}
                    <TableCell align="right">
                      <Tooltip title="La misma ganancia de la pantalla de margen: ingreso neto (lo cobrado menos IVA y comisión) menos IA y correos, antes de los costos fijos. El porcentaje es sobre lo cobrado.">
                        <span>Ganancia (ARS)</span>
                      </Tooltip>
                    </TableCell>
                    {/* «Consumo» y ya no «Tokens»: la celda muestra dos unidades
                      distintas, y titularla con una sola es lo que hacía
                      invisible a la otra. */}
                    <TableCell align="right">Consumo</TableCell>
                    <TableCell align="right" />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {comerciosVisibles.map(row => (
                    <TableRow
                      key={row.tenantId}
                      hover
                      sx={{
                        '& > td': { verticalAlign: 'top', py: 1.25 },
                        // Las filas sobre las que hay que hacer algo llevan una marca: sin
                        // ella se pierden entre las demás.
                        ...franjaDelComercio(margenPorComercio.get(row.tenantId), franja => ({
                          '& > td:first-of-type': {
                            borderLeft: '4px solid',
                            borderLeftColor: franja,
                          },
                        })),
                      }}
                    >
                      <TableCell>
                        <Typography variant="body2" sx={{ fontWeight: 500 }}>
                          {row.name}
                        </Typography>
                        <ChipsDelComercio row={row} />
                      </TableCell>
                      <TableCell align="right">
                        <PagaHenkart row={row} />
                      </TableCell>
                      <TableCell align="right">
                        <CupoUsado row={row} />
                      </TableCell>
                      <TableCell align="right">
                        <TendenciaDelComercio row={row} comparison={comparison} />
                      </TableCell>
                      <TableCell align="right">
                        <MargenDelComercio margen={margenPorComercio.get(row.tenantId)} />
                      </TableCell>
                      <TableCell align="right">
                        <ConsumoDelComercio row={row} />
                      </TableCell>
                      {/* La acción va en la misma fila donde está el número que
                        la justifica. Mandarla a otra pantalla obligaría a
                        recordar qué comercio era y cuánto llevaba. */}
                      <TableCell align="right">
                        <Button size="small" onClick={() => setGoverning(row)}>
                          {/* Un comercio que ya no esta no se gobierna: se
                            consulta. El dialogo no le ofrece acciones. */}
                          {row.tenantGone || row.tenantStatus === 'deleted' ? 'Ver' : 'Gobernar'}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          )}

          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: 'block', mb: 3, mt: -1.5 }}
          >
            «Cupo del mes usado» mide a CADA comercio contra su propio cupo de este mes: el de su
            plan desde el último cobro, la parte de la prueba o lo que le quedó del cupo anterior.
            Un comercio puede quedarse sin IA aunque la plataforma vaya al 30%. Un mes cerrado se
            mide contra el plan entero. Con «Gobernar» se le baja el cupo a uno solo, o se le pausa
            la IA, sin tocar a los demás.
          </Typography>
        </>
      )}

      <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 0.5 }}>
        Qué lo consume
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        La barra es la parte de cada función en el costo del mes.
      </Typography>
      <TableContainer
        component={Paper}
        variant="outlined"
        sx={{ mb: 3, borderRadius: 3, overflowX: 'auto' }}
      >
        <Table size="small" sx={{ minWidth: 520 }}>
          <TableHead>
            <TableRow>
              <TableCell>Función</TableCell>
              <TableCell align="right">Costo ({moneda})</TableCell>
              <TableCell align="right">Tokens</TableCell>
              <TableCell align="right">Operaciones</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {byMetric.length === 0 && (
              <TableRow>
                <TableCell colSpan={4}>
                  <Typography variant="body2" color="text.secondary">
                    Todavía no hay consumo registrado en este período.
                  </Typography>
                </TableCell>
              </TableRow>
            )}
            {byMetric.map(row => (
              <TableRow key={row.metric}>
                <TableCell>{metricLabel(row.metric)}</TableCell>
                <TableCell align="right">
                  {dinero(row.costUsd)}
                  {costoDeLasFunciones > 0 && row.costUsd > 0 && (
                    <Box
                      role="img"
                      aria-label={`${metricLabel(row.metric)}: ${Math.round((row.costUsd / costoDeLasFunciones) * 100)}% del costo`}
                      sx={{
                        mt: 0.5,
                        ml: 'auto',
                        width: 96,
                        height: 4,
                        borderRadius: 2,
                        bgcolor: 'action.hover',
                      }}
                    >
                      <Box
                        sx={{
                          height: '100%',
                          borderRadius: 2,
                          bgcolor: 'primary.main',
                          width: `${Math.min(100, (row.costUsd / costoDeLasFunciones) * 100)}%`,
                        }}
                      />
                    </Box>
                  )}
                </TableCell>
                <TableCell align="right">{formatTokens(row.tokens)}</TableCell>
                <TableCell align="right">{formatTokens(row.operations)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>

      {/* EL DETALLE TÉCNICO, PLEGADO.

          Modelos, rutas y calidad de la medición sirven para auditar el número,
          no para decidir con él. Abiertos, empujaban la lista de cambios de
          límites al fondo de la pantalla. Siguen montados (se pliegan, no se
          desmontan), así que abrirlos no vuelve a pedir nada. */}
      <Accordion
        disableGutters
        variant="outlined"
        sx={{ mb: 3, borderRadius: 3, '&::before': { display: 'none' }, overflow: 'hidden' }}
      >
        <AccordionSummary expandIcon={<ExpandMoreIcon />}>
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              Detalle técnico de la medición
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Por modelo, ruta de ejecución y qué tan medido está el gasto.
            </Typography>
          </Box>
        </AccordionSummary>
        <AccordionDetails>
          <Typography variant="subtitle1" sx={{ fontWeight: 600, mb: 1 }}>
            Por modelo
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Modelo registrado como ejecutado en el ledger. «Sin tarifa» indica que faltó un precio
            exacto en el catálogo; no significa que el modelo haya sido un fallback.
          </Typography>
          <TableContainer component={Paper} variant="outlined" sx={{ mb: 3 }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Proveedor</TableCell>
                  <TableCell>Modelo</TableCell>
                  <TableCell align="right">Costo ({moneda})</TableCell>
                  <TableCell align="right">Tokens</TableCell>
                  <TableCell align="right">Operaciones</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {byModel.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5}>
                      <Typography variant="body2" color="text.secondary">
                        Sin datos por modelo todavía.
                      </Typography>
                    </TableCell>
                  </TableRow>
                )}
                {byModel.map(row => (
                  <TableRow key={`${row.provider || 'unknown'}:${row.model}`}>
                    <TableCell>{row.provider || 'Sin registrar'}</TableCell>
                    <TableCell>
                      {row.model}
                      {row.fallbackRows > 0 && (
                        <Tooltip title="Este modelo no está en el catálogo de precios: se cobró con la tarifa conservadora, así que su costo está inflado. Conviene agregarlo.">
                          <Chip
                            size="small"
                            color="warning"
                            variant="outlined"
                            label={`${row.fallbackRows} sin tarifa`}
                            sx={{ ml: 1 }}
                          />
                        </Tooltip>
                      )}
                    </TableCell>
                    <TableCell align="right">{dinero(row.costUsd)}</TableCell>
                    <TableCell align="right">{formatTokens(row.tokens)}</TableCell>
                    <TableCell align="right">{formatTokens(row.operations)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>

          <Typography variant="subtitle1" sx={{ fontWeight: 600, mb: 1 }}>
            Ruta de ejecución por modelo
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Incluye llamadas por tokens e imágenes por unidad, con proveedor y modelo efectivos.
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Los costos de imagen son estimaciones marginales para proteger el presupuesto.
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            El nivel gratuito puede evitar el cargo directo mientras haya neuronas disponibles.
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Las herramientas pagadas quedan fuera de esta tabla.
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Los registros históricos sin origen se identifican como no trazables.
          </Typography>
          <TableContainer component={Paper} variant="outlined" sx={{ mb: 3 }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Modelo solicitado → real</TableCell>
                  <TableCell>Proveedor solicitado → real</TableCell>
                  <TableCell>Tipo de uso</TableCell>
                  <TableCell align="right">Costo Henkart / proveedor</TableCell>
                  <TableCell align="right">Tokens / unidades / llamadas</TableCell>
                  <TableCell align="right">Fallback modelo / tarifa / sin ruta</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {byModelRoute.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6}>
                      <Typography variant="body2" color="text.secondary">
                        Sin rutas de modelo registradas todavía.
                      </Typography>
                    </TableCell>
                  </TableRow>
                )}
                {byModelRoute.map((row, index) => (
                  <TableRow
                    key={`${row.usageUnit || 'tokens'}:${row.requestedProvider || 'unknown'}:${row.provider || 'unknown'}:${row.requestedModel || 'unknown'}:${row.actualModel || 'unknown'}:${index}`}
                  >
                    <TableCell>
                      <Typography variant="body2">
                        {row.requestedModel || 'Sin registrar'} →{' '}
                        {row.actualModel || 'Sin registrar'}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2">
                        {row.requestedProvider || 'Sin registrar'} →{' '}
                        {row.provider || 'Sin registrar'}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2">
                        {row.usageUnit === 'units' ? 'Imágenes / unidades' : 'Tokens'}
                      </Typography>
                    </TableCell>
                    <TableCell align="right">
                      <Typography variant="body2">
                        {dinero(row.platformCostUsd)} / {dinero(row.providerCostUsd)}
                      </Typography>
                    </TableCell>
                    <TableCell align="right">
                      <Typography variant="body2">
                        {formatTokens(row.tokens)}
                        {' / '}
                        {formatTokens(row.units)}
                        {' / '}
                        {formatTokens(row.calls)}
                      </Typography>
                    </TableCell>
                    <TableCell align="right">
                      <Typography
                        variant="body2"
                        color={
                          row.fallbackCalls > 0 || row.unattributedCalls > 0
                            ? 'warning.main'
                            : 'text.secondary'
                        }
                      >
                        {formatTokens(row.fallbackCalls)} / {formatTokens(row.priceFallbackCalls)} /{' '}
                        {formatTokens(row.unattributedCalls)}
                      </Typography>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>

          {/* Qué tan confiable es el número de arriba. Va en la pantalla y no en
          una nota al pie porque cambia cómo hay que leerlo: un costo repartido
          con una proporción supuesta y uno medido no son el mismo dato. */}
          <Paper variant="outlined" sx={{ p: 2 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
              Calidad de la medición
            </Typography>
            {/* El porcentaje primero: es la respuesta a "¿me puedo fiar del
            total?" sin tener que sumar nada mentalmente. */}
            {quality.measuredShare !== null && quality.measuredShare !== undefined && (
              <Typography
                variant="h6"
                sx={{ fontWeight: 600, mb: 1 }}
                color={quality.measuredShare >= 95 ? 'success.main' : 'warning.main'}
              >
                {formatPercent(quality.measuredShare)} del gasto en tokens está medido
              </Typography>
            )}

            {/* Las cuatro clases son EXCLUYENTES y suman el total, así que la
            columna de plata se puede leer como un reparto y no como cuatro
            números sueltos que se pisan. */}
            <Stack direction="row" spacing={2} useFlexGap sx={{ flexWrap: 'wrap' }}>
              <Typography variant="body2" color="text.secondary">
                {formatTokens(quality.measured ?? quality.rows)} medidos
                {quality.measuredCostUsd !== undefined && ` · ${dinero(quality.measuredCostUsd)}`}
              </Typography>
              <Typography
                variant="body2"
                color={quality.estimatedRows > 0 ? 'warning.main' : 'text.secondary'}
              >
                {formatTokens(quality.estimatedRows)} con costo repartido
                {quality.estimatedCostUsd !== undefined && ` · ${dinero(quality.estimatedCostUsd)}`}
              </Typography>
              <Typography
                variant="body2"
                color={quality.fallbackRows > 0 ? 'warning.main' : 'text.secondary'}
              >
                {formatTokens(quality.fallbackRows)} con tarifa de respaldo
                {quality.fallbackCostUsd !== undefined && ` · ${dinero(quality.fallbackCostUsd)}`}
              </Typography>
              {/* El peor caso va en error y no en warning: no saber la tarifa es
              cobrar de más o de menos; no saber el modelo es no saber nada. */}
              <Typography
                variant="body2"
                color={quality.unknownModel > 0 ? 'error.main' : 'text.secondary'}
              >
                {formatTokens(quality.unknownModel ?? 0)} sin modelo conocido
                {quality.unknownModelCostUsd !== undefined &&
                  ` · ${dinero(quality.unknownModelCostUsd)}`}
              </Typography>
            </Stack>

            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
              Sobre {formatTokens(quality.rows)} movimientos de tokens
              {quality.costUsd !== undefined && ` (${dinero(quality.costUsd)})`}.
              {quality.flatRate?.rows > 0 && (
                <>
                  {' '}
                  Aparte, {formatTokens(quality.flatRate.rows)} movimientos de precio por unidad (
                  {dinero(quality.flatRate.costUsd)}): imágenes y mensajes no se cobran por token,
                  así que no hay desglose que medir ni suponer y no entran en el porcentaje.
                </>
              )}{' '}
              Los ocho llamadores informan el desglose real que devuelve el proveedor; repartir el
              total con una proporción supuesta quedó como último recurso y sale por log cuando
              ocurre.
            </Typography>
          </Paper>
        </AccordionDetails>
      </Accordion>

      {settingHistory?.length > 0 && (
        <>
          <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 1 }}>
            Cambios de límites
          </Typography>
          <TableContainer
            component={Paper}
            variant="outlined"
            sx={{ borderRadius: 3, overflowX: 'auto' }}
          >
            <Table size="small" sx={{ minWidth: 720 }}>
              <TableHead>
                <TableRow>
                  <TableCell>Cuándo</TableCell>
                  <TableCell>Quién</TableCell>
                  <TableCell>Ajuste</TableCell>
                  <TableCell>Cambio</TableCell>
                  <TableCell>Motivo</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {settingHistory.map(row => (
                  <TableRow key={`${row.setting}-${row.createdAt}`}>
                    <TableCell>{formatDate(row.createdAt)}</TableCell>
                    <TableCell>{row.changedByEmail}</TableCell>
                    <TableCell>{LIMIT_SETTING_LABELS[row.setting] || row.setting}</TableCell>
                    <TableCell>
                      {valorDelAjuste(row.setting, row.previousValue, dinero)}
                      {' → '}
                      {valorDelAjuste(row.setting, row.value, dinero)}
                    </TableCell>
                    <TableCell>{row.reason}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </>
      )}

      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 3 }}>
        El freno y el cupo de cada comercio se cambian desde acá y rigen de inmediato. Los límites
        de cada plan siguen en variables de entorno de Render, que requieren reiniciar el servicio —
        son decisiones de producto, no maniobras de urgencia.
      </Typography>
    </Box>
  )
}

/**
 * El tipo de cambio es contexto de toda la pantalla, así que se trae y se provee
 * acá afuera.
 *
 * Esta envoltura existe por una razón concreta y no por gusto arquitectónico:
 * poner el Provider dentro de ContenidoDelGasto obligaba a envolver su JSX
 * entero, y eso corría la indentación de las 400 líneas de abajo. El diff pasaba
 * de un cambio chico y legible a 1232 líneas con 485 borrados que eran puro
 * espacio en blanco — imposible de revisar, y justo en una pantalla donde lo que
 * se revisa es si los números están bien.
 *
 * De paso queda mejor repartido: el cambio es de la página, el gasto es del
 * contenido, y cada uno se recarga por su cuenta.
 */
export default function PlatformAiSpendPage() {
  const [fx, setFx] = useState(null)
  // Arranca en CARGANDO y nunca vuelve: una recarga después de guardar el
  // cambio no debe vaciar los números que ya están en pantalla.
  const [fxEstado, setFxEstado] = useState(FX.CARGANDO)

  const cargarCambio = useCallback(async ({ signal } = {}) => {
    try {
      const data = await getUsdRate()
      if (signal?.cancelled) return
      setFx(data)
      setFxEstado(FX.LISTO)
    } catch {
      // Que falle el cambio no puede dejar la pantalla sin el gasto, que es lo
      // que se vino a ver. Sin cambio los montos se muestran en dólares — pero
      // AHORA SE DICE: antes el fallback era silencioso y, con el símbolo `$`
      // en las dos monedas, indistinguible de los pesos.
      if (signal?.cancelled) return
      setFx(null)
      setFxEstado(FX.SIN_CAMBIO)
    }
  }, [])

  useEffect(() => {
    const signal = { cancelled: false }
    cargarCambio({ signal })
    return () => {
      signal.cancelled = true
    }
  }, [cargarCambio])

  const rate = Number.isFinite(fx?.rate) && fx.rate > 0 ? fx.rate : null

  // Memoizado porque es un objeto: sin esto, cada render de la página crea una
  // referencia nueva y vuelve a renderizar a TODO consumidor del contexto, que
  // acá son las tablas enteras.
  const tipoDeCambio = useMemo(() => ({ rate, estado: fxEstado }), [rate, fxEstado])

  return (
    <TipoDeCambioContext.Provider value={tipoDeCambio}>
      <ContenidoDelGasto fx={fx} fxEstado={fxEstado} onFxSaved={cargarCambio} />
    </TipoDeCambioContext.Provider>
  )
}
