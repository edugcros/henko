// Reportes avanzados del plan Profesional: ventas por producto, clientes que vuelven,
// comparación de períodos y exportación a Excel.
//
// Va contra una base real con pedidos cargados a mano: lo que importa es qué pedidos cuenta
// cada reporte (pagados y activos, de este comercio, en el período) y con qué monto.

import request from 'supertest'
import mongoose from 'mongoose'
import app from '../../app.js'
import Order from '../models/orderModel.js'
import Product from '../models/productModel.js'
import Tenant from '../models/tenantModel.js'
import { env } from '../../config/env.js'
import { connectTestDB, disconnectTestDB } from './testDB.js'
import { authHeaders, createTestTenant, createTestUser } from './testSetup.js'

const PERIODO = { from: '2026-11-01', to: '2026-11-30' }
const dia = fecha => new Date(`${fecha}T12:00:00.000-03:00`)

let tienda
let admin
let otraTienda
let productos
let clientes

const linea = (producto, count, subtotalCents) => ({
  product: producto._id,
  count,
  titleSnapshot: producto.title,
  priceCents: Math.round(subtotalCents / count),
  subtotalCents,
})

const pedido = ({
  tenantId = tienda.tenant._id,
  cliente,
  fecha,
  lineas,
  cobrado,
  reembolsado = 0,
  ...resto
}) => ({
  tenantId,
  orderby: cliente.user._id,
  customerSnapshot: {
    firstname: cliente.user.firstname,
    lastname: cliente.user.lastname,
    email: cliente.user.email,
  },
  products: lineas,
  paymentStatus: 'approved',
  orderStatus: 'processing',
  isDeleted: false,
  paymentIntent: { amountCents: cobrado, refundedAmountCents: reembolsado },
  createdAt: dia(fecha),
  updatedAt: dia(fecha),
  ...resto,
})

const pedir = (ruta, { token = admin.token, query = PERIODO } = {}) =>
  request(app)
    .get(`/api/dash${ruta}`)
    .query(query)
    .set(authHeaders({ token, domain: tienda.adminDomain }))

beforeAll(async () => {
  await connectTestDB()

  tienda = await createTestTenant()
  otraTienda = await createTestTenant()
  admin = await createTestUser({ tenantId: tienda.tenant._id, role: 'admin' })
  await Tenant.updateOne({ _id: tienda.tenant._id }, { plan: 'pro' })

  const crearProducto = async (title, categoria) => {
    const { insertedId } = await Product.collection.insertOne({
      tenantId: tienda.tenant._id,
      title,
      categoria,
      status: 'active',
      isDeleted: false,
      createdAt: new Date(),
    })
    return { _id: insertedId, title }
  }

  productos = {
    remera: await crearProducto('Remera', 'Ropa'),
    taza: await crearProducto('Taza', 'Cocina'),
    gorra: await crearProducto('Gorra', 'Ropa'),
  }

  clientes = {
    vuelve: await createTestUser({ tenantId: tienda.tenant._id }),
    nueva: await createTestUser({ tenantId: tienda.tenant._id }),
  }
  await mongoose.connection
    .collection('users')
    .updateOne({ _id: clientes.nueva.user._id }, { $set: { firstname: '=HYPERLINK("x")' } })
  clientes.nueva.user.firstname = '=HYPERLINK("x")'

  const { remera, taza } = productos
  const ajeno = await createTestUser({ tenantId: otraTienda.tenant._id })

  await Order.collection.insertMany([
    // En el período.
    pedido({
      cliente: clientes.vuelve,
      fecha: '2026-11-05',
      lineas: [linea(remera, 2, 2000)],
      cobrado: 2000,
    }),
    pedido({
      cliente: clientes.nueva,
      fecha: '2026-11-10',
      lineas: [linea(remera, 1, 1000), linea(taza, 1, 2000)],
      cobrado: 3000,
      reembolsado: 500,
    }),
    // No cuentan: sin pagar, cancelado, borrado y de otra tienda.
    pedido({
      cliente: clientes.nueva,
      fecha: '2026-11-20',
      lineas: [linea(taza, 5, 10000)],
      cobrado: 10000,
      paymentStatus: 'pending',
      orderStatus: 'open',
    }),
    pedido({
      cliente: clientes.nueva,
      fecha: '2026-11-21',
      lineas: [linea(taza, 5, 10000)],
      cobrado: 10000,
      orderStatus: 'cancelled',
    }),
    pedido({
      cliente: clientes.nueva,
      fecha: '2026-11-22',
      lineas: [linea(taza, 5, 10000)],
      cobrado: 10000,
      isDeleted: true,
    }),
    pedido({
      tenantId: otraTienda.tenant._id,
      cliente: ajeno,
      fecha: '2026-11-06',
      lineas: [linea(taza, 9, 9999)],
      cobrado: 9999,
    }),
    // Antes del período: el período anterior y el mismo mes del año pasado.
    pedido({
      cliente: clientes.vuelve,
      fecha: '2026-10-15',
      lineas: [linea(taza, 1, 1000)],
      cobrado: 1000,
    }),
    pedido({
      cliente: clientes.vuelve,
      fecha: '2025-11-15',
      lineas: [linea(taza, 1, 5000)],
      cobrado: 5000,
    }),
  ])
})

