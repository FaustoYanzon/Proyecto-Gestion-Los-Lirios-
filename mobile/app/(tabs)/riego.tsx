import { useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react'
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  RefreshControl,
  Alert,
  ActivityIndicator,
  StyleSheet,
  TextInput,
  Modal,
} from 'react-native'
import { ICONS, ICON_STROKE } from '../../lib/icons'
import api, { getRiegosEnCurso, getValvulasReales, iniciarRiego, terminarRiego } from '../../lib/api'
import { getCache, setCache, CACHE_TTL } from '../../lib/cache'
import { newIdempotencyKey } from '../../lib/idempotency'
import { enqueue } from '../../lib/offlineQueue'
import { FormModal } from '../../components/FormModal'
import { OfflineQueueBanner } from '../../components/OfflineQueueBanner'
import TrabajadorPicker from '../../components/TrabajadorPicker'
import FertilizanteFields, { mensajeSinInsumos } from '../../components/FertilizanteFields'
import AgregarFertilizanteSheet from '../../components/AgregarFertilizanteSheet'
import {
  dosisANumero, dosisValida, errorDetalle, getInsumosRiego, terminarFertilizante, type InsumosRiegoResult,
} from '../../lib/fertirriego'
import { useAuthStore } from '../../store/authStore'
import { useFincaStore } from '../../store/fincaStore'
import { filtrarPorFinca } from '../../lib/finca'
import { colors, fonts } from '../../lib/theme'
import type {
  Parcela, RegistroRiego, RiegoEnCurso, RiegoFertilizante, RiegoIniciarPayload, RiegoPayload, Trabajador as TrabajadorDb, ValvulaReal,
} from '../../lib/types'
import {
  calcRiegoTotales, calcMantoResumen, MM_RIEGO_MANTO_DEFAULT, FACTOR_MANTO_SUPERFICIE,
  superficieManto, valvulasManto, type TipoRiego,
} from '../../lib/types'

// El backend guarda inicio/fin en UTC (timestamptz). Todo lo que se muestre
// al usuario se ancla explícitamente a America/Argentina/San_Juan: no hay que
// depender del huso del dispositivo (podría estar mal configurado) ni de
// toISOString() (siempre UTC), que hacían que "hoy" o la hora mostrada
// pudieran desfasarse según el momento del día.
const TZ_ARGENTINA = 'America/Argentina/San_Juan'

function isoToday() {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ_ARGENTINA, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}
function nowHHMM() {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ_ARGENTINA, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date())
}
function formatDateDisplay(iso: string) {
  if (!iso) return '—'
  const [y, mo, d] = iso.split('-')
  return `${d}/${mo}/${y}`
}
function formatHa(ha: number) {
  return ha.toLocaleString('es-AR', { maximumFractionDigits: 2 })
}
function plural(n: number, singular: string, pluralForm: string) {
  return `${n} ${n === 1 ? singular : pluralForm}`
}
// New manto summary: fixed depth over the whole parcel, e.g. "60 mm · 2,5 ha · 1.500.000 L".
function mantoResumenTexto(ha: number) {
  const r = calcMantoResumen(MM_RIEGO_MANTO_DEFAULT, ha)
  return `${r.mm.toLocaleString('es-AR')} mm · ${formatHa(ha)} ha · ${r.litros.toLocaleString('es-AR')} L`
}
function formatDatetime(iso: string) {
  try {
    return new Date(iso).toLocaleString('es-AR', {
      timeZone: TZ_ARGENTINA,
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    })
  } catch { return iso }
}

// ─── Step indicator ───────────────────────────────────────────────────────────

// Step 0 is the parral (goteo) or the whole parcel (manto): "Parcela" fits both.
const STEP_LABELS = ['Parcela', 'Horario', 'Detalle', 'Confirmar']

function StepIndicator({
  current,
}: {
  current: 0 | 1 | 2 | 3
}) {
  return (
    <View style={si.row}>
      {STEP_LABELS.map((label, idx) => {
        const done = idx < current
        const active = idx === current
        return (
          <View key={label} style={si.item}>
            <View style={[si.dot, done && si.dotDone, active && si.dotActive]}>
              {done ? (
                <ICONS.check size={10} color={colors.blanco} strokeWidth={ICON_STROKE} />
              ) : (
                <Text style={[si.dotText, active && { color: colors.blanco }]}>{idx + 1}</Text>
              )}
            </View>
            <Text style={[si.label, active && si.labelActive, done && si.labelDone]} numberOfLines={1}>{label}</Text>
            {idx < STEP_LABELS.length - 1 && (
              <View style={[si.line, done && si.lineDone]} />
            )}
          </View>
        )
      })}
    </View>
  )
}

const si = StyleSheet.create({
  row: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 12, paddingVertical: 12,
    backgroundColor: colors.blanco,
    borderBottomWidth: 1, borderBottomColor: colors.hueso,
  },
  item: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  dot: {
    width: 22, height: 22, borderRadius: 11,
    backgroundColor: colors.hueso, justifyContent: 'center', alignItems: 'center',
    flexShrink: 0,
  },
  dotActive: { backgroundColor: colors.cielo },
  dotDone:   { backgroundColor: colors.cielo },
  dotText:   { fontSize: 10, fontWeight: '700', color: colors.niebla },
  label:     { fontSize: 9, color: colors.niebla, marginLeft: 4, fontWeight: '500', flex: 1 },
  labelActive: { color: colors.ink, fontWeight: '700' },
  labelDone:   { color: colors.cielo, fontWeight: '600' },
  line:     { flex: 1, height: 1, backgroundColor: colors.hueso, marginHorizontal: 3 },
  lineDone: { backgroundColor: colors.cielo },
  cancelBtn: {
    width: 28, height: 28, borderRadius: 14, backgroundColor: colors.hueso,
    justifyContent: 'center', alignItems: 'center', marginLeft: 8, flexShrink: 0,
  },
})

// ─── DatePickerModal ──────────────────────────────────────────────────────────

const MONTH_NAMES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre']
const DAY_NAMES = ['Lu','Ma','Mi','Ju','Vi','Sa','Do']

function buildCalendarDays(year: number, month: number): (string | null)[] {
  const firstDay = new Date(year, month, 1).getDay()
  const offset = firstDay === 0 ? 6 : firstDay - 1
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const cells: (string | null)[] = Array(offset).fill(null)
  for (let d = 1; d <= daysInMonth; d++) {
    const mm = String(month + 1).padStart(2, '0')
    const dd = String(d).padStart(2, '0')
    cells.push(`${year}-${mm}-${dd}`)
  }
  return cells
}

function DatePickerModal({
  visible, value, onConfirm, onClose,
}: {
  visible: boolean; value: string
  onConfirm: (d: string) => void; onClose: () => void
}) {
  const todayISO = isoToday()
  const [selDate, setSelDate] = useState(value || todayISO)
  const [calYear, setCalYear] = useState(() => parseInt((value || todayISO).split('-')[0]))
  const [calMonth, setCalMonth] = useState(() => parseInt((value || todayISO).split('-')[1]) - 1)

  useEffect(() => {
    if (visible) {
      const v = value || todayISO
      setSelDate(v)
      setCalYear(parseInt(v.split('-')[0]))
      setCalMonth(parseInt(v.split('-')[1]) - 1)
    }
  }, [visible, value])

  const calDays = buildCalendarDays(calYear, calMonth)

  function prevMonth() {
    if (calMonth === 0) { setCalMonth(11); setCalYear(calYear - 1) } else setCalMonth(calMonth - 1)
  }
  function nextMonth() {
    if (calMonth === 11) { setCalMonth(0); setCalYear(calYear + 1) } else setCalMonth(calMonth + 1)
  }

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet">
      <View style={{ flex: 1, backgroundColor: colors.hueso }}>
        <View style={styles.modalHeader}>
          <Text style={styles.modalTitle}>Seleccionar fecha</Text>
          <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
            <ICONS.cerrar size={20} color={colors.ink} strokeWidth={ICON_STROKE} />
          </TouchableOpacity>
        </View>
        <View style={{ padding: 16 }}>
          <View style={dp.navRow}>
            <TouchableOpacity onPress={prevMonth} style={dp.navBtn}>
              <ICONS.atras size={18} color={colors.ink} strokeWidth={ICON_STROKE} />
            </TouchableOpacity>
            <Text style={dp.monthLabel}>{MONTH_NAMES[calMonth]} {calYear}</Text>
            <TouchableOpacity onPress={nextMonth} style={dp.navBtn}>
              <ICONS.avance size={18} color={colors.ink} strokeWidth={ICON_STROKE} />
            </TouchableOpacity>
          </View>
          <View style={dp.dayNamesRow}>
            {DAY_NAMES.map((d) => (
              <Text key={d} style={dp.dayName}>{d}</Text>
            ))}
          </View>
          <View style={dp.grid}>
            {calDays.map((isoDate, idx) => {
              if (!isoDate) return <View key={`e-${idx}`} style={dp.cell} />
              const isSel = isoDate === selDate
              const isToday = isoDate === todayISO
              return (
                <TouchableOpacity
                  key={isoDate}
                  style={[dp.cell, isSel && dp.cellSel, !isSel && isToday && dp.cellToday]}
                  onPress={() => setSelDate(isoDate)}
                >
                  <Text style={[dp.cellText, isSel && dp.cellTextSel, !isSel && isToday && dp.cellTextToday]}>
                    {parseInt(isoDate.split('-')[2])}
                  </Text>
                </TouchableOpacity>
              )
            })}
          </View>
        </View>
        <View style={{ padding: 16 }}>
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => { onConfirm(selDate); onClose() }}
          >
            <Text style={styles.primaryBtnText}>Confirmar</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  )
}

const dp = StyleSheet.create({
  navRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 },
  navBtn: { width: 36, height: 36, borderRadius: 10, backgroundColor: colors.hueso, justifyContent: 'center', alignItems: 'center' },
  monthLabel: { fontSize: 16, fontWeight: '700', color: colors.ink },
  dayNamesRow: { flexDirection: 'row', marginBottom: 4 },
  dayName: { flex: 1, textAlign: 'center', fontSize: 11, fontWeight: '700', color: colors.niebla, textTransform: 'uppercase' },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { width: `${100 / 7}%`, aspectRatio: 1, justifyContent: 'center', alignItems: 'center', padding: 2 },
  cellSel: { backgroundColor: colors.cielo, borderRadius: 8 },
  cellToday: { backgroundColor: colors.crema, borderRadius: 8 },
  cellText: { fontSize: 15, fontWeight: '500', color: colors.ink },
  cellTextSel: { color: colors.blanco, fontWeight: '700' },
  cellTextToday: { color: colors.cielo, fontWeight: '700' },
})

