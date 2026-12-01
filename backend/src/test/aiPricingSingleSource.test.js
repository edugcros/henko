// 📁 src/test/aiPricingSingleSource.test.js
//
// Un solo archivo sabe cuánto cuesta la IA.
//
// Antes el costo salía de una tarifa mezclada única
// (AI_COST_USD_PER_1M_TOKENS, 1,3 por defecto) que no separaba entrada de
// salida ni un modelo de otro. Se reemplazó por el catálogo, pero el precio
// POR IMAGEN se había quedado en aiPlanPolicy.js con un 0,02 fijo: un segundo
// lugar que sabía precios.
//
// Dos archivos que saben precios es la forma exacta en que vuelve el problema:
// el que sobra se usa por accidente y nadie nota que los números no coinciden.
// Este archivo existe para que el día que alguien agregue una tarifa en otro
// lado, un test falle.

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const { computeCostUsd, computeImageCostUsd, getAssumedInputRatio, getImagePrice, getModelPrice } =
  await import('../services/ai/aiModelPricing.js')
const { DEFAULT_TEXT_MODEL, resolveTextModel, resolveVisionModel } =
  await import('../services/ai/geminiModels.js')

const SRC = path.resolve('src')

/** Todos los .js del backend, menos los tests y el propio catálogo. */
const archivosDeCodigo = (dir = SRC, acc = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'test') archivosDeCodigo(full, acc)
    } else if (entry.name.endsWith('.js') && entry.name !== 'aiModelPricing.js') {
      acc.push(full)
    }
  }
  return acc
}

/** El código, sin comentarios: una mención histórica no es un calculador. */
const sinComentarios = texto =>
  texto
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter(l => !l.trim().startsWith('//'))
    .join('\n')

describe('precios · una sola fuente', () => {
  test('ningún archivo fuera del catálogo lee una tarifa', () => {
    const culpables = []

    for (const archivo of archivosDeCodigo()) {
      const codigo = sinComentarios(fs.readFileSync(archivo, 'utf8'))

      // Las variables de entorno que definían tarifas alternativas. Que
      // aparezcan en un comentario está bien —explican qué se sacó—; que las
      // LEA el código, no.
      // checkEnv valida la variable de configuración y el piso de seguridad;
      // no calcula ni aplica una tarifa. El catálogo sigue siendo el único
      // lugar que determina el costo de una operación.
      const esValidadorDeEntorno = path.relative(SRC, archivo) === 'scripts/checkEnv.js'
      if (!esValidadorDeEntorno && /AI_COST_USD_PER_1M_TOKENS|AI_COST_USD_PER_IMAGE_EDIT/.test(codigo)) {
        culpables.push(path.relative(SRC, archivo))
      }
    }

    expect(culpables).toEqual([])
  })

  test('el catálogo es el único que divide por millón', () => {
    // La firma de un cálculo de costo por token: dividir por 1.000.000.
    const culpables = []

    for (const archivo of archivosDeCodigo()) {
      const codigo = sinComentarios(fs.readFileSync(archivo, 'utf8'))

      // Se excluyen los usos legítimos: topes y validaciones de rango, que
      // comparan contra un millón pero no calculan plata.
      const divide = /\/\s*(1_000_000|1000000|1e6)\b/.test(codigo)
      if (divide) culpables.push(path.relative(SRC, archivo))
    }

    expect(culpables).toEqual([])
  })
})

