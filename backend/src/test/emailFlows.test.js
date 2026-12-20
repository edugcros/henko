import { jest } from '@jest/globals'
import mongoose from 'mongoose'
import { crearMongoEnMemoria } from './testDB.js'

// El modelo Tenant importa secretCryptoService al cargarse.
process.env.AI_AGENT_SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64url')
process.env.CLIENT_URL = 'https://tienda-plataforma.com'
process.env.ADMIN_URL = 'https://panel-plataforma.com'

// Se intercepta el envío en el borde: lo que interesa verificar es QUÉ correo
// se arma y a quién va, no que SendGrid acepte la conexión.
const sentEmails = []

jest.unstable_mockModule('../utils/sendEmail.js', () => ({
  sendEmail: async payload => {
    sentEmails.push(payload)
    return { success: true, messageId: 'test' }
  },
}))

// Los comercios que "existen" en la base, por id. Se mockea el modelo en vez
// de levantar Mongo porque lo que se verifica es a QUIÉN se le pregunta el
// nombre, no cómo lo guarda Mongo.
const comerciosEnBase = new Map()
const findByIdCalls = []

jest.unstable_mockModule('../models/tenantModel.js', () => ({
  default: {
    findById: id => {
      findByIdCalls.push(String(id))

      return {
        lean: async () => comerciosEnBase.get(String(id)) || null,
      }
    },
  },
}))

const {
  sendVerificationEmail,
  sendResetPasswordEmail,
  sendPasswordChangedEmail,
  sendWelcomeEmail,
} = await import('../services/email/verificationEmail.service.js')

const { sendCartRecoveryEmail } = await import('../services/email/cartRecoveryEmail.service.js')

// El SDK de AWS se intercepta entero: lo que interesa verificar es QUÉ
// comandos se mandan y con qué forma —sobre todo que se cree el inquilino y
// se le asocien los recursos—, no que AWS los acepte.
const comandosSes = []
const respuestasSes = {}

const comandoSes = tipo =>
  class {
    constructor(input) {
      this.__tipo = tipo
      this.input = input
    }
  }

jest.unstable_mockModule('@aws-sdk/client-sesv2', () => ({
  SESv2Client: class {
    async send(comando) {
      comandosSes.push({ tipo: comando.__tipo, input: comando.input })

      const respuesta = respuestasSes[comando.__tipo]

      if (typeof respuesta === 'function') return respuesta(comando.input)

      return respuesta || {}
    }
  },
  SendEmailCommand: comandoSes('SendEmail'),
  CreateEmailIdentityCommand: comandoSes('CreateEmailIdentity'),
  GetEmailIdentityCommand: comandoSes('GetEmailIdentity'),
  CreateTenantCommand: comandoSes('CreateTenant'),
  CreateTenantResourceAssociationCommand: comandoSes('CreateTenantResourceAssociation'),
}))

const {
  resolveSenderAddress,
  sendEmail,
  sendTemplateEmail,
  isMarketingEmailCapReached,
  MARKETING_EMAIL_CAP_REACHED,
  EMAIL_DAILY_QUOTA_RESERVED,
  getNextEmailDayStart,
  isMarketingEmailHeldToday,
} = await import('../services/emailService.js')
const { default: AiUsage } = await import('../models/aiUsageModel.js')
const { default: AiPlatformUsage } = await import('../models/aiPlatformUsageModel.js')
const { getCurrentPeriod } = await import('../services/ai/aiPeriod.js')
const { extractDomain } = await import('../services/email/tenantEmailDomainService.js')

const {
  CODIGOS,
  esReintentable,
  proveedorActivo,
  cadenaDeEnvio,
  enviarConProveedor,
  dominiosDelProveedor,
} = await import('../services/email/emailProviders.js')

const { resolveRecoveryChannel } =
  await import('../services/aiAgent/aiCartRecoveryWorkerService.js')

const TENANT = {
  name: 'Tienda X',
  domains: [
    {
      hostname: 'tiendax.com',
      normalizedHostname: 'tiendax.com',
      status: 'active',
      isPrimary: true,
    },
  ],
  adminDomains: [
    {
      hostname: 'panel.tiendax.com',
      normalizedHostname: 'panel.tiendax.com',
      status: 'active',
      isPrimary: true,
    },
  ],
  settings: { store: { contactEmail: 'hola@tiendax.com' } },
}

const USER = { email: 'compradora@ejemplo.com', firstname: 'Ana' }

beforeEach(() => {
  sentEmails.length = 0
  comerciosEnBase.clear()
  findByIdCalls.length = 0
  delete process.env.STORE_NAME
})

// QUÉ NOMBRE FIRMA EL CORREO
//
// El nombre salía de una cadena de respaldos que terminaba en STORE_NAME, una
// variable de entorno de la PLATAFORMA. Quien llamaba sin pasar el comercio no
// fallaba: mandaba el correo firmado con ese valor.
//
// Pasó en producción. El reseteo de contraseña arranca sin sesión, así que no
// tenía req.tenant y llamaba sin segundo argumento: a un cliente le llegó "Tu
// contraseña de Henkart Dev fue modificada". "Henkart Dev" era el STORE_NAME.
//
// Con un comercio es un nombre feo. Con varios, el cliente de cualquiera de
// ellos recibe un correo de SEGURIDAD firmado por alguien que no reconoce.
describe('el comercio que firma el correo', () => {
  const USUARIO_CON_COMERCIO = {
    email: 'compradora@ejemplo.com',
    firstname: 'Ana',
    tenantId: '6a4dcc911161615f76a8131f',
  }

  test('sin que se lo pasen, lo busca por el comercio del usuario', async () => {
    // ESTE ES EL CASO QUE FALLÓ. Nadie pasa el comercio y el correo igual
    // tiene que salir firmado por la tienda donde el cliente compró.
    comerciosEnBase.set(USUARIO_CON_COMERCIO.tenantId, { name: 'Tienda Real' })
    process.env.STORE_NAME = 'Henkart Dev'

    await sendPasswordChangedEmail(USUARIO_CON_COMERCIO)

    expect(sentEmails[0].subject).toBe('Tu contraseña de Tienda Real fue modificada')
    expect(sentEmails[0].subject).not.toContain('Henkart Dev')
    expect(findByIdCalls).toEqual([USUARIO_CON_COMERCIO.tenantId])
  })

  test('el mismo arreglo vale para el correo de bienvenida', async () => {
    comerciosEnBase.set(USUARIO_CON_COMERCIO.tenantId, { name: 'Tienda Real' })
    process.env.STORE_NAME = 'Henkart Dev'

    await sendWelcomeEmail(USUARIO_CON_COMERCIO)

    expect(sentEmails[0].subject).toBe('Bienvenido a Tienda Real')
  })

  test('y para el de verificación', async () => {
    comerciosEnBase.set(USUARIO_CON_COMERCIO.tenantId, { name: 'Tienda Real' })
    process.env.STORE_NAME = 'Henkart Dev'

    await sendVerificationEmail(USUARIO_CON_COMERCIO, null, 'tok123')

    expect(sentEmails[0].subject).toContain('Tienda Real')
  })

  test('si se lo pasan, NO va a la base', async () => {
    // Quien ya tiene el comercio en la mano —req.tenant— no debe pagar una
    // consulta por correo enviado.
    await sendPasswordChangedEmail(USUARIO_CON_COMERCIO, { name: 'Pasado' })

    expect(sentEmails[0].subject).toBe('Tu contraseña de Pasado fue modificada')
    expect(findByIdCalls).toEqual([])
  })

  test('un usuario sin comercio no dispara ninguna consulta', async () => {
    process.env.STORE_NAME = 'Henkart Dev'

    await sendPasswordChangedEmail({ email: 'suelta@ejemplo.com' })

    expect(findByIdCalls).toEqual([])
    expect(sentEmails[0].subject).toBe('Tu contraseña de Henkart Dev fue modificada')
  })

  test('si la base falla, el correo sale igual', async () => {
    // Estos avisos son la única señal que recibe el dueño de la casilla si la
    // acción no fue suya: que no salga es peor que que salga genérico.
    comerciosEnBase.set(USUARIO_CON_COMERCIO.tenantId, null)
    process.env.STORE_NAME = 'Henkart Dev'

    await sendPasswordChangedEmail(USUARIO_CON_COMERCIO)

    expect(sentEmails).toHaveLength(1)
    expect(sentEmails[0].subject).toBe('Tu contraseña de Henkart Dev fue modificada')
  })
})

