// 📁 admin/src/components/domains/StoreDomainSection.jsx
//
// El dominio propio del comercio: la dirección desde la que entran sus
// clientes a la tienda y él mismo al panel.
//
// Sin esto, todos los comercios viven en un subdominio de la plataforma
// (mitienda.henkart.com.ar). Acá el comercio carga el suyo, copia el registro
// TXT y pide verificar.
//
// LA PANTALLA NO ADELANTA NADA
//
// Mientras el dominio esté pendiente dice explícitamente que todavía no
// funciona y que hay que seguir usando el subdominio. No es prudencia: el
// backend deja el dominio en `status: 'pending'` y el resolvedor exige
// 'active', así que un dominio sin verificar literalmente no resuelve. Decir
// "casi listo" sería describir mal lo que está pasando.
//
// Y el subdominio de la plataforma no se puede quitar — es la dirección que
// siempre funciona, y el momento en que el dominio propio falla es justo
// cuando el comercio necesita entrar.

import React, { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  AlertTitle,
  Box,
  Button,
  Chip,
  CircularProgress,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import CheckCircleIcon from '@mui/icons-material/CheckCircle'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import HourglassEmptyIcon from '@mui/icons-material/HourglassEmpty'
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlined'

import {
  addDomain,
  deleteDomain,
  getDomains,
  verifyDomain,
} from '../../services/tenantDomainService'
import { formatDate } from '@utils/dateFormat'

const clean = value => String(value ?? '').trim()

// Mismo criterio que backend/src/services/tenant/tenantDomainService.js (no se
// puede compartir código entre paquetes acá): feedback inmediato antes de
// pegarle al servidor. La validación que no se puede evitar vive en el backend.
const HOSTNAME_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/

/** Lo que la gente pega: la URL del navegador, con protocolo y barra. */
const normalizar = value =>
  clean(value)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]
    .split(':')[0]
    .replace(/\.$/, '')

const STATUS_META = {
  active: { label: 'Funcionando', color: 'success', Icon: CheckCircleIcon },
  pending: {
    label: 'Esperando DNS',
    color: 'warning',
    Icon: HourglassEmptyIcon,
  },
  failed: { label: 'Falló', color: 'error', Icon: ErrorOutlineIcon },
  disabled: { label: 'Desactivado', color: 'default', Icon: ErrorOutlineIcon },
}

/**
 * Los valores de DNS no se tipean a mano sin equivocarse. Copiar es la única
 * forma real de cargarlos.
 */
const CopyableValue = ({ value }) => {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Sin permiso de portapapeles el valor sigue visible y seleccionable.
    }
  }

  return (
    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'flex-start' }}>
      <Typography
        variant="caption"
        sx={{ fontFamily: 'monospace', wordBreak: 'break-all', flex: 1 }}
      >
        {value}
      </Typography>
      <Tooltip title={copied ? 'Copiado' : 'Copiar'}>
        <Box
          component="button"
          type="button"
          onClick={handleCopy}
          aria-label={`Copiar ${value}`}
          sx={{
            border: 0,
            background: 'none',
            cursor: 'pointer',
            p: 0.25,
            lineHeight: 0,
            color: copied ? 'success.main' : 'text.secondary',
          }}
        >
          {copied ? <CheckCircleIcon fontSize="inherit" /> : <ContentCopyIcon fontSize="inherit" />}
        </Box>
      </Tooltip>
    </Stack>
  )
}

/**
 * Los registros que el comercio tiene que cargar: el TXT que prueba que el dominio
 * es suyo y los que lo apuntan a la tienda. Un dominio raíz trae dos (el A de la
 * raíz y el CNAME del `www`); una respuesta vieja, solo `pointing`.
 */
const registrosParaCargar = instructions => {
  const apuntar = Array.isArray(instructions.pointingRecords)
    ? instructions.pointingRecords
    : [instructions.pointing].filter(registro => registro?.value)

  return [instructions.verification, ...apuntar].filter(Boolean)
}

/** El dominio que el comercio compró, para armar el nombre completo de un registro. */
const dominioRaiz = instructions => {
  const { name, host } = instructions.verification || {}

  if (!name || !host || host === '@') return name || ''

  return name.slice(host.length + 1)
}

