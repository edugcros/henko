# Contención de costo de IA

Agosto 2026. Documenta el refactor que unificó el control de gasto de IA.

## El problema

Había **tres vías de gasto contra una sola API key de Google**, medidas por
tres mecanismos que no se conocían entre sí:

| Vía | Medidor previo | Problema |
|---|---|---|
| Análisis de imagen (`aiVisionService`) | Cuota mensual por plan | Correcto, pero era el único |
| Agente comercial (`aiAgentBrainService`) | `agent.quotas.*` del schema | Mismo tope para free y enterprise |
| Editor de imágenes (`imageAiService`) | Ninguno | Sin límite de ningún tipo |

Los dos hallazgos que motivaron el trabajo:

1. **La cuota del agente no dependía del plan.** `aiAgentModel` define
   `monthlyMessageLimit: 3000` como default del schema, y el aprovisionamiento
   nunca lo sobrescribía. Un tenant gratuito tenía derecho a 3000 mensajes
   mensuales contra la key de la plataforma — del orden de USD 9/mes por
   comercio que no paga nada.

2. **El comercio podía subirse su propia cuota.** `PUT /api/ai-agent/config`
   aceptaba `quotas.monthlyMessageLimit` del body, y `reserveAgentMessageQuota`
   interpretaba `0` como *ilimitado*. Cualquier admin de tenant autenticado se
   quedaba sin tope mandando un `0`.

Además, la llamada de reparación de respuesta del agente
(`repairAiResponseIfNeeded`) gastaba una segunda vuelta de tokens que no se
registraba en ningún contador.

## La arquitectura nueva

Cuatro piezas, una responsabilidad cada una:

```
aiPlanPolicy.js       ¿cuánto le corresponde a este plan?   (política, sin I/O)
aiBudgetService.js    ¿le queda? cobrá y registrá            (medidor atómico)
aiCredentialsService  ¿con qué API key corre este tenant?    (BYOK + cache)
aiEntitlementMiddleware  cortar temprano en la ruta          (portero)
```

Reglas de diseño que conviene no romper:

- **El middleware chequea, el servicio cobra.** El cobro atómico vive pegado a
  la llamada real al proveedor porque es el único lugar que sabe si el gasto
  ocurrió: un cache-hit del análisis de imagen no cuesta nada y no descuenta.
  Si el middleware también reservara, todo lo que muere entre el router y el
  proveedor le descontaría cuota al comercio sin darle nada.
- **Reservar antes de gastar, devolver si el proveedor falló.** Una caída de
  Google no es culpa del comercio.
- **Los tokens no se reservan, se registran.** Recién se conocen después de la
  respuesta; actúan como guarda del mensaje siguiente.
- **El autolímite del comercio solo aprieta.** `agent.quotas.monthlyMessageLimit`
  sobrevive como preferencia para gastar *menos* que el plan. `applyLimitOverride`
  lo garantiza en un solo lugar.

### Métricas

| Métrica | Qué cuenta | Dónde se cobra |
|---|---|---|
| `vision` | Análisis de imagen de producto | `aiVisionService.analyzeImage` |
| `agentMessages` | Mensajes contestados por el agente | `aiAgentBrainService` |
| `agentTokens` | Tokens del agente (incluye reparación) | post-hoc, guarda del siguiente mensaje |
| `imageEdits` | Generación de fondo con IA | `imageAiCtrl.handleGenerateVariation` |

Quitar el fondo **no** lleva cuota: corre local en el proceso y no le cuesta
plata a nadie (ver `services/ai/backgroundRemoval.js`). Lo que lo limita es la
memoria del contenedor, no la factura.

### El disyuntor

El disyuntor es el techo duro de la plataforma: al llegar, corta la IA para todos.
Su valor se calcula solo desde lo comprometido por planes (ver *Freno automático y
clave propia*), y no depende de que cada tope por comercio haya funcionado: si un
error deja pasar consumo de más, el total igual se corta.

