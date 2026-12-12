import mongoose from 'mongoose'

import connectDB from '../../config/connectDB.js'
import logger from '../../config/logger.js'
import PaymentWebhookInbox from '../models/paymentWebhookInboxModel.js'

const run = async () => {
  await connectDB()

  // Colección nueva y aislada: esta migración solo crea los índices declarados
  // por PaymentWebhookInbox. Nunca elimina ni reemplaza índices existentes.
  const created = await PaymentWebhookInbox.createIndexes()
  const indexes = await PaymentWebhookInbox.collection.listIndexes().toArray()

  logger.info('[MP WEBHOOK INBOX] Índices verificados', {
    created,
    indexes: indexes.map(({ name, key, unique }) => ({ name, key, unique: Boolean(unique) })),
  })

  await mongoose.disconnect()
  process.exit(0)
}

run().catch(async error => {
  logger.error('[MP WEBHOOK INBOX] Migración de índices falló', {
    message: error.message,
    code: error.code || null,
  })
  await mongoose.disconnect().catch(() => {})
  process.exit(1)
})
