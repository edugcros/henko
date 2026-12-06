import AiFxRateSnapshot from '../../models/aiFxRateSnapshotModel.js'
import logger from '../../../config/logger.js'

const BCRA_API_BASE = 'https://api.bcra.gob.ar/estadisticascambiarias/v1.0'
const BCRA_MONETARY_API_BASE = 'https://api.bcra.gob.ar/estadisticas/v4.0'
const BCRA_DOCS_URL = 'https://www.bcra.gob.ar/apis-banco-central/'
const DEFAULT_SOURCE_CODE = 'REF'
// Serie 5: tipo de cambio mayorista de referencia, Comunicación A 3500.
const BCRA_A3500_VARIABLE_ID = 5
const LOOKBACK_DAYS = 45
const MAX_EFFECTIVE_AGE_DAYS = 7
const REQUEST_TIMEOUT_MS = 8000
const CURRENT_QUOTE_CACHE_TTL_MS = 5 * 60 * 1000

const currentQuoteCache = new Map()

const toDate = value => {
  const date = value instanceof Date ? new Date(value) : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new TypeError('La fecha de cotización debe ser válida')
  }
  return date
}

const dateKey = value => toDate(value).toISOString().slice(0, 10)

const shiftDate = (date, days) => {
  const copy = toDate(date)
  copy.setUTCDate(copy.getUTCDate() + days)
  return copy
}

const normalizeResults = value => {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') return [value]
  return null
}

// Solo se registran forma y metadatos técnicos. Nunca se vuelca el body completo
// del proveedor a logs.
const getPayloadDiagnostics = payload => {
  const results = payload?.results
  return {
    payloadType: Array.isArray(payload) ? 'array' : payload === null ? 'null' : typeof payload,
    payloadStatus: payload?.status ?? null,
    resultsType: Array.isArray(results)
      ? 'array'
      : results === null
        ? 'null'
        : typeof results,
    resultsCount: Array.isArray(results)
      ? results.length
      : results && typeof results === 'object'
        ? 1
        : 0,
    topLevelKeys:
      payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 8) : [],
  }
}

const createBcraError = (code, message, diagnostics = {}) =>
  Object.assign(new Error(message), { code, diagnostics })

const describeBcraError = error => ({
  code: error?.code || error?.name || 'BCRA_UNKNOWN_ERROR',
  httpStatus: error?.diagnostics?.httpStatus ?? null,
  payloadStatus: error?.diagnostics?.payloadStatus ?? null,
  resultsType: error?.diagnostics?.resultsType ?? null,
  resultsCount: error?.diagnostics?.resultsCount ?? null,
  topLevelKeys: error?.diagnostics?.topLevelKeys ?? [],
  causeName: error?.diagnostics?.causeName ?? null,
  // Solo viene cuando el respaldo devolvió otra serie: es lo que hace falta
  // para saber qué variable llegó en lugar de la 5.
  expectedVariableId: error?.diagnostics?.expectedVariableId ?? null,
  receivedVariableIds: error?.diagnostics?.receivedVariableIds ?? null,
})

const fetchBcraJson = async (url, endpointLabel) => {
  let response

  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw createBcraError(
      'BCRA_REQUEST_FAILED',
      'No se pudo conectar con el endpoint ' + endpointLabel + ' del BCRA',
      { causeName: error?.name || 'Error' },
    )
  }

  if (!response.ok) {
    throw createBcraError(
      'BCRA_HTTP_ERROR',
      'BCRA respondió HTTP ' + response.status + ' al consultar ' + endpointLabel,
      { httpStatus: response.status },
    )
  }

  try {
    return await response.json()
  } catch (error) {
    throw createBcraError(
      'BCRA_INVALID_JSON',
      'BCRA devolvió JSON inválido al consultar ' + endpointLabel,
      {
        httpStatus: response.status,
        causeName: error?.name || 'SyntaxError',
      },
    )
  }
}

const getValidatedResults = (payload, endpointLabel) => {
  const results = normalizeResults(payload?.results)
  const status = Number(payload?.status)

  if (![0, 200].includes(status) || !results?.length) {
    throw createBcraError(
      'BCRA_INVALID_RESPONSE',
      'La API del BCRA devolvió una estructura inválida en ' + endpointLabel,
      getPayloadDiagnostics(payload),
    )
  }

  return results
}