describe('correos de cuenta', () => {
  test('la verificación del comprador apunta a la tienda del comercio', async () => {
    await sendVerificationEmail(USER, TENANT, 'tok123')

    const [mail] = sentEmails
    expect(mail.to).toBe(USER.email)
    expect(mail.html).toContain('tiendax.com/verify-email?token=tok123')
    expect(mail.html).not.toContain('tienda-plataforma.com')
  })

  test('la verificación del comerciante apunta al panel, no a la tienda', async () => {
    // El dueño no tiene cuenta de comprador: mandarlo al storefront lo dejaba
    // verificando en la aplicación equivocada.
    await sendVerificationEmail(USER, TENANT, 'tok123', { target: 'admin' })

    const [mail] = sentEmails
    expect(mail.html).toContain('panel.tiendax.com/verify-email')
    expect(mail.html).not.toContain('//tiendax.com/verify-email')
  })

  test('un comercio sin dominio propio cae al de la plataforma', async () => {
    await sendVerificationEmail(USER, { name: 'Sin Dominio' }, 'tok123')

    expect(sentEmails[0].html).toContain('tienda-plataforma.com')
  })

  test('el nombre del usuario se escapa antes de entrar al HTML', async () => {
    await sendVerificationEmail(
      { email: 'x@ejemplo.com', firstname: '<img src=x onerror="alert(1)">' },
      TENANT,
      'tok123',
    )

    expect(sentEmails[0].html).not.toContain('<img')
    expect(sentEmails[0].html).toContain('&lt;img')
  })

  test('la verificación exige token', async () => {
    await expect(sendVerificationEmail(USER, TENANT, '')).rejects.toThrow()
    expect(sentEmails).toHaveLength(0)
  })

  test('el reseteo incluye el enlace recibido', async () => {
    await sendResetPasswordEmail(USER, 'https://tiendax.com/reset/abc')

    expect(sentEmails[0].html).toContain('https://tiendax.com/reset/abc')
  })

  test('el aviso de contraseña cambiada no lleva enlaces de acción', async () => {
    // Un correo de "tu contraseña cambió" con un botón es indistinguible de un
    // phishing que pide exactamente eso.
    await sendPasswordChangedEmail(USER, TENANT)

    expect(sentEmails[0].html).not.toContain('<a ')
    expect(sentEmails[0].subject).toContain('Tienda X')
  })

  test('la bienvenida sale recién después de verificar y lleva a la tienda', async () => {
    await sendWelcomeEmail(USER, TENANT)

    expect(sentEmails[0].html).toContain('tiendax.com')
    expect(sentEmails[0].subject).toContain('Tienda X')
  })

  test('los correos de cortesía no explotan sin usuario', async () => {
    // Se llaman desde caminos que ya completaron su operación: si tiran, el
    // llamador convierte un éxito en un error.
    await expect(sendPasswordChangedEmail(null)).resolves.toMatchObject({
      skipped: true,
    })
    await expect(sendWelcomeEmail(null)).resolves.toMatchObject({
      skipped: true,
    })
    expect(sentEmails).toHaveLength(0)
  })
})

describe('recuperación de carrito por correo', () => {
  const VALUES = {
    customerName: 'Ana',
    productName: 'Zapatillas',
    cartTotal: '$120.000',
    checkoutUrl: 'https://tiendax.com/checkout?cart=abc',
  }

  test('arma el correo con el enlace de checkout y el texto de la regla', async () => {
    await sendCartRecoveryEmail({
      to: 'ana@ejemplo.com',
      tenantConfig: TENANT,
      values: VALUES,
      body: 'Todavía estás a tiempo',
    })

    const [mail] = sentEmails
    expect(mail.to).toBe('ana@ejemplo.com')
    expect(mail.html).toContain(VALUES.checkoutUrl)
    expect(mail.html).toContain('Todavía estás a tiempo')
    expect(mail.subject).toContain('Tienda X')
    // Es marketing: cuenta contra el tope del mes, a diferencia de los de una compra.
    expect(mail.category).toBe('marketing')
  })

  test('sin enlace de checkout no manda nada', async () => {
    // Un correo de carrito sin el enlace es ruido: no hay nada que retomar.
    await expect(
      sendCartRecoveryEmail({
        to: 'ana@ejemplo.com',
        tenantConfig: TENANT,
        values: { ...VALUES, checkoutUrl: '' },
      }),
    ).rejects.toThrow()

    expect(sentEmails).toHaveLength(0)
  })

  test('sin destinatario no manda nada', async () => {
    await expect(
      sendCartRecoveryEmail({ to: '', tenantConfig: TENANT, values: VALUES }),
    ).rejects.toThrow()

    expect(sentEmails).toHaveLength(0)
  })
})

describe('elección de canal de recuperación', () => {
  const agentConWhatsapp = {
    channels: {
      whatsapp: { enabled: true, phoneNumberId: '123', accessToken: 'tok' },
    },
  }
  const agentSinWhatsapp = { channels: { whatsapp: { enabled: false } } }

  test('con teléfono y WhatsApp configurado elige WhatsApp', () => {
    expect(
      resolveRecoveryChannel({
        recovery: { customer: { phone: '+5491122334455', email: 'a@b.com' } },
        agent: agentConWhatsapp,
      }),
    ).toBe('whatsapp')
  })

  test('sin WhatsApp configurado usa el correo en vez de cancelar', () => {
    // Este es el caso que antes no mandaba nada: el comercio nunca conectó
    // WhatsApp y la recuperación se cancelaba con el email a la vista.
    expect(
      resolveRecoveryChannel({
        recovery: { customer: { phone: '+5491122334455', email: 'a@b.com' } },
        agent: agentSinWhatsapp,
      }),
    ).toBe('email')
  })

  test('comprador sin teléfono cae al correo', () => {
    expect(
      resolveRecoveryChannel({
        recovery: { customer: { email: 'a@b.com' } },
        agent: agentConWhatsapp,
      }),
    ).toBe('email')
  })

  test('sin ningún contacto no inventa canal', () => {
    expect(
      resolveRecoveryChannel({
        recovery: { customer: {} },
        agent: agentConWhatsapp,
      }),
    ).toBeNull()
  })

  test('respeta el canal pedido si hay con qué cumplirlo', () => {
    expect(
      resolveRecoveryChannel({
        recovery: {
          channel: 'email',
          customer: { phone: '+5491122334455', email: 'a@b.com' },
        },
        agent: agentConWhatsapp,
      }),
    ).toBe('email')
  })

  test('ignora el canal pedido si no hay dato para ese canal', () => {
    expect(
      resolveRecoveryChannel({
        recovery: { channel: 'whatsapp', customer: { email: 'a@b.com' } },
        agent: agentSinWhatsapp,
      }),
    ).toBe('email')
  })
})

describe('remitente por comercio', () => {
  // .env.development trae credenciales reales de SendGrid (EMAIL_FROM,
  // EMAIL_USER) que config/env.js carga incluso bajo NODE_ENV=test. Sin
  // limpiarlas acá, estos tests correrían contra esas variables ambientales
  // en vez del estado que cada test arma explícitamente.
  const ORIGINAL_KEYS = ['EMAIL_FROM', 'EMAIL_USER']
  const originals = Object.fromEntries(ORIGINAL_KEYS.map(key => [key, process.env[key]]))

  beforeEach(() => {
    delete process.env.EMAIL_FROM
    delete process.env.EMAIL_USER
  })

  afterAll(() => {
    ORIGINAL_KEYS.forEach(key => {
      if (originals[key] === undefined) delete process.env[key]
      else process.env[key] = originals[key]
    })
  })

  test('dominio verificado: sale desde la dirección del comercio', () => {
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'

    expect(
      resolveSenderAddress({
        email: { status: 'verified', fromAddress: 'hola@tiendax.com' },
      }),
    ).toBe('hola@tiendax.com')
  })

  test('dominio pendiente: NO sale desde el comercio', () => {
    // Un dominio sin SPF/DKIM publicados no autoriza a nadie a enviar en su
    // nombre: usarlo garantiza rebote o spam.
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'

    expect(
      resolveSenderAddress({
        email: { status: 'pending', fromAddress: 'hola@tiendax.com' },
      }),
    ).toBe('no-reply@plataforma.com')
  })

  test('dominio fallido: tampoco', () => {
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'

    expect(
      resolveSenderAddress({
        email: { status: 'failed', fromAddress: 'hola@tiendax.com' },
      }),
    ).toBe('no-reply@plataforma.com')
  })

  test('sin dominio propio, usa EMAIL_FROM de la plataforma', () => {
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'
    process.env.EMAIL_USER = 'otra@plataforma.com'

    expect(resolveSenderAddress({})).toBe('no-reply@plataforma.com')
  })

  test('sin EMAIL_FROM, cae a EMAIL_USER', () => {
    process.env.EMAIL_USER = 'cuenta@plataforma.com'

    expect(resolveSenderAddress({})).toBe('cuenta@plataforma.com')
  })

  test('verificado pero con dirección inválida: no se arriesga', () => {
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'

    expect(
      resolveSenderAddress({
        email: { status: 'verified', fromAddress: 'esto-no-es-un-mail' },
      }),
    ).toBe('no-reply@plataforma.com')
  })

  test('sin nada configurado no inventa una dirección', () => {
    // SendGrid no tiene sandbox al que caer: sin EMAIL_FROM ni EMAIL_USER no
    // hay remitente seguro — el envío falla explícito río abajo en vez de
    // fingir que salió. Esto solo confirma que resolveSenderAddress no
    // inventa un valor para tapar el problema.
    expect(resolveSenderAddress({})).toBe('')
  })

  test('extractDomain solo acepta direcciones válidas', () => {
    expect(extractDomain('hola@tiendax.com')).toBe('tiendax.com')
    expect(extractDomain('HOLA@TiendaX.com')).toBe('tiendax.com')
    expect(extractDomain('sin-arroba')).toBe('')
    expect(extractDomain('')).toBe('')
  })
})

