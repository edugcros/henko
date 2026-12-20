/* eslint-env jest */
// 📁 src/Features/user/__tests__/userService.test.js
//
// Cuándo apiRequest reintenta una petición, y cuándo no.
//
// EL CASO QUE ORIGINÓ ESTE ARCHIVO
//
// apiRequest reintenta la petición entera cuando el servidor contesta 403 por
// un CSRF vencido, y eso está bien: el token se renueva y se vuelve a
// intentar. Pero la condición era `/csrf|token/i`, y el backend contesta el
// refresco sin sesión con 403 "No hay token de refresco" — una frase que
// contiene "token" y nada que ver con CSRF.
//
// Medido en producción el 07/10/2026, en una visita anónima a la tienda:
//
//   /api/user/me       401
//   /api/user/refresh  403   ← el interceptor intenta refrescar
//   /api/user/me       401   ← el reintento, por el falso positivo
//   /api/user/refresh  403
//
// El doble no rompía nada visible, y ésa es justamente la razón por la que
// sobrevivió: cuatro llamadas donde iban dos, en cada carga de cada visitante
// sin sesión, contra un backend que las paga todas.

import api from '@utils/axiosConfig'
import userService from '../userService.js'
import reducer, {
  getMe,
  loginUser,
  marcaDeSesion,
  registerUser,
  resetAuthState,
} from '../userSlice.js'

jest.mock('@utils/axiosConfig', () => ({
  __esModule: true,
  default: jest.fn(),
  fetchCsrfToken: jest.fn(() => Promise.resolve('csrf-de-prueba')),
}))

const llamadas = []

// Siempre falla con la respuesta que se le pase, y deja registrada cada
// llamada: lo que se mide es CUÁNTAS veces se salió a la red.
const rechazarCon = respuesta => {
  llamadas.length = 0

  api.mockImplementation(config => {
    llamadas.push(config.url)

    const error = new Error('fallo simulado')
    error.response = respuesta

    return Promise.reject(error)
  })
}

describe('apiRequest · qué 403 merece un reintento', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  test('un 403 de CSRF sí se reintenta', async () => {
    // El mensaje real del backend es "CSRF token inválido o ausente"
    // (csrfMiddleware.js). Para ese caso existe el reintento.
    rechazarCon({
      status: 403,
      data: { success: false, message: 'CSRF token inválido o ausente' },
    })

    await userService.getCurrentUser()

    expect(llamadas).toHaveLength(2)
  })

  test('un 403 por falta de sesión NO se reintenta, aunque diga "token"', async () => {
    // Éste es el bug: "No hay token de refresco" contenía la palabra "token"
    // y entraba al reintento como si fuera un CSRF vencido.
    rechazarCon({
      status: 403,
      data: { success: false, message: 'No hay token de refresco' },
    })

    await userService.getCurrentUser()

    expect(llamadas).toHaveLength(1)
  })

  test('el código EBADCSRFTOKEN alcanza, sin mirar el mensaje', async () => {
    // Se reconoce por código además de por texto: si alguien reescribe el
    // mensaje del middleware, el reintento tiene que seguir funcionando.
    rechazarCon({
      status: 403,
      data: { success: false, code: 'EBADCSRFTOKEN', message: 'Solicitud rechazada' },
    })

    await userService.getCurrentUser()

    expect(llamadas).toHaveLength(2)
  })

  test('un 401 tampoco se reintenta acá', async () => {
    // De la sesión expirada se ocupa el interceptor de axiosConfig, no este
    // camino. Reintentar en los dos lugares multiplica las llamadas.
    rechazarCon({
      status: 401,
      data: { success: false, message: 'Token de acceso ausente' },
    })

    await userService.getCurrentUser()

    expect(llamadas).toHaveLength(1)
  })
})

// =====================================================
// La marca de sesión
// =====================================================
//
// Decide si vale la pena preguntarle al backend por la sesión. No la prueba:
// la verdad sigue siendo la cookie httpOnly, que JS no puede leer.
//
// Sin esto, un visitante que nunca inició sesión se comía dos llamadas
// garantizadas en cada carga (401 + 403) para enterarse de algo que ya se
// sabía, multiplicado por cada tienda de la plataforma.