describe('precio por imagen · vive en el catálogo y lleva fecha', () => {
  const original = process.env.AI_COST_USD_PER_IMAGE_EDIT
  const originalGeminiImageModel = process.env.GEMINI_IMAGE_MODEL
  const originalGoogleImageModel = process.env.GOOGLE_IMAGE_MODEL

  afterEach(() => {
    if (original === undefined) delete process.env.AI_COST_USD_PER_IMAGE_EDIT
    else process.env.AI_COST_USD_PER_IMAGE_EDIT = original

    if (originalGeminiImageModel === undefined) delete process.env.GEMINI_IMAGE_MODEL
    else process.env.GEMINI_IMAGE_MODEL = originalGeminiImageModel

    if (originalGoogleImageModel === undefined) delete process.env.GOOGLE_IMAGE_MODEL
    else process.env.GOOGLE_IMAGE_MODEL = originalGoogleImageModel
  })

  test('el número no cambió al mudarse', () => {
    // La mudanza es organizativa. Si además cambiara el precio, el gasto de
    // imágenes daría distinto sin que nadie lo haya decidido.
    delete process.env.AI_COST_USD_PER_IMAGE_EDIT

    expect(getImagePrice().perImage).toBe(0.0336)
    expect(computeImageCostUsd(3)).toBeCloseTo(0.1008, 10)
  })

  test('la tarifa Gemini sigue al modelo que realmente se configura', () => {
    delete process.env.AI_COST_USD_PER_IMAGE_EDIT
    delete process.env.GOOGLE_IMAGE_MODEL
    process.env.GEMINI_IMAGE_MODEL = 'gemini-3.1-flash-image'

    const precio = getImagePrice()

    expect(precio.provider).toBe('gemini')
    expect(precio.model).toBe('gemini-3.1-flash-image')
    expect(precio.perImage).toBe(0.067)
    expect(precio.fallback).toBe(false)
  })

  test('Gemini 2.5 Flash Image conserva tarifa histórica y no se ofrece tras su retiro', () => {
    const historico = getImagePrice(
      new Date('2026-10-01T23:59:59.999Z'),
      'gemini',
      'gemini-2.5-flash-image',
    )
    const retirado = getImagePrice(
      new Date('2026-10-02T00:00:00.000Z'),
      'gemini',
      'gemini-2.5-flash-image',
    )

    expect(historico).toMatchObject({ perImage: 0.039, fallback: false })
    expect(retirado).toMatchObject({ perImage: 0.24, fallback: true })
  })

  test('un modelo Gemini no catalogado usa el techo conservador y queda marcado', () => {
    delete process.env.AI_COST_USD_PER_IMAGE_EDIT
    delete process.env.GOOGLE_IMAGE_MODEL
    process.env.GEMINI_IMAGE_MODEL = 'gemini-image-future-model'

    const precio = getImagePrice()

    expect(precio.model).toBe('gemini-image-future-model')
    expect(precio.perImage).toBe(0.24)
    expect(precio.pricingUnit).toBe('unknown_gemini_model_max_4k')
    expect(precio.fallback).toBe(true)
  })

  test('el entorno lo corrige, y se sabe que vino de ahí', () => {
    process.env.AI_COST_USD_PER_IMAGE_EDIT = '0.05'

    const precio = getImagePrice()
    expect(precio.perImage).toBe(0.05)
    // Un número que no salió del catálogo tiene que poder distinguirse cuando
    // alguien audite el gasto.
    expect(precio.source).toBe('env')
  })

  test('un override por debajo de la tarifa oficial se ignora', () => {
    process.env.AI_COST_USD_PER_IMAGE_EDIT = '0.01'
    delete process.env.GEMINI_IMAGE_MODEL
    delete process.env.GOOGLE_IMAGE_MODEL

    const precio = getImagePrice()

    expect(precio.perImage).toBe(0.0336)
    expect(precio.source).toBe('catalog')
    expect(precio.fallback).toBe(false)
  })

  test('una variable de entorno vacía no convierte Gemini Image en gratuito', () => {
    process.env.AI_COST_USD_PER_IMAGE_EDIT = '   '

    const precio = getImagePrice()
    expect(precio.perImage).toBe(0.0336)
    expect(precio.source).toBe('catalog')
  })

  test('Cloudflare se calcula con 57,6 neuronas, no con 58 redondeadas', () => {
    delete process.env.AI_COST_USD_PER_IMAGE_EDIT

    const precio = getImagePrice(new Date(), 'cloudflare')
    expect(precio.estimatedNeurons).toBeCloseTo(57.6, 8)
    expect(precio.perImage).toBeCloseTo(0.0006336, 10)
    expect(precio.model).toBe('@cf/black-forest-labs/flux-1-schnell')
    expect(precio.estimated).toBe(true)
    expect(precio.fallback).toBe(false)
  })

  test('proveedor de imagen desconocido queda marcado como fallback', () => {
    delete process.env.AI_COST_USD_PER_IMAGE_EDIT

    const precio = getImagePrice(new Date(), 'provider-not-configured')
    // El proveedor pedido se conserva para diagnóstico; la tarifa de respaldo
    // pertenece al modelo conocido más caro y queda marcada explícitamente.
    expect(precio.provider).toBe('provider-not-configured')
    expect(precio.model).toBe('gemini-3-pro-image')
    expect(precio.perImage).toBe(0.24)
    expect(precio.fallback).toBe(true)
  })

  test('cantidades que no son cantidades cuestan cero', () => {
    expect(computeImageCostUsd(0)).toBe(0)
    expect(computeImageCostUsd(-2)).toBe(0)
    expect(computeImageCostUsd('tres')).toBe(0)
    expect(computeImageCostUsd(undefined)).toBe(0)
  })
})

describe('las tarifas siguen fechadas', () => {
  test('la duplicación anunciada no repricea el pasado', () => {
    // Es la propiedad que hace confiable la contabilidad histórica.
    const antes = getModelPrice('gemini-3.6-flash', new Date('2026-12-31T00:00:00Z'))
    const despues = getModelPrice('gemini-3.6-flash', new Date('2027-01-02T00:00:00Z'))

    expect(antes.input).toBe(0.75)
    expect(despues.input).toBe(1.5)
  })

  test('un microconsumo conserva precisión sub-microdólar', () => {
    const costo = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 1,
      outputTokens: 0,
    })

    // USD 0,25 por millón: un token equivale a USD 0,00000025.
    // Redondear cada llamada a seis decimales lo convertía en cero.
    expect(costo.costUsd).toBe(0.00000025)
  })

  test('un modelo desconocido se cobra caro, no gratis', () => {
    // Sobreestimar hace que el techo corte antes de tiempo y se note.
    // Subestimar llega en la factura.
    const desconocido = getModelPrice('gemini-9.9-inventado')

    expect(desconocido.fallback).toBe(true)
    expect(desconocido.input).toBeGreaterThan(1)

    const costo = computeCostUsd({
      model: 'gemini-9.9-inventado',
      inputTokens: 1_000_000,
      outputTokens: 0,
    })
    expect(costo.price.fallback).toBe(true)
    expect(costo.costUsd).toBeGreaterThan(1)
  })
})