// =====================================================
// Proveedor de envío intercambiable
// =====================================================
//
// El proveedor dejó de estar clavado a fuego y ahora lo elige EMAIL_PROVIDER.
// Lo que estos bloques fijan es el contrato que hace que cambiarlo sea
// seguro: que cada proveedor reciba el mensaje con la forma que pide, y que
// sus fallas se traduzcan todas al mismo vocabulario — porque de esa
// traducción depende si se reintenta o no.

const guardarEntorno = claves => {
  const previas = Object.fromEntries(claves.map(clave => [clave, process.env[clave]]))

  return () =>
    claves.forEach(clave => {
      if (previas[clave] === undefined) delete process.env[clave]
      else process.env[clave] = previas[clave]
    })
}

/**
 * Todas las credenciales de correo que existen.
 *
 * SE LISTAN ENTERAS PARA PODER BORRARLAS, Y ESO NO ES CELO DE MÁS.
 *
 * Desde que hay cadena de respaldo, un proveedor con credenciales cargadas
 * ENTRA al envío: una prueba que afirma "SendGrid devuelve 429" sobre un
 * entorno donde además hay RESEND_API_KEY está midiendo la cadena y no al
 * proveedor. Hoy .env.development no tiene las de Resend ni las de AWS, así
 * que las pruebas pasan por ausencia y no por diseño — y el día que alguien
 * agregue una, cambian de significado sin que nada falle.
 */
const CREDENCIALES_DE_CORREO = [
  'EMAIL_PROVIDER',
  'SENDGRID_API_KEY',
  'EMAIL_PASS',
  'RESEND_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
]

/** Deja un único proveedor en pie, para poder afirmar algo sobre él solo. */
const soloEsteProveedor = (id, claves) => {
  CREDENCIALES_DE_CORREO.forEach(clave => delete process.env[clave])

  process.env.EMAIL_PROVIDER = id
  Object.entries(claves).forEach(([clave, valor]) => {
    process.env[clave] = valor
  })
}

describe('proveedor de envío · cuál queda activo', () => {
  let restaurar

  beforeEach(() => {
    restaurar = guardarEntorno(['EMAIL_PROVIDER'])
  })

  afterEach(() => restaurar())

  test('sin EMAIL_PROVIDER sigue siendo SendGrid', () => {
    // Mientras dure la mudanza, no configurar nada tiene que dejar todo como
    // estaba: el cambio de proveedor es una decisión explícita, no un efecto
    // de haber desplegado esta versión.
    delete process.env.EMAIL_PROVIDER

    expect(proveedorActivo().nombre).toBe('SendGrid')
  })

  test('EMAIL_PROVIDER elige el driver, sin importar mayúsculas ni espacios', () => {
    process.env.EMAIL_PROVIDER = '  SES  '
    expect(proveedorActivo().nombre).toBe('Amazon SES')

    process.env.EMAIL_PROVIDER = 'resend'
    expect(proveedorActivo().nombre).toBe('Resend')
  })

  test('un proveedor inexistente falla nombrando las opciones', () => {
    // Un typo en una variable de entorno no se ve en ningún diff. Si el
    // mensaje no dice qué valores son válidos, el error aparece recién en el
    // primer correo que no sale.
    process.env.EMAIL_PROVIDER = 'mailchimp'

    expect(() => proveedorActivo()).toThrow(/mailchimp/)
    expect(() => proveedorActivo()).toThrow(/sendgrid, resend, ses/)
  })
})

describe('proveedor de envío · qué se reintenta y qué no', () => {
  // EL BUG QUE CIERRA ESTE BLOQUE
  //
  // La clasificación anterior mandaba todo lo que no fuera 401/403 al cajón
  // de "pedido inválido", que es no-reintentable. O sea que un 429 ("pediste
  // de más, esperá") y un 503 ("estoy caído, volvé") abortaban en el primer
  // intento — los dos únicos casos donde reintentar es exactamente lo que
  // corresponde. El bucle de reintentos existía y no se usaba para aquello
  // que sirve.

  test('lo pasajero se reintenta', () => {
    expect(esReintentable(CODIGOS.LIMITE_DE_TASA)).toBe(true)
    expect(esReintentable(CODIGOS.PROVEEDOR_CAIDO)).toBe(true)
    expect(esReintentable(CODIGOS.TIEMPO_AGOTADO)).toBe(true)
  })

  test('lo que no se arregla solo, no', () => {
    expect(esReintentable(CODIGOS.AUTENTICACION)).toBe(false)
    expect(esReintentable(CODIGOS.PEDIDO_INVALIDO)).toBe(false)
    expect(esReintentable(CODIGOS.SIN_CONFIGURAR)).toBe(false)

    // Un inquilino pausado por reputación en SES no se destraba
    // reintentando: hay que resolver el motivo primero.
    expect(esReintentable(CODIGOS.ENVIO_PAUSADO)).toBe(false)
  })
})

describe('proveedor de envío · forma del pedido y traducción de fallas', () => {
  const CORREO = {
    to: 'compradora@ejemplo.com',
    from: 'Tienda X <no-reply@tiendax.com>',
    subject: 'Asunto',
    text: 'Cuerpo',
  }

  let restaurar
  let fetchOriginal

  beforeEach(() => {
    restaurar = guardarEntorno(CREDENCIALES_DE_CORREO)
    fetchOriginal = global.fetch

    // Un solo proveedor en pie: lo que estas pruebas afirman es cómo traduce
    // SUS fallas, y con un respaldo configurado estarían midiendo la cadena.
    soloEsteProveedor('sendgrid', { SENDGRID_API_KEY: 'clave-de-prueba' })
  })

  afterEach(() => {
    global.fetch = fetchOriginal
    restaurar()
  })

  const responderCon = status => {
    global.fetch = async () => ({
      ok: false,
      status,
      text: async () => 'detalle del proveedor',
      json: async () => ({ message: 'detalle del proveedor' }),
      headers: { get: () => null },
    })
  }

  test('429 se traduce a límite de tasa, que sí se reintenta', async () => {
    responderCon(429)

    await expect(enviarConProveedor(CORREO)).rejects.toMatchObject({
      code: CODIGOS.LIMITE_DE_TASA,
    })
    expect(esReintentable(CODIGOS.LIMITE_DE_TASA)).toBe(true)
  })

  test('503 se traduce a proveedor caído, que sí se reintenta', async () => {
    responderCon(503)

    await expect(enviarConProveedor(CORREO)).rejects.toMatchObject({
      code: CODIGOS.PROVEEDOR_CAIDO,
    })
    expect(esReintentable(CODIGOS.PROVEEDOR_CAIDO)).toBe(true)
  })

  test('401 se traduce a autenticación, que no se reintenta', async () => {
    responderCon(401)

    await expect(enviarConProveedor(CORREO)).rejects.toMatchObject({
      code: CODIGOS.AUTENTICACION,
    })
  })

  test('400 se traduce a pedido inválido, que no se reintenta', async () => {
    responderCon(400)

    await expect(enviarConProveedor(CORREO)).rejects.toMatchObject({
      code: CODIGOS.PEDIDO_INVALIDO,
    })
  })

  test('sin credencial no se sale a la red siquiera', async () => {
    delete process.env.SENDGRID_API_KEY
    delete process.env.EMAIL_PASS

    let huboLlamada = false
    global.fetch = async () => {
      huboLlamada = true
      throw new Error('no debería haberse llamado')
    }

    await expect(enviarConProveedor(CORREO)).rejects.toMatchObject({
      code: CODIGOS.SIN_CONFIGURAR,
    })
    expect(huboLlamada).toBe(false)
  })

  test('los adjuntos fallan en voz alta en vez de desaparecer', async () => {
    // Antes se aceptaban como parámetro y se descartaban en silencio: quien
    // llamaba se quedaba creyendo que el adjunto había salido. Nadie los usa
    // todavía, así que el costo de decirlo es cero y el de callarlo es un
    // bug que sólo aparece cuando alguien confíe en ellos.
    let huboLlamada = false
    global.fetch = async () => {
      huboLlamada = true
      throw new Error('no debería haberse llamado')
    }

    await expect(
      enviarConProveedor({ ...CORREO, attachments: [{ filename: 'factura.pdf' }] }),
    ).rejects.toMatchObject({ code: CODIGOS.ADJUNTOS_NO_SOPORTADOS })
    expect(huboLlamada).toBe(false)
  })

  test('SendGrid recibe el remitente partido en {email, name}', async () => {
    let cuerpo = null

    global.fetch = async (url, opciones) => {
      cuerpo = JSON.parse(opciones.body)

      return {
        ok: true,
        status: 202,
        text: async () => '',
        headers: { get: cabecera => (cabecera === 'x-message-id' ? 'sg-123' : null) },
      }
    }

    const resultado = await enviarConProveedor(CORREO)

    expect(cuerpo.from).toEqual({ email: 'no-reply@tiendax.com', name: 'Tienda X' })
    expect(cuerpo.personalizations).toEqual([{ to: [{ email: 'compradora@ejemplo.com' }] }])
    // `respaldo: false` dice que lo aceptó el proveedor configurado y no un
    // suplente. Viaja siempre, porque quien registre el envío tiene que poder
    // distinguir los dos casos sin adivinar.
    expect(resultado).toEqual({ messageId: 'sg-123', proveedor: 'SendGrid', respaldo: false })
  })

  test('Resend recibe el remitente entero, que es como lo pide', async () => {
    soloEsteProveedor('resend', { RESEND_API_KEY: 'clave-de-prueba' })

    let cuerpo = null

    global.fetch = async (url, opciones) => {
      cuerpo = JSON.parse(opciones.body)

      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'res-456' }),
        headers: { get: () => null },
      }
    }

    const resultado = await enviarConProveedor(CORREO)

    expect(cuerpo.from).toBe('Tienda X <no-reply@tiendax.com>')
    expect(cuerpo.to).toEqual(['compradora@ejemplo.com'])
    expect(resultado).toEqual({ messageId: 'res-456', proveedor: 'Resend', respaldo: false })
  })
})

