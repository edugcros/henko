// 📁 src/models/aiProviderCallModel.js
//
// Una fila por LLAMADA al proveedor. Una operación puede hacer varias.
//
// POR QUÉ HACÍA FALTA
//
// El modelo era "una operación = una llamada", y no es cierto. El cerebro del
// agente contesta y, si la respuesta sale mal formada, la repara con una
// SEGUNDA llamada que se paga igual. El análisis de mercado busca con Tavily y
// estructura con Gemini. El de precios hace lo mismo.
//
// Sin un lugar donde poner la segunda llamada, aiAgentBrainService la
// registraba inventándole una operación falsa:
//
//     operationId: operationId ? `${operationId}:repair` : null
//
// Una cadena con un sufijo, para que el índice único del ledger no la
// rechazara. Funcionaba, y mentía: contaba como DOS operaciones lo que es una
// operación con dos llamadas. Cualquier conteo de operaciones quedaba inflado,
// y peor —desde que AiOperation gobierna el cobro— la reparación aparecía como
// una operación sin reserva propia.
//
// QUÉ RESUELVE ADEMÁS
//
// El claim de consumo del Bloque 1 marcaba la operación 'completed' con la
// PRIMERA llamada que registrara consumo. Con dos llamadas legítimas, la
// segunda se habría descartado como reintento y su costo habría desaparecido
// de la contabilidad — justo lo que el sufijo estaba tapando sin querer.
//
// Acá la idempotencia se mide por (operación, llamada), que es la unidad real.
//
// DÓNDE ENCAJA
//
//   AiOperation  → la identidad y el cupo. Una fila por operación.
//   AiProviderCall → qué se le pidió a quién, y qué costó. Una por llamada.
//   AiConsumptionLedger → el libro contable, append-only.
//   AiUsage / AiPlatformUsage → los agregados que deciden el cupo.

import mongoose from 'mongoose'
import { tenantPlugin } from './tenantPlugin.js'

/**
 * Identificador de la llamada dentro de su operación.
 *
 * 'main' es el default y cubre el caso de siempre —una operación, una llamada—
 * sin que ningún llamador tenga que cambiar. Los demás nombran el paso.
 */
export const CALL_ID = Object.freeze({
  MAIN: 'main',
  REPAIR: 'repair',
  EXTRACTION: 'extraction',
})

