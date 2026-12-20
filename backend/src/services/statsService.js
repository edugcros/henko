// 📁 src/services/statsService.js

import Order, { ORDER_STATUS, PAYMENT_STATUS } from '../models/orderModel.js'
import Product from '../models/productModel.js'
import User from '../models/userModel.js'
import Cart from '../models/cartModel.js'
import UserMetricEvent, { USER_METRIC_EVENTS } from '../models/userMetricEventModel.js'
import { Money } from '../utils/money.js'
import mongoose from 'mongoose'
import { env } from '../../config/env.js'
import {
  getCartRecoveryRevenue,
  getAiInfluencedSalesStats,
  getTotalGeneratedValue,
} from './aiAgent/aiAgentRevenueInsightsService.js'

const PAID_PAYMENT_STATUSES = [PAYMENT_STATUS.APPROVED]
const ACTIVE_ORDER_STATUSES = [
  ORDER_STATUS.PROCESSING,
  ORDER_STATUS.SHIPPED,
  ORDER_STATUS.DELIVERED,
]

// Una línea de pedido, con los nombres de campo viejos y los de ahora: los pedidos de antes
// de `product`/`count`/`subtotalCents` usaban `productId`/`quantity`/`subtotal`. La usan el
// Dashboard y los reportes avanzados, para que los dos cuenten igual.
const NORMALIZED_ORDER_LINE = {
  normalizedProductId: {
    $ifNull: ['$products.product', '$products.productId'],
  },
  normalizedTitle: {
    $ifNull: [
      '$products.titleSnapshot',
      { $ifNull: ['$products.title', { $ifNull: ['$products.name', 'Producto'] }] },
    ],
  },
  normalizedSku: {
    $ifNull: [
      '$products.skuSnapshot',
      { $ifNull: ['$products.sku', { $ifNull: ['$products.variantSku', null] }] },
    ],
  },
  normalizedQuantity: {
    $ifNull: ['$products.count', { $ifNull: ['$products.quantity', 1] }],
  },
  normalizedRevenueCents: {
    $ifNull: [
      '$products.subtotalCents',
      {
        $round: [
          {
            $multiply: [
              {
                $ifNull: [
                  '$products.subtotal',
                  {
                    $multiply: [
                      { $ifNull: ['$products.price', 0] },
                      { $ifNull: ['$products.quantity', 1] },
                    ],
                  },
                ],
              },
              100,
            ],
          },
          0,
        ],
      },
    ],
  },
}

const metricsConfig = {
  topProductsLimit: 10,
  topPagesLimit: 10,
  topSearchesLimit: 10,
  trafficSourcesLimit: 10,
  lowStockThreshold: 5,
  internalPeriodDays: 30,
  abandonedCartMinutes: 60,
  latestAbandonedCartsLimit: 10,
  abandonedCartProductPreviewLimit: 3,
  realtimeWindowMinutes: 5,
  ...(env?.metrics || {}),
}

// ============================================================================
// 1. MÉTRICAS PRINCIPALES DEL DASHBOARD (KPIs)
// ============================================================================

/**
 * Obtiene estadísticas agregadas para el dashboard admin
 * Incluye: ventas, órdenes, usuarios, productos, stock bajo
 */
export const getDashboardStats = async (tenantId, timeframe = '30d') => {
  const dateRange = getDateRange(timeframe)

  // Ejecutar consultas en paralelo para optimizar performance
  const [
    salesStats,
    orderStats,
    userStats,
    productStats,
    lowStockProducts,
    abandonedCartStats,
    activeCartStats,
    cartDailyStats,
    topProducts,
    topVisitedProducts,
    topClickedProducts,
    userBehaviorStats,
    realtimeStats,
    paymentStats,
    cartRecoveryRevenue,
    aiInfluencedSales,
    totalGeneratedValueStats,
  ] = await Promise.all([
    getSalesStats(tenantId, dateRange),
    getOrderStats(tenantId, dateRange),
    getUserStats(tenantId, dateRange),
    getProductStats(tenantId),
    getLowStockProducts(tenantId),
    getAbandonedCartStats(tenantId, dateRange),
    getActiveCartStats(tenantId, dateRange),
    getCartDailyStats(tenantId, dateRange),
    getTopSellingProducts(tenantId, dateRange, metricsConfig.topProductsLimit),
    getTopVisitedProducts(tenantId, dateRange, metricsConfig.topProductsLimit),
    getTopClickedProducts(tenantId, dateRange, metricsConfig.topProductsLimit),
    getUserBehaviorStats(tenantId, dateRange),
    getRealtimeStats(tenantId),
    getPaymentStats(tenantId, dateRange),
    getCartRecoveryRevenue(tenantId, dateRange.start),
    getAiInfluencedSalesStats(tenantId, dateRange.start),
    getTotalGeneratedValue(tenantId, dateRange.start),
  ])

  const conversionRate = calculateRate(orderStats.paidOrders, userBehaviorStats.sessions)
  const dailyWithCarts = mergeDailyMetrics(
    salesStats.dailyBreakdown,
    orderStats.dailyBreakdown,
    userBehaviorStats.dailyActivity,
    cartDailyStats,
  )
  const funnel = buildInternalFunnel({
    userBehaviorStats,
    paidOrders: orderStats.paidOrders,
    abandonedCarts: abandonedCartStats.count,
  })

  return {
    summary: {
      revenue: salesStats.totalRevenue,
      revenueGrowth: salesStats.growth,
      orders: orderStats.totalOrders,
      ordersGrowth: orderStats.growth,
      averageOrderValue: orderStats.averageOrderValue,
      paidOrders: orderStats.paidOrders,
      pendingOrders: orderStats.pendingOrders,
      customers: userStats.totalCustomers,
      newCustomers: userStats.newCustomers,
      users: userStats.totalCustomers,
      sessions: userBehaviorStats.sessions,
      pageViews: userBehaviorStats.pageViews,
      productViews: userBehaviorStats.productViews,
      searches: userBehaviorStats.searches,
      logins: userBehaviorStats.logins,
      productImpressions: userBehaviorStats.productImpressions,
      productClicks: userBehaviorStats.productClicks,
      addToCart: userBehaviorStats.addToCart,
      removeFromCart: userBehaviorStats.removeFromCart,
      checkoutStarts: userBehaviorStats.checkoutStarts,
      paymentAttempts: paymentStats.attempts,
      paymentApproved: paymentStats.approved,
      paymentRejected: paymentStats.rejected,
      purchaseEvents: userBehaviorStats.purchases,
      authenticatedSessions: userBehaviorStats.authenticatedSessions,
      anonymousSessions: userBehaviorStats.anonymousSessions,
      conversions: orderStats.paidOrders,
      products: productStats.totalProducts,
      activeProducts: productStats.activeProducts,
      activeCarts: activeCartStats.count,
      activeCartValue: activeCartStats.value,
      activeCartItems: activeCartStats.items,
      abandonedCarts: abandonedCartStats.count,
      abandonedCartValue: abandonedCartStats.value,
      abandonedCartItems: abandonedCartStats.items,
      // Ingreso por campaña (ya calculado por fuente en traffic.sources,
      // Bloque 2 — acá solo el rollup excluyendo tráfico directo), recuperado
      // por WhatsApp (Bloque 3) e influenciado por IA (Bloque 4). Los tres
      // salen de UserMetricEvent, no de Order como el resto de este bloque —
      // ver la nota en `definitions.revenueSources` sobre por qué pueden no
      // sumar exacto contra `revenue` en un comercio con cancelaciones.
      metaRevenue: (userBehaviorStats.sources || [])
        .filter(source => source.channel !== 'direct')
        .reduce((sum, source) => sum + (source.revenue || 0), 0),
      // OJO CON LAS UNIDADES: estas tres cifras vienen de dos lugares que
      // guardan la plata distinto, y la conversión estaba puesta en el lugar
      // equivocado.
      //
      //   - La recuperación de carritos suma cartSnapshot.subtotalCents, que
      //     son CENTAVOS: se convierte, y el nombre del campo lo dice.
      //   - aiInfluencedRevenue y totalGeneratedValue suman UserMetricEvent.value,
      //     que se escribe ya en PESOS (commerceEventService hace el
      //     Money.toDecimal al registrar la compra). Convertirlos de nuevo los
      //     dividía por cien: una venta de $150.000 influenciada por IA se
      //     mostraba como $1.500, y el "Valor total generado por Henkart" —la
      //     tarjeta grande del panel— con el mismo error.
      //
      // Hoy los tres dan 0 en producción, así que el error no se ve. Se veía el
      // día que entrara la primera venta con campaña o con IA.
      recoveredRevenue: Money.toDecimal(cartRecoveryRevenue.recoveredRevenueCents || 0),
      aiInfluencedRevenue: aiInfluencedSales.aiInfluencedRevenue || 0,
      // No es metaRevenue + recoveredRevenue + aiInfluencedRevenue — esas tres
      // pueden solaparse (una orden puede cumplir más de una condición a la
      // vez). Este número cuenta cada orden una sola vez, ver
      // aiAgentRevenueInsightsService.js::getTotalGeneratedValue.
      totalGeneratedValue: totalGeneratedValueStats.totalGeneratedValue || 0,
      conversionRate,
      productClickThroughRate: calculateRate(
        userBehaviorStats.productClicks,
        userBehaviorStats.productImpressions,
      ),
      productViewRate: calculateRate(
        userBehaviorStats.productViewSessions,
        userBehaviorStats.sessions,
      ),
      addToCartRate: calculateRate(userBehaviorStats.addToCartSessions, userBehaviorStats.sessions),
      checkoutStartRate: calculateRate(
        userBehaviorStats.checkoutStartSessions,
        userBehaviorStats.sessions,
      ),
      paymentApprovalRate: paymentStats.approvalRate,
    },
    lowStock: lowStockProducts,
    activeCarts: activeCartStats,
    abandonedCarts: abandonedCartStats,
    topProducts,
    topVisitedProducts,
    topClickedProducts,
    userBehavior: userBehaviorStats,
    orderStatusBreakdown: orderStats.statusBreakdown,
    paymentStatusBreakdown: orderStats.paymentStatusBreakdown,
    trends: {
      dailyWithCarts,
      daily: userBehaviorStats.dailyActivity,
      dailyRevenue: salesStats.dailyBreakdown,
      dailyOrders: orderStats.dailyBreakdown,
      cartDaily: cartDailyStats,
    },
    traffic: {
      sources: userBehaviorStats.sources,
    },
    ecommerce: {
      funnel,
      payment: paymentStats,
      carts: {
        active: activeCartStats,
        abandoned: abandonedCartStats,
      },
      topVisitedProducts,
      topClickedProducts,
      topSellingProducts: topProducts,
    },
    definitions: {
      activeCart: activeCartStats.definition,
      abandonedCart: abandonedCartStats.definition,
      conversionRate: {
        source: 'orders + storefront sessions',
        formula: 'paidOrders / sessions * 100',
        paidOrderPaymentStatuses: PAID_PAYMENT_STATUSES,
        paidOrderStatuses: ACTIVE_ORDER_STATUSES,
      },
      realtime: realtimeStats.definition,
      revenueSources: {
        revenue: 'Order (paymentStatus/orderStatus aprobados, excluye canceladas/reembolsadas)',
        metaRevenueAndRecoveredAndAiInfluenced:
          'UserMetricEvent PURCHASE (source:system), registrado al aprobar el pago — no se actualiza si la orden se cancela o reembolsa después, así que puede no sumar exacto contra `revenue` en comercios con cancelaciones frecuentes.',
        totalGeneratedValue:
          'Suma de UserMetricEvent PURCHASE con atribución de campaña, influencia de IA, o recuperación de carrito — cada orden cuenta una sola vez aunque cumpla más de una condición (evita doble conteo cuando se solapan).',
      },
    },
    realtime: realtimeStats,
  }
}

