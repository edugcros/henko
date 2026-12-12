// 📁 src/models/platformAiSettingModel.js
//
// Ajustes de plataforma que se pueden cambiar sin reiniciar el servicio.
//
// POR QUÉ EXISTE
//
// El techo de gasto vivía solo en AI_PLATFORM_MONTHLY_TOKEN_BUDGET, y esa
// variable requiere reiniciar Render para tomar efecto. Es aceptable para
// configurar algo con tiempo; no lo es para el único caso en que ese número
// importa de verdad: el disyuntor cortó, la IA está caída para todos los
// comercios de la key compartida, y hay que moverlo AHORA.
//
// POR QUÉ APPEND-ONLY, IGUAL QUE EL LEDGER
//
// La alternativa era un documento con el valor actual más un campo
// updatedBy. Eso deja el "quién y cuándo" en un solo renglón que la
// modificación siguiente pisa, y el historial de un límite de seguridad es
// justamente lo que se quiere mirar cuando algo salió mal.
//
// Acá la fila más reciente ES el valor vigente. No hay un "estado actual"
// separado del historial que pueda quedar desincronizado con él, y el audit
// trail no es un agregado: es la estructura.
//
// `value: null` es un valor legítimo y significa "volver a la variable de
// entorno". Sin eso, poner un override sería irreversible sin un deploy, que
// es exactamente lo que este archivo vino a evitar.

import mongoose from 'mongoose'

export const PLATFORM_AI_SETTINGS = Object.freeze({
  MONTHLY_TOKEN_BUDGET: 'monthlyTokenBudget',

  // El techo en PLATA, que es lo que Henkart paga de verdad.
  //
  // El de tokens no lo reemplaza: miden cosas distintas. Entre gemini-3.6-flash
  // y 3.1-flash-lite hay 5x de diferencia de tarifa, así que el mismo tope de
  // tokens puede costar veinte dólares o cien según qué modelo esté
  // respondiendo, y eso lo decide la cadena de respaldo, no nosotros.
  MONTHLY_USD_BUDGET: 'monthlyUsdBudget',

  PER_TENANT_SHARE: 'perTenantShare',

  /**
   * El interruptor general: 1 = IA apagada para todos, null = prendida.
   *
   * Es un ajuste aparte y no un freno en cero porque en los frenos el cero
   * significa "sin límite" (UNLIMITED). Apagar y no limitar son opuestos, y
   * compartir un número entre los dos fue lo que dejó a la plataforma sin freno
   * creyendo que había apagado la IA.
   */
  AI_DISABLED: 'aiDisabled',

  /**
   * El freno de VELOCIDAD: cuantas operaciones de IA por ventana y comercio.
   *
   * Los dos techos de arriba miden acumulado y por eso no protegen contra un
   * bug: un loop en el agente quema el presupuesto del mes en una hora y el
   * disyuntor recien se entera cuando ya paso. Estos miden ritmo.
   *
   * Viven aca y no solo como variable de entorno por el mismo motivo que los
   * techos: cuando hay que aflojarlos —un comercio con una migracion grande,
   * una campana— la variable exige un deploy, y cuando hay que apretarlos es
   * porque algo ya se esta desbocando.
   */
  RATE_PER_MINUTE: 'ratePerMinute',
  RATE_PER_HOUR: 'ratePerHour',

  // Precio mensual de cada plan, EN PESOS.
  //
  // Viven acá y no en una colección propia porque esto ya es lo que el dueño de
  // la plataforma edita en caliente, con historial de quién cambió qué y por
  // qué. Un precio necesita exactamente eso: dentro de tres meses, "¿por qué el
  // starter pasó de 40.000 a 52.000?" se contesta con la fila, no con la
  // memoria de nadie.
  //
  // El nombre del modelo dice "AiSetting" y estos no son de IA: es deuda de
  // nombre que no justifica duplicar el mecanismo entero ni migrar la colección.
  //
  // Están los dos planes del catálogo y nada más: los dos se pagan, así que
  // los dos tienen precio que el dueño puede mover desde el panel.
  PLAN_PRICE_STARTER: 'planPriceStarterArs',
  PLAN_PRICE_PRO: 'planPriceProArs',

  /**
   * Pesos por dólar. Lo único que cruza las dos monedas del negocio.
   *
   * POR QUÉ NO PUEDE SEGUIR SIENDO SOLO UNA VARIABLE DE ENTORNO
   *
   * Los planes se cobran en pesos y los proveedores de IA facturan en dólares,
   * así que el margen —ingreso menos costo— es el único cálculo donde el cruce
   * es inevitable. Ese cruce usa este número.
   *
   * Estaba solo en USD_ARS_RATE, con default 1530. O sea que corregirlo exigía
   * un deploy, y mientras nadie lo hacía el margen de TODOS los comercios se
   * calculaba con un dólar viejo. Con la variación que tiene el peso, eso no es
   * un detalle de presentación: es la rentabilidad mal medida, y mal medida
   * siempre para el mismo lado —el dólar sube, el costo real sube, y el margen
   * se sigue informando como si no—.
   *
   * Acá queda con autor, fecha y motivo, igual que los precios, y el createdAt
   * de la última fila es lo que permite avisar "este valor tiene 47 días".
   */
  USD_ARS_RATE: 'usdArsRate',

  /**
   * Lo que Henkart paga por mes por cada servicio fijo, EN DÓLARES y con los
   * impuestos que suma la tarjeta.
   *
   * POR QUÉ ACÁ Y NO SOLO EN VARIABLES DE ENTORNO
   *
   * Estaban solo en PLATFORM_INFRA_MONTHLY_COST_USD y PLATFORM_STORAGE_MONTHLY_COST_USD,
   * con tarifas públicas de USD 171 por defecto. Con todo en planes gratis, el
   * margen informaba una pérdida de $ 276.863 que no existía, y corregirla exigía
   * entrar a Render y redesplegar. El día que se empiece a pagar un servicio, el
   * dueño lo carga acá, con fecha y motivo.
   *
   * Un renglón por servicio y no un total: dentro de seis meses «¿por qué subió
   * el fijo?» se contesta con la fila de la base de datos y no con una suma.
   *
   * Mientras no haya ninguno cargado manda el entorno. Desde que se carga uno,
   * mandan estos y el que esté vacío cuenta como cero (ver getPlatformFixedCosts).
   */
  FIXED_COST_SERVER: 'fixedCostServerUsd',
  FIXED_COST_WEB: 'fixedCostWebUsd',
  FIXED_COST_DATABASE: 'fixedCostDatabaseUsd',
  FIXED_COST_IMAGES: 'fixedCostImagesUsd',
  FIXED_COST_OTHER: 'fixedCostOtherUsd',

  /**
   * Los tres supuestos con los que un cobro se vuelve neto, como proporción (0,21 = 21%).
   *
   * POR QUÉ ACÁ Y NO SOLO EN VARIABLES DE ENTORNO
   *
   * No son técnicos: dependen de la condición fiscal del dueño y de lo que cobran
   * Mercado Pago y la tarjeta. Cambian con el negocio —el IVA, el día que el dueño pasa
   * de monotributista a responsable inscripto— y cambiarlos en Render exigía un deploy
   * que no deja ni autor ni motivo.
   *
   * No solo mueven el margen: el tope de IA de cada plan sale del neto (ver
   * getPlanAiUsdCeiling), así que con un IVA de más el comercio recibe menos IA, y con
   * uno de menos, más. Mientras no haya uno cargado, manda el entorno.
   */
  PLAN_PRICE_TAX_RATE: 'planPriceTaxRate',
  SUBSCRIPTION_PAYMENT_FEE_RATE: 'subscriptionPaymentFeeRate',
  AI_PROVIDER_TAX_RATE: 'aiProviderTaxRate',
})

