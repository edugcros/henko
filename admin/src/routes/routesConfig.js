// admin/src/routes/routesConfig.js

import pages from '@pages'

// ✅ Rutas públicas (login, recuperación, etc.)
export const publicRoutes = [
  { path: '/login', Component: pages.Login },
  { path: '/forgot-password', Component: pages.Forgotpassword },
  { path: '/signup', Component: pages.AdminRegister },
  // La pantalla de planes es pricing público: no llama a la API con datos
  // del comercio, así que un visitante sin cuenta tiene que poder verla.
  { path: '/subscripcion', Component: pages.SubscriptionPage },
  // Destino del enlace de verificación del alta. Es público porque la cuenta
  // todavía no está verificada y por lo tanto no hay sesión posible.
  { path: '/verify-email', Component: pages.VerifyEmailPage },
  // Pantalla de "permiso denegado" a la que redirige PrivateRoute cuando la
  // sesión existe pero le falta el rol. Antes no estaba registrada y caía en
  // el fallback (NotFound), así que un 403 se leía como "URL no existe".
  { path: '/403', Component: pages.Forbidden },
]
// ✅ Rutas públicas dinámicas (con parámetros como tokens)
//
// "Pública" acá significa alcanzable sin sesión, así que solo entran las que
// se autentican con el propio parámetro de la URL. La edición de producto
// estuvo en esta lista y no correspondía: se renderizaba fuera de
// PrivateRoute, y un visitante sin sesión veía la pantalla del panel vacía y
// sin sidebar en vez de que lo mandaran al login. Los datos nunca estuvieron
// expuestos — el backend exige authMiddleware + isAdmin — pero la pantalla sí.
export const publicDynamicRoutes = [
  { path: '/reset-password/:token', Component: pages.Resetpassword },
]

// 🔐 Rutas protegidas (requieren login pero no rol específico)
//
// Se renderizan bajo PrivateRoute sin allowedRoles (ver RouteRenderer.js) y
// fuera de MainLayout: son pantallas de sesión que no son parte del panel.
export const protectedRoutes = [
  // El checkout cobra y da de alta la suscripción del comercio ya
  // identificado, así que necesita sesión. El alta de un cliente nuevo pasa
  // antes por /signup: la pantalla de planes lo manda ahí cuando no hay
  // sesión, y recién después vuelve acá con el plan elegido.
  { path: '/checkout', Component: pages.CheckoutPage },
]