// ─── El modelo real, no el configurado ──────────────────────────────────────
//
// Medido en producción sobre 122 filas de costo por tokens:
//
//   gemini-3.1-flash-lite   50    ← el configurado en GEMINI_MODEL
//   gemini-3.6-flash        40    ← 3x más caro
//   gemini-3.5-flash-lite   22
//   gemini-3.7-flash         8
//   gemini-3.5-flash         4
//   gemini-3.8-flash         2
//
// 72 de 122 NO son el modelo configurado. Si el costo se calculara con
// GEMINI_MODEL, el 59% del gasto estaría mal — y hacia abajo, que es el error
// que llega en la factura.

describe('costeo · con el modelo que respondió', () => {
  test('la diferencia entre el pedido y el real es real', () => {
    const pedido = computeCostUsd({
      model: 'gemini-3.8-flash',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    })
    const respondio = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    })

    // 0,75+3,75 contra 0,25+1,50. Costear con el equivocado no es un redondeo.
    expect(pedido.costUsd).toBeCloseTo(4.5, 6)
    expect(respondio.costUsd).toBeCloseTo(1.75, 6)
    expect(pedido.costUsd / respondio.costUsd).toBeGreaterThan(2.5)
  })

  test('el modelo inferido ya no prefiere el de imágenes', () => {
    // La precedencia preguntaba primero por GEMINI_IMAGE_MODEL para costear
    // TOKENS. Un llamador que se olvidara del modelo pagaba 3x por un error de
    // orden, no por una decisión.
    // Ahora costea con resolveTextModel, el mismo que usan los servicios.
    const fuente = fs.readFileSync(path.join(SRC, 'services/ai/aiBudgetService.js'), 'utf8')
    const bloque = fuente.slice(
      fuente.indexOf('const getDefaultPricingModel'),
      fuente.indexOf('const resolvePricingModel'),
    )

    expect(bloque).toContain('resolveTextModel()')
    expect(bloque).not.toContain('GEMINI_IMAGE_MODEL')
    expect(
      resolveTextModel({
        GEMINI_MODEL: 'gemini-3.1-flash-lite',
        GEMINI_IMAGE_MODEL: 'gemini-3-pro-image',
      }),
    ).toBe('gemini-3.1-flash-lite')
  })

  test('el análisis de fotos no usa el modelo que GENERA imágenes', () => {
    // GEMINI_IMAGE_MODEL es el generador de fondos (imageAiService). Medido el
    // 01/11/2026 con gemini-3-pro-image: cada análisis de producto lo probaba
    // primero, fallaba y caía al respaldo, y además lo descartaba en la lista
    // de modelos que comparte con la generación de fondos.
    const fuente = fs.readFileSync(path.join(SRC, 'services/aiVisionService.js'), 'utf8')
    expect(fuente).toContain('const MODEL_NAME = resolveVisionModel()')

    const soloImagen = { GEMINI_IMAGE_MODEL: 'gemini-3-pro-image', GOOGLE_IMAGE_MODEL: 'x-image' }
    expect(resolveVisionModel(soloImagen)).toBe(DEFAULT_TEXT_MODEL)
    expect(resolveVisionModel({ ...soloImagen, GEMINI_MODEL: 'gemini-3.6-flash' })).toBe(
      'gemini-3.6-flash',
    )
  })

  test('adivinar el modelo deja marca y no pasa desapercibido', () => {
    // Un costo supuesto que se ve igual que uno medido es peor que no tenerlo.
    const fuente = fs.readFileSync(path.join(SRC, 'services/ai/aiBudgetService.js'), 'utf8')

    expect(fuente).toContain('pricingFallback')
    expect(fuente).toContain('[AI PRICING] Costo calculado con un modelo INFERIDO')
  })
})

