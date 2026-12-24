// 📁 admin/src/pages/StoreSettingsPage.jsx
//
// Datos del comercio: identidad, contacto y marca.
//
// Estos campos ya se cargaban en el wizard de alta y después no había forma
// de volver a tocarlos: el wizard es de una sola pasada y ninguna pantalla
// del panel escribía `PUT /tenants/me/settings`. El email de contacto es el
// que más duele de esa lista, porque es la dirección de respuesta de todos
// los mails transaccionales y el destino de los avisos de venta — un comercio
// que se equivocaba al darse de alta no tenía cómo corregirlo.
//
// El backend ya estaba entero (validación incluida); lo único que faltaba era
// esta pantalla.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Divider,
  Grid,
  Link,
  Paper,
  Snackbar,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import StorefrontIcon from '@mui/icons-material/Storefront'
import MailOutlineIcon from '@mui/icons-material/MailOutlined'
import GavelIcon from '@mui/icons-material/Gavel'
import PaletteIcon from '@mui/icons-material/Palette'
import TravelExploreIcon from '@mui/icons-material/TravelExplore'
import SaveIcon from '@mui/icons-material/Save'

import { fetchTenantSettings, saveTenantSettings } from '../features/tenant/tenantSlice'
import SendingDomainSection from '../components/emailDomain/SendingDomainSection'
import StoreDomainSection from '../components/domains/StoreDomainSection'

const BRAND = {
  ink: '#050b1f',
  blue: '#0b6bff',
  paper: '#f4f7ff',
  line: '#dfe6fb',
  muted: '#55618a',
}

const DISPLAY_FONT = 'Montserrat, Roboto, ui-sans-serif, system-ui, sans-serif'
const GRADIENT = 'linear-gradient(100deg, #0b6bff 0%, #5b3dff 58%, #8a2cff 100%)'

const PANEL_SX = { borderRadius: 4, borderColor: BRAND.line, boxShadow: 'none', bgcolor: '#fff' }

const clean = value => String(value ?? '').trim()

// Mismo criterio que el backend (tenantSettingsCtrl), para que la pantalla no
// acepte lo que la API va a rechazar.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Los textos legales de la tienda. El mismo tope que el backend (legalTexts.js).
export const POLICIES = [
  { key: 'terms', label: 'Términos y condiciones' },
  { key: 'privacy', label: 'Política de privacidad' },
  { key: 'returns', label: 'Cambios y devoluciones' },
  { key: 'shipping', label: 'Envíos' },
]

// En la cuenta de Henkart no son los textos de una tienda: son sus condiciones como proveedor del
// software, y se guardan aparte.
const PLATFORM_POLICIES = [
  { key: 'platformTerms', label: 'Condiciones para los comercios' },
  { key: 'platformPrivacy', label: 'Política de privacidad de Henkart' },
]

const POLICY_MAX_LENGTH = 20000

// El código de Google Search Console para verificar la tienda. Mismo criterio que el backend
// (parseGoogleSiteVerification): la etiqueta entera que da Google, o solo su valor.
const GOOGLE_CODE_RE = /^[A-Za-z0-9_-]{10,100}$/

export const looksLikeGoogleCode = value => {
  const text = clean(value)
  if (!text) return true

  if (text.startsWith('<')) {
    if (!/google-site-verification/i.test(text)) return false
    const content = text.match(/\bcontent\s*=\s*["']([^"']*)["']/i)
    return Boolean(content) && GOOGLE_CODE_RE.test(content[1].trim())
  }

  return GOOGLE_CODE_RE.test(text)
}

export const toForm = data => ({
  name: data?.name || '',
  description: data?.settings?.store?.description || '',
  contactEmail: data?.settings?.store?.contactEmail || '',
  contactPhone: data?.settings?.store?.contactPhone || '',
  address: data?.settings?.store?.address || '',
  logoUrl: data?.settings?.branding?.logoUrl || '',
  faviconUrl: data?.settings?.branding?.faviconUrl || '',
  legalName: data?.settings?.store?.legalName || '',
  taxId: data?.settings?.store?.taxId || '',
  googleSiteVerification: data?.settings?.seo?.googleSiteVerification || '',
  ...Object.fromEntries(
    [...POLICIES, ...PLATFORM_POLICIES].map(({ key }) => [
      key,
      data?.settings?.policies?.[key] || '',
    ]),
  ),
})

