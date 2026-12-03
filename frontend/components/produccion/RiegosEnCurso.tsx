'use client'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Droplets, Timer, ArrowRight, FlaskConical, Plus } from 'lucide-react'
import {
  getRiegosEnCurso, terminarRiego, terminarRiegoFertilizante, calcEnCurso, formatHoraLocal, riegoErrorDetail,
  type RiegoEnCurso,
} from '@/lib/api/riego'
import BuzonModal from '@/components/BuzonModal'
import AgregarFertilizanteModal from './AgregarFertilizanteModal'

function formatTranscurrido(horas: number): string {
  const totalMin = Math.floor(horas * 60)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return `${h}h ${m.toString().padStart(2, '0')}m`
}

interface FilaProps {
  r: RiegoEnCurso
  conBoton: boolean
  parcelaNombre: (id: string) => string
  terminandoId: string | null
  onTerminar: (id: string, horas: number, litros: number | null) => void
  onAgregarFert: (r: RiegoEnCurso) => void
  onTerminarFert: (riegoId: string, fertId: string, nombre: string) => void
  terminandoFertId: string | null
}

// Definido a nivel de módulo (no dentro de RiegosEnCurso) -- una función
// componente declarada dentro del render de otro componente crea una
// identidad nueva en cada render, forzando remounts innecesarios.
function Fila({
  r, conBoton, parcelaNombre, terminandoId, onTerminar, onAgregarFert, onTerminarFert, terminandoFertId,
}: FilaProps) {
  const { horas, litros: litrosCalc } = calcEnCurso(r.inicio, r.n_valvulas, r.factor_aplicado)
  // Every manto (even one started with the old valve rule): the server credits its
  // fixed mm when it finishes, so no litros are estimated from the elapsed time.
  const esManto = r.tipo === 'manto'
  const litros = esManto ? null : litrosCalc
  const esGoteo = r.tipo === 'goteo'
  const ferts = r.fertilizantes ?? []
  return (
    <div className="bg-[#faf6ec] border border-[#e2dbcc] rounded-md px-4 py-3">
    <div className="flex items-center justify-between gap-4">
      <div className="flex items-center gap-3 min-w-0">
        <Droplets size={18} className="text-blue-500 flex-shrink-0" />
        <div className="text-sm min-w-0">
          <p className="font-medium text-gray-900 truncate">
            {r.cabezal == null
              ? `${parcelaNombre(r.parcela_id)} - Manto · ${r.n_valvulas} válv.`
              : `Cabezal ${r.cabezal} - ${parcelaNombre(r.parcela_id)} - V${(r.valvula ?? '').split(',').join('+')}`}
            {r.tipo === 'manto' && r.cabezal != null && <span className="ml-2 text-xs font-semibold text-amber-700">Manto</span>}
          </p>
          <p className="text-blue-700 font-mono">
            {formatTranscurrido(horas)}
            <span className="text-gray-400 font-sans ml-2">{r.responsable}</span>
          </p>
        </div>
      </div>
      {conBoton && (
        <button
          onClick={() => onTerminar(r.id, horas, litros)}
          disabled={terminandoId === r.id}
          className="flex-shrink-0 px-3 py-1.5 text-sm font-medium text-white bg-[#7a1f2c] rounded-md hover:bg-[#5a1320] disabled:opacity-60 transition-colors"
        >
          Terminar
        </button>
      )}
    </div>
    {esGoteo && (ferts.length > 0 || (!ferts.length && r.fertilizante_nombre) || conBoton) && (
      <div className="mt-2 pt-2 border-t border-[#e2dbcc] space-y-1.5">
        {ferts.length === 0 && r.fertilizante_nombre && (
          <p className="text-xs text-gray-600 flex items-center gap-1.5">
            <FlaskConical size={13} className="text-emerald-600" /> {r.fertilizante_nombre}
          </p>
        )}
        {ferts.map((f) => (
          <div key={f.id} className="flex items-center justify-between gap-3 text-xs">
            <p className="flex items-center gap-1.5 min-w-0 text-gray-700">
              <FlaskConical size={13} className={f.fin ? 'text-gray-400' : 'text-emerald-600'} />
              <span className="truncate">
                {f.insumo_nombre} · {f.dosis_lt_ha} L/ha · {f.cantidad.toLocaleString('es-AR')} {f.insumo_unidad}
              </span>
              <span className="font-mono text-gray-500 whitespace-nowrap">
                {formatHoraLocal(f.inicio)}{f.fin ? ` → ${formatHoraLocal(f.fin)}` : ' → en curso'}
              </span>
            </p>
            {!f.fin && conBoton && (
              <button
                onClick={() => onTerminarFert(r.id, f.id, f.insumo_nombre)}
                disabled={terminandoFertId === f.id}
                className="flex-shrink-0 px-2.5 py-1 text-xs font-medium text-[#7a1f2c] bg-white border border-[#7a1f2c] rounded-md hover:bg-[#fbfaf6] disabled:opacity-60 transition-colors"
              >
                Terminar
              </button>
            )}
          </div>
        ))}
        {conBoton && (
          <button
            onClick={() => onAgregarFert(r)}
            className="flex items-center gap-1 text-xs font-medium text-[#7a1f2c] hover:text-[#5a1320]"
          >
            <Plus size={13} /> Agregar fertilizante
          </button>
        )}
      </div>
    )}
    </div>
  )
}

