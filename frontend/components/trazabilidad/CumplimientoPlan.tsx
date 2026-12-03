'use client'

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { getAvance, type AvanceItem, type EstadoAvance } from '@/lib/api/planFitosanitario'
import { VARIEDAD_LABELS } from '@/lib/api/produccion'
import type { FitosanitarioResponse } from '@/lib/api/fitosanitarios'
import {
  COMPLIANCE_ESTADO_LABELS, type ComplianceEstado, type ComplianceFitosanitarioItem,
} from '@/lib/api/trazabilidad'
import { MESES, formatNum, ESTADO_AVANCE_UI, ordenCampania } from '@/components/produccion/formato'
import { usePaginatedList } from '@/lib/usePaginatedList'

const PAGE_SIZE = 10

// Same tolerance as the backend avance semantics: green within +-5 %.
const TOLERANCIA_PCT = 5

const COMPLIANCE_CHIP: Record<ComplianceEstado, string> = {
  cumplido: 'bg-green-50 text-green-700 border border-green-200',
  incumplido: 'bg-red-50 text-red-700 border border-red-200',
  pendiente: 'bg-amber-50 text-amber-700 border border-amber-200',
}

function fmtFecha(d: string): string {
  return d.split('-').reverse().join('/')
}

const normNombre = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()

// Local view state: shared ESTADO_AVANCE_UI (Produccion screen) stays untouched.
type EstadoVista = EstadoAvance | 'por_venir'

const POR_VENIR_CHIP = 'bg-gray-100 text-gray-600 border border-gray-200'

interface FilaProducto {
  key: string
  insumoId: string | null
  nombre: string
  unidad: string | null
  meses: AvanceItem[]
  planTotal: number | null
  aplicadoTotal: number
  pct: number | null
  estado: EstadoVista
  planificado: boolean
  aplicaciones: FitosanitarioResponse[]
}

// Product-level state from campaign totals (same dose semantics as the month rows).
// plan = sum of plan months already due; hasPlan = product has plan in any month.
function estadoProducto(
  plan: number, aplicado: number, hasPlan: boolean,
): { pct: number | null; estado: EstadoVista } {
  if (!hasPlan) return { pct: null, estado: 'no_planificado' }
  // Plan exists but nothing is due yet: never red. Early applications are
  // 'De mas' because they exceed the (zero) counted plan.
  if (plan <= 0) return { pct: null, estado: aplicado > 0 ? 'exceso' : 'por_venir' }
  const pct = (aplicado / plan) * 100
  if (aplicado <= 0) return { pct, estado: 'pendiente' }
  if (pct < 100 - TOLERANCIA_PCT) return { pct, estado: 'bajo' }
  if (pct > 100 + TOLERANCIA_PCT) return { pct, estado: 'exceso' }
  return { pct, estado: 'ok' }
}

// Problems first (sin aplicar / por debajo), then de mas / no planificado, then en plan.
const PRIORIDAD: Record<EstadoVista, number> = { pendiente: 0, bajo: 0, exceso: 1, no_planificado: 1, ok: 2, por_venir: 3 }

type Filtro = 'todos' | 'problema' | 'ok' | 'otro' | 'venir'
const FILTROS: { id: Filtro; label: string }[] = [
  { id: 'todos', label: 'Todos' },
  { id: 'problema', label: 'Por debajo o sin aplicar' },
  { id: 'ok', label: 'En plan' },
  { id: 'otro', label: 'De más o no planificado' },
  { id: 'venir', label: 'Por venir' },
]

function cumpleFiltro(e: EstadoVista, f: Filtro): boolean {
  if (f === 'todos') return true
  if (f === 'venir') return e === 'por_venir'
  if (f === 'problema') return e === 'pendiente' || e === 'bajo'
  if (f === 'ok') return e === 'ok'
  return e === 'exceso' || e === 'no_planificado'
}

