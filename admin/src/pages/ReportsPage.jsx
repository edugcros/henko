// Reportes avanzados (plan Profesional).
//
// Ventas por producto, clientes que vuelven, comparación de períodos y exportación a Excel.
// Los cálculos los hace el backend (/dash/reports), con la misma definición de venta que el
// Dashboard: esta pantalla elige el período y muestra lo que vuelve.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Link as RouterLink } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Grid,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material'
import api from '@utils/axiosConfig'

const pesos = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' })
const numero = new Intl.NumberFormat('es-AR')

const diaLocal = fecha => {
  const copia = new Date(fecha.getTime() - fecha.getTimezoneOffset() * 60000)
  return copia.toISOString().slice(0, 10)
}

/** Los períodos de un clic. El de fin siempre es hoy o el último día del mes pasado. */
export const PERIODOS = {
  '30d': {
    label: 'Últimos 30 días',
    rango: hoy => ({ from: diaLocal(new Date(hoy.getTime() - 29 * 86400000)), to: diaLocal(hoy) }),
  },
  mes: {
    label: 'Este mes',
    rango: hoy => ({
      from: diaLocal(new Date(hoy.getFullYear(), hoy.getMonth(), 1)),
      to: diaLocal(hoy),
    }),
  },
  mesPasado: {
    label: 'Mes pasado',
    rango: hoy => ({
      from: diaLocal(new Date(hoy.getFullYear(), hoy.getMonth() - 1, 1)),
      to: diaLocal(new Date(hoy.getFullYear(), hoy.getMonth(), 0)),
    }),
  },
  anio: {
    label: 'Este año',
    rango: hoy => ({ from: diaLocal(new Date(hoy.getFullYear(), 0, 1)), to: diaLocal(hoy) }),
  },
}

const EXPORTACIONES = [
  { type: 'pedidos', label: 'Pedidos' },
  { type: 'productos', label: 'Ventas por producto' },
  { type: 'clientes', label: 'Clientes' },
]

const Cambio = ({ valor }) => {
  if (valor === null || valor === undefined) {
    return <Chip size="small" variant="outlined" label="sin datos para comparar" />
  }

  const signo = valor > 0 ? '+' : ''
  return (
    <Chip
      size="small"
      color={valor > 0 ? 'success' : valor < 0 ? 'error' : 'default'}
      label={`${signo}${numero.format(valor)} %`}
    />
  )
}

const FILAS_COMPARACION = [
  { key: 'revenue', label: 'Ventas', formato: v => pesos.format(v) },
  { key: 'orders', label: 'Pedidos', formato: v => numero.format(v) },
  { key: 'averageTicket', label: 'Ticket promedio', formato: v => pesos.format(v) },
  { key: 'customers', label: 'Clientes', formato: v => numero.format(v) },
]

