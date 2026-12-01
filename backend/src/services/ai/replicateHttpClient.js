/**
 * Transporte HTTP de Replicate.
 *
 * Encapsula autenticación, timeout y lectura de respuesta. La política de
 * remoción de fondo, polling, errores comerciales y composición de imagen
 * permanece en imageAiService.js.
 */
export const requestReplicate = async ({
  token,
  url,
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 10000,
}) => {
  const response = await fetch(url, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      ...headers,
      Authorization: `Token ${token}`,
    },
    ...(body === undefined ? {} : { body }),
  })

  if (!response.ok) {
    const rawBody = await response.text().catch(() => '')
    return { response, data: null, rawBody }
  }

  const data = await response.json().catch(() => null)
  return { response, data, rawBody: '' }
}

/**
 * Descarga la imagen de salida sin reenviar el token de Replicate.
 * La URL de salida la entrega el proveedor y puede estar en un CDN externo.
 */
export const fetchReplicateOutput = async (url, timeoutMs = 20000) =>
  fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
  })