function EstadoChip({ estado }: { estado: EstadoVista }) {
  const ui = estado === 'por_venir' ? { label: 'Por venir', chip: POR_VENIR_CHIP } : ESTADO_AVANCE_UI[estado]
  return (
    <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${ui.chip}`}>
      {ui.label}
    </span>
  )
}

// Plan vs applied per producto (accordion) for one parcela and campaña, with
// that product's aplicaciones of the period inside. Different from
// ComplianceBanner (carencia vs cosecha).
// Matching of historial applications to plan products: by insumo_id when the
// application has one, otherwise by exact producto_nombre (trimmed, case-insensitive).
export default function CumplimientoPlan({
  parcelaId, temporada, variedad, aplicaciones, compliance,
}: {
  parcelaId: string
  temporada: number
  variedad: string | null
  aplicaciones: FitosanitarioResponse[]
  compliance: ComplianceFitosanitarioItem[]
}) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['plan-avance', temporada, 'parcela-ficha', parcelaId],
    queryFn: () => getAvance(temporada, undefined, undefined, parcelaId),
    staleTime: 60_000,
  })

  // Lazy init keeps render pure. Campaña runs May -> April.
  const [hoy] = useState(() => new Date())
  const mesActual = hoy.getMonth() + 1
  const campanaActual = mesActual >= 5 ? hoy.getFullYear() : hoy.getFullYear() - 1
  // Last campaign-order index (May = 0) whose plan already counts.
  const corte = temporada < campanaActual ? 11 : temporada === campanaActual ? ordenCampania(mesActual) : -1

  const [filtro, setFiltro] = useState<Filtro>('todos')
  const [abiertos, setAbiertos] = useState<Set<string>>(new Set())

  const complianceById = useMemo(() => {
    const m = new Map<string, ComplianceEstado>()
    for (const c of compliance) m.set(c.fitosanitario_id, c.estado)
    return m
  }, [compliance])

  const filas = useMemo<FilaProducto[]>(() => {
    const items = (data ?? []).filter((a) => !variedad || a.variedad === variedad)
    const porId = new Map<string, FilaProducto>()
    const porNombre = new Map<string, FilaProducto>()

    for (const it of items) {
      let fila = porId.get(it.insumo_id)
      if (!fila) {
        fila = {
          key: it.insumo_id, insumoId: it.insumo_id, nombre: it.insumo_nombre, unidad: it.unidad,
          meses: [], planTotal: null, aplicadoTotal: 0, pct: null, estado: 'no_planificado', planificado: false, aplicaciones: [],
        }
        porId.set(it.insumo_id, fila)
        porNombre.set(normNombre(it.insumo_nombre), fila)
      }
      fila.meses.push(it)
      if (it.dosis_plan !== null) {
        fila.planificado = true
        // Only months already due count towards the plan total.
        if (ordenCampania(it.mes) <= corte) fila.planTotal = (fila.planTotal ?? 0) + Number(it.dosis_plan)
      }
      // Applied counts in full, including early applications of future months.
      fila.aplicadoTotal += Number(it.dosis_aplicada_promedio)
    }

    // Applications of the period; those without a plan row become their own row.
    for (const ap of aplicaciones) {
      let fila = (ap.insumo_id && porId.get(ap.insumo_id)) || porNombre.get(normNombre(ap.producto_nombre))
      if (!fila) {
        fila = {
          key: ap.insumo_id ?? `n:${normNombre(ap.producto_nombre)}`, insumoId: ap.insumo_id,
          nombre: ap.producto_nombre, unidad: ap.unidad,
          meses: [], planTotal: null, aplicadoTotal: 0, pct: null, estado: 'no_planificado', planificado: false, aplicaciones: [],
        }
        if (ap.insumo_id) porId.set(ap.insumo_id, fila)
        porNombre.set(normNombre(ap.producto_nombre), fila)
      }
      fila.aplicaciones.push(ap)
    }

    const unicas = Array.from(new Set([...porId.values(), ...porNombre.values()]))
    for (const f of unicas) {
      f.meses.sort((a, b) => ordenCampania(a.mes) - ordenCampania(b.mes))
      f.aplicaciones.sort((a, b) => b.fecha.localeCompare(a.fecha))
      // Applied-but-unplanned rows built only from historial have no month data.
      if (f.meses.length === 0) f.aplicadoTotal = 0
      const { pct, estado } = estadoProducto(f.planTotal ?? 0, f.aplicadoTotal, f.planificado)
      f.pct = pct
      f.estado = f.meses.length === 0 ? 'no_planificado' : estado
    }
    return unicas.sort(
      (a, b) =>
        PRIORIDAD[a.estado] - PRIORIDAD[b.estado] || a.nombre.localeCompare(b.nombre, 'es'),
    )
  }, [data, variedad, aplicaciones, corte])

  const conteos = useMemo(() => {
    const c: Record<Filtro, number> = { todos: filas.length, problema: 0, ok: 0, otro: 0, venir: 0 }
    for (const f of filas) {
      if (cumpleFiltro(f.estado, 'problema')) c.problema++
      else if (f.estado === 'ok') c.ok++
      else if (f.estado === 'por_venir') c.venir++
      else c.otro++
    }
    return c
  }, [filas])

  const visibles = useMemo(() => filas.filter((f) => cumpleFiltro(f.estado, filtro)), [filas, filtro])
  const { page, setPage, totalPages, paged } = usePaginatedList(visibles, PAGE_SIZE)

  const planificados = filas.filter((f) => f.planificado && f.estado !== 'por_venir').length
  const enPlan = conteos.ok
  const variedadLabel = variedad ? (VARIEDAD_LABELS[variedad] ?? variedad) : null
  const sinPlan = !isLoading && !isError && !(data ?? []).some((a) => !variedad || a.variedad === variedad)

  function toggle(key: string) {
    setAbiertos((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  return (
    <div className="bg-white rounded-lg border border-gray-200 shadow-sm p-4 space-y-3" data-testid="cumplimiento-plan">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-700">
          Cumplimiento del plan · Campaña {temporada}/{temporada + 1}
        </h3>
        {!isLoading && !isError && filas.length > 0 && (
          <p className="text-sm text-gray-700 font-medium">
            {enPlan} de {planificados} productos en plan a la fecha ·{aplicaciones.length} aplicación{aplicaciones.length !== 1 ? 'es' : ''} en el período
          </p>
        )}
      </div>

      {isLoading ? (
        <div className="h-16 bg-gray-100 rounded-lg animate-pulse" />
      ) : isError ? (
        <p className="text-sm text-red-600" role="alert">No se pudo cargar el cumplimiento del plan.</p>
      ) : filas.length === 0 ? (
        <p className="text-sm text-gray-400 text-center py-6">
          {aplicaciones.length === 0 && sinPlan
            ? 'Sin aplicaciones en este período.'
            : 'Sin datos de productos.'}
          {sinPlan && (
            <span className="block mt-1">
              {variedadLabel
                ? `Esta parcela no tiene plan fitosanitario cargado para la variedad ${variedadLabel} en esta campaña.`
                : 'Esta parcela no tiene plan fitosanitario cargado en esta campaña.'}
            </span>
          )}
        </p>
      ) : (
        <>
          {sinPlan && (
            <p className="text-xs text-gray-500">
              {variedadLabel
                ? `Esta parcela no tiene plan fitosanitario cargado para la variedad ${variedadLabel} en esta campaña.`
                : 'Esta parcela no tiene plan fitosanitario cargado en esta campaña.'}
            </p>
          )}

          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filtrar por estado">
            {FILTROS.filter((f) => f.id !== 'venir' || conteos.venir > 0).map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={filtro === f.id}
                onClick={() => setFiltro(f.id)}
                className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors focus:outline-none focus:ring-2 focus:ring-[#7a1f2c] ${
                  filtro === f.id
                    ? 'bg-[#7a1f2c] text-white border-[#7a1f2c]'
                    : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
                }`}
              >
                {f.label} ({conteos[f.id]})
              </button>
            ))}
          </div>

          {visibles.length === 0 ? (
            <p className="text-sm text-gray-400 text-center py-6">Ningún producto con este estado.</p>
          ) : (
            <ul className="divide-y divide-gray-100 border border-gray-100 rounded-md">
              {paged.map((f) => {
                const abierto = abiertos.has(f.key)
                const u = f.unidad ? `${f.unidad}/ha` : '/ha'
                const panelId = `fito-${f.key}`
                return (
                  <li key={f.key}>
                    <button
                      type="button"
                      onClick={() => toggle(f.key)}
                      aria-expanded={abierto}
                      aria-controls={panelId}
                      className="w-full flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-left hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-[#7a1f2c]"
                    >
                      <ChevronDown
                        size={16}
                        className={`flex-shrink-0 text-gray-400 transition-transform ${abierto ? '' : '-rotate-90'}`}
                        aria-hidden
                      />
                      <span className="flex-1 min-w-[8rem] text-sm font-medium text-gray-800">{f.nombre}</span>
                      <span className="text-xs text-gray-600 tabular-nums">
                        Plan {f.planTotal !== null ? formatNum(f.planTotal, 2) : '—'} · Aplicado {formatNum(f.aplicadoTotal, 2)} {u}
                      </span>
                      <span className="text-xs text-gray-700 font-medium tabular-nums w-12 text-right">
                        {f.pct !== null ? `${formatNum(f.pct, 0)} %` : '—'}
                      </span>
                      <EstadoChip estado={f.estado} />
                      <span className="text-xs text-gray-500 whitespace-nowrap">
                        {f.aplicaciones.length} aplicación{f.aplicaciones.length !== 1 ? 'es' : ''}
                      </span>
                    </button>

                    {abierto && (
                      <div id={panelId} className="px-3 pb-3 space-y-4 bg-gray-50/50">
                        <div>
                          <h4 className="text-xs font-semibold text-gray-600 mt-2 mb-1">Plan por mes</h4>
                          {f.meses.length === 0 ? (
                            <p className="text-xs text-gray-400">Sin plan ni aplicado de este producto en la campaña.</p>
                          ) : (
                            <div className="overflow-x-auto">
                              <table className="w-full text-xs min-w-[28rem]">
                                <thead>
                                  <tr className="text-left text-gray-500 border-b border-gray-200">
                                    <th className="py-1 pr-2 font-medium">Mes</th>
                                    <th className="py-1 pr-2 font-medium text-right">Plan</th>
                                    <th className="py-1 pr-2 font-medium text-right">Aplicado</th>
                                    <th className="py-1 pr-2 font-medium text-right">%</th>
                                    <th className="py-1 font-medium">Estado</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {f.meses.map((m) => {
                                    const vencido = ordenCampania(m.mes) <= corte
                                    return (
                                    <tr key={m.mes} className="border-b border-gray-100" data-estado={vencido ? m.estado : 'por_venir'}>
                                      <td className="py-1 pr-2 text-gray-700">{MESES[m.mes - 1]}</td>
                                      <td className="py-1 pr-2 text-right text-gray-700 tabular-nums">
                                        {m.dosis_plan !== null ? `${formatNum(m.dosis_plan, 2)} ${u}` : '—'}
                                      </td>
                                      <td className="py-1 pr-2 text-right text-gray-700 tabular-nums">
                                        {formatNum(m.dosis_aplicada_promedio, 2)} {u}
                                      </td>
                                      <td className="py-1 pr-2 text-right text-gray-700 tabular-nums">
                                        {vencido && m.porcentaje !== null ? `${formatNum(m.porcentaje, 0)} %` : '—'}
                                      </td>
                                      <td className="py-1">
                                        {vencido ? (
                                          <EstadoChip estado={m.estado} />
                                        ) : (
                                          <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${POR_VENIR_CHIP}`}>
                                            Aún no corresponde
                                          </span>
                                        )}
                                      </td>
                                    </tr>
                                    )
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>

                        <div>
                          <h4 className="text-xs font-semibold text-gray-600 mb-1">
                            Aplicaciones del período ({f.aplicaciones.length})
                          </h4>
                          {f.aplicaciones.length === 0 ? (
                            <p className="text-xs text-gray-400">Sin aplicaciones en este período.</p>
                          ) : (
                            <div className="overflow-x-auto">
                              <table className="w-full text-xs min-w-[40rem]">
                                <thead>
                                  <tr className="text-left text-gray-500 border-b border-gray-200">
                                    <th className="py-1 pr-2 font-medium">Fecha</th>
                                    <th className="py-1 pr-2 font-medium text-right">Dosis/ha</th>
                                    <th className="py-1 pr-2 font-medium">Carencia</th>
                                    <th className="py-1 pr-2 font-medium">Reingreso</th>
                                    <th className="py-1 pr-2 font-medium">Estado</th>
                                    <th className="py-1 font-medium">Responsable</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {f.aplicaciones.map((ap) => {
                                    const est = complianceById.get(ap.id)
                                    return (
                                      <tr key={ap.id} className="border-b border-gray-100">
                                        <td className="py-1 pr-2 text-gray-700">{fmtFecha(ap.fecha)}</td>
                                        <td className="py-1 pr-2 text-right text-gray-700 tabular-nums">
                                          {formatNum(ap.dosis_por_ha, 2)} {ap.unidad ? `${ap.unidad}/ha` : '/ha'}
                                        </td>
                                        <td className="py-1 pr-2 text-gray-700">
                                          {ap.dias_carencia} d · habilita {fmtFecha(ap.fecha_habilitacion_cosecha)}
                                        </td>
                                        <td className="py-1 pr-2 text-gray-700">
                                          {ap.dias_reingreso} d · habilita {fmtFecha(ap.fecha_habilitacion_reingreso)}
                                        </td>
                                        <td className="py-1 pr-2">
                                          {est ? (
                                            <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${COMPLIANCE_CHIP[est]}`}>
                                              {COMPLIANCE_ESTADO_LABELS[est]}
                                            </span>
                                          ) : '—'}
                                        </td>
                                        <td className="py-1 text-gray-700">{ap.responsable}</td>
                                      </tr>
                                    )
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}

          {visibles.length > PAGE_SIZE && (
            <div className="flex items-center justify-between text-sm">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                className="flex items-center gap-1 px-3 py-1.5 rounded-md text-gray-600 border border-gray-200 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronLeft size={14} /> Anterior
              </button>
              <span className="text-xs text-gray-500">
                {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, visibles.length)} de {visibles.length}
              </span>
              <button
                type="button"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                className="flex items-center gap-1 px-3 py-1.5 rounded-md text-gray-600 border border-gray-200 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                Siguiente <ChevronRight size={14} />
              </button>
            </div>
          )}

          <p className="text-[11px] text-gray-400">
            {temporada < campanaActual
              ? 'Campaña finalizada: plan y aplicado de los 12 meses.'
              : temporada === campanaActual
                ? `Plan contado hasta ${MESES[mesActual - 1]} de la campaña actual; los meses siguientes figuran como "Aún no corresponde".`
                : 'Campaña futura: todavía no cuenta ningún mes del plan.'}
            {' '}Estado: rojo si aplicó menos del plan, verde dentro de ±5 %, azul si aplicó de más o fuera del plan, gris si todavía no corresponde. Las aplicaciones listadas son las del período elegido.
          </p>
        </>
      )}
    </div>
  )
}