// ─── TimePickerModal ──────────────────────────────────────────────────────────

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'))
const MINUTES = ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55']

function TimePickerModal({
  visible, value, onConfirm, onClose,
}: {
  visible: boolean; value: string
  onConfirm: (t: string) => void; onClose: () => void
}) {
  const [h, setH] = useState('00')
  const [m, setM] = useState('00')

  useEffect(() => {
    if (visible) {
      const [vh, vm] = (value || nowHHMM()).split(':')
      setH(vh ?? '00')
      // Redondea al múltiplo de 5 más cercano hacia abajo
      const mm = Math.floor(parseInt(vm ?? '0', 10) / 5) * 5
      setM(String(mm).padStart(2, '0'))
    }
  }, [visible, value])

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet">
      <View style={{ flex: 1, backgroundColor: colors.hueso }}>
        <View style={styles.modalHeader}>
          <Text style={styles.modalTitle}>Seleccionar hora</Text>
          <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
            <ICONS.cerrar size={20} color={colors.ink} strokeWidth={ICON_STROKE} />
          </TouchableOpacity>
        </View>
        <View style={{ padding: 16 }}>
          <Text style={tp.bigTime}>{h}:{m}</Text>

          <Text style={tp.sectionLabel}>HORA</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={tp.chipRow}>
            {HOURS.map((hh) => (
              <TouchableOpacity
                key={hh}
                style={[tp.chip, h === hh && tp.chipActive]}
                onPress={() => setH(hh)}
              >
                <Text style={[tp.chipText, h === hh && tp.chipTextActive]}>{hh}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>

          <Text style={tp.sectionLabel}>MINUTOS</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={tp.chipRow}>
            {MINUTES.map((mm) => (
              <TouchableOpacity
                key={mm}
                style={[tp.chip, m === mm && tp.chipActive]}
                onPress={() => setM(mm)}
              >
                <Text style={[tp.chipText, m === mm && tp.chipTextActive]}>{mm}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>

          <TouchableOpacity
            style={tp.nowBtn}
            onPress={() => {
              const now = nowHHMM().split(':')
              setH(now[0])
              setM(String(Math.floor(parseInt(now[1], 10) / 5) * 5).padStart(2, '0'))
            }}
          >
            <ICONS.hora size={14} color={colors.ink60} strokeWidth={ICON_STROKE} />
            <Text style={tp.nowBtnText}>Ahora</Text>
          </TouchableOpacity>
        </View>
        <View style={{ padding: 16 }}>
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => { onConfirm(`${h}:${m}`); onClose() }}
          >
            <Text style={styles.primaryBtnText}>Confirmar</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  )
}

const tp = StyleSheet.create({
  bigTime: {
    fontSize: 40, fontWeight: '800', color: colors.ink, textAlign: 'center',
    marginBottom: 20, fontFamily: fonts.mono,
  },
  sectionLabel: {
    fontSize: 11, fontWeight: '700', color: colors.ink60,
    letterSpacing: 0.6, textTransform: 'uppercase', marginBottom: 8, marginTop: 12,
  },
  chipRow: { gap: 8, paddingBottom: 4 },
  chip: {
    paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10,
    borderWidth: 1.5, borderColor: colors.hueso, backgroundColor: colors.blanco,
  },
  chipActive: { backgroundColor: colors.cielo, borderColor: colors.cielo },
  chipText: { fontSize: 14, color: colors.ink, fontWeight: '600', fontFamily: fonts.mono },
  chipTextActive: { color: colors.blanco },
  nowBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    marginTop: 16, paddingVertical: 10,
  },
  nowBtnText: { fontSize: 13, color: colors.ink60, fontWeight: '600' },
})

// ─── Step 0: goteo vs. manto ──────────────────────────────────────────────────

function StepTipo({
  onElegir,
}: {
  onElegir: (tipo: TipoRiego) => void
}) {
  return (
    <View style={styles.stepContainer}>
      <View style={si.row}>
        <Text style={[styles.stepTitle, { flex: 1, marginBottom: 0 }]}>¿Qué tipo de riego?</Text>
      </View>
      <View style={{ padding: 16, gap: 12 }}>
        <TouchableOpacity style={styles.modoCard} onPress={() => onElegir('goteo')} activeOpacity={0.8}>
          <ICONS.riego size={26} color={colors.cielo} strokeWidth={ICON_STROKE} />
          <View style={{ flex: 1 }}>
            <Text style={styles.modoCardTitle}>Goteo</Text>
            <Text style={styles.modoCardSub}>Elegís cabezal, parral y las válvulas abiertas.</Text>
          </View>
          <ICONS.avance size={18} color={colors.niebla} strokeWidth={ICON_STROKE} />
        </TouchableOpacity>
        <TouchableOpacity style={styles.modoCard} onPress={() => onElegir('manto')} activeOpacity={0.8}>
          <ICONS.riego size={26} color={colors.cielo} strokeWidth={ICON_STROKE} />
          <View style={{ flex: 1 }}>
            <Text style={styles.modoCardTitle}>Manto</Text>
            <Text style={styles.modoCardSub}>Se riega el parral o potrero completo, sin elegir válvulas.</Text>
          </View>
          <ICONS.avance size={18} color={colors.niebla} strokeWidth={ICON_STROKE} />
        </TouchableOpacity>
      </View>
    </View>
  )
}

// ─── Step 1 (manto): parcela completa ─────────────────────────────────────────

function StepParcelaManto({
  parcelas, initialParcelaId, onNext, onBack,
}: {
  parcelas: Parcela[]
  initialParcelaId: string | null
  onNext: (parcela: Parcela) => void
  onBack: () => void
}) {
  const [parcelaId, setParcelaId] = useState<string | null>(initialParcelaId)

  // Only parrales/potreros with a known area: the backend rejects the rest
  // (the valve count for manto is derived from superficie_ha).
  // Paseros are excluded too (backend answers 422 for riego on paseros).
  const elegibles = parcelas.filter((p) => p.is_active && p.tipo !== 'pasero' && superficieManto(p) != null)
  const grupos = [
    { label: 'PARRALES', items: elegibles.filter((p) => p.tipo === 'parral') },
    { label: 'POTREROS', items: elegibles.filter((p) => p.tipo === 'potrero') },
  ].filter((g) => g.items.length > 0)

  const parcelaSel = elegibles.find((p) => p.id === parcelaId) ?? null
  const haSel = parcelaSel ? superficieManto(parcelaSel) : null

  function handleContinue() {
    if (!parcelaSel) { Alert.alert('Falta la parcela', 'Seleccioná el parral o potrero a regar.'); return }
    onNext(parcelaSel)
  }

  return (
    <View style={styles.stepContainer}>
      <StepIndicator current={0} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <Text style={styles.stepTitle}>¿Qué parcela se riega a manto?</Text>

        {grupos.length === 0 && (
          <Text style={styles.emptyText}>Sin parrales ni potreros con superficie cargada</Text>
        )}

        {grupos.map((g, idx) => (
          <View key={g.label}>
            <Text style={[styles.fieldLabel, idx > 0 && { marginTop: 22 }]}>{g.label}</Text>
            <View style={styles.chipGridWrap}>
              {g.items.map((p) => (
                <TouchableOpacity
                  key={p.id}
                  style={[styles.parcelaChip, parcelaId === p.id && styles.parcelaChipActive]}
                  onPress={() => setParcelaId(p.id)}
                  activeOpacity={0.75}
                >
                  <Text style={[styles.parcelaChipText, parcelaId === p.id && styles.parcelaChipTextActive]}>
                    {p.nombre}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ))}

        {haSel != null && (
          <Text style={styles.hintText}>
            {mantoResumenTexto(haSel)}
          </Text>
        )}

        <View style={[styles.actionRow, { marginTop: 28 }]}>
          <TouchableOpacity style={styles.secondaryBtn} onPress={onBack}>
            <Text style={styles.secondaryBtnText}>Atrás</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.primaryBtn, { flex: 2 }]} onPress={handleContinue}>
            <Text style={styles.primaryBtnText}>Continuar</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
  )
}

// ─── Step 1 (goteo): cabezal + parral + válvulas ──────────────────────────────

function StepUbicacion({
  parcelas, valvulasReales, initialCabezal, initialParcelaId, initialValvulas, onNext, onBack,
}: {
  parcelas: Parcela[]
  valvulasReales: ValvulaReal[]
  initialCabezal: string | null
  initialParcelaId: string | null
  initialValvulas: string[]
  onNext: (cabezal: string, parcela: Parcela, valvulas: string[]) => void
  onBack: () => void
}) {
  const [cabezal, setCabezal] = useState<string | null>(initialCabezal)
  const [parcelaId, setParcelaId] = useState<string | null>(initialParcelaId)
  const [valvulas, setValvulas] = useState<Set<string>>(new Set(initialValvulas))

  // Cabezales reales derivados del catálogo — no hardcodeados (hoy son 4,
  // pero se ajusta solo si cambia la infraestructura de riego).
  const cabezales = [...new Set(valvulasReales.map((v) => String(v.cabezal)))].sort()

  // Una parcela puede tener válvulas en más de 1 cabezal (caso real: Parral
  // 2) — elegir el cabezal filtra tanto los parrales como, dentro de un
  // parral, cuáles de sus válvulas corresponden a ESE cabezal.
  const parcelaIdsDelCabezal = cabezal
    ? new Set(valvulasReales.filter((v) => String(v.cabezal) === cabezal).map((v) => v.parcela_id))
    : new Set<string>()
  const parralesDelCabezal = cabezal
    ? parcelas.filter((p) => p.is_active && p.tipo !== 'pasero' && parcelaIdsDelCabezal.has(p.id))
    : []

  const parcelaSel = parcelas.find((p) => p.id === parcelaId) ?? null
  const valvulasDisponibles = (parcelaSel && cabezal)
    ? valvulasReales.filter((v) => v.parcela_id === parcelaSel.id && String(v.cabezal) === cabezal)
    : []

  function selectCabezal(cab: string) {
    setCabezal(cab)
    setParcelaId(null)
    setValvulas(new Set())
  }

  function selectParcela(p: Parcela) {
    setParcelaId(p.id)
    setValvulas(new Set())
  }

  function toggleValvula(v: string) {
    setValvulas((prev) => {
      const next = new Set(prev)
      next.has(v) ? next.delete(v) : next.add(v)
      return next
    })
  }

  function handleContinue() {
    if (!cabezal) { Alert.alert('Falta el cabezal', 'Seleccioná un cabezal de riego.'); return }
    if (!parcelaSel) { Alert.alert('Falta el parral', 'Seleccioná el parral a regar.'); return }
    if (valvulas.size === 0) { Alert.alert('Faltan válvulas', 'Seleccioná al menos una válvula.'); return }
    // Orden oeste->este real (mismo orden que valvulasDisponibles), no alfabético/numérico.
    const ordenPorNombre = new Map(valvulasDisponibles.map((v) => [v.nombre, v.orden ?? 0]))
    const valvulasOrdenadas = Array.from(valvulas).sort(
      (a, b) => (ordenPorNombre.get(a) ?? 0) - (ordenPorNombre.get(b) ?? 0)
    )
    onNext(cabezal, parcelaSel, valvulasOrdenadas)
  }

  return (
    <View style={styles.stepContainer}>
      <StepIndicator current={0} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>

        <Text style={styles.fieldLabel}>1. CABEZAL</Text>
        <View style={styles.chipGridWrap}>
          {cabezales.map((cab) => (
            <TouchableOpacity
              key={cab}
              style={[styles.cabezalChip, cabezal === cab && styles.cabezalChipActive]}
              onPress={() => selectCabezal(cab)}
              activeOpacity={0.8}
            >
              <Text style={[styles.cabezalChipText, cabezal === cab && styles.cabezalChipTextActive]}>
                Cabezal {cab}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {cabezal && (
          <>
            <Text style={[styles.fieldLabel, { marginTop: 22 }]}>2. PARRAL</Text>
            {parralesDelCabezal.length === 0 ? (
              <Text style={styles.emptyText}>Sin parcelas con riego para este cabezal</Text>
            ) : (
              <View style={styles.chipGridWrap}>
                {parralesDelCabezal.map((p) => (
                  <TouchableOpacity
                    key={p.id}
                    style={[styles.parcelaChip, parcelaId === p.id && styles.parcelaChipActive]}
                    onPress={() => selectParcela(p)}
                    activeOpacity={0.75}
                  >
                    <Text style={[styles.parcelaChipText, parcelaId === p.id && styles.parcelaChipTextActive]}>
                      {p.nombre}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
          </>
        )}

        {parcelaSel && (
          <>
            <Text style={[styles.fieldLabel, { marginTop: 22 }]}>3. VÁLVULAS ABIERTAS</Text>
            <View style={styles.chipGridWrap}>
              {valvulasDisponibles.map((v) => (
                <TouchableOpacity
                  key={v.nombre}
                  style={[styles.valvulaChip, valvulas.has(v.nombre) && styles.valvulaChipActive]}
                  onPress={() => toggleValvula(v.nombre)}
                  activeOpacity={0.75}
                >
                  <ICONS.riego size={14}
                    color={valvulas.has(v.nombre) ? colors.blanco : colors.cielo} strokeWidth={ICON_STROKE} />
                  <Text style={[styles.valvulaChipText, valvulas.has(v.nombre) && styles.valvulaChipTextActive]}>
                    Válvula {v.nombre}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            {valvulas.size > 0 && (
              <Text style={styles.hintText}>
                {valvulas.size} válvula{valvulas.size > 1 ? 's' : ''} × 1 ha c/u ≈ {valvulas.size} ha regadas
              </Text>
            )}
          </>
        )}

        <View style={[styles.actionRow, { marginTop: 28 }]}>
          <TouchableOpacity style={styles.secondaryBtn} onPress={onBack}>
            <Text style={styles.secondaryBtnText}>Atrás</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.primaryBtn, { flex: 2 }]} onPress={handleContinue}>
            <Text style={styles.primaryBtnText}>Continuar</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
  )
}

// ─── Bifurcación: cargar ya hecho vs. iniciar ahora ───────────────────────────

function StepModo({
  onElegirRetroactivo, onElegirIniciar, onBack,
}: {
  onElegirRetroactivo: () => void
  onElegirIniciar: () => void
  onBack: () => void
}) {
  return (
    <View style={styles.stepContainer}>
      <View style={si.row}>
        <Text style={[styles.stepTitle, { flex: 1, marginBottom: 0 }]}>¿Qué querés hacer?</Text>
      </View>
      <View style={{ padding: 16, gap: 12 }}>
        <TouchableOpacity style={styles.modoCard} onPress={onElegirRetroactivo} activeOpacity={0.8}>
          <ICONS.fecha size={26} color={colors.cielo} strokeWidth={ICON_STROKE} />
          <View style={{ flex: 1 }}>
            <Text style={styles.modoCardTitle}>Ya se hizo</Text>
            <Text style={styles.modoCardSub}>Cargar un riego que ya terminó, con inicio y fin conocidos.</Text>
          </View>
          <ICONS.avance size={18} color={colors.niebla} strokeWidth={ICON_STROKE} />
        </TouchableOpacity>
        <TouchableOpacity style={styles.modoCard} onPress={onElegirIniciar} activeOpacity={0.8}>
          <ICONS.iniciar size={26} color={colors.cielo} strokeWidth={ICON_STROKE} />
          <View style={{ flex: 1 }}>
            <Text style={styles.modoCardTitle}>Iniciar ahora</Text>
            <Text style={styles.modoCardSub}>Arranca el riego ya mismo, sin hora de fin — lo cerrás después.</Text>
          </View>
          <ICONS.avance size={18} color={colors.niebla} strokeWidth={ICON_STROKE} />
        </TouchableOpacity>
        <TouchableOpacity style={[styles.secondaryBtn, { flex: 0, marginTop: 4 }]} onPress={onBack}>
          <Text style={styles.secondaryBtnText}>Atrás</Text>
        </TouchableOpacity>
      </View>
    </View>
  )
}

// ─── Step 2: horario ──────────────────────────────────────────────────────────

function StepHorario({
  initialFechaInicio, initialHoraInicio, initialFechaFin, initialHoraFin, onNext, onBack,
}: {
  initialFechaInicio: string
  initialHoraInicio: string
  initialFechaFin: string
  initialHoraFin: string
  onNext: (fechaInicio: string, horaInicio: string, fechaFin: string, horaFin: string) => void
  onBack: () => void
}) {
  const [fechaInicio, setFechaInicio] = useState(initialFechaInicio || isoToday())
  const [horaInicio, setHoraInicio] = useState(initialHoraInicio)
  const [fechaFin, setFechaFin] = useState(initialFechaFin || isoToday())
  const [horaFin, setHoraFin] = useState(initialHoraFin)

  const [dateModal, setDateModal] = useState<'inicio' | 'fin' | null>(null)
  const [timeModal, setTimeModal] = useState<'inicio' | 'fin' | null>(null)

  const preview = (horaInicio && horaFin)
    // Only the duration is shown here, so valve count and factor don't matter.
    ? calcRiegoTotales(`${fechaInicio}T${horaInicio}:00`, `${fechaFin}T${horaFin}:00`, 1, 1)
    : null

  function handleContinue() {
    if (!horaInicio) { Alert.alert('Falta la hora de inicio', ''); return }
    if (!horaFin) { Alert.alert('Falta la hora de fin', ''); return }
    if (!preview) { Alert.alert('Horario inválido', 'El fin debe ser posterior al inicio.'); return }
    onNext(fechaInicio, horaInicio, fechaFin, horaFin)
  }

  return (
    <View style={styles.stepContainer}>
      <StepIndicator current={1} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <Text style={styles.stepTitle}>¿Cuándo se regó?</Text>

        <Text style={styles.fieldLabel}>INICIO</Text>
        <View style={styles.dateTimeRow}>
          <DatePickerModal
            visible={dateModal === 'inicio'} value={fechaInicio}
            onConfirm={setFechaInicio} onClose={() => setDateModal(null)}
          />
          <TimePickerModal
            visible={timeModal === 'inicio'} value={horaInicio}
            onConfirm={setHoraInicio} onClose={() => setTimeModal(null)}
          />
          <TouchableOpacity style={[styles.dateBtn, { flex: 1 }]} onPress={() => setDateModal('inicio')}>
            <ICONS.fecha size={16} color={colors.ink60} strokeWidth={ICON_STROKE} />
            <Text style={styles.dateBtnText}>{formatDateDisplay(fechaInicio)}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.dateBtn, { flex: 1 }]} onPress={() => setTimeModal('inicio')}>
            <ICONS.hora size={16} color={colors.ink60} strokeWidth={ICON_STROKE} />
            <Text style={styles.dateBtnText}>{horaInicio || 'Hora'}</Text>
          </TouchableOpacity>
        </View>

        <Text style={[styles.fieldLabel, { marginTop: 20 }]}>FIN</Text>
        <View style={styles.dateTimeRow}>
          <DatePickerModal
            visible={dateModal === 'fin'} value={fechaFin}
            onConfirm={setFechaFin} onClose={() => setDateModal(null)}
          />
          <TimePickerModal
            visible={timeModal === 'fin'} value={horaFin}
            onConfirm={setHoraFin} onClose={() => setTimeModal(null)}
          />
          <TouchableOpacity style={[styles.dateBtn, { flex: 1 }]} onPress={() => setDateModal('fin')}>
            <ICONS.fecha size={16} color={colors.ink60} strokeWidth={ICON_STROKE} />
            <Text style={styles.dateBtnText}>{formatDateDisplay(fechaFin)}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.dateBtn, { flex: 1 }]} onPress={() => setTimeModal('fin')}>
            <ICONS.hora size={16} color={colors.ink60} strokeWidth={ICON_STROKE} />
            <Text style={styles.dateBtnText}>{horaFin || 'Hora'}</Text>
          </TouchableOpacity>
        </View>

        {preview ? (
          <View style={styles.previewCard}>
            <ICONS.hora size={16} color={colors.cielo} strokeWidth={ICON_STROKE} />
            <Text style={styles.previewText}>Duración: {preview.horas} h</Text>
          </View>
        ) : (horaInicio && horaFin) ? (
          <Text style={styles.errorText}>El fin debe ser posterior al inicio.</Text>
        ) : null}

        <View style={[styles.actionRow, { marginTop: 24 }]}>
          <TouchableOpacity style={styles.secondaryBtn} onPress={onBack}>
            <Text style={styles.secondaryBtnText}>Atrás</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.primaryBtn, { flex: 2 }]} onPress={handleContinue}>
            <Text style={styles.primaryBtnText}>Continuar</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
  )
}

// ─── Step 3: fertirriego + responsable ────────────────────────────────────────

function StepDetalle({
  initialConFertirriego, initialProducto, initialDosis, initialFertilizantes, initialResponsable,
  permitirFertirriego, multiFertilizante, trabajadoresDb, onNext, onBack,
}: {
  initialConFertirriego: boolean
  initialProducto: string
  initialDosis: string
  initialFertilizantes: FertilizanteDraft[]
  initialResponsable: string
  // true for "iniciar ahora": pick several catalog fertilizers instead of free text.
  multiFertilizante: boolean
  // false for manto: the manto payload carries no fertilizante_* fields.
  permitirFertirriego: boolean
  trabajadoresDb: TrabajadorDb[]
  onNext: (
    conFertirriego: boolean, producto: string, dosis: string, responsable: string, responsableId: string | undefined,
    fertilizantes: FertilizanteDraft[],
  ) => void
  onBack: () => void
}) {
  const [conFertirriegoState, setConFertirriego] = useState(initialConFertirriego)
  const conFertirriego = permitirFertirriego && conFertirriegoState
  const [producto, setProducto] = useState(initialProducto)
  const [dosis, setDosis] = useState(initialDosis)
  const [responsable, setResponsable] = useState(initialResponsable)
  const [responsableId, setResponsableId] = useState<string | undefined>(undefined)
  const [filas, setFilas] = useState<{ key: string; insumo_id: string; dosis: string }[]>(() => (
    initialFertilizantes.length > 0
      ? initialFertilizantes.map((f, i) => ({ key: `f${i}`, insumo_id: f.insumo_id, dosis: f.dosis }))
      : [{ key: 'f0', insumo_id: '', dosis: '' }]
  ))
  const [insumosRes, setInsumosRes] = useState<InsumosRiegoResult | null>(null)
  const insumos = insumosRes?.ok ? insumosRes.insumos : []

  useEffect(() => {
    if (!multiFertilizante || !permitirFertirriego) return
    let vivo = true
    getInsumosRiego().then((r) => { if (vivo) setInsumosRes(r) })
    return () => { vivo = false }
  }, [multiFertilizante, permitirFertirriego])

  function patchFila(key: string, patch: Partial<{ insumo_id: string; dosis: string }>) {
    setFilas((fs) => fs.map((f) => (f.key === key ? { ...f, ...patch } : f)))
  }

  function handleContinue() {
    let fertilizantes: FertilizanteDraft[] = []
    if (conFertirriego && multiFertilizante) {
      if (filas.some((f) => !f.insumo_id)) {
        Alert.alert('Falta el fertilizante', 'Elegí el fertilizante de cada fila o quitá las filas vacías.')
        return
      }
      if (filas.some((f) => !dosisValida(f.dosis))) {
        Alert.alert('Dosis inválida', 'Ingresá una dosis mayor a 0 (L/ha) en cada fertilizante.')
        return
      }
      if (new Set(filas.map((f) => f.insumo_id)).size !== filas.length) {
        Alert.alert('Fertilizante repetido', 'Cada fertilizante puede estar una sola vez en el inicio. Podés agregar otro después desde el riego en curso.')
        return
      }
      fertilizantes = filas.map((f) => ({
        insumo_id: f.insumo_id,
        nombre: insumos.find((i) => i.id === f.insumo_id)?.nombre ?? '',
        dosis: f.dosis.trim().replace(',', '.'),
      }))
    } else if (conFertirriego && !producto.trim()) {
      Alert.alert('Falta el producto', 'Indicá el nombre del fertilizante.')
      return
    }
    if (!responsable.trim() || !responsableId) {
      Alert.alert('Falta el responsable', 'Elegí quién realizó el riego de la lista (o agregalo como nuevo).')
      return
    }
    onNext(conFertirriego, producto.trim(), dosis.trim(), responsable.trim(), responsableId, fertilizantes)
  }

  return (
    <View style={styles.stepContainer}>
      <StepIndicator current={2} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <Text style={styles.stepTitle}>{permitirFertirriego ? 'Fertiriego y responsable' : 'Responsable'}</Text>

        {permitirFertirriego && (
          <>
          <Text style={styles.fieldLabel}>¿ES CON FERTIRIEGO?</Text>
          <View style={styles.toggleRow}>
            <TouchableOpacity
              style={[styles.toggleBtn, !conFertirriego && styles.toggleBtnActive]}
              onPress={() => setConFertirriego(false)}
            >
              <Text style={[styles.toggleBtnText, !conFertirriego && styles.toggleBtnTextActive]}>Solo agua</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.toggleBtn, conFertirriego && styles.toggleBtnActive]}
              onPress={() => setConFertirriego(true)}
            >
              <Text style={[styles.toggleBtnText, conFertirriego && styles.toggleBtnTextActive]}>Con fertiriego</Text>
            </TouchableOpacity>
          </View>

          {conFertirriego && multiFertilizante && (
            <View style={{ marginTop: 16 }}>
              {!insumosRes ? (
                <ActivityIndicator color={colors.cielo} style={{ marginVertical: 16 }} />
              ) : mensajeSinInsumos(insumosRes) ? (
                <Text style={styles.fertWarn}>{mensajeSinInsumos(insumosRes)}</Text>
              ) : (
                <>
                  {filas.map((f, idx) => (
                    <View key={f.key} style={styles.fertFila}>
                      <FertilizanteFields
                        insumos={insumos}
                        insumoId={f.insumo_id}
                        dosis={f.dosis}
                        onInsumo={(v) => patchFila(f.key, { insumo_id: v })}
                        onDosis={(v) => patchFila(f.key, { dosis: v })}
                      />
                      {filas.length > 1 && (
                        <TouchableOpacity onPress={() => setFilas((fs) => fs.filter((x) => x.key !== f.key))}>
                          <Text style={styles.fertQuitar}>Quitar fertilizante {idx + 1}</Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  ))}
                  {filas.length < insumos.length && (
                    <TouchableOpacity
                      style={styles.secondaryBtn}
                      onPress={() => setFilas((fs) => [...fs, { key: `f${Date.now()}`, insumo_id: '', dosis: '' }])}
                    >
                      <Text style={styles.secondaryBtnText}>+ Otro fertilizante</Text>
                    </TouchableOpacity>
                  )}
                </>
              )}
            </View>
          )}

          {conFertirriego && !multiFertilizante && (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.fieldLabel}>PRODUCTO</Text>
              <TextInput
                style={styles.input}
                value={producto}
                onChangeText={setProducto}
                placeholder="Nombre del fertilizante..."
                placeholderTextColor={colors.niebla}
              />
              <Text style={styles.fieldLabel}>DOSIS (L/HA)</Text>
              <TextInput
                style={styles.input}
                value={dosis}
                onChangeText={setDosis}
                placeholder="0.0"
                placeholderTextColor={colors.niebla}
                keyboardType="decimal-pad"
              />
            </View>
          )}
          </>
        )}

        <Text style={[styles.fieldLabel, permitirFertirriego && { marginTop: 16 }]}>RESPONSABLE</Text>
        <TrabajadorPicker
          value={responsable}
          trabajadorId={responsableId}
          trabajadoresDb={trabajadoresDb}
          onChange={(nombre, trabajadorId) => { setResponsable(nombre); setResponsableId(trabajadorId) }}
          placeholder="Nombre del responsable..."
        />

        <View style={[styles.actionRow, { marginTop: 24 }]}>
          <TouchableOpacity style={styles.secondaryBtn} onPress={onBack}>
            <Text style={styles.secondaryBtnText}>Atrás</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.primaryBtn, { flex: 2 }]} onPress={handleContinue}>
            <Text style={styles.primaryBtnText}>Continuar</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
  )
}

// ─── Step 4: confirmar ────────────────────────────────────────────────────────

interface RiegoDraft {
  // Empty ('' / []) for manto: the whole parcel is irrigated, no valves.
  cabezal: string
  parcela: Parcela
  valvulas: string[]
  tipo: TipoRiego
  fechaInicio: string
  horaInicio: string
  fechaFin: string
  horaFin: string
  conFertirriego: boolean
  producto: string
  dosis: string
  // "Iniciar ahora" only: catalog fertilizers (retroactive riegos keep the free-text producto).
  fertilizantes: FertilizanteDraft[]
  responsable: string
  responsable_id?: string
}

interface FertilizanteDraft {
  insumo_id: string
  nombre: string
  dosis: string
}

// Fields shared by RiegoDraft and IniciarDraft that decide goteo vs. manto.
type DraftUbicacion = Pick<
  RiegoDraft, 'tipo' | 'cabezal' | 'parcela' | 'valvulas' | 'conFertirriego' | 'producto' | 'dosis' | 'fertilizantes'
>

// Manto counts as ceil(ha) valves at 4x the drip flow; goteo counts the
// valves actually opened at full flow. Mirrors the backend calculation.
function caudalDraft(d: DraftUbicacion): { nValvulas: number; factor: number } {
  if (d.tipo === 'manto') {
    return { nValvulas: valvulasManto(superficieManto(d.parcela) ?? 0), factor: FACTOR_MANTO_SUPERFICIE }
  }
  return { nValvulas: d.valvulas.length, factor: 1 }
}

// Location part of the POST payload. Manto sends no cabezal/valvula/
// fertilizante_* at all: the manto contract is parcel + tipo + responsable.
function ubicacionPayload(d: DraftUbicacion, multi = false): Pick<
  RiegoPayload, 'cabezal' | 'valvula' | 'tipo' | 'fertilizante_nombre' | 'fertilizante_dosis_lt_ha'
> {
  if (d.tipo === 'manto') return { tipo: 'manto' }
  return {
    cabezal: d.cabezal,
    valvula: d.valvulas.join(','),
    tipo: 'goteo',
    // multi (iniciar): fertilizers go in `fertilizantes`, never the legacy single fields.
    fertilizante_nombre: !multi && d.conFertirriego && d.producto ? d.producto : undefined,
    fertilizante_dosis_lt_ha: !multi && d.conFertirriego && d.dosis ? Number(d.dosis) : undefined,
  }
}

function ubicacionRows(d: DraftUbicacion): { label: string; value: string }[] {
  if (d.tipo === 'manto') {
    return [
      { label: 'Parcela', value: d.parcela.nombre },
      { label: 'Tipo de riego', value: `Manto · ${MM_RIEGO_MANTO_DEFAULT} mm` },
    ]
  }
  return [
    { label: 'Cabezal', value: `Cabezal ${d.cabezal}` },
    { label: 'Parral', value: d.parcela.nombre },
    { label: 'Válvulas', value: d.valvulas.map((v) => `V${v}`).join(', ') },
    { label: 'Tipo de riego', value: 'Goteo' },
  ]
}

function fertirriegoRows(d: DraftUbicacion, multi = false): { label: string; value: string }[] {
  if (d.tipo === 'manto') return []
  if (multi) {
    return [{
      label: 'Fertiriego',
      value: d.conFertirriego && d.fertilizantes.length > 0
        ? d.fertilizantes.map((f) => `${f.nombre} (${f.dosis} L/ha)`).join(', ')
        : 'Sin fertiriego',
    }]
  }
  return [{
    label: 'Fertiriego',
    value: d.conFertirriego && d.producto ? `${d.producto} (${d.dosis || '0'} L/ha)` : 'Sin fertiriego',
  }]
}

function StepConfirmar({
  draft, onSuccess, onBack,
}: {
  draft: RiegoDraft
  onSuccess: () => void
  onBack: () => void
}) {
  const [loading, setLoading] = useState(false)
  const submittingRef = useRef(false)
  const idempotencyKeyRef = useRef(newIdempotencyKey())

  const inicioISO = `${draft.fechaInicio}T${draft.horaInicio}:00-03:00`
  const finISO = `${draft.fechaFin}T${draft.horaFin}:00-03:00`
  const { nValvulas, factor } = caudalDraft(draft)
  const totales = calcRiegoTotales(inicioISO, finISO, nValvulas, factor)

  async function handleSubmit() {
    if (submittingRef.current) return
    if (!totales) { Alert.alert('Error', 'El horario cargado no es válido.'); return }
    submittingRef.current = true
    // The offline queue enqueues this exact payload, so manto must already be
    // free of cabezal/valvula/fertilizante_* here.
    const payload: RiegoPayload & { idempotency_key: string } = {
      fecha: draft.fechaInicio,
      parcela_id: draft.parcela.id,
      ...ubicacionPayload(draft),
      inicio: inicioISO,
      fin: finISO,
      responsable: draft.responsable,
      responsable_id: draft.responsable_id,
      idempotency_key: idempotencyKeyRef.current,
    }
    try {
      setLoading(true)
      await api.post('/produccion/riego/', payload)
      onSuccess()
    } catch (e: unknown) {
      const err = e as { response?: { data?: { detail?: string } } }
      if (!err.response) {
        await enqueue('/produccion/riego/', payload)
        Alert.alert(
          'Guardado localmente',
          'No hay conexión ahora. El riego se va a sincronizar solo apenas vuelva la señal.'
        )
        onSuccess()
      } else {
        const detail = err.response?.data?.detail
        Alert.alert('Error', typeof detail === 'string' ? detail : 'No se pudo guardar el riego.')
      }
    } finally {
      submittingRef.current = false
      setLoading(false)
    }
  }

  const rows: { label: string; value: string; highlight?: boolean }[] = [
    ...ubicacionRows(draft),
    { label: 'Inicio', value: formatDatetime(inicioISO) },
    { label: 'Fin', value: formatDatetime(finISO) },
    { label: 'Duración', value: totales ? `${totales.horas} h` : '—' },
    draft.tipo === 'manto'
      ? { label: 'Aplicado', value: mantoResumenTexto(superficieManto(draft.parcela) ?? 0), highlight: true }
      : { label: 'Litros totales', value: totales ? `${totales.litros.toLocaleString('es-AR')} L` : '—', highlight: true },
    ...fertirriegoRows(draft),
    { label: 'Responsable', value: draft.responsable },
  ]

  return (
    <View style={styles.stepContainer}>
      <StepIndicator current={3} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <Text style={styles.stepTitle}>Confirmar riego</Text>

        <View style={styles.summaryCard}>
          {rows.map(({ label, value, highlight }, idx, arr) => (
            <View
              key={label}
              style={[
                styles.summaryRow,
                idx < arr.length - 1 && styles.summaryRowBorder,
                highlight && styles.summaryRowHighlight,
              ]}
            >
              <Text style={[styles.summaryLabel, highlight && { color: colors.cielo }]}>{label}</Text>
              <Text
                style={[styles.summaryValue, highlight && { color: colors.cielo }, { flex: 1, textAlign: 'right' }]}
                numberOfLines={2}
              >
                {value}
              </Text>
            </View>
          ))}
        </View>

        <View style={styles.actionRow}>
          <TouchableOpacity style={styles.secondaryBtn} onPress={onBack} disabled={loading}>
            <Text style={styles.secondaryBtnText}>Atrás</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.primaryBtn, { flex: 2 }, loading && { opacity: 0.6 }]}
            onPress={handleSubmit}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color={colors.blanco} size="small" />
            ) : (
              <>
                <ICONS.check size={18} color={colors.blanco} style={{ marginRight: 6 }} strokeWidth={ICON_STROKE} />
                <Text style={styles.primaryBtnText}>Confirmar</Text>
              </>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
  )
}

// ─── Confirmar "iniciar ahora" (sin fin todavía) ──────────────────────────────

interface IniciarDraft {
  // Empty ('' / []) for manto, same as RiegoDraft.
  cabezal: string
  parcela: Parcela
  valvulas: string[]
  tipo: TipoRiego
  conFertirriego: boolean
  producto: string
  dosis: string
  // "Iniciar ahora" only: catalog fertilizers (retroactive riegos keep the free-text producto).
  fertilizantes: FertilizanteDraft[]
  responsable: string
  responsable_id?: string
}

function StepIniciarConfirmar({
  draft, onSuccess, onBack,
}: {
  draft: IniciarDraft
  onSuccess: () => void
  onBack: () => void
}) {
  const [loading, setLoading] = useState(false)
  const submittingRef = useRef(false)
  const idempotencyKeyRef = useRef(newIdempotencyKey())

  async function handleSubmit() {
    if (submittingRef.current) return
    submittingRef.current = true
    try {
      setLoading(true)
      const payload: RiegoIniciarPayload = {
        parcela_id: draft.parcela.id,
        ...ubicacionPayload(draft, true),
        fertilizantes: draft.tipo !== 'manto' && draft.conFertirriego && draft.fertilizantes.length > 0
          ? draft.fertilizantes.map((f) => ({ insumo_id: f.insumo_id, dosis_lt_ha: dosisANumero(f.dosis) }))
          : undefined,
        responsable: draft.responsable,
        responsable_id: draft.responsable_id,
        idempotency_key: idempotencyKeyRef.current,
      }
      await iniciarRiego(payload)
      onSuccess()
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
      Alert.alert('Error', typeof detail === 'string' ? detail : 'No se pudo iniciar el riego.')
    } finally {
      submittingRef.current = false
      setLoading(false)
    }
  }

  const rows: { label: string; value: string }[] = [
    ...ubicacionRows(draft),
    ...fertirriegoRows(draft, true),
    { label: 'Responsable', value: draft.responsable },
  ]

  return (
    <View style={styles.stepContainer}>
      <View style={si.row}>
        <Text style={[styles.stepTitle, { flex: 1, marginBottom: 0 }]}>Iniciar riego</Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <View style={styles.previewCard}>
          <ICONS.iniciar size={16} color={colors.cielo} strokeWidth={ICON_STROKE} />
          <Text style={styles.previewText}>Arranca ahora — se cierra después desde &quot;En curso&quot;</Text>
        </View>

        <View style={[styles.summaryCard, { marginTop: 16 }]}>
          {rows.map(({ label, value }, idx, arr) => (
            <View
              key={label}
              style={[styles.summaryRow, idx < arr.length - 1 && styles.summaryRowBorder]}
            >
              <Text style={styles.summaryLabel}>{label}</Text>
              <Text style={[styles.summaryValue, { flex: 1, textAlign: 'right' }]} numberOfLines={2}>
                {value}
              </Text>
            </View>
          ))}
        </View>

        <View style={styles.actionRow}>
          <TouchableOpacity style={styles.secondaryBtn} onPress={onBack} disabled={loading}>
            <Text style={styles.secondaryBtnText}>Atrás</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.primaryBtn, { flex: 2 }, loading && { opacity: 0.6 }]}
            onPress={handleSubmit}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color={colors.blanco} size="small" />
            ) : (
              <>
                <ICONS.iniciar size={18} color={colors.blanco} style={{ marginRight: 6 }} strokeWidth={ICON_STROKE} />
                <Text style={styles.primaryBtnText}>Iniciar riego</Text>
              </>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
  )
}

