// Regresión del control fail-closed para los escapes del aislamiento multi-tenant.

import mongoose from 'mongoose'
import { crearMongoEnMemoria } from './testDB.js'
import { jest } from '@jest/globals'

const TENANT_A = new mongoose.Types.ObjectId()
const TENANT_B = new mongoose.Types.ObjectId()

let mongod
let Nota
let runWithTenantContext

beforeAll(async () => {
  mongod = await crearMongoEnMemoria()
  await mongoose.connect(mongod.getUri())

  const { tenantPlugin } = await import('../models/tenantPlugin.js')
  ;({ runWithTenantContext } = await import('../utils/tenantRequestContext.js'))

  const schema = new mongoose.Schema({ titulo: String })
  schema.plugin(tenantPlugin)
  Nota = mongoose.model('NotaDePruebaBypassSeguro', schema)
}, 60_000)

afterAll(async () => {
  await mongoose.disconnect()
  await mongod?.stop()
})

beforeEach(async () => {
  await Nota.collection.deleteMany({})
  await Nota.collection.insertMany([
    { tenantId: TENANT_A, titulo: 'de A' },
    { tenantId: TENANT_B, titulo: 'de B' },
  ])
})

const enRequestDe = (tenantId, fn) =>
  runWithTenantContext({ tenantId }, async () => await fn())

const rechazoDeBypass = { code: 'TENANT_BYPASS_UNAUTHORIZED' }

describe('tenantPlugin · bypass fail-closed', () => {
  test('rechaza ignoreTenant sin scope registrado dentro de una request', async () => {
    await expect(
      enRequestDe(TENANT_A, () => Nota.find({}).setOptions({ ignoreTenant: true })),
    ).rejects.toMatchObject(rechazoDeBypass)
  })

  test('un platformScope arbitrario no autoriza un modelo ajeno', async () => {
    await expect(
      enRequestDe(TENANT_A, () =>
        Nota.find({}).setOptions({
          ignoreTenant: true,
          platformScope: 'platform:reporte-de-gasto-ia',
        }),
      ),
    ).rejects.toMatchObject(rechazoDeBypass)
  })

  test('un scope vacío o desconocido también se rechaza', async () => {
    await expect(
      enRequestDe(TENANT_A, () =>
        Nota.find({}).setOptions({ ignoreTenant: true, platformScope: '   ' }),
      ),
    ).rejects.toMatchObject(rechazoDeBypass)
  })

  test('skipTenant no ofrece una segunda vía para escapar', async () => {
    await expect(
      enRequestDe(TENANT_A, () => Nota.find({}).setOptions({ skipTenant: true })),
    ).rejects.toMatchObject(rechazoDeBypass)
  })

  test('las agregaciones también validan modelo, operación y scope', async () => {
    await expect(
      enRequestDe(TENANT_A, () =>
        Nota.aggregate([{ $group: { _id: '$tenantId' } }]).option({
          ignoreTenant: true,
          platformScope: 'platform:reporte-de-gasto-ia',
        }),
      ),
    ).rejects.toMatchObject(rechazoDeBypass)
  })

  test('insertMany no permite introducir documentos cross-tenant mediante bypass', async () => {
    await expect(
      enRequestDe(TENANT_A, () =>
        Nota.insertMany([{ tenantId: TENANT_B, titulo: 'otra' }], {
          ignoreTenant: true,
          platformScope: 'platform:migracion',
        }),
      ),
    ).rejects.toMatchObject(rechazoDeBypass)
  })

  test('updateMany tampoco acepta una etiqueta libre como autorización', async () => {
    await expect(
      enRequestDe(TENANT_A, () =>
        Nota.updateMany({}, { $set: { titulo: 'x' } }).setOptions({
          ignoreTenant: true,
          platformScope: 'worker:algo',
        }),
      ),
    ).rejects.toMatchObject(rechazoDeBypass)
  })

  test('un bypass sin tenant context también necesita scope explícito', async () => {
    await expect(
      Nota.find({}).setOptions({ ignoreTenant: true }),
    ).rejects.toMatchObject(rechazoDeBypass)
  })

  test('un scope exclusivo de tests solo funciona con NODE_ENV=test', async () => {
    const original = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'

    try {
      await expect(
        Nota.find({}).setOptions({
          ignoreTenant: true,
          platformScope: 'test:fixture-cleanup',
        }),
      ).rejects.toMatchObject(rechazoDeBypass)
    } finally {
      process.env.NODE_ENV = original
    }
  })

  test('el scope de fixture permite preparar el caso, pero no saltar el guard de save', async () => {
    const ajena = await Nota.findOne({ tenantId: TENANT_B }).setOptions({
      ignoreTenant: true,
      platformScope: 'test:fixture-cleanup',
    })

    await expect(
      enRequestDe(TENANT_A, async () => {
        ajena.titulo = 'intento de escritura cruzada'
        await ajena.save({ tenantId: TENANT_B })
      }),
    ).rejects.toMatchObject({ code: 'TENANT_MISMATCH' })

    const enBase = await Nota.collection.findOne({ tenantId: TENANT_B })
    expect(enBase.titulo).toBe('de B')
  })

  test('una consulta normal sigue aislada por tenant', async () => {
    const filas = await enRequestDe(TENANT_A, () => Nota.find({}))

    expect(filas).toHaveLength(1)
    expect(filas[0].titulo).toBe('de A')
  })
})
