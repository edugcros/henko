// 📁 src/services/platform/platformLegal.js
//
// Las condiciones de Henkart con sus comercios, y la constancia de que las aceptaron.
//
// No son los textos de una tienda (esos están en tenant/legalTexts.js): acá Henkart es el
// proveedor y el comercio, el cliente.
//
// NADA SE PUBLICA HASTA QUE EL DUEÑO LO GUARDE
//
// Los textos viven en la cuenta de Henkart —la que atiende el dominio raíz—, en
// settings.policies.platformTerms y .platformPrivacy, y se escriben desde su panel. Los modelos
// de este archivo son solo un punto de partida para ese panel. Mientras no haya un texto
// guardado no se muestra ninguno ni se le pide a nadie que acepte: son un contrato, y tiene que
// leerlo un abogado antes de que obligue a alguien.
//
// Van aparte de policies.terms y .privacy, que son los de una tienda: el 11/12/2026 compartían
// el campo y lo que Henkart había guardado como tienda («Te vende Henkart…») salió publicado
// como sus condiciones de proveedor.
//
// Por eso la versión se calcula sobre lo guardado: cambiar un modelo acá, en un deploy, no
// le vuelve a pedir la firma a todos los comercios.

import { createHash } from 'node:crypto'
import Tenant from '../../models/tenantModel.js'
import { LegalAcceptance, LegalVersion } from '../../models/legalAcceptanceModel.js'
import { env } from '../../../config/env.js'
import { normalizeHostname } from '../../utils/domainUtils.js'

export const PLATFORM_DOCS = ['terms', 'privacy']

// Dónde se guarda cada uno, en settings.policies.
export const PLATFORM_POLICY_KEYS = { terms: 'platformTerms', privacy: 'platformPrivacy' }

const clean = value => String(value ?? '').trim()

/** ¿Es la cuenta de Henkart, la que atiende el dominio raíz de la plataforma? */
export const isPlatformTenant = tenant => {
  const platformHost = normalizeHostname(env.publicBaseDomain)

  if (!platformHost || !tenant) return false

  return (tenant.domains || []).some(
    domain => domain?.status === 'active' && normalizeHostname(domain.hostname) === platformHost,
  )
}

/** La misma regla que isPlatformTenant, para una consulta. Null sin dominio configurado. */
export const getPlatformTenantFilter = () => {
  const platformHost = normalizeHostname(env.publicBaseDomain)

  return platformHost
    ? { domains: { $elemMatch: { hostname: platformHost, status: 'active' } } }
    : null
}

const findPlatformTenant = () => {
  const filter = getPlatformTenantFilter()

  if (!filter) return null

  // Con el dominio verificado: si alcanzara con cargarlo, cualquier comercio podría poner sus
  // textos como los de la plataforma.
  return Tenant.findOne({ status: 'active', ...filter })
    .select('name domains settings.store settings.policies')
    .lean()
}

/**
 * Lo publicado hoy. `version` es null hasta que estén los DOS textos: aceptar unas
 * condiciones que remiten a una política de privacidad que no existe no sirve de prueba.
 */
export const getPlatformLegal = async () => {
  const tenant = await findPlatformTenant()
  const texts = Object.fromEntries(
    PLATFORM_DOCS.map(doc => [doc, clean(tenant?.settings?.policies?.[PLATFORM_POLICY_KEYS[doc]])]),
  )
  const published = PLATFORM_DOCS.every(doc => texts[doc])

  return {
    tenantId: tenant?._id || null,
    version: published
      ? createHash('sha256')
          .update(`${texts.terms}\n---\n${texts.privacy}`)
          .digest('hex')
          .slice(0, 16)
      : null,
    texts,
    docs: PLATFORM_DOCS.filter(doc => texts[doc]),
    store: tenant?.settings?.store || {},
  }
}

const acceptanceId = (tenantId, version) => `${tenantId}:${version}`

/**
 * Deja constancia de que un comercio aceptó. Guarda también el texto aceptado, una vez por
 * versión: sin él, la constancia diría que aceptó algo y no se podría mostrar qué.
 */
