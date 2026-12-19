// Equipo: quién administra la tienda.
//
// El plan Profesional promete "Múltiples administradores". El dueño (quien abrió la tienda)
// invita por correo y quita el acceso; la persona invitada elige su contraseña desde el
// enlace del correo. Las reglas las decide el backend (/user/team): esta pantalla muestra lo
// que contesta y no adivina permisos.
import React, { useCallback, useEffect, useState } from 'react'
import { Link as RouterLink } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Grid,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import api from '@utils/axiosConfig'

const VACIO = { firstname: '', lastname: '', email: '', mobile: '' }

const mensajeDeError = (error, porDefecto) => error?.response?.data?.message || porDefecto

const TeamPage = () => {
  const [equipo, setEquipo] = useState(null)
  const [cargando, setCargando] = useState(true)
  const [error, setError] = useState('')
  const [aviso, setAviso] = useState('')
  const [form, setForm] = useState(VACIO)
  const [enviando, setEnviando] = useState(false)
  const [aQuitar, setAQuitar] = useState(null)

  const cargar = useCallback(async () => {
    setCargando(true)
    try {
      const { data } = await api.get('/user/team')
      setEquipo(data.data)
      setError('')
    } catch (err) {
      setError(mensajeDeError(err, 'No pudimos cargar el equipo.'))
    } finally {
      setCargando(false)
    }
  }, [])

  useEffect(() => {
    cargar()
  }, [cargar])

  const cambiar = campo => event => setForm(prev => ({ ...prev, [campo]: event.target.value }))

  const invitar = async event => {
    event.preventDefault()
    setEnviando(true)
    setError('')
    try {
      const { data } = await api.post('/user/team', form)
      setAviso(data.message)
      setForm(VACIO)
      await cargar()
    } catch (err) {
      setError(mensajeDeError(err, 'No pudimos mandar la invitación.'))
    } finally {
      setEnviando(false)
    }
  }

  const quitar = async () => {
    const persona = aQuitar
    setAQuitar(null)
    setError('')
    try {
      const { data } = await api.delete(`/user/team/${persona._id}`)
      setAviso(data.message)
      await cargar()
    } catch (err) {
      setError(mensajeDeError(err, 'No pudimos quitar a esa persona.'))
    }
  }

  if (cargando && !equipo) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
        <CircularProgress aria-label="Cargando el equipo" />
      </Box>
    )
  }

  const miembros = equipo?.members || []
  const lleno = miembros.length >= (equipo?.maxMembers || 0)
  const puedeInvitar = equipo?.canManage && equipo?.planIncludesTeam

  return (
    <Box sx={{ maxWidth: 880, mx: 'auto', p: { xs: 2, md: 3 } }}>
      <Typography variant="h5" component="h1" sx={{ fontWeight: 700 }}>
        Equipo
      </Typography>
      <Typography color="text.secondary" sx={{ mt: 0.5, mb: 3 }}>
        Las personas que pueden entrar al panel de tu tienda.
      </Typography>

      <Stack spacing={2}>
        {error && <Alert severity="error">{error}</Alert>}
        {aviso && (
          <Alert severity="success" onClose={() => setAviso('')}>
            {aviso}
          </Alert>
        )}

        {equipo && !equipo.planIncludesTeam && (
          <Alert
            severity="info"
            action={
              <Button component={RouterLink} to="/admin/mi-suscripcion" color="inherit">
                Ver planes
              </Button>
            }
          >
            Sumar administradores es parte del plan Profesional.
          </Alert>
        )}

        {equipo && !equipo.canManage && (
          <Alert severity="info">
            Solo el dueño de la tienda puede cambiar quién la administra.
          </Alert>
        )}

        <Paper variant="outlined">
          {miembros.map((persona, index) => (
            <Stack
              key={persona._id}
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1}
              sx={{
                alignItems: { sm: 'center' },
                p: 2,
                borderTop: index ? 1 : 0,
                borderColor: 'divider',
              }}
            >
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography sx={{ fontWeight: 600 }}>
                  {[persona.firstname, persona.lastname].filter(Boolean).join(' ')}
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ wordBreak: 'break-all' }}>
                  {persona.email}
                </Typography>
              </Box>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                {persona.isOwner && <Chip size="small" label="Dueño" color="primary" />}
                {persona.pending && (
                  <Chip size="small" label="Invitación enviada" variant="outlined" />
                )}
                {equipo.canManage && !persona.isOwner && (
                  <Button size="small" color="error" onClick={() => setAQuitar(persona)}>
                    Quitar
                  </Button>
                )}
              </Stack>
            </Stack>
          ))}
        </Paper>

        {puedeInvitar && (
          <Paper variant="outlined" component="form" onSubmit={invitar} sx={{ p: 2 }}>
            <Typography variant="h6" component="h2" sx={{ fontSize: '1rem', fontWeight: 700 }}>
              Invitar a alguien
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              Le llega un correo para elegir su contraseña. Puede hacer todo en el panel, menos
              cambiar el equipo.
            </Typography>

            {lleno ? (
              <Alert severity="warning">
                Ya son {equipo.maxMembers}, el máximo. Quitá a alguien para sumar a otra persona.
              </Alert>
            ) : (
              <Grid container spacing={2}>
                <Grid size={{ xs: 12, sm: 6 }}>
                  <TextField
                    label="Nombre"
                    value={form.firstname}
                    onChange={cambiar('firstname')}
                    required
                    fullWidth
                  />
                </Grid>
                <Grid size={{ xs: 12, sm: 6 }}>
                  <TextField
                    label="Apellido"
                    value={form.lastname}
                    onChange={cambiar('lastname')}
                    required
                    fullWidth
                  />
                </Grid>
                <Grid size={{ xs: 12, sm: 6 }}>
                  <TextField
                    label="Correo"
                    type="email"
                    value={form.email}
                    onChange={cambiar('email')}
                    required
                    fullWidth
                  />
                </Grid>
                <Grid size={{ xs: 12, sm: 6 }}>
                  <TextField
                    label="Celular"
                    value={form.mobile}
                    onChange={cambiar('mobile')}
                    required
                    fullWidth
                  />
                </Grid>
                <Grid size={12}>
                  <Button type="submit" variant="contained" disabled={enviando}>
                    {enviando ? 'Enviando…' : 'Mandar invitación'}
                  </Button>
                </Grid>
              </Grid>
            )}
          </Paper>
        )}
      </Stack>

      <Dialog open={Boolean(aQuitar)} onClose={() => setAQuitar(null)}>
        <DialogTitle>¿Quitar a {aQuitar?.email}?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Deja de poder entrar al panel de inmediato. Si después querés sumarla de nuevo, la
            invitás otra vez.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAQuitar(null)}>Cancelar</Button>
          <Button color="error" onClick={quitar}>
            Quitar
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}

export default TeamPage
