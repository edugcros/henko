import { jest } from '@jest/globals'
import { Types } from 'mongoose'

import { requirePlatformOwner } from '../middlewares/platformOwnerMiddleware.js'
import { authorizeTenantBypass } from '../utils/tenantBypassPolicy.js'
import {
  getPlatformOwnerContext,
  runWithPlatformOwnerContext,
  runWithPlatformBackgroundContext,
} from '../utils/platformAccessContext.js'
import { runWithTenantContext } from '../utils/tenantRequestContext.js'

const tenantId = new Types.ObjectId()

const platformQuery = {
  getOptions: () => ({ ignoreTenant: true, platformScope: 'platform:margen' }),
  getFilter: () => ({}),
}

describe('autorización de bypass multi-tenant', () => {
  test('un reporte de plataforma requiere contexto de dueño verificado', () => {
    expect(() =>
      authorizeTenantBypass({
        context: platformQuery,
        modelName: 'Order',
        operation: 'aggregate',
      }),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))
  })

  test('el middleware de allowlist emite el contexto confiable', () => {
    const previous = process.env.PLATFORM_OWNER_EMAILS
    process.env.PLATFORM_OWNER_EMAILS = 'owner@henko.test'
    const next = jest.fn(() => getPlatformOwnerContext())
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    }

    try {
      requirePlatformOwner(
        { user: { id: 'platform-user-1', email: 'OWNER@HENKO.TEST', role: 'admin' } },
        res,
        next,
      )

      expect(next).toHaveBeenCalledTimes(1)
      expect(next.mock.results[0].value).toMatchObject({
        userId: 'platform-user-1',
        email: 'owner@henko.test',
      })
      expect(res.status).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.PLATFORM_OWNER_EMAILS
      else process.env.PLATFORM_OWNER_EMAILS = previous
    }
  })

  test('el dueño verificado puede cruzar un scope de plataforma registrado', () => {
    runWithPlatformOwnerContext(
      { userId: 'platform-user-1', email: 'owner@henko.test' },
      () => {
        expect(
          authorizeTenantBypass({
            context: platformQuery,
            modelName: 'Order',
            operation: 'aggregate',
          }),
        ).toBe(true)

        expect(() =>
          authorizeTenantBypass({
            context: {
              getOptions: () => ({
                ignoreTenant: true,
                platformScope: 'platform:inventado',
              }),
              getFilter: () => ({}),
            },
            modelName: 'Order',
            operation: 'aggregate',
          }),
        ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))
      },
    )
  })

  test('ni siquiera el dueño puede usar un scope global dentro de un tenant', () => {
    expect(() =>
      runWithTenantContext({ tenantId }, () =>
        runWithPlatformOwnerContext(
          { userId: 'platform-user-1', email: 'owner@henko.test' },
          () =>
            authorizeTenantBypass({
              context: platformQuery,
              modelName: 'Order',
              operation: 'aggregate',
            }),
        ),
      ),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))
  })

  test('un worker global no puede ejecutarse dentro de una request de comercio', () => {
    const context = {
      getOptions: () => ({
        ignoreTenant: true,
        platformScope: 'worker:cart-recovery',
      }),
      getFilter: () => ({ status: 'scheduled' }),
    }

    expect(() =>
      runWithTenantContext({ tenantId }, () =>
        authorizeTenantBypass({
          context,
          modelName: 'AiCartRecovery',
          operation: 'findOneAndUpdate',
        }),
      ),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))
  })

  test('la identidad global de admin solo acepta email exacto y role=admin', () => {
    const valid = {
      getOptions: () => ({
        ignoreTenant: true,
        platformScope: 'auth:admin-email-uniqueness',
      }),
      getFilter: () => ({ email: 'admin@henko.test', role: 'admin' }),
    }
    const invalid = {
      ...valid,
      getFilter: () => ({ email: 'admin@henko.test', role: 'admin', isBlocked: false }),
    }

    expect(
      authorizeTenantBypass({
        context: valid,
        modelName: 'User',
        operation: 'findOne',
      }),
    ).toBe(true)

    expect(() =>
      authorizeTenantBypass({
        context: invalid,
        modelName: 'User',
        operation: 'findOne',
      }),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))
  })
  test('un token público solo permite hash opaco y expiración en una ruta sin tenant', () => {
    const valid = {
      getOptions: () => ({
        ignoreTenant: true,
        platformScope: 'auth:email-verification-token',
      }),
      getFilter: () => ({
        emailVerificationToken: 'a'.repeat(64),
        emailVerificationExpires: { $gt: new Date() },
      }),
    }

    expect(
      authorizeTenantBypass({
        context: valid,
        modelName: 'User',
        operation: 'findOne',
      }),
    ).toBe(true)

    expect(() =>
      runWithTenantContext({ tenantId }, () =>
        authorizeTenantBypass({
          context: valid,
          modelName: 'User',
          operation: 'findOne',
        }),
      ),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))

    expect(() =>
      authorizeTenantBypass({
        context: {
          ...valid,
          getFilter: () => ({
            emailVerificationToken: 'a'.repeat(64),
            emailVerificationExpires: { $gt: new Date() },
            email: 'otro@henko.test',
          }),
        },
        modelName: 'User',
        operation: 'findOne',
      }),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))
  })


  test('la reconciliación requiere contexto background explícito', () => {
    const reconciliationQuery = {
      getOptions: () => ({
        ignoreTenant: true,
        platformScope: 'platform:reconciliacion-ia',
      }),
      getFilter: () => ({ period: '2026-12' }),
    }

    expect(() =>
      authorizeTenantBypass({
        context: reconciliationQuery,
        modelName: 'AiConsumptionLedger',
        operation: 'aggregate',
      }),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))

    expect(
      runWithPlatformBackgroundContext(() =>
        authorizeTenantBypass({
          context: reconciliationQuery,
          modelName: 'AiConsumptionLedger',
          operation: 'aggregate',
        }),
      ),
    ).toBe(true)

    expect(() =>
      runWithTenantContext({ tenantId }, () =>
        runWithPlatformBackgroundContext(() =>
          authorizeTenantBypass({
            context: reconciliationQuery,
            modelName: 'AiConsumptionLedger',
            operation: 'aggregate',
          }),
        ),
      ),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))
  })

  test('un token público no puede escapar del tenant de una request activa', () => {
    const tokenQuery = {
      getOptions: () => ({
        ignoreTenant: true,
        platformScope: 'auth:password-reset-token',
      }),
      getFilter: () => ({
        passwordResetToken: 'b'.repeat(64),
        passwordResetExpires: { $gt: new Date() },
      }),
    }

    expect(() =>
      runWithTenantContext({ tenantId }, () =>
        authorizeTenantBypass({
          context: tokenQuery,
          modelName: 'User',
          operation: 'findOne',
        }),
      ),
    ).toThrow(expect.objectContaining({ code: 'TENANT_BYPASS_UNAUTHORIZED' }))
  })


})
