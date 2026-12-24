// 📁 src/models/tenantModel.js
// VERSIÓN PRODUCCIÓN - MULTI-TENANT

import mongoose from 'mongoose'

import {
  buildDomainKeys,
  normalizeDomainValue,
  normalizeHostname,
  normalizeSlug,
} from '../utils/domainUtils.js'
import { encryptSecret, decryptSecret } from '../services/aiAgent/secretCryptoService.js'
import { POLICY_MAX_LENGTH } from '../services/tenant/legalTexts.js'

const { Schema } = mongoose

// =====================================================
// Domain Schema
// =====================================================

const domainSchema = new Schema(
  {
    hostname: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },

    normalizedHostname: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },

    type: {
      type: String,
      enum: ['platform_subdomain', 'custom_domain'],
      default: 'platform_subdomain',
      index: true,
    },

    /**
     * Qué superficie sirve este dominio.
     *
     * 'both' existe para el comercio que usa UN SOLO dominio: la tienda en la
     * raíz y el panel en una ruta. Sin este valor había que elegir, y elegir
     * rompía la mitad: el contexto se derivaba del hostname y las dos guardas
     * de ruta son excluyentes —requireAdminDomain exige contexto admin y
     * requireShopDomain lo prohíbe—, así que un dominio marcado como tienda
     * devolvía 403 en las 27 rutas del panel y uno marcado como admin devolvía
     * 403 en las 30 de la tienda.
     *
     * Los comercios con dominios separados siguen en 'storefront' y 'admin', y
     * se comportan exactamente igual que antes.
     */
    context: {
      type: String,
      enum: ['storefront', 'admin', 'both'],
      default: 'storefront',
      index: true,
    },

    status: {
      type: String,
      enum: ['pending', 'active', 'failed', 'disabled'],
      default: 'active',
      index: true,
    },

    isPrimary: {
      type: Boolean,
      default: false,
      index: true,
    },

    verificationToken: {
      type: String,
      default: null,
      select: false,
    },

    verifiedAt: {
      type: Date,
      default: null,
    },

    /**
     * Estado del certificado TLS de ESTE dominio.
     *
     * EL VALOR INICIAL SALE DEL TIPO, NO DEL ENTORNO
     *
     * Antes lo escribía el alta de comercio como
     * `env.isProduction ? 'active' : 'not_required'`. Eso hacía que el campo
     * dijera en qué entorno corre el proceso, no cómo está el certificado: en
     * producción quedaba 'active' sin que nada lo hubiera comprobado.
     *
     * Y la diferencia importa según el tipo:
     *
     *   platform_subdomain  lo cubre el certificado wildcard de la plataforma.
     *                       No hay nada propio que emitir ni que vigilar, así
     *                       que 'not_required' es literal — y 'active' sería
     *                       afirmar que emitimos uno.
     *
     *   custom_domain       necesita su propio certificado. Arranca en
     *                       'pending' y solo pasa a 'active' cuando el
     *                       proveedor confirma la emisión. Declararlo activo de
     *                       entrada haría que el panel dijera que está todo
     *                       bien mientras el comercio ve un error de
     *                       certificado en el navegador.
     *
     * `type` se declara antes que este campo, así que ya tiene su valor cuando
     * corre este default.
     */
    sslStatus: {
      type: String,
      enum: ['pending', 'active', 'failed', 'not_required'],
      default: function initialSslStatus() {
        return this.type === 'custom_domain' ? 'pending' : 'not_required'
      },
    },

    lastCheckedAt: {
      type: Date,
      default: null,
    },

    /**
     * Lo que el BORDE pide además de nuestra verificación de propiedad.
     *
     * Nuestro TXT prueba que el dominio es del comercio. Si ese hostname ya
     * está dado de alta en otra cuenta del proveedor —una landing vieja, un
     * sitio anterior— el borde exige su propia prueba antes de servirlo.
     *
     * Se guarda para poder mostrárselo al comercio: sin esto, el dominio figura
     * verificado de nuestro lado y la tienda no anda, sin nada en pantalla que
     * explique qué falta. Vacío es el caso normal.
     */
    edgeVerification: {
      type: [
        {
          _id: false,
          type: { type: String },
          name: String,
          value: String,
          motivo: String,
        },
      ],
      default: undefined,
    },
  },
  { _id: false },
)

domainSchema.pre('validate', function normalizeDomain() {
  if (this.hostname) {
    this.hostname = normalizeDomainValue(this.hostname)
    this.normalizedHostname = normalizeHostname(this.hostname)
  }
})

// =====================================================
// Tenant Schema
// =====================================================