export const sameForm = (a, b) =>
  Boolean(a) && Boolean(b) && Object.keys(a).every(key => a[key] === b[key])

// El servidor no valida el formato de las direcciones del logo y del favicon: una escrita sin
// «https://» se guarda igual y después el logo no aparece en la tienda ni en los correos.
export const looksLikeUrl = value => /^https?:\/\//i.test(clean(value))

const SectionCard = ({ title, subtitle, icon, children }) => (
  <Paper component="section" variant="outlined" sx={{ ...PANEL_SX, p: { xs: 2.5, md: 3.5 } }}>
    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', mb: 0.5 }}>
      {icon}
      <Typography component="h2" sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: 20 }}>
        {title}
      </Typography>
    </Stack>
    {subtitle && (
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2.5 }}>
        {subtitle}
      </Typography>
    )}
    <Divider sx={{ mb: 2.5, borderColor: BRAND.line }} />
    {children}
  </Paper>
)

/**
 * Cómo le va a llegar el mail al comprador.
 *
 * Se muestra literal porque es la pregunta que genera más confusión: el
 * remitente es de la plataforma salvo que el dominio propio esté verificado
 * (SendGrid exige DNS para eso) — lo que el comercio siempre controla es el
 * nombre visible y el reply-to. Decirlo acá evita el ticket de "¿por qué no
 * sale desde mi dominio?".
 */
const EmailPreview = ({ fromName, fromAddress, replyTo }) => (
  <Paper
    variant="outlined"
    sx={{ p: 2, borderRadius: 3, borderColor: BRAND.line, bgcolor: BRAND.paper }}
  >
    <Typography
      variant="caption"
      sx={{ color: BRAND.muted, fontWeight: 700, letterSpacing: '0.06em' }}
    >
      ASÍ LO VE TU CLIENTE
    </Typography>

    <Stack spacing={0.5} sx={{ mt: 1 }}>
      <Typography variant="body2" color="text.primary">
        <strong>De:</strong> {fromName || 'Tu comercio'}
        {fromAddress ? <> &lt;{fromAddress}&gt;</> : null}
      </Typography>
      <Typography variant="body2" color="text.primary">
        <strong>Responder a:</strong>{' '}
        {replyTo || (
          <Typography component="span" variant="body2" color="text.secondary">
            sin definir — las respuestas se pierden
          </Typography>
        )}
      </Typography>
    </Stack>
  </Paper>
)

const LogoPreview = ({ url }) => {
  const [failed, setFailed] = useState(false)

  // Si la dirección cambia, se vuelve a intentar con la nueva.
  useEffect(() => setFailed(false), [url])

  if (!looksLikeUrl(url)) return null

  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        p: 1.5,
        border: `1px dashed ${BRAND.line}`,
        borderRadius: 3,
        minHeight: 64,
      }}
    >
      {failed ? (
        <Typography variant="body2" color="warning.main">
          No se pudo cargar la imagen: revisá la dirección.
        </Typography>
      ) : (
        <Box
          component="img"
          src={clean(url)}
          alt="Logo de la tienda"
          onError={() => setFailed(true)}
          sx={{ maxHeight: 48, maxWidth: '100%', objectFit: 'contain' }}
        />
      )}
    </Box>
  )
}

