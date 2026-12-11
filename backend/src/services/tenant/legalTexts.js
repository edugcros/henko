// 📁 src/services/tenant/legalTexts.js
//
// Los textos legales de cada tienda: términos, privacidad, devoluciones y envíos.
//
// Cada comercio puede escribir los suyos en el panel (settings.policies). Mientras no
// los escriba, la tienda muestra un texto modelo armado con sus datos: una página vacía
// es peor que un modelo, porque la ley obliga a informar antes de que el cliente compre.
//
// Los modelos viven acá y no en la tienda porque los usan las dos aplicaciones: la
// tienda los muestra y el panel los ofrece como punto de partida.
//
// QUÉ PUEDE DECIR UN MODELO
//
// Solo lo que la ley argentina ya impone (Ley 24.240, Ley 25.326, Código Civil y
// Comercial arts. 1110 a 1116) o lo que la plataforma efectivamente hace. Prometer un
// plazo de entrega o una política de cambios sería comprometer a un comercio que nunca
// lo aceptó.
//
// Son texto plano: la tienda no interpreta HTML. Una línea que empieza con un número y un
// punto ("1. Quién vende") se muestra como título.

export const POLICY_KEYS = ['terms', 'privacy', 'returns', 'shipping']

// Alcanza para unas ocho páginas. Es un tope contra el abuso, no una guía de redacción.
export const POLICY_MAX_LENGTH = 20000

const clean = value => String(value ?? '').trim()

const ARREPENTIMIENTO = `Tenés 10 días corridos para arrepentirte de la compra, contados desde que recibiste el producto o desde que compraste, lo que pase último. No tenés que dar explicaciones ni pagar nada: los gastos de devolución corren por nuestra cuenta.

Para hacerlo, usá el "Botón de arrepentimiento" que está al pie de esta tienda. No hace falta tener una cuenta. Al enviarlo te damos un código para seguir el pedido.`

const EXCEPCIONES = `La ley no permite arrepentirse de productos perecederos, de productos hechos a medida o personalizados, de los que por su naturaleza no se pueden devolver, ni de los que ya se usaron.`

const GARANTIA = `Además del arrepentimiento, los productos duraderos tienen garantía legal: 6 meses si son nuevos y 3 meses si son usados, contados desde la entrega. Si el producto falla o no es lo que compraste, escribinos y lo resolvemos.`

const buildDefaults = tenant => {
  const store = tenant?.settings?.store || {}
  const nombre = clean(tenant?.name) || 'Esta tienda'
  const titular = clean(store.legalName) || nombre
  const cuit = clean(store.taxId)
  const domicilio = clean(store.address)
  const correo = clean(store.contactEmail)
  const telefono = clean(store.contactPhone)

  const identidad = [
    titular === nombre ? titular : `${nombre}, de ${titular}`,
    cuit && `CUIT ${cuit}`,
    domicilio && `con domicilio en ${domicilio}`,
  ]
    .filter(Boolean)
    .join(', ')

  const canales = [correo && `por correo a ${correo}`, telefono && `por teléfono al ${telefono}`]
    .filter(Boolean)
    .join(' o ')

  const contacto = `Podés escribirnos desde la página de Contacto${canales ? `, ${canales}` : ''}.`
  const moneda = clean(tenant?.currency) || 'ARS'
  const enMoneda = moneda === 'ARS' ? 'pesos argentinos' : moneda

  return {
    terms: `1. Quién vende
Te vende ${identidad}. ${contacto}

La tienda funciona sobre la plataforma Henkart, que solo provee el sistema: no vende ni entrega los productos.

2. Precios y pagos
Los precios están en ${enMoneda} y son finales. Antes de pagar vas a ver el importe total de tu compra. Si pagás con Mercado Pago, el pago se hace en su sistema y no guardamos los datos de tu tarjeta.

3. Tu compra
La compra queda confirmada cuando se acredita el pago. Si un producto no está disponible, te avisamos y podés elegir entre recibir uno equivalente o que te devolvamos el dinero, además de los otros derechos que te da la ley.

4. Arrepentimiento
${ARREPENTIMIENTO}

${EXCEPCIONES}

5. Garantía
${GARANTIA}

6. Tus derechos
Estos términos no limitan los derechos que te dan la Ley 24.240 de Defensa del Consumidor y el Código Civil y Comercial: si algo de este texto los contradice, vale la ley. También podés reclamar ante la oficina de defensa del consumidor de tu localidad.`,

    privacy: `1. Quién es responsable de tus datos
El responsable es ${identidad}. ${contacto}

2. Qué datos guardamos
Los que nos das al comprar, registrarte o escribirnos: nombre, correo, teléfono, dirección y el detalle de tus compras. También registramos los productos que mirás, lo que dejás en el carrito y las conversaciones que tengas con el asistente de la tienda.

3. Para qué los usamos
Para procesar tu compra y entregártela, responder tus consultas, avisarte sobre tu pedido y mejorar la tienda. Solo te mandamos ofertas si lo aceptaste, y podés darte de baja cuando quieras.

4. Con quién los compartimos
Con quienes hacen falta para que la tienda funcione: la plataforma Henkart, Mercado Pago, la empresa que haga el envío y los proveedores de alojamiento, mensajería, medición e inteligencia artificial. Algunos pueden estar fuera de la Argentina. No vendemos tus datos.

5. Si preferís no darlos
Los datos marcados como obligatorios son necesarios para vender y entregar: sin ellos, o si son incorrectos, no vamos a poder completar tu compra.

6. Tus derechos
Podés pedirnos en cualquier momento ver, corregir, actualizar o borrar tus datos, sin costo. ${contacto}

LA AGENCIA DE ACCESO A LA INFORMACIÓN PÚBLICA, en su carácter de Órgano de Control de la Ley N° 25.326, tiene la atribución de atender las denuncias y reclamos que interpongan quienes resulten afectados en sus derechos por incumplimiento de las normas vigentes en materia de protección de datos personales.`,

    returns: `1. Arrepentimiento
${ARREPENTIMIENTO}

2. Cuándo no se puede
${EXCEPCIONES}

3. Cómo te devolvemos el dinero
Te devolvemos lo que pagaste por el mismo medio de pago que usaste.

4. Si el producto falla
${GARANTIA}

5. Contacto
${contacto}`,

    shipping: `1. Cómo se entrega
El envío se coordina con vos después de la compra. El costo y el plazo dependen de tu dirección: si no los ves publicados, preguntanos antes de comprar.

2. Cuando llega
Revisá el paquete al recibirlo. Si llegó dañado, falta algo o no es lo que compraste, escribinos y lo resolvemos.

3. Si no llega
Si no te entregamos lo que compraste, podés exigir la entrega, pedir un producto equivalente o que te devolvamos el dinero, además de los otros derechos que te da la ley.

4. Contacto
${contacto}`,
  }
}

/** Los textos modelo, para que el panel los ofrezca como punto de partida. */
export const getDefaultPolicies = tenant => buildDefaults(tenant)

/** Lo que ve el comprador: lo que escribió el comercio o, si no escribió nada, el modelo. */
export const getPublicPolicies = tenant => {
  const propios = tenant?.settings?.policies || {}
  const modelos = buildDefaults(tenant)

  return Object.fromEntries(POLICY_KEYS.map(key => [key, clean(propios[key]) || modelos[key]]))
}
