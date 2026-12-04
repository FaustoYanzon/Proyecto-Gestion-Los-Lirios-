'use client'

import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, Download } from 'lucide-react'
import { useCampanaAnio } from '@/store/contextStore'
import { useAuthStore } from '@/store/authStore'
import { getParcelas } from '@/lib/api/produccion'
import { compareParcelaNombre, formatParcelaNombreCompleto } from '@/lib/trazabilidadParcela'
import { downloadCartaPdf, getHistorialParcela } from '@/lib/api/trazabilidad'
import MesRangeQuickButtons from '@/components/finanzas/MesRangeQuickButtons'
import ComplianceBanner from '@/components/trazabilidad/ComplianceBanner'
import ParcelaHeader from '@/components/trazabilidad/ParcelaHeader'
import Timeline from '@/components/trazabilidad/Timeline'
import RiegoPorEstado from '@/components/trazabilidad/RiegoPorEstado'
import DestinoResumen from '@/components/trazabilidad/DestinoResumen'
import FotoAlbum from '@/components/trazabilidad/FotoAlbum'
import AnalisisList from '@/components/trazabilidad/AnalisisList'
import EnlacesPublicos from '@/components/trazabilidad/EnlacesPublicos'
import SeccionFicha from '@/components/trazabilidad/SeccionFicha'
import CumplimientoPlan from '@/components/trazabilidad/CumplimientoPlan'

// Mismo orden/campos que finanzas/dashboard/page.tsx y MesRangeQuickButtons.tsx
// (mayo→abril) -- se repite acá en vez de compartir un modulo porque no existe
// uno hoy en el repo para esto (ver plan de la feature).
const MESES_ORDER = [5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3, 4]
const MES_LABELS: Record<number, string> = {
  5: 'May', 6: 'Jun', 7: 'Jul', 8: 'Ago', 9: 'Set', 10: 'Oct',
  11: 'Nov', 12: 'Dic', 1: 'Ene', 2: 'Feb', 3: 'Mar', 4: 'Abr',
}

// Mismo allow-list real de require_encargado_up en el backend (incluye
// regador pese al nombre) -- ver app/api/deps.py.
const PUEDE_EDITAR_ROLES = ['super_admin', 'gerencial', 'encargado', 'regador']

// Gestión de enlaces públicos: sólo gerencial+ (require_gerencial_up).
const PUEDE_GESTIONAR_ENLACES_ROLES = ['super_admin', 'gerencial']

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate()
}

function fmtFecha(d: string): string {
  return d.split('-').reverse().join('/')
}

const selectCls = 'rounded-md border border-gray-300 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#7a1f2c]'

function Numero({ label, valor }: { label: string; valor: React.ReactNode }) {
  return (
    <div className="bg-white rounded-lg border border-gray-200 shadow-sm p-3">
      <p className="text-[11px] font-medium text-gray-500 uppercase tracking-wide">{label}</p>
      <p className="text-xl font-semibold text-gray-900 tabular-nums">{valor}</p>
    </div>
  )
}

