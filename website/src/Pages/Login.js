// 📁 src/pages/Login.js
import React, { useEffect, useMemo } from 'react'
import { useFormik } from 'formik'
import { useDispatch, useSelector } from 'react-redux'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import * as yup from 'yup'
import {
  Box,
  Typography,
  TextField,
  Button,
  Card,
  CardContent,
  CircularProgress,
  Divider,
} from '@mui/material'
import { ResendVerification } from '@components/VerifyEmail'
import { loginUser, clearState, setCsrfToken } from '@features/user/userSlice.js'
import { fetchCsrfToken } from '@utils/axiosConfig'
import { useTenant } from '../contexts/TenantContext'
import { getThemeColors } from '@utils/themeRuntime'
import { useState } from 'react'

// Esquema de validación
const validationSchema = yup.object({
  email: yup.string().email('Debe ser un correo válido').required('El correo es obligatorio'),
  password: yup.string().required('La contraseña es obligatoria'),
})

const Login = () => {
  const dispatch = useDispatch()
  const navigate = useNavigate()
  // A dónde iba cuando se le pidió iniciar sesión. Quien llega desde el recordatorio de
  // carrito va al checkout, y terminar en el inicio lo dejaba sin saber cómo seguir.
  const destination = useLocation().state?.from || '/'
  const [isSubmitting, setIsSubmitting] = useState(false)
  const { themeConfig } = useTenant()
  const themeColors = useMemo(() => getThemeColors(themeConfig || {}), [themeConfig])

  // Extraemos el estado global de Redux
  const { user, isError, isSuccess, message, isNotVerified } = useSelector(
    state => state.user || {},
  )

  // 1. Limpieza: Al desmontar el componente, reseteamos errores y estados de carga
  useEffect(() => {
    return () => {
      dispatch(clearState())
    }
  }, [dispatch])

  // 2. Efecto de Redirección: Solo se dispara cuando el login es exitoso
  // Cuando el login fue exitoso → obtener CSRF + redirigir
  //
  // Antes dependía de `token` leído de Redux — desde la fase 2 del
  // refactor de JWT el token ya no vive ahí (es una cookie httpOnly), así
  // que `token` quedaba permanentemente undefined y este efecto nunca
  // disparaba: el login "funcionaba" (Redux quedaba autenticado) pero la
  // pantalla se quedaba trabada en el spinner. loginUser.fulfilled ya
  // setea isSuccess y user juntos, alcanza con eso.
  useEffect(() => {
    if (isSuccess && user) {
      fetchCsrfToken().then(csrf => {
        if (csrf) dispatch(setCsrfToken(csrf))
        navigate(destination, { replace: true })
      })
    } else if (isError) {
      setIsSubmitting(false)
    }
  }, [isSuccess, isError, user, navigate, dispatch, destination])

  // 3. Configuración de Formik
  const formik = useFormik({
    initialValues: { email: '', password: '' },
    validationSchema,
    onSubmit: async values => {
      setIsSubmitting(true)
      try {
        await dispatch(loginUser(values)).unwrap()
      } catch {
        setIsSubmitting(false)
      }
    },
  })

  return (
    <Box
      sx={{
        minHeight: '100vh',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        background: themeColors.background,
      }}
    >
      <Card
        sx={{
          width: 380,
          borderRadius: 4,
          boxShadow: '0 6px 20px rgba(0,0,0,0.15)',
          bgcolor: themeColors.surface,
        }}
      >
        <CardContent sx={{ p: 4 }}>
          <Typography variant="body2" align="center" color="text.secondary" sx={{ mb: 3 }}>
            Accedé a tu cuenta para continuar.
          </Typography>

          <form onSubmit={formik.handleSubmit} noValidate>
            <TextField
              fullWidth
              id="email"
              name="email"
              label="Correo electrónico"
              variant="outlined"
              margin="normal"
              {...formik.getFieldProps('email')}
              error={formik.touched.email && Boolean(formik.errors.email)}
              helperText={formik.touched.email && formik.errors.email}
            />

            <TextField
              fullWidth
              id="password"
              name="password"
              label="Contraseña"
              type="password"
              variant="outlined"
              margin="normal"
              {...formik.getFieldProps('password')}
              error={formik.touched.password && Boolean(formik.errors.password)}
              helperText={formik.touched.password && formik.errors.password}
            />

            <Box display="flex" justifyContent="flex-end" sx={{ mt: 1, mb: 2 }}>
              <Link
                to="/forgot-password"
                style={{
                  textDecoration: 'none',
                  color: themeColors.actionPrimary,
                  fontSize: 14,
                }}
              >
                ¿Olvidaste tu contraseña?
              </Link>
            </Box>

            <Button
              type="submit"
              fullWidth
              variant="contained"
              sx={{
                backgroundColor: themeColors.actionPrimary,
                color: themeColors.actionPrimaryText,
                fontWeight: 600,
                py: 1.2,
                borderRadius: 2,
                mt: 1,
                '&:hover': {
                  backgroundColor: themeColors.actionPrimary,
                  filter: 'brightness(0.92)',
                },
              }}
              disabled={isSubmitting}
            >
              {/*
                El texto va envuelto en <span> y no desnudo. Un hijo de texto
                suelto que se intercambia por un elemento es lo que rompía el
                login desde Android:

                  NotFoundError: Failed to execute 'removeChild' on 'Node':
                  The node to be removed is not a child of this node.

                El traductor automático de Chrome envuelve los nodos de texto
                en <font> al traducir la página. Cuando el login terminaba y
                React iba a reemplazar 'Ingresar' por el spinner, ese nodo ya
                no era hijo del botón sino del <font> que insertó Chrome, así
                que removeChild tiraba y se desmontaba el árbol entero: el
                usuario quedaba con la sesión ya creada viendo un error.

                Con el <span>, React quita el elemento que él mismo creó —que
                sigue siendo hijo directo del botón— y el <font> de Chrome se
                va adentro. Se arregla sin desactivar la traducción, que en una
                tienda con compradores de cualquier país hace falta.
              */}
              {isSubmitting ? (
                <CircularProgress size={24} color="inherit" />
              ) : (
                <span>Ingresar</span>
              )}
            </Button>

            {isError && (
              <Typography color="error" align="center" sx={{ mt: 2, fontSize: '0.875rem' }}>
                {message || 'Credenciales inválidas o error de conexión.'}
              </Typography>
            )}

            {isError && isNotVerified && (
              <Box sx={{ mt: 2 }}>
                <ResendVerification email={formik.values.email} />
              </Box>
            )}

            <Divider sx={{ my: 3 }} />

            <Typography align="center" variant="body2" color="text.secondary">
              ¿No tenés una cuenta?{' '}
              <Link
                to="/signup"
                style={{
                  textDecoration: 'none',
                  color: themeColors.actionPrimary,
                  fontWeight: 600,
                }}
              >
                Registrate
              </Link>
            </Typography>
          </form>
        </CardContent>
      </Card>
    </Box>
  )
}

export default Login