// ============================================================================
// 2. ANÁLISIS DE VENTAS
// ============================================================================

const getSalesStats = async (tenantId, dateRange) => {
  const matchStage = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    paymentStatus: { $in: PAID_PAYMENT_STATUSES },
    orderStatus: { $in: ACTIVE_ORDER_STATUSES },
    isDeleted: false,
    createdAt: { $gte: dateRange.start, $lte: dateRange.end },
  }

  const [currentPeriod, previousPeriod] = await Promise.all([
    // Período actual
    Order.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: null,
          totalRevenue: {
            $sum: {
              $subtract: [
                { $ifNull: ['$paymentIntent.amountCents', 0] },
                { $ifNull: ['$paymentIntent.refundedAmountCents', 0] },
              ],
            },
          },
          count: { $sum: 1 },
          daily: {
            $push: {
              date: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
              amount: {
                $subtract: [
                  { $ifNull: ['$paymentIntent.amountCents', 0] },
                  { $ifNull: ['$paymentIntent.refundedAmountCents', 0] },
                ],
              },
            },
          },
        },
      },
    ]),

    // Período anterior (para calcular growth)
    Order.aggregate([
      {
        $match: {
          ...matchStage,
          createdAt: {
            $gte: new Date(dateRange.start.getTime() - (dateRange.end - dateRange.start)),
            // $lt, no $lte: el período actual arranca en dateRange.start con
            // $gte, así que una orden en ese instante exacto se contaba en los
            // dos y el crecimiento se comparaba contra sí mismo. El de órdenes
            // ya estaba bien; este quedó distinto.
            $lt: dateRange.start,
          },
        },
      },
      {
        $group: {
          _id: null,
          totalRevenue: {
            $sum: {
              $subtract: [
                { $ifNull: ['$paymentIntent.amountCents', 0] },
                { $ifNull: ['$paymentIntent.refundedAmountCents', 0] },
              ],
            },
          },
        },
      },
    ]),
  ])

  const current = currentPeriod[0] || { totalRevenue: 0, count: 0, daily: [] }
  const previous = previousPeriod[0] || { totalRevenue: 0 }

  // Calcular crecimiento porcentual
  const growth =
    previous.totalRevenue > 0
      ? (((current.totalRevenue - previous.totalRevenue) / previous.totalRevenue) * 100).toFixed(2)
      : 0

  // Agregar días sin ventas para gráfico completo
  const dailyBreakdown = fillMissingDays(
    aggregateByDate(current.daily || []),
    dateRange.start,
    dateRange.end,
  ).map(day => ({
    ...day,
    revenue: Money.toDecimal(day.revenue),
  }))

  return {
    totalRevenue: Money.toDecimal(current.totalRevenue),
    count: current.count,
    growth: parseFloat(growth),
    dailyBreakdown,
  }
}

// ============================================================================
// 3. ANÁLISIS DE ÓRDENES
// ============================================================================

const getOrderStats = async (tenantId, dateRange) => {
  const matchStage = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    isDeleted: false,
    createdAt: { $gte: dateRange.start, $lte: dateRange.end },
  }

  const previousRangeMs = dateRange.end.getTime() - dateRange.start.getTime()

  const [stats, previousStats] = await Promise.all([
    Order.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          // FIX: se agrega la condición de orderStatus. getSalesStats filtra
          // por paymentStatus Y orderStatus; acá solo se filtraba por el
          // primero, así que una orden aprobada pero cancelada contaba como
          // pagada aunque su monto no entraba en revenue. El AOV salía de
          // dividir dos universos distintos (78.5 × 4 = 314 contra revenue 302).
          paidOrders: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $in: ['$paymentStatus', PAID_PAYMENT_STATUSES] },
                    { $in: ['$orderStatus', ACTIVE_ORDER_STATUSES] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          pendingOrders: {
            $sum: {
              $cond: [{ $eq: ['$paymentStatus', PAYMENT_STATUS.PENDING] }, 1, 0],
            },
          },
          // Misma condición que paidOrders: el numerador y el denominador del
          // AOV tienen que cubrir exactamente las mismas órdenes.
          paidAmount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $in: ['$paymentStatus', PAID_PAYMENT_STATUSES] },
                    { $in: ['$orderStatus', ACTIVE_ORDER_STATUSES] },
                  ],
                },
                {
                  $subtract: [
                    { $ifNull: ['$paymentIntent.amountCents', 0] },
                    { $ifNull: ['$paymentIntent.refundedAmountCents', 0] },
                  ],
                },
                0,
              ],
            },
          },
          totalAmount: { $sum: { $ifNull: ['$paymentIntent.amountCents', 0] } },
          daily: {
            $push: {
              date: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
              count: 1,
            },
          },
          statusBreakdown: { $push: '$orderStatus' },
          paymentStatusBreakdown: { $push: '$paymentStatus' },
        },
      },
    ]),

    Order.aggregate([
      {
        $match: {
          ...matchStage,
          createdAt: {
            $gte: new Date(dateRange.start.getTime() - previousRangeMs),
            $lt: dateRange.start,
          },
        },
      },
      { $group: { _id: null, totalOrders: { $sum: 1 } } },
    ]),
  ])

  const current = stats[0] || {
    totalOrders: 0,
    paidOrders: 0,
    pendingOrders: 0,
    paidAmount: 0,
    totalAmount: 0,
    daily: [],
    statusBreakdown: [],
    paymentStatusBreakdown: [],
  }
  const previous = previousStats[0] || { totalOrders: 0 }

  const growth =
    previous.totalOrders > 0
      ? (((current.totalOrders - previous.totalOrders) / previous.totalOrders) * 100).toFixed(2)
      : 0

  // AOV real: revenue pagado / órdenes pagadas.
  const paidOrders = current.paidOrders || 0
  const aov = paidOrders > 0 ? Money.toDecimal(current.paidAmount || 0) / paidOrders : 0

  const statusCounts = (current.statusBreakdown || []).reduce((acc, status) => {
    acc[status || 'unknown'] = (acc[status || 'unknown'] || 0) + 1
    return acc
  }, {})

  const paymentStatusCounts = (current.paymentStatusBreakdown || []).reduce((acc, status) => {
    acc[status || 'unknown'] = (acc[status || 'unknown'] || 0) + 1
    return acc
  }, {})

  return {
    totalOrders: current.totalOrders || 0,
    paidOrders,
    pendingOrders: current.pendingOrders || 0,
    averageOrderValue: parseFloat(aov.toFixed(2)),
    growth: parseFloat(growth),
    statusBreakdown: statusCounts,
    paymentStatusBreakdown: paymentStatusCounts,
    dailyBreakdown: fillMissingDays(
      aggregateByDate(current.daily || [], 'count'),
      dateRange.start,
      dateRange.end,
    ),
  }
}

// ============================================================================
// 4. ANÁLISIS DE USUARIOS/CLIENTES
// ============================================================================

const getUserStats = async (tenantId, dateRange) => {
  const [totalCustomers, newCustomers] = await Promise.all([
    // Total de clientes del tenant
    User.countDocuments({
      tenantId: new mongoose.Types.ObjectId(tenantId),
      role: 'user',
    }),

    // Nuevos clientes en el período
    User.countDocuments({
      tenantId: new mongoose.Types.ObjectId(tenantId),
      role: 'user',
      createdAt: { $gte: dateRange.start, $lte: dateRange.end },
    }),
  ])

  return {
    totalCustomers,
    newCustomers,
  }
}

// ============================================================================
// 5. ANÁLISIS DE PRODUCTOS
// ============================================================================

const buildEffectiveStockExpression = () => ({
  $cond: [
    { $gt: [{ $size: { $ifNull: ['$variants', []] } }, 0] },
    {
      $sum: {
        $map: {
          input: {
            $filter: {
              input: { $ifNull: ['$variants', []] },
              as: 'variant',
              cond: { $ne: ['$$variant.isActive', false] },
            },
          },
          as: 'variant',
          in: { $ifNull: ['$$variant.stock', 0] },
        },
      },
    },
    { $ifNull: ['$stock', 0] },
  ],
})