const tenantSchema = new Schema(
  {
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },

    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },

    domains: {
      type: [domainSchema],
      default: [],
    },

    adminDomains: {
      type: [domainSchema],
      default: [],
    },

    /**
     * Campo denormalizado para garantizar unicidad global cruzada
     * entre domains y adminDomains.
     */
    domainKeys: {
      type: [String],
      default: [],
      select: false,
    },

    /**
     * Compatibilidad temporal con registros legacy.
     */
    legacyDomains: {
      type: [String],
      default: [],
      select: false,
    },

    legacyAdminDomains: {
      type: [String],
      default: [],
      select: false,
    },

    ownerUserId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },

    status: {
      type: String,
      enum: ['active', 'suspended', 'deleted'],
      default: 'active',
      index: true,
    },

    /**
     * Por qué, cuándo y quién suspendió este comercio.
     *
     * El estado solo no alcanza. Suspender a un comercio que paga es una
     * decisión que alguien va a discutir —puede ser el comercio mismo, puede ser
     * uno dentro de dos meses sin recordar nada— y sin motivo ni autor no hay
     * con qué responder. Es el mismo criterio que los precios de los planes y el
     * tipo de cambio: la decisión queda con su justificación al lado.
     *
     * Se limpian al reactivar: un comercio activo con un motivo de suspensión
     * colgado se lee como si estuviera suspendido.
     */
    suspendedAt: { type: Date, default: null },
    suspendedReason: { type: String, default: null, trim: true },
    suspendedByEmail: { type: String, default: null, trim: true },

    /**
     * Cuándo se borraron los datos de un comercio dado de baja.
     *
     * La purga (services/platform/tenantPurgeService.js) corre a los 10 días de la baja
     * y deja de este documento solo lo que hace falta para que los reportes viejos sigan
     * diciendo de quién era cada gasto. Con la fecha puesta, la purga no lo vuelve a tocar.
     */
    purgedAt: { type: Date, default: null },

    plan: {
      type: String,
      // Solo dos planes, y los dos se pagan. `free` y `enterprise` se sacaron.
      //
      // El default es el más chico: un tenant nuevo arranca en starter con
      // subscriptionStatus 'trialing', y a los 14 días el corte por suscripción
      // decide si sigue. Antes el default era 'free' y eso alcanzaba para no
      // regalar cuota; ahora quien no paga se distingue por el estado, no por
      // el plan (ver getSubscriptionState).
      enum: ['starter', 'pro'],
      default: 'starter',
      index: true,
    },

    subscriptionStatus: {
      type: String,
      enum: ['trialing', 'active', 'past_due', 'cancelled', 'expired'],
      default: 'trialing',
      index: true,
    },

    trialEndsAt: {
      type: Date,
      default: null,
    },

    // Cuándo entró en mora. El corte de IA por falta de pago se cuenta desde
    // acá (AI_SUBSCRIPTION_GRACE_DAYS) y no desde updatedAt, que cambia cada
    // vez que el comercio toca cualquier cosa del panel.
    subscriptionPastDueAt: {
      type: Date,
      default: null,
    },

    // La pausa de la tienda por falta de pago (services/platform/storePauseService.js):
    // desde cuándo, y qué avisos ya salieron. Si está en pausa se calcula al momento.
    storePause: {
      pauseAt: { type: Date, default: null },
      firstNoticeAt: { type: Date, default: null },
      reminderAt: { type: Date, default: null },
      pausedNoticeAt: { type: Date, default: null },
    },

    // Identidad de correo propia del comercio.
    //
    // Sin esto, todos los comercios mandan desde la dirección de la
    // plataforma y solo se distinguen por el nombre visible: el comprador ve
    // "Tienda X <no-reply@plataforma.com>", que es exactamente el patrón que
    // los filtros antispam castigan y que a un comercio con marca propia le
    // resulta inaceptable.
    //
    // Un dominio solo puede usarse como remitente cuando está verificado por
    // DNS (SPF/DKIM). Mientras tanto el estado queda en 'pending' y los
    // correos siguen saliendo por la plataforma — nunca se intenta enviar
    // desde un dominio sin verificar, porque eso rebota o cae en spam.
    email: {
      fromAddress: {
        type: String,
        default: '',
        lowercase: true,
        trim: true,
      },

      // Solo el dominio, derivado de fromAddress. Se guarda aparte porque es
      // la unidad que se verifica y la que se consulta contra el proveedor.
      domain: {
        type: String,
        default: '',
        lowercase: true,
        trim: true,
      },

      // Con qué proveedor se verificó este dominio ('sendgrid', 'ses', ...).
      //
      // No es informativo: los registros DKIM que publicó el comercio
      // autorizan a UN servicio y a ninguno otro. Si la plataforma cambia de
      // proveedor, este dominio deja de estar autorizado aunque el estado
      // siga diciendo 'verified' — y seguir usándolo como remitente haría
      // rebotar cada correo. Por eso resolveSenderAddress lo compara contra
      // el proveedor activo antes de confiar en el estado.
      //
      // Vacío significa 'sendgrid': son los registros anteriores a que
      // hubiera más de un proveedor.
      provider: {
        type: String,
        default: '',
        trim: true,
      },

      // Id del dominio en el proveedor, cuando se lo creó por API.
      providerDomainId: {
        type: String,
        default: '',
        trim: true,
      },

      status: {
        type: String,
        enum: ['none', 'pending', 'verified', 'failed'],
        default: 'none',
        index: true,
      },

      // Registros DNS que el comercio tiene que cargar. Los devuelve el
      // proveedor al dar de alta el dominio.
      dnsRecords: {
        type: [
          {
            _id: false,
            record: { type: String, default: '' },
            name: { type: String, default: '' },
            type: { type: String, default: '' },
            value: { type: String, default: '' },
            priority: { type: Number, default: null },
          },
        ],
        default: [],
      },

      verifiedAt: { type: Date, default: null },
      lastCheckedAt: { type: Date, default: null },
      lastError: { type: String, default: '' },
    },

    // Credenciales propias de IA (BYOK). Cuando están activas, el consumo del
    // comercio sale de su proyecto de Google y no de la key de la plataforma:
    // deja de competir por la misma cuota que el resto y paga lo suyo.
    // Ver src/services/ai/aiCredentialsService.js.
    ai: {
      geminiApiKey: {
        type: String,
        default: '',
        select: false,
        set: value => (value ? encryptSecret(value) : ''),
        get: value => (value ? decryptSecret(value) : ''),
      },

      byokEnabled: {
        type: Boolean,
        default: false,
      },

      updatedAt: {
        type: Date,
        default: null,
      },
    },

    currency: {
      type: String,
      default: 'ARS',
      uppercase: true,
      trim: true,
    },

    locale: {
      type: String,
      default: 'es-AR',
      trim: true,
    },

    timezone: {
      type: String,
      default: 'America/Argentina/Buenos_Aires',
      trim: true,
    },

    country: {
      type: String,
      default: 'AR',
      uppercase: true,
      trim: true,
    },

    onboarding: {
      completed: {
        type: Boolean,
        default: false,
      },

      step: {
        type: String,
        enum: ['account', 'store', 'theme', 'products', 'payments', 'domain', 'completed'],
        default: 'account',
      },

      completedAt: {
        type: Date,
        default: null,
      },
    },

    integrations: {
      meta: {
        pixelId: {
          type: String,
          default: null,
          trim: true,
        },

        accessToken: {
          type: String,
          default: null,
          select: false,
          set: value => (value ? encryptSecret(value) : value),
          get: value => (value ? decryptSecret(value) : value),
        },

        isEnabled: {
          type: Boolean,
          default: false,
        },

        connectedAt: {
          type: Date,
          default: null,
        },

        updatedAt: {
          type: Date,
          default: null,
        },
      },

      mercadopago: {
        mode: {
          type: String,
          enum: ['test', 'production'],
          default: 'test',
        },

        publicKey: {
          type: String,
          trim: true,
        },

        accessToken: {
          type: String,
          select: false,
          set: value => (value ? encryptSecret(value) : value),
          get: value => (value ? decryptSecret(value) : value),
        },

        // Clave secreta de webhooks de la aplicación de Mercado Pago DEL COMERCIO
        // (cada aplicación tiene la suya). Cifrada en reposo igual que el token.
        webhookSecret: {
          type: String,
          select: false,
          set: value => (value ? encryptSecret(value) : value),
          get: value => (value ? decryptSecret(value) : value),
        },

        isEnabled: {
          type: Boolean,
          default: false,
        },

        connectedAt: {
          type: Date,
          default: null,
        },

        updatedAt: {
          type: Date,
          default: null,
        },

        // Cuándo se avisó a la plataforma que esta tienda cobra sin la clave de webhooks.
        // Solo sirve para no repetir el correo cada seis horas (paymentOrderService).
        webhookSecretMissingNotifiedAt: {
          type: Date,
          default: null,
        },
      },

      // La cuenta de Mercado Pago con la que Henkart cobra las suscripciones. Solo en la cuenta
      // de Henkart, y solo la escribe el dueño de la plataforma (paymentConfigCtrl). Va aparte
      // de `mercadopago`, que son las claves de una tienda y las cambia cualquier admin.
      platformMercadoPago: {
        isEnabled: { type: Boolean, index: { sparse: true } },
        publicKey: { type: String, trim: true },
        accessToken: {
          type: String,
          select: false,
          set: value => (value ? encryptSecret(value) : value),
          get: value => (value ? decryptSecret(value) : value),
        },
        webhookSecret: {
          type: String,
          select: false,
          set: value => (value ? encryptSecret(value) : value),
          get: value => (value ? decryptSecret(value) : value),
        },
        connectedAt: { type: Date },
        updatedAt: { type: Date },
        updatedByEmail: { type: String, trim: true, lowercase: true },
      },

      /**
       * Suscripción del comercio A Henkart (no la de sus compradores).
       *
       * ESTOS CAMPOS NO ESTABAN DECLARADOS.
       *
       * El controlador y el webhook escribían en `integrations.
       * subscriptionMercadoPago.*` desde siempre, y el schema es estricto: cada
       * una de esas escrituras se descartaba en silencio. El `subscriptionId`
       * nunca se guardó, así que el webhook no tenía cómo encontrar al comercio.
       *
       * Y era peor que "no lo encuentra": Mongoose 6 trae `strictQuery` en true,
       * que borra del FILTRO las rutas no declaradas. `findOne({'integrations.
       * subscriptionMercadoPago.subscriptionId': x})` se convertía en
       * `findOne({})` y devolvía un tenant cualquiera — el primero de la
       * colección. Un evento de cancelación de una suscripción inexistente
       * cancelaba al comercio equivocado.
       *
       * FECHAS: las escribe el proveedor, no nosotros. Un valor nulo significa
       * "Mercado Pago todavía no lo dijo", que es un dato honesto; inventarlo
       * con hoy+30 producía una fecha que se muestra igual de segura y es falsa.
       */
      subscriptionMercadoPago: {
        subscriptionId: { type: String, default: null, trim: true, index: true },
        status: { type: String, default: null, trim: true },
        payerEmail: { type: String, default: null, trim: true, lowercase: true },
        planSelected: { type: String, default: null, trim: true },

        // Una baja de plan rige desde la próxima renovación: hasta ese cobro el comercio
        // sigue con lo que pagó. La aplica el webhook del cobro (handlePaymentAuthorized).
        pendingPlan: { type: String, default: null, trim: true },
        pendingPlanEffectiveAt: { type: Date, default: null },
        pendingPlanRequestedAt: { type: Date, default: null },
        pendingPlanSubscriptionId: { type: String, default: null, trim: true },

        // Suscripciones que quedaron sin dar de baja en Mercado Pago: la que reemplazó
        // una subida de plan, o un enlace que no se pudo cancelar. Mientras estén acá,
        // la auditoría de suscripciones reintenta la baja. Sin esto, un fallo al
        // cancelar solo quedaba en el log y la vieja seguía cobrando junto a la nueva.
        toCancelSubscriptionIds: { type: [String], default: [] },

        // Ciclo de facturación, tal como lo informa Mercado Pago.
        currentPeriodStart: { type: Date, default: null },
        currentPeriodEnd: { type: Date, default: null },
        nextBillingAt: { type: Date, default: null },

        // Cancelación: pedida y efectiva son cosas distintas — se puede pedir
        // hoy una baja que recién corre al final del período pago.
        cancelAt: { type: Date, default: null },
        cancelledAt: { type: Date, default: null },

        // Lo que paga de verdad, según Mercado Pago. La cuota de la suscripción puede no
        // ser el precio de catálogo: quien se suscribió antes de un aumento sigue con la
        // suya, y una baja programada ya bajó la del próximo cobro. Null: todavía no se
        // supo, y los reportes usan el catálogo.
        amountArs: { type: Number, default: null },
        lastPaymentAmountArs: { type: Number, default: null },
        // La fecha de ese cobro, según Mercado Pago. Los avisos llegan desordenados: sin
        // ella, uno atrasado reemplazaba el importe por el de un cobro anterior. Y un
        // reporte de un mes pasado no puede usar un cobro posterior.
        lastPaymentAmountAt: { type: Date, default: null },
        // El id en Mercado Pago de ese cobro. Algunos avisos `payment` no dicen de qué
        // suscripción son (el primer cobro con tarjeta desde el panel): con esto, el
        // reembolso o el contracargo de ese cobro encuentra igual a su comercio.
        lastPaymentId: { type: String, default: null, trim: true },
        // De qué suscripción es ese cobro. Un cambio de plan da de alta otra y deja el
        // cobro del plan anterior, que usan el cupo y el margen hasta que se registre el
        // nuevo: con esto la auditoría sabe que todavía falta registrar ese cobro.
        lastPaymentSubscriptionId: { type: String, default: null, trim: true },
        // De qué suscripción ya se le avisó al dueño, por correo, que falta el cobro. La
        // auditoría corre cada hora y en cada arranque: sin esto, un comercio sin cobro
        // mandaba un correo por pasada. Va por suscripción y no por comercio: un cambio
        // de plan da de alta otra, y si a esa también le falta el cobro se avisa de nuevo.
        chargeAlertSubscriptionId: { type: String, default: null, trim: true },
        // Aplicar el precio del catálogo a esta suscripción falló con ese precio: no se
        // reintenta sola, para que una suscripción rota no frene a las demás.
        amountSyncFailedForArs: { type: Number, default: null },
        amountSyncError: { type: String, default: null, trim: true },
        // Hasta cuándo una aplicación del precio tiene tomada esta suscripción. Otra
        // que corra a la vez (dos pestañas) la saltea: si no, las dos leían la cuota
        // vieja en Mercado Pago y las dos le mandaban el mail.
        amountSyncClaimedUntil: { type: Date, default: null },

        // El aumento que ya se le avisó por correo: cuánto va a pagar, por qué plan y
        // suscripción, desde qué cobro y cuándo se le avisó. `announcedAppliedAt` nulo
        // quiere decir que Mercado Pago todavía tiene la cuota anterior, porque antes de
        // esa fecha hay un cobro más: lo cambia la auditoría de suscripciones.
        announcedAmountArs: { type: Number, default: null },
        announcedPlan: { type: String, default: null, trim: true },
        announcedSubscriptionId: { type: String, default: null, trim: true },
        announcedFrom: { type: Date, default: null },
        announcedAt: { type: Date, default: null },
        announcedAppliedAt: { type: Date, default: null },

        lastPaymentAt: { type: Date, default: null },
        lastFailureAt: { type: Date, default: null },
        failureReason: { type: String, default: null, trim: true },

        // El último cobro que se deshizo después de aprobado. El id es lo que evita
        // aplicarlo dos veces: el mismo cobro llega por varios avisos. El motivo solo
        // vale con el comercio en past_due: es lo que el panel le explica.
        reversedPaymentId: { type: String, default: null, trim: true },
        reversalReason: { type: String, default: null, trim: true },
        reversedAt: { type: Date, default: null },

        // En qué estado estaba al pausarse: reactivar lo devuelve ahí. Sin esto, una
        // pausa le borraría la deuda a quien ya venía con el pago pendiente.
        pausedFromStatus: { type: String, default: null, trim: true },

        subscribedAt: { type: Date, default: null },
        updatedAt: { type: Date, default: null },

        // Cuándo la auditoría lo comparó con Mercado Pago por última vez (con respuesta).
        // Con esto se cuenta quién quedó atrasado.
        auditedAt: { type: Date, default: null },
        // Cuándo lo intentó por última vez, haya contestado Mercado Pago o no. La auditoría
        // va por tandas y este es el orden: el que falló pasa al final de la fila.
        auditAttemptedAt: { type: Date, default: null },
      },
    },

    settings: {
      branding: {
        logoUrl: {
          type: String,
          default: null,
        },

        faviconUrl: {
          type: String,
          default: null,
        },
      },

      store: {
        description: {
          type: String,
          default: '',
          maxlength: 300,
        },

        contactEmail: {
          type: String,
          default: null,
          lowercase: true,
          trim: true,
        },

        contactPhone: {
          type: String,
          default: null,
          trim: true,
        },

        address: {
          type: String,
          default: '',
        },

        // Quién vende, para las páginas legales: la ley pide mostrarlo antes de la compra.
        legalName: {
          type: String,
          default: '',
          trim: true,
          maxlength: 120,
        },

        taxId: {
          type: String,
          default: '',
          trim: true,
          maxlength: 20,
        },
      },

      // Textos legales propios. Vacío = se muestra el texto modelo (legalTexts.js).
      policies: {
        terms: { type: String, default: '', maxlength: POLICY_MAX_LENGTH },
        privacy: { type: String, default: '', maxlength: POLICY_MAX_LENGTH },
        returns: { type: String, default: '', maxlength: POLICY_MAX_LENGTH },
        shipping: { type: String, default: '', maxlength: POLICY_MAX_LENGTH },

        // Solo en la cuenta de Henkart: sus condiciones como proveedor (platformLegal.js).
        platformTerms: { type: String, default: '', maxlength: POLICY_MAX_LENGTH },
        platformPrivacy: { type: String, default: '', maxlength: POLICY_MAX_LENGTH },
      },

      checkout: {
        allowGuestCheckout: {
          type: Boolean,
          default: true,
        },

        defaultCurrency: {
          type: String,
          default: 'ARS',
          uppercase: true,
        },
      },

      // Lo que la tienda publica para los buscadores (website/api/seo.js).
      seo: {
        // El código de la etiqueta HTML con la que Google Search Console verifica que la tienda
        // es del comercio: solo el valor de content. Lo valida tenantSettingsCtrl.
        googleSiteVerification: { type: String, default: null, trim: true, maxlength: 100 },
      },

      features: {
        promotionalBlocks: {
          type: Boolean,
          default: true,
        },

        aiProductEnrichment: {
          type: Boolean,
          default: true,
        },

        customDomain: {
          type: Boolean,
          default: true,
        },
      },
    },

    metadata: {
      type: Map,
      of: Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
    minimize: false,
  },
)

