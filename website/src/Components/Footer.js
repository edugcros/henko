import React from 'react'
import { Link as RouterLink } from 'react-router-dom'
import {
  Box,
  Grid,
  Typography,
  TextField,
  Button,
  IconButton,
  Container,
  Stack,
  Divider,
  Link as MuiLink,
  alpha,
} from '@mui/material'
import { LinkedIn, Instagram, GitHub, YouTube } from '@mui/icons-material'
import newsletter from '@assets/images/newsletter.png'
import { useTenant } from '../contexts/TenantContext'
import { useSelector } from 'react-redux'
import { getThemeColors } from '@utils/themeRuntime'
import { buildAdminUrl, SUBSCRIPTION_PATH } from '@utils/adminUrl'
import { env } from '../config/env'

const getAssetUrl = asset => {
  if (!asset) return null
  if (typeof asset === 'string') return asset
  return asset.url || null
}

// Los links de redes sociales vienen del theme config del tenant y se
// renderizan crudos en href — sin este chequeo, un valor guardado como
// "javascript:..." se ejecutaría al click. El backend ya lo valida al
// guardar (themeConfigModel.js::isSafeThemeUrl), pero un valor guardado
// antes de ese fix seguiría sirviéndose acá. Mismo criterio que
// Home.js::heroConfig.
const isValidUrl = url => typeof url === 'string' && (url.startsWith('http') || url.startsWith('/'))

// Los valores de ejemplo con los que nace el diseño de cada tienda (themeConfigModel). No son
// de nadie: mostrarlos manda al comprador a un teléfono y un correo que no existen.
const PLACEHOLDER_CONTACT = ['+1 234 567 890', 'contacto@mitienda.com']

const realContact = value => (PLACEHOLDER_CONTACT.includes(value) ? '' : value || '')

