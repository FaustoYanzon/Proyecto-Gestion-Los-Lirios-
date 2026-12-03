'use client'

import { useState, useEffect, useCallback } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Pencil, PackagePlus, PackageMinus, History, RotateCcw, Trash2, X, Loader2, Download, AlertTriangle } from 'lucide-react'
import { useForm, type Resolver } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import {
  getInsumos,
  createInsumo,
  updateInsumo,
  type InsumoResponse,
  type UnidadInsumo,
  type TipoInsumo,
} from '@/lib/api/insumos'
import MovimientoInsumoForm from '@/components/inventarios/MovimientoInsumoForm'
import HistorialMovimientos from '@/components/inventarios/HistorialMovimientos'
import { getNecesidadStock } from '@/lib/api/planFitosanitario'
import { useAuthStore } from '@/store/authStore'
import { useCampanaAnio, buildCampanas, campanaToAnio } from '@/store/contextStore'

const TIPO_TABS: { value: TipoInsumo; label: string }[] = [
  { value: 'fitosanitario', label: 'Insumos Fitosanitarios' },
  { value: 'vario', label: 'Insumos Varios' },
  { value: 'riego', label: 'Insumos Riego' },
]
const TIPO_LABELS: Record<TipoInsumo, string> = {
  fitosanitario: 'Fitosanitario',
  vario: 'Vario',
  riego: 'Riego',
}

// aniosAdelante=1: permite ver necesidad de stock de la próxima campaña ya
// planificada, antes de que empiece.
const AVAILABLE_TEMPORADAS = buildCampanas(1).map(campanaToAnio)

function descargarCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const escape = (v: string | number) => {
    const s = String(v)
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const csv = [headers, ...rows].map((r) => r.map(escape).join(';')).join('\n')
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

const field = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#7a1f2c] focus:border-transparent'
const label = 'block text-sm font-medium text-gray-700 mb-1'
const err   = 'mt-1 text-xs text-red-600'

const UNIDAD_VALUES: UnidadInsumo[] = ['lt', 'kg']
const UNIDAD_LABELS: Record<UnidadInsumo, string> = { lt: 'Litros (lt)', kg: 'Kilogramos (kg)' }
const TIPO_VALUES: TipoInsumo[] = ['fitosanitario', 'vario', 'riego']

const schema = z.object({
  nombre: z.string().min(2, 'Mínimo 2 caracteres'),
  unidad: z.enum(UNIDAD_VALUES as [UnidadInsumo, ...UnidadInsumo[]]),
  tipo: z.enum(TIPO_VALUES as [TipoInsumo, ...TipoInsumo[]]),
  categoria: z.string().optional(),
  requiere_maquina: z.boolean(),
  stock_actual: z.coerce.number().min(0, 'Mínimo 0').optional(),
})

type FormData = z.infer<typeof schema>

// ── Modal ─────────────────────────────────────────────────────────────────────

function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  const handleKey = useCallback((e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }, [onClose])
  useEffect(() => {
    document.addEventListener('keydown', handleKey)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', handleKey)
      document.body.style.overflow = ''
    }
  }, [handleKey])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className={`bg-white rounded-xl shadow-xl w-full max-h-[90vh] overflow-y-auto ${wide ? 'max-w-4xl' : 'max-w-md'}`}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <h2 className="text-base font-semibold text-gray-900">{title}</h2>
          <button onClick={onClose} className="p-1 rounded-md text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors">
            <X size={18} />
          </button>
        </div>
        <div className="px-5 py-4">{children}</div>
      </div>
    </div>
  )
}

// ── Insumo form ───────────────────────────────────────────────────────────────