const aiProviderCallSchema = new mongoose.Schema(
  {
    // A qué operación pertenece. No es una referencia por _id a propósito: la
    // clave de negocio es la que usan todos los llamadores, y unirlas por _id
    // obligaría a leer AiOperation antes de poder registrar una llamada.
    operationId: { type: String, required: true, trim: true },

    // Cuál de las llamadas de esa operación. Ver CALL_ID.
    callId: { type: String, required: true, trim: true, default: CALL_ID.MAIN },

    period: { type: String, required: true, trim: true, index: true },
    metric: { type: String, required: true, trim: true, index: true },

    // Proveedor solicitado vs. proveedor que realmente ejecutó la llamada.
    // `provider` conserva el significado histórico: proveedor real.
    requestedProvider: { type: String, trim: true, default: null, index: true },
    provider: { type: String, trim: true, default: null, index: true },

    // El que se pidió y el que respondió. La diferencia es lo que explica una
    // factura rara: se pide gemini-3.8-flash, la cadena de fallback entrega
    // gemini-3.1-flash-lite, y lo que se paga es el segundo.
    requestedModel: { type: String, trim: true, default: null },
    actualModel: { type: String, trim: true, default: null, index: true },

    inputTokens: { type: Number, default: null, min: 0 },

    /**
     * Salida FACTURABLE: el texto visible más lo que el modelo razonó.
     *
     * No es candidatesTokenCount. Esa clave cuenta solo lo que se ve, y el
     * razonamiento viaja en thoughtsTokenCount, que Google cobra a tarifa de
     * salida igual. Medido en producción, contarlo de menos escondía 23.836
     * tokens y el 21,2% del costo histórico. Ver aiUsageMetadata.js.
     */
    outputTokens: { type: Number, default: null, min: 0 },

    /**
     * Cuánto de esa salida fue razonamiento y no texto entregado.
     *
     * No cambia el precio —se cobra al mismo ritmo que el resto de la salida—
     * pero es lo único que explica una fila con 111 tokens de respuesta y 1.196
     * de salida. Sin este campo, esa fila parece un error de carga.
     *
     * También es la palanca: si sube de golpe, se baja con thinkingBudget.
     */
    thinkingTokens: { type: Number, default: null, min: 0 },

    /**
     * Parte de inputTokens servida desde caché, que se cobra al 10%.
     *
     * NO es una columna muerta y por poco lo damos por hecho: en una sonda
     * suelta contra la API la clave no aparecía, y la primera conclusión fue
     * "Henkart no usa caché". La primera fila real de producción la desmintió —
     * la llamada de REPARACIÓN del agente, que reenvía la conversación entera,
     * llegó con 4.075 de sus 8.525 tokens de entrada desde caché.
     *
     * Gemini 2.5 en adelante cachea IMPLÍCITAMENTE, sin que nadie lo pida, y
     * Google pasa el ahorro solo. Cobrarlos a tarifa plena inflaba esa fila un
     * 41%, y el disyuntor de plataforma corta con ese número: sobrestimar el
     * gasto deja sin IA a todos los comercios antes de tiempo.
     *
     * No se suma a inputTokens: es un subconjunto suyo.
     */
    cachedInputTokens: { type: Number, default: null, min: 0 },

    totalTokens: { type: Number, default: null, min: 0 },

    /**
     * Nivel de servicio con el que el proveedor atendió: 'standard', 'flex'…
     *
     * Viene en toda respuesta de Gemini (medido) y decide tarifa. Hoy es
     * siempre 'standard', y por eso mismo sirve: el día que una llamada salga
     * en otro nivel, esta columna lo dice en vez de que aparezca en la factura.
     */
    serviceTier: { type: String, trim: true, default: null },

    // La moneda de costUsd y tenantProviderCostUsd se declara explícitamente.
    // El catálogo normaliza proveedores externos a USD antes de persistir.
    costCurrency: { type: String, enum: ['USD'], default: 'USD' },
    tenantProviderCostCurrency: { type: String, enum: ['USD'], default: 'USD' },

    /**
     * Lo que le cuesta a Henkart esta llamada. CERO cuando el comercio usó su
     * propia key: en ese caso le factura Google al comercio, no a nosotros.
     *
     * Es el número que alimenta el disyuntor de plataforma y el reporte de
     * gasto, y por eso conserva el nombre corto: renombrarlo movería en
     * silencio todos los agregados que ya lo leen.
     */
    costUsd: { type: Number, default: 0, min: 0 },

    /**
     * Lo que el proveedor le cobró a la key que se usó, sea de quien sea.
     *
     * Con key de plataforma coincide con costUsd. Con key del comercio, costUsd
     * es cero y esto NO — y antes ese número no se calculaba en ningún lado,
     * así que un comercio con su propia key no tenía forma de saber cuánto
     * estaba gastando.
     *
     * Son dos preguntas distintas y se deciden distinto: "cuánto me cuesta
     * servir a este comercio" mira costUsd; "cuánto consume este comercio"
     * mira este. Sumarlos, o usar uno por el otro, mezcla la caja de Henkart con
     * la del comercio.
     */
    tenantProviderCostUsd: { type: Number, default: 0, min: 0 },

    /**
     * Con qué key se pagó y bajo qué plan, congelados igual que la tarifa.
     *
     * POR QUÉ ESTÁN ACÁ Y NO SE DERIVAN
     *
     * Esta colección es el respaldo desde el que se puede reconstruir una fila
     * del libro que no llegó a escribirse: writeLedgerEntry no se espera y se
     * traga los errores, a propósito, para que la contabilidad nunca rompa una
     * operación de IA. Si esa escritura falla, los contadores subieron y la
     * fila no existe — y lo único que queda con todos los datos, esperado y
     * durable, es esta fila.
     *
     * `keySource` se podría inferir comparando costUsd con
     * tenantProviderCostUsd, pero una llamada de plataforma que costó cero se
     * vería igual que una con key del comercio. Un dato que se adivina mal en
     * un caso legítimo no sirve para reconstruir contabilidad.
     *
     * `plan` no se puede inferir de ninguna forma: es el plan que tenía el
     * comercio en ESE momento.
     *
     * Las filas anteriores a estos campos quedan en null, y el reconstructor
     * las escribe así: no saber es mejor que inventar.
     */
    keySource: { type: String, trim: true, default: null },
    plan: { type: String, trim: true, default: null },

    /**
     * La tarifa que se APLICÓ, congelada en la fila.
     *
     * Acá iba a ir un `pricingVersion`. Un número de versión solo sirve si
     * alguien se acuerda de subirlo, y el catálogo no tiene versiones: tiene
     * ventanas de vigencia por modelo. Guardar la tarifa efectiva contesta la
     * misma pregunta —"¿con qué precio se calculó esto?"— sin depender de que
     * nadie se olvide, y deja la fila verificable sola: costUsd tiene que dar
     * con estos dos números y estos tokens.
     *
     * Mismos nombres que el ledger, para que las dos colecciones se lean igual.
     */
    priceInputPerMillion: { type: Number, default: null, min: 0 },
    priceOutputPerMillion: { type: Number, default: null, min: 0 },
    priceCachedInputPerMillion: { type: Number, default: null, min: 0 },

    /** true si el modelo no está en el catálogo y se cobró con la tarifa tope. */
    priceFallback: { type: Boolean, default: false },

    /**
     * Qué catálogo produjo este costo. Ej.: 'henko-ai-pricing-2026-11+dcf9cbfa'.
     *
     * Las tarifas de arriba ya contestan "cuánto costó ESTA fila". Esto
     * contesta otra pregunta: "qué tabla estaba activa", que es lo que permite
     * agarrar un grupo entero de filas y decir si un deploy cambió el costeo —
     * incluso en las métricas donde la tarifa no se guarda.
     *
     * Lleva un hash del contenido del catálogo pegado a la etiqueta legible a
     * propósito: una versión que hay que subir a mano solo sirve mientras
     * alguien se acuerde. Si se corrige una tarifa y se olvida la etiqueta, el
     * hash cambia igual y las filas quedan distinguibles.
     */
    pricingVersion: { type: String, trim: true, default: null, index: true },

    /**
     * El multiplicador de tier que se APLICÓ: 1 standard, 0,5 batch y flex,
     * 1,8 priority.
     *
     * Es distinto de serviceTier, que es lo que INFORMÓ el proveedor. Cuando
     * el tier es desconocido se costea como standard, y entonces serviceTier
     * dice una cosa y el multiplicador otra — sin este campo esa fila parece
     * mal calculada, y en realidad está bien calculada con el dato que había.
     */
    tierMultiplier: { type: Number, default: null, min: 0 },

    /**
     * true cuando el proveedor NO desglosó y hubo que repartir el total con una
     * proporción supuesta. Distinto de priceFallback —ahí falta el precio, acá
     * faltan los tokens— y distinto de pricingFallback, que es que falta el
     * modelo.
     */
    costEstimated: { type: Boolean, default: false },

    /**
     * Con qué proporción se repartió, y de qué nivel salió ese número.
     *
     * null cuando no hubo que repartir, que es como debería ser siempre.
     *
     * Es la tercera pata de "separado por feature, modelo y operación": la
     * feature y el modelo eligen la proporción (ver ASSUMED_INPUT_RATIO en
     * aiModelPricing.js), y esto la deja registrada EN LA OPERACIÓN. Sin el
     * par, una fila estimada obliga a reconstruir a mano con qué número se
     * calculó — y si la tabla cambió desde entonces, esa reconstrucción da
     * distinto y nadie se entera.
     *
     * `assumedRatioSource` dice cuán específico fue el dato:
     *   'metric+model'  el par medido, con muestra suficiente
     *   'metric'        el promedio de la feature
     *   'default'       el global
     *   'caller'        una proporción impuesta por el llamador
     */
    assumedInputRatio: { type: Number, default: null, min: 0, max: 1 },
    assumedRatioSource: { type: String, trim: true, default: null },

    /**
     * LA LLAMADA A UNA HERRAMIENTA, QUE NO SE COBRA POR TOKEN.
     *
     * Una búsqueda de Tavily, una extracción, una consulta de Google Search
     * grounding. El precio es por unidad —crédito o consulta— y la unidad no
     * tiene nada que ver con los tokens.
     *
     * Va SEPARADO de costUsd a propósito, y ese es el punto del bloque: si se
     * sumaran en un solo número, la pregunta que importa —"¿esto se va en
     * modelo o en herramientas?"— no tendría respuesta, y las dos respuestas
     * llevan a palancas opuestas. Si se va en tokens, se toca el modelo o el
     * prompt; si se va en herramientas, cuántas páginas se extraen.
     *
     * Medido sobre 2026-09: los tokens de mercado costaron USD 0,0585 y los
     * 192 créditos de Tavily, USD 1,5360. La herramienta cuesta 26 veces los
     * tokens y no aparecía en ningún lado. Son 4,00 créditos por análisis,
     * iguales en las tres primeras corridas con registro.
     *
     * costUsd conserva exclusivamente el costo de tokens, como en el
     * contrato histórico de AiProviderCall. toolCostUsd registra por separado
     * el costo de la herramienta y tenantProviderCostUsd quién soporta el gasto.
     * Los agregados deben sumar costUsd + toolCostUsd, nunca duplicar ambos
     * conceptos en costUsd y en su desglose.
     */
    tool: { type: String, trim: true, default: null, index: true },

    /**
     * Qué CLASE de herramienta, para poder agrupar sin enumerar nombres.
     *
     * 'webSearch' | 'contentExtraction' | 'maps' | 'functionCalling' | 'other'
     *
     * Describe qué HACE, no quién la vende: el día que se cambie de proveedor
     * de búsqueda, la serie histórica sigue siendo comparable. Y evita que
     * "cuánto se fue en buscar" obligue a acordarse de que existen
     * tavily_search y google_search.
     *
     * Es la alternativa a un campo por herramienta (toolCost.googleSearch,
     * .maps, .grounding…): esa forma convierte cada herramienta nueva en una
     * migración, que es justo lo que hay que evitar. Acá la herramienta es un
     * VALOR, así que sumar una es agregar una fila al catálogo y nada más.
     */
    toolFamily: { type: String, trim: true, default: null, index: true },

    toolQuantity: { type: Number, default: null, min: 0 },
    toolUnitCostUsd: { type: Number, default: null, min: 0 },
    toolCostUsd: { type: Number, default: 0, min: 0 },
    toolPricingUnit: { type: String, trim: true, default: null },
    toolSourceUrl: { type: String, trim: true, default: null },
    toolPricingFallback: { type: Boolean, default: false },
    // La cantidad de créditos/consultas se mide; el importe se estima con
    // precio de lista hasta que exista conciliación de factura del proveedor.
    toolPricingEstimated: { type: Boolean, default: true },

    // Consumos por unidad no basados en tokens: imágenes y otros motores
    // tarifados por ejecución. usageUnit permite reconstruirlos sin
    // reinterpretar un registro de unidad como si fueran tokens.
    usageUnit: {
      type: String,
      enum: ['tokens', 'toolCalls', 'units'],
      default: 'tokens',
      index: true,
    },
    unitQuantity: { type: Number, default: null, min: 0 },
    unitLabel: { type: String, trim: true, default: null },
    unitCostUsd: { type: Number, default: null, min: 0 },
    unitCostTotalUsd: { type: Number, default: 0, min: 0 },
    unitPricingUnit: { type: String, trim: true, default: null },
    unitPricingSource: { type: String, trim: true, default: null },
    unitSourceUrl: { type: String, trim: true, default: null },
    unitPricingEstimated: { type: Boolean, default: false },
    unitPricingFallback: { type: Boolean, default: false },

    /**
     * true cuando el costo se calculó con un modelo ADIVINADO.
     *
     * Pasa si el llamador no informó con cuál gastó y hubo que caer al
     * configurado. El número que sale es un supuesto: la cadena de respaldo
     * entrega modelos que difieren hasta 3x en tarifa, así que adivinar cuál
     * respondió es adivinar cuánto costó.
     *
     * Es distinto de priceFallback del ledger, que marca "sé qué modelo era,
     * pero no está en el catálogo de precios". Acá ni siquiera se sabe el
     * modelo.
     *
     * En producción esto debería ser SIEMPRE false: de 122 filas de costo,
     * cero llegaron por ese camino. Una fila en true es un llamador que dejó
     * de informar el modelo.
     */
    pricingFallback: { type: Boolean, default: false },

    // false cuando el proveedor falló. Una llamada fallida también se registra:
    // se pagó el intento o, como mínimo, se gastó el tiempo, y sin la fila no
    // hay forma de ver que un proveedor está fallando.
    ok: { type: Boolean, default: true },
    errorCode: { type: String, trim: true, default: null },
  },
  {
    // Sin updatedAt: una llamada al proveedor ya ocurrió y no se modifica.
    timestamps: { createdAt: true, updatedAt: false },
    minimize: false,
  },
)

/**
 * La unidad real de idempotencia: una llamada, dentro de una operación.
 *
 * Es lo que permite que la respuesta y su reparación convivan —son dos
 * llamadas de la misma operación— sin que una se descarte como reintento de la
 * otra, y sin inventarle una operación falsa a la segunda.
 */
aiProviderCallSchema.index({ tenantId: 1, operationId: 1, callId: 1 }, { unique: true })

// "¿Cuánto nos costó cada modelo este mes?", sin pasar por el ledger.
aiProviderCallSchema.index({ period: 1, actualModel: 1 })
aiProviderCallSchema.index({ period: 1, requestedProvider: 1, provider: 1, requestedModel: 1, actualModel: 1 })

// "¿Está fallando algún proveedor?"
aiProviderCallSchema.index({ provider: 1, ok: 1, createdAt: -1 })

aiProviderCallSchema.plugin(tenantPlugin)

const AiProviderCall =
  mongoose.models.AiProviderCall || mongoose.model('AiProviderCall', aiProviderCallSchema)

export default AiProviderCall