// =====================================================
// Aislamiento de reputación por comercio
// =====================================================
//
// POR QUÉ ESTE BLOQUE IMPORTA MÁS DE LO QUE PARECE
//
// Es la ÚNICA razón de peso para migrar a SES: sin aislamiento, una tienda
// que importa una lista comprada y rebota el 40% hunde el envío de todas las
// demás. Pero el camino degrada en silencio a propósito —se prefiere mandar
// el correo sin aislar antes que no mandarlo— así que una cuenta a la que le
// falte configuración manda perfecto y no aísla nada.
//
// El día de la migración todo parecería andar mientras lo que se fue a buscar
// no está pasando. Eso es lo que estas pruebas impiden.

describe('aislamiento por comercio · se sabe si está activo de verdad', () => {
  let restaurar

  beforeEach(() => {
    restaurar = guardarEntorno([
      ...CREDENCIALES_DE_CORREO,
      'AWS_ACCOUNT_ID',
      'SES_CONFIGURATION_SET',
    ])
  })

  afterEach(() => restaurar())

  const conSes = () =>
    soloEsteProveedor('ses', {
      AWS_ACCESS_KEY_ID: 'clave',
      AWS_SECRET_ACCESS_KEY: 'secreto',
    })

  test('los proveedores que no lo soportan lo dicen', async () => {
    const { estadoDeAislamiento } = await import('../services/email/emailProviders.js')

    soloEsteProveedor('sendgrid', { SENDGRID_API_KEY: 'clave' })
    expect(estadoDeAislamiento()).toMatchObject({ soportado: false, listo: false })

    soloEsteProveedor('resend', { RESEND_API_KEY: 'clave' })
    expect(estadoDeAislamiento()).toMatchObject({ soportado: false })
  })

  test('con SES pero sin el número de cuenta, NO aísla', async () => {
    // arnDeSes exige 12 dígitos para armar el ARN de la identidad. Sin eso
    // la asociación lanza, conInquilinoAsegurado lo atrapa y manda el correo
    // SIN inquilino: reputación compartida, en silencio.
    const { estadoDeAislamiento } = await import('../services/email/emailProviders.js')

    conSes()
    process.env.SES_CONFIGURATION_SET = 'henko'
    delete process.env.AWS_ACCOUNT_ID

    expect(estadoDeAislamiento()).toMatchObject({
      soportado: true,
      listo: false,
      faltan: ['AWS_ACCOUNT_ID'],
    })
  })

  test('un número de cuenta mal formado cuenta como ausente', async () => {
    // Doce dígitos exactos. Uno de menos da un ARN que AWS rechaza con un
    // "no existe ese recurso" que no señala a la variable.
    const { estadoDeAislamiento } = await import('../services/email/emailProviders.js')

    conSes()
    process.env.SES_CONFIGURATION_SET = 'henko'
    process.env.AWS_ACCOUNT_ID = '12345'

    expect(estadoDeAislamiento().faltan).toContain('AWS_ACCOUNT_ID')
  })

  test('sin conjunto de configuración, el alta del comercio queda a medias', async () => {
    const { estadoDeAislamiento } = await import('../services/email/emailProviders.js')

    conSes()
    process.env.AWS_ACCOUNT_ID = '123456789012'
    delete process.env.SES_CONFIGURATION_SET

    expect(estadoDeAislamiento().faltan).toEqual(['SES_CONFIGURATION_SET'])
  })

  test('la regla del número de cuenta es UNA sola para los tres que la usan', async () => {
    // LA SEPARACIÓN YA COSTÓ UNA VEZ.
    //
    // El runtime exigía doce dígitos y el preflight sólo miraba que la
    // variable no estuviera vacía, así que un alias de cuenta pasaba el
    // chequeo previo al deploy, fallaba al armar el ARN, y el envío degradaba
    // a reputación compartida sin avisar: el chequeo declaraba sana
    // justamente la migración que no iba a aislar nada.
    //
    // Ahora la regla vive en emailShared —el único módulo sin dependencias
    // que los tres pueden importar— y la usan arnDeSes, estadoDeAislamiento
    // y checkEnv.
    const { isValidAwsAccountId } = await import('../services/email/emailShared.js')

    expect(isValidAwsAccountId('123456789012')).toBe(true)
    expect(isValidAwsAccountId(' 123456789012 ')).toBe(true)

    // Un alias de cuenta: lo que un humano escribe cuando no sabe que pide
    // el número.
    expect(isValidAwsAccountId('mi-cuenta-aws')).toBe(false)
    // Once dígitos: el error que no se ve a simple vista.
    expect(isValidAwsAccountId('12345678901')).toBe(false)
    expect(isValidAwsAccountId('1234567890123')).toBe(false)
    expect(isValidAwsAccountId('')).toBe(false)
    expect(isValidAwsAccountId(undefined)).toBe(false)
  })

  test('con todo cargado, está listo', async () => {
    const { estadoDeAislamiento } = await import('../services/email/emailProviders.js')

    conSes()
    process.env.AWS_ACCOUNT_ID = '123456789012'
    process.env.SES_CONFIGURATION_SET = 'henko'

    expect(estadoDeAislamiento()).toMatchObject({
      proveedor: 'Amazon SES',
      soportado: true,
      listo: true,
      faltan: [],
    })
  })
})

// =====================================================
// Cadena de respaldo entre proveedores
// =====================================================
//
// EL INCIDENTE QUE CIERRA ESTE BLOQUE, CON FECHA Y HORA
//
// El 13/10/2026 a las 02:07 UTC SendGrid empezó a contestar
// `401 {"message":"Maximum credits exceeded"}` a todo envío: se venció el
// trial. El sistema tenía los tres drivers escritos y probados, y usaba UNO.
// Una factura impaga dejó sin correo a TODAS las tiendas a la vez, y como el
// 401 se clasifica como falla definitiva, esos correos no quedaron ni en cola.

