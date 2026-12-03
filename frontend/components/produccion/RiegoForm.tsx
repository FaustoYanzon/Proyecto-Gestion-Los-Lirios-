'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { useForm, type Resolver } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Loader2, Droplets } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  calcMm,
  getValvulasReales,
  createRiego,
  updateRiego,
  formatFechaLocal,
  formatHoraLocal,
  hoyArgentina,
  LITROS_POR_HORA_VALVULA,
  riegoErrorDetail,
  type RiegoResponse,
  type TipoRiego,
} from '@/lib/api/riego'
import { formatParcelaLabel } from '@/lib/api/produccion'
import type { ParcelaItem } from '@/lib/api/produccion'
import { newIdempotencyKey } from '@/lib/idempotency'
import TrabajadorSelect from './TrabajadorSelect'
import TipoRiegoSelector, { MantoResumen } from './TipoRiegoSelector'

const schema = z.object({
  fecha_inicio: z.string().min(1, 'Requerido'),
  hora_inicio: z.string().min(1, 'Requerido'),
  fecha_fin: z.string().min(1, 'Requerido'),
  hora_fin: z.string().min(1, 'Requerido'),
  parcela_id: z.string().min(1, 'Requerido'),
  // Required only for goteo / historical manto (checked in onSubmit).
  cabezal: z.string().optional(),
  responsable: z.string().min(1, 'Requerido'),
  responsable_id: z.string().min(1, 'Elegí un trabajador de la lista'),
  fertilizante_nombre: z.string().optional(),
  fertilizante_dosis_lt_ha: z.preprocess(
    (v) => (!v || v === '' ? undefined : Number(v)),
    z.number().positive().optional()
  ),
})

type FormData = z.infer<typeof schema>

interface Props {
  riego?: RiegoResponse
  parcelas: ParcelaItem[]
  onSuccess: () => void
  onCancel: () => void
}

const today = hoyArgentina()

const field =
  'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#7a1f2c] focus:border-transparent'
const label = 'block text-sm font-medium text-gray-700 mb-1'
const err = 'mt-1 text-xs text-red-600'

// inicio/fin llegan del backend en UTC: hay que convertirlos a fecha/hora de
// Argentina, nunca recortar el string ISO crudo (mostraba/reenviaba la hora UTC).
function extractDate(dt: string): string {
  if (!dt) return today
  return formatFechaLocal(dt)
}

function extractTime(dt: string): string {
  if (!dt) return ''
  return formatHoraLocal(dt)
}

