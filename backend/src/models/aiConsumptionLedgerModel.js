// 📁 src/models/aiConsumptionLedgerModel.js
//
// Registro inmutable de cada movimiento de presupuesto de IA.
//
// AiUsage responde "¿cuánto le queda a este comercio este mes?". Es un
// acumulador por período: sirve para decidir si una operación puede correr, y
// no sirve para contabilidad. No puede responder cuánto costó una operación,
// con qué modelo corrió, ni cuánto gastó Henkart en visión el martes.
//
// Este archivo es lo segundo. Una fila por evento, con el precio del momento
// congelado adentro.
//
// POR QUÉ APPEND-ONLY Y NO UNA MÁQUINA DE ESTADOS
//
// El diseño natural sería reserved → completed | refunded | expired, con una
// fila por operación. Eso exige un id de correlación hilado por los ocho call
// sites que hoy tocan el presupuesto, todos en el camino de la plata.
//
// Con filas autodescriptivas —cada una dice qué pasó, cuánto y cuánto costó—
// se obtiene la misma contabilidad sumando, sin tocar un solo llamador: el
// gasto real de un comercio es la suma de sus 'consumed' menos sus 'refunded'.
// Y si más adelante hace falta reconciliar reservas colgadas, estas filas son
// justo el sustrato que esa máquina necesitaría. Se empieza por lo que da el
// valor completo sin riesgo, no por lo que suena más completo.
//
// La escritura NUNCA puede romper una operación de IA: se registra lo que ya
// pasó. Un fallo acá se loguea con nivel error —un ledger que falla en
// silencio es peor que no tenerlo, porque igual se confía en él— pero no se
// propaga.

import mongoose from 'mongoose'
import { tenantPlugin } from './tenantPlugin.js'

export const LEDGER_EVENT = Object.freeze({
  // Se descontó cupo antes de llamar al proveedor.
  RESERVED: 'reserved',
  // Consumo ya ocurrido: tokens medidos, o unidades de un tenant con key propia.
  CONSUMED: 'consumed',
  // El proveedor falló y se devolvió la reserva.
  REFUNDED: 'refunded',
})