describe('proveedor de envío · cadena de respaldo', () => {
  const CORREO = {
    to: 'compradora@ejemplo.com',
    from: 'Tienda X <no-reply@tiendax.com>',
    subject: 'Asunto',
    text: 'Cuerpo',
  }

  let restaurar
  let fetchOriginal

  beforeEach(() => {
    restaurar = guardarEntorno(CREDENCIALES_DE_CORREO)
    fetchOriginal = global.fetch
  })

  afterEach(() => {
    global.fetch = fetchOriginal
    restaurar()
  })

  /** SendGrid principal y Resend cargado detrás: la configuración del arreglo. */
  const conRespaldoDeResend = () => {
    soloEsteProveedor('sendgrid', {
      SENDGRID_API_KEY: 'clave-de-prueba',
      RESEND_API_KEY: 'clave-de-respaldo',
    })
  }

  /**
   * Un `fetch` que contesta distinto según a quién le hablen.
   *
   * Se discrimina por URL y no por orden de llamada: afirmar "la segunda
   * llamada" daría por buena una cadena que llame dos veces al mismo.
   */
  const responder = ({ sendgrid, resend }) => {
    const llamadas = []

    global.fetch = async url => {
      const destino = String(url).includes('sendgrid') ? 'sendgrid' : 'resend'
      llamadas.push(destino)

      return destino === 'sendgrid' ? sendgrid() : resend()
    }

    return llamadas
  }

  const rechazar = status => () => ({
    ok: false,
    status,
    text: async () => 'detalle del proveedor',
    json: async () => ({ message: 'detalle del proveedor' }),
    headers: { get: () => null },
  })

  const aceptarComoResend = () => ({
    ok: true,
    status: 200,
    json: async () => ({ id: 'res-ok' }),
    headers: { get: () => null },
  })

  test('el 401 de SendGrid sin créditos sale por Resend', async () => {
    // EL CASO EXACTO DEL 13/10. Antes de esto, acá se terminaba el correo.
    conRespaldoDeResend()
    const llamadas = responder({ sendgrid: rechazar(401), resend: aceptarComoResend })

    const resultado = await enviarConProveedor(CORREO)

    expect(resultado).toEqual({ messageId: 'res-ok', proveedor: 'Resend', respaldo: true })
    expect(llamadas).toEqual(['sendgrid', 'resend'])
  })

  test('mientras el principal ande, el respaldo ni se toca', async () => {
    // Un respaldo que se usa cuando no hace falta reparte el envío entre dos
    // reputaciones y vuelve inútil el webhook de eventos del principal.
    conRespaldoDeResend()
    const llamadas = responder({
      sendgrid: () => ({
        ok: true,
        status: 202,
        text: async () => '',
        headers: { get: cabecera => (cabecera === 'x-message-id' ? 'sg-ok' : null) },
      }),
      resend: aceptarComoResend,
    })

    const resultado = await enviarConProveedor(CORREO)

    expect(resultado.proveedor).toBe('SendGrid')
    expect(resultado.respaldo).toBe(false)
    expect(llamadas).toEqual(['sendgrid'])
  })

  test('un pedido inválido no se pasea por la cadena', async () => {
    // Una dirección mal formada la rechaza cualquiera igual: recorrer los
    // tres son tres fallas idénticas y tres veces la demora adentro de una
    // petición que alguien está esperando. Es la diferencia entre "¿reintento
    // con el mismo?" y "¿pruebo con otro?", que no se contestan igual.
    conRespaldoDeResend()
    const llamadas = responder({ sendgrid: rechazar(400), resend: aceptarComoResend })

    await expect(enviarConProveedor(CORREO)).rejects.toMatchObject({
      code: CODIGOS.PEDIDO_INVALIDO,
    })
    expect(llamadas).toEqual(['sendgrid'])
  })

  test('sin credenciales, un proveedor no entra en la cadena', async () => {
    // No alcanza con que el driver exista: llamar a un proveedor sin API key
    // es una llamada perdida y un error de más en el log que no dice nada.
    soloEsteProveedor('sendgrid', { SENDGRID_API_KEY: 'clave-de-prueba' })
    const llamadas = responder({ sendgrid: rechazar(401), resend: aceptarComoResend })

    await expect(enviarConProveedor(CORREO)).rejects.toMatchObject({
      code: CODIGOS.AUTENTICACION,
    })
    expect(llamadas).toEqual(['sendgrid'])
  })

  test('el principal sin configurar no frena el correo, pero queda en el log', async () => {
    // El activo va SIEMPRE primero aunque no tenga credenciales: falla al
    // instante sin tocar la red, su problema queda primero en el registro
    // —que es donde hay que verlo— y el correo sale igual por el otro.
    soloEsteProveedor('sendgrid', { RESEND_API_KEY: 'clave-de-respaldo' })
    const llamadas = responder({ sendgrid: rechazar(401), resend: aceptarComoResend })

    const resultado = await enviarConProveedor(CORREO)

    expect(resultado).toEqual({ messageId: 'res-ok', proveedor: 'Resend', respaldo: true })
    // Sin API key no se llama a SendGrid: se descarta antes de la red.
    expect(llamadas).toEqual(['resend'])
  })

  test('si fallan todos, el error nombra a cada uno', async () => {
    conRespaldoDeResend()
    responder({ sendgrid: rechazar(401), resend: rechazar(403) })

    await expect(enviarConProveedor(CORREO)).rejects.toMatchObject({
      code: CODIGOS.AUTENTICACION,
      cadena: [
        expect.objectContaining({ proveedor: 'SendGrid', code: CODIGOS.AUTENTICACION }),
        expect.objectContaining({ proveedor: 'Resend', code: CODIGOS.AUTENTICACION }),
      ],
    })
  })

  test('si alguno falló por algo pasajero, la cadena se puede reintentar', async () => {
    // EL CÓDIGO DEL ERROR DECIDE SI RÍO ARRIBA SE VUELVE A INTENTAR.
    //
    // Devolver el del principal —401, definitivo— haría que el bucle se
    // rindiera aunque el respaldo haya fallado por un 503 que se destraba
    // solo en un segundo. Volver a recorrer la cadena cuesta nada: el paso
    // por el que ya falló definitivamente falla al instante.
    conRespaldoDeResend()
    responder({ sendgrid: rechazar(401), resend: rechazar(503) })

    const error = await enviarConProveedor(CORREO).catch(fallo => fallo)

    expect(error.code).toBe(CODIGOS.PROVEEDOR_CAIDO)
    expect(esReintentable(error.code)).toBe(true)
    // Y el mensaje trae a los dos: con uno solo, quien lea el log va a ir a
    // arreglar un proveedor sin enterarse de que el otro también está mal.
    expect(error.message).toMatch(/SendGrid/)
    expect(error.message).toMatch(/Resend/)
  })

  test('un error sin clasificar no activa el respaldo', async () => {
    // NO ES CELO: ES NO DUPLICARLE EL CORREO A NADIE.
    //
    // Todo error que nace en el módulo lleva un código de CODIGOS. Uno sin
    // código es algo que nadie previó —un TypeError leyendo el id de una
    // respuesta que YA FUE ACEPTADA, por ejemplo— y ahí no se sabe si el
    // mensaje salió. Mandarlo por otro sería mandarlo dos veces.
    // Se rompe DESPUÉS del `ok: true`, que es donde está el peligro: una
    // falla de red la clasifica `pedir` como proveedor caído y esa sí cruza.
    // Lo que no puede cruzar es un fallo posterior a que el mensaje ya fue
    // aceptado.
    conRespaldoDeResend()
    const llamadas = responder({
      sendgrid: () => ({
        ok: true,
        status: 202,
        text: async () => '',
        headers: {
          get: () => {
            throw new TypeError('algo que nadie previó')
          },
        },
      }),
      resend: aceptarComoResend,
    })

    await expect(enviarConProveedor(CORREO)).rejects.toThrow(/nadie previó/)
    expect(llamadas).toEqual(['sendgrid'])
  })

  test('la cadena se arma en cada envío, no una vez al arranque', async () => {
    // Las credenciales son variables de entorno: un redeploy que agrega una
    // tiene que ampliar la cadena sin que nadie reinicie nada.
    soloEsteProveedor('sendgrid', { SENDGRID_API_KEY: 'clave-de-prueba' })
    expect(cadenaDeEnvio().map(proveedor => proveedor.nombre)).toEqual(['SendGrid'])

    process.env.RESEND_API_KEY = 'clave-de-respaldo'
    expect(cadenaDeEnvio().map(proveedor => proveedor.nombre)).toEqual(['SendGrid', 'Resend'])
  })
})

// =====================================================
// Dominio propio del comercio, al cambiar de proveedor
// =====================================================

describe('remitente · un dominio verificado vale sólo para quien lo verificó', () => {
  // LO QUE ESTE BLOQUE EVITA
  //
  // Los registros DKIM que publica un comercio autorizan a UN servicio a
  // firmar en su nombre, no a cualquiera. Cuando la plataforma cambia de
  // proveedor, ese dominio deja de estar autorizado hasta volver a
  // verificarlo — pero el estado guardado en la base sigue diciendo
  // 'verified', porque nadie lo tocó.
  //
  // Sin este chequeo, el día de la mudanza todos los comercios con dominio
  // propio seguirían saliendo con su identidad, el nuevo proveedor firmaría
  // con una clave que ese dominio no autoriza, y cada correo rebotaría o
  // caería en spam — mostrando "verificado" en el panel todo el tiempo.

  let restaurar

  beforeEach(() => {
    restaurar = guardarEntorno(['EMAIL_PROVIDER', 'EMAIL_FROM'])
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'
  })

  afterEach(() => restaurar())

  const DOMINIO_PROPIO = {
    email: { status: 'verified', fromAddress: 'hola@tiendax.com', provider: 'sendgrid' },
  }

  test('con el mismo proveedor, sale desde el comercio', () => {
    process.env.EMAIL_PROVIDER = 'sendgrid'

    expect(resolveSenderAddress(DOMINIO_PROPIO)).toBe('hola@tiendax.com')
  })

  test('con otro proveedor, vuelve a salir por la plataforma', () => {
    process.env.EMAIL_PROVIDER = 'ses'

    expect(resolveSenderAddress(DOMINIO_PROPIO)).toBe('no-reply@plataforma.com')
  })

  test('un registro sin proveedor cuenta como de SendGrid', () => {
    // Son los que se guardaron antes de que hubiera más de uno. Tratarlos
    // como "de proveedor desconocido" dejaría sin dominio propio a comercios
    // que hoy lo tienen funcionando.
    process.env.EMAIL_PROVIDER = 'sendgrid'

    expect(
      resolveSenderAddress({ email: { status: 'verified', fromAddress: 'hola@tiendax.com' } }),
    ).toBe('hola@tiendax.com')
  })
})

describe('dominios · no todos los proveedores los administran', () => {
  let restaurar

  beforeEach(() => {
    restaurar = guardarEntorno(['EMAIL_PROVIDER'])
  })

  afterEach(() => restaurar())

  test('Resend lo dice explícitamente', () => {
    // Resend está como puente mientras SES sale del sandbox. Dar de alta el
    // dominio de un comercio ahí sería hacerle publicar registros que habría
    // que reemplazar en días: mejor que el panel diga que no se puede.
    process.env.EMAIL_PROVIDER = 'resend'

    expect(dominiosDelProveedor().soportado).toBe(false)
  })

  test('SendGrid y SES sí', () => {
    process.env.EMAIL_PROVIDER = 'sendgrid'
    expect(dominiosDelProveedor().soportado).toBe(true)

    process.env.EMAIL_PROVIDER = 'ses'
    expect(dominiosDelProveedor().soportado).toBe(true)
  })
})