const buildInventoryValueExpression = () => ({
  $cond: [
    { $gt: [{ $size: { $ifNull: ['$variants', []] } }, 0] },
    {
      $sum: {
        $map: {
          input: {
            $filter: {
              input: { $ifNull: ['$variants', []] },
              as: 'variant',
              cond: { $ne: ['$$variant.isActive', false] },
            },
          },
          as: 'variant',
          in: {
            $multiply: [
              { $ifNull: ['$$variant.price', { $ifNull: ['$price', 0] }] },
              { $ifNull: ['$$variant.stock', 0] },
            ],
          },
        },
      },
    },
    {
      $multiply: [{ $ifNull: ['$price', 0] }, { $ifNull: ['$stock', 0] }],
    },
  ],
})

const getProductStats = async tenantId => {
  const threshold = Number(metricsConfig.lowStockThreshold || 5)

  const stats = await Product.aggregate([
    {
      $match: {
        tenantId: new mongoose.Types.ObjectId(tenantId),
        isDeleted: false,
      },
    },
    {
      $addFields: {
        effectiveStock: buildEffectiveStockExpression(),
        inventoryValue: buildInventoryValueExpression(),
      },
    },
    {
      $group: {
        _id: null,
        totalProducts: { $sum: 1 },
        activeProducts: {
          $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] },
        },
        outOfStock: {
          $sum: { $cond: [{ $lte: ['$effectiveStock', 0] }, 1, 0] },
        },
        lowStock: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $gt: ['$effectiveStock', 0] },
                  { $lte: ['$effectiveStock', { $ifNull: ['$minStockAlert', threshold] }] },
                ],
              },
              1,
              0,
            ],
          },
        },
        totalInventoryValue: { $sum: '$inventoryValue' },
      },
    },
  ])

  const result = stats[0] || {
    totalProducts: 0,
    activeProducts: 0,
    outOfStock: 0,
    lowStock: 0,
    totalInventoryValue: 0,
  }

  return {
    totalProducts: result.totalProducts,
    activeProducts: result.activeProducts,
    outOfStock: result.outOfStock,
    lowStockCount: result.lowStock,
    inventoryValue: Money.toDecimal(result.totalInventoryValue),
  }
}

const getLowStockProducts = async (tenantId, limit = metricsConfig.topProductsLimit) => {
  const threshold = Number(metricsConfig.lowStockThreshold || 5)

  const products = await Product.aggregate([
    {
      $match: {
        tenantId: new mongoose.Types.ObjectId(tenantId),
        isDeleted: false,
      },
    },
    {
      $addFields: {
        effectiveStock: buildEffectiveStockExpression(),
        effectiveMinStock: { $ifNull: ['$minStockAlert', threshold] },
      },
    },
    {
      $match: {
        effectiveStock: { $gt: 0 },
        $expr: { $lte: ['$effectiveStock', '$effectiveMinStock'] },
      },
    },
    { $sort: { effectiveStock: 1 } },
    { $limit: Number(limit || 10) },
    {
      $project: {
        title: 1,
        name: 1,
        sku: 1,
        stock: '$effectiveStock',
        minStockAlert: '$effectiveMinStock',
        price: 1,
        images: 1,
      },
    },
  ])

  return products.map(p => ({
    id: p._id,
    name: p.title || p.name,
    sku: p.sku,
    currentStock: p.stock,
    minStock: p.minStockAlert || threshold,
    stockStatus: p.stock === 0 ? 'out_of_stock' : 'low_stock',
    price: Money.toDecimal(p.price),
    image: p.images?.[0]?.url || null,
  }))
}

// ============================================================================
// 6. DATOS PARA GRÁFICOS (CHARTS)
// ============================================================================

/**
 * Datos para gráfico de ventas (usado en adminController.getSalesChartData)
 * y también internamente para el dashboard
 */
export const getSalesChartDataInternal = async (
  tenantId,
  days = metricsConfig.internalPeriodDays,
) => {
  const startDate = new Date()
  startDate.setDate(startDate.getDate() - parseInt(days))
  startDate.setHours(0, 0, 0, 0)

  const chartData = await Order.aggregate([
    {
      $match: {
        tenantId: new mongoose.Types.ObjectId(tenantId),
        isDeleted: false,
        paymentStatus: { $in: PAID_PAYMENT_STATUSES },
        orderStatus: { $in: ACTIVE_ORDER_STATUSES },
        createdAt: { $gte: startDate },
      },
    },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
        revenue: { $sum: '$paymentIntent.amountCents' },
        orders: { $sum: 1 },
        items: { $sum: { $size: '$products' } },
      },
    },
    { $sort: { _id: 1 } },
  ])

  // Rellenar días faltantes con ceros
  const filledData = fillMissingDays(
    chartData.map(day => ({
      date: day._id,
      revenue: Money.toDecimal(day.revenue),
      orders: day.orders,
      items: day.items,
    })),
    startDate,
    new Date(),
  )

  return filledData
}

// ============================================================================
// 7. HELPERS Y UTILIDADES
// ============================================================================
//
// Acá vivía la integración con Google Analytics 4: getGA4ReportingStats, que
// leía los reportes de GA4 y los cruzaba contra las métricas propias, y
// getInternalMarketingStats, que solo existía para alimentar esa comparación.
//
// Se fueron enteras porque la integración no estaba conectada por ningún lado:
// a getGA4ReportingStats no la llamaba nadie (el linter lo venía avisando), el
// panel tenía una pestaña "Configuración GA4" cuyo formulario posteaba a una
// ruta inexistente, y la tienda inicializaba ReactGA con el placeholder
// 'G-XXXXXXXXXX', así que ningún evento llegó nunca a Google.
//
// Las métricas del panel son propias y salen de UserMetricEvent y de las
// órdenes: eso es lo que se muestra y lo que se mantiene. Si algún día hace
// falta GA4, se hace completo y andando en vez de dejar el esqueleto puesto.

/**
 * Calcula rango de fechas según timeframe
 */
const getDateRange = timeframe => {
  const now = new Date()
  const end = new Date(now)
  end.setHours(23, 59, 59, 999)

  let start = new Date(now)
  const normalized = String(timeframe || '30d')
    .trim()
    .toLowerCase()
  const dynamicDaysMatch = normalized.match(/^(\d+)d$/)

  if (dynamicDaysMatch) {
    const days = Math.min(Math.max(Number(dynamicDaysMatch[1]), 1), 730)
    start.setDate(start.getDate() - days)
  } else {
    switch (normalized) {
      case 'mtd':
        start.setDate(1)
        break
      case 'ytd':
        start.setMonth(0, 1)
        break
      case '1y':
        start.setFullYear(start.getFullYear() - 1)
        break
      case '90d':
        start.setDate(start.getDate() - 90)
        break
      case '7d':
        start.setDate(start.getDate() - 7)
        break
      case '30d':
      default:
        start.setDate(start.getDate() - 30)
    }
  }

  start.setHours(0, 0, 0, 0)
  return { start, end }
}

/**
 * Agrega datos por fecha
 */
const aggregateByDate = (data, valueField = 'amount') => {
  const grouped = data.reduce((acc, item) => {
    if (!acc[item.date]) {
      acc[item.date] = { date: item.date, value: 0, count: 0 }
    }
    acc[item.date].value += item[valueField] || item.amount || 0
    acc[item.date].count += 1
    return acc
  }, {})

  return Object.values(grouped).sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * Rellena días faltantes en un rango de fechas
 */
const fillMissingDays = (data, startDate, endDate) => {
  const filled = []
  const current = new Date(startDate)
  const end = new Date(endDate)
  const dataMap = new Map(data.map(d => [d.date, d]))

  while (current <= end) {
    const dateStr = current.toISOString().split('T')[0]
    const existing = dataMap.get(dateStr)

    filled.push({
      date: dateStr,
      revenue: existing?.revenue || existing?.value || 0,
      orders: existing?.orders || existing?.count || 0,
      items: existing?.items || 0,
      events: existing?.events || 0,
      sessions: existing?.sessions || 0,
      pageViews: existing?.pageViews || 0,
      productViews: existing?.productViews || 0,
      addToCart: existing?.addToCart || 0,
      checkoutStarts: existing?.checkoutStarts || 0,
    })

    current.setDate(current.getDate() + 1)
  }

  return filled
}

// ============================================================================
// 9. EXPORTACIONES ADICIONALES (para uso en otros controller)
// ============================================================================

const getCartValueExpression = () => ({
  $cond: [
    { $gt: [{ $ifNull: ['$totalAfterDiscount', 0] }, 0] },
    { $ifNull: ['$totalAfterDiscount', 0] },
    { $ifNull: ['$cartTotal', 0] },
  ],
})

const buildCartProductPreviewExpression = productPreviewLimit => ({
  $slice: [
    {
      $map: {
        input: '$products',
        as: 'product',
        in: {
          productId: '$$product.productId',
          title: {
            $ifNull: ['$$product.title', { $ifNull: ['$$product.name', 'Producto'] }],
          },
          quantity: { $ifNull: ['$$product.quantity', 1] },
          subtotal: {
            $ifNull: [
              '$$product.subtotal',
              {
                $multiply: [
                  { $ifNull: ['$$product.price', 0] },
                  { $ifNull: ['$$product.quantity', 1] },
                ],
              },
            ],
          },
        },
      },
    },
    productPreviewLimit,
  ],
})

const getActiveCartStats = async (tenantId, dateRange) => {
  const thresholdMinutes = Number(metricsConfig.abandonedCartMinutes || 60)
  const thresholdMs = thresholdMinutes * 60 * 1000
  const activeSince = new Date(Date.now() - thresholdMs)
  const latestLimit = Number(metricsConfig.latestAbandonedCartsLimit || 10)
  const productPreviewLimit = Number(metricsConfig.abandonedCartProductPreviewLimit || 3)
  const tenantObjectId = new mongoose.Types.ObjectId(tenantId)

  const carts = await Cart.aggregate([
    {
      $match: {
        tenantId: tenantObjectId,
        updatedAt: {
          $gte: activeSince,
          $lte: dateRange.end,
        },
        products: { $exists: true, $ne: [] },
      },
    },
    {
      $project: {
        userId: 1,
        updatedAt: 1,
        itemCount: { $sum: '$products.quantity' },
        value: getCartValueExpression(),
        products: buildCartProductPreviewExpression(productPreviewLimit),
      },
    },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        value: { $sum: '$value' },
        items: { $sum: '$itemCount' },
        latest: {
          $push: {
            cartId: '$_id',
            userId: '$userId',
            updatedAt: '$updatedAt',
            itemCount: '$itemCount',
            value: '$value',
            products: '$products',
          },
        },
      },
    },
  ])

  const result = carts[0] || { count: 0, value: 0, items: 0, latest: [] }

  return {
    count: result.count || 0,
    value: Number(result.value || 0),
    items: result.items || 0,
    definition: {
      source: 'Cart',
      countedWhen:
        'El carrito pertenece al tenant, tiene productos y fue actualizado dentro del umbral configurado.',
      dateField: 'updatedAt',
      activeSince,
      periodEnd: dateRange.end,
      thresholdMinutes,
      valueField: 'totalAfterDiscount si es mayor a 0; si no, cartTotal',
      productPreviewLimit,
      latestLimit,
    },
    latest: (result.latest || [])
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
      .slice(0, latestLimit),
  }
}

