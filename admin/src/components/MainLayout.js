import React, { useState, useEffect, useMemo } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { Navigate, useNavigate, Outlet, useLocation } from 'react-router-dom'
import { ToastContainer } from 'react-toastify'
import { logoutUser, resetAuthState } from '@features/auth/authSlice'
import { adminMenuItems, getMenuFor } from '@utils/adminMenu'
import { persistor } from '@app/store'
import tenantService from '@features/tenant/tenantService'
import { env } from '../config/env'

import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Drawer,
  FormControlLabel,
  Link,
  AppBar,
  Toolbar,
  Typography,
  IconButton,
  Avatar,
  Badge,
  Menu,
  MenuItem,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Collapse,
  CssBaseline,
  // Se usaba en el spinner de rehidratación sin estar importado: esa rama
  // tiraba ReferenceError en vez de mostrar el spinner. No saltaba en el
  // build —webpack no ejecuta componentes— ni en el uso normal, porque con
  // PersistGate el flag llega en true y la rama no se recorre nunca.
  CircularProgress,
  Divider,
  Stack,
  Tooltip,
} from '@mui/material'

import {
  Menu as MenuIcon,
  ChevronLeft,
  ExpandLess,
  ExpandMore,
  Logout as LogoutIcon,
} from '@mui/icons-material'

import 'react-toastify/dist/ReactToastify.css'
import './MainLayout.css'

const DRAWER_WIDTH = 260
const COLLAPSED_WIDTH = 72

const SUBSCRIPTION_PATH = '/admin/mi-suscripcion'

const SIDEBAR_BG = 'linear-gradient(195deg, #0f172a 0%, #1e293b 100%)'
const ACTIVE_BG = 'rgba(99, 102, 241, 0.15)'
const ACTIVE_COLOR = '#818CF8'
const HOVER_BG = 'rgba(255, 255, 255, 0.06)'
const TEXT_PRIMARY = '#e2e8f0'
const TEXT_SECONDARY = 'rgba(148, 163, 184, 0.8)'

const sidebarItemSx = {
  mx: 1,
  borderRadius: 2,
  mb: 0.3,
  transition: 'all 0.15s ease',
  color: TEXT_PRIMARY,
  '&:hover': {
    bgcolor: HOVER_BG,
  },
  '&.Mui-selected': {
    bgcolor: ACTIVE_BG,
    color: ACTIVE_COLOR,
    '&:hover': { bgcolor: ACTIVE_BG },
    '& .MuiListItemIcon-root': { color: ACTIVE_COLOR },
  },
  '& .MuiListItemIcon-root': {
    color: TEXT_SECONDARY,
    minWidth: 40,
  },
  '& .MuiListItemText-primary': {
    fontSize: '0.875rem',
    fontWeight: 500,
  },
}

const groupHeaderSx = {
  mx: 1,
  borderRadius: 2,
  mb: 0.3,
  color: TEXT_PRIMARY,
  transition: 'all 0.15s ease',
  '&:hover': { bgcolor: HOVER_BG },
  '& .MuiListItemIcon-root': {
    color: TEXT_SECONDARY,
    minWidth: 40,
  },
  '& .MuiListItemText-primary': {
    fontSize: '0.875rem',
    fontWeight: 600,
  },
}

const childItemSx = {
  ...sidebarItemSx,
  pl: 5.5,
  '& .MuiListItemText-primary': {
    fontSize: '0.82rem',
    fontWeight: 400,
  },
}

/**
 * Las condiciones de Henkart, para el comercio que todavía no aceptó las vigentes.
 *
 * Tapa el panel hasta que las acepte, con dos salidas: cerrar sesión y darse de baja. En «Mi
 * suscripción» no aparece: quien no está de acuerdo tiene que poder cancelar sin firmar antes.
 *
 * Si no se puede averiguar si le falta aceptar, el panel abre igual: es preferible pedirlo la
 * próxima vez que dejar a un comercio sin poder trabajar.
 */
