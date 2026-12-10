import React, { useEffect, useMemo, useState } from 'react'
import { useFormik } from 'formik'
import { useDispatch, useSelector } from 'react-redux'
import { Link } from 'react-router-dom'
import * as yup from 'yup'
import {
  Box,
  Button,
  CircularProgress,
  Container,
  TextField,
  Typography,
  Paper,
  Stack,
  Grid,
  InputAdornment,
} from '@mui/material'
import { MarkEmailUnreadOutlined } from '@mui/icons-material'
import Meta from '@components/Meta'
import BreadCrumb from '@components/BreadCrumb'
import TurnstileWidget from '@components/TurnstileWidget'
import { ResendVerification } from '@components/VerifyEmail'
import { registerUser, clearState } from '@features/user/userSlice'
import { useTenant } from '../contexts/TenantContext'
import { getThemeColors } from '@utils/themeRuntime'
import { env } from '../config/env'

const validationSchema = yup.object({
  firstname: yup.string().required('El nombre es obligatorio'),
  lastname: yup.string().required('El apellido es obligatorio'),
  email: yup.string().email('Correo inválido').required('El correo es obligatorio'),
  mobile: yup.string().required('El número de celular es obligatorio'),
  password: yup.string().required('La contraseña es obligatoria'),
})

const Signup = () => {
  const dispatch = useDispatch()
  const { isError, message } = useSelector(state => state.user || {})
  const { themeConfig } = useTenant()
  const themeColors = useMemo(() => getThemeColors(themeConfig || {}), [themeConfig])
  const [turnstileToken, setTurnstileToken] = useState('')
  const [captchaError, setCaptchaError] = useState('')
  // A quién se le mandó el correo de activación. Con esto la pantalla deja de ser un
  // formulario y pasa a decir qué falta.
  const [registeredEmail, setRegisteredEmail] = useState('')

  useEffect(() => {
    dispatch(clearState())
  }, [dispatch])

  const formik = useFormik({
    initialValues: {
      firstname: '',
      lastname: '',
      email: '',
      mobile: '',
      password: '',
    },
    validationSchema,
    onSubmit: async (values, { resetForm }) => {
      try {
        await dispatch(registerUser({ ...values, turnstileToken })).unwrap()
        resetForm()
        setTurnstileToken('')
        dispatch(clearState())
        setRegisteredEmail(values.email.trim())
      } catch (error) {
        console.error('Error during registration:', error)
      }
    },
  })

  // Pendiente solo mientras el desafío TODAVÍA puede resolverse. Si falló, el
  // botón deja de estar bloqueado por él: quien mira la pantalla no puede hacer
  // nada para conseguir un token, y dejarlo deshabilitado sin explicación es
  // una pantalla muerta.
  const captchaPending = Boolean(env.turnstileSiteKey) && !turnstileToken && !captchaError

  // Si el reintento funciona, el aviso de fallo tiene que irse.
  const setCaptchaToken = React.useCallback(token => {
    setTurnstileToken(token)
    setCaptchaError('')
  }, [])

  const { handleSubmit, handleChange, handleBlur, values, errors, touched, setFieldValue } = formik

  if (registeredEmail) {
    return (
      <>
        <Meta title="Activá tu cuenta" />
        <Box
          sx={{
            minHeight: '100vh',
            background: themeColors.background,
            display: 'flex',
            alignItems: 'center',
            py: 4,
          }}
        >
          <Container maxWidth="sm">
            <Paper
              elevation={6}
              sx={{ p: 4, borderRadius: 3, backgroundColor: themeColors.surface }}
            >
              <Stack spacing={2.5} textAlign="center">
                <Box role="status">
                  <MarkEmailUnreadOutlined
                    sx={{ fontSize: 56, color: themeColors.actionPrimary, mb: 1 }}
                  />
                  <Typography variant="h5" component="h1" fontWeight="600" gutterBottom>
                    Revisá tu correo para activar tu cuenta
                  </Typography>
                  <Typography variant="body1" sx={{ overflowWrap: 'anywhere' }}>
                    Te enviamos un enlace a <strong>{registeredEmail}</strong>. Abrilo para activar
                    tu cuenta: hasta entonces no vas a poder iniciar sesión.
                  </Typography>
                </Box>

                <Typography variant="body2" color="text.secondary">
                  El enlace vence en 24 horas. Si no lo encontrás, fijate en la carpeta de correo no
                  deseado.
                </Typography>

                <ResendVerification email={registeredEmail} />

                <Link
                  to="/login"
                  style={{ textDecoration: 'none', color: themeColors.actionPrimary }}
                >
                  Ya la activé, iniciar sesión
                </Link>
              </Stack>
            </Paper>
          </Container>
        </Box>
      </>
    )
  }

  return (
    <>
      <Meta title="Registro" />
      <BreadCrumb title="Sign Up" />
      <Box
        sx={{
          minHeight: '100vh',
          background: themeColors.background,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          py: 4,
        }}
      >
        <Container maxWidth="sm">
          <Paper
            elevation={6}
            sx={{
              p: 4,
              borderRadius: 3,
              backgroundColor: themeColors.surface,
            }}
          >
            <Typography variant="h5" align="center" fontWeight="600" gutterBottom>
              Crear cuenta
            </Typography>
            <Typography variant="body2" align="center" color="text.secondary" sx={{ mb: 3 }}>
              Registrate para acceder a tu cuenta
            </Typography>

            <form onSubmit={handleSubmit} noValidate>
              <Stack spacing={2}>
                {/* Nombre, Apellido y Celular en una fila en md+ */}
                <Grid container spacing={2}>
                  <Grid item xs={12} md={4}>
                    <TextField
                      fullWidth
                      id="firstname"
                      name="firstname"
                      label="Nombre"
                      value={values.firstname}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      error={touched.firstname && Boolean(errors.firstname)}
                      helperText={touched.firstname && errors.firstname}
                      variant="outlined"
                    />
                  </Grid>
                  <Grid item xs={12} md={4}>
                    <TextField
                      fullWidth
                      id="lastname"
                      name="lastname"
                      label="Apellido"
                      value={values.lastname}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      error={touched.lastname && Boolean(errors.lastname)}
                      helperText={touched.lastname && errors.lastname}
                      variant="outlined"
                    />
                  </Grid>
                  <Grid item xs={12} md={4}>
                    <TextField
                      fullWidth
                      id="mobile"
                      name="mobile"
                      label="Celular"
                      // Mostramos ayuda clara para el formato argentino
                      placeholder="3585132769"
                      value={values.mobile}
                      onChange={e => {
                        // Limpieza en tiempo real: solo números y quitar el '0' o '15' inicial si lo pegan
                        const val = e.target.value.replace(/\D/g, '')
                        const cleanedVal = val.startsWith('0') ? val.substring(1) : val
                        // Actualizamos Formik manualmente para asegurar la limpieza
                        setFieldValue('mobile', cleanedVal)
                      }}
                      onBlur={handleBlur}
                      error={touched.mobile && Boolean(errors.mobile)}
                      helperText={
                        (touched.mobile && errors.mobile) || 'Sin 0 y sin 15. Ej: 3585132769'
                      }
                      variant="outlined"
                      InputProps={{
                        startAdornment: (
                          <InputAdornment position="start">
                            <Typography color="text.secondary" variant="body2">
                              +54 9
                            </Typography>
                          </InputAdornment>
                        ),
                      }}
                    />
                  </Grid>
                </Grid>

                {/* Email */}
                <TextField
                  fullWidth
                  id="email"
                  name="email"
                  label="Correo electrónico"
                  value={values.email}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={touched.email && Boolean(errors.email)}
                  helperText={touched.email && errors.email}
                  variant="outlined"
                />

                {/* Contraseña */}
                <TextField
                  fullWidth
                  id="password"
                  name="password"
                  label="Contraseña"
                  type="password"
                  value={values.password}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={touched.password && Boolean(errors.password)}
                  helperText={touched.password && errors.password}
                  variant="outlined"
                />

                {env.turnstileSiteKey && (
                  <Box display="flex" justifyContent="center">
                    <TurnstileWidget
                      siteKey={env.turnstileSiteKey}
                      onVerify={setCaptchaToken}
                      onExpire={() => setTurnstileToken('')}
                      onError={setCaptchaError}
                    />
                  </Box>
                )}

                {captchaError && (
                  <Typography variant="body2" color="warning.main" align="center">
                    No pudimos verificar que no seas un robot. Podés intentar registrarte igual; si
                    no funciona, recargá la página o probá desde otra red.
                  </Typography>
                )}

                {/* Mensaje de error */}
                {isError && (
                  <Typography variant="body2" color="error" align="center">
                    {message || 'Error al registrarse'}
                  </Typography>
                )}
                {/* Botón de envío */}
                <Button
                  type="submit"
                  fullWidth
                  variant="contained"
                  disabled={captchaPending}
                  sx={{
                    backgroundColor: themeColors.actionPrimary,
                    color: themeColors.actionPrimaryText,
                    fontWeight: 600,
                    '&:hover': {
                      backgroundColor: themeColors.actionPrimary,
                      filter: 'brightness(0.92)',
                    },
                    py: 1.2,
                    borderRadius: 2,
                  }}
                >
                  {formik.isSubmitting ? (
                    <CircularProgress size={24} sx={{ color: themeColors.actionPrimaryText }} />
                  ) : (
                    'Registrarse'
                  )}
                </Button>

                {/* Link a login */}
                <Typography variant="body2" align="center" color="text.secondary">
                  ¿Ya tenés cuenta?{' '}
                  <Link
                    to="/login"
                    style={{
                      textDecoration: 'none',
                      color: themeColors.actionPrimary,
                    }}
                  >
                    Iniciar sesión
                  </Link>
                </Typography>
              </Stack>
            </form>
          </Paper>
        </Container>
      </Box>
    </>
  )
}

export default Signup