Los tenants con key propia (BYOK) no se ven afectados por el disyuntor: su
gasto no toca la factura de la plataforma.

### Plan, freno y gobierno por comercio

Desde el 06/11/2026 las tres piezas se relacionan así:

- **Cada comercio tiene el 100% de su plan.** Es su bolsa de créditos, con un tope
  duro en dólares que lo mantiene por debajo de lo que deja el plan.
- **Gobernar solo baja.** `AiTenantPolicy.share` es la parte de SU PLAN que
  recibe (1% a 100%): achica la bolsa y los cupos. `usdCap` es un tope en dólares
  que no puede superar el del plan. Lo extra se vende con un plan superior.
- **Lo comprometido se calcula solo:** la suma de los planes con derecho a la IA.
  Crece con cada comercio.
- **El freno sale de lo comprometido.** Corta para todos. El valor manual es un
  máximo, y el panel avisa si queda por debajo de lo vendido.

La fracción global `AI_PLATFORM_PER_TENANT_SHARE` solo se usa si un plan se
fuerza a ilimitado por variable de entorno, que es el caso de la sección
siguiente. Ningún plan que se vende hoy es ilimitado.

### Freno automático y clave propia

El freno de la plataforma es lo comprometido por planes más un 25%
(`AI_BRAKE_MARGIN`), recalculado cada cinco minutos. El valor del panel es un máximo y
solo puede bajarlo. `AI_PLATFORM_MONTHLY_TOKEN_BUDGET` y `AI_PLATFORM_MONTHLY_USD_BUDGET`
son respaldos explícitos cuando la suma no se pudo hacer; si faltan, el runtime usa
techos de emergencia finitos de 4.000 millones de tokens y USD 1.000.

Un freno no apaga la IA. En el código, 0 significa sin límite (`UNLIMITED`), así que el
panel rechaza el cero y una fila vieja en cero se ignora. Para apagarla está el
interruptor **Apagar la IA** del panel: corta a todos los comercios, también a los que
usan su propia clave, queda registrado con autor y motivo, y solo lo levanta una persona.

Cada comercio tiene un tope duro en dólares, y no puede pasar lo que deja su plan. Es
el menor entre dos números:

- dos veces lo que cuesta su bolsa con el modelo por defecto (USD 16 en Starter y 26 en
  Pro);
- el 60% de lo que deja el plan, a precio de lista: el precio en pesos sin IVA y sin la
  comisión de Mercado Pago —que se cobra sobre el total, IVA incluido—, pasado a
  dólares, y dividido por los impuestos de la factura de Google.

Con ARS 50.000 y 65.000 al dólar de $1.545, manda el segundo: USD 11,97 en Starter y
15,57 en Pro. La bolsa entera con el modelo por defecto cuesta USD 8 y 13, así que el uso
normal entra; lo que se recorta es el margen para el modelo de respaldo caro.

El dólar es el más alto entre el del panel y el del BCRA, que se consulta cada 5 minutos:
un dólar más alto da un tope más bajo. Si el peso se devalúa o baja el precio del plan,
el tope se corrige solo. Sin precio cargado el plan no se vende y rige el de la bolsa.

Con la bolsa agotada, o el tope alcanzado, un comercio puede seguir con su propia clave
de Google hasta que se renueve el plan. Cubre mensajes, análisis de imagen y precios.
Fondos y análisis de mercado esperan a la renovación: esos los factura HENKO a otros
proveedores.

### Presupuesto de IA por plan

Los cupos salen de cuánto puede costar cada plan si se agota con el modelo por
defecto (noviembre de 2026, con planes a ARS 50.000 y 65.000):

| Plan    | Créditos por mes | Presupuesto |
| ------- | ---------------- | ----------- |
| Starter | 4.000            | USD 8       |
| Pro     | 6.500            | USD 13      |

Un crédito vale USD 0,002. El comercio tiene una sola bolsa, y cada acción descuenta
según lo que cuesta:

| Acción              | Créditos |
| ------------------- | -------- |
| Mensaje             | 1        |
| Análisis de imagen  | 3        |
| Fondo con IA        | 5        |
| Análisis de mercado | 25       |

Lo usado se calcula de los contadores de `AiUsage`, dentro de la misma condición
atómica que reserva el cupo. No hay un contador aparte: una devolución corrige la
bolsa sola y no hace falta migrar nada. Los créditos se mueven por entorno con
`AI_CREDITS_STARTER` y `AI_CREDITS_PRO`.

Un test recalcula el costo por crédito con el catálogo vigente. Si cambia una tarifa
o el precio en créditos de una acción, avisa antes de que el plan salga de su
presupuesto.

### El techo por tenant sobre la key compartida

El disyuntor solo tiene sentido acompañado de esta regla, porque **corta para
todos los que comparten la key**. Un único tenant "ilimitado" corriendo sobre
la key de la plataforma podía consumir el presupuesto entero y dejar sin
asistente al resto: el grande no perdía nada y los chicos se quedaban afuera.

"Ilimitado" es una entitlement coherente cuando el comercio paga su propio
consumo, y una contradicción cuando corre sobre la key de todos. Por eso, sobre
la key compartida, un plan sin tope pasa a tener uno derivado del presupuesto:
`AI_PLATFORM_PER_TENANT_SHARE` (0.5 por defecto, o sea la mitad).

Aplica a las métricas que traducen a dinero contra el presupuesto, y solo
cuando el tope del plan es ilimitado. Los topes finitos son deliberados y no se
tocan.

Esas métricas son las de tokens (`agentTokens`, `marketTokens`) y **visión**.
Visión se mide en unidades, así que estuvo fuera de esta regla hasta el
09/09/2026 — era el único gasto sin techo por tenant, y desde que reporta sus
tokens (`recordTokenSpend`) esos tokens pegan contra el disyuntor: un solo
enterprise sobre la key compartida podía llevarse el presupuesto entero. Su
techo es la misma fracción convertida a análisis, dividiendo por
`AI_VISION_TOKENS_PER_CALL` (4.900 por defecto, medido).

Las **ediciones de imagen** quedan afuera a propósito: se pagan por imagen a
otro proveedor y no consumen tokens, así que derivarles un techo de un
presupuesto medido en tokens no significaría nada. Su freno son las cuotas por
plan.

**Cómo dimensionar el presupuesto:** por encima de la suma esperada de las
cuotas de los tenants activos, no por debajo. Un disyuntor por debajo de esa
suma deja de ser un backstop de anomalías y se convierte en un embudo
compartido, donde el consumo normal de unos pocos deja sin servicio al resto.

Con los topes actuales (free = 1,5M tokens), **20M cubre unos 13 comercios
gratuitos activos**. Es un número a revisar contra la cantidad real de
tenants: es la única cifra de todo este sistema que se traduce directo en
plata, y conviene fijarla mirando el consumo registrado en `AiPlatformUsage`
después del primer mes, no la estimación inicial.

### Medición de referencia

Agosto 2026, `gemini-3.6-flash`, catálogo vacío, un saludo de una línea:
**2.617 tokens** por mensaje. Aquel cálculo daba USD 0,0024 con la tarifa vieja
de 0.9; con la corregida de 1.3 son **USD 0,0034**. Ese es el piso absoluto — un mensaje
con catálogo, promociones y memoria de conversación en el prompt cuesta
bastante más. Los topes de tokens se dimensionan como
`mensajes x ~5.000` para que el tope visible (mensajes) sea el que manda y el
de tokens quede como freno de conversaciones anormalmente caras.

## Variables de entorno

Todas opcionales; los defaults están calibrados para que un tenant gratuito
cueste centavos y aun así pueda probar el producto.

