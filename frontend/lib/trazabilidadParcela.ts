// Trazabilidad-scoped parcela naming. formatParcelaLabel (lib/api/produccion.ts)
// abbreviates to "P. 3" and is shared by other screens, so it is not reused here.

const TIPO_PREFIJO: Record<string, string> = {
  parral: 'Parral',
  potrero: 'Potrero',
  pasero: 'Pasero',
  cabezal: 'Cabezal',
}

// Keeps the full name ("Parral 3", "Potrero 2"). If the stored name is only a
// number/code, the tipo prefix is added so it never reads as a bare "3".
export function formatParcelaNombreCompleto(nombre: string, tipo?: string | null): string {
  const limpio = nombre.trim().replace(/\s+/g, ' ')
  const prefijo = tipo ? TIPO_PREFIJO[tipo] : undefined
  if (prefijo && /^\d+[A-Za-z]?$/.test(limpio)) return `${prefijo} ${limpio}`
  return limpio
}

// Natural numeric order: "Parral 2" < "Parral 10".
export function compareParcelaNombre(a: string, b: string): number {
  return a.localeCompare(b, 'es', { numeric: true, sensitivity: 'base' })
}