describe('dominios · alta en SES', () => {
  let restaurar

  beforeEach(() => {
    restaurar = guardarEntorno([
      'EMAIL_PROVIDER',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_ACCOUNT_ID',
      'AWS_REGION',
      'SES_CONFIGURATION_SET',
    ])

    process.env.EMAIL_PROVIDER = 'ses'
    process.env.AWS_ACCESS_KEY_ID = 'clave-de-prueba'
    process.env.AWS_SECRET_ACCESS_KEY = 'secreto-de-prueba'
    process.env.AWS_ACCOUNT_ID = '123456789012'
    process.env.AWS_REGION = 'us-east-1'
    process.env.SES_CONFIGURATION_SET = 'henko'

    comandosSes.length = 0
    Object.keys(respuestasSes).forEach(clave => delete respuestasSes[clave])

    respuestasSes.CreateEmailIdentity = () => ({
      VerifiedForSendingStatus: false,
      DkimAttributes: { Status: 'PENDING', Tokens: ['aaa', 'bbb', 'ccc'] },
    })
  })

  afterEach(() => restaurar())

  test('devuelve los tres CNAME de Easy DKIM y ninguno toca el MX', async () => {
    const alta = await dominiosDelProveedor().alta('tiendax.com', { inquilino: 'comercio-1' })

    expect(alta.status).toBe('pending')
    expect(alta.dns).toHaveLength(3)

    expect(alta.dns.map(r => r.type)).toEqual(['CNAME', 'CNAME', 'CNAME'])
    expect(alta.dns[0]).toMatchObject({
      name: 'aaa._domainkey.tiendax.com',
      value: 'aaa.dkim.amazonses.com',
    })

    // Que no haya MX no es un detalle: la variante con MX le robaría al
    // comercio su correo ENTRANTE.
    expect(alta.dns.some(r => r.type === 'MX')).toBe(false)
  })

  test('crea el inquilino con lista de supresión propia', async () => {
    await dominiosDelProveedor().alta('tiendax.com', { inquilino: 'comercio-1' })

    const inquilino = comandosSes.find(c => c.tipo === 'CreateTenant')

    expect(inquilino.input.TenantName).toBe('comercio-1')

    // Con la lista de la cuenta —el valor por omisión— un comprador que
    // marca spam a UNA tienda queda bloqueado para TODAS.
    expect(inquilino.input.SuppressionAttributes).toEqual({
      SuppressionScope: 'TENANT',
      SuppressedReasons: ['BOUNCE', 'COMPLAINT'],
    })
  })

  test('asocia al inquilino la identidad y el conjunto de configuración', async () => {
    await dominiosDelProveedor().alta('tiendax.com', { inquilino: 'comercio-1' })

    const asociados = comandosSes
      .filter(c => c.tipo === 'CreateTenantResourceAssociation')
      .map(c => c.input.ResourceArn)

    // SES exige las dos: sin el conjunto de configuración el alta queda a
    // medias y el primer envío falla con un error que no menciona esto.
    expect(asociados).toEqual([
      'arn:aws:ses:us-east-1:123456789012:identity/tiendax.com',
      'arn:aws:ses:us-east-1:123456789012:configuration-set/henko',
    ])
  })

  test('sin inquilino no se crea ninguno, pero la identidad sí', async () => {
    await dominiosDelProveedor().alta('tiendax.com')

    expect(comandosSes.map(c => c.tipo)).toEqual(['CreateEmailIdentity'])
  })

  test('un AWS_ACCOUNT_ID que no es una cuenta se dice por su nombre', async () => {
    // El ARN se arma a mano, así que una cuenta mal cargada se manifestaría
    // como "no existe ese recurso" — un error que no señala a la variable.
    process.env.AWS_ACCOUNT_ID = 'mi-cuenta'

    await expect(
      dominiosDelProveedor().alta('tiendax.com', { inquilino: 'comercio-1' }),
    ).rejects.toThrow(/AWS_ACCOUNT_ID/)
  })

  test('DKIM en SUCCESS queda verificado; en FAILED, fallido', async () => {
    // SES sí tiene un estado terminal, a diferencia de SendGrid. Informar
    // FAILED como "pendiente" dejaría al comercio esperando para siempre.
    respuestasSes.GetEmailIdentity = () => ({
      VerifiedForSendingStatus: true,
      DkimAttributes: { Status: 'SUCCESS', Tokens: ['aaa'] },
    })

    const verificado = await dominiosDelProveedor().estado({ dominio: 'tiendax.com' })
    expect(verificado.status).toBe('verified')

    respuestasSes.GetEmailIdentity = () => ({
      VerifiedForSendingStatus: false,
      DkimAttributes: { Status: 'FAILED', Tokens: ['aaa'] },
    })

    const fallido = await dominiosDelProveedor().estado({ dominio: 'tiendax.com' })
    expect(fallido.status).toBe('failed')
  })
})

describe('SES · el inquilino viaja con cada correo', () => {
  // LO QUE ESTE BLOQUE EVITA
  //
  // El inquilino es lo único que hace que la reputación se mida por comercio.
  // Si el envío no lo lleva, el alta del inquilino existe pero no sirve para
  // nada: todo sale con la reputación de la cuenta, que es exactamente lo que
  // se quiso evitar — y no hay ningún error que lo delate.
  //
  // Por eso se deriva del comercio y no se le pide a cada punto de envío que
  // se acuerde de pasarlo: hay una docena, y el que se olvidara volvería a la
  // reputación compartida en silencio.

  let restaurar

  // Cada prueba usa su propio id: el cache de inquilinos vive a nivel modulo
  // y sobrevive entre pruebas, asi que reusar uno las acoplaria.
  const conDominioPropio = id => ({
    _id: id,
    name: 'Tienda X',
    email: { status: 'verified', provider: 'ses', fromAddress: `hola@${id}.com` },
  })

  beforeEach(() => {
    restaurar = guardarEntorno([
      'EMAIL_PROVIDER',
      'EMAIL_FROM',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_ACCOUNT_ID',
      'AWS_REGION',
    ])

    process.env.EMAIL_PROVIDER = 'ses'
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'
    process.env.AWS_ACCESS_KEY_ID = 'clave-de-prueba'
    process.env.AWS_SECRET_ACCESS_KEY = 'secreto-de-prueba'
    process.env.AWS_ACCOUNT_ID = '123456789012'
    process.env.AWS_REGION = 'us-east-1'

    comandosSes.length = 0
    Object.keys(respuestasSes).forEach(clave => delete respuestasSes[clave])

    respuestasSes.SendEmail = () => ({ MessageId: 'ses-1' })
  })

  afterEach(() => restaurar())

  const enviar = async extra => {
    await sendEmail({ to: 'compradora@ejemplo.com', subject: 'Asunto', text: 'Cuerpo', ...extra })

    return comandosSes.find(c => c.tipo === 'SendEmail')?.input
  }

  test('con dominio propio verificado, el envío lleva el inquilino', async () => {
    const envio = await enviar({ tenantConfig: conDominioPropio('tienda-propia') })

    expect(envio.TenantName).toBe('tienda-propia')
    expect(envio.FromEmailAddress).toContain('hola@tienda-propia.com')
  })

  test('saliendo por la plataforma TAMBIÉN lleva inquilino', async () => {
    // Éste es el caso que importa, y el que antes quedaba afuera.
    //
    // La mayoría de los comercios nunca configura DNS: salen por la identidad
    // de la plataforma. Si el inquilino sólo acompañara a los que tienen
    // dominio propio, todos los demás compartirían una sola reputación — y la
    // tienda que importa una lista comprada se llevaría puesto el envío de
    // todas las otras.
    const envio = await enviar({
      tenantConfig: {
        _id: 'tienda-compartida',
        email: { status: 'pending', provider: 'ses', fromAddress: 'hola@tiendax.com' },
      },
    })

    expect(envio.TenantName).toBe('tienda-compartida')
    expect(envio.FromEmailAddress).toContain('no-reply@plataforma.com')
  })

  test('el inquilino queda asociado a la identidad que de verdad se usa', async () => {
    // SES valida que el inquilino tenga permiso sobre la identidad del envío.
    // Saliendo por la plataforma, la identidad a asociar es la de la
    // plataforma, no la del comercio.
    await enviar({
      tenantConfig: {
        _id: 'tienda-asociacion',
        email: { status: 'pending', provider: 'ses', fromAddress: 'hola@tiendax.com' },
      },
    })

    const asociadas = comandosSes
      .filter(c => c.tipo === 'CreateTenantResourceAssociation')
      .map(c => c.input.ResourceArn)

    expect(asociadas.some(a => a.endsWith('identity/plataforma.com'))).toBe(true)
  })

  test('sin comercio no hay inquilino', async () => {
    // Un aviso de la plataforma a sí misma no pertenece a ninguna tienda.
    const envio = await enviar({ tenantConfig: {} })

    expect(envio.TenantName).toBeUndefined()
    expect(comandosSes.some(c => c.tipo === 'CreateTenant')).toBe(false)
  })

  test('el segundo correo del mismo comercio no vuelve a pedirle nada a AWS', async () => {
    // Asegurar el inquilino son tres llamadas. Repetirlas en cada correo
    // sería triplicar el costo y la latencia de todo el sistema de email.
    const comercio = conDominioPropio('tienda-cacheada')

    await enviar({ tenantConfig: comercio })
    const primeraVuelta = comandosSes.filter(c => c.tipo !== 'SendEmail').length

    comandosSes.length = 0
    await enviar({ tenantConfig: comercio })
    const segundaVuelta = comandosSes.filter(c => c.tipo !== 'SendEmail').length

    expect(primeraVuelta).toBeGreaterThan(0)
    expect(segundaVuelta).toBe(0)
  })

  test('si no se puede asegurar el inquilino, el correo sale igual', async () => {
    // LA DECISIÓN QUE FIJA ESTA PRUEBA
    //
    // El aislamiento de reputación importa, pero no más que el correo. Quien
    // espera el enlace para recuperar su contraseña no gana nada con que no
    // le llegue porque AWS rechazó una asociación.
    //
    // Y mandar el inquilino igual sería peor: SES rechazaría el envío entero
    // por usar una identidad que ese inquilino no tiene asociada.
    respuestasSes.CreateTenant = () => {
      const error = new Error('sin permisos')
      error.name = 'AccessDeniedException'
      throw error
    }

    const envio = await enviar({
      tenantConfig: { _id: 'comercio-sin-permiso', email: {} },
    })

    expect(envio).toBeDefined()
    expect(envio.TenantName).toBeUndefined()
  })
})