const isValidDateKey = value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(value + 'T00:00:00.000Z')
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

const parseBcraResults = (payload, sourceCode) => {
  const results = getValidatedResults(payload, 'Estadísticas Cambiarias v1.0')
  return results
    .map(row => {
      const effectiveDate = String(row?.fecha || '')
      const detail = Array.isArray(row?.detalle)
        ? row.detalle.find(item => String(item?.codigoMoneda || '').toUpperCase() === sourceCode)
        : null
      const rate = Number(detail?.tipoCotizacion)

      if (!isValidDateKey(effectiveDate) || !Number.isFinite(rate) || rate <= 0) {
        return null
      }

      return { effectiveDate, rate }
    })
    .filter(Boolean)
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
}

const parseBcraMonetaryResults = (payload, expectedVariableId) => {
  const results = getValidatedResults(payload, 'Estadísticas Monetarias v4.0')
  const series = results.find(row => Number(row?.idVariable) === expectedVariableId)

  if (!series) {
    throw createBcraError(
      'BCRA_UNEXPECTED_VARIABLE',
      'La API monetaria del BCRA no devolvió la serie esperada',
      {
        ...getPayloadDiagnostics(payload),
        expectedVariableId,
        receivedVariableIds: results
          .map(row => Number(row?.idVariable))
          .filter(Number.isInteger)
          .slice(0, 10),
      },
    )
  }

  return (Array.isArray(series.detalle) ? series.detalle : [])
    .map(row => {
      const effectiveDate = String(row?.fecha || '')
      const rate = Number(row?.valor)

      if (!isValidDateKey(effectiveDate) || !Number.isFinite(rate) || rate <= 0) {
        return null
      }

      return { effectiveDate, rate }
    })
    .filter(Boolean)
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
}