export default function TrazabilidadPage() {
  const user = useAuthStore((s) => s.user)
  const puedeEditar = !!user && PUEDE_EDITAR_ROLES.includes(user.role)
  const puedeGestionarEnlaces = !!user && PUEDE_GESTIONAR_ENLACES_ROLES.includes(user.role)

  const [anio, setAnio] = useCampanaAnio()
  const [mesDesdeIdx, setMesDesdeIdx] = useState(0)
  const [mesHastaIdx, setMesHastaIdx] = useState(11)
  const [parcelaId, setParcelaId] = useState('')
  const [enlacesAbierto, setEnlacesAbierto] = useState(false)

  // Reinicia el rango de meses al cambiar de campaña (desde este selector o
  // desde cualquier otro sincronizado). Ajustado durante el render (no en un
  // useEffect) para no disparar cascading renders.
  const [prevAnio, setPrevAnio] = useState(anio)
  if (prevAnio !== anio) {
    setPrevAnio(anio)
    setMesDesdeIdx(0)
    setMesHastaIdx(11)
  }

  const mesDesdeReal = MESES_ORDER[mesDesdeIdx]
  const mesHastaReal = MESES_ORDER[mesHastaIdx]
  const anioDesdeReal = mesDesdeReal >= 5 ? anio : anio + 1
  const anioHastaReal = mesHastaReal >= 5 ? anio : anio + 1
  const desde = `${anioDesdeReal}-${pad(mesDesdeReal)}-01`
  const hasta = `${anioHastaReal}-${pad(mesHastaReal)}-${pad(lastDayOfMonth(anioHastaReal, mesHastaReal))}`

  const { data: parcelas = [] } = useQuery({
    queryKey: ['parcelas'],
    queryFn: getParcelas,
    staleTime: 5 * 60_000,
  })
  // Parrales and potreros (paseros and cabezales have no traceability data).
  // Natural order: Parral 2 < Parral 10. Shown as two groups in the dropdown.
  const { parralesActivos, potrerosActivos } = useMemo(() => {
    const activas = parcelas.filter((p) => p.is_active)
    const porTipo = (tipo: string) =>
      activas.filter((p) => p.tipo === tipo).sort((x, y) => compareParcelaNombre(x.nombre, y.nombre))
    return { parralesActivos: porTipo('parral'), potrerosActivos: porTipo('potrero') }
  }, [parcelas])
  const parcelaSeleccionada = parcelas.find((p) => p.id === parcelaId)

  const queryClient = useQueryClient()
  const { data: historial, isLoading } = useQuery({
    queryKey: ['trazabilidad-historial', parcelaId, desde, hasta],
    queryFn: () => getHistorialParcela(parcelaId, desde, hasta),
    enabled: !!parcelaId,
    staleTime: 30_000,
  })

  function invalidar() {
    queryClient.invalidateQueries({ queryKey: ['trazabilidad-historial', parcelaId] })
  }

  const [descargando, setDescargando] = useState(false)

  async function handleDescargarPdf() {
    if (!historial) return
    setDescargando(true)
    try {
      const blob = await downloadCartaPdf(parcelaId, desde, hasta)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const nombreArchivo = formatParcelaNombreCompleto(historial.parcela_nombre, parcelaSeleccionada?.tipo)
        .replace(/\s+/g, '-')
      a.download = `trazabilidad-${nombreArchivo}-${desde}_${hasta}.pdf`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    } finally {
      setDescargando(false)
    }
  }

  const kgTotal = historial ? historial.cosechas.reduce((acc, c) => acc + Number(c.kg_total), 0) : 0
  const secciones = [
    { id: 'resumen', label: 'Resumen' },
    { id: 'fitosanitarios', label: 'Fitosanitarios' },
    { id: 'riego', label: 'Riego' },
    { id: 'cosecha', label: 'Cosecha y destino' },
    { id: 'fotos-analisis', label: 'Fotos y análisis' },
    ...(puedeGestionarEnlaces ? [{ id: 'enlaces', label: 'Enlaces públicos' }] : []),
  ]

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h1 className="text-2xl font-semibold text-gray-900">Trazabilidad</h1>
      </div>

      <div className="bg-white rounded-lg border border-gray-200 shadow-sm p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor="traz-parcela" className="block text-xs font-medium text-gray-500 mb-1">Parcela</label>
            <select id="traz-parcela" value={parcelaId} onChange={(e) => setParcelaId(e.target.value)} className={selectCls}>
              <option value="">Seleccionar...</option>
              {parralesActivos.length > 0 && (
                <optgroup label="Parrales">
                  {parralesActivos.map((p) => (
                    <option key={p.id} value={p.id}>{formatParcelaNombreCompleto(p.nombre, p.tipo)}</option>
                  ))}
                </optgroup>
              )}
              {potrerosActivos.length > 0 && (
                <optgroup label="Potreros">
                  {potrerosActivos.map((p) => (
                    <option key={p.id} value={p.id}>{formatParcelaNombreCompleto(p.nombre, p.tipo)}</option>
                  ))}
                </optgroup>
              )}
            </select>
          </div>
          <div>
            <label htmlFor="traz-desde" className="block text-xs font-medium text-gray-500 mb-1">Desde</label>
            <select
              id="traz-desde"
              value={mesDesdeIdx}
              onChange={(e) => {
                const v = Number(e.target.value)
                setMesDesdeIdx(v)
                if (v > mesHastaIdx) setMesHastaIdx(v)
              }}
              className={selectCls}
            >
              {MESES_ORDER.map((m, i) => <option key={m} value={i}>{MES_LABELS[m]}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="traz-hasta" className="block text-xs font-medium text-gray-500 mb-1">Hasta</label>
            <select
              id="traz-hasta"
              value={mesHastaIdx}
              onChange={(e) => {
                const v = Number(e.target.value)
                setMesHastaIdx(v)
                if (v < mesDesdeIdx) setMesDesdeIdx(v)
              }}
              className={selectCls}
            >
              {MESES_ORDER.map((m, i) => <option key={m} value={i}>{MES_LABELS[m]}</option>)}
            </select>
          </div>
          <MesRangeQuickButtons
            onApply={(a, d, h) => { setAnio(a); setMesDesdeIdx(d); setMesHastaIdx(h) }}
          />
          {historial && (
            <button
              onClick={handleDescargarPdf}
              disabled={descargando}
              className="flex items-center gap-2 px-3 py-2 text-sm font-medium text-white bg-[#7a1f2c] rounded-md hover:bg-[#5a1320] transition-colors disabled:opacity-50 sm:ml-auto"
            >
              <Download size={15} />
              {descargando ? 'Generando...' : 'Descargar carta (PDF)'}
            </button>
          )}
        </div>
        {parcelaId && (
          <p className="mt-3 text-xs text-gray-500">
            Período: {fmtFecha(desde)} — {fmtFecha(hasta)} · Campaña {anio}/{anio + 1}
          </p>
        )}
      </div>

      {!parcelaId && (
        <div className="text-sm text-gray-400 text-center py-12">
          Elegí una parcela para ver su ficha de trazabilidad.
        </div>
      )}

      {parcelaId && isLoading && (
        <div className="space-y-2">
          {[1, 2, 3].map((i) => <div key={i} className="h-16 bg-gray-100 rounded-lg animate-pulse" />)}
        </div>
      )}

      {parcelaId && historial && (
        <>
          {parcelaSeleccionada && <ParcelaHeader parcela={parcelaSeleccionada} historial={historial} />}

          <nav
            aria-label="Secciones de la ficha"
            className="sticky top-0 z-10 overflow-x-auto bg-white/95 border-b border-gray-200 py-2"
          >
            <ul className="flex gap-1.5 whitespace-nowrap">
              {secciones.map((sec) => (
                <li key={sec.id}>
                  <a
                    href={`#${sec.id}`}
                    className="inline-block rounded-full border border-gray-300 bg-white px-3 py-1 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-[#7a1f2c]"
                  >
                    {sec.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>

          <SeccionFicha id="resumen" titulo="Resumen" descripcion="Carencia de las aplicaciones y números clave del período.">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Numero label="Aplicaciones fito" valor={historial.fitosanitarios.length} />
              <Numero label="Riegos" valor={historial.riegos.length} />
              <Numero label="Cosechas" valor={historial.cosechas.length} />
              <Numero label="Kg cosechados" valor={kgTotal.toLocaleString('es-AR')} />
            </div>
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-gray-700">Carencia (aplicaciones vs cosecha)</h3>
              {historial.compliance_fitosanitarios.length === 0 ? (
                <p className="text-sm text-gray-400 bg-white rounded-lg border border-gray-200 p-4 text-center">
                  Sin aplicaciones en este período.
                </p>
              ) : (
                <ComplianceBanner compliance={historial.compliance_fitosanitarios} />
              )}
            </div>
            <Timeline historial={historial} />
          </SeccionFicha>

          <SeccionFicha
            id="fitosanitarios"
            titulo="Fitosanitarios"
            descripcion="Cumplimiento del plan de la campaña y aplicaciones del período."
          >
            <CumplimientoPlan
              parcelaId={parcelaId}
              temporada={anio}
              variedad={parcelaSeleccionada?.variedad ?? null}
              aplicaciones={historial.fitosanitarios}
              compliance={historial.compliance_fitosanitarios}
            />
          </SeccionFicha>

          <SeccionFicha id="riego" titulo="Riego">
            <RiegoPorEstado items={historial.cumplimiento_riego_por_estado} />
          </SeccionFicha>

          <SeccionFicha id="cosecha" titulo="Cosecha y destino">
            <DestinoResumen items={historial.resumen_destino} />
          </SeccionFicha>

          <SeccionFicha id="fotos-analisis" titulo="Fotos y análisis">
            <FotoAlbum
              parcelaId={parcelaId}
              fotos={historial.fotos}
              puedeEditar={puedeEditar}
              onChanged={invalidar}
            />
            <AnalisisList
              parcelaId={parcelaId}
              analisis={historial.analisis_calidad}
              puedeEditar={puedeEditar}
              onChanged={invalidar}
            />
          </SeccionFicha>

          {puedeGestionarEnlaces && (
            <section id="enlaces" aria-labelledby="enlaces-titulo" className="scroll-mt-16 space-y-3">
              <h2 id="enlaces-titulo" className="text-lg font-semibold text-gray-900">
                <button
                  type="button"
                  onClick={() => setEnlacesAbierto((v) => !v)}
                  aria-expanded={enlacesAbierto}
                  aria-controls="enlaces-contenido"
                  className="flex items-center gap-1.5 rounded focus:outline-none focus:ring-2 focus:ring-[#7a1f2c]"
                >
                  {enlacesAbierto ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                  Enlaces públicos
                  <span className="text-xs font-normal text-gray-500">({enlacesAbierto ? 'ocultar' : 'mostrar'})</span>
                </button>
              </h2>
              <div id="enlaces-contenido" hidden={!enlacesAbierto}>
                {enlacesAbierto && <EnlacesPublicos parcelaId={parcelaId} desde={desde} hasta={hasta} />}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}
