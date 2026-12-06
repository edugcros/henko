import { jest } from '@jest/globals'
import mongoose from 'mongoose'
import { crearMongoEnMemoria } from './testDB.js'

const { default: AiFxRateSnapshot } = await import('../models/aiFxRateSnapshotModel.js')
const { getBcraUsdArsQuote } = await import('../services/ai/aiExchangeRateService.js')
const { default: logger } = await import('../../config/logger.js')

let mongod
const originalFetch = globalThis.fetch

const futureUtcDate = daysAhead => {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() + daysAhead)
  date.setUTCHours(23, 59, 59, 999)
  return date
}

const shiftedDateKey = (date, days) => {
  const shifted = new Date(date)
  shifted.setUTCDate(shifted.getUTCDate() + days)
  return shifted.toISOString().slice(0, 10)
}

beforeAll(async () => {
  mongod = await crearMongoEnMemoria()
  await mongoose.connect(mongod.getUri())
  await AiFxRateSnapshot.init()
}, 180000)

afterAll(async () => {
  globalThis.fetch = originalFetch
  await mongoose.disconnect()
  await mongod.stop()
})

beforeEach(async () => {
  await AiFxRateSnapshot.deleteMany({})
  globalThis.fetch = jest.fn()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  jest.restoreAllMocks()
})

// El evento de lectura es el que dice si se usó el respaldo.
const fallbackUsedEnElLog = infoSpy =>
  infoSpy.mock.calls.find(
    ([mensaje]) => mensaje === '[AI FX] Cotización USD/ARS obtenida del BCRA',
  )?.[1]?.fallbackUsed