// =====================================================
// Indexes
// =====================================================

tenantSchema.index({ status: 1, plan: 1 })
// ownerUserId y los hostname, normalizedHostname y status de `domains` y
// `adminDomains` ya llevan `index: true` en su campo (en domainSchema, para los
// dominios). Declararlos también acá definía el mismo índice dos veces, y
// Mongoose 7+ lo avisa en cada arranque.

/**
 * Índice único real y cruzado para impedir que el mismo hostname
 * exista como storefront en un tenant y admin domain en otro.
 *
 * LLEVABA `sparse: true` Y ESO LO DEJABA SIN CREAR
 *
 * MongoDB rechaza la combinación: «cannot mix "partialFilterExpression" and
 * "sparse" options». Con autoIndex en false —que es como corre producción, ver
 * el log de arranque— el error no salía por ningún lado: el índice simplemente
 * no existía, y la unicidad global de dominios entre comercios no la
 * garantizaba nada.
 *
 * Apareció recién cuando una prueba llamó a Tenant.init(), que es lo que fuerza
 * la construcción.
 *
 * `sparse` sobra: partialFilterExpression ya excluye los documentos sin la
 * clave, y con más precisión —solo indexa las entradas que son string—.
 */
tenantSchema.index(
  { domainKeys: 1 },
  {
    unique: true,
    partialFilterExpression: {
      domainKeys: { $type: 'string' },
    },
  },
)