export const PlatformTermsDialog = ({ onLogout }) => {
  const { pathname } = useLocation()
  const navigate = useNavigate()

  const [version, setVersion] = useState(null)
  const [accepted, setAccepted] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true

    tenantService.getPlatformTerms().then(result => {
      if (active && result.success && result.data?.pending) setVersion(result.data.version)
    })

    return () => {
      active = false
    }
  }, [])

  const handleAccept = async () => {
    setSending(true)
    setError('')

    const result = await tenantService.acceptPlatformTerms(version)

    setSending(false)

    if (result.success) setVersion(null)
    else setError(result.message)
  }

  const site = `https://${env.publicBaseDomain}`

  return (
    <Dialog
      open={Boolean(version) && pathname !== SUBSCRIPTION_PATH}
      aria-labelledby="condiciones-titulo"
      slotProps={{ paper: { sx: { borderRadius: 4 } } }}
    >
      <DialogTitle id="condiciones-titulo" sx={{ fontWeight: 800 }}>
        Aceptá las condiciones de Henkart
      </DialogTitle>
      <DialogContent>
        <Typography sx={{ mb: 2 }}>
          Para seguir usando tu tienda, leé y aceptá las condiciones vigentes.
        </Typography>
        <FormControlLabel
          control={
            <Checkbox checked={accepted} onChange={event => setAccepted(event.target.checked)} />
          }
          label={
            <>
              Leí y acepto las{' '}
              <Link href={`${site}/condiciones`} target="_blank" rel="noopener">
                condiciones
              </Link>{' '}
              y la{' '}
              <Link href={`${site}/privacidad`} target="_blank" rel="noopener">
                política de privacidad
              </Link>
              .
            </>
          }
        />
        {error && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
        <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
          Si no estás de acuerdo, podés{' '}
          <Link component="button" type="button" onClick={() => navigate(SUBSCRIPTION_PATH)}>
            cancelar tu plan
          </Link>
          .
        </Typography>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        <Button color="inherit" onClick={onLogout}>
          Cerrar sesión
        </Button>
        <Button variant="contained" disabled={!accepted || sending} onClick={handleAccept}>
          Aceptar y seguir
        </Button>
      </DialogActions>
    </Dialog>
  )
}

/**
 * La tienda está en pausa por falta de pago, o se va a pausar.
 *
 * Se vuelve a preguntar al cambiar de pantalla: después de pagar, el aviso se tiene que ir
 * sin recargar el panel. Si no se puede averiguar, no se muestra nada.
 */
export const StorePauseAlert = () => {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const [pause, setPause] = useState(null)

  useEffect(() => {
    let active = true

    tenantService.getTenantSettings().then(result => {
      if (active && result.success) setPause(result.data?.storePause || null)
    })

    return () => {
      active = false
    }
  }, [pathname])

  if (!pause) return null

  const fecha = new Date(pause.pauseAt).toLocaleDateString('es-AR', {
    day: 'numeric',
    month: 'long',
  })

  return (
    <Alert
      severity={pause.paused ? 'error' : 'warning'}
      sx={{ mb: 3 }}
      action={
        pathname !== SUBSCRIPTION_PATH && (
          <Button color="inherit" size="small" onClick={() => navigate(SUBSCRIPTION_PATH)}>
            Ir a mi suscripción
          </Button>
        )
      }
    >
      {pause.paused
        ? 'Tu tienda está en pausa por falta de pago y no recibe pedidos. No se borró nada: se reactiva sola cuando se acredite el pago.'
        : `Tu suscripción no está al día. Si no hay un pago, tu tienda queda en pausa el ${fecha}.`}
    </Alert>
  )
}

// Fragmento corregido de MainLayout.js
//
// Reemplazar SOLO estas partes del archivo actual. El resto queda igual.

// ─────────────────────────────────────────────────────────────────────────
// 1) Estado de sesión: esperar la rehidratación antes de decidir
// ─────────────────────────────────────────────────────────────────────────
//
// PROBLEMA QUE RESUELVE:
// El efecto redirigía a /login en el primer render, cuando redux-persist
// todavía no había rehidratado el store. Ahí `user` es null aunque haya
// sesión válida guardada, así que el admin veía un parpadeo al login (o
// quedaba ahí directamente, según cuánto tardara la rehidratación).
//
// `_persist.rehydrated` lo expone redux-persist en el root del state — el
// mismo que tu código ya asume al hacer localStorage.removeItem('persist:root').
// Si el árbol está envuelto en PersistGate, este flag ya viene en true y el
// chequeo es un no-op: no rompe nada, solo cubre el caso en que no lo esté.