function InsumoForm({
  insumo,
  defaultTipo,
  onSuccess,
  onCancel,
}: {
  insumo?: InsumoResponse
  defaultTipo: TipoInsumo
  onSuccess: () => void
  onCancel: () => void
}) {
  const queryClient = useQueryClient()
  const isEdit = !!insumo
  const [submitError, setSubmitError] = useState<string | null>(null)

  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<FormData>({
    resolver: zodResolver(schema) as Resolver<FormData>,
    defaultValues: isEdit
      ? { nombre: insumo.nombre, unidad: insumo.unidad, tipo: insumo.tipo, categoria: insumo.categoria ?? '', requiere_maquina: insumo.requiere_maquina }
      : { nombre: '', unidad: 'lt', tipo: defaultTipo, categoria: '', requiere_maquina: false, stock_actual: 0 },
  })

  async function onSubmit(data: FormData) {
    try {
      setSubmitError(null)
      if (isEdit) {
        await updateInsumo(insumo.id, { nombre: data.nombre, unidad: data.unidad, tipo: data.tipo, categoria: data.categoria || undefined, requiere_maquina: data.requiere_maquina })
      } else {
        await createInsumo({
          nombre: data.nombre,
          unidad: data.unidad,
          tipo: data.tipo,
          categoria: data.categoria || undefined,
          requiere_maquina: data.requiere_maquina,
          stock_actual: data.stock_actual ?? 0,
        })
      }
      queryClient.invalidateQueries({ queryKey: ['insumos-admin'] })
      queryClient.invalidateQueries({ queryKey: ['insumos'] })
      onSuccess()
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
      setSubmitError(typeof detail === 'string' ? detail : 'Error al guardar el insumo.')
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      <div>
        <label className={label}>Nombre</label>
        <input type="text" {...register('nombre')} className={field} placeholder="Ej: Azufre Micronizado" autoFocus />
        {errors.nombre && <p className={err}>{errors.nombre.message}</p>}
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className={label}>Unidad</label>
          <select {...register('unidad')} className={field}>
            {UNIDAD_VALUES.map((u) => (
              <option key={u} value={u}>{UNIDAD_LABELS[u]}</option>
            ))}
          </select>
        </div>
        <div>
          <label className={label}>Tipo</label>
          <select {...register('tipo')} className={field}>
            {TIPO_VALUES.map((t) => (
              <option key={t} value={t}>{TIPO_LABELS[t]}</option>
            ))}
          </select>
        </div>
      </div>

      {!isEdit && (
        <div>
          <label className={label}>Stock inicial</label>
          <input type="number" step="0.01" min="0" {...register('stock_actual')} className={field} placeholder="0.00" />
        </div>
      )}

      <div>
        <label className={label}>Categoría (opcional)</label>
        <input type="text" {...register('categoria')} className={field} placeholder="Ej: OIDIO, NUTR, HERBICIDA..." />
      </div>

      <label className="flex items-start gap-2 cursor-pointer">
        <input type="checkbox" {...register('requiere_maquina')} className="mt-0.5 h-4 w-4 rounded border-gray-300 accent-[#7a1f2c]" />
        <span className="text-sm text-gray-700">
          Requiere máquina
          <span className="block text-xs text-gray-500">Al retirarlo se debe elegir la máquina (combustible, aceite de motor, etc.).</span>
        </span>
      </label>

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
          {isEdit ? 'Guardar cambios' : 'Crear insumo'}
        </button>
      </div>
    </form>
  )
}

// ── Page ──────────────────────────────────────────────────────────────────────

type VistaInsumos = 'activos' | 'todos' | 'necesidad' | 'historial'

export default function InsumosAdminPage() {
  const [tab, setTab] = useState<TipoInsumo>('fitosanitario')
  const [vista, setVista] = useState<VistaInsumos>('activos')
  const [modal, setModal] = useState<'create' | { edit: InsumoResponse } | { mov: 'ingreso' | 'egreso'; insumo?: InsumoResponse } | { historial: InsumoResponse } | null>(null)
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((s) => s.user)
  const isEncargadoUp = ['super_admin', 'gerencial', 'encargado', 'regador'].includes(currentUser?.role ?? '')
  // Manual egreso is encargado and above (regador can only register ingresos).
  const canEgreso = ['super_admin', 'gerencial', 'encargado'].includes(currentUser?.role ?? '')

  const [temporada, setTemporada] = useCampanaAnio()

  const { data: insumos = [], isLoading } = useQuery({
    queryKey: ['insumos-admin'],
    queryFn: () => getInsumos(),
  })

  const { data: necesidad = [], isLoading: loadingNecesidad } = useQuery({
    queryKey: ['necesidad-stock-fitosanitario', temporada],
    queryFn: () => getNecesidadStock(temporada),
    enabled: tab === 'fitosanitario' && vista === 'necesidad',
  })

  const delTab = insumos.filter((i) => i.tipo === tab)
  const filtered = vista === 'activos' ? delTab.filter((i) => i.is_active) : delTab

  function handleExportCsv() {
    descargarCsv(
      `insumos_${tab}_${new Date().toISOString().slice(0, 10)}.csv`,
      ['Nombre', 'Tipo', 'Categoría', 'Stock actual', 'Unidad', 'Estado'],
      filtered.map((i) => [
        i.nombre,
        TIPO_LABELS[i.tipo],
        i.categoria ?? '',
        i.stock_actual,
        i.unidad,
        i.is_active ? 'Activo' : 'Inactivo',
      ]),
    )
  }

  async function handleDeactivate(i: InsumoResponse) {
    if (!window.confirm(`¿Desactivar "${i.nombre}"? Deja de aparecer como sugerencia al cargar Fitosanitarios.`)) return
    try {
      await updateInsumo(i.id, { is_active: false })
      queryClient.invalidateQueries({ queryKey: ['insumos-admin'] })
      queryClient.invalidateQueries({ queryKey: ['insumos'] })
    } catch {
      alert('Error al desactivar el insumo.')
    }
  }

  async function handleReactivate(i: InsumoResponse) {
    try {
      await updateInsumo(i.id, { is_active: true })
      queryClient.invalidateQueries({ queryKey: ['insumos-admin'] })
      queryClient.invalidateQueries({ queryKey: ['insumos'] })
    } catch {
      alert('Error al reactivar el insumo.')
    }
  }

  const activosTab = delTab.filter((i) => i.is_active).length

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Insumos</h1>
          <p className="text-sm text-gray-500 mt-1">
            {activosTab} activos de {delTab.length} en total en esta pestaña
          </p>
        </div>
        {vista !== 'necesidad' && (
          <div className="flex items-center gap-2 flex-wrap">
            {isEncargadoUp && (
              <button
                onClick={() => setModal({ mov: 'ingreso' })}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 transition-colors"
              >
                <PackagePlus size={16} />
                Registrar ingreso
              </button>
            )}
            {canEgreso && (
              <button
                onClick={() => setModal({ mov: 'egreso' })}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 transition-colors"
              >
                <PackageMinus size={16} />
                Registrar egreso
              </button>
            )}
            {vista !== 'historial' && (
            <button
              onClick={handleExportCsv}
              disabled={filtered.length === 0}
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <Download size={16} />
              Exportar CSV
            </button>
            )}
            {isEncargadoUp && vista !== 'historial' && (
              <button
                onClick={() => setModal('create')}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#7a1f2c] rounded-md hover:bg-[#5a1320] transition-colors"
              >
                <Plus size={16} />
                Nuevo insumo
              </button>
            )}
          </div>
        )}
      </div>

      <div className="flex gap-2 flex-wrap">
        {TIPO_TABS.map((t) => (
          <button
            key={t.value}
            onClick={() => {
              setTab(t.value)
              if (t.value !== 'fitosanitario' && vista === 'necesidad') setVista('activos')
            }}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
              tab === t.value
                ? 'bg-[#7a1f2c] text-white'
                : 'bg-white text-gray-600 border border-gray-300 hover:bg-gray-50'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="flex gap-2">
        {(['activos', 'todos'] as const).map((opt) => (
          <button
            key={opt}
            onClick={() => setVista(opt)}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
              vista === opt
                ? 'bg-[#7a1f2c] text-white'
                : 'bg-white text-gray-600 border border-gray-300 hover:bg-gray-50'
            }`}
          >
            {opt === 'activos' ? 'Activos' : 'Todos'}
          </button>
        ))}
        {tab === 'fitosanitario' && (
          <button
            onClick={() => setVista('necesidad')}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
              vista === 'necesidad'
                ? 'bg-[#7a1f2c] text-white'
                : 'bg-white text-gray-600 border border-gray-300 hover:bg-gray-50'
            }`}
          >
            Necesidad vs. stock
          </button>
        )}
        <button
          onClick={() => setVista('historial')}
          className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
            vista === 'historial'
              ? 'bg-[#7a1f2c] text-white'
              : 'bg-white text-gray-600 border border-gray-300 hover:bg-gray-50'
          }`}
        >
          Historial de movimientos
        </button>
      </div>

      {vista !== 'necesidad' && vista !== 'historial' && (
      <div className="bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 bg-gray-50">
                <th className="text-left px-4 py-3 font-medium text-gray-600">Nombre</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600">Categoría</th>
                <th className="text-right px-4 py-3 font-medium text-gray-600">Stock actual</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600">Estado</th>
                {isEncargadoUp && (
                  <th className="px-4 py-3 font-medium text-gray-600 text-center">Acciones</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {isLoading ? (
                Array.from({ length: 6 }).map((_, i) => (
                  <tr key={i}>
                    {Array.from({ length: isEncargadoUp ? 5 : 4 }).map((_, j) => (
                      <td key={j} className="px-4 py-3">
                        <div className="h-4 bg-gray-200 rounded animate-pulse" />
                      </td>
                    ))}
                  </tr>
                ))
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={isEncargadoUp ? 5 : 4} className="px-4 py-10 text-center text-gray-400">
                    {vista === 'activos' ? 'No hay insumos activos' : 'No hay insumos cargados'}
                  </td>
                </tr>
              ) : (
                filtered.map((i) => (
                  <tr key={i.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3 font-medium text-gray-900 whitespace-nowrap">{i.nombre}</td>
                    <td className="px-4 py-3 text-gray-600">{i.categoria ?? '—'}</td>
                    <td className={`px-4 py-3 text-right font-mono whitespace-nowrap ${i.stock_actual < 0 ? 'text-red-600 font-semibold' : 'text-gray-700'}`}>
                      {i.stock_actual} {i.unidad}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                        i.is_active ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-gray-100 text-gray-500 border border-gray-200'
                      }`}>
                        {i.is_active ? 'Activo' : 'Inactivo'}
                      </span>
                    </td>
                    {isEncargadoUp && (
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-center gap-1">
                          <button
                            onClick={() => setModal({ mov: 'ingreso', insumo: i })}
                            title="Registrar ingreso"
                            className="p-1.5 rounded-md text-gray-400 hover:text-[#7a1f2c] hover:bg-[#fbfaf6] transition-colors"
                          >
                            <PackagePlus size={15} />
                          </button>
                          {canEgreso && i.tipo !== 'fitosanitario' && (
                            <button
                              onClick={() => setModal({ mov: 'egreso', insumo: i })}
                              title="Registrar egreso"
                              className="p-1.5 rounded-md text-gray-400 hover:text-[#7a1f2c] hover:bg-[#fbfaf6] transition-colors"
                            >
                              <PackageMinus size={15} />
                            </button>
                          )}
                          <button
                            onClick={() => setModal({ historial: i })}
                            title="Ver movimientos"
                            className="p-1.5 rounded-md text-gray-400 hover:text-[#7a1f2c] hover:bg-[#fbfaf6] transition-colors"
                          >
                            <History size={15} />
                          </button>
                          <button
                            onClick={() => setModal({ edit: i })}
                            title="Editar"
                            className="p-1.5 rounded-md text-gray-400 hover:text-[#7a1f2c] hover:bg-[#fbfaf6] transition-colors"
                          >
                            <Pencil size={15} />
                          </button>
                          {i.is_active ? (
                            <button
                              onClick={() => handleDeactivate(i)}
                              title="Desactivar"
                              className="p-1.5 rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                            >
                              <Trash2 size={15} />
                            </button>
                          ) : (
                            <button
                              onClick={() => handleReactivate(i)}
                              title="Reactivar"
                              className="p-1.5 rounded-md text-gray-400 hover:text-green-700 hover:bg-green-50 transition-colors"
                            >
                              <RotateCcw size={15} />
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {!isLoading && filtered.length > 0 && (
          <div className="px-4 py-3 border-t border-gray-200 bg-gray-50 text-sm text-gray-400">
            {filtered.length} insumo{filtered.length !== 1 ? 's' : ''}
          </div>
        )}
      </div>
      )}

      {vista === 'historial' && <HistorialMovimientos />}

      {tab === 'fitosanitario' && vista === 'necesidad' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <h2 className="text-base font-semibold text-gray-800">Necesidad de insumos vs. stock</h2>
            <select
              value={temporada}
              onChange={(e) => setTemporada(Number(e.target.value))}
              className="rounded-md border border-gray-300 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {AVAILABLE_TEMPORADAS.map((y) => <option key={y} value={y}>Campaña {y}/{y + 1}</option>)}
            </select>
          </div>

          <div className="bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200 bg-gray-50">
                    <th className="text-left px-4 py-3 font-medium text-gray-600">Insumo</th>
                    <th className="text-right px-4 py-3 font-medium text-gray-600">Pendiente de aplicar</th>
                    <th className="text-right px-4 py-3 font-medium text-gray-600">Stock actual</th>
                    <th className="text-right px-4 py-3 font-medium text-gray-600">Faltante</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {loadingNecesidad ? (
                    <tr><td colSpan={4} className="px-4 py-8 text-center text-gray-400">Cargando…</td></tr>
                  ) : necesidad.length === 0 ? (
                    <tr><td colSpan={4} className="px-4 py-10 text-center text-gray-400">Nada pendiente de comprar para esta temporada.</td></tr>
                  ) : (
                    necesidad.map((n) => (
                      <tr key={n.insumo_id} className={n.faltante > 0 ? 'bg-red-50/60 hover:bg-red-50' : 'hover:bg-gray-50'}>
                        <td className="px-4 py-2.5 font-medium text-gray-800">{n.insumo_nombre}</td>
                        <td className="px-4 py-2.5 text-right font-mono text-gray-700">{n.cantidad_pendiente} {n.unidad}</td>
                        <td className="px-4 py-2.5 text-right font-mono text-gray-700">{n.stock_actual} {n.unidad}</td>
                        <td className="px-4 py-2.5 text-right font-mono">
                          {n.faltante > 0 ? (
                            <span className="flex items-center justify-end gap-1.5 text-red-700 font-semibold">
                              <AlertTriangle size={14} />
                              {n.faltante} {n.unidad}
                            </span>
                          ) : (
                            <span className="text-green-700">alcanza</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {modal === 'create' && (
        <Modal title="Nuevo insumo" onClose={() => setModal(null)}>
          <InsumoForm defaultTipo={tab} onSuccess={() => setModal(null)} onCancel={() => setModal(null)} />
        </Modal>
      )}

      {modal !== null && modal !== 'create' && 'edit' in modal && (
        <Modal title="Editar insumo" onClose={() => setModal(null)}>
          <InsumoForm insumo={modal.edit} defaultTipo={tab} onSuccess={() => setModal(null)} onCancel={() => setModal(null)} />
        </Modal>
      )}

      {modal !== null && modal !== 'create' && 'mov' in modal && (
        <Modal
          title={modal.mov === 'ingreso' ? 'Registrar ingreso de insumo' : 'Registrar egreso de insumo'}
          onClose={() => setModal(null)}
        >
          <MovimientoInsumoForm
            modo={modal.mov}
            initialInsumo={modal.insumo}
            onSuccess={() => setModal(null)}
            onCancel={() => setModal(null)}
          />
        </Modal>
      )}

      {modal !== null && modal !== 'create' && 'historial' in modal && (
        <Modal title={`Movimientos — ${modal.historial.nombre}`} onClose={() => setModal(null)} wide>
          <HistorialMovimientos insumo={modal.historial} />
        </Modal>
      )}
    </div>
  )
}