const platformAiSettingSchema = new mongoose.Schema(
  {
    setting: {
      type: String,
      enum: Object.values(PLATFORM_AI_SETTINGS),
      required: true,
    },

    // null = sin override, manda la variable de entorno.
    value: { type: Number, default: null, min: 0 },

    // El valor que estaba vigente antes de este cambio. Redundante con la fila
    // anterior a propósito: leer "de 200M a 400M" en una sola fila es lo que
    // hace útil el historial cuando se lo mira apurado.
    previousValue: { type: Number, default: null, min: 0 },

    // Solo en el precio de un plan: el dólar del Banco Central del día en que se puso.
    // Los créditos de ese precio salen de acá y no del dólar de hoy: si no, cambiarían
    // todos los días sin que nadie tocara el precio.
    usdArs: { type: Number, default: null, min: 0 },

    changedByEmail: { type: String, required: true, trim: true },
    changedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },

    // Por qué se cambió. Se pide en la pantalla: dentro de tres meses el número
    // solo no explica nada, y quien lo mire va a ser otra persona o vos sin el
    // contexto de hoy.
    reason: { type: String, trim: true, default: '' },
  },
  {
    // Una fila de auditoría no se edita. Si el valor tiene que cambiar, se
    // agrega otra.
    timestamps: { createdAt: true, updatedAt: false },
  },
)

// El acceso principal: el valor vigente de un ajuste es su fila más reciente.
platformAiSettingSchema.index({ setting: 1, createdAt: -1 })

// Deliberadamente SIN tenantPlugin: es configuración de la plataforma, no de un
// comercio — mismo criterio que aiPlatformUsageModel.

const PlatformAiSetting =
  mongoose.models.PlatformAiSetting || mongoose.model('PlatformAiSetting', platformAiSettingSchema)

export default PlatformAiSetting
