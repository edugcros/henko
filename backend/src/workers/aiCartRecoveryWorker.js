// 📁 src/workers/aiCartRecoveryWorker.js
import { detectAbandonedCarts } from '../services/aiAgent/aiAbandonedCartDetectorService.js'
import { processDueCartRecoveries } from '../services/aiAgent/aiCartRecoveryWorkerService.js'

let intervalRef = null
let isRunning = false

const toSafeNumber = (value, fallback) => {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

const runRecoveryCycle = async ({ logger = console } = {}) => {
  if (isRunning) return null

  isRunning = true

  // Una falla al buscar carritos nuevos no puede frenar los recordatorios que ya
  // están programados.
  let detectionError = null

  try {
    const abandonedResults = await detectAbandonedCarts({
      olderThanMinutes: toSafeNumber(process.env.AI_ABANDONED_CART_MINUTES, 30),
      limit: toSafeNumber(process.env.AI_ABANDONED_CART_DETECTOR_LIMIT, 50),
    }).catch(error => {
      detectionError = error
      return []
    })

    const recoveryResults = await processDueCartRecoveries({
      limit: toSafeNumber(process.env.AI_CART_RECOVERY_WORKER_LIMIT, 25),
    })

    if (detectionError) throw detectionError

    const total = abandonedResults.length + recoveryResults.length

    if (total > 0) {
      logger.info?.('[AI Cart Recovery] Ciclo procesado', {
        abandoned: abandonedResults.length,
        recoveries: recoveryResults.length,
      })
    }

    return { abandonedResults, recoveryResults }
  } catch (error) {
    logger.error?.('[AI Cart Recovery] Error', {
      message: error.message,
      stack: error.stack,
    })
    // Se relanza para que el disparador externo (POST /api/internal/jobs) conteste
    // 500: devolviendo null, una recuperación rota figuraba como corrida con éxito.
    throw error
  } finally {
    isRunning = false
  }
}

// El temporizador no tiene a quién avisarle; el error ya quedó en el log.
const runScheduledCycle = logger => runRecoveryCycle({ logger }).catch(() => null)

export const startAiCartRecoveryWorker = ({ logger = console } = {}) => {
  if (process.env.AI_CART_RECOVERY_WORKER_ENABLED !== 'true') {
    logger.info?.('[AI Cart Recovery] Worker deshabilitado')
    return
  }

  if (intervalRef) return

  const configuredInterval = Number(process.env.AI_CART_RECOVERY_WORKER_INTERVAL_MS || 60000)
  const intervalMs = Number.isFinite(configuredInterval)
    ? Math.min(Math.max(configuredInterval, 10000), 3600000)
    : 60000

  if (process.env.AI_CART_RECOVERY_RUN_ON_START === 'true') {
    runScheduledCycle(logger)
  }

  intervalRef = setInterval(() => {
    runScheduledCycle(logger)
  }, intervalMs)

  logger.info?.('[AI Cart Recovery] Worker iniciado', {
    intervalMs,
  })
}

export const stopAiCartRecoveryWorker = () => {
  if (intervalRef) {
    clearInterval(intervalRef)
    intervalRef = null
  }

  isRunning = false
}

// Se exporta para poder dispararlo desde afuera, igual que runInsightCycle en
// el worker de insights. El porqué está en app.js: en un plan que duerme el
// servicio, un setInterval no alcanza su intervalo nunca.
export { runRecoveryCycle }