afterAll(async () => {
  await disconnectTestDB()
})

test('en Emprendedor no hay reportes ni exportación', async () => {
  await Tenant.updateOne({ _id: tienda.tenant._id }, { plan: 'starter' })

  try {
    const reportes = await pedir('/reports')
    expect(reportes.statusCode).toBe(403)
    expect(reportes.body.code).toBe('PLAN_REQUIRED')

    const exportar = await pedir('/reports/export', { query: { ...PERIODO, type: 'pedidos' } })
    expect(exportar.statusCode).toBe(403)
  } finally {
    await Tenant.updateOne({ _id: tienda.tenant._id }, { plan: 'pro' })
  }
})

test('compara el período con el anterior y con el año pasado, solo con ventas cobradas', async () => {
  const res = await pedir('/reports')
  expect(res.statusCode).toBe(200)

  const { current, previous, lastYear } = res.body.data.comparison

  // 20 + (30 - 5 reembolsados) = 45, en 2 pedidos de 2 clientes.
  expect(current).toEqual({
    from: '2026-11-01',
    to: '2026-11-30',
    revenue: 45,
    orders: 2,
    averageTicket: 22.5,
    customers: 2,
  })
  expect(previous).toMatchObject({ revenue: 10, orders: 1, change: { revenue: 350, orders: 100 } })
  expect(lastYear).toMatchObject({
    from: '2025-11-01',
    to: '2025-11-30',
    revenue: 50,
    change: { revenue: -10 },
  })
})

test('ventas por producto y por categoría, y lo que no se vendió', async () => {
  const { products } = (await pedir('/reports')).body.data

  expect(products.top.map(p => [p.title, p.category, p.units, p.orders, p.revenue])).toEqual([
    ['Remera', 'Ropa', 3, 2, 30],
    ['Taza', 'Cocina', 1, 1, 20],
  ])
  expect(products.categories.map(c => [c.category, c.units, c.revenue])).toEqual([
    ['Ropa', 3, 30],
    ['Cocina', 1, 20],
  ])
  expect(products.unsold.count).toBe(1)
  expect(products.unsold.items.map(p => p.title)).toEqual(['Gorra'])
})

test('clientes nuevos y que vuelven, y cada cuánto vuelven', async () => {
  const { customers } = (await pedir('/reports')).body.data

  expect(customers).toMatchObject({ total: 2, new: 1, returning: 1, returningRate: 50 })
  expect(customers.top.map(c => [c.email, c.orders, c.spent])).toEqual([
    [clientes.nueva.user.email, 1, 25],
    [clientes.vuelve.user.email, 1, 20],
  ])

  // Solo quien compró más de una vez: del 15/11/2025 al 15/10/2026 y de ahí al 5/11/2026.
  const brechas = [
    (dia('2026-10-15') - dia('2025-11-15')) / 86400000,
    (dia('2026-11-05') - dia('2026-10-15')) / 86400000,
  ]
  expect(customers.averageDaysBetweenOrders).toBeCloseTo((brechas[0] + brechas[1]) / 2, 1)
})

test('exporta pedidos para Excel: punto y coma, coma decimal y acentos', async () => {
  const res = await pedir('/reports/export', { query: { ...PERIODO, type: 'pedidos' } })

  expect(res.statusCode).toBe(200)
  expect(res.headers['content-type']).toContain('text/csv')
  expect(res.headers['content-disposition']).toContain('pedidos-')

  const texto = res.text
  expect(texto.charCodeAt(0)).toBe(0xfeff)

  const filas = texto.slice(1).trim().split('\r\n')
  expect(filas[0]).toBe(
    'Fecha;Pedido;Cliente;Correo;Estado;Unidades;Cupón;Total cobrado;Reembolsado',
  )
  expect(filas).toHaveLength(3)
  expect(filas[1]).toContain('2026-11-05')
  expect(filas[1]).toContain(';En preparación;2;;20,00;0,00')
  expect(filas[2]).toContain(';30,00;5,00')
})