const Footer = () => {
  const subscriptionUrl = React.useMemo(() => buildAdminUrl(SUBSCRIPTION_PATH), [])
  const { themeConfig } = useTenant()
  const themeState = useSelector(state => state.theme) || {}
  const activeConfig =
    themeState.previewMode && themeState.previewConfig
      ? themeState.previewConfig
      : themeState.config || themeConfig || {}
  const themeColors = getThemeColors(activeConfig)
  const footerLinkSx = {
    color: alpha(themeColors.footerText, 0.75),
    display: 'block',
    '&:hover': { color: themeColors.footerText },
  }
  const footer = activeConfig?.footer || {}
  const general = activeConfig?.general || {}
  const footerLogo = getAssetUrl(footer.logo)
  const social = footer.social || {}
  const footerColumns = Math.min(Math.max(Number(footer.columns ?? 4), 1), 6)
  const footerColumnSize = 12 / footerColumns
  const storeInfo = themeConfig?.storeInfo || {}
  // Quién vende: la ley pide mostrarlo antes de la compra. Se arma con lo que haya cargado.
  const sellerInfo =
    storeInfo.legalName || storeInfo.taxId
      ? [storeInfo.legalName, storeInfo.taxId && `CUIT ${storeInfo.taxId}`, storeInfo.address]
          .filter(Boolean)
          .join(', ')
      : ''
  const phone = realContact(footer.phone) || storeInfo.contactPhone
  const email = realContact(footer.email) || storeInfo.contactEmail

  return (
    <Box
      component="footer"
      sx={{
        // El pie tiene sus propios colores (footerBackground / footerText).
        // Antes se pintaba con el texto y el fondo de la página invertidos, así
        // que editar "Texto principal" cambiaba el fondo del pie. Si la tienda
        // todavía no los eligió, getThemeColors cae en esos mismos dos, y el
        // footer se ve igual que antes.
        bgcolor: themeColors.footerBackground,
        color: themeColors.footerText,
        mt: 6,
        fontSize: 14,
        lineHeight: 1.6,
      }}
    >
      {/* Newsletter compacto */}
      <Box
        sx={{
          py: 2,
          borderBottom: `1px solid ${alpha(themeColors.footerText, 0.08)}`,
        }}
      >
        <Container maxWidth="lg">
          {footer.showNewsletter !== false && (
            <Grid container spacing={2} alignItems="center">
              <Grid item xs={12} md={5}>
                <Stack direction="row" spacing={2} alignItems="center">
                  <Box
                    component="img"
                    src={newsletter}
                    alt="newsletter"
                    sx={{ width: 40, height: 40 }}
                  />
                  <Typography variant="subtitle1" fontWeight="600" sx={{ fontSize: 16 }}>
                    {footer.newsletterText || 'Suscribite a nuestro Newsletter'}
                  </Typography>
                </Stack>
              </Grid>

              <Grid item xs={12} md={7}>
                <Stack direction="row" spacing={1}>
                  <TextField
                    fullWidth
                    variant="outlined"
                    placeholder="Tu correo electrónico"
                    size="small"
                    sx={{
                      bgcolor: themeColors.footerText,
                      borderRadius: 1,
                      input: { color: themeColors.footerBackground },
                    }}
                  />
                  <Button
                    variant="contained"
                    sx={{
                      bgcolor: themeColors.actionPrimary,
                      color: themeColors.actionPrimaryText,
                      fontWeight: 600,
                      px: 2,
                      '&:hover': {
                        bgcolor: themeColors.actionPrimary,
                        filter: 'brightness(0.92)',
                      },
                    }}
                  >
                    Enviar
                  </Button>
                </Stack>
              </Grid>
            </Grid>
          )}
        </Container>
      </Box>

      {/* Botón de arrepentimiento: la Disposición 954/2025 pide que tenga ESE nombre y que se vea
          a simple vista. Ya multaron a comercios por ponerlo como un enlace más del pie: no
          achicarlo, no renombrarlo ni mezclarlo con los otros enlaces. */}
      <Box sx={{ pt: 3, textAlign: 'center' }}>
        <Button
          component={RouterLink}
          to="/arrepentimiento"
          variant="outlined"
          size="large"
          sx={{
            color: themeColors.footerText,
            borderColor: themeColors.footerText,
            borderWidth: 2,
            fontWeight: 700,
            '&:hover': {
              borderWidth: 2,
              borderColor: themeColors.footerText,
              bgcolor: alpha(themeColors.footerText, 0.12),
            },
          }}
        >
          Botón de arrepentimiento
        </Button>
      </Box>

      {/* Secciones principales */}
      <Box sx={{ py: 4 }}>
        <Container maxWidth="lg">
          <Grid container spacing={3}>
            {/* Contacto */}
            <Grid item xs={12} sm={6} md={footerColumnSize}>
              {footerLogo && (
                <Box
                  component="img"
                  src={footerLogo}
                  alt={general.storeName || 'Logo'}
                  sx={{
                    maxWidth: 140,
                    maxHeight: 56,
                    objectFit: 'contain',
                    mb: 1.5,
                  }}
                />
              )}
              <Typography variant="subtitle1" fontWeight="600" mb={1.5}>
                {general.storeName || 'Contacto'}
              </Typography>
              <Typography variant="body2" sx={{ color: alpha(themeColors.footerText, 0.7) }}>
                {footer.description || general.tagline || 'Tu tienda de confianza.'}
              </Typography>
              {phone && (
                <Typography
                  variant="body2"
                  sx={{ mt: 1, color: alpha(themeColors.footerText, 0.8) }}
                >
                  Tel:{' '}
                  <a href={`tel:${phone}`} style={{ color: themeColors.footerText }}>
                    {phone}
                  </a>
                </Typography>
              )}
              {email && (
                <Typography
                  variant="body2"
                  sx={{ mt: 0.5, color: alpha(themeColors.footerText, 0.8) }}
                >
                  Email:{' '}
                  <a href={`mailto:${email}`} style={{ color: themeColors.footerText }}>
                    {email}
                  </a>
                </Typography>
              )}

              <Stack direction="row" spacing={1.5} mt={2}>
                {[
                  { Icon: LinkedIn, url: social.linkedin },
                  { Icon: Instagram, url: social.instagram },
                  { Icon: GitHub, url: social.facebook },
                  { Icon: YouTube, url: social.youtube },
                ]
                  .filter(item => isValidUrl(item.url))
                  .map(({ Icon, url }, i) => (
                    <IconButton
                      key={i}
                      component="a"
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      color="inherit"
                      size="small"
                      sx={{
                        bgcolor: alpha(themeColors.footerText, 0.08),
                        '&:hover': {
                          bgcolor: alpha(themeColors.footerText, 0.15),
                          color: themeColors.footerText,
                        },
                      }}
                    >
                      <Icon fontSize="small" />
                    </IconButton>
                  ))}
              </Stack>
            </Grid>

            {/* Información */}
            <Grid item xs={12} sm={6} md={footerColumnSize}>
              <Typography variant="subtitle1" fontWeight="600" mb={1.5}>
                Información
              </Typography>
              <Stack spacing={0.5}>
                <MuiLink
                  component={RouterLink}
                  to="/privacy-policy"
                  underline="hover"
                  sx={footerLinkSx}
                >
                  Política de Privacidad
                </MuiLink>
                <MuiLink
                  component={RouterLink}
                  to="/refund-policy"
                  underline="hover"
                  sx={footerLinkSx}
                >
                  Cambios y Devoluciones
                </MuiLink>
                <MuiLink
                  component={RouterLink}
                  to="/shipping-policy"
                  underline="hover"
                  sx={footerLinkSx}
                >
                  Envíos
                </MuiLink>
                <MuiLink
                  component={RouterLink}
                  to="/terms-and-conditions"
                  underline="hover"
                  sx={footerLinkSx}
                >
                  Términos y Condiciones
                </MuiLink>
                {/* El nombre lo fija la Resolución 271/2020. */}
                <MuiLink
                  component={RouterLink}
                  to="/terms-and-conditions"
                  underline="hover"
                  sx={footerLinkSx}
                >
                  Contratos de adhesión - Ley N° 24.240 de Defensa del Consumidor
                </MuiLink>
              </Stack>
            </Grid>

            {/* Cuenta */}
            <Grid item xs={12} sm={6} md={footerColumnSize}>
              <Typography variant="subtitle1" fontWeight="600" mb={1.5}>
                Cuenta
              </Typography>
              <Stack spacing={0.5}>
                <MuiLink component={RouterLink} to="/contact" underline="hover" sx={footerLinkSx}>
                  Contacto
                </MuiLink>
                {/* El panel vive en otro dominio, así que va como href
                    absoluto: un RouterLink navegaría dentro del sitio, a una
                    ruta que su router no tiene. */}
                {subscriptionUrl && (
                  <MuiLink href={subscriptionUrl} underline="hover" sx={footerLinkSx}>
                    Planes y Precios
                  </MuiLink>
                )}
              </Stack>
            </Grid>

            {/* Enlaces rápidos */}
            <Grid item xs={12} sm={6} md={footerColumnSize}>
              <Typography variant="subtitle1" fontWeight="600" mb={1.5}>
                Enlaces Rápidos
              </Typography>
              <Stack spacing={0.5}>
                <MuiLink component={RouterLink} to="/product" underline="hover" sx={footerLinkSx}>
                  Todos los productos
                </MuiLink>
                <MuiLink component={RouterLink} to="/cart" underline="hover" sx={footerLinkSx}>
                  Mi carrito
                </MuiLink>
                <MuiLink component={RouterLink} to="/orders" underline="hover" sx={footerLinkSx}>
                  Mis pedidos
                </MuiLink>
              </Stack>
            </Grid>
          </Grid>
        </Container>
      </Box>

      {/* Línea inferior */}
      <Divider sx={{ bgcolor: alpha(themeColors.footerText, 0.08) }} />
      <Box sx={{ py: 1.5, textAlign: 'center', bgcolor: themeColors.footerBackground }}>
        {sellerInfo && (
          <Typography
            variant="caption"
            component="p"
            sx={{ color: alpha(themeColors.footerText, 0.75), px: 2 }}
          >
            {sellerInfo}
          </Typography>
        )}
        <Typography variant="caption" sx={{ color: alpha(themeColors.footerText, 0.6) }}>
          © {new Date().getFullYear()} — Powered by henkart
          {env.publicBaseDomain && (
            <>
              {' · '}
              <MuiLink
                href={`https://${env.publicBaseDomain}/denunciar?tienda=${encodeURIComponent(window.location.hostname)}`}
                target="_blank"
                rel="noopener"
                color="inherit"
              >
                Denunciar esta tienda
              </MuiLink>
            </>
          )}
        </Typography>
      </Box>
    </Box>
  )
}

export default Footer