const aiConsumptionLedgerSchema = new mongoose.Schema(
  {
    // Mismo formato que AiUsage.period, para poder cruzar ambos sin convertir.
    period: { type: String, required: true, trim: true, index: true },

    event: {
      type: String,
      enum: Object.values(LEDGER_EVENT),
      required: true,
      index: true,
    },

    metric: { type: String, required: true, trim: true, index: true },

    // Identifica la OPERACIÓN, no la fila. Una misma operación produce hasta
    // tres filas —reserva, consumo, devolución— y todas comparten este valor.
    //
    // Es la pieza que permite que un reintento no cuente dos veces. Sigue el
    // patrón que usan las plataformas de pago (Stripe y quienes lo copiaron):
    // la unicidad la impone la base con un índice, no una comprobación previa
    // en el código, porque "¿ya existe?" seguido de "insertá" es la misma
    // carrera que uno está tratando de evitar, un nivel más arriba.
    //
    // Nulo cuando el llamador no informa ninguna: las filas sin clave quedan
    // fuera del índice parcial, así que esto se puede desplegar sobre los datos
    // que ya existen sin migrarlos ni romper nada.
    operationId: { type: String, trim: true, default: null },

    amount: { type: Number, required: true, min: 0 },

    // Qué mide `amount`. No se deduce de la métrica: 'vision' tiene filas de
    // las dos clases —una unidad reservada al tenant, y los tokens que esa
    // unidad gastó— y sumar las dos juntas daría un número sin sentido. Cada
    // fila dice qué es, que es la propiedad de la que depende todo el diseño.
    /**
     * Qué se está contando en `amount`. Son tres clases distintas y mezclarlas
     * hace que el reporte sume peras con manzanas:
     *
     *   units      lo que se le cobra al comercio por unidad (un análisis, una
     *              imagen, un mensaje)
     *   tokens     lo que Google cobra por token
     *   toolCalls  lo que se paga POR LLAMADA a una herramienta externa: un
     *              crédito de Tavily, una consulta de Google Search grounding
     *
     * La tercera llegó con el Bloque 7. Sin ella el enum rechazaba la fila y
     * writeLedgerEntry —que traga los errores para no tumbar la operación— la
     * descartaba dejando solo una línea de log: el costo se registraba en los
     * contadores y NO en el libro, que es la peor combinación posible porque
     * la reconciliación no tiene con qué cuadrar.
     */
    unit: {
      type: String,
      enum: ['units', 'tokens', 'toolCalls'],
      required: true,
      default: 'units',
    },

    model: { type: String, trim: true, default: null, index: true },

    // platform | tenant | none. Un consumo BYOK no le cuesta plata a Henkart,
    // pero sí consume su infraestructura: se registra igual, con costo 0.
    keySource: { type: String, trim: true, default: null, index: true },

    plan: { type: String, trim: true, default: null },

    inputTokens: { type: Number, default: null, min: 0 },
    outputTokens: { type: Number, default: null, min: 0 },
    totalTokens: { type: Number, default: null, min: 0 },

    /** Lo que le cuesta a Henkart. Cero cuando el comercio usa su propia key. */
    costUsd: { type: Number, default: 0, min: 0 },

    /**
     * Lo que el proveedor le cobro a la key usada, sea de quien sea.
     *
     * Con key de plataforma coincide con costUsd. Con key del comercio, costUsd
     * es cero y esto no. Antes no existia, asi que el consumo BYOK entraba al
     * libro con costo cero y ahi moria: el comercio no sabia cuanto gastaba y
     * Henkart no sabia cuanto le ahorraba esa key.
     *
     * Las filas anteriores a este campo no lo tienen, y ahi el fallback
     * correcto es costUsd: antes de BYOK toda key era de Henkart.
     */
    tenantProviderCostUsd: { type: Number, default: 0, min: 0 },
    costCurrency: { type: String, enum: ['USD'], default: 'USD' },
    tenantProviderCostCurrency: { type: String, enum: ['USD'], default: 'USD' },

    // El precio vigente cuando ocurrió, congelado. Sin esto, recalcular un
    // costo histórico daría otro número apenas cambie el catálogo — y los
    // modelos 3.x ya tienen anunciada una duplicación para el 1/1/2027.
    priceInputPerMillion: { type: Number, default: null, min: 0 },
    priceOutputPerMillion: { type: Number, default: null, min: 0 },
    priceCachedInputPerMillion: { type: Number, default: null, min: 0 },
    serviceTier: { type: String, trim: true, default: null },
    tierMultiplier: { type: Number, default: null, min: 0 },

    // true cuando el reparto entrada/salida se supuso a partir del total,
    // porque el proveedor solo devolvió totalTokenCount. Un costo repartido no
    // debe confundirse con uno medido.
    costEstimated: { type: Boolean, default: false },

    // true cuando el modelo no estaba en el catálogo y se aplicó la tarifa
    // conservadora. Marca una fila que conviene revisar, no un error.
    priceFallback: { type: Boolean, default: false },

    // Detalle de herramientas externas: la unidad de amount es toolCalls y
    // estos campos permiten reconstruir el gasto y su fuente desde el ledger.
    tool: { type: String, trim: true, default: null, index: true },
    toolFamily: { type: String, trim: true, default: null },
    toolQuantity: { type: Number, default: null, min: 0 },
    toolUnitCostUsd: { type: Number, default: null, min: 0 },
    toolPricingUnit: { type: String, trim: true, default: null },
    toolSourceUrl: { type: String, trim: true, default: null },
    toolPricingFallback: { type: Boolean, default: false },
    toolPricingEstimated: { type: Boolean, default: true },
    pricingVersion: { type: String, trim: true, default: null },

    // Proveedor y tarifa unitario de consumos que no se cobran por tokens.
    provider: { type: String, trim: true, default: null, index: true },
    unitLabel: { type: String, trim: true, default: null },
    unitCostUsd: { type: Number, default: null, min: 0 },
    unitPricingUnit: { type: String, trim: true, default: null },
    unitPricingSource: { type: String, trim: true, default: null },
    unitSourceUrl: { type: String, trim: true, default: null },
    unitPricingEstimated: { type: Boolean, default: false },
    unitPricingFallback: { type: Boolean, default: false },
  },
  {
    // Sin updatedAt: una fila del ledger no se modifica. Si algo estuvo mal, se
    // corrige con otra fila, como en cualquier libro contable.
    timestamps: { createdAt: true, updatedAt: false },
    minimize: false,
  },
)

// El acceso principal: qué gastó un comercio, del más reciente al más viejo.
aiConsumptionLedgerSchema.index({ tenantId: 1, createdAt: -1 })

// Cierre mensual por comercio y métrica.
aiConsumptionLedgerSchema.index({ tenantId: 1, period: 1, metric: 1 })

// Costo de plataforma por modelo: "¿cuánto nos costó 3.6-flash este mes?".
// No lleva tenantId porque es justamente la pregunta cross-tenant.
aiConsumptionLedgerSchema.index({ period: 1, model: 1 })

/**
 * Idempotencia: una operación no puede dejar dos veces el mismo movimiento.
 *
 * El evento entra en la clave porque una misma operación produce legítimamente
 * una reserva, un consumo y quizá una devolución. Lo que no puede haber son dos
 * consumos de la misma operación — eso es un reintento contado dos veces.
 *
 * PARCIAL, y es lo que hace seguro desplegarlo: solo entran al índice las filas
 * que tienen operationId. Todo lo escrito hasta hoy lo tiene en null y queda
 * afuera, así que el índice se construye sobre datos existentes sin colisiones
 * y sin migración previa.
 *
 * La violación de este índice NO es un error: es la respuesta correcta a un
 * reintento, y writeLedgerEntry la trata como tal.
 */
aiConsumptionLedgerSchema.index(
  { tenantId: 1, operationId: 1, event: 1 },
  {
    unique: true,
    partialFilterExpression: { operationId: { $type: 'string' } },
  },
)

aiConsumptionLedgerSchema.plugin(tenantPlugin)

const AiConsumptionLedger =
  mongoose.models.AiConsumptionLedger ||
  mongoose.model('AiConsumptionLedger', aiConsumptionLedgerSchema)

export default AiConsumptionLedger