describe('aviso de cambio de cuota', () => {
  // Es el correo que recibe un comercio cuando el dueño de la plataforma le
  // aplica el precio nuevo: tiene que decir cuánto paga, desde cuándo, y que
  // puede irse antes. Se lee lo que sale por SES, no la plantilla suelta.
  let restaurar

  beforeEach(() => {
    restaurar = guardarEntorno([
      'EMAIL_PROVIDER',
      'EMAIL_FROM',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_ACCOUNT_ID',
      'AWS_REGION',
    ])

    process.env.EMAIL_PROVIDER = 'ses'
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'
    process.env.AWS_ACCESS_KEY_ID = 'clave-de-prueba'
    process.env.AWS_SECRET_ACCESS_KEY = 'secreto-de-prueba'
    process.env.AWS_ACCOUNT_ID = '123456789012'
    process.env.AWS_REGION = 'us-east-1'

    comandosSes.length = 0
    Object.keys(respuestasSes).forEach(clave => delete respuestasSes[clave])
    respuestasSes.SendEmail = () => ({ MessageId: 'ses-1' })
  })

  afterEach(() => restaurar())

  const avisar = async data => {
    await sendTemplateEmail({
      to: 'duenio@comercio.com',
      template: 'subscription-price-changed',
      data,
    })

    const simple = comandosSes.find(c => c.tipo === 'SendEmail')?.input?.Content?.Simple

    return { asunto: simple?.Subject?.Data, texto: simple?.Body?.Text?.Data }
  }

  test('dice la cuota nueva, la anterior, desde cuándo y adónde ir', async () => {
    const { asunto, texto } = await avisar({
      tenantName: 'Tienda X',
      plan: 'starter',
      previousAmountArs: 15000,
      newAmountArs: 20000,
      nextPaymentDate: new Date('2027-01-05T15:00:00Z'),
      actionUrl: 'https://panel-plataforma.com/admin/mi-suscripcion',
    })

    expect(asunto).toMatch(/^Cambia la cuota de tu plan /)
    expect(texto).toMatch(/Tienda X pasa a \$\s?20\.000,00 por mes/)
    expect(texto).toMatch(/Cuota anterior: \$\s?15\.000,00/)
    expect(texto).toMatch(/Próximo cobro: 05\/01\/2027/)
    expect(texto).toContain('el 05/01/2027; lo que ya pagaste no cambia')
    expect(texto).toContain('podés cancelar')
    expect(texto).toContain('https://panel-plataforma.com/admin/mi-suscripcion')
  })

  test('un aumento avisa desde cuándo se paga, los créditos nuevos y que se puede cancelar', async () => {
    const { asunto, texto } = await avisar({
      tenantName: 'Tienda X',
      plan: 'starter',
      previousAmountArs: 50000,
      newAmountArs: 60000,
      effectiveDate: new Date('2027-01-25T15:00:00Z'),
      newCredits: 3600,
      actionUrl: 'https://panel-plataforma.com/admin/mi-suscripcion',
    })

    expect(asunto).toMatch(/^Aviso: aumenta tu plan /)
    expect(texto).toMatch(
      /Desde el 25\/01\/2027, la cuota de la suscripción de Tienda X pasa a \$\s?60\.000,00 por mes\. Hasta esa fecha no cambia nada\./,
    )
    expect(texto).toContain('tu plan pasa a incluir 3.600 créditos de IA por mes')
    expect(texto).toContain('podés cancelar sin costo antes de esa fecha')
    expect(texto).toMatch(/La pagás desde: 25\/01\/2027/)
    expect(texto).not.toContain('próximo cobro')
  })

  test('sin fecha del próximo cobro no inventa una de 1969', async () => {
    const { texto } = await avisar({
      plan: 'starter',
      previousAmountArs: null,
      newAmountArs: 20000,
      nextPaymentDate: null,
    })

    expect(texto).not.toMatch(/1969|1970/)
    expect(texto).not.toContain('Próximo cobro:')
    expect(texto).not.toContain('Cuota anterior:')
    expect(texto).toContain('Rige desde el próximo cobro; lo que ya pagaste no cambia')
  })
})

// CUÁNTO CORREO SALE POR COMERCIO
//
// Cada correo a nombre de un comercio lo paga Henkart y se cuenta por mes. El de
// marketing tiene tope; el de las compras sale siempre, aunque el tope esté usado.
describe('correo por comercio · se cuenta y solo el marketing tiene tope', () => {
  let mongod
  let restaurar

  const COMERCIO = new mongoose.Types.ObjectId()
  const tenantConfig = { _id: COMERCIO, name: 'Tienda X' }

  const marketing = extra =>
    sendEmail({
      to: 'ana@ejemplo.com',
      subject: 'Volvé',
      text: 'Hay novedades',
      tenantConfig,
      category: 'marketing',
      maxRetries: 1,
      ...extra,
    })

  const transaccional = () =>
    sendEmail({ to: 'ana@ejemplo.com', subject: 'Tu compra', text: 'Gracias', tenantConfig })

  const contador = () =>
    AiUsage.findOne({ tenantId: COMERCIO, period: getCurrentPeriod() })
      .setOptions({ tenantId: COMERCIO })
      .lean()

  const enviados = () => comandosSes.filter(c => c.tipo === 'SendEmail').length

  beforeAll(async () => {
    mongod = await crearMongoEnMemoria()
    await mongoose.connect(mongod.getUri())
    // El tope se apoya en el índice único (tenantId, period): sin él construido,
    // el upsert de un mes lleno crearía otra fila en vez de chocar.
    await AiUsage.init()
  }, 180000)

  afterAll(async () => {
    await mongoose.disconnect()
    await mongod.stop()
  })

  beforeEach(async () => {
    restaurar = guardarEntorno([
      'EMAIL_PROVIDER',
      'EMAIL_FROM',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_ACCOUNT_ID',
      'AWS_REGION',
      'MARKETING_EMAIL_MONTHLY_CAP',
    ])

    process.env.EMAIL_PROVIDER = 'ses'
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'
    process.env.AWS_ACCESS_KEY_ID = 'clave-de-prueba'
    process.env.AWS_SECRET_ACCESS_KEY = 'secreto-de-prueba'
    process.env.AWS_ACCOUNT_ID = '123456789012'
    process.env.AWS_REGION = 'us-east-1'
    process.env.MARKETING_EMAIL_MONTHLY_CAP = '1'

    comandosSes.length = 0
    Object.keys(respuestasSes).forEach(clave => delete respuestasSes[clave])
    respuestasSes.SendEmail = () => ({ MessageId: 'ses-1' })

    await AiUsage.collection.deleteMany({})
  })

  afterEach(() => restaurar())

  test('con el tope usado, el marketing no sale y el de una compra sí', async () => {
    expect((await marketing()).success).toBe(true)

    const rechazado = await marketing()
    expect(rechazado.success).toBe(false)
    expect(rechazado.error).toBe(MARKETING_EMAIL_CAP_REACHED)
    expect(rechazado.details).toMatch(/los correos de las compras siguen saliendo/)

    expect((await transaccional()).success).toBe(true)

    expect(enviados()).toBe(2)
    const fila = await contador()
    expect(fila.emailSends).toBe(2)
    expect(fila.marketingEmailSends).toBe(1)
    expect(await isMarketingEmailCapReached(tenantConfig)).toBe(true)
  })

  test('dos envíos a la vez no pasan el tope', async () => {
    const resultados = await Promise.all([marketing(), marketing(), marketing()])

    expect(resultados.filter(r => r.success)).toHaveLength(1)
    expect(enviados()).toBe(1)
    expect((await contador()).marketingEmailSends).toBe(1)
  })

  test('si el envío falla, el lugar se devuelve y no se cuenta como enviado', async () => {
    respuestasSes.SendEmail = () => {
      throw Object.assign(new Error('rechazado'), { name: 'MessageRejected' })
    }

    expect((await marketing()).success).toBe(false)

    const fila = await contador()
    expect(fila.marketingEmailSends).toBe(0)
    expect(fila.emailSends || 0).toBe(0)
    expect(await isMarketingEmailCapReached(tenantConfig)).toBe(false)
  })

  test('una fila de IA anterior al contador cuenta desde cero', async () => {
    await AiUsage.collection.insertOne({ tenantId: COMERCIO, period: getCurrentPeriod() })

    expect((await marketing()).success).toBe(true)
    expect((await contador()).marketingEmailSends).toBe(1)
  })

  test('en cero, el marketing queda apagado', async () => {
    process.env.MARKETING_EMAIL_MONTHLY_CAP = '0'

    const rechazado = await marketing()

    expect(rechazado.error).toBe(MARKETING_EMAIL_CAP_REACHED)
    expect(rechazado.details).toMatch(/no está habilitado/)
    expect(enviados()).toBe(0)
  })
})

