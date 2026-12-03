'use client'

import { useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { useForm, type Resolver } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import {
  getInsumos,
  registrarMovimiento,
  newIdempotencyKey,
  type InsumoResponse,
  type TipoInsumo,
} from '@/lib/api/insumos'
import { getMaquinas } from '@/lib/api/maquinaria'

const field = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#7a1f2c] focus:border-transparent'
const label = 'block text-sm font-medium text-gray-700 mb-1'
const err = 'mt-1 text-xs text-red-600'

const TIPO_LABELS: Record<TipoInsumo, string> = {
  fitosanitario: 'Fitosanitario',
  vario: 'Vario',
  riego: 'Riego',
}

// Column is Numeric(10,2): up to 8 integer digits, 2 decimals, strictly positive.
// Comma accepted for Argentine-locale keyboards, normalized to a dot before sending.
const CANTIDAD_RE = /^\d{1,8}([.,]\d{1,2})?$/

const schema = z.object({
  tipoInsumo: z.enum(['fitosanitario', 'vario', 'riego']),
  insumoId: z.string().min(1, 'Elegí un insumo'),
  cantidad: z
    .string()
    .trim()
    .refine((v) => CANTIDAD_RE.test(v) && Number(v.replace(',', '.')) > 0, 'Cantidad inválida (máx. 2 decimales, mayor a 0)'),
  fecha: z.string().min(1, 'Requerido'),
  observacion: z.string().optional(),
  destino: z.string().optional(),
  maquinaId: z.string().optional(),
})

type FormData = z.infer<typeof schema>

const today = () => new Date().toISOString().split('T')[0]

export default function MovimientoInsumoForm({
  modo,
  initialInsumo,
  onSuccess,
  onCancel,
}: {
  modo: 'ingreso' | 'egreso'
  initialInsumo?: InsumoResponse
  onSuccess: () => void
  onCancel: () => void
}) {
  const queryClient = useQueryClient()
  const [submitError, setSubmitError] = useState<string | null>(null)
  // One key per logical attempt: a retry of the same payload reuses it, any change rotates it.
  const keyRef = useRef<{ signature: string; key: string } | null>(null)

  const { register, handleSubmit, watch, setValue, setError, formState: { errors, isSubmitting } } = useForm<FormData>({
    resolver: zodResolver(schema) as Resolver<FormData>,
    defaultValues: {
      tipoInsumo: initialInsumo?.tipo ?? (modo === 'egreso' ? 'vario' : 'fitosanitario'),
      insumoId: initialInsumo?.id ?? '',
      cantidad: '',
      fecha: today(),
      observacion: '',
      destino: '',
      maquinaId: '',
    },
  })

  const tipoInsumo = watch('tipoInsumo')
  const insumoId = watch('insumoId')

  const { data: insumos = [], isLoading: loadingInsumos } = useQuery({
    queryKey: ['insumos', 'activos', tipoInsumo],
    queryFn: () => getInsumos(true, tipoInsumo),
  })

  const insumo = useMemo(
    () => insumos.find((i) => i.id === insumoId) ?? (initialInsumo?.id === insumoId ? initialInsumo : undefined),
    [insumos, insumoId, initialInsumo],
  )

  const necesitaMaquina = modo === 'egreso' && !!insumo?.requiere_maquina

  const { data: maquinas = [], isLoading: loadingMaquinas } = useQuery({
    queryKey: ['maquinas', 'activas'],
    queryFn: () => getMaquinas(),
    enabled: necesitaMaquina,
  })

  // Fitosanitarios leave through an aplicación, never a manual egreso (backend rule).
  const tiposDisponibles = (Object.keys(TIPO_LABELS) as TipoInsumo[]).filter(
    (t) => !(modo === 'egreso' && t === 'fitosanitario'),
  )

  async function onSubmit(d: FormData) {
    setSubmitError(null)
    const cantidad = d.cantidad.trim().replace(',', '.')
    const destino = d.destino?.trim() ?? ''
    if (modo === 'egreso') {
      if (necesitaMaquina && !d.maquinaId) {
        setError('maquinaId', { message: 'Elegí la máquina' })
        return
      }
      if (!necesitaMaquina && !destino) {
        setError('destino', { message: 'Indicá dónde se usó (tractor, parcela, etc.)' })
        return
      }
    }

    const payload = {
      tipo: modo,
      cantidad,
      fecha: d.fecha,
      observacion: d.observacion?.trim() || undefined,
      ...(modo === 'egreso' && necesitaMaquina ? { maquina_id: d.maquinaId } : {}),
      ...(modo === 'egreso' && !necesitaMaquina ? { destino } : {}),
    }
    const signature = JSON.stringify([d.insumoId, payload])
    if (keyRef.current?.signature !== signature) {
      keyRef.current = { signature, key: newIdempotencyKey() }
    }

    try {
      await registrarMovimiento(d.insumoId, { ...payload, idempotency_key: keyRef.current.key })
      queryClient.invalidateQueries({ queryKey: ['insumos-admin'] })
      queryClient.invalidateQueries({ queryKey: ['insumos'] })
      queryClient.invalidateQueries({ queryKey: ['insumos-movimientos'] })
      onSuccess()
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
      setSubmitError(typeof detail === 'string' ? detail : 'Error al registrar el movimiento.')
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      <div>
        <label className={label}>Tipo de insumo</label>
        <div className="flex gap-2 flex-wrap">
          {tiposDisponibles.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => {
                setValue('tipoInsumo', t)
                setValue('insumoId', '')
                setValue('maquinaId', '')
              }}
              className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                tipoInsumo === t
                  ? 'bg-[#7a1f2c] text-white'
                  : 'bg-white text-gray-600 border border-gray-300 hover:bg-gray-50'
              }`}
            >
              {TIPO_LABELS[t]}
            </button>
          ))}
        </div>
      </div>

      <div>
        <label className={label}>Insumo</label>
        <select
          {...register('insumoId', { onChange: () => setValue('maquinaId', '') })}
          className={field}
          disabled={loadingInsumos}
        >
          <option value="">{loadingInsumos ? 'Cargando…' : 'Seleccionar insumo…'}</option>
          {insumos.map((i) => (
            <option key={i.id} value={i.id}>{i.nombre} ({i.stock_actual} {i.unidad})</option>
          ))}
        </select>
        {errors.insumoId && <p className={err}>{errors.insumoId.message}</p>}
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className={label}>
            {modo === 'ingreso' ? 'Cantidad a sumar' : 'Cantidad a retirar'}{insumo ? ` (${insumo.unidad})` : ''}
          </label>
          <input type="text" inputMode="decimal" {...register('cantidad')} className={field} placeholder="0.00" />
          {errors.cantidad && <p className={err}>{errors.cantidad.message}</p>}
        </div>
        <div>
          <label className={label}>Fecha</label>
          <input type="date" {...register('fecha')} className={field} />
          {errors.fecha && <p className={err}>{errors.fecha.message}</p>}
        </div>
      </div>

      {modo === 'egreso' && necesitaMaquina && (
        <div>
          <label className={label}>Máquina</label>
          <select {...register('maquinaId')} className={field} disabled={loadingMaquinas}>
            <option value="">{loadingMaquinas ? 'Cargando…' : 'Seleccionar máquina…'}</option>
            {maquinas.map((m) => (
              <option key={m.id} value={m.id}>
                {m.marca} {m.modelo}{m.patente_serie ? ` — ${m.patente_serie}` : ''}
              </option>
            ))}
          </select>
          {errors.maquinaId && <p className={err}>{errors.maquinaId.message}</p>}
        </div>
      )}

      {modo === 'egreso' && !necesitaMaquina && (
        <div>
          <label className={label}>Destino</label>
          <input type="text" maxLength={200} {...register('destino')} className={field} placeholder="Ej: Parral 4, tractor, taller" />
          {errors.destino && <p className={err}>{errors.destino.message}</p>}
        </div>
      )}

      <div>
        <label className={label}>Observación (opcional)</label>
        <input
          type="text"
          {...register('observacion')}
          className={field}
          placeholder={modo === 'ingreso' ? 'Ej: Proveedor X, remito 0001-00012345' : 'Opcional'}
        />
      </div>

      {submitError && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-md">{submitError}</p>}

      <div className="flex items-center justify-end gap-3 pt-2 border-t border-gray-100">
        <button type="button" onClick={onCancel} className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 transition-colors">
          Cancelar
        </button>
        <button type="submit" disabled={isSubmitting} className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#7a1f2c] rounded-md hover:bg-[#5a1320] disabled:opacity-60 transition-colors">
          {isSubmitting && <Loader2 size={14} className="animate-spin" />}
          {modo === 'ingreso' ? 'Registrar ingreso' : 'Registrar egreso'}
        </button>
      </div>
    </form>
  )
}