export default function RiegoForm({ riego, parcelas, onSuccess, onCancel }: Props) {
  const queryClient = useQueryClient()
  const isEdit = !!riego
  const submittingRef = useRef(false)
  const idempotencyKeyRef = useRef(newIdempotencyKey())
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [conFertilizante, setConFertilizante] = useState(!!riego?.fertilizante_nombre)

  // Válvulas — managed separately as Set since checkboxes need custom handling
  const [selectedValvulas, setSelectedValvulas] = useState<Set<string>>(
    isEdit
      ? new Set((riego.valvula ?? '').split(',').map((v) => v.trim()).filter(Boolean))
      : new Set()
  )
  const [valvulasError, setValvulasError] = useState<string | null>(null)
  const [tipo, setTipo] = useState<TipoRiego>(riego?.tipo ?? 'goteo')
  // Historical manto (valves + cabezal, factor 4) keeps today's form and is
  // never re-converted; new-style manto is whole-parcel with no valves.
  const historico = isEdit && riego.tipo === 'manto' && riego.cabezal != null
  const modoManto = tipo === 'manto' && !historico
  // Fertilizers now live in per-insumo rows (stock-debiting); free text is kept
  // only to edit legacy riegos that have it and no rows.
  const fertRows = riego?.fertilizantes ?? []
  const legacyFert = isEdit && fertRows.length === 0 && !!riego.fertilizante_nombre

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(schema) as Resolver<FormData>,
    defaultValues: isEdit
      ? {
          fecha_inicio: extractDate(riego.inicio),
          hora_inicio: extractTime(riego.inicio),
          fecha_fin: extractDate(riego.fin),
          hora_fin: extractTime(riego.fin),
          parcela_id: riego.parcela_id,
          cabezal: riego.cabezal ?? '',
          responsable: riego.responsable,
          responsable_id: riego.responsable_id ?? '',
          fertilizante_nombre: riego.fertilizante_nombre ?? '',
          fertilizante_dosis_lt_ha: riego.fertilizante_dosis_lt_ha ?? undefined,
        }
      : {
          fecha_inicio: today,
          hora_inicio: '',
          fecha_fin: today,
          hora_fin: '',
          parcela_id: '',
          cabezal: '',
          responsable: '',
          responsable_id: '',
          fertilizante_nombre: '',
        },
  })

  // Catálogo real de válvulas — 57 filas, se trae entero una vez y se filtra
  // client-side por parcela (evita un request por cada cambio de parcela).
  const { data: valvulasReales = [] } = useQuery({
    queryKey: ['valvulas'],
    queryFn: () => getValvulasReales(),
    staleTime: 5 * 60_000,
  })
  const responsableW = watch('responsable')
  const responsableIdW = watch('responsable_id')

  const parcelaIdW = watch('parcela_id')
  const fechaInicioW = watch('fecha_inicio')
  const horaInicioW = watch('hora_inicio')
  const fechaFinW = watch('fecha_fin')
  const horaFinW = watch('hora_fin')

  const valvulasDisponibles = useMemo(
    () => valvulasReales.filter((v) => v.parcela_id === parcelaIdW),
    [valvulasReales, parcelaIdW]
  )
  // El cabezal es un atributo de la válvula, no de la parcela — una misma
  // parcela puede tener válvulas en cabezales distintos (caso real: Parral 2).
  const cabezalesSeleccionados = useMemo(
    () => new Set(valvulasDisponibles.filter((v) => selectedValvulas.has(v.nombre)).map((v) => v.cabezal)),
    [valvulasDisponibles, selectedValvulas]
  )
  const cabezalMixto = cabezalesSeleccionados.size > 1
  const cabezalDerivado = cabezalesSeleccionados.size === 1 ? [...cabezalesSeleccionados][0] : null

  // Manto: active parral/potrero with a surface (the backend enforces the same).
  // Editing a new-style manto always keeps its own parcela selectable: the
  // backend accepts the edit even if that parcela lost its surface since.
  const parcelasManto = parcelas
    .filter((p) =>
      (isEdit && modoManto && p.id === riego.parcela_id) ||
      ((p.id === riego?.parcela_id || p.is_active) &&
        (p.tipo === 'parral' || p.tipo === 'potrero') && Number(p.superficie_ha) > 0))
    .sort((a, b) => a.nombre.localeCompare(b.nombre))
  const parcelaManto = modoManto ? parcelasManto.find((p) => p.id === parcelaIdW) : undefined
  // New manto has no valves x factor: mm/litros are fixed by the server.
  const nValvulasPreview = historico ? riego.n_valvulas : selectedValvulas.size || 1
  const factor = historico ? riego.factor_aplicado : 1
  const preview = calcMm(
    fechaInicioW, horaInicioW, fechaFinW, horaFinW,
    nValvulasPreview, factor,
  )

  // Auto-populate cabezal from the selected válvulas (edit mode keeps the
  // registro's saved cabezal until the user touches the checkboxes again).
  useEffect(() => {
    if (cabezalDerivado != null) setValue('cabezal', String(cabezalDerivado))
  }, [cabezalDerivado, setValue])

  // The parcel lists differ per type, so switching resets the selection.
  function handleTipoChange(next: TipoRiego) {
    if (next === tipo) return
    setTipo(next)
    setValue('parcela_id', '')
    setSelectedValvulas(new Set())
    setValvulasError(null)
    setSubmitError(null)
  }

  // Solo parcelas con al menos una válvula cargada en el catálogo real.
  const parcelaIdsConValvulas = useMemo(() => new Set(valvulasReales.map((v) => v.parcela_id)), [valvulasReales])
  const parralesConRiego = parcelas
    .filter((p) => p.is_active && parcelaIdsConValvulas.has(p.id))
    .sort((a, b) => a.nombre.localeCompare(b.nombre))

  function toggleValvula(v: string) {
    setSelectedValvulas((prev) => {
      const next = new Set(prev)
      next.has(v) ? next.delete(v) : next.add(v)
      return next
    })
    setValvulasError(null)
  }

  async function onSubmit(data: FormData) {
    if (!modoManto && !historico) {
      if (selectedValvulas.size === 0) {
        setValvulasError('Seleccioná al menos una válvula')
        return
      }
      if (cabezalMixto) {
        setValvulasError('Estas válvulas pertenecen a cabezales distintos — cargalas en riegos separados')
        return
      }
    }
    if (submittingRef.current) return
    submittingRef.current = true

    const inicio = `${data.fecha_inicio}T${data.hora_inicio}:00-03:00`
    const fin = `${data.fecha_fin}T${data.hora_fin}:00-03:00`
    const mm = calcMm(data.fecha_inicio, data.hora_inicio, data.fecha_fin, data.hora_fin, 1, factor)?.mm
    // Nombres reales en orden oeste->este (mismo orden que valvulasDisponibles).
    const valvula = valvulasDisponibles
      .filter((v) => selectedValvulas.has(v.nombre))
      .map((v) => v.nombre)
      .join(',')

    const payload = {
      fecha: data.fecha_inicio,
      // Historical manto: parcela/cabezal/valvula are untouched (backend keeps them).
      ...(historico ? {} : { parcela_id: data.parcela_id }),
      // Manto (new style) carries no cabezal, valves or fertirriego. A legacy
      // goteo whose stored valves are positional ("1,2") matches no catalog
      // valve: omit both so the backend keeps the stored values instead of 422
      // (only on the same parcela; a new parcela must pick real valves).
      ...(modoManto || historico || (isEdit && valvula === '' && data.parcela_id === riego.parcela_id)
        ? {}
        : { cabezal: data.cabezal, valvula }),
      tipo,
      inicio,
      fin,
      ...(historico || modoManto ? {} : { mm_aplicados: mm }),
      responsable: data.responsable,
      responsable_id: data.responsable_id,
      ...(modoManto || historico ? {} : {
        fertilizante_nombre: legacyFert && conFertilizante && data.fertilizante_nombre ? data.fertilizante_nombre : undefined,
        fertilizante_dosis_lt_ha: legacyFert && conFertilizante ? data.fertilizante_dosis_lt_ha : undefined,
      }),
    }

    async function attempt() {
      if (isEdit) {
        await updateRiego(riego.id, payload)
      } else {
        await createRiego({ ...payload, parcela_id: data.parcela_id, idempotency_key: idempotencyKeyRef.current })
      }
    }

    try {
      setSubmitError(null)
      await attempt()
      queryClient.invalidateQueries({ queryKey: ['riegos'] })
      onSuccess()
    } catch (e: unknown) {
      const err = e as { response?: unknown }
      // Sin respuesta del servidor (ya después del retry automático del
      // interceptor, ver lib/api.ts) puede significar que la escritura sí
      // llegó y solo se perdió la respuesta en el camino — mismo patrón que
      // el bug de "terminar riego" del 2026-07-27 (confirmado en logs: 200
      // OK del lado del servidor, error falso del lado del cliente). Un
      // reintento más es seguro: las creaciones llevan idempotency_key (el
      // backend deduplica) y las ediciones son un PUT de reemplazo completo
      // (repetirlo dos veces da el mismo resultado final).
      if (!err.response) {
        try {
          await attempt()
          queryClient.invalidateQueries({ queryKey: ['riegos'] })
          onSuccess()
          return
        } catch {
          // Sigue sin funcionar (o ahora sí es un error real) — cae al mensaje de abajo.
        }
      }
      setSubmitError(riegoErrorDetail(e, 'Error al guardar. Intente nuevamente.'))
    } finally {
      submittingRef.current = false
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">

      {/* Goteo o manto — the type of an existing record is not editable */}
      <TipoRiegoSelector value={tipo} onChange={handleTipoChange} disabled={isEdit} />

      {/* Inicio */}
      <div>
        <p className={label}>Inicio del riego</p>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-gray-500 mb-1">Fecha</label>
            <input type="date" {...register('fecha_inicio')} className={field} />
            {errors.fecha_inicio && <p className={err}>{errors.fecha_inicio.message}</p>}
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">Hora</label>
            <input type="time" {...register('hora_inicio')} className={field} />
            {errors.hora_inicio && <p className={err}>{errors.hora_inicio.message}</p>}
          </div>
        </div>
      </div>

      {/* Fin */}
      <div>
        <p className={label}>Fin del riego</p>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-gray-500 mb-1">Fecha</label>
            <input type="date" {...register('fecha_fin')} className={field} />
            {errors.fecha_fin && <p className={err}>{errors.fecha_fin.message}</p>}
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">Hora</label>
            <input type="time" {...register('hora_fin')} className={field} />
            {errors.hora_fin && <p className={err}>{errors.hora_fin.message}</p>}
          </div>
        </div>
      </div>

      {/* Preview duración + mm + litros totales */}
      {preview && modoManto ? (
        <div className="flex items-center gap-3 bg-[#faf6ec] border border-[#e2dbcc] rounded-md px-4 py-3">
          <Droplets size={18} className="text-blue-500 flex-shrink-0" />
          <span className="text-sm text-blue-700 font-medium">{preview.horas}h</span>
        </div>
      ) : preview ? (
        <div className="flex items-center gap-3 bg-[#faf6ec] border border-[#e2dbcc] rounded-md px-4 py-3">
          <Droplets size={18} className="text-blue-500 flex-shrink-0" />
          <div className="text-sm">
            <span className="text-blue-700 font-medium">{preview.horas}h</span>
            <span className="text-blue-400 mx-2">·</span>
            <span className="text-blue-900 font-mono">{preview.mm} mm/válvula</span>
            <span className="text-blue-400 mx-2">→</span>
            <span className="text-blue-900 font-semibold font-mono">
              {preview.litros.toLocaleString('es-AR')} L totales
            </span>
            <span className="text-blue-400 text-xs ml-2">
              ({nValvulasPreview} válvula{nValvulasPreview > 1 ? 's' : ''} × {(LITROS_POR_HORA_VALVULA * factor).toLocaleString('es-AR')} L/ha/h)
            </span>
          </div>
        </div>
      ) : (fechaInicioW && horaInicioW && fechaFinW && horaFinW) ? (
        <p className="text-xs text-red-500">La fecha/hora de fin debe ser posterior al inicio</p>
      ) : null}

      {/* Parcela */}
      <div>
        <label className={label}>Parcela</label>
        {historico ? (
          <select value={riego.parcela_id} disabled className={field}>
            <option value={riego.parcela_id}>
              {formatParcelaLabel(parcelas.find((p) => p.id === riego.parcela_id)?.nombre ?? riego.parcela_id)}
            </option>
          </select>
        ) : (
        <select
          {...register('parcela_id')}
          className={field}
        >
          <option value="">Seleccionar parcela...</option>
          {(modoManto ? parcelasManto : parralesConRiego).map((p) => (
            <option key={p.id} value={p.id}>
              {formatParcelaLabel(p.nombre)}{p.superficie_ha ? ` (${p.superficie_ha} ha)` : ''}
            </option>
          ))}
        </select>
        )}
        {errors.parcela_id && <p className={err}>{errors.parcela_id.message}</p>}
      </div>

      {parcelaManto && <MantoResumen superficieHa={Number(parcelaManto.superficie_ha)} />}

      {/* Cabezal — read-only, derivado de las válvulas elegidas */}
      <input type="hidden" {...register('cabezal')} />
      {!modoManto && !historico && cabezalDerivado != null && !cabezalMixto && (
        <div className="flex items-center gap-2 text-sm text-gray-600">
          <span className="font-medium text-gray-700">Cabezal:</span>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded text-xs font-semibold bg-blue-50 text-blue-700 border border-blue-200">
            Cabezal {cabezalDerivado}
          </span>
        </div>
      )}
      {!modoManto && !historico && cabezalMixto && (
        <p className="text-xs text-red-600">
          Estas válvulas pertenecen a cabezales distintos ({[...cabezalesSeleccionados].sort().join(', ')}) — cargalas en riegos separados.
        </p>
      )}

      {/* Válvulas — checkboxes múltiples */}
      {!modoManto && !historico && (
      <div>
        <label className={label}>Válvulas abiertas</label>
        <div className="flex gap-3 flex-wrap">
          {valvulasDisponibles.map((v) => (
            <label
              key={v.nombre}
              className={`flex items-center gap-2 px-3 py-2 rounded-md border cursor-pointer transition-colors select-none text-sm font-medium ${
                selectedValvulas.has(v.nombre)
                  ? 'bg-[#faf6ec] border-[#7a1f2c] text-[#7a1f2c]'
                  : 'bg-white border-gray-300 text-gray-600 hover:border-gray-400'
              }`}
            >
              <input
                type="checkbox"
                checked={selectedValvulas.has(v.nombre)}
                onChange={() => toggleValvula(v.nombre)}
                className="sr-only"
              />
              Válvula {v.nombre}
              <span className="text-xs text-gray-400">(cab. {v.cabezal})</span>
            </label>
          ))}
          {parcelaIdW && valvulasDisponibles.length === 0 && (
            <p className="text-xs text-gray-400">Esta parcela no tiene válvulas cargadas todavía.</p>
          )}
        </div>
        {valvulasError && <p className={err}>{valvulasError}</p>}
      </div>
      )}

      {/* Responsable */}
      <div>
        <label className={label}>Responsable</label>
        <TrabajadorSelect
          value={responsableW}
          trabajadorId={responsableIdW}
          onChange={(nombre, trabajadorId) => {
            setValue('responsable', nombre)
            setValue('responsable_id', trabajadorId ?? '', { shouldValidate: true })
          }}
          className={field}
          error={errors.responsable?.message}
        />
      </div>

      {/* Fertilizante toggle */}
      {!modoManto && !historico && fertRows.length > 0 && (
        <div className="pl-4 border-l-2 border-blue-100 space-y-1">
          <p className={label}>Fertiriego</p>
          {fertRows.map((f) => (
            <p key={f.id} className="text-sm text-gray-600">
              {f.insumo_nombre} · {f.dosis_lt_ha} L/ha · {f.cantidad.toLocaleString('es-AR')} {f.insumo_unidad} · {formatHoraLocal(f.inicio)}{f.fin ? ` → ${formatHoraLocal(f.fin)}` : ' (en curso)'}
            </p>
          ))}
          <p className="text-xs text-gray-400">Los fertilizantes se gestionan desde &quot;Riegos en curso&quot;.</p>
        </div>
      )}

      {!modoManto && !historico && legacyFert && (
      <div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={conFertilizante}
            onChange={(e) => setConFertilizante(e.target.checked)}
            className="rounded border-gray-300 text-[#7a1f2c] focus:ring-[#7a1f2c]"
          />
          <span className="text-sm font-medium text-gray-700">Con fertiriego</span>
        </label>
      </div>
      )}

      {!modoManto && !historico && legacyFert && conFertilizante && (
        <div className="grid grid-cols-2 gap-4 pl-4 border-l-2 border-blue-100">
          <div>
            <label className={label}>Fertilizante</label>
            <input type="text" placeholder="Nombre del producto" {...register('fertilizante_nombre')} className={field} />
          </div>
          <div>
            <label className={label}>Dosis (L/ha)</label>
            <input type="number" step="0.1" min="0" placeholder="0.0" {...register('fertilizante_dosis_lt_ha')} className={field} />
          </div>
        </div>
      )}

      {submitError && (
        <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-md">{submitError}</p>
      )}

      <div className="flex items-center justify-end gap-3 pt-2 border-t border-gray-100">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 transition-colors"
        >
          Cancelar
        </button>
        <button
          type="submit"
          disabled={isSubmitting}
          className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#7a1f2c] rounded-md hover:bg-[#5a1320] disabled:opacity-60 transition-colors"
        >
          {isSubmitting && <Loader2 size={14} className="animate-spin" />}
          {isEdit ? 'Guardar cambios' : 'Registrar riego'}
        </button>
      </div>
    </form>
  )
}
