// 📁 src/utils/candadoDeTrabajos.js
//
// UN SOLO CANDADO PARA LAS DOS FORMAS DE DISPARAR UN TRABAJO PERIÓDICO
//
// Cada trabajo se dispara por dos caminos: su setInterval (con una pasada de arranque unos
// minutos después de levantar el proceso) y la ruta /internal/jobs, que llama el workflow
// de GitHub. El candado de la ruta solo veía a la ruta. En el plan gratis de Render lo
// común es justo el cruce: el workflow despierta al servicio, dispara la pasada, y a los
// dos minutos el proceso recién levantado lanza su pasada de arranque. Dos pasadas de
// suscripciones u órdenes en minutos son el doble de consultas a Mercado Pago, y si se
// pisan, dos procesos tocando los mismos comercios a la vez.
//
// Dos reglas, en un solo lugar:
//
//   - correrConCandado: si el trabajo ya está corriendo, por cualquiera de los dos caminos,
//     no se lanza otra pasada. La ruta lo contesta con 409.
//   - pasadaProgramada: lo que dispara el reloj, además, se saltea si el trabajo terminó
//     bien hace menos de medio intervalo. Lo que se pide a mano (la ruta) corre igual.
//
// Vive en memoria del proceso, que es uno solo (numInstances: 1). Con más de una instancia
// haría falta un candado en la base.

export const TRABAJO = Object.freeze({
  CARRITOS: 'recuperacion-de-carritos',
  INSIGHTS: 'insights',
  OPERACIONES_COLGADAS: 'operaciones-colgadas',
  CONTABILIDAD_IA: 'contabilidad-ia',
  CERTIFICADOS: 'certificados',
  SUSCRIPCIONES: 'suscripciones',
  HISTORIAL_DE_PRECIOS: 'historial-de-precios',
  ORDENES: 'ordenes',
  PURGA_DE_COMERCIOS: 'purga-de-comercios',
})

const enCurso = new Set()
const ultimaPasadaBien = new Map()

/**
 * Corre el trabajo si no está corriendo ya. Devuelve { corrio, resultado } o
 * { corrio: false, motivo: 'en-curso' }. Si el trabajo lanza, el error sigue de largo.
 *
 * Una pasada que devuelve null no cuenta como hecha: así contestan los trabajos que
 * fallaron por dentro, y la siguiente pasada programada tiene que reintentar.
 */
export const correrConCandado = async (nombre, correr) => {
  if (enCurso.has(nombre)) return { corrio: false, motivo: 'en-curso' }

  enCurso.add(nombre)

  try {
    const resultado = await correr()

    if (resultado !== null) ultimaPasadaBien.set(nombre, Date.now())

    return { corrio: true, resultado }
  } finally {
    enCurso.delete(nombre)
  }
}

/** Lo que dispara el reloj: además del candado, se saltea si recién se hizo. */
export const pasadaProgramada = async (nombre, correr, intervaloMs) => {
  const ultima = ultimaPasadaBien.get(nombre)

  if (ultima !== undefined && Date.now() - ultima < intervaloMs / 2) {
    return { corrio: false, motivo: 'reciente' }
  }

  return correrConCandado(nombre, correr)
}

/** Solo para pruebas: cada una arranca sin pasadas anteriores. */
export const olvidarPasadas = () => {
  enCurso.clear()
  ultimaPasadaBien.clear()
}