/**
 * Un dominio de envío de correo (email.domain) solo puede estar reclamado
 * por un comercio a la vez — sin esto, dos tenants pueden registrar el mismo
 * dominio (la cuenta de SendGrid es compartida entre todos) y, si el dueño
 * real ya lo verificó por DNS, el otro comercio queda mostrando "verificado"
 * y enviando correo con esa identidad sin controlar el dominio. Última línea
 * de defensa contra la carrera; el chequeo principal vive en
 * tenantEmailDomainService.js antes de llamar al proveedor.
 *
 * LLEVABA `$ne: ''` Y POR ESO TAMPOCO SE CREÓ NUNCA
 *
 * MongoDB no admite `$ne` dentro de un partialFilterExpression: solo acepta
 * $exists, $eq, $gt, $gte, $lt, $lte, $type y $and. Rechazaba el índice con
 * «Expression not supported in partial index: $not», y como producción corre
 * con autoIndex en false, el error no aparecía en ningún lado — la "última
 * línea de defensa" que describe el comentario de arriba no existía.
 *
 * `$gt: ''` hace exactamente lo que se buscaba: los strings se ordenan, y
 * cualquiera con contenido es mayor que el vacío. Es de los operadores
 * soportados.
 */
tenantSchema.index(
  { 'email.domain': 1 },
  {
    unique: true,
    partialFilterExpression: {
      'email.domain': { $type: 'string', $gt: '' },
    },
  },
)