const StoreSettingsPage = () => {
  const dispatch = useDispatch()
  const { data, isLoading, isSaving, isError, message } = useSelector(state => state.tenant || {})

  const [form, setForm] = useState(null)
  // Lo último que se cargó del servidor: con esto se sabe si hay cambios sin guardar.
  const [baseline, setBaseline] = useState(null)
  const [emailIdentity, setEmailIdentity] = useState(null)
  const [snackbar, setSnackbar] = useState({
    open: false,
    severity: 'success',
    message: '',
  })

  const formRef = useRef(null)
  const baselineRef = useRef(null)
  const forceRehydrate = useRef(false)

  formRef.current = form
  baselineRef.current = baseline

  useEffect(() => {
    dispatch(fetchTenantSettings())
  }, [dispatch])

  // Se rehidrata el formulario cuando llega data nueva del servidor, salvo que haya algo escrito
  // sin guardar: las secciones de dominios vuelven a pedir la configuración al terminar, y eso
  // pisaba lo que el comercio estaba tipeando. Después de guardar sí se rehidrata, para mostrar
  // lo que el servidor devolvió.
  useEffect(() => {
    if (!data) return

    const next = toForm(data)
    const current = formRef.current
    const hasUnsavedChanges = current && !sameForm(current, baselineRef.current)

    if (!current || forceRehydrate.current || !hasUnsavedChanges) {
      forceRehydrate.current = false
      setForm(next)
      setBaseline(next)
    }
  }, [data])

  const setField = useCallback((key, value) => {
    // Si se vuelve a escribir después de guardar, ya no hay que pisar lo escrito con lo del servidor.
    forceRehydrate.current = false
    setForm(prev => ({ ...prev, [key]: value }))
  }, [])

  const isPlatform = Boolean(data?.isPlatform)
  const policies = isPlatform ? PLATFORM_POLICIES : POLICIES

  const isDirty = Boolean(form) && !sameForm(form, baseline)

  const emailError = useMemo(() => {
    const value = clean(form?.contactEmail)
    if (!value) return ''
    return EMAIL_RE.test(value) ? '' : 'Revisá el formato del correo'
  }, [form?.contactEmail])

  const googleError =
    !isPlatform && !looksLikeGoogleCode(form?.googleSiteVerification)
      ? 'Pegá la etiqueta que te da Google con el método «Etiqueta HTML».'
      : ''

  const canSave = useMemo(() => {
    return Boolean(clean(form?.name)) && !emailError && !googleError && !isSaving
  }, [form?.name, emailError, googleError, isSaving])

  const missingLegalData = [
    ['razón social', form?.legalName],
    ['CUIT', form?.taxId],
    ['dirección', form?.address],
    ['correo de contacto', form?.contactEmail],
  ]
    .filter(([, value]) => !clean(value))
    .map(([name]) => name)

  const handleSave = useCallback(async () => {
    if (!canSave) return

    try {
      forceRehydrate.current = true

      await dispatch(
        saveTenantSettings({
          name: clean(form.name),
          settings: {
            store: {
              description: clean(form.description),
              contactEmail: clean(form.contactEmail),
              contactPhone: clean(form.contactPhone),
              address: clean(form.address),
              legalName: clean(form.legalName),
              taxId: clean(form.taxId),
            },
            policies: Object.fromEntries(policies.map(({ key }) => [key, clean(form[key])])),
            branding: {
              logoUrl: clean(form.logoUrl),
              faviconUrl: clean(form.faviconUrl),
            },
            // Las páginas de Henkart no son de una tienda: no llevan el código de un comercio.
            ...(isPlatform
              ? {}
              : { seo: { googleSiteVerification: clean(form.googleSiteVerification) } }),
          },
        }),
      ).unwrap()

      setSnackbar({
        open: true,
        severity: 'success',
        message: isPlatform ? 'Datos guardados.' : 'Datos del comercio guardados.',
      })
    } catch (error) {
      forceRehydrate.current = false
      setSnackbar({
        open: true,
        severity: 'error',
        message: error || 'No se pudieron guardar los datos.',
      })
    }
  }, [canSave, dispatch, form, isPlatform, policies])

  if (isLoading && !form) {
    return (
      <Stack sx={{ alignItems: 'center', py: 6 }}>
        <CircularProgress />
      </Stack>
    )
  }

  if (isError && !form) {
    return (
      <Box sx={{ p: { xs: 2, md: 4 }, maxWidth: 900, mx: 'auto' }}>
        <Alert
          severity="error"
          variant="outlined"
          sx={{ borderRadius: 3 }}
          action={
            <Button color="inherit" size="small" onClick={() => dispatch(fetchTenantSettings())}>
              Reintentar
            </Button>
          }
        >
          {message || 'No se pudo cargar la configuración del comercio.'}
        </Alert>
      </Box>
    )
  }

  if (!form) return null

  return (
    <Box sx={{ p: { xs: 2, md: 4 }, maxWidth: 900, mx: 'auto' }}>
      <Box component="header" sx={{ mb: 4 }}>
        <Typography
          variant="overline"
          sx={{ color: BRAND.blue, fontWeight: 700, letterSpacing: '0.16em' }}
        >
          {isPlatform ? 'HENKART' : 'TU TIENDA'}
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
          {isPlatform ? 'Datos de Henkart' : 'Configuración del comercio'}
        </Typography>
        <Typography color="text.secondary" sx={{ mt: 0.5 }}>
          Los datos con los que {isPlatform ? 'Henkart' : 'tu tienda'} se presenta y por los que te
          contactan.
        </Typography>
      </Box>

      <Stack spacing={3}>
        <SectionCard
          title="Identidad"
          subtitle={
            isPlatform
              ? 'El nombre aparece como remitente de tus correos.'
              : 'El nombre aparece en la tienda y como remitente de tus correos.'
          }
          icon={<StorefrontIcon sx={{ color: BRAND.blue }} />}
        >
          <Grid container spacing={2.5}>
            <Grid size={{ xs: 12 }}>
              <TextField
                fullWidth
                required
                label={isPlatform ? 'Nombre' : 'Nombre del comercio'}
                value={form.name}
                onChange={e => setField('name', e.target.value)}
                error={!clean(form.name)}
                helperText={!clean(form.name) ? 'El nombre no puede quedar vacío' : ''}
              />
            </Grid>
            <Grid size={{ xs: 12 }}>
              <TextField
                fullWidth
                multiline
                minRows={2}
                label="Descripción"
                value={form.description}
                onChange={e => setField('description', e.target.value)}
                slotProps={{ htmlInput: { maxLength: 300 } }}
                helperText={`${form.description.length}/300`}
              />
            </Grid>
          </Grid>
        </SectionCard>

        <SectionCard
          title="Contacto y correo"
          subtitle={
            isPlatform
              ? 'El correo de contacto es la dirección a la que te escriben y te responden.'
              : 'El correo de contacto recibe los avisos de venta y es la dirección a la que responden tus clientes.'
          }
          icon={<MailOutlineIcon sx={{ color: BRAND.blue }} />}
        >
          <Grid container spacing={2.5}>
            <Grid size={{ xs: 12 }}>
              <TextField
                fullWidth
                type="email"
                label="Correo de contacto"
                value={form.contactEmail}
                onChange={e => setField('contactEmail', e.target.value)}
                error={Boolean(emailError)}
                helperText={
                  emailError ||
                  (isPlatform
                    ? 'A esta dirección llegan las respuestas a tus correos.'
                    : 'A esta dirección llegan los avisos de venta y las respuestas de tus clientes.')
                }
              />
            </Grid>

            <Grid size={{ xs: 12 }}>
              <EmailPreview
                fromName={clean(form.name)}
                fromAddress={emailIdentity?.effectiveFromAddress || ''}
                replyTo={clean(form.contactEmail)}
              />
            </Grid>

            <Grid size={{ xs: 12 }}>
              <Divider sx={{ mb: 2, borderColor: BRAND.line }} />
              <Typography component="h3" variant="subtitle2" sx={{ fontWeight: 700, mb: 1 }}>
                Enviar desde tu propio dominio
              </Typography>
              <SendingDomainSection onIdentityChange={setEmailIdentity} />
            </Grid>

            {/* Van juntos porque la gente los confunde, y separados porque son
                cosas distintas: uno es por dónde SALEN los correos, el otro es
                por dónde ENTRAN los clientes. Un comercio puede tener uno, el
                otro, o los dos. */}
            {!isPlatform && (
              <Grid size={{ xs: 12 }}>
                <Divider sx={{ mb: 2, borderColor: BRAND.line }} />
                <Typography component="h3" variant="subtitle2" sx={{ fontWeight: 700, mb: 1 }}>
                  La dirección de tu tienda
                </Typography>
                <StoreDomainSection />
              </Grid>
            )}

            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="Teléfono"
                value={form.contactPhone}
                onChange={e => setField('contactPhone', e.target.value)}
                slotProps={{ htmlInput: { maxLength: 30 } }}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="Dirección"
                value={form.address}
                onChange={e => setField('address', e.target.value)}
                slotProps={{ htmlInput: { maxLength: 200 } }}
              />
            </Grid>
          </Grid>
        </SectionCard>

        <SectionCard
          title="Marca"
          subtitle={`Logo y favicon${isPlatform ? '' : ' de la tienda'}. El logo también encabeza los correos.`}
          icon={<PaletteIcon sx={{ color: BRAND.blue }} />}
        >
          <Grid container spacing={2.5}>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="URL del logo"
                value={form.logoUrl}
                onChange={e => setField('logoUrl', e.target.value)}
                placeholder="https://..."
                helperText={
                  clean(form.logoUrl) && !looksLikeUrl(form.logoUrl)
                    ? 'Tiene que empezar con https:// para que se vea en la tienda y en los correos.'
                    : ''
                }
                slotProps={{ formHelperText: { sx: { color: 'warning.main' } } }}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="URL del favicon"
                value={form.faviconUrl}
                onChange={e => setField('faviconUrl', e.target.value)}
                placeholder="https://..."
                helperText={
                  clean(form.faviconUrl) && !looksLikeUrl(form.faviconUrl)
                    ? 'Tiene que empezar con https:// para que se vea en la pestaña del navegador.'
                    : ''
                }
                slotProps={{ formHelperText: { sx: { color: 'warning.main' } } }}
              />
            </Grid>
            {looksLikeUrl(form.logoUrl) && (
              <Grid size={{ xs: 12 }}>
                <LogoPreview url={form.logoUrl} />
              </Grid>
            )}
          </Grid>
        </SectionCard>

        {!isPlatform && (
          <SectionCard
            title="Google"
            subtitle="Tu tienda ya le muestra a Google todas sus páginas y productos. Para ver cuánta gente te encuentra y con qué búsquedas, verificala en Google Search Console."
            icon={<TravelExploreIcon sx={{ color: BRAND.blue }} />}
          >
            <Stack spacing={2}>
              <Box component="ol" sx={{ m: 0, pl: 2.5, color: 'text.secondary' }}>
                <Typography component="li" variant="body2">
                  Entrá a{' '}
                  <Link
                    href="https://search.google.com/search-console"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Google Search Console
                  </Link>{' '}
                  y agregá una propiedad de tipo «Prefijo de URL» con la dirección de tu tienda.
                </Typography>
                <Typography component="li" variant="body2">
                  Elegí el método «Etiqueta HTML», copiá la etiqueta y pegala acá abajo.
                </Typography>
                <Typography component="li" variant="body2">
                  Guardá los cambios y volvé a Search Console para tocar «Verificar».
                </Typography>
              </Box>
              <TextField
                fullWidth
                label="Etiqueta de verificación de Google"
                value={form.googleSiteVerification}
                onChange={e => setField('googleSiteVerification', e.target.value)}
                placeholder='<meta name="google-site-verification" content="..." />'
                error={Boolean(googleError)}
                helperText={
                  googleError ||
                  'Si Google no la encuentra enseguida, esperá unos minutos y volvé a probar.'
                }
              />
            </Stack>
          </SectionCard>
        )}

        <SectionCard
          title="Datos legales y políticas"
          subtitle={
            isPlatform
              ? 'Las condiciones de Henkart con los comercios que usan el software.'
              : 'La ley pide que tu tienda muestre quién vende y en qué condiciones.'
          }
          icon={<GavelIcon sx={{ color: BRAND.blue }} />}
        >
          <Grid container spacing={2.5}>
            {missingLegalData.length > 0 && (
              <Grid size={{ xs: 12 }}>
                <Alert severity="warning" variant="outlined" sx={{ borderRadius: 3 }}>
                  Te falta cargar: {missingLegalData.join(', ')}.
                </Alert>
              </Grid>
            )}
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="Razón social o titular"
                value={form.legalName}
                onChange={e => setField('legalName', e.target.value)}
                slotProps={{ htmlInput: { maxLength: 120 } }}
                helperText={`Tu nombre completo si ${isPlatform ? 'facturás' : 'vendés'} como persona.`}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="CUIT"
                value={form.taxId}
                onChange={e => setField('taxId', e.target.value)}
                slotProps={{ htmlInput: { maxLength: 20 } }}
              />
            </Grid>

            <Grid size={{ xs: 12 }}>
              {isPlatform ? (
                <Alert severity="warning" variant="outlined" sx={{ borderRadius: 3 }}>
                  Es un contrato: hacelo revisar por un abogado antes de guardarlo. Al guardar los
                  dos textos se publican en tu sitio, y todos los comercios tienen que aceptarlos:
                  los nuevos al crear la tienda y los actuales al entrar al panel. Si después los
                  cambiás, tienen que aceptarlos de nuevo.
                </Alert>
              ) : (
                <Typography variant="body2" color="text.secondary">
                  Los textos que dejes vacíos se muestran en tu tienda con un modelo armado con tus
                  datos. Para cambiarlo, usalo como base y editalo. El modelo es una ayuda: hacelo
                  revisar por un abogado.
                </Typography>
              )}
            </Grid>

            {policies.map(({ key, label }) => (
              <Grid key={key} size={{ xs: 12 }}>
                <TextField
                  fullWidth
                  multiline
                  minRows={2}
                  maxRows={14}
                  label={label}
                  value={form[key]}
                  onChange={e => setField(key, e.target.value)}
                  slotProps={{ htmlInput: { maxLength: POLICY_MAX_LENGTH } }}
                  helperText={
                    clean(form[key])
                      ? `${form[key].length}/${POLICY_MAX_LENGTH}`
                      : isPlatform
                        ? 'Vacío: todavía no se publica ni se pide.'
                        : 'Vacío: tu tienda muestra el texto modelo.'
                  }
                />
                {!clean(form[key]) && data?.policyDefaults?.[key] && (
                  <Button
                    size="small"
                    aria-label={`Usar el modelo de ${label}`}
                    onClick={() => setField(key, data.policyDefaults[key])}
                    sx={{ textTransform: 'none', fontWeight: 700, mt: 0.5 }}
                  >
                    Usar el modelo como base
                  </Button>
                )}
              </Grid>
            ))}
          </Grid>
        </SectionCard>

        <Paper
          variant="outlined"
          sx={{
            ...PANEL_SX,
            p: 2,
            position: 'sticky',
            bottom: 16,
            display: 'flex',
            flexDirection: { xs: 'column', sm: 'row' },
            alignItems: { sm: 'center' },
            justifyContent: 'space-between',
            gap: 1.5,
          }}
        >
          <Typography
            variant="body2"
            role="status"
            sx={{ color: isDirty ? '#9a5b00' : BRAND.muted, fontWeight: isDirty ? 700 : 400 }}
          >
            {isDirty ? 'Hay cambios sin guardar.' : 'Todo está guardado.'}
          </Typography>
          <Button
            variant="contained"
            size="large"
            startIcon={isSaving ? <CircularProgress size={18} color="inherit" /> : <SaveIcon />}
            onClick={handleSave}
            disabled={!canSave}
            sx={{
              borderRadius: 3,
              textTransform: 'none',
              fontWeight: 700,
              px: 4,
              background: canSave ? GRADIENT : undefined,
            }}
          >
            {isSaving ? 'Guardando...' : 'Guardar cambios'}
          </Button>
        </Paper>
      </Stack>

      <Snackbar
        open={snackbar.open}
        autoHideDuration={3000}
        onClose={() => setSnackbar(prev => ({ ...prev, open: false }))}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
      >
        <Alert
          severity={snackbar.severity}
          variant="filled"
          onClose={() => setSnackbar(prev => ({ ...prev, open: false }))}
        >
          {snackbar.message}
        </Alert>
      </Snackbar>
    </Box>
  )
}

export default StoreSettingsPage