interface Props {
  parcelaNombre: (id: string) => string
  showTerminar?: boolean
  // Ruta a "Iniciar riego" — si se pasa, el estado vacío muestra un CTA en
  // vez de desaparecer del todo (antes el panel era invisible si nadie
  // había iniciado un riego nunca, y la función quedaba sin descubrir).
  iniciarHref?: string
  // Igual que Alertas: muestra solo el primero + cuántos hay, y al
  // clickear abre un panel con todos. Pensado para el Inicio, donde varios
  // riegos en curso a la vez ocupaban demasiado lugar. La página de Riego
  // sigue mostrando la lista completa siempre (collapsed=false).
  collapsed?: boolean
}

export default function RiegosEnCurso({
  parcelaNombre, showTerminar = true, iniciarHref, collapsed = false,
}: Props) {
  const queryClient = useQueryClient()
  const [terminandoId, setTerminandoId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [terminandoFertId, setTerminandoFertId] = useState<string | null>(null)
  const [agregarA, setAgregarA] = useState<RiegoEnCurso | null>(null)

  // Refetch cada 30s para detectar riegos iniciados/cerrados por otros
  // usuarios — el cronómetro en pantalla es puramente client-side (no hace
  // falta pegarle al servidor cada segundo para eso).
  const { data: enCurso = [] } = useQuery({
    queryKey: ['riegos-en-curso'],
    queryFn: getRiegosEnCurso,
    refetchInterval: 30_000,
  })

  const [, setTick] = useState(0)
  useEffect(() => {
    if (enCurso.length === 0) return
    const t = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [enCurso.length])

  if (enCurso.length === 0) {
    if (!iniciarHref) return null
    return (
      <Link
        href={iniciarHref}
        className="flex items-center justify-between gap-3 bg-white rounded-lg border border-gray-200 shadow-sm p-4 hover:border-[#7a1f2c] transition-colors"
      >
        <span className="flex items-center gap-2 text-sm text-[#5a544c]">
          <Timer size={16} className="text-blue-600 flex-shrink-0" />
          Sin riegos en curso — Iniciar uno
        </span>
        <ArrowRight size={15} className="text-[#a09584] flex-shrink-0" />
      </Link>
    )
  }

  async function handleTerminar(id: string, horas: number, litros: number | null) {
    if (!window.confirm(
      litros == null
        ? `¿Terminar este riego? Se va a registrar ${formatTranscurrido(horas)} de riego.`
        : `¿Terminar este riego? Se va a registrar ${formatTranscurrido(horas)} y ${litros.toLocaleString('es-AR')} L aplicados.`
    )) return
    setTerminandoId(id)
    setError(null)
    try {
      await terminarRiego(id)
      queryClient.invalidateQueries({ queryKey: ['riegos-en-curso'] })
      queryClient.invalidateQueries({ queryKey: ['riegos'] })
    } catch {
      // La escritura puede haber llegado al servidor igual aunque la
      // respuesta no vuelva (hipo de red) — antes de mostrar error,
      // confirmamos contra el servidor si el riego ya no figura como en
      // curso (= sí se terminó) para no generar falsas alarmas.
      const sigueEnCurso = await getRiegosEnCurso()
        .then((lista) => lista.some((x) => x.id === id))
        .catch(() => true)
      if (!sigueEnCurso) {
        queryClient.invalidateQueries({ queryKey: ['riegos-en-curso'] })
        queryClient.invalidateQueries({ queryKey: ['riegos'] })
      } else {
        setError('No se pudo terminar el riego. Intentá de nuevo.')
      }
    } finally {
      setTerminandoId(null)
    }
  }

  async function handleTerminarFert(riegoId: string, fertId: string, nombre: string) {
    if (!window.confirm(`¿Terminar el fertilizante ${nombre}?`)) return
    setTerminandoFertId(fertId)
    setError(null)
    try {
      await terminarRiegoFertilizante(riegoId, fertId)
      queryClient.invalidateQueries({ queryKey: ['riegos-en-curso'] })
    } catch (e: unknown) {
      setError(riegoErrorDetail(e, 'No se pudo terminar el fertilizante. Intentá de nuevo.'))
    } finally {
      setTerminandoFertId(null)
    }
  }

  const filaProps = {
    parcelaNombre, terminandoId, terminandoFertId,
    onTerminar: handleTerminar, onAgregarFert: setAgregarA, onTerminarFert: handleTerminarFert,
  }
  const modalAgregar = agregarA && (
    <AgregarFertilizanteModal
      riegoId={agregarA.id}
      riegoLabel={`${parcelaNombre(agregarA.parcela_id)} · V${(agregarA.valvula ?? '').split(',').join('+')}`}
      onClose={() => setAgregarA(null)}
    />
  )

  if (collapsed) {
    const primero = enCurso[0]
    return (
      <>
        <button
          onClick={() => setOpen(true)}
          className="bg-white rounded-lg border border-gray-200 shadow-sm p-4 w-full text-left hover:border-[#7a1f2c] transition-colors"
        >
          <h2 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
            <Timer size={16} className="text-blue-600" />
            Riegos en curso ({enCurso.length})
          </h2>
          <Fila r={primero} conBoton={false} {...filaProps} />
          {enCurso.length > 1 && (
            <p className="text-xs text-[#a09584] pt-2">
              +{enCurso.length - 1} más — ver todos
            </p>
          )}
        </button>

        {open && (
          <BuzonModal title={`Riegos en curso (${enCurso.length})`} onClose={() => setOpen(false)}>
            {error && (
              <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-md mb-2">{error}</p>
            )}
            <div className="space-y-2">
              {enCurso.map((r) => (
                <Fila key={r.id} r={r} conBoton={showTerminar} {...filaProps} />
              ))}
            </div>
          </BuzonModal>
        )}
        {modalAgregar}
      </>
    )
  }

  return (
    <div className="bg-white rounded-lg border border-gray-200 shadow-sm p-4">
      <h2 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
        <Timer size={16} className="text-blue-600" />
        Riegos en curso
      </h2>
      {error && (
        <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-md mb-2">{error}</p>
      )}
      <div className="space-y-2">
        {enCurso.map((r) => (
                <Fila key={r.id} r={r} conBoton={showTerminar} {...filaProps} />
              ))}
      </div>
      {modalAgregar}
    </div>
  )
}
