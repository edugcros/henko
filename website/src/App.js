// 📁 website/src/App.js

import React, { useEffect, lazy, Suspense } from 'react'
import { Routes, Route, useLocation, useNavigate } from 'react-router-dom'

import {
  publicRoutes,
  publicDynamicRoutes,
  authRoutes,
  protectedRoutes,
  privateRoutes,
  fallbackRoute,
} from './Route/routesConfig'

// El asistente se carga aparte del bundle principal y solo si el comercio lo
// activó. Importado de forma estática, sus ~1200 líneas y su docena de íconos
// de MUI viajaban en la primera carga de toda tienda, incluidas las que nunca
// encendieron el asistente. El bridge del carrito solo existe para atender
// las acciones del widget, así que sigue su misma suerte.
const AiChatWidget = lazy(() => import('@components/AiChatWidget'))
const AiCartActionBridge = lazy(() => import('@components/AiCartActionBridge'))

import { RouteRenderer } from '@components/RouteWrappers'
import PublicLayout from '@components/publicLayout'
import PrivateLayout from '@components/privateLayout'
import SpinnerCentered from '@components/SpinnerCentered/SpinnerCentered.jsx'
import ThemePreview from '@pages/ThemePreview'
import { useAuth } from '@hooks/useAuth'
import { useUserMetrics } from '@hooks/useUserMetrics'
import { useTenant } from './contexts/TenantContext'
import { trackMetaEvent } from '@utils/metaPixel'
import { getPreviewTenantDomain, isTenantPreviewContext } from './Utils/tenantDomain.js'

import './App.css'

const App = () => {
  const { isLoading: authLoading } = useAuth()
  const { aiAssistantEnabled, aiAssistant, storePaused } = useTenant()
  const location = useLocation()
  const navigate = useNavigate()
  const isThemePreviewRoute = location.pathname === '/theme-preview'
  const previewTenantDomain = getPreviewTenantDomain()
  const isPreviewContext = isTenantPreviewContext()

  // Los Link internos pueden descartar el query string al cambiar de ruta.
  // Reincorporarlo mantiene el tenant identificable también al copiar o
  // recargar /product, /cart y cualquier otra ruta del storefront.
  useEffect(() => {
    if (!previewTenantDomain || isThemePreviewRoute) return

    const params = new URLSearchParams(location.search)
    if (params.get('tenantDomain') === previewTenantDomain) return

    params.set('tenantDomain', previewTenantDomain)
    navigate(
      {
        pathname: location.pathname,
        search: `?${params.toString()}`,
        hash: location.hash,
      },
      { replace: true },
    )
  }, [
    location.pathname,
    location.search,
    location.hash,
    navigate,
    previewTenantDomain,
    isThemePreviewRoute,
  ])

  // Antes esto iba dentro de `if (!isThemePreviewRoute)`. Un hook dentro de un
  // condicional viola las reglas de hooks: al navegar entre /theme-preview y
  // cualquier otra ruta cambiaba la cantidad de hooks del componente y React
  // tira "Rendered fewer hooks than expected", que es un crash de render y
  // termina en el ErrorBoundary. Además era redundante: useUserMetrics ya
  // ignora /theme-preview por su propio DEFAULT_EXCLUDED_PATHS.
  useUserMetrics()

  useEffect(() => {
    trackMetaEvent('PageView')
  }, [location])

  if (authLoading && !isPreviewContext) {
    return <SpinnerCentered />
  }

  return (
    <Suspense fallback={<SpinnerCentered />}>
      <Routes>
        <Route path="/theme-preview" element={<ThemePreview />} />

        {/* RUTAS PÚBLICAS UNIVERSALES */}
        <Route element={<PublicLayout />}>
          {RouteRenderer({ routes: publicRoutes })}
          {RouteRenderer({ routes: publicDynamicRoutes })}

          {/* SOLO NO LOGUEADOS: login, signup, forgot, reset */}
          {RouteRenderer({ routes: authRoutes, isPublic: true })}
        </Route>

        {/* RUTAS PRIVADAS */}
        <Route element={<PrivateLayout />}>
          {protectedRoutes.length > 0 &&
            RouteRenderer({
              routes: protectedRoutes,
              isPrivate: true,
            })}

          {RouteRenderer({
            routes: privateRoutes,
            isPrivate: true,
          })}
        </Route>

        {/* FALLBACK ÚNICO */}
        {RouteRenderer({ routes: [fallbackRoute] })}
      </Routes>

      {aiAssistantEnabled && !storePaused && !isPreviewContext && (
        <>
          <AiChatWidget greeting={aiAssistant?.greeting} quickPrompts={aiAssistant?.quickPrompts} />
          <AiCartActionBridge />
        </>
      )}
    </Suspense>
  )
}

export default App
