// 📁 src/scripts/purgeOrphanTenantData.js
//
// Borra los datos de comercios que ya no existen en la base.
//
// Quedan cuando alguien borra un comercio directo en Mongo en lugar de darlo de baja desde
// el panel: sus usuarios, productos y órdenes siguen ocupando lugar, y ninguna pantalla
// los muestra. Borra lo mismo que la purga diaria y conserva lo mismo: el libro de IA,
// los avisos de cobro y las aceptaciones de los términos
// (services/platform/tenantPurgeService.js).
//
// Sin --apply solo cuenta qué borraría, comercio por comercio. Con --apply borra.
//
//   npm run purge:orphans:prod          → cuenta en producción
//   npm run purge:orphans:prod:apply    → borra en producción

import mongoose from 'mongoose'

import connectDB from '../../config/connectDB.js'
import logger from '../../config/logger.js'
import { purgeOrphanTenantData } from '../services/platform/tenantPurgeService.js'

const run = async () => {
  const apply = process.argv.includes('--apply')

  await connectDB()

  const resultado = await purgeOrphanTenantData({ apply })

  if (resultado.comercios.length === 0) {
    logger.info('[PURGA HUÉRFANOS] No hay datos de comercios que ya no existan.')
  } else {
    logger.info('[PURGA HUÉRFANOS] Datos de comercios que ya no existen', {
      modo: apply ? 'BORRADO' : 'simulación (usar --apply para borrar)',
      comercios: resultado.comercios,
      imagenes: resultado.imagenes,
    })
  }

  await mongoose.disconnect()

  // Los que fallaron quedan enteros: se pueden volver a correr.
  if (resultado.fallidos.length > 0) {
    logger.error('[PURGA HUÉRFANOS] Quedaron comercios sin limpiar', {
      fallidos: resultado.fallidos,
    })
    process.exitCode = 1
  }
}

run().catch(async error => {
  logger.error('[PURGA HUÉRFANOS] Falló', { error: error.message })
  await mongoose.disconnect().catch(() => undefined)
  process.exit(1)
})
