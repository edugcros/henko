// 📁 src/services/adminIdentityService.js
//
// Qué significa "este email ya es de un administrador" en toda la plataforma.

import User from '../models/userModel.js'
import { isBillingExemptTenant } from './ai/aiPlanPolicy.js'

/**
 * ¿Ya hay un ADMINISTRADOR con este email, en cualquier comercio?
 *
 * LA REGLA QUE SE QUIERE PROTEGER
 *
 * Con el panel compartido el comercio se deduce del email
 * (resolveAdminTenantFromRequest busca `{ email, role: 'admin' }`), así que un
 * email solo puede ser admin de UN comercio: dos admins con el mismo email
 * dejarían el login y la recuperación de contraseña sin saber a cuál entrar.
 *
 * POR QUÉ SE FILTRA POR ROL
 *
 * El alta de comercio preguntaba `User.exists({ email })`, sin rol, o sea
 * "¿existe este email en alguna tienda, como lo que sea?". El índice de
 * usuarios es `{ email, tenantId }`: dos COMPRADORES pueden repetir email entre
 * tiendas, y es lo normal — alguien compra en varias. El efecto de la pregunta
 * sin rol era que cualquiera que alguna vez hubiera comprado en una tienda
 * cualquiera de la plataforma ya no podía abrir la suya ("El email ya está
 * registrado"), y de paso el mensaje revelaba que ese email estaba en alguna
 * tienda.
 *
 * Para la regla de arriba alcanza con mirar a los administradores.
 *
 * El cruce entre comercios es a propósito: la pregunta es de plataforma.
 *
 * @param {string} email ya normalizado
 * @param {import('mongoose').ClientSession|null} [session]
 * @returns {Promise<boolean>}
 */
export const adminEmailExists = async (email, session = null) => {
  const found = await User.exists({ email, role: 'admin' })
    .setOptions({ ignoreTenant: true, platformScope: 'auth:admin-email-uniqueness' })
    .session(session)

  return Boolean(found)
}

// ─── Varios administradores ─────────────────────────────────────────────
//
// El plan Profesional promete "Múltiples administradores". El dueño (el que abrió la
// tienda, `tenant.ownerUserId`) invita a otros por correo y les puede quitar el acceso.

/** Cuántos administradores puede tener una tienda, dueño incluido. */
export const MAX_TEAM_ADMINS = 5

/** Los campos del comercio que necesitan las reglas de abajo, para el .select(). */
export const TEAM_TENANT_FIELDS = 'name slug plan ownerUserId domains adminDomains'

/** ¿El plan de la tienda incluye varios administradores? */
export const tenantAllowsTeam = tenant => tenant?.plan === 'pro' || isBillingExemptTenant(tenant)

/**
 * ¿Es el dueño de la tienda?
 *
 * Una tienda vieja sin `ownerUserId` tiene un solo administrador, el que la abrió: se lo
 * toma por dueño. Negarle la entrada por un dato que falta lo dejaría afuera de su tienda.
 */
export const isTenantOwner = (tenant, userId) =>
  !tenant?.ownerUserId || String(tenant.ownerUserId) === String(userId)

/**
 * ¿Puede este administrador entrar al panel de la tienda?
 *
 * El dueño, siempre. Los invitados, mientras el plan incluya varios administradores: si la
 * tienda baja a Emprendedor, dejan de entrar. Si no, bajar de plan sería quedarse con lo
 * del plan caro.
 */
export const canAdminEnterTenant = (tenant, userId) =>
  isTenantOwner(tenant, userId) || tenantAllowsTeam(tenant)
