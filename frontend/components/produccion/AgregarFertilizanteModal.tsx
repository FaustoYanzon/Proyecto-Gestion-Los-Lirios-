'use client'

import { useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { addRiegoFertilizante, riegoErrorDetail } from '@/lib/api/riego'
import { newIdempotencyKey } from '@/lib/idempotency'
import BuzonModal from '@/components/BuzonModal'
import { useInsumosRiego } from './FertilizantesEditor'

const field =
  'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#7a1f2c] focus:border-transparent'

interface Props {
  riegoId: string
  riegoLabel: string
  onClose: () => void
}

// Adds one fertilizer to a riego en curso. The idempotency key lives for this
// modal instance only, so a double click or retry cannot debit stock twice.
export default function AgregarFertilizanteModal({ riegoId, riegoLabel, onClose }: Props) {
  const queryClient = useQueryClient()
  const { data: insumos = [], isLoading } = useInsumosRiego()
  const keyRef = useRef(newIdempotencyKey())
  const submittingRef = useRef(false)
  const [insumoId, setInsumoId] = useState('')
  const [dosis, setDosis] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!insumoId) return setError('Elegí el fertilizante')
    if (!(Number(dosis) > 0)) return setError('La dosis debe ser mayor a 0')
    if (submittingRef.current) return
    submittingRef.current = true
    setSaving(true)
    setError(null)
    try {
      await addRiegoFertilizante(riegoId, {
        insumo_id: insumoId,
        dosis_lt_ha: Number(dosis),
        idempotency_key: keyRef.current,
      })
      queryClient.invalidateQueries({ queryKey: ['riegos-en-curso'] })
      queryClient.invalidateQueries({ queryKey: ['insumos'] })
      onClose()
    } catch (err: unknown) {
      setError(riegoErrorDetail(err, 'No se pudo agregar el fertilizante. Intentá de nuevo.'))
    } finally {
      submittingRef.current = false
      setSaving(false)
    }
  }

  return (
    <BuzonModal title="Agregar fertilizante" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4 p-2">
        <p className="text-sm text-gray-500">{riegoLabel}</p>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Fertilizante</label>
          <select value={insumoId} onChange={(e) => setInsumoId(e.target.value)} className={field}>
            <option value="">{isLoading ? 'Cargando...' : 'Seleccionar...'}</option>
            {insumos.map((i) => (
              <option key={i.id} value={i.id}>{i.nombre} ({i.unidad})</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Dosis (L/ha)</label>
          <input
            type="number" step="0.1" min="0" placeholder="0.0"
            value={dosis} onChange={(e) => setDosis(e.target.value)} className={field}
          />
        </div>
        <p className="text-xs text-gray-400">Se descuenta del stock: dosis x superficie de la válvula.</p>
        {error && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-md">{error}</p>}
        <div className="flex items-center justify-end gap-3 pt-2 border-t border-gray-100">
          <button
            type="button" onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 transition-colors"
          >
            Cancelar
          </button>
          <button
            type="submit" disabled={saving}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#7a1f2c] rounded-md hover:bg-[#5a1320] disabled:opacity-60 transition-colors"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            Agregar
          </button>
        </div>
      </form>
    </BuzonModal>
  )
}