describe('marcaDeSesion', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  test('sin marca no hay nada que preguntar', () => {
    expect(marcaDeSesion.hay()).toBe(false)
  })

  test('poner y sacar', () => {
    marcaDeSesion.poner()
    expect(marcaDeSesion.hay()).toBe(true)

    marcaDeSesion.sacar()
    expect(marcaDeSesion.hay()).toBe(false)
  })

  test('una marca vencida no cuenta, y se limpia sola', () => {
    // Siete días es lo que dura el token de refresco. Pasado ese plazo la
    // cookie no sirve ni aunque esté, así que preguntar sería perder el
    // viaje igual.
    localStorage.setItem('henko.sesion', String(Date.now() - 1000))

    expect(marcaDeSesion.hay()).toBe(false)
    expect(localStorage.getItem('henko.sesion')).toBeNull()
  })

  test('una marca ilegible no cuenta', () => {
    localStorage.setItem('henko.sesion', 'cualquier cosa')

    expect(marcaDeSesion.hay()).toBe(false)
  })
})

describe('marcaDeSesion · enganchada al ciclo de la sesión', () => {
  // Lo que se verifica acá no es el helper sino el CABLEADO: que cada
  // transición real de sesión la actualice. Un helper correcto que nadie
  // llama deja el problema igual.

  beforeEach(() => {
    localStorage.clear()
  })

  test('confirmar la sesión la pone', () => {
    reducer(undefined, { type: getMe.fulfilled.type, payload: { user: { _id: '1' } } })

    expect(marcaDeSesion.hay()).toBe(true)
  })

  test('que el backend diga que no hay sesión la saca', () => {
    marcaDeSesion.poner()

    reducer(undefined, { type: getMe.rejected.type, payload: 'sin sesión' })

    expect(marcaDeSesion.hay()).toBe(false)
  })

  test('cerrar sesión la saca', () => {
    marcaDeSesion.poner()

    reducer(undefined, resetAuthState())

    expect(marcaDeSesion.hay()).toBe(false)
  })

  // Con la base caída, /me contesta 503 o no contesta. Eso no dice que no haya sesión:
  // borrarla dejaba afuera, en cada recarga, a todo comprador conectado durante el corte.
  test('una falla del servidor no la saca', async () => {
    marcaDeSesion.poner()
    rechazarCon({ status: 503, data: { code: 'AUTH_UNAVAILABLE' } })

    const resultado = await getMe()(jest.fn(), () => ({}), undefined)
    const conSesion = { isLoading: true, isAuthenticated: true, user: { _id: '1' } }
    const estado = reducer(conSesion, resultado)

    expect(resultado.payload).toMatchObject({ transient: true })
    expect(estado.isAuthenticated).toBe(true)
    expect(estado.user).toEqual({ _id: '1' })
    expect(marcaDeSesion.hay()).toBe(true)
  })

  // En una carga desde cero isAuthenticated arranca en false: si la falla lo dejara así,
  // PrivateRoute mandaría al login a quien tiene sesión.
  test('en una carga desde cero, el usuario guardado sigue valiendo', async () => {
    rechazarCon({ status: 503, data: { code: 'AUTH_UNAVAILABLE' } })

    const resultado = await getMe()(jest.fn(), () => ({}), undefined)
    const desdeCero = { isLoading: true, isAuthenticated: false, user: { _id: '1' } }
    const estado = reducer(desdeCero, resultado)

    expect(estado.isAuthenticated).toBe(true)
    expect(estado.user).toEqual({ _id: '1' })
  })

  test('sin usuario guardado, una falla no inventa una sesión', async () => {
    rechazarCon({ status: 503, data: { code: 'AUTH_UNAVAILABLE' } })

    const resultado = await getMe()(jest.fn(), () => ({}), undefined)
    const estado = reducer({ isLoading: true, isAuthenticated: false, user: null }, resultado)

    expect(estado.isAuthenticated).toBe(false)
  })

  test('sin respuesta del servidor tampoco la saca', async () => {
    marcaDeSesion.poner()
    rechazarCon(undefined)

    const resultado = await getMe()(jest.fn(), () => ({}), undefined)

    expect(resultado.payload).toMatchObject({ transient: true })
    reducer(undefined, resultado)
    expect(marcaDeSesion.hay()).toBe(true)
  })

  test('un 401 sí la saca', async () => {
    marcaDeSesion.poner()
    rechazarCon({ status: 401, data: { code: 'AUTH_TOKEN_INVALID' } })

    const resultado = await getMe()(jest.fn(), () => ({}), undefined)
    reducer(undefined, resultado)

    expect(resultado.payload?.transient).toBeFalsy()
    expect(marcaDeSesion.hay()).toBe(false)
  })
})

