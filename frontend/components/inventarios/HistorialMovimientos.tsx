'use client'

import { useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import {
  getInsumos,
  listarMovimientos,
  type InsumoResponse,
  type TipoInsumo,
  type TipoMovimientoStock,
} from '@/lib/api/insumos'

const PAGE_SIZE = 10

const TIPO_MOV_LABELS: Record<TipoMovimientoStock, string> = {
  ingreso: 'Ingreso',
  egreso: 'Egreso',
  egreso_aplicacion: 'Egreso (aplicación)',
  ajuste: 'Ajuste',
}
const TIPO_MOV_STYLES: Record<TipoMovimientoStock, string> = {
  ingreso: 'bg-green-50 text-green-700 border-green-200',
  egreso: 'bg-red-50 text-red-700 border-red-200',
  egreso_aplicacion: 'bg-amber-50 text-amber-700 border-amber-200',
  ajuste: 'bg-gray-100 text-gray-600 border-gray-200',
}

const input = 'rounded-md border border-gray-300 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#7a1f2c] focus:border-transparent'

const CATEGORIA_LABELS: Record<TipoInsumo, string> = {
  fitosanitario: 'Fitosanitario',
  vario: 'Vario',
  riego: 'Riego',
}

function fmtFecha(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${y}`
}

// insumo set => per-insumo detail (same endpoint, filtered by insumo_id).
export default function HistorialMovimientos({ insumo }: { insumo?: InsumoResponse }) {
  const [insumoId, setInsumoId] = useState('')
  const [tipo, setTipo] = useState<'' | TipoMovimientoStock>('')
  const [categoria, setCategoria] = useState<'' | TipoInsumo>('')
  const [desde, setDesde] = useState('')
  const [hasta, setHasta] = useState('')
  const [pageRaw, setPage] = useState(1)

  const { data: insumos = [] } = useQuery({
    queryKey: ['insumos-admin'],
    queryFn: () => getInsumos(),
    enabled: !insumo,
  })
  const { data, isLoading, isError } = useQuery({
    queryKey: ['insumos-movimientos', insumo?.id ?? 'all', insumoId, categoria, tipo, desde, hasta, pageRaw],
    queryFn: () =>
      listarMovimientos({
        insumo_id: insumo?.id ?? (insumoId || undefined),
        tipo: tipo || undefined,
        insumo_tipo: categoria || undefined,
        desde: desde || undefined,
        hasta: hasta || undefined,
        limit: PAGE_SIZE,
        offset: (pageRaw - 1) * PAGE_SIZE,
      }),
    retry: false,
    placeholderData: keepPreviousData,
  })

  const pageRows = data?.items ?? []
  const total = data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const page = Math.min(pageRaw, totalPages)

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        {!insumo && (
          <>
            <select
              value={categoria}
              onChange={(e) => { setCategoria(e.target.value as '' | TipoInsumo); setInsumoId(''); setPage(1) }}
              className={input}
              aria-label="Categoría de insumo"
            >
              <option value="">Todas las categorías</option>
              {(Object.keys(CATEGORIA_LABELS) as TipoInsumo[]).map((c) => (
                <option key={c} value={c}>{CATEGORIA_LABELS[c]}</option>
              ))}
            </select>
            <select value={insumoId} onChange={(e) => { setInsumoId(e.target.value); setPage(1) }} className={input} aria-label="Insumo">
              <option value="">Todos los insumos</option>
              {insumos.filter((i) => !categoria || i.tipo === categoria).map((i) => <option key={i.id} value={i.id}>{i.nombre}</option>)}
            </select>
          </>
        )}
        <select value={tipo} onChange={(e) => { setTipo(e.target.value as '' | TipoMovimientoStock); setPage(1) }} className={input} aria-label="Tipo de movimiento">
          <option value="">Todos los tipos</option>
          {(Object.keys(TIPO_MOV_LABELS) as TipoMovimientoStock[]).map((t) => (
            <option key={t} value={t}>{TIPO_MOV_LABELS[t]}</option>
          ))}
        </select>
        <label className="text-xs text-gray-500 flex flex-col gap-1">
          Desde
          <input type="date" value={desde} onChange={(e) => { setDesde(e.target.value); setPage(1) }} className={input} />
        </label>
        <label className="text-xs text-gray-500 flex flex-col gap-1">
          Hasta
          <input type="date" value={hasta} onChange={(e) => { setHasta(e.target.value); setPage(1) }} className={input} />
        </label>
      </div>

      <div className="bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 bg-gray-50">
                <th className="text-left px-4 py-3 font-medium text-gray-600">Fecha</th>
                {!insumo && <th className="text-left px-4 py-3 font-medium text-gray-600">Insumo</th>}
                <th className="text-left px-4 py-3 font-medium text-gray-600">Tipo</th>
                <th className="text-right px-4 py-3 font-medium text-gray-600">Cantidad</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600">Destino / máquina</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600">Observación</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600">Usuario</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {isLoading ? (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-400">Cargando…</td></tr>
              ) : isError ? (
                <tr><td colSpan={7} className="px-4 py-10 text-center text-red-600">No se pudo cargar el historial.</td></tr>
              ) : pageRows.length === 0 ? (
                <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-400">No hay movimientos</td></tr>
              ) : (
                pageRows.map((m) => {
                  const saleStock = m.tipo === 'egreso' || m.tipo === 'egreso_aplicacion'
                  return (
                    <tr key={m.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-4 py-3 whitespace-nowrap text-gray-700">{fmtFecha(m.fecha)}</td>
                      {!insumo && (
                        <td className="px-4 py-3 font-medium text-gray-900 whitespace-nowrap">
                          {m.insumo_nombre}
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border ${TIPO_MOV_STYLES[m.tipo]}`}>
                          {TIPO_MOV_LABELS[m.tipo]}
                        </span>
                      </td>
                      <td className={`px-4 py-3 text-right font-mono whitespace-nowrap ${saleStock ? 'text-red-600' : 'text-green-700'}`}>
                        {saleStock ? '−' : '+'}{m.cantidad} {m.insumo_unidad}
                      </td>
                      <td className="px-4 py-3 text-gray-600">{m.maquina_nombre ?? m.destino ?? '—'}</td>
                      <td className="px-4 py-3 text-gray-600">{m.observacion ?? '—'}</td>
                      <td className="px-4 py-3 text-gray-600 whitespace-nowrap">{m.created_by_username ?? '—'}</td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
        {!isLoading && total > 0 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-gray-200 bg-gray-50 text-sm text-gray-500">
            <span>
              {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} de {total}
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                className="flex items-center gap-1 px-3 py-1.5 rounded-md border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <ChevronLeft size={14} /> Anterior
              </button>
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                className="flex items-center gap-1 px-3 py-1.5 rounded-md border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Siguiente <ChevronRight size={14} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