// =====================================================
// Hooks
// =====================================================

tenantSchema.pre('validate', function normalizeTenant() {
  if (this.slug) {
    this.slug = normalizeSlug(this.slug)
  }

  if (this.currency) {
    this.currency = String(this.currency).toUpperCase()
  }

  if (this.country) {
    this.country = String(this.country).toUpperCase()
  }

  if (Array.isArray(this.domains)) {
    this.domains = this.domains.map(domain => {
      if (typeof domain === 'string') {
        return {
          hostname: normalizeDomainValue(domain),
          normalizedHostname: normalizeHostname(domain),
          type: domain.includes(this.slug) ? 'platform_subdomain' : 'custom_domain',
          context: 'storefront',
          status: 'active',
          isPrimary: false,
        }
      }

      return domain
    })
  }

  if (Array.isArray(this.adminDomains)) {
    this.adminDomains = this.adminDomains.map(domain => {
      if (typeof domain === 'string') {
        return {
          hostname: normalizeDomainValue(domain),
          normalizedHostname: normalizeHostname(domain),
          type: domain.includes(this.slug) ? 'platform_subdomain' : 'custom_domain',
          context: 'admin',
          status: 'active',
          isPrimary: false,
        }
      }

      return domain
    })
  }

  const activePrimaryStorefrontDomains = this.domains.filter(domain => {
    return domain.status === 'active' && domain.isPrimary
  })

  const activePrimaryAdminDomains = this.adminDomains.filter(domain => {
    return domain.status === 'active' && domain.isPrimary
  })

  if (activePrimaryStorefrontDomains.length > 1) {
    throw new Error('Solo puede existir un dominio storefront primario activo.')
  }

  if (activePrimaryAdminDomains.length > 1) {
    throw new Error('Solo puede existir un dominio admin primario activo.')
  }

  this.domainKeys = buildDomainKeys({
    domains: this.domains,
    adminDomains: this.adminDomains,
  })

  const uniqueDomainKeys = [...new Set(this.domainKeys)]

  if (uniqueDomainKeys.length !== this.domainKeys.length) {
    throw new Error('No puede repetirse el mismo dominio dentro del tenant.')
  }
})

