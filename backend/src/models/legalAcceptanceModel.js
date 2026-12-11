// 📁 src/models/legalAcceptanceModel.js
//
// La prueba de que un comercio aceptó las condiciones de Henkart: quién, cuándo y qué texto.
// Ver services/platform/platformLegal.js. Nunca se edita ni se borra.
//
// Lo que no puede repetirse va en el _id y no en un índice único: en producción autoIndex está
// apagado, y un índice declarado que nadie creó no impide nada.

import mongoose from 'mongoose'
import { tenantPlugin } from './tenantPlugin.js'

const { Schema } = mongoose

// El texto tal como estaba cuando se aceptó. Es de la plataforma, no de un comercio.
const versionSchema = new Schema(
  {
    _id: String, // la versión
    terms: { type: String, required: true },
    privacy: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

const acceptanceSchema = new Schema({
  _id: String, // `${tenantId}:${version}`
  tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  version: { type: String, required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  ip: { type: String, default: '' },
  acceptedAt: { type: Date, required: true },
})

acceptanceSchema.plugin(tenantPlugin, { addTenantField: false })

export const LegalVersion = mongoose.model('LegalVersion', versionSchema)
export const LegalAcceptance = mongoose.model('LegalAcceptance', acceptanceSchema)
