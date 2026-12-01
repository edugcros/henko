# Centralización de proveedores de IA — migración incremental

## Objetivo

Unificar el transporte y, en fases posteriores, el routing de proveedores sin cambiar los contratos públicos de los servicios, la política de cuotas ni la contabilidad existente.

**Este documento describe una migración en curso; no declara la centralización total.**

## Estado de esta fase

La fase 2 migra `aiVisionService.js` del SDK de Gemini al transporte compartido, conservando la entrada multimodal, la generación JSON, la cadena de modelos, retry/timeout y el registro de `usageMetadata` antes del parsing. La prueba de contabilidad de visión simula ahora la respuesta HTTP y verifica el payload inline.

La fase 1 introduce `ai/geminiHttpClient.js` como transporte HTTP común para llamadas Gemini `generateContent` y migra:

- `aiAgent/aiAgentLLMService.js`: conserva su cadena de modelos, reintentos, timeout total, cooldown y respuesta pública.
- `imageAiService.js`: usa el mismo transporte para optimización de prompt y generación de imágenes; conserva su selección de proveedor, respuesta, manejo de errores y callbacks de uso.

El cliente común se limita a validar modelo/URL, enviar la credencial por header, combinar abort/timeout y normalizar la lectura de la respuesta. No decide reintentos, fallback, cuotas ni costos.

## Límites que se mantienen intencionalmente

- `aiBudgetService.js` sigue siendo la puerta de reserva/refund y el registro de consumo.
- `AiOperation`, `AiProviderCall` y el ledger siguen siendo la infraestructura de idempotencia y contabilidad. No se duplica ni reemplaza esa lógica.
- Los controladores siguen siendo responsables del flujo de reserva y devolución hasta que una fase posterior migre ese contrato con pruebas de idempotencia.
- No se cambia ningún secreto ni variable de producción.
- No se cambia el comportamiento de Cloudflare, Replicate ni la eliminación local de fondos.

## Inventario para las siguientes fases

| Flujo | Implementación actual | Estado |
|---|---|---|
| Agente / LLM | `aiAgentLLMService.js` | Transporte compartido en fase 1 |
| Optimización de prompt de imagen | `imageAiService.js` | Transporte compartido en fase 1 |
| Generación de imagen Gemini | `imageAiService.js` | Transporte compartido en fase 1 |
| Visión de producto | `aiVisionService.js` | Transporte compartido en fase 2; mantiene entrada multimodal, timeout, retry y parsing |
| Cloudflare Workers AI | `imageAiService.js` + `ai/cloudflareHttpClient.js` | Transporte HTTP separado con prueba de headers, payload y normalización; routing/cooldown siguen en `imageAiService.js` |
| Replicate / remoción de fondo | `imageAiService.js`, `ai/replicateHttpClient.js` y `backgroundRemoval.js` | Transporte HTTP aislado con tests; polling, errores y flujo de remoción permanecen en el servicio |
| Cuotas, reservas, refunds, costo y ledger | `aiBudgetService.js` + modelos AI | Se preservan; no mover sin pruebas de concurrencia e idempotencia |

## Secuencia de migración

1. **Fase 1 — transporte Gemini:** migrar llamadas REST equivalentes y agregar tests de URL, credenciales, respuesta y abort.
2. **Fase 2 — visión:** migración implementada en esta rama; CI y staging deben validar imagen inline, MIME, schema, usage metadata, retry y timeout antes de merge.
3. **Fase 3 — adapters externos:** Cloudflare y Replicate ya tienen transporte HTTP aislado y tests de contrato; falta extraer los adapters de proveedor completos, sin alterar el orden ni introducir fallback pago no autorizado.
4. **Fase 4 — gateway/orquestación:** definir un contrato estable `execute` con tenant, feature, operationId/callId, provider/model, usage y error; integrar reserva, refund e idempotencia en pasos separados.
5. **Fase 5 — rollout:** activar primero en pruebas/staging, comparar costos y ledger, hacer canary por tenant y mantener rollback por configuración.

## Criterios de aceptación para producción

- CI, lint y pruebas del backend pasan en el PR.
- Ninguna API key aparece en URL, logs, errores al cliente o persistencia de scope.
- Se conserva el modelo realmente utilizado para calcular costos, incluyendo fallback.
- Cada llamada facturable mantiene un `operationId` y `callId` idempotentes.
- Una falla de proveedor devuelve la reserva según el contrato actual; tokens ya cobrados permanecen registrados.
- Pruebas de concurrencia, refunds, ledger y aislamiento multi-tenant siguen pasando.
- Smoke test de generación/visión en staging y conciliación de costo antes de activar el siguiente flujo.

## Rollback

La fase 1 no agrega flags ni cambia la selección de modelos. El rollback es revertir este PR; no requiere migración de datos ni cambios de variables de entorno.