// Qué pasa cuando el navegador tiene el almacenamiento bloqueado.
//
// EL BUG
//
// safeStorage.setUser envolvía el setItem en try/catch pero llamaba a
// removeItem DENTRO del catch. Con los datos del sitio bloqueados,
// sessionStorage no falla sólo al escribir: falla al tocarlo. Así que setItem
// tiraba, entraba al catch, y removeItem tiraba otra vez — y ese segundo throw
// no lo capturaba nadie: salía del try del thunk de login y caía en su catch,
// que rechaza el login.
//
// Visto en producción el 11/10/2026 desde un celular: el backend devolvía 200 y
// escribía "Login exitoso", el usuario veía un error, y la app no hacía un solo
// request más. Al recargar aparecía logueado, porque la cookie estaba perfecta.
// Lo único roto era el intento de guardar una copia del usuario — una
// conveniencia que no tiene derecho a hacer fallar el login.
describe('safeStorage · un almacenamiento bloqueado no puede hacer fallar el login', () => {
  const USUARIO = { _id: 'u1', email: 'persona@ejemplo.com', role: 'user' }

  const bloquearStorage = () => {
    const tirar = () => {
      throw new Error('Access is denied for this document.')
    }

    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(tirar)
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(tirar)
    jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(tirar)
  }

  const loginQueFunciona = () => {
    api.mockImplementation(() =>
      Promise.resolve({ data: { success: true, data: { user: USUARIO } } }),
    )
  }

  afterEach(() => {
    jest.restoreAllMocks()
    jest.clearAllMocks()
  })

  test('el login se cumple aunque sessionStorage tire en todas sus operaciones', async () => {
    loginQueFunciona()
    bloquearStorage()

    const accion = await loginUser({ email: USUARIO.email, password: 'x' })(
      jest.fn(),
      () => ({}),
      undefined,
    )

    // Lo que importa: fulfilled, no rejected. Antes acá llegaba rejected y el
    // usuario quedaba en la pantalla de login con un error, ya logueado.
    expect(accion.type).toBe('user/login/fulfilled')
    expect(accion.payload.user).toEqual(USUARIO)
  })

  test('el reducer de salida no tira con el almacenamiento bloqueado', async () => {
    bloquearStorage()

    // removeUser no tenía try/catch y se la llama desde un reducer: un throw
    // acá rompe el dispatch entero.
    expect(() => reducer(undefined, resetAuthState())).not.toThrow()
  })
})

// Qué merece un reporte de falla del cliente y qué no.
//
// El criterio original era "el login falló sin status HTTP", porque apiRequest
// sólo llena status desde error.response.status. Pero la ausencia de status
// cubre dos situaciones que no tienen nada que ver: el servidor contestó bien y
// la falla ocurrió después en el navegador, o el servidor NUNCA contestó (sin
// señal, timeout, DNS, CORS). Reportar la segunda como si fuera la primera
// manda a buscar un bug del cliente donde hay un problema de red, y encima
// gasta uno de los tres cupos de reporte por carga, tapando una falla real
// posterior.
describe('userService · distingue "no contestó" de "contestó y falló después"', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  test('un fallo de transporte queda marcado como sinRespuesta', async () => {
    // Axios sin respuesta: sin señal, timeout, DNS, CORS.
    api.mockImplementation(() => Promise.reject(new Error('Network Error')))

    const res = await userService.loginUser({ email: 'a@b.c', password: 'x' })

    expect(res.success).toBe(false)
    expect(res.status).toBeUndefined()
    expect(res.sinRespuesta).toBe(true)
  })

  test('un 401 trae status y no se confunde con nada', async () => {
    const error = new Error('Credenciales inválidas')
    error.response = { status: 401, data: { message: 'Credenciales inválidas' } }
    api.mockImplementation(() => Promise.reject(error))

    const res = await userService.loginUser({ email: 'a@b.c', password: 'x' })

    expect(res.status).toBe(401)
    expect(res.sinRespuesta).toBe(false)
  })
})