export const recordAcceptance = async ({ legal, tenantId, user, ip }, session = null) => {
  await LegalVersion.updateOne(
    { _id: legal.version },
    { $setOnInsert: legal.texts },
    { upsert: true, session },
  )

  // La primera aceptación de cada versión es la que vale: repetirla no pisa la fecha.
  await LegalAcceptance.updateOne(
    { _id: acceptanceId(tenantId, legal.version) },
    {
      $setOnInsert: {
        tenantId,
        version: legal.version,
        userId: user._id,
        email: user.email,
        ip: clean(ip).slice(0, 64),
        acceptedAt: new Date(),
      },
    },
    { upsert: true, session, tenantId },
  )
}

export const hasAccepted = async ({ tenantId, version }) =>
  Boolean(
    await LegalAcceptance.exists({ _id: acceptanceId(tenantId, version) }).setOptions({ tenantId }),
  )

// =====================================================
// Modelos
// =====================================================
//
// Texto plano; una línea que empieza con número y punto se muestra como título. Solo pueden
// decir lo que la plataforma hace hoy o lo que la ley ya impone.

/** Los modelos, con las claves con las que los guarda el panel. */
export const getPlatformDefaults = tenant => {
  const store = tenant?.settings?.store || {}
  const marca = clean(tenant?.name) || 'Henkart'
  const titular = clean(store.legalName)
  const correo = clean(store.contactEmail)
  const sitio = clean(env.publicBaseDomain)

  const identidad = [
    titular && titular !== marca ? `${marca}, de ${titular}` : marca,
    clean(store.taxId) && `CUIT ${clean(store.taxId)}`,
    clean(store.address) && `con domicilio en ${clean(store.address)}`,
  ]
    .filter(Boolean)
    .join(', ')

  const contacto = correo ? `Escribinos a ${correo}.` : 'Escribinos desde nuestro sitio.'

  return {
    [PLATFORM_POLICY_KEYS.terms]: `1. Qué es este contrato
Estas son las condiciones entre ${identidad} ("${marca}"), que provee el software, y quien se suscribe para crear su tienda ("el comercio" o "vos"). Al crear la tienda o seguir usándola después de aceptarlas, quedan vigentes. Si no estás de acuerdo, no uses la plataforma.

Quien acepta declara que es mayor de edad, que los datos que dio son verdaderos y que puede obligar al comercio.

2. Qué hace ${marca}
${marca} es un proveedor de software: por una suscripción, te da acceso por internet a un sistema para que armes y administres tu propia tienda online. ${marca} no es un comercio, ni un mercado en línea, ni intermediario en tus ventas: no vende tus productos, no los tiene, no los entrega y no los revisa antes de que los publiques. Lo que pagan tus compradores va a tu propia cuenta de Mercado Pago, y la relación con ellos es tuya.

Suscribirte no nos hace socios, empleados ni representantes uno del otro.

3. De qué sos responsable vos
Sos el único responsable de tu tienda y de todo lo que pasa en ella:
- Lo que vendés: que sea legal, que exista, que sea seguro y que tenga las habilitaciones y garantías que pide la ley.
- Lo que publicás: textos, precios, fotos, marcas y ofertas. Tenés que tener derecho a usarlos.
- Cumplirles a tus compradores: entregar, aceptar arrepentimientos, devolver el dinero, dar garantía y responder reclamos, según la Ley 24.240 de Defensa del Consumidor.
- Facturar y pagar tus impuestos.
- Los datos personales de tus compradores, según el punto 7.
- Mostrar en tu tienda quién vende: nombre o razón social, CUIT, domicilio y contacto.
- Revisar los textos legales de tu tienda. Los que trae la plataforma son modelos de ayuda y no reemplazan a un abogado.

4. Tu cuenta
La clave es personal. Respondés por lo que se haga con tu cuenta, también por lo que hagan las personas a las que les das acceso. Si creés que alguien entró sin permiso, cambiá la clave y avisanos enseguida.

5. Usos prohibidos
No podés usar la plataforma para:
- Vender productos o servicios ilegales, robados, falsificados o que necesiten una habilitación que no tenés, como armas, drogas, medicamentos, tabaco o vapeadores, o animales protegidos.
- Publicar contenido que explote o dañe a menores, que promueva el odio o la violencia, o que viole la intimidad de alguien.
- Estafar o engañar: ventas que no pensás cumplir, identidades falsas, estafas piramidales o pedir claves y datos de tarjetas.
- Usar marcas, fotos, textos o programas de otros sin permiso.
- Mandar mensajes a personas que no los pidieron.
- Juego o apuestas sin autorización, lavado de dinero o financiamiento de delitos.
- Vulnerar la seguridad del sistema, sobrecargarlo, copiarlo o entrar a datos de otros comercios.

6. Qué pasa si se usa mal
Si alguien denuncia tu tienda, si una autoridad lo pide o si vemos un incumplimiento, podemos pedirte explicaciones, quitar contenido, suspender la tienda o darla de baja. Salvo que sea urgente, ilegal o riesgoso para otros, primero te avisamos y te damos la posibilidad de responder. También podemos informarlo a las autoridades y darles los datos que nos exija la ley.

No estamos obligados a vigilar las tiendas. Cualquiera puede denunciar una en ${sitio ? `${sitio}/denunciar` : 'nuestro sitio'}.

7. Datos personales de tus compradores
De los datos de tus compradores, el responsable sos vos. ${marca} los guarda y los usa por tu cuenta, solo para que la tienda funcione, y con medidas de seguridad razonables. Vos tenés que informarles qué hacés con sus datos, tener su permiso cuando haga falta, responder sus pedidos e inscribir tu base de datos si la ley te lo exige.

8. Inteligencia artificial
La plataforma usa inteligencia artificial para completar fichas, editar imágenes, sugerir precios y responderles a tus compradores. Puede equivocarse. Revisá lo que genera antes de publicarlo: lo que tu tienda publica o responde se considera dicho por vos. Podés apagar el asistente cuando quieras.

El asistente de nuestro sitio también usa inteligencia artificial: orienta, pero no reemplaza estas condiciones ni los precios publicados.

9. Planes y pagos
Los precios de los planes están publicados en pesos argentinos. La suscripción se paga por mes, por adelantado, con débito automático de Mercado Pago, y se renueva sola hasta que la cancelás. Cada plan incluye cupos: cuando se terminan, esas funciones se frenan hasta que se renuevan. Si el pago falla, podemos cortar lo que incluye el plan.

Si tu suscripción no está al día, te avisamos por correo y, a los 7 días, tu tienda queda en pausa: deja de recibir pedidos, pero no se borra nada y podés seguir entrando a tu panel. Cuando se acredita el pago, se reactiva sola. Quienes ya te compraron pueden seguir viendo sus pedidos y contactarte.

Si el precio aumenta, te avisamos por correo al menos 15 días antes de cobrarte el nuevo. Si no estás de acuerdo, podés cancelar sin costo antes de esa fecha.

10. Baja y arrepentimiento
Podés cancelar cuando quieras y sin costo, desde tu panel o con el "Botón de baja de servicio" de nuestro sitio. Se deja de cobrar y dejás de tener lo que incluye el plan. El mes empezado no se devuelve, salvo que la ley diga otra cosa.

Además, tenés 10 días corridos desde que contratás para arrepentirte y que te devolvamos lo que pagaste, con el "Botón de arrepentimiento" de nuestro sitio.

11. Cómo funciona el servicio
Trabajamos para que la plataforma esté siempre disponible, pero no podemos garantizar que nunca se corte o que no tenga errores. Depende también de servicios de otras empresas, como Mercado Pago, los de alojamiento, correo, mensajería e inteligencia artificial, que pueden fallar o cambiar. Guardá una copia de lo que sea importante para vos.

12. Límites de nuestra responsabilidad
${marca} no responde por lo que hagan los comercios, los compradores u otras personas, ni por los productos, las entregas, los pagos entre ellos o el contenido de las tiendas. Tampoco por ventas o ganancias que no se hicieron.

En lo que sí nos toque responder frente a vos, el total no puede ser mayor a lo que nos pagaste en los 12 meses anteriores al hecho.

Estos límites no valen para daños que causemos a propósito o por culpa grave, ni para los derechos que la ley no permite limitar.

13. Si nos reclaman por tu culpa
Si un comprador, una autoridad u otra persona le reclama a ${marca} por algo de tu tienda, por un incumplimiento de estas condiciones o de la ley, te hacés cargo: nos tenés que mantener indemnes y pagarnos lo que nos cueste, incluidas multas, indemnizaciones y gastos de abogados. Te avisamos del reclamo para que puedas defenderte. Esto sigue valiendo aunque des de baja la tienda.

14. De quién es cada cosa
Tus productos, textos, fotos y marcas son tuyos: nos das permiso para guardarlos y mostrarlos mientras tengas la tienda. El sistema, el diseño y la marca ${marca} son nuestros: te damos permiso para usarlos mientras tengas la tienda.

15. Cambios en estas condiciones
Podemos cambiarlas. Te las vamos a mostrar al entrar al panel para que las aceptes. Si no estás de acuerdo, podés dar de baja la tienda sin costo.

16. Ley y reclamos
Se aplican las leyes de la República Argentina. Ante un conflicto van a intervenir los tribunales ordinarios del domicilio de ${marca}, salvo que la ley te permita elegir otros. Si alguna parte de este texto no es válida, el resto sigue vigente.

17. Contacto
${contacto} Te vamos a escribir al correo de tu cuenta: mantenelo actualizado.`,

    [PLATFORM_POLICY_KEYS.privacy]: `1. Quién es responsable de tus datos
El responsable es ${identidad}. ${contacto}

Esta política es para quienes visitan nuestro sitio y para los comercios que tienen una tienda. Si compraste en una tienda, el responsable de tus datos es ese comercio y vale la política de privacidad que está al pie de su tienda.

2. Qué datos guardamos
- Si creás una tienda: nombre, correo, celular, los datos de tu comercio y cómo usás el panel. La clave se guarda cifrada: no la podemos ver.
- Si pagás un plan: el estado de tu suscripción y tus pagos. Los datos de tu tarjeta los tiene Mercado Pago y no los vemos.
- Si aceptás nuestras condiciones: la fecha, el correo y la dirección IP desde la que lo hiciste, como constancia.
- Si nos escribís, denunciás una tienda o hablás con el asistente de nuestro sitio: lo que nos cuentes y tus datos de contacto.

3. Para qué los usamos
Para darte el servicio, cobrarlo, ayudarte, avisarte lo importante, prevenir fraudes, mejorar la plataforma y cumplir la ley.

4. Con quién los compartimos
Con las empresas que hacen falta para que la plataforma funcione: alojamiento, base de datos, correo, imágenes, mensajería, pagos, medición, seguridad e inteligencia artificial. Varias están fuera de la Argentina, incluso en países que no tienen una protección equivalente: al usar la plataforma aceptás esa transferencia. También con la Justicia o las autoridades cuando la ley nos obliga. No vendemos tus datos.

Si denunciás una tienda, no le decimos a ese comercio quién la denunció, salvo que una autoridad nos obligue.

5. Cuánto tiempo los guardamos
Mientras tengas la tienda. Después guardamos solo lo que haga falta para cumplir la ley o responder reclamos.

6. Si preferís no darlos
Los datos marcados como obligatorios son necesarios para crear y mantener tu tienda: sin ellos, o si son falsos, no podemos darte el servicio.

7. Cookies
Usamos cookies para mantener abierta tu sesión y proteger el sitio, y datos guardados en tu navegador para recordar tus preferencias y medir el uso.

8. Tus derechos
Podés pedirnos en cualquier momento ver, corregir, actualizar o borrar tus datos, sin costo. ${contacto}

LA AGENCIA DE ACCESO A LA INFORMACIÓN PÚBLICA, en su carácter de Órgano de Control de la Ley N° 25.326, tiene la atribución de atender las denuncias y reclamos que interpongan quienes resulten afectados en sus derechos por incumplimiento de las normas vigentes en materia de protección de datos personales.`,
  }
}