```bash
# Topes por plan y métrica: AI_LIMIT_<PLAN>_<METRICA>
AI_LIMIT_FREE_AGENT_MESSAGES=300
AI_LIMIT_FREE_AGENT_TOKENS=150000
AI_LIMIT_FREE_VISION=50
AI_LIMIT_FREE_IMAGE_EDITS=10
# ...ídem STARTER, PRO, ENTERPRISE

# Margen del freno automático sobre lo comprometido por planes. Mínimo 1.
AI_BRAKE_MARGIN=1.25

# Respaldo explícito del freno automático cuando no hay un snapshot de
# compromiso disponible (por ejemplo, durante el arranque o ante una falla de
# lectura). El runtime también tiene valores de emergencia finitos si estas
# variables faltan: 4.000 millones de tokens y USD 1.000. No dejar la key
# compartida sin un techo mientras se configura el presupuesto real.
# render.yaml no está enlazado como Blueprint activo: cargar estos valores
# manualmente en Render → Environment y revisarlos a medida que crezca la base.
AI_PLATFORM_MONTHLY_TOKEN_BUDGET=4000000000
AI_PLATFORM_MONTHLY_USD_BUDGET=1000

# Fracción máxima del presupuesto global de tokens para un tenant sin límite
# métrico. No amplía el tope económico del plan.
AI_PLATFORM_PER_TENANT_SHARE=0.5

# De qué sale el tope en dólares de cada comercio. Los defaults son conservadores:
# cambiarlos cuando haya factura de Google y liquidación de Mercado Pago.
PLAN_PRICE_TAX_RATE=0.21            # el precio del plan incluye IVA
SUBSCRIPTION_PAYMENT_FEE_RATE=0.08  # comisión de Mercado Pago sobre el cobro
AI_PROVIDER_TAX_RATE=0.21           # impuestos sobre la factura de Google
AI_MAX_REVENUE_SHARE=0.6            # lo máximo del neto que puede llevarse la IA

# Corte por suscripción. DEFAULT: apagado — ver "Compatibilidad".
AI_ENFORCE_SUBSCRIPTION=false
AI_SUBSCRIPTION_GRACE_DAYS=7      # días de gracia en past_due

# BYOK: planes habilitados a traer su propia key
AI_BYOK_ALLOWED_PLANS=pro,enterprise

# El precio de tokens se calcula desde aiModelPricing.js por modelo, modalidad
# (entrada/salida/cache) y vigencia. AI_COST_USD_PER_1M_TOKENS quedó obsoleta:
# el runtime no la lee y no debe usarse como fuente de tarifas.

# Cache del perfil de tenant (plan + suscripción + credencial)
AI_PROFILE_CACHE_TTL_SEC=60
```

Las variables viejas de la cuota de visión (`AI_MONTHLY_LIMIT_STARTER`, `_PRO`)
**ya no se leen** desde el 06/11/2026: pisaban el presupuesto del plan sin que se
viera. Para mover un cupo se usa `AI_LIMIT_<PLAN>_VISION`.

## Compatibilidad

Este refactor no le cambia los límites a nadie sin aviso:

- **No requiere migración de datos.** Los topes se derivan del plan al momento
  de leer. Los documentos de `AiUsage` anteriores solo tienen `analysisCount`;
  `reserveAiBudget` detecta el contador faltante y lo crea sin bloquear al
  tenant (`reason: 'ok_backfilled'`).
- **`analysisCount` se mantiene sincronizado** con `counters.vision` porque el
  panel de análisis lo lee por ese nombre.
- **`GET /api/product-analysis/ai-usage` conserva su forma.** Devuelve el
  contrato viejo en `data` y el mes completo en `budget`, para que el panel
  migre sin deploy coordinado.
- **El corte por suscripción viene apagado, y eso es deliberado.** El alta
  (`userCtrl`) crea el tenant con `subscriptionStatus: 'trialing'` y
  `trialEndsAt` a 14 días, y **no hay un solo lugar en el backend que después
  lo pase a `'active'`**: todavía no existe un flujo de facturación. Con el
  corte encendido, todo comercio que se registre perdería la IA a los 14 días
  sin forma de recuperarla salvo editando la base a mano. Una regla que nada
  puede satisfacer no es una regla, es una trampa. La maquinaria está escrita
  y probada; se enciende con `AI_ENFORCE_SUBSCRIPTION=true` el día que exista
  cobranza que mantenga el campo.
