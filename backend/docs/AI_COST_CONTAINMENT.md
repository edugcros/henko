# Control de costos, créditos y contabilidad de IA

**Actualizado: diciembre de 2026.** Esta documentación describe el runtime vigente de HENKO. No usar versiones antiguas de los planes Free/Enterprise ni valores históricos de precios como configuración actual.

## 1. Planes y créditos

HENKO comercializa actualmente dos planes: Starter y Pro.

| Plan | Bolsa de beneficios incluida |
|---|---|
| Starter | Variable: se calcula desde el precio efectivamente contratado |
| Pro | Variable: se calcula desde el precio efectivamente contratado |

Un crédito equivale a USD 0,002 como unidad de referencia de costo de proveedor antes de impuestos. No es un precio cobrado al comercio ni una factura del proveedor. El presupuesto de beneficios variables incluidos equivale por defecto al **65% del ingreso neto del plan**, después de IVA y comisión de cobro. Ese presupuesto total se divide entre IA (60% por defecto) y comunicaciones (5% por defecto); las dos participaciones son configurables y su suma nunca puede superar el 70%. El 30%–35% restante no es utilidad neta garantizada: debe cubrir infraestructura, almacenamiento, soporte, personal, impuestos no contemplados y otros gastos indirectos. La rentabilidad operativa solo se confirma con esos costos cargados y conciliados en el reporte de margen.

La cantidad de créditos y los cupos unitarios se derivan dinámicamente de esa bolsa. Las acciones descuentan una bolsa compartida:

| Acción | Créditos base |
|---|---:|
| Mensaje del asistente | 1 |
| Análisis de imagen de producto | 3 |
| Fondo/edición con IA | 5, más créditos adicionales según el costo del motor |
| Análisis de mercado | 25 |

AI_CREDITS_STARTER y AI_CREDITS_PRO pueden reducir la bolsa calculada, nunca ampliarla por encima del límite financiero. Los límites unitarios se configuran con AI_LIMIT_<PLAN>_<METRICA>; un límite métrico no sustituye el límite económico del plan.

Si un plan todavía no tiene precio configurado, el runtime conserva una bolsa de respaldo de 4.000 créditos Starter / 6.500 Pro para no romper instalaciones existentes; ese plan no debe venderse hasta definir su precio.

**Importante:** el límite duro de costo compartido por comercio se calcula en USD a partir del mismo precio del plan. Los créditos son una representación comprensible del consumo; el tope financiero medido contra el costo real reservado/liquidado es el control definitivo.

## 2. Cómo se determina el límite económico

La política única vive en backend/src/services/ai/aiPlanPolicy.js.

El límite de gasto de IA por comercio es el menor entre:

1. Dos veces el valor de referencia de la bolsa de créditos.
2. El presupuesto de IA que queda después de separar la participación de comunicaciones del presupuesto variable total, calculado sobre el ingreso neto del precio contratado y ajustado por impuestos estimados del proveedor.

Las comunicaciones tienen un tope financiero separado por comercio y período, con reservas atómicas antes del envío. Por defecto, el presupuesto total de beneficios variables es 65%: 60% IA y 5% comunicaciones. La suma de ambos no puede superar el 70%; no se asigna el mismo 65% completo a IA y además comunicaciones.

Supuestos vigentes por defecto (deben sustituirse por valores reales de liquidaciones y facturas):

| Variable | Default | Significado |
|---|---:|---|
| PLAN_PRICE_TAX_RATE | 0,21 | IVA incluido en el precio |
| SUBSCRIPTION_PAYMENT_FEE_RATE | 0,08 | Comisión de Mercado Pago sobre el cobro bruto |
| AI_PROVIDER_TAX_RATE | 0,21 | Impuestos estimados sobre la factura del proveedor |
| AI_INCLUDED_REVENUE_SHARE | 0,65 | Participación TOTAL del ingreso neto destinada a beneficios variables incluidos; máximo efectivo 0,70. Si no está, se lee AI_MAX_REVENUE_SHARE |
| COMMUNICATIONS_INCLUDED_REVENUE_SHARE | 0,05 | Parte del presupuesto total reservada a email y WhatsApp. IA recibe el remanente |

