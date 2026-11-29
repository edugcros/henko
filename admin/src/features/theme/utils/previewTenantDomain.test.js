import { describe, expect, test } from '@jest/globals'
import { getActiveStorefrontDomain, normalizeTenantHostname } from './previewTenantDomain.js'

describe('normalizeTenantHostname', () => {
  test('normaliza hostname y URL HTTPS sin ruta', () => {
    expect(normalizeTenantHostname('WWW.MI-TIENDA.COM')).toBe('mi-tienda.com')
    expect(normalizeTenantHostname('https://mi-tienda.com/')).toBe('mi-tienda.com')
  })

  test.each([
    '',
    'mi-tienda.com/catalogo',
    'mi-tienda.com:3000',
    'https://mi-tienda.com:443',
    'https://user:pass@mi-tienda.com',
  ])(
    'rechaza un valor que no sea un hostname seguro: %s',
    value => {
      expect(normalizeTenantHostname(value)).toBe('')
    },
  )
})

describe('getActiveStorefrontDomain', () => {
  test('prioriza el dominio principal activo de storefront', () => {
    expect(
      getActiveStorefrontDomain([
        { hostname: 'secundario.com', status: 'active', context: 'storefront' },
        {
          normalizedHostname: 'principal.com',
          status: 'active',
          context: 'storefront',
          isPrimary: true,
        },
        { hostname: 'admin.com', status: 'active', context: 'admin', isPrimary: true },
      ]),
    ).toBe('principal.com')
  })

  test('acepta el único dominio activo storefront aunque no sea primary', () => {
    expect(
      getActiveStorefrontDomain([
        { hostname: 'tienda.com', status: 'active', context: 'storefront' },
        { hostname: 'pendiente.com', status: 'pending', context: 'storefront' },
        { hostname: 'panel.com', status: 'active', context: 'admin' },
      ]),
    ).toBe('tienda.com')
  })

  test('acepta context both y no elige entre varios dominios ambiguos', () => {
    expect(
      getActiveStorefrontDomain([
        { hostname: 'tienda.com', status: 'active', context: 'both' },
      ]),
    ).toBe('tienda.com')

    expect(
      getActiveStorefrontDomain([
        { hostname: 'uno.com', status: 'active', context: 'storefront' },
        { hostname: 'dos.com', status: 'active', context: 'storefront' },
      ]),
    ).toBe('')
  })

  test('no utiliza dominios administrativos ni dominios inactivos', () => {
    expect(
      getActiveStorefrontDomain([
        { hostname: 'admin.com', status: 'active', context: 'admin', isPrimary: true },
        { hostname: 'pending.com', status: 'pending', context: 'storefront' },
      ]),
    ).toBe('')
  })
})