describe('getBcraUsdArsQuote', () => {
  test('consulta REF, valida la respuesta y guarda snapshots por fecha efectiva', async () => {
    const infoSpy = jest.spyOn(logger, 'info')
    globalThis.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 0,
        results: [
          {
            fecha: '2026-10-29',
            detalle: [{ codigoMoneda: 'REF', tipoCotizacion: 1514.2, tipoPase: 0 }],
          },
          {
            fecha: '2026-10-30',
            detalle: [{ codigoMoneda: 'REF', tipoCotizacion: 1515.8766, tipoPase: 0 }],
          },
        ],
      }),
    })

    const quote = await getBcraUsdArsQuote({
      asOf: new Date('2026-10-31T23:59:59.999Z'),
    })

    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    const requestedUrl = new URL(globalThis.fetch.mock.calls[0][0])
    expect(requestedUrl.pathname).toBe(
      '/estadisticascambiarias/v1.0/Cotizaciones/REF',
    )
    expect(requestedUrl.searchParams.get('fechaHasta')).toBe('2026-10-31')
    expect(quote).toMatchObject({
      rate: 1515.8766,
      baseCurrency: 'USD',
      quoteCurrency: 'ARS',
      source: 'bcra_api',
      sourceCode: 'REF',
      rateType: 'comunicacion_a_3500_reference',
      effectiveDate: '2026-10-30',
      historical: true,
      verified: true,
    })

    const snapshots = await AiFxRateSnapshot.find({ sourceCode: 'REF' }).lean()
    expect(snapshots).toHaveLength(2)
    expect(snapshots.map(row => row.dateKey)).toEqual(['2026-10-29', '2026-10-30'])
    expect(snapshots[1].rate).toBe(1515.8766)
    expect(fallbackUsedEnElLog(infoSpy)).toBe(false)
  })

  test('un período histórico reutiliza el snapshot guardado y no vuelve a consultar BCRA', async () => {
    await AiFxRateSnapshot.create({
      _id: 'BCRA:REF:2026-10-30',
      dateKey: '2026-10-30',
      source: 'bcra_api',
      sourceCode: 'REF',
      baseCurrency: 'USD',
      quoteCurrency: 'ARS',
      rateType: 'comunicacion_a_3500_reference',
      rate: 1515.8766,
      sourceUrl: 'https://api.bcra.gob.ar/estadisticascambiarias/v1.0/Cotizaciones/REF',
      capturedAt: new Date('2026-10-31T00:01:00.000Z'),
    })

    const quote = await getBcraUsdArsQuote({
      asOf: new Date('2026-11-01T23:59:59.999Z'),
    })

    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(quote.rate).toBe(1515.8766)
    expect(quote.effectiveDate).toBe('2026-10-30')
    expect(quote.capturedAt).toEqual(new Date('2026-10-31T00:01:00.000Z'))
  })

  test('acepta el status 200 del formato legacy sin relajar la validación de resultados', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 200,
        results: [
          {
            fecha: '2026-11-02',
            detalle: [{ codigoMoneda: 'REF', tipoCotizacion: 1642.75, tipoPase: 0 }],
          },
        ],
      }),
    })

    const quote = await getBcraUsdArsQuote({
      asOf: new Date('2026-11-03T23:59:59.999Z'),
    })

    expect(quote).toMatchObject({
      rate: 1642.75,
      source: 'bcra_api',
      sourceCode: 'REF',
      effectiveDate: '2026-11-02',
    })
    expect(await AiFxRateSnapshot.countDocuments()).toBe(1)
  })

  test('marca como no verificada una cotización oficial cuya fecha efectiva supera siete días', async () => {
    const asOf = new Date()
    const effectiveDate = new Date(asOf)
    effectiveDate.setUTCDate(effectiveDate.getUTCDate() - 15)

    globalThis.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 0,
        results: [
          {
            fecha: effectiveDate.toISOString().slice(0, 10),
            detalle: [{ codigoMoneda: 'REF', tipoCotizacion: 1500, tipoPase: 0 }],
          },
        ],
      }),
    })

    const quote = await getBcraUsdArsQuote({ asOf })

    expect(quote.rate).toBe(1500)
    expect(quote.effectiveAgeDays).toBe(15)
    expect(quote.maxEffectiveAgeDays).toBe(7)
    expect(quote.stale).toBe(true)
    expect(quote.verified).toBe(false)
  })

  test('normaliza el objeto results del formato legacy status 200', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 200,
        results: {
          fecha: '2026-11-03',
          detalle: [{ codigoMoneda: 'REF', tipoCotizacion: 1643.25, tipoPase: 0 }],
        },
      }),
    })

    const quote = await getBcraUsdArsQuote({
      asOf: new Date('2026-11-04T23:59:59.999Z'),
    })

    expect(quote).toMatchObject({
      rate: 1643.25,
      source: 'bcra_api',
      sourceCode: 'REF',
      effectiveDate: '2026-11-03',
      verified: true,
    })
    expect(await AiFxRateSnapshot.countDocuments()).toBe(1)
  })

  test('rechaza respuestas HTTP fallidas y no registra cotizaciones inventadas', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 503,
    })

    await expect(
      getBcraUsdArsQuote({
        asOf: new Date('2026-10-15T12:00:00.000Z'),
      }),
    ).rejects.toThrow('BCRA respondió HTTP 503')

    expect(await AiFxRateSnapshot.countDocuments()).toBe(0)
  })

  test('rechaza valores de cotización cero o no numéricos', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 0,
        results: [
          {
            fecha: '2026-10-14',
            detalle: [{ codigoMoneda: 'REF', tipoCotizacion: 0 }],
          },
          {
            fecha: '2026-10-15',
            detalle: [{ codigoMoneda: 'REF', tipoCotizacion: 'no-es-un-numero' }],
          },
        ],
      }),
    })

    await expect(
      getBcraUsdArsQuote({
        asOf: new Date('2026-10-15T23:59:59.999Z'),
      }),
    ).rejects.toThrow('BCRA no publicó una cotización REF')

    expect(await AiFxRateSnapshot.countDocuments()).toBe(0)
  })

  test('usa Monetarias v4 variable 5 cuando Cambiarias v1 devuelve una respuesta inválida', async () => {
    const infoSpy = jest.spyOn(logger, 'info')
    const asOf = futureUtcDate(3)
    const latestDate = shiftedDateKey(asOf, -1)
    const previousDate = shiftedDateKey(asOf, -2)

    globalThis.fetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 0, results: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 0,
          results: [
            {
              idVariable: 5,
              detalle: [
                { fecha: previousDate, valor: 1610.25 },
                { fecha: latestDate, valor: 1611.2345 },
              ],
            },
          ],
        }),
      })

    const quote = await getBcraUsdArsQuote({ asOf })

    expect(globalThis.fetch).toHaveBeenCalledTimes(2)
    const fallbackUrl = new URL(globalThis.fetch.mock.calls[1][0])
    expect(fallbackUrl.pathname).toBe('/estadisticas/v4.0/Monetarias/5')
    expect(fallbackUrl.searchParams.get('Hasta')).toBe(
      new Date(asOf.toISOString().slice(0, 10) + 'T00:00:00.000Z').toISOString(),
    )
    expect(quote).toMatchObject({
      rate: 1611.2345,
      source: 'bcra_api',
      sourceCode: 'REF',
      rateType: 'comunicacion_a_3500_reference',
      effectiveDate: latestDate,
      verified: true,
    })

    const snapshot = await AiFxRateSnapshot.findOne({
      _id: 'BCRA:REF:' + latestDate,
    }).lean()
    expect(snapshot.sourceUrl).toContain('/estadisticas/v4.0/Monetarias/5')
    expect(fallbackUsedEnElLog(infoSpy)).toBe(true)
  })

  test('rechaza Monetarias v4 si el BCRA devuelve una serie con otro idVariable', async () => {
    const warnSpy = jest.spyOn(logger, 'warn')
    const asOf = futureUtcDate(4)

    globalThis.fetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 0, results: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 0,
          results: [
            {
              idVariable: 7,
              detalle: [{ fecha: shiftedDateKey(asOf, -1), valor: 1611.2345 }],
            },
          ],
        }),
      })

    await expect(getBcraUsdArsQuote({ asOf })).rejects.toThrow(
      'La API monetaria del BCRA no devolvió la serie esperada',
    )

    expect(await AiFxRateSnapshot.countDocuments()).toBe(0)
    // El log dice qué serie llegó, no solo que no era la esperada.
    const [, detalle] = warnSpy.mock.calls.find(([mensaje]) =>
      mensaje.startsWith('[AI FX] Fallaron las dos fuentes BCRA'),
    )
    expect(detalle.fallbackError).toMatchObject({
      code: 'BCRA_UNEXPECTED_VARIABLE',
      expectedVariableId: 5,
      receivedVariableIds: [7],
    })
  })

  test('conserva el último snapshot verificado si ambas fuentes externas fallan', async () => {
    const asOf = futureUtcDate(5)
    const snapshotDate = shiftedDateKey(asOf, -2)

    await AiFxRateSnapshot.create({
      _id: 'BCRA:REF:' + snapshotDate,
      dateKey: snapshotDate,
      source: 'bcra_api',
      sourceCode: 'REF',
      baseCurrency: 'USD',
      quoteCurrency: 'ARS',
      rateType: 'comunicacion_a_3500_reference',
      rate: 1608.75,
      sourceUrl: 'https://api.bcra.gob.ar/estadisticas/v4.0/Monetarias/5',
      capturedAt: new Date(),
    })

    globalThis.fetch
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 502 })

    const quote = await getBcraUsdArsQuote({ asOf })

    expect(globalThis.fetch).toHaveBeenCalledTimes(2)
    expect(quote).toMatchObject({
      rate: 1608.75,
      effectiveDate: snapshotDate,
      effectiveAgeDays: 2,
      stale: false,
      verified: true,
    })
  })
})