const getTopVisitedProducts = async (
  tenantId,
  dateRange,
  limit = metricsConfig.topProductsLimit,
) => {
  const tenantObjectId = new mongoose.Types.ObjectId(tenantId)
  const safeLimit = Math.max(1, Math.min(50, Number(limit || 10)))

  const rows = await UserMetricEvent.aggregate([
    {
      $match: {
        tenantId: tenantObjectId,
        occurredAt: { $gte: dateRange.start, $lte: dateRange.end },
        eventType: {
          $in: [
            USER_METRIC_EVENTS.PRODUCT_VIEW,
            USER_METRIC_EVENTS.PRODUCT_CLICK,
            USER_METRIC_EVENTS.ADD_TO_CART,
            // Necesario para el CTR: el denominador correcto de un
            // click-through son las impresiones (cuántas veces se mostró la
            // card), no las vistas de la página de detalle.
            USER_METRIC_EVENTS.PRODUCT_IMPRESSION,
          ],
        },
      },
    },
    {
      $addFields: {
        productKey: {
          $cond: [
            { $ne: ['$productId', null] },
            { $toString: '$productId' },
            {
              $ifNull: [
                '$productRef',
                {
                  $ifNull: [
                    '$metadata.productId',
                    { $ifNull: ['$metadata.productPath', 'unknown'] },
                  ],
                },
              ],
            },
          ],
        },
        productObjectId: {
          $cond: [{ $eq: [{ $type: '$productId' }, 'objectId'] }, '$productId', null],
        },
      },
    },
    {
      $match: {
        productKey: { $nin: ['', null, 'unknown'] },
      },
    },
    {
      $group: {
        _id: '$productKey',
        productObjectId: { $first: '$productObjectId' },
        titleFromEvent: {
          $first: {
            $ifNull: ['$metadata.title', { $ifNull: ['$metadata.productTitle', 'Producto'] }],
          },
        },
        views: {
          $sum: {
            $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.PRODUCT_VIEW] }, 1, 0],
          },
        },
        clicks: {
          $sum: {
            $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.PRODUCT_CLICK] }, 1, 0],
          },
        },
        addToCart: {
          $sum: {
            $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.ADD_TO_CART] }, 1, 0],
          },
        },
        impressions: {
          $sum: {
            $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.PRODUCT_IMPRESSION] }, 1, 0],
          },
        },
        // Solo sesiones que interactuaron (view/click/add). Las impresiones
        // entraron al pipeline por el CTR, pero contarlas acá cambiaría el
        // significado de "sessions": pasaría de "sesiones que interactuaron
        // con el producto" a "sesiones que lo tuvieron en pantalla".
        interactionSessions: {
          $addToSet: {
            $cond: [
              { $eq: ['$eventType', USER_METRIC_EVENTS.PRODUCT_IMPRESSION] },
              null,
              '$sessionId',
            ],
          },
        },
        // FIX: era { $sum: '$value' }. En PRODUCT_VIEW / PRODUCT_CLICK /
        // ADD_TO_CART el campo `value` es el PRECIO del producto, repetido en
        // cada evento — sumarlo daba precio × cantidad de eventos (396.032.436
        // en un comercio con revenue total de 302) y se confundía con ingresos.
        // El promedio sí es interpretable: es el precio del producto.
        averagePrice: { $avg: '$value' },
      },
    },
    {
      $lookup: {
        from: Product.collection.name,
        localField: 'productObjectId',
        foreignField: '_id',
        as: 'product',
      },
    },
    {
      $addFields: {
        product: { $arrayElemAt: ['$product', 0] },
      },
    },
    { $sort: { views: -1, addToCart: -1, clicks: -1 } },
    { $limit: safeLimit },
    {
      $project: {
        _id: 0,
        productId: '$_id',
        title: {
          $ifNull: ['$product.title', { $ifNull: ['$titleFromEvent', 'Producto'] }],
        },
        sku: '$product.sku',
        slug: '$product.slug',
        image: { $arrayElemAt: ['$product.images.url', 0] },
        views: 1,
        clicks: 1,
        addToCart: 1,
        impressions: 1,
        sessions: {
          $size: {
            $filter: {
              input: '$interactionSessions',
              as: 'session',
              cond: { $ne: ['$$session', null] },
            },
          },
        },
        averagePrice: { $round: [{ $ifNull: ['$averagePrice', 0] }, 2] },
      },
    },
  ])

  return rows.map(row => ({
    ...row,
    conversionRate: calculateRate(row.addToCart, row.views),
    // FIX: dividía clicks por views y daba CTRs de más de 100% (116%, 160%):
    // los clicks nacen en las cards de listados y las views en la página de
    // detalle — se puede clickear sin generar view. El denominador correcto
    // son las impresiones. Si un producto no tiene impresiones registradas
    // (tracking incompleto), null es más honesto que un porcentaje sobre
    // cero o que volver al denominador equivocado.
    clickThroughRate: row.impressions > 0 ? calculateRate(row.clicks, row.impressions) : null,
  }))
}

const getCartDailyStats = async (tenantId, dateRange) => {
  const thresholdMinutes = Number(metricsConfig.abandonedCartMinutes || 60)
  const thresholdMs = thresholdMinutes * 60 * 1000
  const abandonedBefore = new Date(Date.now() - thresholdMs)
  const tenantObjectId = new mongoose.Types.ObjectId(tenantId)

  const rows = await Cart.aggregate([
    {
      $match: {
        tenantId: tenantObjectId,
        updatedAt: { $gte: dateRange.start, $lte: dateRange.end },
        products: { $exists: true, $ne: [] },
      },
    },
    {
      $project: {
        date: {
          $dateToString: {
            format: '%Y-%m-%d',
            date: '$updatedAt',
          },
        },
        itemCount: { $sum: '$products.quantity' },
        value: {
          $cond: [{ $gt: ['$totalAfterDiscount', 0] }, '$totalAfterDiscount', '$cartTotal'],
        },
        isAbandoned: { $lte: ['$updatedAt', abandonedBefore] },
      },
    },
    {
      $group: {
        _id: '$date',
        carts: { $sum: 1 },
        activeCarts: {
          $sum: {
            $cond: ['$isAbandoned', 0, 1],
          },
        },
        abandonedCarts: {
          $sum: {
            $cond: ['$isAbandoned', 1, 0],
          },
        },
        cartItems: { $sum: '$itemCount' },
        cartValue: { $sum: '$value' },
        activeCartValue: {
          $sum: {
            $cond: ['$isAbandoned', 0, '$value'],
          },
        },
        abandonedCartValue: {
          $sum: {
            $cond: ['$isAbandoned', '$value', 0],
          },
        },
      },
    },
    {
      $project: {
        _id: 0,
        date: '$_id',
        carts: 1,
        activeCarts: 1,
        abandonedCarts: 1,
        cartItems: 1,
        cartValue: 1,
        activeCartValue: 1,
        abandonedCartValue: 1,
      },
    },
    { $sort: { date: 1 } },
  ])

  return fillMissingDays(rows, dateRange.start, dateRange.end)
}

const getAbandonedCartStats = async (tenantId, dateRange) => {
  const thresholdMinutes = metricsConfig.abandonedCartMinutes
  const thresholdMs = thresholdMinutes * 60 * 1000
  const abandonedBefore = new Date(Date.now() - thresholdMs)
  const latestLimit = metricsConfig.latestAbandonedCartsLimit
  const productPreviewLimit = metricsConfig.abandonedCartProductPreviewLimit

  const carts = await Cart.aggregate([
    {
      $match: {
        tenantId: new mongoose.Types.ObjectId(tenantId),
        updatedAt: {
          $gte: dateRange.start,
          $lte: abandonedBefore,
        },
        products: { $exists: true, $ne: [] },
      },
    },
    {
      $project: {
        userId: 1,
        updatedAt: 1,
        itemCount: { $sum: '$products.quantity' },
        value: getCartValueExpression(),
        products: buildCartProductPreviewExpression(productPreviewLimit),
      },
    },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        value: { $sum: '$value' },
        items: { $sum: '$itemCount' },
        latest: {
          $push: {
            cartId: '$_id',
            userId: '$userId',
            updatedAt: '$updatedAt',
            itemCount: '$itemCount',
            value: '$value',
            products: '$products',
          },
        },
      },
    },
  ])

  const result = carts[0] || { count: 0, value: 0, items: 0, latest: [] }

  return {
    count: result.count,
    value: Number(result.value || 0),
    items: result.items,
    definition: {
      source: 'Cart',
      countedWhen:
        'El carrito pertenece al tenant, tiene productos y no fue actualizado dentro del umbral configurado.',
      dateField: 'updatedAt',
      periodStart: dateRange.start,
      periodEnd: dateRange.end,
      abandonedBefore,
      thresholdMinutes,
      valueField: 'totalAfterDiscount si es mayor a 0; si no, cartTotal',
      productPreviewLimit,
      latestLimit,
    },
    latest: (result.latest || [])
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
      .slice(0, latestLimit),
  }
}