// 🔐 Rutas privadas del Admin (requieren autenticación y rol `admin`)
export const privateRoutes = [
  { path: '/admin/', Component: pages.Dashboard, allowedRoles: ['admin'] }, // Es la raíz relativa dentro de "/admin"
  {
    path: '/admin/ordenes',
    Component: pages.AdminOrdersPage,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/diseñoweb',
    Component: pages.ThemeCustomizer,
    allowedRoles: ['admin'],
  },
  {
    path: '/admin/promociones',
    Component: pages.PromotionalBlocksPage,
    allowedRoles: ['admin'],
  },
  {
    path: '/admin/redes-sociales',
    Component: pages.SocialPromotionPage,
    allowedRoles: ['admin'],
  },
  {
    path: '/admin/clientes',
    Component: pages.Customers,
    allowedRoles: ['admin'],
  },
  {
    path: '/admin/consultas',
    Component: pages.Enquiries,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/market-intelligence',
    Component: pages.MarketIntelligencePage,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/precios',
    Component: pages.PricingPage,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/bandeja-entrada-ia-comercial',
    Component: pages.AiCommercialInboxPage,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/agente-ia-config',
    Component: pages.AiAgentConfigPage,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/agente-ia-aprendizaje',
    Component: pages.AiLearningReviewPage,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/agente-ia-panel',
    Component: pages.AiAgentDashboardPage,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/agente-ia-conocimiento',
    Component: pages.AiKnowledgeBasePage,
    allowedRoles: ['admin'],
  },

  {
    path: '/admin/agente-ia-campanas',
    Component: pages.AiCampaignRulesPage,
    allowedRoles: ['admin'],
  },

  // 🩺 Diagnóstico (Bloque 8.4-8.9) — detección de problemas + recomendación
  {
    path: '/admin/diagnostico',
    Component: pages.AiInsightsPage,
    allowedRoles: ['admin'],
    meta: { new: true },
  },

  // 🚀 Onboarding
  {
    path: '/admin/onboarding',
    Component: pages.OnboardingWizard,
    allowedRoles: ['admin'],
  },

  // Reportes avanzados (plan Profesional)
  {
    path: '/admin/reportes',
    Component: pages.ReportsPage,
    allowedRoles: ['admin'],
  },

  // ⚙️ Configuración del comercio
  {
    path: '/admin/configuracion-comercio',
    Component: pages.StoreSettingsPage,
    allowedRoles: ['admin'],
  },

  // Quién administra la tienda (varios administradores, plan Profesional)
  {
    path: '/admin/equipo',
    Component: pages.TeamPage,
    allowedRoles: ['admin'],
  },

  // 💳 Pagos
  {
    path: '/admin/configuracion-pagos',
    Component: pages.PaymentConfigPage,
    allowedRoles: ['admin'],
  },

  // 📋 Gestión de suscripción
  {
    path: '/admin/mi-suscripcion',
    Component: pages.SubscriptionManagementPage,
    allowedRoles: ['admin'],
  },

  // 📊 Meta Pixel / Conversions API
  {
    path: '/admin/meta-pixel',
    Component: pages.MetaPixelConfigPage,
    allowedRoles: ['admin'],
    meta: { new: true },
  },

  // 🖼️ Editor IA de Imágenes
  {
    path: '/admin/editor-imagen-ia',
    Component: pages.ImageAiEditor,
    allowedRoles: ['admin'],
    meta: { new: true },
  },

  // 💰 Margen de plataforma — deliberadamente sin entrada en adminMenu.jsx.
  // El gate real es server-side (requirePlatformOwner, allowlist de email);
  // cualquier admin de cualquier comercio puede llegar por URL directa, pero
  // no tiene sentido mostrarle a todos un ítem de menú a un reporte
  // financiero cruzado que de todos modos le va a devolver 403.
  {
    path: '/admin/plataforma/margen',
    Component: pages.PlatformMarginPage,
    allowedRoles: ['admin'],
  },

  // 🔌 Gasto de IA de la plataforma — mismo criterio que el de margen: fuera
  // del menú, con el gate real en el servidor. Es la única forma de ver el
  // consumo contra el techo sin entrar a la base de datos.
  {
    path: '/admin/plataforma/gasto-ia',
    Component: pages.PlatformAiSpendPage,
    allowedRoles: ['admin'],
  },

  // 🏷️ Precios de los planes — mismo criterio que las dos de arriba. Es el
  // único lugar donde se define cuánto sale cada plan: lo que se pone acá es lo
  // que muestran la pantalla de planes y el checkout, y lo que se cobra.
  {
    path: '/admin/plataforma/precios',
    Component: pages.PlatformPlanPricesPage,
    allowedRoles: ['admin'],
  },

  // 💳 La cuenta de Mercado Pago que cobra las suscripciones.
  {
    path: '/admin/plataforma/cobro-suscripciones',
    Component: pages.SubscriptionAccountPage,
    allowedRoles: ['admin'],
  },

  // 📦 Catálogo
  {
    path: '/admin/AddProduct',
    Component: pages.AddProduct,
    allowedRoles: ['admin'],
  },
  // Pantalla de detalle: se llega desde Productlist, no desde el menú (ver
  // HIDDEN_ROUTES en utils/adminMenu.jsx).
  {
    path: '/admin/edit-product/:productId',
    Component: pages.EditProduct,
    allowedRoles: ['admin'],
  },
  {
    path: '/admin/productlist',
    Component: pages.Productlist,
    allowedRoles: ['admin'],
  },
  /*{
    path: '/admin/product-analysis',
    Component: pages.ProductAnalysisPage,
    allowedRoles: ['admin'],
    meta: { new: true },
  },*/

  // 💸 Cupones / Marketing
  {
    path: '/admin/crear-cupon',
    Component: pages.CouponsPage,
    allowedRoles: ['admin'],
  },
]

// 🧠 Conjuntos de rutas para validaciones automáticas
export const publicRoutesSet = new Set(publicRoutes.map(route => route.path))
export const publicDynamicRoutesSet = new Set(publicDynamicRoutes.map(route => route.path))
export const protectedRoutesSet = new Set(protectedRoutes.map(route => route.path))
export const privateRoutesSet = new Set(privateRoutes.map(route => route.path))

// 🔚 Fallback en rutas no encontradas
export const fallbackRoute = { path: '*', Component: pages.NotFound }