describe('pensar es salida, y la salida cuesta 5x', () => {
  // MEDIDO CONTRA LA API, mismo prompt, thinkingBudget 512:
  //
  //   gemini-3.6-flash  prompt 61 · candidates 387 · thoughts 462 · total 910
  //
  // thoughtsTokenCount NO está dentro de candidatesTokenCount y SÍ está dentro
  // de totalTokenCount. Google lo factura a tarifa de salida.
  //
  // Y MEDIDO CONTRA LA BASE DE PRODUCCIÓN: de 122 filas de consumo con
  // desglose, 40 tenían total > entrada + salida. 23.836 tokens de
  // razonamiento sin contar contra 2.910 de salida contados. El costo
  // registrado del histórico era USD 0,459 contra 0,556 reales: 21,2% de
  // menos, con el disyuntor de plataforma decidiendo sobre ese número.

  const RESPUESTA_REAL = {
    model: 'gemini-3.6-flash',
    usageMetadata: {
      promptTokenCount: 61,
      candidatesTokenCount: 387,
      thoughtsTokenCount: 462,
      totalTokenCount: 910,
      serviceTier: 'standard',
    },
  }

  test('el razonamiento entra en la salida, no se evapora', async () => {
    const { readUsage } = await import('../services/ai/aiUsageMetadata.js')
    const usage = readUsage(RESPUESTA_REAL)

    // Antes esto daba 387 y se perdían 462.
    expect(usage.outputTokens).toBe(387 + 462)
    expect(usage.visibleTokens).toBe(387)
    expect(usage.thinkingTokens).toBe(462)

    // La invariante que el bug rompía: el desglose vuelve a dar el total.
    expect(usage.inputTokens + usage.outputTokens).toBe(usage.totalTokens)
  })

  test('el nivel de servicio viaja; la caché no miente cuando no hay', async () => {
    const { readUsage } = await import('../services/ai/aiUsageMetadata.js')
    const usage = readUsage(RESPUESTA_REAL)

    expect(usage.serviceTier).toBe('standard')
    // No se usa caché de contexto: la clave ni siquiera vuelve de la API.
    expect(usage.cachedInputTokens).toBeNull()
  })

  test('un modelo que no piensa no cambia de comportamiento', async () => {
    const { readUsage } = await import('../services/ai/aiUsageMetadata.js')

    // gemini-3.5-flash-lite, mismo prompt: thoughts 0.
    const usage = readUsage({
      model: 'gemini-3.5-flash-lite',
      usageMetadata: {
        promptTokenCount: 61,
        candidatesTokenCount: 388,
        totalTokenCount: 449,
      },
    })

    expect(usage.outputTokens).toBe(388)
    expect(usage.thinkingTokens).toBeNull()
  })

  test('dos llamadas iguales cuestan el doble, una fila cada una', () => {
    // Antes esto se probaba sumando los desgloses con sumUsage. Se borro: la
    // unidad contable es (operacion, llamada), asi que dos llamadas son dos
    // costeos, no un desglose fusionado.
    const una = computeCostUsd({
      model: 'gemini-3.6-flash',
      inputTokens: 61,
      outputTokens: 387 + 462,
      totalTokens: 910,
    })

    expect(una.costUsd * 2).toBeCloseTo(0.006459, 12)
  })

  test('el costo sube lo que el razonamiento vale', () => {
    // gemini-3.6-flash está fuera del catálogo, así que cae en la tarifa tope
    // (1,5 / 9,0). El punto no es el número exacto: es que 462 tokens de
    // salida no pueden costar cero.
    const sinPensar = computeCostUsd({
      model: 'gemini-3.6-flash',
      inputTokens: 61,
      outputTokens: 387,
      totalTokens: 448,
    })

    const conPensar = computeCostUsd({
      model: 'gemini-3.6-flash',
      inputTokens: 61,
      outputTokens: 387 + 462,
      totalTokens: 910,
    })

    expect(conPensar.costUsd).toBeGreaterThan(sinPensar.costUsd)

    const precio = getModelPrice('gemini-3.6-flash')
    expect(conPensar.costUsd - sinPensar.costUsd).toBeCloseTo((462 * precio.output) / 1e6, 6)
  })

  test('el remanente que el proveedor no desglosa se cobra, y como salida', () => {
    // La red para el PRÓXIMO campo, sea cual sea su nombre: si el total dice
    // más de lo que el desglose explica, la diferencia no se evapora.
    const r = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 61,
      outputTokens: 387,
      totalTokens: 910,
    })

    expect(r.residualTokens).toBe(462)
    expect(r.outputTokens).toBe(387 + 462)
    expect(r.totalTokens).toBe(910)
    // No es un costo repartido: los tokens vinieron medidos.
    expect(r.estimated).toBe(false)
  })

  test('un desglose consistente no inventa remanente', () => {
    const r = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 61,
      outputTokens: 388,
      totalTokens: 449,
    })

    expect(r.residualTokens).toBe(0)
    expect(r.outputTokens).toBe(388)
  })

  test('un total menor que el desglose no descuenta nada', () => {
    // El total manda solo hacia arriba. Si viniera más chico que la suma, el
    // dato roto es el total, y restar salida sería cobrar de menos otra vez.
    const r = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 1000,
      outputTokens: 1000,
      totalTokens: 500,
    })

    expect(r.residualTokens).toBe(0)
    expect(r.outputTokens).toBe(1000)
  })

  test('el remanente se avisa en vez de quedar como columna en cero', () => {
    const fuente = fs.readFileSync(path.join(SRC, 'services/ai/aiBudgetService.js'), 'utf8')

    expect(fuente).toContain('[AI PRICING] El proveedor cobró tokens que no desglosó')
  })

  test('la entrada cacheada se cobra al 10%, no al 100%', () => {
    // LA FILA REAL DE PRODUCCIÓN, la primera que se registró leyendo la clave:
    // agentTokens/repair, gemini-3.1-flash-lite, entrada 8525 de las cuales
    // 4075 vinieron de caché, salida 70.
    //
    // Gemini 2.5 en adelante cachea IMPLÍCITAMENTE, sin que nadie lo pida, y
    // Google pasa el ahorro solo. La llamada de reparación del agente reenvía
    // la conversación entera, así que casi la mitad de su prompt pega en
    // caché todas las veces.
    const conCache = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 8525,
      cachedInputTokens: 4075,
      outputTokens: 70,
      totalTokens: 8595,
    })

    const sinLeerlo = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 8525,
      outputTokens: 70,
      totalTokens: 8595,
    })

    // Lo que costaba la fila antes de leer la clave: USD 0,002236.
    expect(sinLeerlo.costUsd).toBeCloseTo(0.002236, 6)

    // Lo que cuesta de verdad: 4450 frescos a 0,25 + 4075 a 0,025 + 70 a 1,5.
    expect(conCache.costUsd).toBeCloseTo((4450 * 0.25 + 4075 * 0.025 + 70 * 1.5) / 1e6, 6)
    expect(conCache.costUsd).toBeCloseTo(0.001319, 6)

    // 41% de sobrecobro. Y de más es tan malo como de menos: el disyuntor de
    // plataforma corta con ese número, y sobrestimar el gasto deja sin IA a
    // todos los comercios antes de tiempo.
    expect(sinLeerlo.costUsd / conCache.costUsd).toBeGreaterThan(1.4)
  })

  test('la tarifa de caché es la décima parte, modelo por modelo', () => {
    // Sale de la tabla de Google, no de un supuesto: gemini-3.8-flash cobra
    // 0,75 de entrada y 0,075 de caché; gemini-3.5-flash-lite, 0,30 y 0,03.
    for (const modelo of [
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-2.5-flash',
    ]) {
      const p = getModelPrice(modelo)
      expect(p.cachedInput).toBeCloseTo(p.input * 0.1, 8)
    }

    // Y un modelo fuera del catálogo también tiene tarifa de caché, o cobrar
    // la parte cacheada daría NaN.
    const desconocido = getModelPrice('gemini-9.9-inventado')
    expect(desconocido.cachedInput).toBeCloseTo(desconocido.input * 0.1, 8)
  })

  test('la parte cacheada sale de la entrada, no se suma', () => {
    // cachedContentTokenCount es un SUBCONJUNTO de promptTokenCount. Sumarlo
    // contaría dos veces los mismos tokens.
    const r = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 1000,
      cachedInputTokens: 400,
      outputTokens: 100,
      totalTokens: 1100,
    })

    expect(r.inputTokens).toBe(1000)
    expect(r.totalTokens).toBe(1100)
    expect(r.costUsd).toBeCloseTo((600 * 0.25 + 400 * 0.025 + 100 * 1.5) / 1e6, 8)
  })

  test('un caché mayor que la entrada no genera entrada negativa', () => {
    // Dato incoherente del proveedor: se topea. Cobrar de menos por un número
    // roto sería el mismo error que este archivo corrige.
    const r = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 100,
      cachedInputTokens: 5000,
      outputTokens: 10,
      totalTokens: 110,
    })

    expect(r.cachedInputTokens).toBe(100)
    // Se conserva precisión sub-microdólar por llamada; el redondeo se hace
    // después de agregar el período, no en cada operación.
    expect(r.costUsd).toBeCloseTo((100 * 0.025 + 10 * 1.5) / 1e6, 12)
    expect(r.costUsd).toBeGreaterThan(0)
  })

  test('sin caché nada cambia', () => {
    const conNull = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 1000,
      cachedInputTokens: null,
      outputTokens: 100,
      totalTokens: 1100,
    })

    const sinElCampo = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      inputTokens: 1000,
      outputTokens: 100,
      totalTokens: 1100,
    })

    expect(conNull.costUsd).toBe(sinElCampo.costUsd)
    expect(conNull.cachedInputTokens).toBeNull()
  })

  test('1M en un modelo mas 1M en otro NO es 2M en el ultimo', () => {
    // EL CASO QUE sumUsage COSTEABA MAL, con numeros redondos.
    const A = 'gemini-3.6-flash'
    const B = 'gemini-3.1-flash-lite'

    const porLlamada =
      computeCostUsd({ model: A, inputTokens: 800000, outputTokens: 200000, totalTokens: 1000000 })
        .costUsd +
      computeCostUsd({ model: B, inputTokens: 800000, outputTokens: 200000, totalTokens: 1000000 })
        .costUsd

    // Lo que daba consolidar: 2M enteros al modelo de la ultima llamada.
    const consolidado = computeCostUsd({
      model: B,
      inputTokens: 1600000,
      outputTokens: 400000,
      totalTokens: 2000000,
    }).costUsd

    // Real:         1,35 (A) + 0,50 (B) = USD 1,85
    // Consolidado:  2M enteros a tarifa de B = USD 1,00
    expect(porLlamada).toBeCloseTo(1.85, 6)
    expect(consolidado).toBeCloseTo(1.0, 6)

    // No es una diferencia de redondeo: consolidar registra el 54% del gasto
    // real y pierde el 46%. Y pierde hacia ABAJO, que es el error que no se
    // nota hasta la factura.
    expect(porLlamada / consolidado).toBeCloseTo(1.85, 6)
    expect(consolidado / porLlamada).toBeLessThan(0.55)
  })

  test('ningun archivo vuelve a fusionar desgloses de varias llamadas', () => {
    // El bug que sumUsage tenia no era un error de calculo: era que existiera.
    // Una funcion que promedia modelos distintos, estando disponible, se usa.
    const culpables = []

    for (const archivo of archivosDeCodigo()) {
      const codigo = sinComentarios(fs.readFileSync(archivo, 'utf8'))

      if (/\bsumUsage\b|\bmergeUsage\b|\bconsolidateUsage\b/.test(codigo)) {
        culpables.push(path.relative(process.cwd(), archivo))
      }
    }

    expect(culpables).toEqual([])
  })

  test('cero de salida es un CERO MEDIDO, no una ausencia', async () => {
    const { readUsage } = await import('../services/ai/aiUsageMetadata.js')

    // LA RESPUESTA REAL DE LA API, reproducida con maxOutputTokens 1:
    // Google informa la entrada y omite candidatesTokenCount porque no hubo
    // texto. La salida no es desconocida: es cero, y el total lo confirma.
    const usage = readUsage({
      model: 'gemini-3.6-flash',
      usageMetadata: {
        promptTokenCount: 13,
        totalTokenCount: 13,
        serviceTier: 'standard',
      },
    })

    // Antes esto daba out null y los 13 medidos se tiraban a la basura.
    expect(usage.inputTokens).toBe(13)
    expect(usage.outputTokens).toBe(0)
    expect(usage.totalTokens).toBe(13)
  })

  test('ese cero NO dispara el reparto, y no inventa salida', async () => {
    const { readUsage } = await import('../services/ai/aiUsageMetadata.js')

    const usage = readUsage({
      usageMetadata: { promptTokenCount: 13, totalTokenCount: 13 },
    })

    const r = computeCostUsd({
      model: 'gemini-3.6-flash',
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      metric: 'agentTokens',
    })

    // Antes: in 10, out 3, estimated true. Los 3 nunca existieron, y la salida
    // cuesta 5 veces la entrada.
    expect(r.estimated).toBe(false)
    expect(r.inputTokens).toBe(13)
    expect(r.outputTokens).toBe(0)
    expect(r.assumedRatio).toBeNull()
    expect(r.costUsd).toBeCloseTo((13 * 0.75) / 1e6, 12)
  })

  test('la firma que dejo en produccion: 8581 repartidos 80/20', () => {
    // Las cuatro filas historicas tienen exactamente esta forma, y es como se
    // encontro el bug: 8581 x 0,8 = 6865 de entrada, 1716 de salida inventada.
    const roto = computeCostUsd({
      model: 'gemini-3.5-flash-lite',
      totalTokens: 8581,
      assumedInputRatio: 0.8,
    })

    expect(roto.inputTokens).toBe(6865)
    expect(roto.outputTokens).toBe(1716)
    expect(roto.estimated).toBe(true)

    // Lo que costaba de verdad, con la salida real en cero.
    const real = computeCostUsd({
      model: 'gemini-3.5-flash-lite',
      inputTokens: 8581,
      outputTokens: 0,
      totalTokens: 8581,
    })

    expect(real.estimated).toBe(false)
    expect(roto.costUsd / real.costUsd).toBeGreaterThan(2)
  })

  test('la cascada va del dato mas especifico al mas general', () => {
    // PUNTO 18: "separado por feature, model, operation si realmente hace
    // falta estimar". La feature y el modelo eligen la proporcion; la
    // operacion la registra (ver assumedInputRatio en AiProviderCall).
    //
    //   metric+model  el par medido, si junta muestra suficiente
    //   metric        el promedio de la feature
    //   default       el global
    expect(getAssumedInputRatio('agentTokens', 'gemini-3.1-flash-lite')).toEqual({
      ratio: 0.987,
      source: 'metric+model',
    })

    // Un modelo sin par propio cae a su feature, no al global.
    expect(getAssumedInputRatio('agentTokens', 'gemini-9.9-inventado')).toEqual({
      ratio: 0.988,
      source: 'metric',
    })

    // Una feature sin medicion cae al global.
    expect(getAssumedInputRatio('metricaNueva', 'gemini-3.6-flash')).toEqual({
      ratio: 0.967,
      source: 'default',
    })
  })

  test('LA REGLA DE MUESTRA MINIMA: un par de una fila no entra', () => {
    // Medido en produccion, agentTokens con gemini-3.5-flash-lite da 0,748
    // con UNA sola fila, contra 0,988 de su feature con 70. Meter ese numero
    // en la tabla seria precision inventada, peor que el promedio.
    //
    // Y no es un detalle: 0,748 supondria 25% de salida donde la feature mide
    // 1,2%, o sea el mismo error del 80/20 que este bloque vino a sacar.
    const conPocaMuestra = getAssumedInputRatio('agentTokens', 'gemini-3.5-flash-lite')

    expect(conPocaMuestra.source).toBe('metric')
    expect(conPocaMuestra.ratio).toBe(0.988)
    expect(conPocaMuestra.ratio).not.toBe(0.748)

    // Lo mismo del otro lado: marketTokens con 3.6-flash da 0,827 con cuatro
    // filas y tampoco entra.
    expect(getAssumedInputRatio('marketTokens', 'gemini-3.6-flash')).toEqual({
      ratio: 0.941,
      source: 'metric',
    })
  })

  test('el nombre del modelo se normaliza antes de buscar el par', () => {
    // Sin esto, 'models/Gemini-3.6-Flash' no encontraria su entrada y caeria
    // un nivel en silencio — el mismo criterio con el que se busca el precio.
    expect(getAssumedInputRatio('agentTokens', 'models/Gemini-3.6-Flash')).toEqual({
      ratio: 0.989,
      source: 'metric+model',
    })
  })

  test('sin modelo informado, la feature alcanza', () => {
    expect(getAssumedInputRatio('agentTokens')).toEqual({ ratio: 0.988, source: 'metric' })
    expect(getAssumedInputRatio('agentTokens', null).source).toBe('metric')
  })

  test('computeCostUsd reparte con el par cuando lo hay', () => {
    const conPar = computeCostUsd({
      model: 'gemini-3.6-flash',
      totalTokens: 10000,
      metric: 'agentTokens',
    })

    expect(conPar.assumedRatio).toEqual({ ratio: 0.989, source: 'metric+model' })
    expect(conPar.inputTokens).toBe(9890)
    expect(conPar.outputTokens).toBe(110)

    // Y con el mismo total y otra feature, el reparto cambia: es el punto de
    // haber sacado el 0,8 global.
    const vision = computeCostUsd({
      model: 'gemini-3.6-flash',
      totalTokens: 10000,
      metric: 'vision',
    })

    expect(vision.assumedRatio.source).toBe('metric')
    expect(vision.inputTokens).toBe(8610)
  })

  test('el reparto va por feature, con la proporcion medida', () => {
    // Habia un unico 0,8 global. Medido sobre 119 filas con desglose real de
    // produccion: agentTokens 0,988 · marketTokens 0,941 · vision 0,861.
    // El 0,8 se equivocaba en las tres, y hacia arriba.
    expect(getAssumedInputRatio('agentTokens')).toEqual({ ratio: 0.988, source: 'metric' })
    expect(getAssumedInputRatio('marketTokens')).toEqual({ ratio: 0.941, source: 'metric' })
    expect(getAssumedInputRatio('vision')).toEqual({ ratio: 0.861, source: 'metric' })

    // Una metrica sin medicion propia cae al global medido, no al 0,8.
    expect(getAssumedInputRatio('metricaNueva')).toEqual({ ratio: 0.967, source: 'default' })
    expect(getAssumedInputRatio(undefined).ratio).toBe(0.967)
  })

  test('suponer 20% de salida donde hay 1,2% casi duplica el costo', () => {
    const total = 10000

    const conElViejo = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      totalTokens: total,
      assumedInputRatio: 0.8,
    })

    const conLoMedido = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      totalTokens: total,
      metric: 'agentTokens',
    })

    expect(conElViejo.costUsd).toBeCloseTo((8000 * 0.25 + 2000 * 1.5) / 1e6, 8)

    // 0,987 y no 0,988: agentTokens con gemini-3.1-flash-lite tiene par propio
    // medido (33 filas), asi que gana sobre el promedio de la feature. Este
    // test se escribio antes de que existiera la cascada por modelo y el
    // cambio de numero es la prueba de que la cascada esta actuando.
    expect(conLoMedido.assumedRatio).toEqual({ ratio: 0.987, source: 'metric+model' })
    // La función conserva precisión sub-microdólar hasta que se agregue el período.
    expect(conLoMedido.costUsd).toBeCloseTo((9870 * 0.25 + 130 * 1.5) / 1e6, 12)

    // 0,005 contra 0,00266. Y sobrestimar corta el disyuntor antes de tiempo.
    expect(conElViejo.costUsd / conLoMedido.costUsd).toBeGreaterThan(1.8)
  })

  test('cuando se reparte, la fila dice con que proporcion y de donde salio', () => {
    const r = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      totalTokens: 1000,
      metric: 'vision',
    })

    expect(r.estimated).toBe(true)
    expect(r.assumedRatio).toEqual({ ratio: 0.861, source: 'metric' })

    const impuesta = computeCostUsd({
      model: 'gemini-3.1-flash-lite',
      totalTokens: 1000,
      assumedInputRatio: 0.5,
    })
    expect(impuesta.assumedRatio).toEqual({ ratio: 0.5, source: 'caller' })
  })

  test('repartir deja de ser silencioso', () => {
    const fuente = fs.readFileSync(path.join(SRC, 'services/ai/aiBudgetService.js'), 'utf8')

    expect(fuente).toContain('[AI PRICING] Costo REPARTIDO, no medido')
    // Con las tres cosas que hacen falta para ir a ver por que paso.
    const bloque = fuente.slice(
      fuente.indexOf('const avisarEstimacion'),
      fuente.indexOf('const resolvePricingModel'),
    )
    expect(bloque).toContain('metric')
    expect(bloque).toContain('model')
    expect(bloque).toContain('operationId')
  })

  test('ningun llamador reporta tokens sueltos en vez del desglose entero', () => {
    // PUNTO 17. Desarmar el objeto en inputTokens/outputTokens es como se
    // perdio thoughtsTokenCount: agregar un campo medido obligaba a tocar
    // siete archivos. Pasando el objeto, el proximo campo llega solo.
    const culpables = []

    for (const archivo of archivosDeCodigo()) {
      // El servicio define las funciones y los modelos declaran los campos:
      // ninguno de los dos es un llamador.
      if (/aiBudgetService|aiUsageMetadata/.test(archivo)) continue
      if (archivo.includes(`${path.sep}models${path.sep}`)) continue

      const codigo = fs.readFileSync(archivo, 'utf8')

      // Solo ADENTRO de cada invocacion, no en todo el archivo. Mirar el
      // archivo entero marcaba los esquemas, donde `inputTokens:` es una
      // declaracion de campo y no un llamador desarmando el desglose.
      for (const m of codigo.matchAll(/record(?:AiConsumption|TokenSpend)\(\{/g)) {
        let i = m.index + m[0].length
        let nivel = 1
        while (i < codigo.length && nivel > 0) {
          if (codigo[i] === '{') nivel += 1
          if (codigo[i] === '}') nivel -= 1
          i += 1
        }

        const llamada = sinComentarios(codigo.slice(m.index, i))

        if (/\binputTokens\s*:|\boutputTokens\s*:/.test(llamada)) {
          culpables.push(path.relative(process.cwd(), archivo))
        }
      }
    }

    expect(culpables).toEqual([])
  })

  test('UN SOLO archivo lee el desglose del proveedor', () => {
    // Esta es la causa raíz, no el síntoma. candidatesTokenCount se leía a
    // mano en cuatro archivos además del lector: aiVisionService,
    // aiAgentBrainService (dos veces) y pricingAiService. Agregar un campo
    // medido obligaba a tocar cinco lugares, así que no se agregaba — y
    // thoughtsTokenCount quedó afuera desde el día que Google lo publicó.
    const culpables = []

    for (const archivo of archivosDeCodigo()) {
      if (archivo.endsWith('aiUsageMetadata.js')) continue

      const codigo = sinComentarios(fs.readFileSync(archivo, 'utf8'))

      if (/candidatesTokenCount|thoughtsTokenCount|cachedContentTokenCount/.test(codigo)) {
        culpables.push(path.relative(process.cwd(), archivo))
      }
    }

    expect(culpables).toEqual([])
  })
})