test('una celda que Excel tomaría como fórmula sale como texto', async () => {
  const res = await pedir('/reports/export', { query: { ...PERIODO, type: 'clientes' } })

  expect(res.statusCode).toBe(200)
  expect(res.text).toContain(`"'=HYPERLINK(""x"") User"`)
  expect(res.text).not.toMatch(/;=HYPERLINK|^=HYPERLINK/m)
})

test('exporta productos y rechaza un tipo o unas fechas que no existen', async () => {
  const productos = await pedir('/reports/export', { query: { ...PERIODO, type: 'productos' } })
  expect(productos.text).toContain('Remera;Ropa;3;2;30,00')

  expect((await pedir('/reports/export', { query: { ...PERIODO, type: 'todo' } })).statusCode).toBe(
    400,
  )
  expect(
    (await pedir('/reports', { query: { from: '2026-12-01', to: '2026-11-01' } })).statusCode,
  ).toBe(400)
  expect((await pedir('/reports', { query: { from: '01/11/2026' } })).statusCode).toBe(400)
  // Solo `to`, mal escrito: antes rompía con un 500.
  expect((await pedir('/reports', { query: { to: 'ayer' } })).statusCode).toBe(400)
})

test('los pedidos viejos (productId, quantity, subtotal) cuentan en ventas por producto', async () => {
  const viejos = await createTestTenant()
  const adminViejo = await createTestUser({ tenantId: viejos.tenant._id, role: 'admin' })
  await Tenant.updateOne({ _id: viejos.tenant._id }, { plan: 'pro' })
  const cliente = await createTestUser({ tenantId: viejos.tenant._id })
  const { insertedId: productId } = await Product.collection.insertOne({
    tenantId: viejos.tenant._id,
    title: 'Mate',
    categoria: 'Cocina',
    status: 'active',
    isDeleted: false,
  })

  await Order.collection.insertOne({
    ...pedido({
      tenantId: viejos.tenant._id,
      cliente,
      fecha: '2026-11-08',
      lineas: [],
      cobrado: 4500,
    }),
    products: [{ productId, title: 'Mate', quantity: 3, subtotal: 45 }],
  })

  const res = await request(app)
    .get('/api/dash/reports')
    .query(PERIODO)
    .set(authHeaders({ token: adminViejo.token, domain: viejos.adminDomain }))

  expect(res.body.data.products.top.map(p => [p.title, p.units, p.revenue])).toEqual([
    ['Mate', 3, 45],
  ])

  const csv = await request(app)
    .get('/api/dash/reports/export')
    .query({ ...PERIODO, type: 'pedidos' })
    .set(authHeaders({ token: adminViejo.token, domain: viejos.adminDomain }))
  expect(csv.text).toContain(';En preparación;3;;45,00;0,00')
})

test('la cuenta de Henkart no tiene reportes de tienda, aunque esté exenta de cobro', async () => {
  const anterior = env.publicBaseDomain
  const plataforma = await createTestTenant()
  const adminPlataforma = await createTestUser({ tenantId: plataforma.tenant._id, role: 'admin' })
  env.publicBaseDomain = 'plataforma-reportes.test'

  try {
    await Tenant.updateOne(
      { _id: plataforma.tenant._id },
      {
        plan: 'pro',
        $push: { domains: { hostname: 'plataforma-reportes.test', status: 'active' } },
      },
    )

    const res = await request(app)
      .get('/api/dash/reports')
      .query(PERIODO)
      .set(authHeaders({ token: adminPlataforma.token, domain: plataforma.adminDomain }))

    expect(res.statusCode).toBe(403)
    expect(res.body.code).toBe('PLAN_REQUIRED')
  } finally {
    env.publicBaseDomain = anterior
  }
})

test('un período con más pedidos de los que entran en un archivo se rechaza, no se corta', async () => {
  const grande = await createTestTenant()
  const adminGrande = await createTestUser({ tenantId: grande.tenant._id, role: 'admin' })
  await Tenant.updateOne({ _id: grande.tenant._id }, { plan: 'pro' })
  const cliente = await createTestUser({ tenantId: grande.tenant._id })

  const uno = pedido({
    tenantId: grande.tenant._id,
    cliente,
    fecha: '2026-11-15',
    lineas: [],
    cobrado: 100,
  })
  await Order.collection.insertMany(Array.from({ length: 20001 }, () => ({ ...uno })))

  const res = await request(app)
    .get('/api/dash/reports/export')
    .query({ ...PERIODO, type: 'pedidos' })
    .set(authHeaders({ token: adminGrande.token, domain: grande.adminDomain }))

  expect(res.statusCode).toBe(400)
  expect(res.body.message).toContain('20001 pedidos')
})