// =====================================================
// Methods
// =====================================================

tenantSchema.methods.getPrimaryDomain = function getPrimaryDomain() {
  const primary = this.domains.find(domain => {
    return domain.status === 'active' && domain.isPrimary
  })

  if (primary) return primary.hostname

  const firstActive = this.domains.find(domain => domain.status === 'active')
  return firstActive?.hostname || null
}

tenantSchema.methods.getPrimaryAdminDomain = function getPrimaryAdminDomain() {
  const primary = this.adminDomains.find(domain => {
    return domain.status === 'active' && domain.isPrimary
  })

  if (primary) return primary.hostname

  const firstActive = this.adminDomains.find(domain => domain.status === 'active')
  return firstActive?.hostname || null
}

tenantSchema.methods.hasDomain = function hasDomain(hostname) {
  const normalized = normalizeHostname(hostname)

  return this.domains.some(domain => {
    return domain.normalizedHostname === normalized || domain.hostname === normalized
  })
}

tenantSchema.methods.hasActiveDomain = function hasActiveDomain(hostname) {
  const normalized = normalizeHostname(hostname)

  return this.domains.some(domain => {
    return (
      domain.status === 'active' &&
      (domain.normalizedHostname === normalized || domain.hostname === normalized)
    )
  })
}

tenantSchema.methods.hasAdminDomain = function hasAdminDomain(hostname) {
  const normalized = normalizeHostname(hostname)

  return this.adminDomains.some(domain => {
    return domain.normalizedHostname === normalized || domain.hostname === normalized
  })
}