const getTopSellingProducts = async (
  tenantId,
  dateRange,
  limit = metricsConfig.topProductsLimit,
) => {
  const rows = await Order.aggregate([
    {
      $match: {
        tenantId: new mongoose.Types.ObjectId(tenantId),
        isDeleted: false,
        paymentStatus: { $in: PAID_PAYMENT_STATUSES },
        orderStatus: { $in: ACTIVE_ORDER_STATUSES },
        createdAt: { $gte: dateRange.start, $lte: dateRange.end },
      },
    },
    { $unwind: '$products' },
    { $addFields: NORMALIZED_ORDER_LINE },
    {
      $group: {
        _id: '$normalizedProductId',
        title: { $first: '$normalizedTitle' },
        sku: { $first: '$normalizedSku' },
        quantity: { $sum: '$normalizedQuantity' },
        revenueCents: { $sum: '$normalizedRevenueCents' },
      },
    },
    { $sort: { revenueCents: -1 } },
    { $limit: Number(limit || 10) },
  ])

  return rows.map(row => ({
    productId: row._id,
    title: row.title || 'Producto',
    sku: row.sku || null,
    quantity: row.quantity || 0,
    revenue: Money.toDecimal(row.revenueCents || 0),
  }))
}

const getTopClickedProducts = async (
  tenantId,
  dateRange,
  limit = metricsConfig.topProductsLimit,
) => {
  const tenantObjectId = new mongoose.Types.ObjectId(tenantId)

  const rows = await UserMetricEvent.aggregate([
    {
      $match: {
        tenantId: tenantObjectId,
        occurredAt: { $gte: dateRange.start, $lte: dateRange.end },
        eventType: USER_METRIC_EVENTS.PRODUCT_CLICK,
      },
    },
    {
      $addFields: {
        normalizedProductId: {
          $ifNull: [
            '$productId',
            {
              $ifNull: ['$productRef', '$metadata.productId'],
            },
          ],
        },
      },
    },
    {
      $match: {
        normalizedProductId: { $nin: [null, ''] },
      },
    },
    {
      $group: {
        _id: '$normalizedProductId',
        clicks: { $sum: 1 },
        sessions: { $addToSet: '$sessionId' },
        users: { $addToSet: '$userId' },
        lastClickedAt: { $max: '$occurredAt' },
        value: { $sum: '$value' },
        // El nombre que el producto tenía cuando lo clickearon — es lo único
        // que queda si después se borró del catálogo. Verificado: el top de
        // clicks apuntaba a un productId que ya no existe en la colección.
        titleFromEvent: {
          $first: {
            $ifNull: ['$metadata.title', '$metadata.productTitle'],
          },
        },
      },
    },
    {
      $sort: { clicks: -1 },
    },
    {
      $limit: Number(limit || 10),
    },
  ])

  const validProductObjectIds = rows
    .map(row => String(row._id || ''))
    .filter(id => mongoose.Types.ObjectId.isValid(id))
    .map(id => new mongoose.Types.ObjectId(id))

  const products = validProductObjectIds.length
    ? await Product.find({
        _id: { $in: validProductObjectIds },
        tenantId: tenantObjectId,
      })
        // FIX: sin setOptions el tenantPlugin bloquea la query y no devuelve
        // ningún producto, así que el productMap quedaba vacío y todos los
        // títulos caían al fallback 'Producto'. getTopVisitedProducts no tiene
        // el problema porque resuelve el producto con $lookup dentro de un
        // aggregate, que no pasa por el plugin.
        .setOptions({ tenantId })
        .select('title name slug sku images price categoria category marca brand')
        .lean()
    : []

  const productMap = new Map(products.map(product => [String(product._id), product]))

  return rows.map(row => {
    const productId = String(row._id || '')
    const product = productMap.get(productId)

    const users = (row.users || []).filter(Boolean)

    return {
      productId,
      // Orden de preferencia: nombre actual del catálogo → nombre al momento
      // del click → aviso de que ya no existe. Nunca un genérico ("Producto")
      // que se confunda con un error de carga.
      title: product?.title || product?.name || row.titleFromEvent || 'Producto eliminado',
      // Permite al panel distinguir un producto vivo de uno borrado sin
      // inferirlo del título.
      exists: Boolean(product),
      slug: product?.slug || null,
      sku: product?.sku || null,
      category: product?.categoria || product?.category || null,
      brand: product?.marca || product?.brand || null,
      image: product?.images?.[0]?.url || null,
      price: Money.toDecimal(product?.price || 0),
      clicks: row.clicks || 0,
      sessions: row.sessions?.length || 0,
      users: users.length,
      value: Number(row.value || 0),
      lastClickedAt: row.lastClickedAt || null,
    }
  })
}

const getRealtimeStats = async tenantId => {
  const windowMinutes = metricsConfig.realtimeWindowMinutes
  const since = new Date(Date.now() - windowMinutes * 60 * 1000)
  const tenantObjectId = new mongoose.Types.ObjectId(tenantId)

  const [summary] = await UserMetricEvent.aggregate([
    {
      $match: {
        tenantId: tenantObjectId,
        occurredAt: { $gte: since },
      },
    },
    {
      $group: {
        _id: null,
        activeUsers: { $addToSet: '$sessionId' },
        authenticatedUsers: { $addToSet: '$userId' },
        pageViews: {
          $sum: { $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.PAGE_VIEW] }, 1, 0] },
        },
        productViews: {
          $sum: { $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.PRODUCT_VIEW] }, 1, 0] },
        },
        addToCart: {
          $sum: { $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.ADD_TO_CART] }, 1, 0] },
        },
        checkoutStarts: {
          $sum: { $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.CHECKOUT_START] }, 1, 0] },
        },
      },
    },
    {
      $project: {
        _id: 0,
        activeUsers: { $size: '$activeUsers' },
        authenticatedUsers: {
          $size: {
            $filter: {
              input: '$authenticatedUsers',
              as: 'user',
              cond: { $ne: ['$$user', null] },
            },
          },
        },
        pageViews: 1,
        productViews: 1,
        addToCart: 1,
        checkoutStarts: 1,
      },
    },
  ])

  return {
    activeUsers: summary?.activeUsers || 0,
    authenticatedUsers: summary?.authenticatedUsers || 0,
    pageViews: summary?.pageViews || 0,
    productViews: summary?.productViews || 0,
    addToCart: summary?.addToCart || 0,
    checkoutStarts: summary?.checkoutStarts || 0,
    definition: {
      source: 'UserMetricEvent',
      windowMinutes,
      since,
      formula: 'Sesiones únicas con eventos ocurridos dentro de la ventana configurada.',
    },
  }
}

const getPaymentStats = async (tenantId, dateRange) => {
  const tenantObjectId = new mongoose.Types.ObjectId(tenantId)

  const [eventRows, orderRows] = await Promise.all([
    UserMetricEvent.aggregate([
      {
        $match: {
          tenantId: tenantObjectId,
          occurredAt: { $gte: dateRange.start, $lte: dateRange.end },
          eventType: {
            $in: [
              USER_METRIC_EVENTS.PAYMENT_ATTEMPT,
              USER_METRIC_EVENTS.PAYMENT_APPROVED,
              USER_METRIC_EVENTS.PAYMENT_REJECTED,
            ],
          },
        },
      },
      {
        $group: {
          _id: '$eventType',
          count: { $sum: 1 },
          sessions: { $addToSet: '$sessionId' },
          value: { $sum: '$value' },
        },
      },
    ]),
    Order.aggregate([
      {
        $match: {
          tenantId: tenantObjectId,
          isDeleted: false,
          createdAt: { $gte: dateRange.start, $lte: dateRange.end },
        },
      },
      {
        $group: {
          _id: '$paymentStatus',
          orders: { $sum: 1 },
          revenueCents: { $sum: '$paymentIntent.amountCents' },
        },
      },
    ]),
  ])

  const eventMap = eventRows.reduce((acc, row) => {
    acc[row._id] = {
      count: row.count || 0,
      sessions: row.sessions?.length || 0,
      value: row.value || 0,
    }
    return acc
  }, {})

  const orderBreakdown = orderRows.reduce((acc, row) => {
    const key = row._id || 'unknown'
    acc[key] = {
      orders: row.orders || 0,
      revenue: Money.toDecimal(row.revenueCents || 0),
    }
    return acc
  }, {})

  const attempts = eventMap[USER_METRIC_EVENTS.PAYMENT_ATTEMPT]?.count || 0
  const approved = eventMap[USER_METRIC_EVENTS.PAYMENT_APPROVED]?.count || 0
  const rejected = eventMap[USER_METRIC_EVENTS.PAYMENT_REJECTED]?.count || 0

  return {
    attempts,
    approved,
    rejected,
    approvalRate: calculateRate(approved, attempts),
    attemptedValue: eventMap[USER_METRIC_EVENTS.PAYMENT_ATTEMPT]?.value || 0,
    approvedValue: eventMap[USER_METRIC_EVENTS.PAYMENT_APPROVED]?.value || 0,
    rejectedValue: eventMap[USER_METRIC_EVENTS.PAYMENT_REJECTED]?.value || 0,
    orderBreakdown,
  }
}