// EL CUPO DIARIO DEL PROVEEDOR
//
// El proveedor corta todo por igual al llegar a su tope del día. El marketing puede usar
// solo una parte (70% por defecto) y el resto queda para las compras y las cuentas.
describe('cupo diario de correo · el final se guarda para las compras y las cuentas', () => {
  let mongod
  let restaurar

  const COMERCIO = new mongoose.Types.ObjectId()
  const tenantConfig = { _id: COMERCIO, name: 'Tienda X' }
  const hoy = () => new Date().toISOString().slice(0, 10)

  const marketing = () =>
    sendEmail({
      to: 'ana@ejemplo.com',
      subject: 'Volvé',
      text: 'Hay novedades',
      tenantConfig,
      category: 'marketing',
      maxRetries: 1,
    })

  const transaccional = () =>
    sendEmail({
      to: 'ana@ejemplo.com',
      subject: 'Tu compra',
      text: 'Gracias',
      tenantConfig,
      maxRetries: 1,
    })

  const enviadosHoy = async () => {
    const fila = await AiPlatformUsage.collection.findOne({ period: hoy().slice(0, 7) })
    return fila?.emailSendsByDay?.[hoy()] || 0
  }

  const yaSalieron = cantidad =>
    AiPlatformUsage.collection.insertOne({
      period: hoy().slice(0, 7),
      emailSendsByDay: { [hoy()]: cantidad },
    })

  const enviados = () => comandosSes.filter(c => c.tipo === 'SendEmail').length

  beforeAll(async () => {
    mongod = await crearMongoEnMemoria()
    await mongoose.connect(mongod.getUri())
    await AiUsage.init()
    await AiPlatformUsage.init()
  }, 180000)

  afterAll(async () => {
    await mongoose.disconnect()
    await mongod.stop()
  })

  beforeEach(async () => {
    restaurar = guardarEntorno([
      'EMAIL_PROVIDER',
      'EMAIL_FROM',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_ACCOUNT_ID',
      'AWS_REGION',
      'MARKETING_EMAIL_MONTHLY_CAP',
      'EMAIL_DAILY_LIMIT',
      'EMAIL_MARKETING_DAILY_SHARE',
    ])

    process.env.EMAIL_PROVIDER = 'ses'
    process.env.EMAIL_FROM = 'no-reply@plataforma.com'
    process.env.AWS_ACCESS_KEY_ID = 'clave-de-prueba'
    process.env.AWS_SECRET_ACCESS_KEY = 'secreto-de-prueba'
    process.env.AWS_ACCOUNT_ID = '123456789012'
    process.env.AWS_REGION = 'us-east-1'
    process.env.MARKETING_EMAIL_MONTHLY_CAP = '1000'
    process.env.EMAIL_DAILY_LIMIT = '10'
    delete process.env.EMAIL_MARKETING_DAILY_SHARE

    comandosSes.length = 0
    Object.keys(respuestasSes).forEach(clave => delete respuestasSes[clave])
    respuestasSes.SendEmail = () => ({ MessageId: 'ses-1' })

    await AiUsage.collection.deleteMany({})
    await AiPlatformUsage.collection.deleteMany({})
  })

  afterEach(() => restaurar())

  test('cada correo que sale se cuenta en el día, sea del tipo que sea', async () => {
    expect((await marketing()).success).toBe(true)
    expect((await transaccional()).success).toBe(true)

    expect(await enviadosHoy()).toBe(2)
  })

  test('con el 70% del día usado, el marketing espera y los demás siguen saliendo', async () => {
    await yaSalieron(7)

    expect(await isMarketingEmailHeldToday()).toBe(true)
    const enEspera = await marketing()
    expect(enEspera).toMatchObject({
      success: false,
      code: EMAIL_DAILY_QUOTA_RESERVED,
      statusCode: 429,
    })
    expect(enEspera.details).toMatch(/sale a partir de mañana/)
    expect(enviados()).toBe(0)

    expect((await transaccional()).success).toBe(true)
    expect(enviados()).toBe(1)
    expect(await enviadosHoy()).toBe(8)
  })

  test('un marketing en espera no le gasta al comercio un lugar del mes', async () => {
    await yaSalieron(7)
    await marketing()

    const fila = await AiUsage.findOne({ tenantId: COMERCIO, period: getCurrentPeriod() })
      .setOptions({ tenantId: COMERCIO })
      .lean()
    expect(fila?.marketingEmailSends || 0).toBe(0)
  })

  test('por debajo de su parte, el marketing sale', async () => {
    await yaSalieron(6)

    expect(await isMarketingEmailHeldToday()).toBe(false)
    expect((await marketing()).success).toBe(true)
    expect(await isMarketingEmailHeldToday()).toBe(true)
  })

  test('la parte del marketing se mueve por entorno', async () => {
    process.env.EMAIL_MARKETING_DAILY_SHARE = '0.5'
    await yaSalieron(5)

    expect(await marketing()).toMatchObject({
      success: false,
      code: 'EMAIL_DAILY_QUOTA_RESERVED',
    })
    expect(enviados()).toBe(0)
  })

  test('en cero no hay tope diario: un plan que no lo tiene', async () => {
    process.env.EMAIL_DAILY_LIMIT = '0'
    await yaSalieron(5000)

    expect(await isMarketingEmailHeldToday()).toBe(false)
    expect((await marketing()).success).toBe(true)
  })

  test('varios de marketing a la vez no se pasan de su parte', async () => {
    await yaSalieron(6)

    const resultados = await Promise.all([marketing(), marketing(), marketing()])

    expect(resultados.filter(r => r.success)).toHaveLength(1)
    expect(resultados.filter(r => r.code === 'EMAIL_DAILY_QUOTA_RESERVED')).toHaveLength(2)
    expect(enviados()).toBe(1)
    expect(await enviadosHoy()).toBe(7)
  })

  // Si dos envíos crean a la vez la fila del mes, uno choca con el índice único aunque
  // haya lugar. Se simula ese choque: el otro envío crea la fila justo antes.
  test('el choque al crear la fila del mes no se toma como día lleno', async () => {
    const espia = jest.spyOn(AiPlatformUsage, 'findOneAndUpdate').mockImplementationOnce(() => ({
      lean: async () => {
        await yaSalieron(3)
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 })
      },
    }))

    try {
      expect((await marketing()).success).toBe(true)
      expect(await enviadosHoy()).toBe(4)
    } finally {
      espia.mockRestore()
    }
  })

  test('un marketing que no salió devuelve su lugar del día', async () => {
    respuestasSes.SendEmail = () => {
      throw Object.assign(new Error('rechazado'), { name: 'MessageRejected' })
    }

    expect((await marketing()).success).toBe(false)
    expect(await enviadosHoy()).toBe(0)
  })

  test('si lo frena el tope del mes del comercio, el lugar del día se devuelve', async () => {
    process.env.MARKETING_EMAIL_MONTHLY_CAP = '0'

    expect((await marketing()).code).toBe(MARKETING_EMAIL_CAP_REACHED)
    expect(await enviadosHoy()).toBe(0)
  })

  test('un correo que no salió no se cuenta', async () => {
    respuestasSes.SendEmail = () => {
      throw Object.assign(new Error('rechazado'), { name: 'MessageRejected' })
    }

    expect((await transaccional()).success).toBe(false)
    expect(await enviadosHoy()).toBe(0)
  })

  test('el día siguiente empieza a la medianoche UTC', () => {
    expect(getNextEmailDayStart(new Date('2026-12-31T23:59:00.000Z'))).toEqual(
      new Date('2027-01-01T00:00:00.000Z'),
    )
  })
})
