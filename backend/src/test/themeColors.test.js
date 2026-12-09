// Colores del tema: los dos del pie de página (footerBackground, footerText).
//
// Se agregaron después de los otros 30 roles. El schema de colores es estricto,
// así que una clave que no esté declarada se descarta en silencio al guardar:
// esto fija que se guardan, que se validan como el resto, y que no tienen
// default (el storefront usa texto/fondo invertidos cuando faltan, para que las
// tiendas existentes no vean cambiar su footer).

import { jest } from '@jest/globals'

import ThemeConfig from '../features/theme/themeConfigModel.js'
import { validateTheme } from '../features/theme/themeConfigController.js'

const base = {
  tenantId: '64b7f0000000000000000001',
  name: 'Tema de prueba',
}

describe('Colores del tema · pie de página', () => {
  test('footerBackground y footerText se guardan como el resto de los colores', async () => {
    const theme = new ThemeConfig({
      ...base,
      colors: { footerBackground: '#0b2f5f', footerText: '#ffffff' },
    })

    expect(theme.colors.footerBackground).toBe('#0b2f5f')
    expect(theme.colors.footerText).toBe('#ffffff')
    // El tema de prueba no trae todos los campos obligatorios: lo que importa es
    // que los dos colores del pie no estén entre los errores.
    const error = await theme.validate().catch(e => e)
    expect(error?.errors?.['colors.footerBackground']).toBeUndefined()
    expect(error?.errors?.['colors.footerText']).toBeUndefined()
  })

  test('un color de pie inválido se rechaza', async () => {
    const theme = new ThemeConfig({ ...base, colors: { footerText: 'no-es-un-color' } })

    const error = await theme.validate().catch(e => e)
    expect(error?.errors?.['colors.footerText']).toBeDefined()
  })

  test('sin valor no se completan con un default', () => {
    const theme = new ThemeConfig({ ...base, colors: { text: '#222222' } })

    expect(theme.colors.footerBackground).toBeUndefined()
    expect(theme.colors.footerText).toBeUndefined()
  })
})

// La ruta que valida un tema antes de guardarlo (POST /api/theme/admin/validate).
// Usaba validateSync(), deprecado en Mongoose 9: pasa a validate(), que es
// asíncrono y avisa la falla tirando un error en vez de devolverlo.
describe('Validar un tema desde el panel', () => {
  const llamar = async body => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
    const next = jest.fn()
    await validateTheme({ tenantId: base.tenantId, body, headers: {} }, res, next)
    return { res, next, cuerpo: res.json.mock.calls[0]?.[0] }
  }

  test('un color inválido vuelve como 400 con el campo que falla', async () => {
    const { res, next, cuerpo } = await llamar({ colors: { primary: 'no-es-un-color' } })

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(400)
    expect(cuerpo.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: 'Color primario inválido' })]),
    )
  })

  test('un tema válido se acepta', async () => {
    const { res, next, cuerpo } = await llamar({ colors: { primary: '#123456' } })

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(200)
    expect(cuerpo?.data?.valid ?? cuerpo?.valid).toBe(true)
  })
})
