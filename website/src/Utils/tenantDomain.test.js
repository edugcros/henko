import { afterEach, describe, expect, test } from '@jest/globals'
import {
  getPreviewTenantDomain,
  isTenantPreviewContext,
  normalizeTenantDomain,
} from './tenantDomain.js'

const originalUrl = window.location.pathname + window.location.search + window.location.hash
const PREVIEW_STORAGE_KEY = 'henko_preview_tenant_domain'

afterEach(() => {
  window.history.replaceState({}, '', originalUrl || '/')
  window.sessionStorage.removeItem(PREVIEW_STORAGE_KEY)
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
  ])('rechaza valores que no sean un hostname simple: %s', value => {
    expect(normalizeTenantDomain(value)).toBe('')
  })
})

describe('getPreviewTenantDomain', () => {
  test('lee y conserva el dominio explícito al entrar por /theme-preview', () => {
    window.history.replaceState({}, '', '/theme-preview?tenantDomain=tienda.example.com')

    expect(getPreviewTenantDomain()).toBe('tienda.example.com')
    expect(window.sessionStorage.getItem(PREVIEW_STORAGE_KEY)).toBe('tienda.example.com')
  })

  test('mantiene el tenant al navegar a otra ruta interna sin query string', () => {
    window.history.replaceState({}, '', '/theme-preview?tenantDomain=tienda.example.com')
    expect(getPreviewTenantDomain()).toBe('tienda.example.com')

    window.history.replaceState({}, '', '/product/123')

    expect(getPreviewTenantDomain()).toBe('tienda.example.com')
    expect(isTenantPreviewContext()).toBe(true)
  })

  test('permite recargar una ruta interna y recuperar el tenant desde sessionStorage', () => {
    window.sessionStorage.setItem(PREVIEW_STORAGE_KEY, 'tienda.example.com')
    window.history.replaceState({}, '', '/product')

    expect(getPreviewTenantDomain()).toBe('tienda.example.com')
    expect(isTenantPreviewContext()).toBe(true)
  })

  test('acepta el query de continuidad sólo si coincide con el tenant de la sesión', () => {
    window.sessionStorage.setItem(PREVIEW_STORAGE_KEY, 'tienda.example.com')
    window.history.replaceState({}, '', '/product?tenantDomain=tienda.example.com')

    expect(getPreviewTenantDomain()).toBe('tienda.example.com')
  })

  test('no permite cambiar a otro tenant mediante un query en una tienda ajena', () => {
    window.sessionStorage.setItem(PREVIEW_STORAGE_KEY, 'tienda.example.com')
    window.history.replaceState({}, '', '/product?tenantDomain=otro.example.com')

    expect(getPreviewTenantDomain()).toBe('')
    expect(window.sessionStorage.getItem(PREVIEW_STORAGE_KEY)).toBeNull()
  })

  test('falla cerrado si /theme-preview no recibe un dominio y limpia el contexto previo', () => {
    window.sessionStorage.setItem(PREVIEW_STORAGE_KEY, 'anterior.example.com')
    window.history.replaceState({}, '', '/theme-preview')

    expect(getPreviewTenantDomain()).toBe('')
    expect(isTenantPreviewContext()).toBe(true)
    expect(window.sessionStorage.getItem(PREVIEW_STORAGE_KEY)).toBeNull()
  })

  test('un parámetro explícito inválido no reutiliza un tenant previo', () => {
    window.sessionStorage.setItem(PREVIEW_STORAGE_KEY, 'anterior.example.com')
    window.history.replaceState({}, '', '/product?tenantDomain=otro.example.com%2Fpath')

    expect(getPreviewTenantDomain()).toBe('')
    expect(window.sessionStorage.getItem(PREVIEW_STORAGE_KEY)).toBeNull()
  })

  test('fuera de preview no inventa un tenant', () => {
    window.history.replaceState({}, '', '/')
    expect(getPreviewTenantDomain()).toBe('')
    expect(isTenantPreviewContext()).toBe(false)
  })
})