tenantSchema.methods.hasActiveAdminDomain = function hasActiveAdminDomain(hostname) {
  const normalized = normalizeHostname(hostname)

  return this.adminDomains.some(domain => {
    return (
      domain.status === 'active' &&
      (domain.normalizedHostname === normalized || domain.hostname === normalized)
    )
  })
}

// =====================================================
// Statics
// =====================================================

tenantSchema.statics.findByDomain = function findByDomain(hostname) {
  const raw = normalizeDomainValue(hostname)
  const normalized = normalizeHostname(hostname)

  return this.findOne({
    status: 'active',
    $or: [
      {
        domains: {
          $elemMatch: {
            status: 'active',
            $or: [{ hostname: raw }, { normalizedHostname: normalized }],
          },
        },
      },
      {
        adminDomains: {
          $elemMatch: {
            status: 'active',
            $or: [{ hostname: raw }, { normalizedHostname: normalized }],
          },
        },
      },
      { legacyDomains: raw },
      { legacyDomains: normalized },
      { legacyAdminDomains: raw },
      { legacyAdminDomains: normalized },
    ],
  })
}

tenantSchema.statics.findStorefrontByDomain = function findStorefrontByDomain(hostname) {
  const raw = normalizeDomainValue(hostname)
  const normalized = normalizeHostname(hostname)

  return this.findOne({
    status: 'active',
    $or: [
      {
        domains: {
          $elemMatch: {
            status: 'active',
            $or: [{ hostname: raw }, { normalizedHostname: normalized }],
          },
        },
      },
      { legacyDomains: raw },
      { legacyDomains: normalized },
    ],
  })
}

