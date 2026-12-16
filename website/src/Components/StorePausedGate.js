// Lo que ve quien entra a una tienda en pausa, en lugar del catálogo y del carrito.
//
// Solo tapa las pantallas de compra. Quien ya compró sigue entrando a sus pedidos, al
// contacto, a los textos legales y al arrepentimiento.

import React from 'react'
import PropTypes from 'prop-types'
import { Link, useLocation } from 'react-router-dom'
import { Box, Button, Stack, Typography } from '@mui/material'

import { useTenant } from '../contexts/TenantContext'
import { isTenantPreviewContext } from '../Utils/tenantDomain.js'

const SHOPPING_PATHS = ['/product', '/cart', '/checkout', '/wishlist', '/compare-product']

export const isShoppingPath = pathname =>
  pathname === '/' ||
  SHOPPING_PATHS.some(path => pathname === path || pathname.startsWith(`${path}/`))

const StorePausedGate = ({ children }) => {
  const { storePaused } = useTenant()
  const { pathname } = useLocation()

  // La vista previa es del comercio, que puede seguir armando su tienda.
  if (!storePaused || isTenantPreviewContext() || !isShoppingPath(pathname)) return children

  return (
    <Box component="section" sx={{ maxWidth: 560, mx: 'auto', px: 3, py: { xs: 10, md: 16 } }}>
      <Typography component="h1" variant="h4" sx={{ fontWeight: 800, mb: 2 }}>
        Esta tienda está en pausa
      </Typography>
      <Typography sx={{ mb: 4 }}>
        Por ahora no recibe pedidos. Si ya compraste, podés ver tu pedido o escribirle a la tienda.
      </Typography>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
        <Button component={Link} to="/orders" variant="contained">
          Ver mis pedidos
        </Button>
        <Button component={Link} to="/contact" variant="outlined">
          Contactar a la tienda
        </Button>
      </Stack>
    </Box>
  )
}

StorePausedGate.propTypes = {
  children: PropTypes.node,
}

export default StorePausedGate