const getUserBehaviorStats = async (tenantId, dateRange) => {
  const tenantObjectId = new mongoose.Types.ObjectId(tenantId)
  const matchStage = {
    tenantId: tenantObjectId,
    occurredAt: { $gte: dateRange.start, $lte: dateRange.end },
    // ESTO MIDE LA TIENDA, NO EL PANEL.
    //
    // El panel de administración también escribe UserMetricEvent —cada login
    // del dueño es uno— y acá no había filtro. En producción eso ya se ve: 39
    // de los 46 "logins" del último mes son entradas al panel, y la sesión del
    // dueño se cuenta como una sesión de la tienda, que es el divisor de la
    // conversión y de la mitad de las tasas de este bloque.
    //
    // Se excluye 'admin' por nombre en vez de listar los permitidos: si mañana
    // aparece una fuente nueva del lado del comprador (otro canal de chat, una
    // app), tiene que entrar sola. La que no puede entrar sola es la del
    // negocio mirándose a sí mismo.
    source: { $ne: 'admin' },
  }

  const [
    counters,
    sessionRows,
    topPages,
    topSearches,
    sources,
    deviceBreakdown,
    funnelRows,
    dailyActivity,
  ] = await Promise.all([
    UserMetricEvent.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: '$eventType',
          count: { $sum: 1 },
          // Una compra deja DOS eventos: el del navegador (source storefront) y
          // el que escribe el backend al aprobar el pago (source system). Para
          // todo lo demás contar los dos está bien —son interacciones— pero una
          // venta no ocurrió dos veces. El embudo del panel mostraba 6 compras
          // sobre 3 órdenes pagadas, con la tarjeta de al lado diciendo 3.
          //
          // El evento server-side es el que tiene una emisión por venta, y es
          // el mismo criterio que ya usaba el rollup de ingresos por fuente.
          systemCount: {
            $sum: { $cond: [{ $eq: ['$source', 'system'] }, 1, 0] },
          },
        },
      },
    ]),
    UserMetricEvent.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: '$sessionId',
          userId: { $max: '$userId' },
          firstSeenAt: { $min: '$occurredAt' },
          lastSeenAt: { $max: '$occurredAt' },
          events: { $sum: 1 },
        },
      },
      {
        $group: {
          _id: null,
          sessions: { $sum: 1 },
          authenticatedSessions: {
            $sum: { $cond: [{ $ne: ['$userId', null] }, 1, 0] },
          },
          anonymousSessions: {
            $sum: { $cond: [{ $eq: ['$userId', null] }, 1, 0] },
          },
          averageEventsPerSession: { $avg: '$events' },
        },
      },
    ]),
    UserMetricEvent.aggregate([
      {
        $match: {
          ...matchStage,
          eventType: 'page_view',
        },
      },
      {
        $group: {
          _id: '$path',
          views: { $sum: 1 },
          sessions: { $addToSet: '$sessionId' },
        },
      },
      {
        $project: {
          path: '$_id',
          views: 1,
          sessions: { $size: '$sessions' },
          _id: 0,
        },
      },
      { $sort: { views: -1 } },
      { $limit: metricsConfig.topPagesLimit },
    ]),
    UserMetricEvent.aggregate([
      {
        $match: {
          ...matchStage,
          eventType: 'search',
          searchQuery: { $nin: ['', null] },
        },
      },
      {
        $group: {
          _id: { $toLower: '$searchQuery' },
          count: { $sum: 1 },
          sessions: { $addToSet: '$sessionId' },
        },
      },
      {
        $project: {
          query: '$_id',
          count: 1,
          sessions: { $size: '$sessions' },
          _id: 0,
        },
      },
      { $sort: { count: -1 } },
      { $limit: metricsConfig.topSearchesLimit },
    ]),
    UserMetricEvent.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: {
            source: { $ifNull: ['$attribution.utmSource', 'direct'] },
            campaign: { $ifNull: ['$attribution.utmCampaign', null] },
          },
          sessions: { $addToSet: '$sessionId' },
          users: { $addToSet: '$userId' },
          // FIX: contaba PURCHASE y PAYMENT_APPROVED, y cada orden aprobada
          // emite los dos. Encima PURCHASE llega duplicado (cliente + server),
          // así que una venta sumaba hasta 3 conversiones (7 con 4 órdenes
          // pagadas). Mismo criterio que `revenue` acá abajo: solo el evento
          // server-side, que es el único con una emisión por venta.
          conversions: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$eventType', USER_METRIC_EVENTS.PURCHASE] },
                    { $eq: ['$source', 'system'] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          // Ingreso real: solo del registro server-side (source: system) —
          // el mismo que Bloque 1 construyó para ser la fuente de verdad. El
          // evento del cliente (source: storefront) queda afuera de esta
          // suma a propósito, para no contar la misma venta dos veces.
          revenue: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$eventType', USER_METRIC_EVENTS.PURCHASE] },
                    { $eq: ['$source', 'system'] },
                  ],
                },
                '$value',
                0,
              ],
            },
          },
        },
      },
      {
        $project: {
          channel: {
            $cond: [{ $eq: ['$_id.source', ''] }, 'direct', '$_id.source'],
          },
          campaign: '$_id.campaign',
          sessions: { $size: '$sessions' },
          users: {
            $size: {
              $filter: {
                input: '$users',
                as: 'user',
                cond: { $ne: ['$$user', null] },
              },
            },
          },
          conversions: 1,
          revenue: 1,
          _id: 0,
        },
      },
      { $sort: { revenue: -1 } },
      { $limit: metricsConfig.trafficSourcesLimit },
    ]),
    UserMetricEvent.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: '$device.type',
          count: { $sum: 1 },
          sessions: { $addToSet: '$sessionId' },
        },
      },
      {
        $project: {
          type: { $ifNull: ['$_id', 'unknown'] },
          events: '$count',
          sessions: { $size: '$sessions' },
          _id: 0,
        },
      },
      { $sort: { sessions: -1 } },
    ]),
    UserMetricEvent.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: '$eventType',
          sessions: { $addToSet: '$sessionId' },
        },
      },
      {
        $project: {
          eventType: '$_id',
          sessions: { $size: '$sessions' },
          _id: 0,
        },
      },
    ]),
    UserMetricEvent.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$occurredAt' } },
          events: { $sum: 1 },
          sessions: { $addToSet: '$sessionId' },
          pageViews: {
            $sum: { $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.PAGE_VIEW] }, 1, 0] },
          },
          productViews: {
            $sum: { $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.PRODUCT_VIEW] }, 1, 0] },
          },
          addToCart: {
            $sum: { $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.ADD_TO_CART] }, 1, 0] },
          },
          checkoutStarts: {
            $sum: { $cond: [{ $eq: ['$eventType', USER_METRIC_EVENTS.CHECKOUT_START] }, 1, 0] },
          },
        },
      },
      {
        $project: {
          date: '$_id',
          events: 1,
          sessions: { $size: '$sessions' },
          pageViews: 1,
          productViews: 1,
          addToCart: 1,
          checkoutStarts: 1,
          _id: 0,
        },
      },
      { $sort: { date: 1 } },
    ]),
  ])

  const counterMap = counters.reduce((acc, item) => {
    acc[item._id] = item.count
    return acc
  }, {})

  // Compras contadas una sola vez por venta (ver el $group de arriba).
  const systemCounterMap = counters.reduce((acc, item) => {
    acc[item._id] = item.systemCount || 0
    return acc
  }, {})

  const sessionEventMap = funnelRows.reduce((acc, item) => {
    acc[item.eventType] = item.sessions
    return acc
  }, {})

  const sessions = sessionRows[0] || {
    sessions: 0,
    authenticatedSessions: 0,
    anonymousSessions: 0,
    averageEventsPerSession: 0,
  }

  return {
    sessions: sessions.sessions || 0,
    authenticatedSessions: sessions.authenticatedSessions || 0,
    anonymousSessions: sessions.anonymousSessions || 0,
    averageEventsPerSession: Number((sessions.averageEventsPerSession || 0).toFixed(2)),
    pageViews: counterMap[USER_METRIC_EVENTS.PAGE_VIEW] || 0,
    productImpressions: counterMap[USER_METRIC_EVENTS.PRODUCT_IMPRESSION] || 0,
    productClicks: counterMap[USER_METRIC_EVENTS.PRODUCT_CLICK] || 0,
    productViews: counterMap[USER_METRIC_EVENTS.PRODUCT_VIEW] || 0,
    searches: counterMap[USER_METRIC_EVENTS.SEARCH] || 0,
    logins: counterMap[USER_METRIC_EVENTS.LOGIN] || 0,
    logouts: counterMap[USER_METRIC_EVENTS.LOGOUT] || 0,
    addToCart: counterMap[USER_METRIC_EVENTS.ADD_TO_CART] || 0,
    removeFromCart: counterMap[USER_METRIC_EVENTS.REMOVE_FROM_CART] || 0,
    wishlistAdds: counterMap[USER_METRIC_EVENTS.WISHLIST_ADD] || 0,
    checkoutStarts: counterMap[USER_METRIC_EVENTS.CHECKOUT_START] || 0,
    checkoutSteps: counterMap[USER_METRIC_EVENTS.CHECKOUT_STEP] || 0,
    paymentAttempts: counterMap[USER_METRIC_EVENTS.PAYMENT_ATTEMPT] || 0,
    paymentApproved: counterMap[USER_METRIC_EVENTS.PAYMENT_APPROVED] || 0,
    paymentRejected: counterMap[USER_METRIC_EVENTS.PAYMENT_REJECTED] || 0,
    purchases: systemCounterMap[USER_METRIC_EVENTS.PURCHASE] || 0,
    productImpressionSessions: sessionEventMap[USER_METRIC_EVENTS.PRODUCT_IMPRESSION] || 0,
    productClickSessions: sessionEventMap[USER_METRIC_EVENTS.PRODUCT_CLICK] || 0,
    productViewSessions: sessionEventMap[USER_METRIC_EVENTS.PRODUCT_VIEW] || 0,
    addToCartSessions: sessionEventMap[USER_METRIC_EVENTS.ADD_TO_CART] || 0,
    checkoutStartSessions: sessionEventMap[USER_METRIC_EVENTS.CHECKOUT_START] || 0,
    paymentAttemptSessions: sessionEventMap[USER_METRIC_EVENTS.PAYMENT_ATTEMPT] || 0,
    topPages,
    topSearches,
    sources,
    deviceBreakdown,
    dailyActivity: fillMissingDays(dailyActivity, dateRange.start, dateRange.end),
  }
}