// ─── Recent riegos ────────────────────────────────────────────────────────────

function formatTranscurrido(horas: number): string {
  const totalMin = Math.floor(horas * 60)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return `${h}h ${m.toString().padStart(2, '0')}m`
}

function formatHora(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('es-AR', {
      timeZone: TZ_ARGENTINA, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
  } catch { return '—' }
}

function mantoLabel(nValvulas: number): string {
  return `Manto · ${nValvulas} válv.`
}

// valvula is null for manto; defensive for any goteo row missing it too.
function valvulasLabel(valvula: string | null): string {
  return valvula ? `V${valvula.split(',').join('+')}` : '—'
}

function RecentRiegos({
  riegos, parcelas, refreshing, onRefresh, riegosEnCurso, onTerminar, terminandoId,
  onAgregarFert, onTerminarFert, terminandoFertId,
}: {
  riegos: RegistroRiego[]
  parcelas: Parcela[]
  refreshing: boolean
  onRefresh: () => void
  riegosEnCurso: RiegoEnCurso[]
  onTerminar: (r: RiegoEnCurso, horas: number, litros: number | null) => void
  terminandoId: string | null
  onAgregarFert: (r: RiegoEnCurso) => void
  onTerminarFert: (r: RiegoEnCurso, f: RiegoFertilizante) => void
  terminandoFertId: string | null
}) {
  const [tab, setTab] = useState<'curso' | 'realizados'>('curso')

  function parcelaNombre(id: string) {
    return parcelas.find((p) => p.id === id)?.nombre ?? '—'
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ padding: 16, paddingBottom: 32 }}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.cielo} />
      }
    >
      <View style={styles.segment}>
        {([
          ['curso', `En curso${riegosEnCurso.length > 0 ? ` (${riegosEnCurso.length})` : ''}`],
          ['realizados', 'Realizados'],
        ] as const).map(([key, label]) => (
          <TouchableOpacity
            key={key}
            style={[styles.segmentBtn, tab === key && styles.segmentBtnActive]}
            onPress={() => setTab(key)}
            activeOpacity={0.75}
          >
            <Text style={[styles.segmentText, tab === key && styles.segmentTextActive]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {tab === 'curso' && riegosEnCurso.length === 0 && (
        <View style={styles.emptyState}>
          <ICONS.riego size={36} color={colors.hueso} strokeWidth={ICON_STROKE} />
          <Text style={styles.emptyStateTitle}>Sin riegos en curso</Text>
        </View>
      )}

      {tab === 'curso' && riegosEnCurso.length > 0 && (
        <>
          {riegosEnCurso.map((r) => {
            // factor_aplicado comes from the server (4 / 1), so the
            // chronometer matches what the backend will store on "Terminar".
            // Manto: only elapsed hours; the 60 mm are credited by the server on finish.
            const totales = calcRiegoTotales(r.inicio, new Date().toISOString(), r.n_valvulas, r.factor_aplicado)
              ?? { horas: 0, litros: 0 }
            const litrosGoteo = r.tipo === 'manto' ? null : totales.litros
            return (
              <View key={r.id} style={styles.enCursoCard}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.riegoNombre}>
                    {r.tipo === 'manto'
                      ? `${parcelaNombre(r.parcela_id)} · ${mantoLabel(r.n_valvulas)}`
                      : `Cabezal ${r.cabezal ?? '—'} - ${parcelaNombre(r.parcela_id)} - ${valvulasLabel(r.valvula)}`}
                  </Text>
                  <Text style={styles.enCursoStats}>
                    {formatTranscurrido(totales.horas)}
                  </Text>
                  <Text style={styles.riegoResp}>{r.responsable}</Text>
                  {r.tipo !== 'manto' && (
                    <View style={styles.fertBox}>
                      {(r.fertilizantes ?? []).map((f) => (
                        <View key={f.id} style={styles.fertItem}>
                          <View style={{ flex: 1 }}>
                            <Text style={styles.fertNombre}>{f.insumo_nombre}</Text>
                            <Text style={styles.fertDetalle}>
                              {f.dosis_lt_ha.toLocaleString('es-AR')} L/ha · desde {formatHora(f.inicio)}
                              {f.fin ? ` hasta ${formatHora(f.fin)}` : ''}
                            </Text>
                          </View>
                          {f.fin ? (
                            <Text style={styles.fertTerminado}>Terminado</Text>
                          ) : (
                            <TouchableOpacity
                              style={styles.fertTerminarBtn}
                              onPress={() => onTerminarFert(r, f)}
                              disabled={terminandoFertId === f.id}
                            >
                              <Text style={styles.fertTerminarText}>Terminar</Text>
                            </TouchableOpacity>
                          )}
                        </View>
                      ))}
                      {(r.fertilizantes ?? []).length === 0 && r.fertilizante_nombre && (
                        <Text style={styles.fertDetalle}>Fertiriego: {r.fertilizante_nombre}</Text>
                      )}
                      <TouchableOpacity style={styles.fertAddBtn} onPress={() => onAgregarFert(r)}>
                        <Text style={styles.fertAddText}>+ Agregar fertilizante</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                </View>
                <TouchableOpacity
                  style={styles.terminarBtn}
                  onPress={() => onTerminar(r, totales.horas, litrosGoteo)}
                  disabled={terminandoId === r.id}
                >
                  <Text style={styles.terminarBtnText}>Terminar</Text>
                </TouchableOpacity>
              </View>
            )
          })}
        </>
      )}

      {tab === 'realizados' && (riegos.length === 0 ? (
        <View style={styles.emptyState}>
          <ICONS.riego size={36} color={colors.hueso} strokeWidth={ICON_STROKE} />
          <Text style={styles.emptyStateTitle}>Sin riegos realizados</Text>
        </View>
      ) : (
        <>
          {riegos.map((r) => (
            <View key={r.id} style={styles.riegoCard}>
              <View style={styles.riegoCardHeader}>
                <Text style={styles.riegoNombre}>{parcelaNombre(r.parcela_id)}</Text>
                <Text style={styles.riegoDate}>{r.fecha}</Text>
              </View>
              <View style={styles.riegoBadges}>
                {r.tipo === 'manto' ? (
                  <View style={[styles.badge, { backgroundColor: '#fef3c7' }]}>
                    <Text style={[styles.badgeText, { color: '#92400e' }]}>{mantoLabel(r.n_valvulas)}</Text>
                  </View>
                ) : (
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>Cab. {r.cabezal ?? '—'} · {valvulasLabel(r.valvula)}</Text>
                  </View>
                )}
                <View style={[styles.badge, { backgroundColor: '#e0f2fe' }]}>
                  <Text style={[styles.badgeText, { color: colors.cielo }]}>
                    {r.duracion_horas.toFixed(1)} h
                  </Text>
                </View>
                <View style={[styles.badge, { backgroundColor: '#e0f2fe' }]}>
                  <Text style={[styles.badgeText, { color: colors.cielo }]}>
                    {r.litros_aplicados.toLocaleString('es-AR')} L
                  </Text>
                </View>
                {r.fertilizante_nombre && (
                  <View style={[styles.badge, { backgroundColor: '#fef3c7' }]}>
                    <Text style={[styles.badgeText, { color: '#92400e' }]}>Fertiriego</Text>
                  </View>
                )}
              </View>
              <Text style={styles.riegoResp}>{r.responsable}</Text>
            </View>
          ))}
        </>
      ))}
    </ScrollView>
  )
}

// ─── Main screen ──────────────────────────────────────────────────────────────

type Step =
  | 'list' | 'tipo' | 'ubicacion' | 'parcela_manto' | 'modo' | 'horario' | 'detalle' | 'confirmar' | 'iniciar_confirmar'
type Modo = 'retroactivo' | 'iniciar'

const emptyDraft: RiegoDraft = {
  cabezal: '', parcela: null as unknown as Parcela, valvulas: [], tipo: 'goteo',
  fechaInicio: isoToday(), horaInicio: '', fechaFin: isoToday(), horaFin: '',
  conFertirriego: false, producto: '', dosis: '', fertilizantes: [], responsable: '',
}

export default function RiegoScreen() {
  const user = useAuthStore((s) => s.user)
  const [step, setStep] = useState<Step>('list')
  const [modo, setModo] = useState<Modo>('retroactivo')
  const [parcelas, setParcelas] = useState<Parcela[]>([])
  const fincaKey = useFincaStore((s) => s.active.key)
  // Wizard offers only the active finca's parcelas; `parcelas` stays whole for name lookups.
  const parcelasFinca = useMemo(() => filtrarPorFinca(parcelas, fincaKey), [parcelas, fincaKey])
  const [valvulasReales, setValvulasReales] = useState<ValvulaReal[]>([])
  const [riegos, setRiegos] = useState<RegistroRiego[]>([])
  const [riegosEnCurso, setRiegosEnCurso] = useState<RiegoEnCurso[]>([])
  const [terminandoId, setTerminandoId] = useState<string | null>(null)
  const [terminandoFertId, setTerminandoFertId] = useState<string | null>(null)
  const [fertRiego, setFertRiego] = useState<RiegoEnCurso | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [draft, setDraft] = useState<RiegoDraft>(emptyDraft)
  const [toast, setToast] = useState<string | null>(null)
  const [trabajadoresDb, setTrabajadoresDb] = useState<TrabajadorDb[]>([])

  const loadTrabajadoresDb = useCallback(async () => {
    const cached = await getCache<TrabajadorDb[]>('trabajadores', CACHE_TTL.trabajadores)
    if (cached) setTrabajadoresDb(cached)
    try {
      const { data } = await api.get<TrabajadorDb[]>('/trabajadores/', { params: { is_active: true } })
      setTrabajadoresDb(data)
      await setCache('trabajadores', data)
    } catch { /* offline */ }
  }, [])

  const loadValvulasReales = useCallback(async () => {
    const cached = await getCache<ValvulaReal[]>('valvulas', CACHE_TTL.valvulas)
    if (cached) setValvulasReales(cached)
    try {
      const data = await getValvulasReales()
      setValvulasReales(data)
      await setCache('valvulas', data)
    } catch { /* offline */ }
  }, [])

  const loadData = useCallback(async () => {
    const [cachedParcelas, cachedRiegos] = await Promise.all([
      getCache<Parcela[]>('parcelas', CACHE_TTL.parcelas),
      getCache<RegistroRiego[]>('riegos', CACHE_TTL.riegos),
    ])
    if (cachedParcelas) setParcelas(cachedParcelas)
    if (cachedRiegos) setRiegos(cachedRiegos)

    try {
      const [parcelasRes, riegosRes] = await Promise.all([
        api.get<Parcela[]>('/parcelas/mapa'),
        api.get<RegistroRiego[]>('/produccion/riego/?limit=10'),
      ])
      const active = parcelasRes.data.filter((p) => p.is_active)
      setParcelas(active)
      setRiegos(riegosRes.data)
      await Promise.all([
        setCache('parcelas', active),
        setCache('riegos', riegosRes.data),
      ])
    } catch { /* offline */ }
    finally { setRefreshing(false) }
  }, [])

  const loadRiegosEnCurso = useCallback(async () => {
    try {
      setRiegosEnCurso(await getRiegosEnCurso())
    } catch { /* offline */ }
  }, [])

  useEffect(() => {
    loadData(); loadRiegosEnCurso(); loadTrabajadoresDb(); loadValvulasReales()
  }, [loadData, loadRiegosEnCurso, loadTrabajadoresDb, loadValvulasReales])

  // Refetch cada 30s para detectar riegos iniciados/cerrados por otros
  // usuarios/dispositivos — el cronómetro que se ve en cada card se calcula
  // localmente (calcRiegoTotales contra "ahora"), no hace falta pegarle al
  // servidor cada segundo para eso.
  useEffect(() => {
    const t = setInterval(loadRiegosEnCurso, 30_000)
    return () => clearInterval(t)
  }, [loadRiegosEnCurso])

  // Tick de 1s puramente para forzar el re-render del cronómetro en pantalla
  // mientras haya al menos un riego en curso.
  const [, setTick] = useState(0)
  useEffect(() => {
    if (riegosEnCurso.length === 0) return
    const t = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [riegosEnCurso.length])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 1800)
    return () => clearTimeout(t)
  }, [toast])

  function onRefresh() { setRefreshing(true); loadData(); loadRiegosEnCurso() }

  async function handleTerminar(r: RiegoEnCurso, horas: number, litros: number | null) {
    Alert.alert(
      'Terminar riego',
      litros == null
        ? `Se va a registrar ${formatTranscurrido(horas)} de riego a manto (${MM_RIEGO_MANTO_DEFAULT} mm). ¿Confirmás?`
        : `Se va a registrar ${formatTranscurrido(horas)} y ${litros.toLocaleString('es-AR')} L aplicados. ¿Confirmás?`,
      [
        { text: 'Seguir regando', style: 'cancel' },
        {
          text: 'Terminar', style: 'default',
          onPress: async () => {
            if (terminandoId) return
            setTerminandoId(r.id)
            try {
              await terminarRiego(r.id)
              await Promise.all([loadRiegosEnCurso(), loadData()])
              setToast('Riego terminado ✓')
            } catch (e: unknown) {
              // La escritura puede haber llegado al servidor igual aunque la
              // respuesta no vuelva (hipo de red) — antes de mostrar error,
              // confirmamos contra el servidor si el riego ya no figura como
              // en curso (= sí se terminó) para no generar falsas alarmas.
              const sigueEnCurso = await getRiegosEnCurso()
                .then((lista) => lista.some((x) => x.id === r.id))
                .catch(() => true)
              if (!sigueEnCurso) {
                await Promise.all([loadRiegosEnCurso(), loadData()])
                setToast('Riego terminado ✓')
              } else {
                const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
                Alert.alert('Error', typeof detail === 'string' ? detail : 'No se pudo terminar el riego.')
              }
            } finally {
              setTerminandoId(null)
            }
          },
        },
      ],
    )
  }

  function handleTerminarFert(r: RiegoEnCurso, f: RiegoFertilizante) {
    Alert.alert(
      'Terminar fertilizante',
      `Se cierra ${f.insumo_nombre} en este riego. El riego sigue en curso. ¿Confirmás?`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Terminar', style: 'default',
          onPress: async () => {
            if (terminandoFertId) return
            setTerminandoFertId(f.id)
            try {
              await terminarFertilizante(r.id, f.id)
              await loadRiegosEnCurso()
              setToast('Fertilizante terminado ✓')
            } catch (e: unknown) {
              // The write may have landed without the response: re-check before alarming.
              const cerrado = await getRiegosEnCurso()
                .then((lista) => lista.find((x) => x.id === r.id)?.fertilizantes?.find((x) => x.id === f.id)?.fin != null)
                .catch(() => false)
              if (cerrado) {
                await loadRiegosEnCurso()
                setToast('Fertilizante terminado ✓')
              } else if (!(e as { response?: unknown })?.response) {
                Alert.alert('Sin conexión', 'No se pudo terminar el fertilizante sin señal. Probá de nuevo cuando vuelva.')
              } else {
                Alert.alert('Error', errorDetalle(e, 'No se pudo terminar el fertilizante.'))
              }
            } finally {
              setTerminandoFertId(null)
            }
          },
        },
      ],
    )
  }

  function startWizard() {
    setDraft({ ...emptyDraft, responsable: user?.full_name ?? '' })
    setModo('retroactivo')
    setStep('tipo')
  }

  // Location step for the current type (goteo: cabezal/parral/valves; manto: whole parcel).
  const stepUbicacion: Step = draft.tipo === 'manto' ? 'parcela_manto' : 'ubicacion'

  function elegirTipo(tipo: TipoRiego) {
    // Switching type discards the previous location/fertirriego choices: a
    // goteo parral + valves makes no sense for manto and vice versa.
    setDraft((d) => (d.tipo === tipo ? d : {
      ...d, tipo,
      cabezal: '', parcela: emptyDraft.parcela, valvulas: [],
      conFertirriego: false, producto: '', dosis: '', fertilizantes: [],
    }))
    setStep(tipo === 'manto' ? 'parcela_manto' : 'ubicacion')
  }

  // Primero se cambia de pantalla y despues se vacia el borrador: si algun render
  // intermedio viera el borrador vacio con step 'confirmar', StepConfirmar leeria
  // draft.parcela.nombre de null y tiraria el cartel "Algo salio mal" (visto en el
  // teléfono del encargado justo despues de guardar un riego).
  function resetWizard() {
    setStep('list')
    setDraft(emptyDraft)
  }

  // Header arrow: previous step; on the first step it closes the form.
  function atras() {
    switch (step) {
      case 'tipo': resetWizard(); break
      case 'ubicacion':
      case 'parcela_manto': setStep('tipo'); break
      case 'modo': setStep(stepUbicacion); break
      case 'horario': setStep('modo'); break
      case 'detalle': setStep(modo === 'iniciar' ? 'modo' : 'horario'); break
      case 'confirmar':
      case 'iniciar_confirmar': setStep('detalle'); break
      default: resetWizard()
    }
  }

  let wizard: ReactNode = null
  if (step === 'tipo') {
    wizard = <StepTipo onElegir={elegirTipo} />
  } else if (step === 'ubicacion') {
    wizard = (
      <StepUbicacion
        parcelas={parcelasFinca}
        valvulasReales={valvulasReales}
        initialCabezal={draft.cabezal || null}
        initialParcelaId={draft.parcela?.id ?? null}
        initialValvulas={draft.valvulas}
        onNext={(cabezal, parcela, valvulas) => {
          setDraft((d) => ({ ...d, cabezal, parcela, valvulas, tipo: 'goteo' }))
          setStep('modo')
        }}
        onBack={() => setStep('tipo')}
      />
    )
  } else if (step === 'parcela_manto') {
    wizard = (
      <StepParcelaManto
        parcelas={parcelasFinca}
        initialParcelaId={draft.parcela?.id ?? null}
        onNext={(parcela) => {
          setDraft((d) => ({
            ...d, parcela, tipo: 'manto', cabezal: '', valvulas: [],
            conFertirriego: false, producto: '', dosis: '', fertilizantes: [],
          }))
          setStep('modo')
        }}
        onBack={() => setStep('tipo')}
      />
    )
  } else if (step === 'modo') {
    wizard = (
      <StepModo
        onElegirRetroactivo={() => { setModo('retroactivo'); setStep('horario') }}
        onElegirIniciar={() => { setModo('iniciar'); setStep('detalle') }}
        onBack={() => setStep(stepUbicacion)}
      />
    )
  } else if (step === 'horario') {
    wizard = (
      <StepHorario
        initialFechaInicio={draft.fechaInicio}
        initialHoraInicio={draft.horaInicio}
        initialFechaFin={draft.fechaFin}
        initialHoraFin={draft.horaFin}
        onNext={(fechaInicio, horaInicio, fechaFin, horaFin) => {
          setDraft((d) => ({ ...d, fechaInicio, horaInicio, fechaFin, horaFin }))
          setStep('detalle')
        }}
        onBack={() => setStep('modo')}
      />
    )
  } else if (step === 'detalle') {
    wizard = (
      <StepDetalle
        initialConFertirriego={draft.conFertirriego}
        initialProducto={draft.producto}
        initialDosis={draft.dosis}
        initialFertilizantes={draft.fertilizantes}
        multiFertilizante={modo === 'iniciar'}
        initialResponsable={draft.responsable}
        permitirFertirriego={draft.tipo !== 'manto'}
        trabajadoresDb={trabajadoresDb}
        onNext={(conFertirriego, producto, dosis, responsable, responsable_id, fertilizantes) => {
          setDraft((d) => ({ ...d, conFertirriego, producto, dosis, fertilizantes, responsable, responsable_id }))
          setStep(modo === 'iniciar' ? 'iniciar_confirmar' : 'confirmar')
        }}
        onBack={() => setStep(modo === 'iniciar' ? 'modo' : 'horario')}
      />
    )
  } else if (step === 'confirmar' && draft.parcela) {
    wizard = (
      <StepConfirmar
        draft={draft}
        onSuccess={() => { resetWizard(); loadData(); setToast('Riego cargado ✓') }}
        onBack={() => setStep('detalle')}
      />
    )
  } else if (step === 'iniciar_confirmar' && draft.parcela) {
    wizard = (
      <StepIniciarConfirmar
        draft={draft}
        onSuccess={() => { resetWizard(); loadRiegosEnCurso(); setToast('Riego iniciado ✓') }}
        onBack={() => setStep('detalle')}
      />
    )
  }

  return (
    <View style={{ flex: 1 }}>
      {toast && (
        <View style={styles.toast} pointerEvents="none">
          <ICONS.completado size={18} color={colors.blanco} strokeWidth={ICON_STROKE} />
          <Text style={styles.toastText}>{toast}</Text>
        </View>
      )}
      <TouchableOpacity
        style={styles.newBtn}
        onPress={startWizard}
        activeOpacity={0.85}
      >
        <ICONS.agregar size={20} color={colors.blanco} strokeWidth={ICON_STROKE} />
        <Text style={styles.newBtnText}>Registrar riego</Text>
      </TouchableOpacity>
      <View style={{ marginHorizontal: 16 }}>
        <OfflineQueueBanner />
      </View>
      <RecentRiegos
        riegos={riegos}
        parcelas={parcelas}
        refreshing={refreshing}
        onRefresh={onRefresh}
        riegosEnCurso={riegosEnCurso}
        onTerminar={handleTerminar}
        terminandoId={terminandoId}
        onAgregarFert={setFertRiego}
        onTerminarFert={handleTerminarFert}
        terminandoFertId={terminandoFertId}
      />
      <AgregarFertilizanteSheet
        riegoId={fertRiego?.id ?? null}
        titulo={fertRiego
          ? `Cabezal ${fertRiego.cabezal ?? '—'} - ${parcelas.find((p) => p.id === fertRiego.parcela_id)?.nombre ?? '—'} - ${valvulasLabel(fertRiego.valvula)}`
          : ''}
        onClose={() => setFertRiego(null)}
        onAdded={() => { setFertRiego(null); loadRiegosEnCurso(); setToast('Fertilizante agregado ✓') }}
      />

      <FormModal title="Nuevo riego" onBack={atras} color={colors.cielo}>{wizard}</FormModal>
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.hueso },
  stepContainer: { flex: 1, backgroundColor: colors.hueso },
  stepTitle: { fontSize: 20, fontWeight: '800', color: colors.ink, marginBottom: 20 },
  fieldLabel: {
    fontSize: 11, fontWeight: '700', color: colors.ink60,
    letterSpacing: 0.6, textTransform: 'uppercase', marginBottom: 8,
  },
  sectionLabel: {
    fontSize: 11, fontWeight: '700', color: colors.niebla,
    letterSpacing: 0.8, textTransform: 'uppercase', marginBottom: 10,
  },
  hintText: { fontSize: 12, color: colors.ink60, marginTop: 8, fontStyle: 'italic' },
  errorText: { fontSize: 12, color: colors.sangre, marginTop: 8 },
  suggestBox: {
    backgroundColor: colors.blanco, borderRadius: 10, borderWidth: 1, borderColor: colors.hueso,
    marginTop: -8, marginBottom: 14, overflow: 'hidden',
  },
  suggestItem: { paddingVertical: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: colors.hueso },
  suggestItemText: { fontSize: 14, color: colors.ink, fontWeight: '500' },

  // chip grids (cabezal / parral / valvula)
  chipGridWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  cabezalChip: {
    paddingHorizontal: 16, paddingVertical: 12, borderRadius: 12,
    borderWidth: 1.5, borderColor: colors.hueso, backgroundColor: colors.blanco,
  },
  cabezalChipActive: { backgroundColor: colors.cielo, borderColor: colors.cielo },
  cabezalChipText: { fontSize: 14, color: colors.ink, fontWeight: '700' },
  cabezalChipTextActive: { color: colors.blanco },

  parcelaChip: {
    paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10,
    borderWidth: 1.5, borderColor: colors.hueso, backgroundColor: colors.blanco,
  },
  parcelaChipActive: { backgroundColor: colors.burdeos[600], borderColor: colors.burdeos[600] },
  parcelaChipText: { fontSize: 13, color: colors.ink, fontWeight: '600' },
  parcelaChipTextActive: { color: colors.blanco },

  valvulaChip: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10,
    borderWidth: 1.5, borderColor: colors.cielo, backgroundColor: colors.blanco,
  },
  valvulaChipActive: { backgroundColor: colors.cielo },
  valvulaChipText: { fontSize: 13, color: colors.cielo, fontWeight: '700' },
  valvulaChipTextActive: { color: colors.blanco },

  emptyText: { fontSize: 13, color: colors.niebla, fontStyle: 'italic', paddingVertical: 8 },

  // date/time
  dateTimeRow: { flexDirection: 'row', gap: 8 },
  dateBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    borderRadius: 12, borderWidth: 1, borderColor: colors.hueso,
    backgroundColor: colors.blanco, paddingVertical: 14, paddingHorizontal: 14,
  },
  dateBtnText: { fontSize: 14, color: colors.ink, fontWeight: '600' },

  previewCard: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#e0f2fe', borderRadius: 10, paddingVertical: 12, paddingHorizontal: 14,
    marginTop: 16,
  },
  previewText: { fontSize: 14, color: colors.cielo, fontWeight: '700' },

  // toggle (fertirriego)
  toggleRow: { flexDirection: 'row', gap: 8 },
  toggleBtn: {
    flex: 1, alignItems: 'center', paddingVertical: 12, borderRadius: 10,
    borderWidth: 1.5, borderColor: colors.hueso, backgroundColor: colors.blanco,
  },
  toggleBtnActive: { backgroundColor: colors.cielo, borderColor: colors.cielo },
  toggleBtnText: { fontSize: 14, color: colors.ink, fontWeight: '600' },
  toggleBtnTextActive: { color: colors.blanco },

  input: {
    backgroundColor: colors.blanco, borderRadius: 12,
    borderWidth: 1, borderColor: colors.borde,
    paddingHorizontal: 14, fontSize: 15, color: colors.ink, marginBottom: 14, height: 48,
  },

  // summary
  summaryCard: {
    backgroundColor: colors.blanco, borderRadius: 16,
    borderWidth: 1, borderColor: colors.hueso, overflow: 'hidden',
  },
  summaryRow: {
    flexDirection: 'row', justifyContent: 'space-between',
    alignItems: 'center', paddingHorizontal: 16, paddingVertical: 14,
  },
  summaryRowBorder: { borderBottomWidth: 1, borderBottomColor: colors.hueso },
  summaryRowHighlight: { backgroundColor: '#e0f2fe' },
  summaryLabel: { fontSize: 13, color: colors.ink60, fontWeight: '600' },
  summaryValue: { fontSize: 14, color: colors.ink, fontWeight: '700' },

  actionRow: { flexDirection: 'row', gap: 10 },
  primaryBtn: {
    height: 52, backgroundColor: colors.cielo, borderRadius: 12,
    justifyContent: 'center', alignItems: 'center', flexDirection: 'row',
  },
  primaryBtnText: { color: colors.blanco, fontSize: 16, fontWeight: '700' },
  secondaryBtn: {
    flex: 1, height: 52, borderRadius: 12,
    borderWidth: 1.5, borderColor: colors.hueso,
    backgroundColor: colors.blanco, justifyContent: 'center', alignItems: 'center',
  },
  secondaryBtnText: { color: colors.ink, fontSize: 15, fontWeight: '600' },

  // modal header (shared by DatePickerModal / TimePickerModal)
  modalHeader: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingVertical: 14,
    borderBottomWidth: 1, borderBottomColor: colors.hueso,
  },
  modalTitle: { fontSize: 16, fontWeight: '700', color: colors.ink },
  closeBtn: { padding: 4 },

  // new btn
  newBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: colors.cielo, borderRadius: 14,
    margin: 16, paddingVertical: 16, paddingHorizontal: 20,
    justifyContent: 'center',
    shadowColor: colors.cielo,
    shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.25, shadowRadius: 8, elevation: 4,
  },
  newBtnText: { color: colors.blanco, fontSize: 16, fontWeight: '700' },

  // recent
  riegoCard: {
    backgroundColor: colors.blanco, borderRadius: 14, padding: 14, marginBottom: 8,
    shadowColor: colors.ink,
    shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.05, shadowRadius: 6, elevation: 2,
  },
  riegoCardHeader: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8,
  },
  riegoNombre: { fontSize: 15, fontWeight: '700', color: colors.ink },
  riegoDate: { fontSize: 12, color: colors.niebla },
  riegoBadges: { flexDirection: 'row', gap: 6, marginBottom: 6, flexWrap: 'wrap' },
  badge: {
    backgroundColor: colors.crema, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6,
  },
  badgeText: { fontSize: 11, fontWeight: '700', color: colors.burdeos[600] },
  riegoResp: { fontSize: 12, color: colors.cielo, fontWeight: '600' },

  emptyState: { alignItems: 'center', paddingVertical: 40 },
  emptyStateTitle: { fontSize: 14, color: colors.niebla, marginTop: 10 },

  // modo (bifurcación cargar ya hecho vs iniciar ahora)
  modoCard: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    backgroundColor: colors.blanco, borderRadius: 14, padding: 16,
    borderWidth: 1, borderColor: colors.hueso,
    shadowColor: colors.ink,
    shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.05, shadowRadius: 6, elevation: 2,
  },
  modoCardTitle: { fontSize: 15, fontWeight: '700', color: colors.ink },
  modoCardSub: { fontSize: 12, color: colors.ink60, marginTop: 2 },

  // segmented tabs (En curso / Realizados) — mismo patrón que la pestaña Fito
  segment: {
    flexDirection: 'row', backgroundColor: colors.blanco, borderRadius: 12,
    padding: 4, marginBottom: 16, borderWidth: 1, borderColor: colors.borde,
  },
  segmentBtn: { flex: 1, paddingVertical: 10, borderRadius: 9, alignItems: 'center' },
  segmentBtnActive: { backgroundColor: colors.cielo },
  segmentText: { fontSize: 14, fontWeight: '700', color: colors.ink60 },
  segmentTextActive: { color: colors.blanco },

  // riegos en curso
  enCursoCard: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: colors.crema, borderRadius: 14, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: colors.hueso,
  },
  enCursoStats: { fontSize: 13, color: colors.cielo, fontWeight: '700', fontFamily: fonts.mono, marginTop: 2 },
  terminarBtn: {
    backgroundColor: colors.cielo, borderRadius: 10,
    paddingVertical: 10, paddingHorizontal: 14, flexShrink: 0,
  },
  terminarBtnText: { color: colors.blanco, fontSize: 13, fontWeight: '700' },
  fertBox: { marginTop: 10, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.hueso, gap: 6 },
  fertItem: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  fertNombre: { fontSize: 13, fontWeight: '700', color: colors.ink },
  fertDetalle: { fontSize: 12, color: colors.ink60 },
  fertTerminado: { fontSize: 12, fontWeight: '700', color: colors.ink60 },
  fertTerminarBtn: {
    borderRadius: 8, borderWidth: 1.5, borderColor: colors.cielo,
    paddingVertical: 6, paddingHorizontal: 10, flexShrink: 0,
  },
  fertTerminarText: { color: colors.cielo, fontSize: 12, fontWeight: '700' },
  fertAddBtn: { alignSelf: 'flex-start', paddingVertical: 6 },
  fertAddText: { color: colors.cielo, fontSize: 13, fontWeight: '700' },
  // start form: fertilizer rows
  fertFila: { marginBottom: 8 },
  fertQuitar: { color: colors.ink60, fontSize: 13, fontWeight: '600', marginBottom: 12 },
  fertWarn: { fontSize: 14, color: colors.ink60, lineHeight: 20 },

  // toast
  toast: {
    position: 'absolute', top: 16, left: 20, right: 20, zIndex: 10,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: colors.cielo, borderRadius: 14,
    paddingVertical: 12, paddingHorizontal: 16,
    shadowColor: colors.ink,
    shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.2, shadowRadius: 10, elevation: 6,
  },
  toastText: { color: colors.blanco, fontSize: 14, fontWeight: '700' },
})