const saveSnapshots = async ({ rows, sourceCode, sourceUrl, capturedAt }) => {
  if (!rows.length) return

  await AiFxRateSnapshot.bulkWrite(
    rows.map(row => ({
      updateOne: {
        filter: { _id: 'BCRA:' + sourceCode + ':' + row.effectiveDate },
        // Primer valor observado por fecha efectiva: un snapshot histórico
        // no se reescribe si el BCRA revisa posteriormente una serie publicada.
        // Una corrección explícita requeriría un proceso de auditoría separado.
        update: {
          $setOnInsert: {
            dateKey: row.effectiveDate,
            source: 'bcra_api',
            sourceCode,
            baseCurrency: 'USD',
            quoteCurrency: 'ARS',
            rateType:
              sourceCode === 'REF'
                ? 'comunicacion_a_3500_reference'
                : 'bcra_currency_quote',
            rate: row.rate,
            sourceUrl,
            capturedAt,
          },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  )
}

const toQuote = (snapshot, { asOf = new Date() } = {}) => {
  const effectiveAt = new Date(snapshot.dateKey + 'T00:00:00.000Z')
  const targetAt = new Date(dateKey(asOf) + 'T00:00:00.000Z')
  const effectiveAgeDays = Math.max(
    0,
    Math.floor((targetAt.getTime() - effectiveAt.getTime()) / (24 * 60 * 60 * 1000)),
  )
  const stale = effectiveAgeDays > MAX_EFFECTIVE_AGE_DAYS

  return {
    rate: Number(snapshot.rate),
    baseCurrency: snapshot.baseCurrency || 'USD',
    quoteCurrency: snapshot.quoteCurrency || 'ARS',
    source: snapshot.source || 'bcra_api',
    sourceCode: snapshot.sourceCode || DEFAULT_SOURCE_CODE,
    sourceUrl: snapshot.sourceUrl || BCRA_DOCS_URL,
    rateType: snapshot.rateType || 'bcra_currency_quote',
    effectiveDate: snapshot.dateKey,
    effectiveAgeDays,
    maxEffectiveAgeDays: MAX_EFFECTIVE_AGE_DAYS,
    stale,
    capturedAt: snapshot.capturedAt || snapshot.createdAt || null,
    changedBy: null,
    reason:
      snapshot.sourceCode === 'REF'
        ? 'Tipo de cambio de referencia BCRA, Comunicación A 3500 (mayorista).'
        : 'Cotización publicada por el BCRA.',
    historical: true,
    // La fuente puede ser oficial y, aun así, demasiado antigua para presentarse
    // como una cotización operativa vigente.
    verified: !stale,
  }
}

const getLastKnownGoodQuote = async ({ targetDate, targetKey }) => {
  const minimumDate = dateKey(shiftDate(targetDate, -MAX_EFFECTIVE_AGE_DAYS))
  const snapshot = await AiFxRateSnapshot.findOne({
    source: 'bcra_api',
    sourceCode: DEFAULT_SOURCE_CODE,
    dateKey: { $gte: minimumDate, $lte: targetKey },
  })
    .sort({ dateKey: -1 })
    .lean()

  if (!snapshot) return null
  const quote = toQuote(snapshot, { asOf: targetDate })
  return quote.verified ? quote : null
}

/**
 * Obtiene USD→ARS desde el BCRA y conserva snapshots por fecha efectiva.
 *
 * Fuente primaria: Estadísticas Cambiarias v1.0, moneda REF.
 * Respaldo independiente: Estadísticas Monetarias v4.0, variable 5, que publica
 * el tipo de cambio mayorista de referencia de la Comunicación A 3500.
 *
 * Ambas rutas se normalizan a la misma serie económica. La respuesta v4 se acepta
 * únicamente si idVariable coincide exactamente con la variable configurada.
 */
export const getBcraUsdArsQuote = async ({ asOf = new Date() } = {}) => {
  const targetDate = toDate(asOf)
  const targetKey = dateKey(targetDate)
  const code = DEFAULT_SOURCE_CODE

  const lowerBound = dateKey(shiftDate(targetDate, -LOOKBACK_DAYS))
  const todayKey = dateKey(new Date())
  const isHistoricalDate = targetKey < todayKey

  // Los períodos cerrados quedan congelados: una vez guardado el último dato
  // BCRA dentro de la ventana del período, no se vuelve a consultar la serie.
  if (isHistoricalDate) {
    const saved = await AiFxRateSnapshot.findOne({
      source: 'bcra_api',
      sourceCode: code,
      dateKey: { $gte: lowerBound, $lte: targetKey },
    })
      .sort({ dateKey: -1 })
      .lean()

    if (saved) return toQuote(saved, { asOf: targetDate })
  }

  const cacheKey = code + ':' + targetKey
  const cached = currentQuoteCache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < CURRENT_QUOTE_CACHE_TTL_MS) {
    return cached.quote
  }

  const from = dateKey(shiftDate(targetDate, -LOOKBACK_DAYS))
  const primaryUrl = new URL(
    BCRA_API_BASE + '/Cotizaciones/' + encodeURIComponent(code),
  )
  primaryUrl.searchParams.set('fechaDesde', from)
  primaryUrl.searchParams.set('fechaHasta', targetKey)
  primaryUrl.searchParams.set('limit', '100')
  primaryUrl.searchParams.set('offset', '0')

  const capturedAt = new Date()
  let rows
  let sourceUrl
  let selectedEndpoint = 'estadisticas_cambiarias_v1'
  let primaryError

  try {
    const payload = await fetchBcraJson(primaryUrl, 'Estadísticas Cambiarias v1.0')
    rows = parseBcraResults(payload, code).filter(row => row.effectiveDate <= targetKey)

    if (!rows.length) {
      throw createBcraError(
        'BCRA_NO_PUBLISHED_QUOTE',
        'BCRA no publicó una cotización ' + code + ' hasta ' + targetKey,
        getPayloadDiagnostics(payload),
      )
    }

    sourceUrl = primaryUrl.toString()
  } catch (error) {
    primaryError = error

    const fallbackUrl = new URL(
      BCRA_MONETARY_API_BASE + '/Monetarias/' + BCRA_A3500_VARIABLE_ID,
    )
    // La especificación v4 define Desde/Hasta como date-time.
    fallbackUrl.searchParams.set(
      'Desde',
      new Date(from + 'T00:00:00.000Z').toISOString(),
    )
    fallbackUrl.searchParams.set(
      'Hasta',
      new Date(targetKey + 'T00:00:00.000Z').toISOString(),
    )
    fallbackUrl.searchParams.set('Limit', '100')
    fallbackUrl.searchParams.set('Offset', '0')

    try {
      const payload = await fetchBcraJson(
        fallbackUrl,
        'Estadísticas Monetarias v4.0, variable ' + BCRA_A3500_VARIABLE_ID,
      )
      rows = parseBcraMonetaryResults(payload, BCRA_A3500_VARIABLE_ID).filter(
        row => row.effectiveDate <= targetKey,
      )

      if (!rows.length) {
        throw createBcraError(
          'BCRA_NO_PUBLISHED_QUOTE',
          'BCRA no publicó la variable ' + BCRA_A3500_VARIABLE_ID + ' hasta ' + targetKey,
          getPayloadDiagnostics(payload),
        )
      }

      sourceUrl = fallbackUrl.toString()
      selectedEndpoint = 'estadisticas_monetarias_v4_variable_' + BCRA_A3500_VARIABLE_ID
      logger.warn('[AI FX] Falló la fuente cambiaria primaria; se utilizó el respaldo monetario BCRA', {
        primaryEndpoint: 'estadisticascambiarias/v1.0/Cotizaciones/REF',
        primaryError: describeBcraError(primaryError),
        fallbackEndpoint: 'estadisticas/v4.0/Monetarias/' + BCRA_A3500_VARIABLE_ID,
        fallbackVariableId: BCRA_A3500_VARIABLE_ID,
      })
    } catch (fallbackError) {
      let lastKnownGoodQuote = null
      let snapshotLookupError = null

      try {
        lastKnownGoodQuote = await getLastKnownGoodQuote({ targetDate, targetKey })
      } catch (error) {
        snapshotLookupError = error
      }

      if (lastKnownGoodQuote) {
        currentQuoteCache.set(cacheKey, {
          quote: lastKnownGoodQuote,
          cachedAt: Date.now(),
        })
        logger.warn('[AI FX] Ambas fuentes BCRA fallaron; se conserva el último snapshot verificado', {
          primaryError: describeBcraError(primaryError),
          fallbackError: describeBcraError(fallbackError),
          effectiveDate: lastKnownGoodQuote.effectiveDate,
          effectiveAgeDays: lastKnownGoodQuote.effectiveAgeDays,
          verified: lastKnownGoodQuote.verified,
        })
        return lastKnownGoodQuote
      }

      logger.warn('[AI FX] Fallaron las dos fuentes BCRA y no hay snapshot reciente verificable', {
        primaryError: describeBcraError(primaryError),
        fallbackError: describeBcraError(fallbackError),
        snapshotLookupError: snapshotLookupError?.name || null,
      })

      throw createBcraError(
        'BCRA_ALL_SOURCES_FAILED',
        'No se pudo obtener una cotización verificable del BCRA. Fuente primaria: ' +
          primaryError.message +
          '. Respaldo: ' +
          fallbackError.message,
        {
          primaryCode: primaryError.code || primaryError.name,
          fallbackCode: fallbackError.code || fallbackError.name,
        },
      )
    }
  }

  await saveSnapshots({
    rows,
    sourceCode: code,
    sourceUrl,
    capturedAt,
  })

  const latest = rows[rows.length - 1]
  const quote = toQuote({
    dateKey: latest.effectiveDate,
    source: 'bcra_api',
    sourceCode: code,
    baseCurrency: 'USD',
    quoteCurrency: 'ARS',
    rateType: 'comunicacion_a_3500_reference',
    rate: latest.rate,
    sourceUrl,
    capturedAt,
  }, { asOf: targetDate })

  currentQuoteCache.set(cacheKey, { quote, cachedAt: Date.now() })

  logger.info('[AI FX] Cotización USD/ARS obtenida del BCRA', {
    sourceCode: code,
    rate: quote.rate,
    effectiveDate: quote.effectiveDate,
    effectiveAgeDays: quote.effectiveAgeDays,
    verified: quote.verified,
    providerEndpoint: selectedEndpoint,
    fallbackUsed: selectedEndpoint !== 'estadisticas_cambiarias_v1',
    capturedAt: quote.capturedAt,
  })

  return quote
}

export default { getBcraUsdArsQuote }