// Por qué ningún texto de botón puede ir desnudo al lado de un elemento.
//
// EL CRASH, medido en producción el 11/10/2026
//
//   [render] Failed to execute 'removeChild' on 'Node':
//            The node to be removed is not a child of this node.
//   ruta: /login   dispositivo: mobile   autenticado: true
//
// El traductor automático de Chrome —que en Android traduce sin preguntar—
// envuelve los nodos de texto de la página en etiquetas <font>. El botón de
// login hacía `{isSubmitting ? <CircularProgress/> : 'Ingresar'}`: un hijo de
// texto desnudo que React reemplaza por un elemento cuando el login termina.
// Para entonces ese nodo ya no era hijo del botón sino del <font> de Chrome,
// así que removeChild tiraba y se desmontaba el árbol entero. El usuario
// quedaba con la sesión YA creada, mirando un error, y al recargar aparecía
// logueado.
//
// Había ocho botones con el mismo patrón, entre ellos "Finalizar compra" del
// carrito —una venta perdida por comprador— y "Crear tienda" del panel.
// Envolver el texto en un elemento lo arregla: React quita el <span> que él
// mismo creó, que sigue siendo hijo del botón, y el <font> se va adentro.
//
// Esta prueba mira el código fuente porque el defecto es de forma, no de
// comportamiento: reproducirlo exigiría el traductor de Chrome, que no existe
// en jsdom. Cubre website/src; admin tiene los mismos seis arreglados.
describe('ningún texto de botón intercambiado con un elemento va desnudo', () => {
  test('no hay ternarios que cambien un elemento por un texto suelto', () => {
    const fs = require('fs')
    const path = require('path')

    const RIESGOSO =
      /\?[^?:]*<[A-Z][A-Za-z]*[^>]*\/>[^:]*:\s*['"`][^'"`]+['"`]\s*\}|\?\s*['"`][^'"`]+['"`]\s*:\s*<[A-Z]/

    const raiz = path.resolve(__dirname, '../../..')
    const encontrados = []

    const recorrer = dir => {
      for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
        const completo = path.join(dir, entrada.name)

        if (entrada.isDirectory()) {
          if (entrada.name === '__tests__' || entrada.name === 'node_modules') continue
          recorrer(completo)
          continue
        }

        if (!/\.(js|jsx)$/.test(entrada.name)) continue

        const contenido = fs.readFileSync(completo, 'utf8')

        contenido.split('\n').forEach((linea, i) => {
          if (RIESGOSO.test(linea)) {
            encontrados.push(`${path.relative(raiz, completo)}:${i + 1} → ${linea.trim()}`)
          }
        })
      }
    }

    recorrer(raiz)

    // Si esto falla: envolvé el texto en <span>, no lo dejes suelto.
    expect(encontrados).toEqual([])
  })
})

describe('cuenta sin activar', () => {
  const ingresar = async data => {
    rechazarCon({ status: 401, data })

    const despachados = []
    await loginUser({ email: 'ana@correo.com', password: 'x' })(
      accion => despachados.push(accion),
      () => ({}),
    )

    return despachados.reduce(reducer, undefined)
  }

  test('el login distingue "falta activar" de "contraseña equivocada"', async () => {
    const sinActivar = await ingresar({
      success: false,
      message: 'Tu cuenta aún no ha sido verificada.',
      isNotVerified: true,
    })
    const claveMal = await ingresar({ success: false, message: 'Credenciales inválidas' })

    expect(sinActivar).toMatchObject({ isError: true, isNotVerified: true })
    expect(claveMal).toMatchObject({ isError: true, isNotVerified: false })
  })

  test('registrarse no deja a nadie adentro: falta activar la cuenta', () => {
    const estado = reducer(
      { user: null, isAuthenticated: false },
      registerUser.fulfilled({ user: { email: 'ana@correo.com' } }, 'req', {}),
    )

    expect(estado.user).toBeNull()
    expect(estado.isAuthenticated).toBe(false)
  })
})