describe('imágenes · cada proveedor con su tarifa', () => {
  const original = process.env.AI_COST_USD_PER_IMAGE_EDIT
  afterEach(() => {
    if (original === undefined) delete process.env.AI_COST_USD_PER_IMAGE_EDIT
    else process.env.AI_COST_USD_PER_IMAGE_EDIT = original
  })

  test('Cloudflare cuesta lo que cuesta, no la tarifa de Gemini', () => {
    delete process.env.AI_COST_USD_PER_IMAGE_EDIT
    expect(getImagePrice(new Date(), 'cloudflare').perImage).toBeCloseTo(0.0006336, 12)
    expect(getImagePrice(new Date(), 'gemini').perImage).toBe(0.0336)
    expect(computeImageCostUsd(1490, new Date(), 'cloudflare')).toBeCloseTo(0.944064, 9)
  })

  test('el override es la estimación de Gemini y no pisa a Cloudflare', () => {
    process.env.AI_COST_USD_PER_IMAGE_EDIT = '0.05'
    expect(getImagePrice(new Date(), 'gemini')).toEqual(
      expect.objectContaining({
        perImage: 0.05,
        source: 'env',
        provider: 'gemini',
        model: 'gemini-3.1-flash-lite-image',
        estimated: true,
        fallback: false,
      }),
    )
    expect(getImagePrice(new Date(), 'cloudflare').perImage).toBeCloseTo(0.0006336, 12)
  })

  test('un proveedor sin tarifa se costea como el más caro, nunca como gratis', () => {
    delete process.env.AI_COST_USD_PER_IMAGE_EDIT
    const desconocido = getImagePrice(new Date(), 'replicate')
    const predeterminado = getImagePrice(new Date(), null)

    // Un proveedor desconocido toma el techo conservador 4K y lo marca como
    // fallback. null, en cambio, significa el proveedor/modelo predeterminado
    // configurado (Gemini Flash Lite Image), que tiene tarifa propia.
    expect(desconocido.perImage).toBe(0.24)
    expect(desconocido.fallback).toBe(true)
    expect(predeterminado.provider).toBe('gemini')
    expect(predeterminado.model).toBe('gemini-3.1-flash-lite-image')
    expect(predeterminado.perImage).toBe(0.0336)
    expect(predeterminado.fallback).toBe(false)
  })
})

describe('modelo de texto por defecto · correlativo al catálogo de precios', () => {
  test('es gemini-3.1-flash-lite y tiene tarifa propia, no la de respaldo', () => {
    // Si el default no estuviera en el catálogo, cada llamada se costearía con
    // la tarifa supuesta y el disyuntor mediría otro número que el real.
    expect(DEFAULT_TEXT_MODEL).toBe('gemini-3.1-flash-lite')

    const precio = getModelPrice(DEFAULT_TEXT_MODEL, new Date('2026-11-01T12:00:00Z'))
    expect(precio.fallback).toBeFalsy()
    expect(precio.input).toBe(0.25)
    expect(precio.output).toBe(1.5)
  })

  test('los modelos que deja de usar conservan su tarifa para la historia', () => {
    // El libro y la conciliación costean con el catálogo las operaciones ya
    // registradas con 3.6/3.7/3.8: sacar esas filas reescribiría lo que costaron.
    for (const modelo of ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash']) {
      expect(getModelPrice(modelo, new Date('2026-10-15T12:00:00Z')).fallback).toBeFalsy()
    }
  })
})