const calculateRate = (numerator, denominator) => {
  const base = Number(denominator || 0)
  if (base <= 0) return 0
  return Number(((Number(numerator || 0) / base) * 100).toFixed(2))
}

const mergeDailyMetrics = (revenueRows = [], orderRows = [], activityRows = [], cartRows = []) => {
  const orderMap = new Map(orderRows.map(row => [row.date, row]))
  const activityMap = new Map(activityRows.map(row => [row.date, row]))
  const cartMap = new Map(cartRows.map(row => [row.date, row]))

  return revenueRows.map(row => {
    const orders = orderMap.get(row.date)?.orders || 0
    const activity = activityMap.get(row.date) || {}
    const carts = cartMap.get(row.date) || {}

    return {
      date: row.date,
      revenue: row.revenue || 0,
      orders,
      sessions: activity.sessions || 0,
      pageViews: activity.pageViews || 0,
      productViews: activity.productViews || 0,
      addToCart: activity.addToCart || 0,
      checkoutStarts: activity.checkoutStarts || 0,
      conversions: orders,

      carts: carts.carts || 0,
      activeCarts: carts.activeCarts || 0,
      abandonedCarts: carts.abandonedCarts || 0,
      cartItems: carts.cartItems || 0,
      cartValue: carts.cartValue || 0,
      activeCartValue: carts.activeCartValue || 0,
      abandonedCartValue: carts.abandonedCartValue || 0,
    }
  })
}

const buildInternalFunnel = ({ userBehaviorStats, paidOrders, abandonedCarts }) => {
  const sessions = userBehaviorStats.sessions || 0

  return {
    sessions: {
      eventCount: sessions,
      rate: 100,
      source: 'UserMetricEvent.sessionId',
    },
    productImpression: {
      eventCount: userBehaviorStats.productImpressions || 0,
      sessions: userBehaviorStats.productImpressionSessions || 0,
      rate: calculateRate(userBehaviorStats.productImpressionSessions, sessions),
      source: USER_METRIC_EVENTS.PRODUCT_IMPRESSION,
    },
    productClick: {
      eventCount: userBehaviorStats.productClicks || 0,
      sessions: userBehaviorStats.productClickSessions || 0,
      rate: calculateRate(userBehaviorStats.productClickSessions, sessions),
      source: USER_METRIC_EVENTS.PRODUCT_CLICK,
    },
    viewItem: {
      eventCount: userBehaviorStats.productViews || 0,
      sessions: userBehaviorStats.productViewSessions || 0,
      rate: calculateRate(userBehaviorStats.productViewSessions, sessions),
      source: USER_METRIC_EVENTS.PRODUCT_VIEW,
    },
    addToCart: {
      eventCount: userBehaviorStats.addToCart || 0,
      sessions: userBehaviorStats.addToCartSessions || 0,
      rate: calculateRate(userBehaviorStats.addToCartSessions, sessions),
      source: USER_METRIC_EVENTS.ADD_TO_CART,
    },
    beginCheckout: {
      eventCount: userBehaviorStats.checkoutStarts || 0,
      sessions: userBehaviorStats.checkoutStartSessions || 0,
      rate: calculateRate(userBehaviorStats.checkoutStartSessions, sessions),
      source: USER_METRIC_EVENTS.CHECKOUT_START,
    },
    paymentAttempt: {
      eventCount: userBehaviorStats.paymentAttempts || 0,
      sessions: userBehaviorStats.paymentAttemptSessions || 0,
      rate: calculateRate(userBehaviorStats.paymentAttemptSessions, sessions),
      source: USER_METRIC_EVENTS.PAYMENT_ATTEMPT,
    },
    purchase: {
      eventCount: paidOrders || 0,
      rate: calculateRate(paidOrders, sessions),
      source: 'Order paymentStatus approved',
    },
    abandonedCart: {
      eventCount: abandonedCarts || 0,
      source: 'Cart',
    },
  }
}

// ============================================================================
// REPORTES AVANZADOS (plan Profesional)
// ============================================================================
//
// Ventas por producto, clientes que vuelven, comparación de períodos y exportación.
// Una venta es lo mismo que en el Dashboard: pago aprobado, pedido activo, y lo cobrado
// menos lo reembolsado. Si las dos pantallas contaran distinto, no cerrarían entre sí.

/** Las fechas del comercio son de Argentina: un día va de 00:00 a 23:59 de acá. */
const REPORT_TZ_OFFSET = '-03:00'
const REPORT_MAX_DAYS = 400
const REPORT_TOP_LIMIT = 20
const DAY_MS = 24 * 60 * 60 * 1000

const reportError = message => {
  const error = new Error(message)
  error.statusCode = 400
  return error
}