tenantSchema.statics.findAdminByDomain = function findAdminByDomain(hostname) {
  const raw = normalizeDomainValue(hostname)
  const normalized = normalizeHostname(hostname)

  return this.findOne({
    status: 'active',
    $or: [
      {
        adminDomains: {
          $elemMatch: {
            status: 'active',
            $or: [{ hostname: raw }, { normalizedHostname: normalized }],
          },
        },
      },
      { legacyAdminDomains: raw },
      { legacyAdminDomains: normalized },
    ],
  })
}

// =====================================================
// Aviso de escrituras
// =====================================================
//
// Quien guarda copias del comercio en memoria (tenantMiddleware) se anota acá para
// enterarse de cada cambio. Va en el modelo porque es el único paso por el que pasan todas
// las escrituras: hay más de cincuenta repartidas en controllers, servicios y trabajos, y
// acordarse de avisar en cada una es justo lo que no se hacía.
//
// El aviso lleva los ids tocados, o null cuando el filtro no los dice (un updateMany por
// estado de suscripción, por ejemplo): ahí hay que olvidar todo.
const tenantWriteListeners = new Set()

export const onTenantWrite = listener => {
  tenantWriteListeners.add(listener)
  return () => tenantWriteListeners.delete(listener)
}

const notifyTenantWrite = ids => {
  for (const listener of tenantWriteListeners) {
    try {
      listener(ids)
    } catch {
      // Un oyente roto no puede hacer fallar la escritura, que ya se hizo.
    }
  }
}

// DENTRO DE UNA TRANSACCIÓN, EL AVISO SE REPITE DESPUÉS DEL COMMIT
//
// El hook corre cuando la escritura se hizo, pero dentro de una transacción todavía no se
// ve: un pedido que llega en ese intervalo lee el comercio viejo (o ningún comercio, si es
// un alta) y vuelve a guardar la copia justo después de que se borró. Sin un segundo aviso,
// esa copia vieja vive su TTL entero: una tienda recién creada daba 404 un minuto.
//
// Todas las transacciones del código cierran la sesión en un finally, después de
// withTransaction, y la sesión del driver emite 'ended' al cerrarse. Ahí se repite el
// aviso, una sola vez por sesión, con todos los ids que se tocaron. Si la transacción se
// abortó, el aviso de más solo cuesta una lectura.
const pendientesPorSesion = new WeakMap()

const avisarAlCerrarLaSesion = (session, ids) => {
  if (!session?.inTransaction?.() || session.hasEnded) return

  if (pendientesPorSesion.has(session)) {
    const previos = pendientesPorSesion.get(session)
    pendientesPorSesion.set(session, previos === null || ids === null ? null : [...previos, ...ids])
    return
  }

  pendientesPorSesion.set(session, ids)
  session.once('ended', () => {
    const pendientes = pendientesPorSesion.get(session)
    pendientesPorSesion.delete(session)
    notifyTenantWrite(pendientes)
  })
}

const avisarEscritura = (ids, session) => {
  notifyTenantWrite(ids)
  avisarAlCerrarLaSesion(session, ids)
}

/** Los ids que nombra el filtro, o null si no los nombra todos. */
const idsDelFiltro = filter => {
  const id = filter?._id

  if (id === undefined || id === null) return null
  if (Array.isArray(id?.$in)) return id.$in.map(String)
  if (typeof id === 'object' && !mongoose.isValidObjectId(id)) return null

  return [String(id)]
}

tenantSchema.post('save', function avisarGuardado(doc) {
  avisarEscritura([String(doc._id)], doc.$session())
})

tenantSchema.post(
  ['updateOne', 'deleteOne'],
  { document: true, query: false },
  function avisarDesdeDocumento() {
    avisarEscritura([String(this._id)], this.$session())
  },
)

tenantSchema.post(
  [
    'updateOne',
    'updateMany',
    'replaceOne',
    'findOneAndUpdate',
    'findOneAndReplace',
    'findOneAndDelete',
    'deleteOne',
    'deleteMany',
  ],
  { document: false, query: true },
  function avisarDesdeConsulta() {
    avisarEscritura(idsDelFiltro(this.getFilter()), this.getOptions().session)
  },
)

tenantSchema.post('insertMany', function avisarAlta(docs) {
  avisarEscritura([], docs?.[0]?.$session?.())
})

tenantSchema.post('bulkWrite', function avisarEnTanda() {
  notifyTenantWrite(null)
})

const Tenant = mongoose.models.Tenant || mongoose.model('Tenant', tenantSchema)

export default Tenant

export { normalizeDomainValue, normalizeHostname, normalizeSlug }