const Comparacion = ({ comparison }) => {
  const { current, previous, lastYear } = comparison
  const columnas = [
    { titulo: 'Este período', periodo: current },
    { titulo: 'Período anterior', periodo: previous, cambio: true },
    { titulo: 'Mismo período del año pasado', periodo: lastYear, cambio: true },
  ]

  return (
    <TableContainer component={Paper} variant="outlined">
      <Table size="small" aria-label="Comparación de períodos">
        <TableHead>
          <TableRow>
            <TableCell />
            {columnas.map(({ titulo, periodo }) => (
              <TableCell key={titulo} align="right">
                <Typography variant="body2" sx={{ fontWeight: 700 }}>
                  {titulo}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {periodo.from} al {periodo.to}
                </Typography>
              </TableCell>
            ))}
          </TableRow>
        </TableHead>
        <TableBody>
          {FILAS_COMPARACION.map(fila => (
            <TableRow key={fila.key}>
              <TableCell component="th" scope="row">
                {fila.label}
              </TableCell>
              {columnas.map(({ titulo, periodo, cambio }) => (
                <TableCell key={titulo} align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                  {fila.formato(periodo[fila.key])}
                  {cambio && (
                    <Box sx={{ mt: 0.5 }}>
                      <Cambio valor={periodo.change?.[fila.key]} />
                    </Box>
                  )}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', p: 1.5 }}>
        El porcentaje es cuánto cambió este período contra esa columna.
      </Typography>
    </TableContainer>
  )
}

const TablaSimple = ({ titulo, columnas, filas, vacio }) => (
  <TableContainer component={Paper} variant="outlined">
    <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 700, px: 2, pt: 1.5 }}>
      {titulo}
    </Typography>
    {filas.length === 0 ? (
      <Typography color="text.secondary" sx={{ px: 2, py: 2 }}>
        {vacio}
      </Typography>
    ) : (
      <Table size="small" aria-label={titulo}>
        <TableHead>
          <TableRow>
            {columnas.map(columna => (
              <TableCell key={columna.label} align={columna.numero ? 'right' : 'left'}>
                {columna.label}
              </TableCell>
            ))}
          </TableRow>
        </TableHead>
        <TableBody>
          {filas.map((fila, index) => (
            <TableRow key={fila.key || index}>
              {columnas.map(columna => (
                <TableCell
                  key={columna.label}
                  align={columna.numero ? 'right' : 'left'}
                  sx={columna.numero ? { fontVariantNumeric: 'tabular-nums' } : undefined}
                >
                  {columna.valor(fila)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    )}
  </TableContainer>
)

const Dato = ({ label, valor }) => (
  <Paper variant="outlined" sx={{ p: 2, height: '100%' }}>
    <Typography variant="body2" color="text.secondary">
      {label}
    </Typography>
    <Typography variant="h6" component="p" sx={{ fontWeight: 700 }}>
      {valor}
    </Typography>
  </Paper>
)

const ReportsPage = () => {
  const [periodo, setPeriodo] = useState('30d')
  const [rango, setRango] = useState(() => PERIODOS['30d'].rango(new Date()))
  const [datos, setDatos] = useState(null)
  const [cargando, setCargando] = useState(true)
  const [error, setError] = useState('')
  const [sinPlan, setSinPlan] = useState(false)
  const [bajando, setBajando] = useState('')

  // Cada pedido lleva su número: si se cambió el período antes de que volviera, su
  // respuesta es de un período que ya no se muestra y se descarta.
  const ultimoPedido = useRef(0)

  const cargar = useCallback(async ({ from, to }) => {
    const estePedidoId = ++ultimoPedido.current
    const vigente = () => estePedidoId === ultimoPedido.current

    setCargando(true)
    setError('')
    try {
      const { data } = await api.get('/dash/reports', { params: { from, to } })
      if (!vigente()) return
      setDatos(data.data)
      setSinPlan(false)
    } catch (err) {
      if (!vigente()) return
      if (err?.response?.data?.code === 'PLAN_REQUIRED') setSinPlan(true)
      else setError(err?.response?.data?.message || 'No pudimos cargar los reportes.')
    } finally {
      if (vigente()) setCargando(false)
    }
  }, [])

  useEffect(() => {
    cargar(rango)
  }, [cargar, rango])

  const elegirPeriodo = (_event, valor) => {
    if (!valor) return
    setPeriodo(valor)
    setRango(PERIODOS[valor].rango(new Date()))
  }

  const cambiarFecha = campo => event => {
    const valor = event.target.value
    if (!valor) return
    setPeriodo('')
    setRango(prev => ({ ...prev, [campo]: valor }))
  }

  const exportar = async type => {
    setBajando(type)
    setError('')
    try {
      const { data } = await api.get('/dash/reports/export', {
        params: { ...rango, type },
        responseType: 'blob',
      })
      const url = URL.createObjectURL(data)
      const enlace = document.createElement('a')
      enlace.href = url
      enlace.download = `${type}-${rango.from}-al-${rango.to}.csv`
      document.body.appendChild(enlace)
      enlace.click()
      enlace.remove()
      URL.revokeObjectURL(url)
    } catch {
      setError('No pudimos generar el archivo. Probá de nuevo.')
    } finally {
      setBajando('')
    }
  }

  if (sinPlan) {
    return (
      <Box sx={{ maxWidth: 880, mx: 'auto', p: { xs: 2, md: 3 } }}>
        <Typography variant="h5" component="h1" sx={{ fontWeight: 700, mb: 2 }}>
          Reportes
        </Typography>
        <Alert
          severity="info"
          action={
            <Button component={RouterLink} to="/admin/mi-suscripcion" color="inherit">
              Ver planes
            </Button>
          }
        >
          Los reportes avanzados son parte del plan Profesional: ventas por producto, clientes que
          vuelven, comparación de períodos y exportación a Excel.
        </Alert>
      </Box>
    )
  }

  const productos = datos?.products
  const clientes = datos?.customers

  return (
    <Box sx={{ maxWidth: 1100, mx: 'auto', p: { xs: 2, md: 3 } }}>
      <Typography variant="h5" component="h1" sx={{ fontWeight: 700 }}>
        Reportes
      </Typography>
      <Typography color="text.secondary" sx={{ mt: 0.5, mb: 3 }}>
        Cuentan los pedidos cobrados, sin los cancelados y descontando lo reembolsado.
      </Typography>

      <Stack
        direction={{ xs: 'column', md: 'row' }}
        spacing={2}
        sx={{ mb: 3, alignItems: { md: 'center' } }}
      >
        <ToggleButtonGroup
          value={periodo}
          exclusive
          onChange={elegirPeriodo}
          size="small"
          aria-label="Período"
          sx={{ flexWrap: 'wrap' }}
        >
          {Object.entries(PERIODOS).map(([key, { label }]) => (
            <ToggleButton key={key} value={key}>
              {label}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <Stack direction="row" spacing={1}>
          <TextField
            label="Desde"
            type="date"
            size="small"
            value={rango.from}
            onChange={cambiarFecha('from')}
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <TextField
            label="Hasta"
            type="date"
            size="small"
            value={rango.to}
            onChange={cambiarFecha('to')}
            slotProps={{ inputLabel: { shrink: true } }}
          />
        </Stack>
      </Stack>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      {cargando && !datos ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
          <CircularProgress aria-label="Cargando los reportes" />
        </Box>
      ) : (
        datos && (
          <Stack spacing={4} sx={{ opacity: cargando ? 0.6 : 1 }}>
            <section>
              <Typography variant="h6" component="h2" sx={{ mb: 1.5 }}>
                Comparación de períodos
              </Typography>
              <Comparacion comparison={datos.comparison} />
            </section>

            <section>
              <Typography variant="h6" component="h2" sx={{ mb: 1.5 }}>
                Ventas por producto
              </Typography>
              <Grid container spacing={2}>
                <Grid size={{ xs: 12, md: 7 }}>
                  <TablaSimple
                    titulo={`Los más vendidos (${numero.format(productos.totalSold)} con ventas)`}
                    vacio="No hubo ventas en este período."
                    filas={productos.top.map(p => ({ ...p, key: p.productId }))}
                    columnas={[
                      { label: 'Producto', valor: p => p.title },
                      { label: 'Unidades', numero: true, valor: p => numero.format(p.units) },
                      { label: 'Ingresos', numero: true, valor: p => pesos.format(p.revenue) },
                    ]}
                  />
                </Grid>
                <Grid size={{ xs: 12, md: 5 }}>
                  <Stack spacing={2}>
                    <TablaSimple
                      titulo="Por categoría"
                      vacio="No hubo ventas en este período."
                      filas={productos.categories.map(c => ({ ...c, key: c.category }))}
                      columnas={[
                        { label: 'Categoría', valor: c => c.category },
                        { label: 'Unidades', numero: true, valor: c => numero.format(c.units) },
                        { label: 'Ingresos', numero: true, valor: c => pesos.format(c.revenue) },
                      ]}
                    />
                    <TablaSimple
                      titulo={`Sin ventas en el período (${numero.format(productos.unsold.count)})`}
                      vacio="Todo lo que está a la venta vendió algo."
                      filas={productos.unsold.items.map(p => ({ ...p, key: p.productId }))}
                      columnas={[
                        { label: 'Producto', valor: p => p.title },
                        { label: 'Categoría', valor: p => p.category },
                      ]}
                    />
                  </Stack>
                </Grid>
              </Grid>
            </section>

            <section>
              <Typography variant="h6" component="h2" sx={{ mb: 1.5 }}>
                Clientes
              </Typography>
              <Grid container spacing={2} sx={{ mb: 2 }}>
                <Grid size={{ xs: 6, md: 3 }}>
                  <Dato label="Compraron" valor={numero.format(clientes.total)} />
                </Grid>
                <Grid size={{ xs: 6, md: 3 }}>
                  <Dato label="Primera compra" valor={numero.format(clientes.new)} />
                </Grid>
                <Grid size={{ xs: 6, md: 3 }}>
                  <Dato
                    label="Ya habían comprado"
                    valor={`${numero.format(clientes.returning)} (${numero.format(clientes.returningRate)} %)`}
                  />
                </Grid>
                <Grid size={{ xs: 6, md: 3 }}>
                  <Dato
                    label="Vuelven a comprar cada"
                    valor={
                      clientes.averageDaysBetweenOrders === null
                        ? 'Sin datos'
                        : `${numero.format(clientes.averageDaysBetweenOrders)} días`
                    }
                  />
                </Grid>
              </Grid>
              <TablaSimple
                titulo="Los que más compraron"
                vacio="Nadie compró en este período."
                filas={clientes.top.map(c => ({ ...c, key: c.customerId }))}
                columnas={[
                  { label: 'Cliente', valor: c => c.name },
                  { label: 'Correo', valor: c => c.email },
                  { label: 'Pedidos', numero: true, valor: c => numero.format(c.orders) },
                  { label: 'Gastó', numero: true, valor: c => pesos.format(c.spent) },
                ]}
              />
            </section>

            <section>
              <Typography variant="h6" component="h2" sx={{ mb: 0.5 }}>
                Exportar a Excel
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                Del {rango.from} al {rango.to}. El archivo abre directo en Excel.
              </Typography>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                {EXPORTACIONES.map(({ type, label }) => (
                  <Button
                    key={type}
                    variant="outlined"
                    onClick={() => exportar(type)}
                    disabled={Boolean(bajando)}
                  >
                    {bajando === type ? 'Generando…' : `Descargar ${label.toLowerCase()}`}
                  </Button>
                ))}
              </Stack>
            </section>
          </Stack>
        )
      )}
    </Box>
  )
}

export default ReportsPage
