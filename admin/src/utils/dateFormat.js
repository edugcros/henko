// 📁 src/utils/dateFormat.js
// La fecha con hora de todo el panel. Antes cada pantalla tenía la suya, y las
// que usaban toLocaleString('es-AR') sin opciones mostraban la hora en formato
// de 12 horas sin a. m. ni p. m.: «5/12/2026, 3:15:00» no dice si fue de
// madrugada o de tarde.

export const formatDate = value => {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'

  // 24 horas, como se escribe la hora en Argentina y como ya la mostraban las
  // pantallas que la fijaban a mano.
  return new Intl.DateTimeFormat('es-AR', {
    dateStyle: 'short',
    timeStyle: 'short',
    hourCycle: 'h23',
  }).format(date)
}

export const formatRelativeTime = value => {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'

  const diffSeconds = Math.round((Date.now() - date.getTime()) / 1000)
  if (diffSeconds < 45) return 'hace un momento'

  const diffMinutes = Math.round(diffSeconds / 60)
  if (diffMinutes < 60) return `hace ${diffMinutes} min`

  const diffHours = Math.round(diffMinutes / 60)
  if (diffHours < 24) return `hace ${diffHours} h`

  const diffDays = Math.round(diffHours / 24)
  return `hace ${diffDays} d`
}
