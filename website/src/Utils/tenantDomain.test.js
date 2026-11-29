import { afterEach, describe, expect, test } from '@jest/globals'
import { getPreviewTenantDomain, normalizeTenantDomain } from './tenantDomain.js'

const originalUrl =
  window.location.pathname + window.location.search + window.location.hash

afterEach(() => {
  window.history.replaceState({}, '', originalUrl || '/')
})

describe('normalizeTenantDomain', () => {
  test('normaliza hostname en minúsculas y elimina www', () => {
    expect(normalizeTenantDomain('WWW.MI-TIENDA.COM')).toBe('mi-tienda.com')
  })

  test.each([
    '',
    'mi-tienda.com/path',
    'mi-tienda.com:3000',
    'https://mi-tienda.com',
    'user@mi-tienda.com',
  ])(
    'rechaza valores que no sean un hostname simple: %s',
    value => {
      expect(normalizeTenantDomain(value)).toBe('')
    },
  )
})

describe('getPreviewTenantDomain', () => {
  test('lee el dominio explícito de /theme-preview', () => {
    window.history.replaceState({}, '', '/theme-preview?tenantDomain=tienda.example.com')
    expect(getPreviewTenantDomain()).toBe('tienda.example.com')
  })

  test('falla cerrado si falta el dominio o la ruta no es preview', () => {
    window.history.replaceState({}, '', '/theme-preview')
    expect(getPreviewTenantDomain()).toBe('')

    window.history.replaceState({}, '', '/')
    expect(getPreviewTenantDomain()).toBe('')
  })

  test('rechaza dominios manipulados con path o puerto', () => {
    window.history.replaceState({}, '', '/theme-preview?tenantDomain=otro.example.com%2Fpath')
    expect(getPreviewTenantDomain()).toBe('')
  })
})
