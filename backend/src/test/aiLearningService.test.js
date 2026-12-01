import { jest } from '@jest/globals'

const mockCorrectionLogCreate = jest.fn()
const mockPromoteLearnedRulesForTenant = jest.fn()
const mockLoggerInfo = jest.fn()
const mockLoggerError = jest.fn()

jest.unstable_mockModule('../models/correctionLog.js', () => ({
  default: {
    create: mockCorrectionLogCreate,
  },
}))

jest.unstable_mockModule('../services/aiLearningPromotionService.js', () => ({
  promoteLearnedRulesForTenant: mockPromoteLearnedRulesForTenant,
}))

jest.unstable_mockModule('../../config/logger.js', () => ({
  default: {
    info: mockLoggerInfo,
    error: mockLoggerError,
  },
}))

const { registerVisualFeedback } = await import('../services/aiLearningService.js')

const TENANT_ID = '64b7f00000000000000000a1'

describe('aiLearningService · descripciones opcionales', () => {
  beforeEach(() => {
    jest.clearAllMocks()

    mockCorrectionLogCreate.mockImplementation(async payload => ({
      _id: 'correction-log-test',
      ...payload,
    }))

    mockPromoteLearnedRulesForTenant.mockResolvedValue({
      promoted: [],
      skipped: [],
    })
  })

  test.each([
    ['descripción original nula', null, 'Descripción corregida válida'],
    ['descripción corregida nula', 'Descripción original válida', null],
    ['ambas descripciones nulas', null, null],
    ['descripción original ausente', undefined, 'Descripción corregida válida'],
  ])('%s: registra el feedback sin interrumpir el aprendizaje', async (
    _caseName,
    originalDescription,
    correctedDescription,
  ) => {
    const result = await registerVisualFeedback({
      tenantId: TENANT_ID,
      originalIAOutput: { descripcion: originalDescription },
      humanCorrection: { descripcion: correctedDescription },
    })

    expect(mockCorrectionLogCreate).toHaveBeenCalledTimes(1)
    expect(result.logEntry._id).toBe('correction-log-test')
    expect(Array.isArray(result.learnedRules)).toBe(true)
    expect(result.learnedRules.some(rule => rule.field === 'description_style')).toBe(false)
    expect(mockPromoteLearnedRulesForTenant).toHaveBeenCalledWith(TENANT_ID)
  })

  test('mantiene la detección de preferencia de longitud cuando ambas descripciones existen', async () => {
    const originalDescription = 'material resistente '.repeat(10)
    const correctedDescription = 'material resistente '.repeat(5)

    const result = await registerVisualFeedback({
      tenantId: TENANT_ID,
      originalIAOutput: { descripcion: originalDescription },
      humanCorrection: { descripcion: correctedDescription },
    })

    expect(result.learnedRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'description_style',
          correctedValue: 'cortas',
        }),
      ]),
    )
  })
})
