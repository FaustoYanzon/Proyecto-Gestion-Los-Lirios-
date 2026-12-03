import type { EstadoAvance } from '@/lib/api/planFitosanitario'

export const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
]

// Decimal fields may arrive as strings; always format through Number().
export function formatNum(value: number | string, maxDecimals = 3): string {
  const n = Number(value)
  if (!Number.isFinite(n)) return '–'
  return n.toLocaleString('es-AR', { maximumFractionDigits: maxDecimals })
}

// Red = applied less than planned, green = on target (±5 %), blue = applied
// more than planned or not planned at all. Every state also carries a text
// label so it reads without color.
export const ESTADO_AVANCE_UI: Record<EstadoAvance, { label: string; celda: string; chip: string }> = {
  pendiente: { label: 'Sin aplicar', celda: 'bg-red-50 border-red-200 text-red-800', chip: 'bg-red-50 text-red-700 border border-red-200' },
  bajo: { label: 'Por debajo', celda: 'bg-red-50 border-red-200 text-red-800', chip: 'bg-red-50 text-red-700 border border-red-200' },
  ok: { label: 'En plan', celda: 'bg-green-50 border-green-200 text-green-800', chip: 'bg-green-50 text-green-700 border border-green-200' },
  exceso: { label: 'De más', celda: 'bg-blue-50 border-blue-200 text-blue-800', chip: 'bg-blue-50 text-blue-700 border border-blue-200' },
  no_planificado: { label: 'No planificado', celda: 'bg-blue-50 border-blue-200 text-blue-800', chip: 'bg-blue-50 text-blue-700 border border-blue-200' },
}

// Campaign order: May = 0 ... April = 11.
export const ordenCampania = (mes: number): number => (mes - 5 + 12) % 12