const MainLayout = () => {
  const dispatch = useDispatch()
  const navigate = useNavigate()
  const location = useLocation()

  const [collapsed, setCollapsed] = useState(false)
  const [anchorEl, setAnchorEl] = useState(null)
  const [openGroups, setOpenGroups] = useState({})

  const user = useSelector(state => state.user?.user || null)

  // `?? true` como default: si el store no usa redux-persist en el root, no
  // hay nada que esperar y el comportamiento vuelve a ser el de antes.
  const rehydrated = useSelector(state => state._persist?.rehydrated ?? true)

  useEffect(() => {
    // Antes de la rehidratación no se sabe si hay sesión: null todavía no
    // significa "no autenticado", significa "no cargado".
    if (!rehydrated) return

    if (!user?.tenantId) {
      navigate('/login', { replace: true })
    }
  }, [rehydrated, user, navigate])

  // ... el resto de los hooks y handlers queda igual ...

  // ─────────────────────────────────────────────────────────────────────
  // 2) No renderizar el layout hasta saber si hay sesión
  // ─────────────────────────────────────────────────────────────────────
  //
  // Sin esto, el panel se dibuja completo por un instante con user en null
  // (sidebar sin datos, avatar vacío) y recién después se va al login. El
  // parpadeo es visible y da sensación de que algo se rompió.
  //
  // Va DESPUÉS de todos los hooks: un return temprano antes de ellos
  // rompería las reglas de hooks de React. (Estaba escrito acá arriba y el
  // return estaba igual ANTES del useMemo y del useEffect de abajo — ver el
  // bloque donde ahora viven los dos.)

  const { selectedKey, openKey } = useMemo(() => {
    // El Dashboard vive en la key '' (navega a /admin/). Antes esto devolvía
    // 'dashboard' cuando la ruta quedaba vacía, así que no coincidía con
    // ninguna entrada del menú y el ítem nunca se marcaba como activo. La
    // barra opcional cubre además /admin sin barra final.
    const key = location.pathname.replace(/^\/admin\/?/, '')
    const group = adminMenuItems.find(item => item.children?.some(child => child.key === key))
    return { selectedKey: key, openKey: group?.key }
  }, [location.pathname])

  useEffect(() => {
    if (openKey) {
      setOpenGroups(prev => ({ ...prev, [openKey]: true }))
    }
  }, [openKey])

  /**
   * El menú que le corresponde a ESTE usuario.
   *
   * `ownerOnly` marca los reportes que cruzan todos los comercios (ver
   * adminMenu.jsx). Filtrarlos acá NO es el control de acceso —ese sigue
   * siendo requirePlatformOwner del lado del servidor, en cada request— sino
   * la forma de no dibujarle al admin de un comercio un ítem que solo le va a
   * devolver 403.
   *
   * `isPlatformOwner` lo informa el backend en /me y en el login, calculado
   * con el MISMO predicado que usa el gate, para que el menú y el permiso no
   * puedan discrepar.
   *
   * Va con el resto de los hooks, antes de los returns tempranos de abajo: es
   * el mismo error que este archivo ya tuvo dos veces.
   */
  const menuVisible = useMemo(() => getMenuFor(user), [user])

  // ─────────────────────────────────────────────────────────────────────
  // LOS DOS RETURNS TEMPRANOS, ACÁ Y NO ARRIBA
  // ─────────────────────────────────────────────────────────────────────
  //
  // Los dos estaban ANTES del useMemo y del useEffect de arriba, con un
  // comentario al lado que decía la regla correcta: "un return temprano antes
  // de ellos rompería las reglas de hooks de React". La regla estaba escrita y
  // no se cumplía.
  //
  // En el render donde la condición daba verdadero se llamaban DOS hooks menos
  // que en el anterior, y React tira "rendered fewer hooks than expected", que
  // aborta el árbol entero en vez de mostrar lo que el return quería mostrar.
  //
  // Mientras la rehidratación no terminó, `user` en null no significa "no hay
  // sesión" sino "todavía no sé": dibujar el panel vacío y saltar al login es
  // el parpadeo que esto evita.
  if (!rehydrated) {
    return (
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          bgcolor: '#f8fafc',
        }}
      >
        <CircularProgress size={28} />
      </Box>
    )
  }

  // Sesión ausente: el efecto de más arriba ya disparó la navegación al login.
  // Devolver null evita renderizar un panel que está por desaparecer.
  if (!user?.tenantId) return null

  // El inicio del panel son las ventas de la tienda, y Henkart no tiene: entra a su primera
  // pantalla.
  if (user.isPlatformTenant && selectedKey === '') {
    return <Navigate to={`/admin/${menuVisible[0].key}`} replace />
  }

  const handleLogoutUser = async () => {
    try {
      await dispatch(logoutUser())

      if (persistor) await persistor.purge()

      dispatch(resetAuthState())

      sessionStorage.clear()
      localStorage.removeItem('persist:root')

      // token/refreshToken viven en cookies httpOnly — JS no puede leerlas
      // ni removerlas (ni falta que haga: el logout server-side ya las
      // limpió). Cookies.remove acá era un no-op desde siempre para
      // refreshToken, y lo es para token desde la fase 1 del refactor.

      navigate('/login', { replace: true })
    } catch (error) {
      console.error('Error en logout:', error)
      navigate('/login', { replace: true })
    }
  }

  const handleDropdownOpen = event => {
    setAnchorEl(event.currentTarget)
  }

  const handleDropdownClose = () => {
    setAnchorEl(null)
  }

  const handleGroupToggle = key => {
    setOpenGroups(prev => ({ ...prev, [key]: !prev[key] }))
  }

  const renderMenuItems = items =>
    items.map(group => {
      const GroupIcon = group.icon
      const isOpen = openGroups[group.key]

      if (group.children?.length) {
        return (
          <Box key={group.key}>
            <ListItemButton onClick={() => handleGroupToggle(group.key)} sx={groupHeaderSx}>
              <ListItemIcon>
                <Badge color="error" variant={group.isNew ? 'dot' : 'standard'}>
                  <GroupIcon sx={{ fontSize: 22 }} />
                </Badge>
              </ListItemIcon>
              {!collapsed && <ListItemText primary={group.label} />}
              {!collapsed &&
                (isOpen ? (
                  <ExpandLess sx={{ fontSize: 18, color: TEXT_SECONDARY }} />
                ) : (
                  <ExpandMore sx={{ fontSize: 18, color: TEXT_SECONDARY }} />
                ))}
            </ListItemButton>

            <Collapse in={isOpen} timeout="auto" unmountOnExit>
              <List component="div" disablePadding>
                {group.children.map(item => {
                  const ItemIcon = item.icon
                  return (
                    <ListItemButton
                      key={item.key}
                      sx={childItemSx}
                      selected={selectedKey === item.key}
                      onClick={() => navigate(`/admin/${item.key}`)}
                    >
                      <ListItemIcon>
                        <Badge color="error" variant={item.isNew ? 'dot' : 'standard'}>
                          <ItemIcon sx={{ fontSize: 20 }} />
                        </Badge>
                      </ListItemIcon>
                      {!collapsed && <ListItemText primary={item.label} />}
                    </ListItemButton>
                  )
                })}
              </List>
            </Collapse>
          </Box>
        )
      }

      return (
        <ListItemButton
          key={group.key}
          selected={selectedKey === group.key}
          onClick={() => navigate(`/admin/${group.key}`)}
          sx={sidebarItemSx}
        >
          <ListItemIcon>
            <Badge color="error" variant={group.isNew ? 'dot' : 'standard'}>
              <GroupIcon sx={{ fontSize: 22 }} />
            </Badge>
          </ListItemIcon>
          {!collapsed && <ListItemText primary={group.label} />}
        </ListItemButton>
      )
    })

  const drawerWidth = collapsed ? COLLAPSED_WIDTH : DRAWER_WIDTH

  return (
    <Box sx={{ display: 'flex', minHeight: '100vh' }}>
      <CssBaseline />
      <PlatformTermsDialog onLogout={handleLogoutUser} />

      <Drawer
        variant="permanent"
        sx={{
          width: drawerWidth,
          flexShrink: 0,
          '& .MuiDrawer-paper': {
            width: drawerWidth,
            boxSizing: 'border-box',
            background: SIDEBAR_BG,
            color: TEXT_PRIMARY,
            borderRight: '1px solid rgba(255,255,255,0.06)',
            transition: 'width 0.2s ease',
            overflowX: 'hidden',
          },
        }}
      >
        <Box
          sx={{
            px: collapsed ? 1 : 2.5,
            py: 2,
            display: 'flex',
            alignItems: 'center',
            justifyContent: collapsed ? 'center' : 'space-between',
            minHeight: 64,
          }}
        >
          {!collapsed && (
            <Stack direction="row" sx={{ alignItems: 'center' }} spacing={1.5}>
              <Box
                sx={{
                  width: 36,
                  height: 36,
                  borderRadius: 2.5,
                  background: 'linear-gradient(135deg, #6366F1 0%, #8B5CF6 100%)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontWeight: 900,
                  fontSize: 16,
                  color: '#fff',
                }}
              >
                H
              </Box>
              <Box>
                <Typography
                  variant="subtitle1"
                  sx={{
                    fontWeight: 800,
                    color: '#fff',
                    lineHeight: 1.2,
                    letterSpacing: -0.3,
                  }}
                >
                  Henkart
                </Typography>
                <Typography variant="caption" sx={{ color: TEXT_SECONDARY, fontSize: '0.7rem' }}>
                  Admin Panel
                </Typography>
              </Box>
            </Stack>
          )}
          <IconButton
            onClick={() => setCollapsed(prev => !prev)}
            sx={{
              color: TEXT_SECONDARY,
              width: 32,
              height: 32,
              '&:hover': { bgcolor: HOVER_BG, color: '#fff' },
            }}
          >
            {collapsed ? <MenuIcon sx={{ fontSize: 20 }} /> : <ChevronLeft sx={{ fontSize: 20 }} />}
          </IconButton>
        </Box>

        <Divider sx={{ borderColor: 'rgba(255,255,255,0.06)', mx: 1.5 }} />

        <Box sx={{ py: 1, flex: 1, overflowY: 'auto', overflowX: 'hidden' }}>
          <List disablePadding>{renderMenuItems(menuVisible)}</List>
        </Box>

        {user && !collapsed && (
          <>
            <Divider sx={{ borderColor: 'rgba(255,255,255,0.06)', mx: 1.5 }} />
            <Box sx={{ p: 2 }}>
              <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                <Avatar
                  sx={{
                    width: 34,
                    height: 34,
                    bgcolor: '#6366F1',
                    fontSize: '0.85rem',
                    fontWeight: 700,
                  }}
                >
                  {user?.firstname?.[0]?.toUpperCase() || 'A'}
                </Avatar>
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography
                    variant="body2"
                    sx={{ color: '#fff', fontWeight: 600, fontSize: '0.8rem' }}
                    noWrap
                  >
                    {user.firstname} {user.lastname}
                  </Typography>
                  <Typography
                    variant="caption"
                    sx={{ color: TEXT_SECONDARY, fontSize: '0.7rem' }}
                    noWrap
                  >
                    {user.email || 'Admin'}
                  </Typography>
                </Box>
              </Stack>
            </Box>
          </>
        )}
      </Drawer>

      <Box sx={{ flexGrow: 1, display: 'flex', flexDirection: 'column' }}>
        <AppBar
          position="sticky"
          elevation={0}
          sx={{
            bgcolor: '#fff',
            borderBottom: '1px solid',
            borderColor: 'divider',
          }}
        >
          <Toolbar sx={{ justifyContent: 'flex-end', minHeight: '56px !important' }}>
            {user && (
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <Tooltip title="Cerrar sesión">
                  <IconButton
                    onClick={handleDropdownOpen}
                    sx={{
                      border: '1px solid',
                      borderColor: 'divider',
                      borderRadius: 2,
                      px: 1.5,
                      py: 0.75,
                      '&:hover': { bgcolor: 'action.hover' },
                    }}
                  >
                    <Avatar
                      sx={{
                        width: 28,
                        height: 28,
                        bgcolor: '#6366F1',
                        fontSize: '0.75rem',
                        fontWeight: 700,
                      }}
                    >
                      {user?.firstname?.[0]?.toUpperCase() || 'A'}
                    </Avatar>
                    <Typography
                      variant="body2"
                      sx={{
                        ml: 1,
                        fontWeight: 600,
                        color: 'text.primary',
                        fontSize: '0.85rem',
                      }}
                    >
                      {user.firstname}
                    </Typography>
                  </IconButton>
                </Tooltip>

                <Menu
                  anchorEl={anchorEl}
                  open={Boolean(anchorEl)}
                  onClose={handleDropdownClose}
                  slotProps={{
                    paper: {
                      sx: {
                        mt: 1,
                        borderRadius: 2,
                        border: '1px solid',
                        borderColor: 'divider',
                        boxShadow: '0 4px 16px rgba(0,0,0,0.08)',
                        minWidth: 180,
                      },
                    },
                  }}
                >
                  <MenuItem
                    onClick={() => {
                      handleDropdownClose()
                      handleLogoutUser()
                    }}
                    sx={{ gap: 1.5, py: 1.25 }}
                  >
                    <LogoutIcon sx={{ fontSize: 18, color: 'text.secondary' }} />
                    <Typography variant="body2" sx={{ fontWeight: 500 }}>
                      Cerrar sesión
                    </Typography>
                  </MenuItem>
                </Menu>
              </Stack>
            )}
          </Toolbar>
        </AppBar>

        <Box sx={{ p: 3, flex: 1, bgcolor: '#f8fafc' }}>
          <ToastContainer position="top-right" autoClose={250} newestOnTop theme="light" />
          <StorePauseAlert />
          <Outlet />
        </Box>
      </Box>
    </Box>
  )
}

export default MainLayout