El precio mensual no está hardcodeado. La precedencia es: ajuste auditado desde el panel de plataforma, variable PLAN_PRICE_ARS_STARTER / PLAN_PRICE_ARS_PRO, y finalmente default de código. Actualmente los defaults de código son null: un plan sin precio configurado no se ofrece para contratar. No tomar comentarios antiguos ni fixtures de tests como precio vigente.

El tipo de cambio se obtiene mediante getUsdToArsQuote(): historial de un override del panel, USD_ARS_RATE o cotización de referencia BCRA. La fuente primaria es Estadísticas Cambiarias v1.0, moneda REF, para el tipo de cambio de referencia de la Comunicación A 3500. Se aceptan status 0 y el formato legacy status 200 únicamente cuando los resultados contienen fechas y cotizaciones válidas.

Ante un fallo HTTP, JSON inválido, estructura inesperada o ausencia de datos de la fuente primaria, el servicio intenta Estadísticas Monetarias v4.0, serie IdVariable=5. Este respaldo tiene un parser independiente: exige idVariable=5 y extrae detalle[].fecha / detalle[].valor. No se acepta silenciosamente otra variable ni se interpreta el formato monetario como si fuera el formato cambiario.

Si ambas fuentes fallan, se puede reutilizar el último snapshot BCRA persistido únicamente cuando su fecha efectiva no supera siete días. Sin snapshot reciente verificable, el servicio informa error y refreshRevenueFxRate conserva el último valor operativo; no crea una cotización ficticia. Los logs registran el endpoint usado y metadatos acotados de la respuesta (status, tipo y cantidad de results y claves superiores), nunca el body completo. El campo fallbackUsed del evento de log de lectura permite detectar cuándo se utilizó la serie v4.

Una cotización cuya fecha efectiva supera siete días respecto de la fecha consultada se marca como vencida/no verificada. El reporte informa fuente, fecha, antigüedad y verificación; una tasa de entorno, fallback, override manual o BCRA vencido no debe presentarse como cotización operativa vigente. refreshRevenueFxRate no adopta una cotización BCRA vencida: conserva el último valor operativo y registra una advertencia.

