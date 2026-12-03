'use client'

import { useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { ICONS, ICON_SIZE, ICON_STROKE, type IconKey } from '@/lib/icons'
import { formatParcelaNombreCompleto } from '@/lib/trazabilidadParcela'
import { usePaginatedList } from '@/lib/usePaginatedList'
import type { HistorialParcelaResponse } from '@/lib/api/trazabilidad'

type EventoTipo = 'riego' | 'fitosanitario' | 'cosecha' | 'campana'

interface EventoItem {
  id: string
  tipo: EventoTipo
  fecha: string
  titulo: string
  detalle: string
}

function fmt(d: string) {
  return d.split('-').reverse().join('/')
}

// Tareas quedan afuera de este listado cronológico -- ver tareas_resumen mas
// abajo. En una temporada completa son la mayoria de los eventos por lejos
// (poda, jornales varios...) y hacian ilegible la linea de tiempo; riego,
// fitosanitarios, cosecha y campaña son muchos menos registros, se listan
// igual que antes.
function construirEventos(h: HistorialParcelaResponse): EventoItem[] {
  const eventos: EventoItem[] = []

  for (const r of h.riegos) {
    eventos.push({
      id: `riego-${r.id}`,
      tipo: 'riego',
      fecha: r.fecha,
      titulo: r.cabezal == null
        ? `Riego — Manto · ${r.n_valvulas} válv.`
        : `Riego${r.tipo === 'manto' ? ' a manto' : ''} — cabezal ${r.cabezal}, válvula ${r.valvula}`,
      detalle: `${r.mm_aplicados ?? 0} mm · ${Math.round(r.litros_aplicados).toLocaleString('es-AR')} L · ${r.responsable}`,
    })
  }
  for (const f of h.fitosanitarios) {
    eventos.push({
      id: `fito-${f.id}`,
      tipo: 'fitosanitario',
      fecha: f.fecha,
      titulo: `Fitosanitario — ${f.producto_nombre}`,
      detalle: `${f.dosis_por_ha} ${f.unidad ?? ''}/ha · carencia ${f.dias_carencia}d (habilita ${fmt(f.fecha_habilitacion_cosecha)}) · reingreso ${f.dias_reingreso}d (habilita ${fmt(f.fecha_habilitacion_reingreso)}) · ${f.responsable}`,
    })
  }
  for (const c of h.cosechas) {
    eventos.push({
      id: `cosecha-${c.id}`,
      tipo: 'cosecha',
      fecha: c.fecha,
      titulo: `Cosecha — ${c.kg_total.toLocaleString('es-AR')} kg`,
      detalle: `Destino: ${c.destino}${c.comprador ? ` (${c.comprador})` : ''}${c.n_remito ? ` · Remito ${c.n_remito}` : ''}`,
    })
  }
  for (const ci of h.ciclos_campana) {
    eventos.push({
      id: `campana-${ci.id}`,
      tipo: 'campana',
      fecha: ci.fecha_estado,
      titulo: `Ciclo de campaña — ${ci.estado_fenologico}`,
      detalle: ci.rendimiento_kg_ha != null ? `Rendimiento estimado: ${ci.rendimiento_kg_ha} kg/ha` : '',
    })
  }

  return eventos.sort((a, b) => b.fecha.localeCompare(a.fecha))
}

const ICONO_POR_TIPO: Record<EventoTipo, IconKey> = {
  riego: 'riego',
  fitosanitario: 'fitosanitario',
  cosecha: 'cosecha',
  campana: 'campana',
}

// Page numbers to show: first, last, and a window around the current page; null = gap ("…").
function paginasVisibles(actual: number, total: number): (number | null)[] {
  const set = new Set<number>([1, total, actual - 1, actual, actual + 1])
  const paginas = [...set].filter((n) => n >= 1 && n <= total).sort((a, b) => a - b)
  const out: (number | null)[] = []
  paginas.forEach((n, i) => {
    if (i > 0 && n - paginas[i - 1] > 1) out.push(null)
    out.push(n)
  })
  return out
}

// Filter buttons: 'todos' also includes the campaign-cycle events, which have no button of their own.
type FiltroEvento = 'todos' | 'cosecha' | 'fitosanitario' | 'riego'

const PAGE_SIZE_EVENTOS = 5

const FILTROS: { key: FiltroEvento; label: string }[] = [
  { key: 'todos', label: 'Todos' },
  { key: 'cosecha', label: 'Cosecha' },
  { key: 'fitosanitario', label: 'Fito' },
  { key: 'riego', label: 'Riego' },
]

export default function Timeline({ historial }: { historial: HistorialParcelaResponse }) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [filtro, setFiltro] = useState<FiltroEvento>('todos')
  // Memoized: usePaginatedList resets to page 1 whenever the list identity changes.
  const todos = useMemo(() => construirEventos(historial), [historial])
  const cantidades: Record<FiltroEvento, number> = {
    todos: todos.length,
    cosecha: todos.filter((e) => e.tipo === 'cosecha').length,
    fitosanitario: todos.filter((e) => e.tipo === 'fitosanitario').length,
    riego: todos.filter((e) => e.tipo === 'riego').length,
  }
  const eventos = useMemo(
    () => (filtro === 'todos' ? todos : todos.filter((e) => e.tipo === filtro)),
    [todos, filtro],
  )
  const { page, setPage, totalPages, paged } = usePaginatedList(eventos, PAGE_SIZE_EVENTOS)
  const desdeN = eventos.length === 0 ? 0 : (page - 1) * PAGE_SIZE_EVENTOS + 1
  const hastaN = Math.min(page * PAGE_SIZE_EVENTOS, eventos.length)
  const tareas = historial.tareas_resumen

  return (
    <div className="bg-white rounded-lg border border-gray-200 shadow-sm p-4 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-gray-700 mb-3">
          {formatParcelaNombreCompleto(historial.parcela_nombre)} — {eventos.length} evento{eventos.length !== 1 ? 's' : ''}
        </h3>
        <div className="flex flex-wrap gap-2 mb-3" role="group" aria-label="Filtrar eventos por tipo">
          {FILTROS.map((f) => {
            const activo = filtro === f.key
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => setFiltro(f.key)}
                aria-pressed={activo}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  activo
                    ? 'bg-[#7a1f2c] text-white border-[#7a1f2c]'
                    : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
                }`}
              >
                {f.label} <span className={activo ? 'text-white/80' : 'text-gray-400'}>({cantidades[f.key]})</span>
              </button>
            )
          })}
        </div>
        {eventos.length === 0 ? (
          <p className="text-sm text-gray-400 text-center py-8">
            {filtro === 'todos'
              ? 'Sin actividad registrada en el período elegido.'
              : 'Sin eventos de este tipo en el período elegido.'}
          </p>
        ) : (
          <ul className="space-y-2">
            {paged.map((ev) => {
              const Icon = ICONS[ICONO_POR_TIPO[ev.tipo]]
              const expandida = expandedId === ev.id
              return (
                <li key={ev.id} className="border border-gray-100 rounded-md p-3">
                  <button
                    type="button"
                    onClick={() => setExpandedId(expandida ? null : ev.id)}
                    className="w-full flex items-start gap-3 text-left"
                  >
                    <Icon size={ICON_SIZE.control} strokeWidth={ICON_STROKE} className="mt-0.5 text-[#7a1f2c] flex-shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-sm font-medium text-gray-800 truncate">{ev.titulo}</p>
                        <span className="text-xs text-gray-400 flex-shrink-0">{fmt(ev.fecha)}</span>
                      </div>
                      {expandida && ev.detalle && <p className="text-xs text-gray-500 mt-1">{ev.detalle}</p>}
                    </div>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        {eventos.length > PAGE_SIZE_EVENTOS && (
          <nav className="flex flex-wrap items-center justify-between gap-2 mt-3" aria-label="Paginación de eventos">
            <span className="text-xs text-gray-500">{desdeN}–{hastaN} de {eventos.length}</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setPage(page - 1)}
                disabled={page === 1}
                className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-gray-300 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronLeft size={14} /> Anterior
              </button>
              {paginasVisibles(page, totalPages).map((n, i) =>
                n === null ? (
                  <span key={`gap-${i}`} className="px-1 text-xs text-gray-400" aria-hidden="true">…</span>
                ) : (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setPage(n)}
                    aria-label={`Página ${n}`}
                    aria-current={n === page ? 'page' : undefined}
                    className={`min-w-8 px-2 py-1.5 text-xs font-medium rounded-md border transition-colors ${
                      n === page
                        ? 'bg-[#7a1f2c] text-white border-[#7a1f2c]'
                        : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
                    }`}
                  >
                    {n}
                  </button>
                ),
              )}
              <button
                type="button"
                onClick={() => setPage(page + 1)}
                disabled={page === totalPages}
                className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-gray-300 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Siguiente <ChevronRight size={14} />
              </button>
            </div>
          </nav>
        )}
      </div>

      <div className="border-t border-gray-100 pt-3">
        <h3 className="text-sm font-semibold text-gray-700 mb-3">Tareas (resumen)</h3>
        {tareas.length === 0 ? (
          <p className="text-sm text-gray-400 text-center py-4">Sin tareas registradas en el período elegido.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500 border-b border-gray-100">
                  <th className="py-1.5 pr-2 font-medium">Tarea</th>
                  <th className="py-1.5 pr-2 font-medium">Inicio</th>
                  <th className="py-1.5 pr-2 font-medium">Fin</th>
                  <th className="py-1.5 font-medium text-right">Registros</th>
                </tr>
              </thead>
              <tbody>
                {tareas.map((t) => (
                  <tr key={`${t.tarea}-${t.fecha_inicio}`} className="border-b border-gray-50">
                    <td className="py-1.5 pr-2 text-gray-800">{t.tarea}</td>
                    <td className="py-1.5 pr-2 text-gray-500">{fmt(t.fecha_inicio)}</td>
                    <td className="py-1.5 pr-2 text-gray-500">{fmt(t.fecha_fin)}</td>
                    <td className="py-1.5 text-right text-gray-700">{t.registros}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