- **El corte solo afecta IA.** La tienda, el checkout y el panel siguen
  funcionando con la suscripción caída. Cortarle las ventas a un cliente por
  una tarjeta rechazada es una forma cara de perderlo.

## Endpoints nuevos

```
GET    /api/ai-agent/budget        Consumo del mes, plan, suscripción y origen de la key
PUT    /api/ai-agent/credentials   Guarda la API key propia (se verifica contra Google)
DELETE /api/ai-agent/credentials   Vuelve a la key de la plataforma
```

La key se persiste cifrada con el mismo AES-256-GCM que ya usan los tokens de
WhatsApp y Mercado Pago, y nunca se devuelve: el snapshot solo dice si hay una
configurada.

## Qué NO cubre

- **La UI del panel.** El backend expone el presupuesto y el alta de BYOK, pero
  `AiAgentConfigPage` todavía muestra los campos viejos de cuota como si fueran
  el tope real. Es el próximo paso obvio.
- **El costo de WhatsApp.** `aiCartRecoveryWorkerService` manda mensajes
  salientes por plantilla, que Meta cobra por conversación. No pasa por Gemini,
  así que no lo mide este medidor.
- **Replicate.** `AI_METRICS.IMAGE_EDITS` cuenta generaciones, no distingue si
  las resolvió Replicate (pago) o HuggingFace (gratis).
- **Facturación real.** El costo ya se calcula por modelo separando entrada de
  salida (`services/ai/aiModelPricing.js`), y las rutas de visión, agente y
  pricing pasan el desglose medido de `usageMetadata`. Las que todavía no
  —market intelligence, insights, recuperación de carrito— colapsan a un total
  antes de registrar, así que su costo se reparte con una proporción supuesta.
  No hay que adivinar cuáles son: las filas del ledger lo declaran en
  `costEstimated`, y `priceFallback` marca las que se cobraron con la tarifa
  conservadora por no tener el modelo en el catálogo.

## Checklist de deploy

1. Los respaldos del freno y la fracción por tenant NO se aplican solos —
   `render.yaml` no está enlazado como Blueprint activo en Render (confirmado,
   mismo problema que ya afectó a `EMAIL_FROM`/`EMAIL_PASS`). Hay que cargar
   `AI_PLATFORM_MONTHLY_TOKEN_BUDGET`, `AI_PLATFORM_MONTHLY_USD_BUDGET` y
   `AI_PLATFORM_PER_TENANT_SHARE` a mano en el dashboard de Render → Environment.
   Sin los respaldos, si no se puede sumar lo comprometido, no hay techo total.
2. Revisar los topes por plan contra el precio real de cada plan, y el
   presupuesto contra la suma esperada de cuotas (ver arriba).
3. Desplegar. No hay migración que correr.
4. Mirar `GET /api/ai-agent/budget` de un par de tenants y confirmar que el
   consumo se registra.
5. Al mes siguiente, ajustar el presupuesto con el consumo real que quedó en
   `AiPlatformUsage` en vez de con la estimación inicial.
6. Cuando exista facturación —algo que mantenga `subscriptionStatus` y escriba
   `subscriptionPastDueAt`— recién ahí encender `AI_ENFORCE_SUBSCRIPTION=true`.
   Antes de eso el corte solo puede hacer daño: dejaría sin IA a cada comercio
   nuevo a los 14 días del alta.

`AI_AGENT_SECRET_ENCRYPTION_KEY` no se declara en `render.yaml` a propósito:
ya está en la lista de variables requeridas de `config/env.js`, que aborta el
arranque en producción si falta. La dependencia está cubierta donde importa y
duplicarla en el blueprint solo agrega un lugar más donde desincronizarse.