Documentación oficial: [API del BCRA](https://www.bcra.gob.ar/apis-banco-central/), [Estadísticas Cambiarias v1.0](https://estadisticas-cambiarias.bcra.apidocs.ar/operations/get-cotizaciones-codmoneda) y [Estadísticas Monetarias v4.0](https://principales-variables.bcra.apidocs.ar/operations/getestadisticasv4monetariasbyidvariable).

## 3. Consumo incluido y consumo a cargo del comercio

El ajuste `share` de `AiTenantPolicy` es un freno administrativo por comercio: solo puede reducir su bolsa contractual. Sin ajuste explícito (valor `null`), el comercio recibe el 100% del beneficio incluido. `AI_PLATFORM_PER_TENANT_SHARE` es un respaldo separado para los límites técnicos que se configuren como ilimitados (`AI_LIMIT_* = 0`); no reduce la bolsa normal de créditos. Por defecto vale 0,5: un solo comercio no puede llevarse más de la mitad del presupuesto global de tokens en esas métricas.

El precio con el que se calcula la bolsa de cada comercio es el que paga (`getContractedPlanPriceArs`): la cuota de su suscripción; con una baja programada, el último cobro, porque el plan sigue siendo el que pagó hasta la renovación; sin suscripción, el precio de catálogo.

Durante la bolsa incluida, las operaciones que usan credenciales de HENKO consumen el presupuesto del plan. El costo se reserva antes de llamar al proveedor y se liquida con el costo medido o el precio unitario del catálogo.

Cuando se agota la bolsa, el flujo Gemini puede pasar a la API key propia del comercio (BYOK), si el plan lo permite y el comercio la configuró. Ese consumo queda registrado con keySource=tenant y tenantProviderCostUsd, pero costUsd para HENKO queda en cero: no se suma al gasto ni al margen de IA de la plataforma.

**Alcance actual:** BYOK cubre Gemini. Para proveedores externos que no admiten una credencial propia configurada por tenant (por ejemplo, ciertos flujos de generación de imágenes o herramientas externas), el sistema debe rechazar la operación al agotarse el beneficio incluido. No debe seguir consumiendo credenciales de HENKO ni imputar un gasto no cobrado al comercio. Todavía no existe una billetera prepaga ni un cobro automático de excedentes para esos proveedores; eso requiere un flujo separado de recarga y confirmación de pago.

## 4. Suscripciones y BYOK

El derecho de consumo está centralizado en getSubscriptionState() de aiPlanPolicy.js:

- active: habilita IA únicamente cuando existe un pago aprobado verificable: importe ARS positivo y fecha guardados desde el recurso de pago de Mercado Pago. La autorización de la suscripción, por sí sola, no acredita un débito.
- trialing: habilita si existe una fecha de prueba válida y futura.
- past_due: habilita durante el período de gracia configurado (7 días por defecto).
- cancelled, expired, active sin evidencia de pago y cualquier estado/fecha no verificable: no habilita consumo.

Las cuentas internas que no se cobran por Mercado Pago requieren una excepción explícita mediante AI_BILLING_EXEMPT_TENANT_IDS, con IDs de tenant separados por coma. No se infiere una exención del estado active ni de la ausencia de subscriptionId.

El campo lastPaymentAt es histórico/de presentación y no acredita un pago. El cupo se abre solamente con lastPaymentAmountAt + lastPaymentAmountArs, escritos desde un pago aprobado. Los tenants activos preexistentes sin ese par deben revisarse contra Mercado Pago y esperar una renovación confirmada o una conciliación segura antes de recibir cupo.

El enforcement está activado por defecto. AI_ENFORCE_SUBSCRIPTION=false es un bypass de emergencia explícito.

BYOK significa que el comercio aporta su propia API key. El costo de proveedor de esas llamadas no entra en el gasto de HENKO ni consume su presupuesto global; se conserva el registro de uso para diagnóstico. Si se define AI_BYOK_ALLOWED_PLANS, limita los planes habilitados; sin esa variable, los planes actuales se permiten por defecto.

## 5. Fuentes contables y responsabilidades

El flujo utiliza registros con responsabilidades diferentes:

| Componente | Función | Fuente |
|---|---|---|
| AiOperation | Identidad, reserva, estado e idempotencia de una operación | Ciclo de vida de la operación |
| AiProviderCall | Registro durable de cada llamada real, proveedor/modelo, tokens/unidades y costo reportado | Evidencia de llamada al proveedor |
| AiConsumptionLedger | Reservas, consumos y devoluciones | Libro de consumo y costos imputados |
| AiUsage | Contadores y costo por comercio | Proyección reconstruible desde el libro y el ciclo de reservas |
| AiPlatformUsage | Contador global para los frenos de plataforma | Proyección reconstruible desde el libro |
| CommunicationSpendOperation | Reserva y liquidación idempotente de cada email/WhatsApp incluido por comercio | Registro durable por envío |

El costo imputado no equivale necesariamente a una factura conciliada. Las tarifas de catálogo y los desglose de tokens permiten estimar el costo de las llamadas; imágenes y herramientas se calculan por unidad/llamada. El reporte debe distinguir valores medidos, calculados por tarifa, estimados por falta de desglose y consumos BYOK.

Las reservas representan presupuesto comprometido, no consumo liquidado. Una devolución de crédito del comercio no implica que el proveedor haya devuelto el costo de una llamada ya ejecutada.

## 6. Auditoría y recuperación automática

runAccountingAudit() sigue este orden:

1. Busca llamadas de proveedor exitosas que no tengan su asiento correspondiente en AiConsumptionLedger.
2. Solo con AI_ACCOUNTING_AUTO_BACKFILL_ENABLED=true: repone los asientos reconstruibles desde AiProviderCall (la clave única hace que el proceso sea idempotente), verifica que ya no queden llamadas sin asiento y, si el libro quedó completo, reconstruye la proyección global de costo/tokens que alimenta el disyuntor.
3. Ejecuta la auditoría y notifica los descuadres o asientos que sigan pendientes. Si la auditoría no puede completarse por un error técnico, propaga el error al endpoint de trabajo para que el cron registre una ejecución fallida; no devuelve éxito con resultado vacío.

La reparación automática **no reescribe los contadores por comercio**: esos contadores también incluyen reservas y devoluciones que no se pueden reconstruir únicamente desde llamadas al proveedor. La reparación explícita de proyecciones de tenant sigue usando el script reconcile:ai:prod y su opción de aplicación, previa revisión.

La reposición automática viene **apagada**. Reponer escribe en el libro, que es la fuente de verdad, y el detector de filas faltantes ya dio falsos positivos: el 04/12/2026 daba por faltante toda imagen con clave `op:attempt:<id>` (PR 526), y reponerlas duplicaba el gasto. Apagada, la auditoría detecta y avisa; antes de reponer a mano con `backfillLedgerFromProviderCalls({ period, apply: true })`, revisar que la fila no exista con otra clave (`:attempt:`, `:refund`). Se enciende con AI_ACCOUNTING_AUTO_BACKFILL_ENABLED=true.

El correo de la auditoría sale **una vez por problema**: qué representaciones difieren y si al libro le faltan filas. No se repite mientras el problema siga igual, aunque la diferencia crezca; si se resuelve y vuelve, sale otro. Si el correo no salió —por ejemplo, PLATFORM_OWNER_EMAILS vacío— el aviso queda pendiente y se reintenta en la próxima pasada. La marca vive en AiPlatformUsage.accountingAlertKey del período.

## 7. Trabajos periódicos en producción

El backend expone POST /api/internal/jobs/:nombre, protegido por JOBS_TRIGGER_SECRET. El workflow .github/workflows/trabajos-periodicos.yml dispara:

- Cada hora: recuperación de carritos, certificados, operaciones colgadas y auditoría contable de IA (repone filas solo si AI_ACCOUNTING_AUTO_BACKFILL_ENABLED=true).
- Cada seis horas: verificación de suscripciones contra Mercado Pago.
- Diariamente: conciliación de órdenes, historial de precios e insights.

Para que funcione, el mismo secreto debe existir en Render y en GitHub Actions como secret de repositorio. El webhook de Mercado Pago sigue siendo el camino primario para actualizar estados; la tarea periódica es una verificación adicional.

El workflow evita depender solo de timers dentro del servicio web. Sin embargo, en Render Free el proceso puede suspenderse por inactividad: una tarea externa puede despertarlo y ejecutar el job, pero eso no equivale a un worker permanente. Para operación comercial crítica se recomienda un servicio siempre activo o un worker separado, con coordinación distribuida si se agregan instancias.

## 8. Cómo leer los reportes financieros

El reporte de gasto de IA y el reporte de rentabilidad responden preguntas diferentes. El de margen también expone el presupuesto total de beneficios variables, su división entre IA y comunicaciones, el costo imputado y los excedentes por comercio y plan:

- **Créditos usados:** parte de la bolsa consumida por el comercio. No es un importe facturado.
- **Tokens / llamadas:** unidades de uso. No son pesos ni dólares.
- **Costo de IA para HENKO:** costo imputado desde el libro a la clave compartida, convertido a moneda del reporte; puede ser calculado por catálogo y no estar conciliado con la factura.
- **BYOK:** costo directo del comercio frente al proveedor. Se muestra separado; no debe sumarse al gasto de HENKO.
- **Margen de contribución:** ingreso neto estimado de la suscripción menos costo de IA y comunicaciones atribuibles. Los envíos instrumentados se toman de CommunicationSpendOperation; el histórico previo se reconstruye desde Order, AiCartRecovery y WishlistPromotionNotification cuando existe evidencia durable. Los estados de envío no registrados no se pueden inferir y deben leerse como una limitación de cobertura histórica.
- **Presupuesto variable incluido:** por defecto 65% del ingreso neto, con 60% asignado a IA y 5% a comunicaciones; el reporte marca el uso porcentual y los excedentes.
- **Resultado operativo por plan:** margen de contribución menos la parte asignada de infraestructura/almacenamiento.
- **Resultado operativo de HENKO:** resultado de planes actuales menos gastos históricos de comercios dados de baja/eliminados y costos compartidos completos.

El ingreso reconocido en este reporte se estima desde el estado de suscripción y los importes informados por Mercado Pago o el catálogo. No reemplaza un libro de pagos acreditados, reembolsos y contracargos. Los costos de infraestructura, almacenamiento, email y WhatsApp usan tarifas estimadas salvo que se configuren importes reales.

La distribución de infraestructura/almacenamiento entre planes es un criterio gerencial en proporción al ingreso neto reconocido. No es un costo medido por comercio. Los costos históricos de tenants eliminados se descuentan del total de HENKO y no se atribuyen a Starter ni Pro.

## 9. Variables de referencia

```bash
# Créditos y límites por plan
# Opcionales: solo reducen la bolsa calculada desde el precio del plan.
AI_CREDITS_STARTER=
AI_CREDITS_PRO=
AI_LIMIT_STARTER_AGENT_MESSAGES=
AI_LIMIT_PRO_AGENT_MESSAGES=

# Topes globales: respaldo, no objetivo de gasto
AI_PLATFORM_MONTHLY_TOKEN_BUDGET=
AI_PLATFORM_MONTHLY_USD_BUDGET=
AI_PLATFORM_PER_TENANT_SHARE=0.5

# Suscripciones
AI_ENFORCE_SUBSCRIPTION=true
AI_SUBSCRIPTION_GRACE_DAYS=7
AI_BYOK_ALLOWED_PLANS=starter,pro

# Supuestos económicos: sustituir por liquidaciones/facturas
PLAN_PRICE_ARS_STARTER=
PLAN_PRICE_ARS_PRO=
PLAN_PRICE_TAX_RATE=0.21
SUBSCRIPTION_PAYMENT_FEE_RATE=0.08
AI_PROVIDER_TAX_RATE=0.21
AI_INCLUDED_REVENUE_SHARE=0.65
COMMUNICATIONS_INCLUDED_REVENUE_SHARE=0.05
AI_BILLING_EXEMPT_TENANT_IDS=
USD_ARS_RATE=

# Costos variables estimados
EMAIL_COST_USD_PER_SEND=0.0004
WHATSAPP_COST_USD_PER_SEND=0.067
COMMUNICATION_SPEND_STALE_MS=1800000
COMMUNICATION_SPEND_STALE_BATCH=200
PLATFORM_INFRA_MONTHLY_COST_USD=
PLATFORM_STORAGE_MONTHLY_COST_USD=

# Auditoría / jobs
AI_ACCOUNTING_AUDIT_ENABLED=true
AI_ACCOUNTING_AUTO_BACKFILL_ENABLED=false
JOBS_TRIGGER_SECRET=
```

Los valores vacíos deben configurarse solo cuando correspondan. No cargar una cifra ficticia para sustituir la tarifa real: el runtime tiene defaults y fallbacks declarados, y los reportes indican la procedencia del dato.