const StatusChip = ({ status }) => {
  const meta = STATUS_META[status] || STATUS_META.pending

  return (
    <Chip
      size="small"
      color={meta.color}
      variant="outlined"
      icon={<meta.Icon fontSize="small" />}
      label={meta.label}
    />
  )
}

export default function StoreDomainSection() {
  const [loading, setLoading] = useState(true)
  const [domains, setDomains] = useState([])
  const [instructions, setInstructions] = useState(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(null)
  const [feedback, setFeedback] = useState(null)
  const [draftPanel, setDraftPanel] = useState('')
  // Lo declara el backend. Falso hasta que lo diga: ante la duda no se ofrece
  // un alta que quizás no se pueda completar.
  const [puedeDominioDePanel, setPuedeDominioDePanel] = useState(false)

  const cargar = useCallback(async ({ signal } = {}) => {
    try {
      const { domains: lista, capabilities } = await getDomains()
      if (!signal?.cancelled) {
        setDomains(Array.isArray(lista) ? lista : [])
        setPuedeDominioDePanel(Boolean(capabilities?.adminDomain))
      }
    } catch (error) {
      if (!signal?.cancelled) {
        setFeedback({
          severity: 'error',
          message: error?.response?.data?.message || 'No se pudieron cargar los dominios.',
        })
      }
    } finally {
      if (!signal?.cancelled) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const signal = { cancelled: false }
    cargar({ signal })
    return () => {
      signal.cancelled = true
    }
  }, [cargar])

  // Esta pantalla gestiona el dominio de la TIENDA. Se filtra por superficie
  // y no se toma "el primer custom_domain": desde que un comercio puede
  // declarar un dominio propio para su panel, el primero podía ser ese, y esta
  // tarjeta habría mostrado el panel donde dice tienda — con su botón de
  // borrar al lado.
  //
  // El alta del dominio de panel todavía no se hace desde acá: pedirlo implica
  // además apuntar el DNS y dar de alta el hostname en el proyecto del panel,
  // que hoy es un paso manual. Un botón que deja el dominio a mitad de camino
  // promete algo que no termina de pasar.
  const propio = domains.find(d => d.type === 'custom_domain' && d.context !== 'admin') || null
  const panelPropio = domains.find(d => d.type === 'custom_domain' && d.context === 'admin') || null
  const plataforma = domains.find(d => d.type === 'platform_subdomain') || null

  const hostnameDraft = normalizar(draft)
  const draftValido = HOSTNAME_RE.test(hostnameDraft)

  const hostnamePanel = normalizar(draftPanel)
  // Un hostname no puede servir la tienda Y el panel: son dos aplicaciones.
  // Se corta acá con un mensaje que dice qué hacer, en vez de dejar que el
  // backend conteste 409 "ya está cargado", que no explica el problema real.
  const panelDraftEsElDeLaTienda =
    Boolean(hostnamePanel) && domains.some(d => normalizar(d.hostname) === hostnamePanel)
  const panelDraftValido = HOSTNAME_RE.test(hostnamePanel) && !panelDraftEsElDeLaTienda

  const ejecutar = async (accion, fn) => {
    setBusy(accion)
    setFeedback(null)

    try {
      const data = await fn()

      // El alta y la verificación devuelven las instrucciones; la baja no.
      if (data?.instructions !== undefined) setInstructions(data.instructions)
      if (data?.verified === false) {
        setFeedback({
          severity: 'info',
          message:
            'Todavía no vemos el registro TXT. Los cambios de DNS pueden tardar hasta unas horas en propagarse.',
        })
      }
      if (data?.verified === true) {
        setFeedback({
          severity: 'success',
          message: '¡Listo! Tu dominio ya funciona.',
        })
        setInstructions(null)
      }
      if (accion === 'add') setDraft('')
      if (accion === 'delete') setInstructions(null)

      await cargar()
    } catch (error) {
      setFeedback({
        severity: 'error',
        message: error?.response?.data?.message || 'No se pudo completar la operación.',
      })
    } finally {
      setBusy(null)
    }
  }

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
        <CircularProgress size={24} />
      </Box>
    )
  }

  return (
    <Stack spacing={2}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
          Tu dominio
        </Typography>
        {propio && <StatusChip status={propio.status} />}
      </Stack>

      {/* La dirección que siempre funciona. Se muestra primero y sin acciones:
          es el respaldo, y saber cuál es importa justo cuando el dominio propio
          no anda. */}
      {plataforma && (
        <Typography variant="body2" color="text.secondary">
          Tu tienda siempre está disponible en{' '}
          <Box component="strong" sx={{ fontFamily: 'monospace' }}>
            {plataforma.hostname}
          </Box>
          . Esa dirección no se puede quitar.
        </Typography>
      )}

      {feedback && (
        <Alert severity={feedback.severity} variant="outlined" sx={{ borderRadius: 2 }}>
          {feedback.message}
        </Alert>
      )}

      {/* PANEL PROPIO
       *
       * Un hostname aparte para entrar a la administración. Además de la
       * marca, resuelve algo concreto: la sesión viaja en una cookie que es
       * por ORIGEN, así que con el panel en su propio hostname el comercio
       * puede tener su panel y el de otra cuenta abiertos a la vez sin que se
       * pisen.
       *
       * Solo se ofrece cuando el backend dice que puede completarlo. Sin el
       * proyecto del panel configurado en el borde, el dominio quedaría
       * verificado y sin servir: el comercio apunta su DNS, espera, y no pasa
       * nada.
       *
       * La sección va como `section` con nombre: en esta pantalla hay dos
       * botones "Agregar", uno por dominio. Sin una región nombrada, un lector
       * de pantalla los anuncia igual y no hay forma de saber cuál es cuál. */}
      {(panelPropio || puedeDominioDePanel) && (
        <Paper
          component="section"
          aria-label="Dominio para el panel"
          variant="outlined"
          sx={{ p: 2, borderRadius: 2, mb: 2 }}
        >
          <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 0.5 }}>
            Dominio para el panel
          </Typography>

          {panelPropio ? (
            <Stack spacing={1.5}>
              <Stack
                direction="row"
                spacing={1}
                useFlexGap
                sx={{ alignItems: 'center', flexWrap: 'wrap' }}
              >
                <Typography variant="body2">
                  <strong>{panelPropio.hostname}</strong>
                </Typography>
                <Chip
                  size="small"
                  label={panelPropio.status === 'active' ? 'Funcionando' : 'Falta verificar'}
                  color={panelPropio.status === 'active' ? 'success' : 'warning'}
                  variant="outlined"
                />
              </Stack>

              <Stack direction="row" spacing={1}>
                {panelPropio.status !== 'active' && (
                  <Button
                    size="small"
                    variant="outlined"
                    disabled={busy === 'verify-panel'}
                    onClick={() =>
                      ejecutar('verify-panel', () => verifyDomain(panelPropio.hostname))
                    }
                    sx={{ borderRadius: 2, textTransform: 'none' }}
                  >
                    {busy === 'verify-panel' ? 'Verificando...' : 'Verificar'}
                  </Button>
                )}
                <Button
                  size="small"
                  color="error"
                  disabled={busy === 'delete-panel'}
                  onClick={() => ejecutar('delete-panel', () => deleteDomain(panelPropio.hostname))}
                  sx={{ borderRadius: 2, textTransform: 'none' }}
                >
                  Quitar
                </Button>
              </Stack>
            </Stack>
          ) : (
            <Stack spacing={2}>
              <Typography variant="body2" color="text.secondary">
                Si querés entrar a este panel desde tu propio dominio, cargá un subdominio dedicado
                —por ejemplo <strong>admin.tudominio.com</strong>—. Tiene que ser un hostname
                distinto al de tu tienda: cada uno sirve una aplicación.
              </Typography>

              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                <TextField
                  fullWidth
                  size="small"
                  label="Dominio del panel"
                  placeholder="admin.mitienda.com.ar"
                  value={draftPanel}
                  onChange={event => setDraftPanel(event.target.value)}
                  error={Boolean(normalizar(draftPanel)) && !panelDraftValido}
                  helperText={
                    normalizar(draftPanel) && !panelDraftValido
                      ? panelDraftEsElDeLaTienda
                        ? 'Ese es el dominio de tu tienda. El panel necesita uno distinto.'
                        : 'Va solo el nombre, sin https:// ni barras (ej: admin.mitienda.com.ar).'
                      : ' '
                  }
                />
                <Button
                  variant="contained"
                  disabled={!panelDraftValido || busy === 'add-panel'}
                  onClick={() =>
                    ejecutar('add-panel', () => addDomain(normalizar(draftPanel), 'admin'))
                  }
                  sx={{
                    borderRadius: 2,
                    textTransform: 'none',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {busy === 'add-panel' ? 'Agregando...' : 'Agregar'}
                </Button>
              </Stack>
            </Stack>
          )}
        </Paper>
      )}

      {!propio && (
        <Stack spacing={2}>
          <Typography variant="body2" color="text.secondary">
            Si ya tenés un dominio propio, podés usarlo para tu tienda. Necesitás poder editar su
            DNS.
          </Typography>

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
            <TextField
              fullWidth
              size="small"
              label="Tu dominio"
              placeholder="mitienda.com.ar"
              value={draft}
              onChange={event => setDraft(event.target.value)}
              error={Boolean(hostnameDraft) && !draftValido}
              helperText={
                hostnameDraft && !draftValido
                  ? 'Va solo el nombre, sin https:// ni barras (ej: mitienda.com.ar).'
                  : ' '
              }
            />
            <Button
              variant="contained"
              disabled={!draftValido || busy === 'add'}
              onClick={() => ejecutar('add', () => addDomain(hostnameDraft))}
              sx={{
                borderRadius: 2,
                textTransform: 'none',
                whiteSpace: 'nowrap',
              }}
            >
              {busy === 'add' ? 'Agregando...' : 'Agregar'}
            </Button>
          </Stack>
        </Stack>
      )}

      {propio && propio.status !== 'active' && (
        <Stack spacing={2}>
          {/* Dice qué pasa AHORA, no qué va a pasar. Mientras esté pendiente el
              dominio no resuelve: el backend exige 'active'. */}
          <Alert severity="warning" variant="outlined" sx={{ borderRadius: 2 }}>
            <strong>{propio.hostname}</strong> todavía no funciona. Falta que crees los registros de
            abajo en el DNS de tu dominio y después verifiques. Mientras tanto, seguí usando{' '}
            {plataforma ? plataforma.hostname : 'el subdominio de la plataforma'}.
          </Alert>

          {instructions && (
            <Stack spacing={1}>
              <Table size="small" aria-label="Registros para cargar en tu DNS">
                <TableHead>
                  <TableRow>
                    <TableCell>Tipo</TableCell>
                    <TableCell>Nombre</TableCell>
                    <TableCell>Valor</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {registrosParaCargar(instructions).map(registro => (
                    <TableRow key={`${registro.type}-${registro.name}`}>
                      <TableCell>{registro.type}</TableCell>
                      <TableCell>
                        <CopyableValue value={registro.host || registro.name} />
                      </TableCell>
                      <TableCell>
                        <CopyableValue value={registro.value} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>

              {/* El nombre va como lo piden casi todos los paneles: sin el dominio,
                  que el panel agrega solo. Pegado completo queda duplicado y la
                  verificación no pasa nunca. */}
              <Typography variant="caption" color="text.secondary">
                En «Nombre» va solo lo que figura ahí: tu proveedor le agrega el dominio. «@» es el
                dominio solo; en algunos proveedores ese campo se deja vacío. Si te pide el nombre
                completo, agregale <strong>.{dominioRaiz(instructions)}</strong> al final.
              </Typography>
            </Stack>
          )}

          <Stack direction="row" spacing={1.5} sx={{ flexWrap: 'wrap', gap: 1 }}>
            <Button
              variant="contained"
              disabled={busy === 'verify'}
              onClick={() => ejecutar('verify', () => verifyDomain(propio.hostname))}
              sx={{ borderRadius: 2, textTransform: 'none' }}
            >
              {busy === 'verify' ? 'Verificando...' : 'Verificar'}
            </Button>
            <Button
              variant="outlined"
              color="inherit"
              disabled={busy === 'delete'}
              onClick={() => ejecutar('delete', () => deleteDomain(propio.hostname))}
              sx={{ borderRadius: 2, textTransform: 'none' }}
            >
              {busy === 'delete' ? 'Quitando...' : 'Quitar dominio'}
            </Button>
          </Stack>

          {propio.lastCheckedAt && (
            <Typography variant="caption" color="text.secondary">
              Última comprobación: {formatDate(propio.lastCheckedAt)}
            </Typography>
          )}
        </Stack>
      )}

      {propio && propio.status === 'active' && (
        <Stack spacing={1.5} sx={{ alignItems: 'flex-start' }}>
          <Typography variant="body2">
            Tu tienda está disponible en{' '}
            <Box component="strong" sx={{ fontFamily: 'monospace' }}>
              {propio.hostname}
            </Box>
            .
          </Typography>

          {/* CUANDO EL DOMINIO YA ESTÁ EN OTRA CUENTA DEL PROVEEDOR

              Nuestra verificación probó que el dominio es del comercio. Si ese
              hostname ya está dado de alta en otra cuenta del borde —una landing
              vieja, un sitio anterior— el proveedor pide su propia prueba antes
              de servirlo.

              Sin este aviso el comercio ve su dominio "funcionando" acá y la
              tienda no abre, sin nada que explique qué falta. Va ARRIBA del
              certificado a propósito: mientras esto no se resuelva, el
              certificado tampoco se emite. */}
          {propio.edgeVerification?.length > 0 && (
            <Alert severity="warning" variant="outlined" sx={{ borderRadius: 2 }}>
              <AlertTitle sx={{ fontWeight: 700 }}>Falta un paso más</AlertTitle>
              <Typography variant="body2" sx={{ mb: 1.5 }}>
                Tu dominio ya figura en otra cuenta de nuestro proveedor. Para que podamos servirlo,
                agregá también este registro en tu DNS.
              </Typography>

              <Table size="small" sx={{ '& td, & th': { border: 0, px: 0, py: 0.5 } }}>
                <TableHead>
                  <TableRow>
                    <TableCell>Tipo</TableCell>
                    <TableCell>Nombre</TableCell>
                    <TableCell>Valor</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {propio.edgeVerification.map(registro => (
                    <TableRow key={`${registro.type}-${registro.name}`}>
                      <TableCell>{registro.type}</TableCell>
                      <TableCell>
                        <CopyableValue value={registro.name} />
                      </TableCell>
                      <TableCell>
                        <CopyableValue value={registro.value} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>

              <Typography variant="caption" sx={{ display: 'block', mt: 1 }}>
                Cuando lo cargues, tocá «Verificar» de nuevo. Podés borrarlo una vez que tu tienda
                abra.
              </Typography>
            </Alert>
          )}

          {/* El certificado lo emite el borde y puede tardar unos minutos
              después de verificar. Decirlo evita el ticket de "verifiqué y me
              da error de seguridad". */}
          {propio.sslStatus === 'pending' && !propio.edgeVerification?.length && (
            <Alert severity="info" variant="outlined" sx={{ borderRadius: 2 }}>
              Estamos emitiendo el certificado de seguridad. Puede tardar unos minutos; hasta
              entonces el navegador puede mostrar una advertencia.
            </Alert>
          )}

          <Stack direction="row" spacing={1.5} sx={{ flexWrap: 'wrap', gap: 1 }}>
            {/* Reintentar tiene que estar acá, no solo mientras el dominio está
                pendiente: si el borde pide un registro más, el comercio lo carga
                y necesita una forma de decir "ya está". Sin este botón, el aviso
                de arriba le pediría algo que no puede completar. */}
            {propio.edgeVerification?.length > 0 && (
              <Button
                size="small"
                variant="contained"
                disabled={busy === 'verify'}
                onClick={() => ejecutar('verify', () => verifyDomain(propio.hostname))}
                sx={{ borderRadius: 2, textTransform: 'none' }}
              >
                {busy === 'verify' ? 'Verificando...' : 'Verificar de nuevo'}
              </Button>
            )}

            <Button
              size="small"
              variant="outlined"
              color="inherit"
              disabled={busy === 'delete'}
              onClick={() => ejecutar('delete', () => deleteDomain(propio.hostname))}
              sx={{ borderRadius: 2, textTransform: 'none' }}
            >
              {busy === 'delete' ? 'Quitando...' : 'Quitar dominio'}
            </Button>
          </Stack>
        </Stack>
      )}
    </Stack>
  )
}
