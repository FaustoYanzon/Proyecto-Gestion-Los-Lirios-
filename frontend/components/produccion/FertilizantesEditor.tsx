'use client'

import { Plus, Trash2 } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { getInsumos } from '@/lib/api/insumos'

export interface FertilizanteDraft {
  key: string
  insumo_id: string
  dosis: string
}

const field =
  'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#7a1f2c] focus:border-transparent'
const label = 'block text-sm font-medium text-gray-700 mb-1'

// Active insumos of tipo "riego" (shared by the start form and the add modal).
export function useInsumosRiego() {
  return useQuery({
    queryKey: ['insumos', 'riego', 'activos'],
    queryFn: () => getInsumos(true, 'riego'),
    staleTime: 5 * 60_000,
  })
}

export function newDraft(): FertilizanteDraft {
  return { key: `${Date.now()}-${Math.random().toString(36).slice(2)}`, insumo_id: '', dosis: '' }
}

// Returns an error message or null; a row is valid with an insumo and dosis > 0.
export function validateDrafts(rows: FertilizanteDraft[]): string | null {
  if (rows.length === 0) return 'Agregá al menos un fertilizante'
  const ids = new Set<string>()
  for (const r of rows) {
    if (!r.insumo_id) return 'Elegí el fertilizante en cada fila'
    if (!(Number(r.dosis) > 0)) return 'La dosis debe ser mayor a 0'
    if (ids.has(r.insumo_id)) return 'No repitas el mismo fertilizante'
    ids.add(r.insumo_id)
  }
  return null
}

interface Props {
  rows: FertilizanteDraft[]
  onChange: (rows: FertilizanteDraft[]) => void
}

export default function FertilizantesEditor({ rows, onChange }: Props) {
  const { data: insumos = [], isLoading } = useInsumosRiego()

  function update(key: string, patch: Partial<FertilizanteDraft>) {
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  }

  return (
    <div className="space-y-3 pl-4 border-l-2 border-blue-100">
      {rows.map((r) => (
        <div key={r.key} className="grid grid-cols-[1fr_7rem_auto] gap-3 items-end">
          <div>
            <label className={label}>Fertilizante</label>
            <select
              value={r.insumo_id}
              onChange={(e) => update(r.key, { insumo_id: e.target.value })}
              className={field}
            >
              <option value="">{isLoading ? 'Cargando...' : 'Seleccionar...'}</option>
              {insumos.map((i) => (
                <option key={i.id} value={i.id}>{i.nombre} ({i.unidad})</option>
              ))}
            </select>
          </div>
          <div>
            <label className={label}>Dosis (L/ha)</label>
            <input
              type="number" step="0.1" min="0" placeholder="0.0"
              value={r.dosis}
              onChange={(e) => update(r.key, { dosis: e.target.value })}
              className={field}
            />
          </div>
          <button
            type="button"
            onClick={() => onChange(rows.filter((x) => x.key !== r.key))}
            title="Quitar"
            className="p-2 mb-0.5 rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors"
          >
            <Trash2 size={15} />
          </button>
        </div>
      ))}
      {!isLoading && insumos.length === 0 && (
        <p className="text-xs text-gray-400">No hay insumos de tipo riego cargados.</p>
      )}
      <button
        type="button"
        onClick={() => onChange([...rows, newDraft()])}
        className="flex items-center gap-1 text-sm font-medium text-[#7a1f2c] hover:text-[#5a1320]"
      >
        <Plus size={14} /> Agregar fertilizante
      </button>
      <p className="text-xs text-gray-400">El stock se descuenta al guardar (dosis x superficie de la válvula).</p>
    </div>
  )
}