const parseReportDay = (value, endOfDay) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return null
  const date = new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}${REPORT_TZ_OFFSET}`)
  return Number.isNaN(date.getTime()) ? null : date
}

const reportDayString = date =>
  new Date(date.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10)

/**
 * El período del reporte, desde `from` y `to` (AAAA-MM-DD, ambos incluidos).
 * Sin fechas: los últimos 30 días hasta hoy.
 */
export const parseReportRange = ({ from, to } = {}) => {
  const hoy = reportDayString(new Date())
  const end = parseReportDay(to || hoy, true)
  if (!end) throw reportError('Las fechas tienen que ser AAAA-MM-DD.')

  const start = from
    ? parseReportDay(from, false)
    : parseReportDay(reportDayString(new Date(end.getTime() - 29 * DAY_MS)), false)

  if (!start || !end) throw reportError('Las fechas tienen que ser AAAA-MM-DD.')
  if (start > end) throw reportError('La fecha de inicio es posterior a la de fin.')
  if (end - start > REPORT_MAX_DAYS * DAY_MS) {
    throw reportError(`El período puede tener hasta ${REPORT_MAX_DAYS} días.`)
  }

  return { start, end }
}

const paidOrdersMatch = (tenantId, { start, end }) => ({
  tenantId: new mongoose.Types.ObjectId(tenantId),
  paymentStatus: { $in: PAID_PAYMENT_STATUSES },
  orderStatus: { $in: ACTIVE_ORDER_STATUSES },
  isDeleted: false,
  createdAt: { $gte: start, $lte: end },
})

const ORDER_NET_CENTS = {
  $subtract: [
    { $ifNull: ['$paymentIntent.amountCents', 0] },
    { $ifNull: ['$paymentIntent.refundedAmountCents', 0] },
  ],
}

const toMoney = cents => Money.toDecimal(cents || 0)

const percentChange = (current, previous) =>
  previous > 0 ? Number((((current - previous) / previous) * 100).toFixed(1)) : null

const summarizePeriod = async (tenantId, range) => {
  const [row] = await Order.aggregate([
    { $match: paidOrdersMatch(tenantId, range) },
    {
      $group: {
        _id: null,
        revenueCents: { $sum: ORDER_NET_CENTS },
        orders: { $sum: 1 },
        customers: { $addToSet: '$orderby' },
      },
    },
  ])

  const revenueCents = row?.revenueCents || 0
  const orders = row?.orders || 0

  return {
    from: reportDayString(range.start),
    to: reportDayString(range.end),
    revenue: toMoney(revenueCents),
    orders,
    averageTicket: toMoney(orders ? Math.round(revenueCents / orders) : 0),
    customers: row?.customers?.length || 0,
    revenueCents,
  }
}

const shiftRange = ({ start, end }, by) =>
  by === 'year'
    ? {
        start: new Date(new Date(start).setFullYear(start.getFullYear() - 1)),
        end: new Date(new Date(end).setFullYear(end.getFullYear() - 1)),
      }
    : { start: new Date(start.getTime() - (end - start) - 1), end: new Date(start.getTime() - 1) }

/** El período contra el anterior de igual largo y contra las mismas fechas del año pasado. */
const getPeriodComparison = async (tenantId, range) => {
  const [current, previous, lastYear] = await Promise.all([
    summarizePeriod(tenantId, range),
    summarizePeriod(tenantId, shiftRange(range, 'previous')),
    summarizePeriod(tenantId, shiftRange(range, 'year')),
  ])

  const changes = against => ({
    revenue: percentChange(current.revenueCents, against.revenueCents),
    orders: percentChange(current.orders, against.orders),
    averageTicket: percentChange(current.averageTicket, against.averageTicket),
    customers: percentChange(current.customers, against.customers),
  })

  const clean = period => {
    const copy = { ...period }
    delete copy.revenueCents
    return copy
  }

  return {
    current: clean(current),
    previous: { ...clean(previous), change: changes(previous) },
    lastYear: { ...clean(lastYear), change: changes(lastYear) },
  }
}

/**
 * Unidades e ingresos por producto. El ingreso es el de la línea del pedido (precio por
 * cantidad, con la promoción aplicada); un reembolso parcial no se reparte entre líneas.
 */
const getProductSales = async (tenantId, range, { limit = REPORT_TOP_LIMIT } = {}) => {
  const rows = await Order.aggregate([
    { $match: paidOrdersMatch(tenantId, range) },
    { $unwind: '$products' },
    { $addFields: NORMALIZED_ORDER_LINE },
    {
      $group: {
        _id: '$normalizedProductId',
        title: { $last: '$normalizedTitle' },
        units: { $sum: '$normalizedQuantity' },
        revenueCents: { $sum: '$normalizedRevenueCents' },
        orders: { $addToSet: '$_id' },
      },
    },
    { $sort: { revenueCents: -1, units: -1 } },
  ])

  const ids = rows.map(row => row._id).filter(Boolean)
  const products = await Product.find({ _id: { $in: ids }, tenantId })
    .select('title categoria')
    // Sin filtrar los borrados: un producto que se vendió y después se borró sigue contando.
    .setOptions({ tenantId })
    .lean()
  const byId = new Map(products.map(product => [String(product._id), product]))

  const items = rows.map(row => {
    const product = byId.get(String(row._id))
    return {
      productId: row._id,
      title: product?.title || row.title || 'Producto eliminado',
      category: product?.categoria || 'Sin categoría',
      units: row.units,
      orders: row.orders.length,
      revenue: toMoney(row.revenueCents),
      revenueCents: row.revenueCents,
    }
  })

  const categories = new Map()
  for (const item of items) {
    const current = categories.get(item.category) || {
      category: item.category,
      units: 0,
      revenueCents: 0,
      products: 0,
    }
    current.units += item.units
    current.revenueCents += item.revenueCents
    current.products += 1
    categories.set(item.category, current)
  }

  // Lo que está a la venta y no vendió nada en el período.
  const soldIds = ids.map(String)
  const unsoldQuery = {
    tenantId,
    isDeleted: { $ne: true },
    status: { $in: ['active', 'out-of-stock'] },
    _id: { $nin: ids },
  }
  const [unsold, unsoldCount] = await Promise.all([
    Product.find(unsoldQuery)
      .select('title categoria createdAt')
      .sort({ createdAt: 1 })
      .limit(limit)
      .setOptions({ tenantId })
      .lean(),
    Product.countDocuments(unsoldQuery).setOptions({ tenantId }),
  ])

  return {
    all: items,
    top: items.slice(0, limit).map(item => {
      const copy = { ...item }
      delete copy.revenueCents
      return copy
    }),
    totalSold: soldIds.length,
    categories: [...categories.values()]
      .sort((a, b) => b.revenueCents - a.revenueCents)
      .map(({ revenueCents, ...category }) => ({ ...category, revenue: toMoney(revenueCents) })),
    unsold: {
      count: unsoldCount,
      items: unsold.map(product => ({
        productId: product._id,
        title: product.title,
        category: product.categoria || 'Sin categoría',
      })),
    },
  }
}

/**
 * Quién compró en el período: cuántos compraban por primera vez y cuántos volvían, los que
 * más gastaron, y cada cuántos días vuelve a comprar quien compra más de una vez.
 */
const getCustomerReport = async (tenantId, range, { limit = REPORT_TOP_LIMIT } = {}) => {
  const tenantObjectId = new mongoose.Types.ObjectId(tenantId)

  const rows = await Order.aggregate([
    { $match: paidOrdersMatch(tenantId, range) },
    { $sort: { createdAt: 1 } },
    {
      $group: {
        _id: '$orderby',
        orders: { $sum: 1 },
        spentCents: { $sum: ORDER_NET_CENTS },
        lastOrderAt: { $last: '$createdAt' },
        firstname: { $last: '$customerSnapshot.firstname' },
        lastname: { $last: '$customerSnapshot.lastname' },
        email: { $last: '$customerSnapshot.email' },
      },
    },
    { $sort: { spentCents: -1 } },
  ])

  const customerIds = rows.map(row => row._id)

  // Historia completa de esos clientes: para saber si ya habían comprado antes y cada
  // cuánto vuelven. Solo fechas, y solo de quienes compraron en el período.
  const history = customerIds.length
    ? await Order.aggregate([
        {
          $match: {
            tenantId: tenantObjectId,
            orderby: { $in: customerIds },
            paymentStatus: { $in: PAID_PAYMENT_STATUSES },
            orderStatus: { $in: ACTIVE_ORDER_STATUSES },
            isDeleted: false,
            createdAt: { $lte: range.end },
          },
        },
        { $sort: { createdAt: 1 } },
        { $group: { _id: '$orderby', dates: { $push: '$createdAt' } } },
      ])
    : []

  let returning = 0
  let gapsDays = 0
  let gapsCount = 0
  const firstOrderById = new Map()

  for (const { _id, dates } of history) {
    firstOrderById.set(String(_id), dates[0])
    if (dates[0] < range.start) returning += 1
    for (let index = 1; index < dates.length; index += 1) {
      gapsDays += (dates[index] - dates[index - 1]) / DAY_MS
      gapsCount += 1
    }
  }

  const all = rows.map(row => ({
    customerId: row._id,
    name: [row.firstname, row.lastname].filter(Boolean).join(' ') || 'Sin nombre',
    email: row.email || '',
    orders: row.orders,
    spent: toMoney(row.spentCents),
    lastOrderAt: row.lastOrderAt,
    firstOrderAt: firstOrderById.get(String(row._id)) || null,
  }))

  return {
    all,
    total: rows.length,
    new: rows.length - returning,
    returning,
    returningRate: rows.length ? Number(((returning / rows.length) * 100).toFixed(1)) : 0,
    averageDaysBetweenOrders: gapsCount ? Number((gapsDays / gapsCount).toFixed(1)) : null,
    top: all.slice(0, limit),
  }
}

/** Los tres reportes de pantalla para un período. */
export const getAdvancedReports = async (tenantId, range) => {
  const [comparison, products, customers] = await Promise.all([
    getPeriodComparison(tenantId, range),
    getProductSales(tenantId, range),
    getCustomerReport(tenantId, range),
  ])

  // `all` es para exportar: en pantalla alcanzan los primeros.
  delete products.all
  delete customers.all

  return {
    range: { from: reportDayString(range.start), to: reportDayString(range.end) },
    comparison,
    products,
    customers,
  }
}

// ─── Exportación ────────────────────────────────────────────────────────────
//
// CSV con punto y coma y BOM: es lo que el Excel en castellano abre directo, con acentos y
// columnas separadas. Los importes van con coma decimal por lo mismo.

export const REPORT_EXPORT_TYPES = Object.freeze(['pedidos', 'productos', 'clientes'])
const REPORT_EXPORT_MAX_ROWS = 20000

const csvCell = value => {
  let text = value === null || value === undefined ? '' : String(value)
  // Una celda que empieza con estos caracteres Excel la ejecuta como fórmula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[";\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

const csvMoney = value =>
  Number(value || 0)
    .toFixed(2)
    .replace('.', ',')

const csvDate = value => (value ? reportDayString(new Date(value)) : '')

// La marca de orden de bytes: sin ella Excel abre el archivo como Latin-1 y rompe los acentos.
const UTF8_BOM = String.fromCharCode(0xfeff)

const toCsv = (header, rows) =>
  `${UTF8_BOM}${[header, ...rows].map(row => row.map(csvCell).join(';')).join('\r\n')}\r\n`

const ORDER_STATUS_LABELS = {
  processing: 'En preparación',
  shipped: 'Enviado',
  delivered: 'Entregado',
}

export const buildReportCsv = async (tenantId, range, type) => {
  if (type === 'productos') {
    const { all } = await getProductSales(tenantId, range)
    return toCsv(
      ['Producto', 'Categoría', 'Unidades', 'Pedidos', 'Ingresos'],
      all.map(item => [item.title, item.category, item.units, item.orders, csvMoney(item.revenue)]),
    )
  }

  if (type === 'clientes') {
    const { all } = await getCustomerReport(tenantId, range)
    return toCsv(
      ['Cliente', 'Correo', 'Pedidos', 'Gastado', 'Primera compra', 'Última compra'],
      all.map(customer => [
        customer.name,
        customer.email,
        customer.orders,
        csvMoney(customer.spent),
        csvDate(customer.firstOrderAt),
        csvDate(customer.lastOrderAt),
      ]),
    )
  }

  if (type === 'pedidos') {
    // Cortar en silencio dejaría un archivo que parece completo y no lo está.
    const total = await Order.countDocuments(paidOrdersMatch(tenantId, range)).setOptions({
      tenantId,
    })
    if (total > REPORT_EXPORT_MAX_ROWS) {
      throw reportError(
        `El período tiene ${total} pedidos y el archivo admite hasta ${REPORT_EXPORT_MAX_ROWS}. Elegí un período más corto.`,
      )
    }

    const orders = await Order.find(paidOrdersMatch(tenantId, range))
      .select(
        'createdAt customerSnapshot orderStatus paymentIntent.amountCents paymentIntent.refundedAmountCents products.count products.quantity coupon.code',
      )
      .sort({ createdAt: 1 })
      .limit(REPORT_EXPORT_MAX_ROWS)
      .setOptions({ tenantId })
      .lean()

    return toCsv(
      [
        'Fecha',
        'Pedido',
        'Cliente',
        'Correo',
        'Estado',
        'Unidades',
        'Cupón',
        'Total cobrado',
        'Reembolsado',
      ],
      orders.map(order => [
        csvDate(order.createdAt),
        String(order._id).slice(-8).toUpperCase(),
        [order.customerSnapshot?.firstname, order.customerSnapshot?.lastname]
          .filter(Boolean)
          .join(' '),
        order.customerSnapshot?.email || '',
        ORDER_STATUS_LABELS[order.orderStatus] || order.orderStatus,
        (order.products || []).reduce((sum, line) => sum + (line.count ?? line.quantity ?? 1), 0),
        order.coupon?.code || '',
        csvMoney(toMoney(order.paymentIntent?.amountCents)),
        csvMoney(toMoney(order.paymentIntent?.refundedAmountCents)),
      ]),
    )
  }

  throw reportError('Tipo de exportación desconocido.')
}
