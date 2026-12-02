/**
 * Transporte HTTP compartido para Cloudflare Workers AI.
 *
 * El adapter solo se ocupa del intercambio HTTP y la normalización de la
 * respuesta. Selección de proveedor, cooldown, fallback, cuotas y contabilidad
 * siguen siendo responsabilidad de imageAiService / aiBudgetService.
 */
const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'

export const postCloudflareWorkersAi = async ({
  accountId,
  apiToken,
  model,
  payload,
  timeoutMs = 60000,
}) => {
  const response = await fetch(
    `${CLOUDFLARE_API}/accounts/${accountId}/ai/run/${model}`,
    {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
  )

  if (!response.ok) {
    const rawBody = await response.text().catch(() => '')
    return { response, data: null, rawBody }
  }

  const data = await response.json().catch(() => null)
  return { response, data, rawBody: '' }
}


/**
 * Multipart transport for Workers AI models that consume binary reference
 * images. Do not set Content-Type manually: fetch must add the FormData boundary.
 */
export const postCloudflareWorkersAiMultipart = async ({
  accountId,
  apiToken,
  model,
  formData,
  timeoutMs = 90000,
}) => {
  const response = await fetch(
    `${CLOUDFLARE_API}/accounts/${accountId}/ai/run/${model}`,
    {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${apiToken}` },
      body: formData,
    },
  )

  const rawBody = await response.text().catch(() => '')
  const data = (() => {
    try {
      return JSON.parse(rawBody)
    } catch {
      return null
    }
  })()
  return { response, data, rawBody }
}
