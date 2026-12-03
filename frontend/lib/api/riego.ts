import api from '@/lib/api'

// El backend persiste inicio/fin en UTC (columnas timestamptz). El campo
// `valvula` fija la referencia horaria del negocio en Argentina, así que
// cualquier fecha/hora que se muestre al usuario debe convertirse
// explícitamente a este huso — nunca "recortar" el string ISO crudo, porque
// esos dígitos están en UTC, no en hora local.
export const TZ_ARGENTINA = 'America/Argentina/San_Juan'

// Devuelve "YYYY-MM-DD" en hora de Argentina a partir de un ISO datetime UTC.
export function formatFechaLocal(iso: string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ_ARGENTINA, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(iso))
}

// Devuelve "HH:mm" en hora de Argentina a partir de un ISO datetime UTC.
export function formatHoraLocal(iso: string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ_ARGENTINA, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(iso))
}

// "Hoy" en fecha de Argentina (evita que toISOString(), que es UTC, muestre
// el día siguiente/anterior según la hora del día en que se abre el form).
export function hoyArgentina(): string {
  return formatFechaLocal(new Date().toISOString())
}

// Cada válvula riega 1 ha: 16,000 L/h → 1.6 mm/h sobre esa ha.
export const MM_POR_HORA = 1.6
export const LITROS_POR_HORA_VALVULA = 16_000
// Referencia agronómica para el suelo de Media Agua: 6.000.000 L/ha/año.
export const LITROS_OBJETIVO_ANUAL_POR_HA = 6_000_000

// Riego a manto por superficie: se riega la parcela completa (parral o
// potrero), sin elegir válvulas. Los manto nuevos aplican una lámina fija en mm
// (ver calcMantoResumen). Los manto históricos (con válvulas) usan el factor 4
// y vienen en `factor_aplicado`.
export type TipoRiego = 'goteo' | 'manto'
export const FACTOR_MANTO_SUPERFICIE = 4
export const TIPO_RIEGO_LABELS: Record<TipoRiego, string> = { goteo: 'Goteo', manto: 'Manto' }

// Rounding to 4 decimals avoids ceil() bumping 1.00000001 ha to 2 valves.
export function valvulasManto(superficieHa: number): number {
  return Math.max(1, Math.ceil(Math.round(superficieHa * 10_000) / 10_000))
}

// Manto nuevo: lámina fija (parámetro `mm_riego_manto`, 60 por defecto) sobre
// toda la parcela. litros = mm × ha × 10.000 (1 mm sobre 1 ha = 10.000 L).
// Se usa de fallback cuando el rol no puede leer el parámetro.
export const MM_MANTO_DEFAULT = 60

export function calcMantoResumen(mm: number, superficieHa: number): { mm: number; litros: number } {
  return { mm, litros: Math.round(mm * superficieHa * 10_000) }
}

// Catálogo real de válvulas (nombre físico del GeoJSON, ej. "21", "SU1"),
// poblado en el backend desde Valvulas.geojson vía scripts/seed_valvulas.py.
// El cabezal es un atributo de la válvula, no de la parcela — una misma
// parcela puede tener válvulas alimentadas por cabezales distintos (caso
// real: Parral 2, válvula "21" en cabezal 2 vs. "22"/"23" en cabezal 1).
export interface ValvulaReal {
  id: string
  nombre: string
  parcela_id: string
  cabezal: number
  orden: number | null
  lat: number
  lon: number
}

// Backend `detail` string when present (e.g. 409/422 manto rules), else fallback.
export function riegoErrorDetail(e: unknown, fallback: string): string {
  const detail = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  return typeof detail === 'string' && detail ? detail : fallback
}

export async function getValvulasReales(params?: { parcela_id?: string; cabezal?: number }): Promise<ValvulaReal[]> {
  const { data } = await api.get('/produccion/valvulas', { params })
  return data
}

export function calcMm(
  fechaInicio: string, horaInicio: string,
  fechaFin: string, horaFin: string,
  nValvulas: number = 1,
  factor: number = 1,
): { horas: number; mm: number; litros: number } | null {
  if (!fechaInicio || !horaInicio || !fechaFin || !horaFin) return null
  const start = new Date(`${fechaInicio}T${horaInicio}:00`)
  const end = new Date(`${fechaFin}T${horaFin}:00`)
  const horas = (end.getTime() - start.getTime()) / 3600000
  if (horas <= 0) return null
  const n = nValvulas > 0 ? nValvulas : 1
  const f = factor
  return {
    horas: Math.round(horas * 100) / 100,
    // mm es la lámina aplicada por válvula (uniforme, no escala con la cantidad de válvulas)
    mm: Math.round(horas * MM_POR_HORA * f * 100) / 100,
    // litros totales sí escalan: cada válvula riega su propia hectárea
    litros: Math.round(horas * LITROS_POR_HORA_VALVULA * f * n),
  }
}

// Litros/duración acumulados hasta ahora para un riego en curso (sin fin
// todavía) — mismo cálculo que calcMm pero contra el reloj, se llama en cada
// tick del cronómetro en pantalla, no contra el servidor.
export function calcEnCurso(
  inicioISO: string, nValvulas: number, factor: number,
): { horas: number; mm: number; litros: number } {
  const horas = Math.max(0, (Date.now() - new Date(inicioISO).getTime()) / 3600000)
  const n = nValvulas > 0 ? nValvulas : 1
  const f = factor
  return {
    horas: Math.round(horas * 100) / 100,
    mm: Math.round(horas * MM_POR_HORA * f * 100) / 100,
    litros: Math.round(horas * LITROS_POR_HORA_VALVULA * f * n),
  }
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface RiegoCreate {
  fecha: string
  parcela_id: string
  cabezal?: string
  valvula?: string
  tipo?: TipoRiego
  inicio: string
  fin: string
  mm_aplicados?: number
  fertilizante_nombre?: string
  fertilizante_dosis_lt_ha?: number
  responsable: string
  responsable_id?: string
  idempotency_key?: string
}

export interface RiegoUpdate {
  fecha?: string
  parcela_id?: string
  cabezal?: string
  valvula?: string
  tipo?: TipoRiego
  inicio?: string
  fin?: string
  mm_aplicados?: number
  fertilizante_nombre?: string
  fertilizante_dosis_lt_ha?: number
  responsable?: string
  responsable_id?: string
}

export interface RiegoResponse {
  id: string
  fecha: string
  parcela_id: string
  cabezal: string | null
  valvula: string | null
  tipo: TipoRiego
  inicio: string
  fin: string
  duracion_horas: number
  mm_aplicados: number | null
  n_valvulas: number
  factor_aplicado: number
  litros_aplicados: number
  fertilizante_nombre: string | null
  fertilizante_dosis_lt_ha: number | null
  fertilizantes: RiegoFertilizante[]
  responsable: string
  responsable_id: string | null
  created_by: string
  created_at: string
}

// Fertirriego row (goteo only): one per fertilizer, each with its own Terminar.
export interface RiegoFertilizante {
  id: string
  riego_id: string
  insumo_id: string
  insumo_nombre: string
  insumo_unidad: string
  dosis_lt_ha: number
  superficie_ha: number
  cantidad: number
  inicio: string
  fin: string | null
  created_by_username: string | null
}

export interface RiegoFertilizanteInput {
  insumo_id: string
  dosis_lt_ha: number
}

export interface RiegoFilter {
  fecha_desde?: string
  fecha_hasta?: string
  parcela_id?: string
  cabezal?: string
  responsable?: string
  skip?: number
  limit?: number
}

// Riego "en curso": arrancó (inicio) pero todavía no se cerró (sin fin).
export interface RiegoIniciarInput {
  parcela_id: string
  cabezal?: string
  valvula?: string
  tipo?: TipoRiego
  responsable: string
  responsable_id?: string
  fertilizante_nombre?: string
  fertilizante_dosis_lt_ha?: number
  fertilizantes?: RiegoFertilizanteInput[]
  idempotency_key?: string
}

export interface RiegoEnCurso {
  id: string
  fecha: string
  parcela_id: string
  cabezal: string | null
  valvula: string | null
  tipo: TipoRiego
  inicio: string
  n_valvulas: number
  factor_aplicado: number
  responsable: string
  responsable_id: string | null
  fertilizante_nombre: string | null
  fertilizantes: RiegoFertilizante[]
}

// ── API calls ─────────────────────────────────────────────────────────────────

// Decimal fields can arrive as strings in JSON: coerce once here.
export function parseFertilizante(f: RiegoFertilizante): RiegoFertilizante {
  return {
    ...f,
    dosis_lt_ha: Number(f.dosis_lt_ha),
    superficie_ha: Number(f.superficie_ha),
    cantidad: Number(f.cantidad),
    fin: f.fin ?? null,
    created_by_username: f.created_by_username ?? null,
  }
}

function withFactor<T extends { factor_aplicado: number; fertilizantes?: RiegoFertilizante[] }>(r: T): T {
  return {
    ...r,
    factor_aplicado: Number(r.factor_aplicado),
    fertilizantes: (r.fertilizantes ?? []).map(parseFertilizante),
  }
}

export async function getRiegos(params: RiegoFilter): Promise<RiegoResponse[]> {
  const { data } = await api.get('/produccion/riego/', { params })
  return (data as RiegoResponse[]).map(withFactor)
}

export async function createRiego(data: RiegoCreate): Promise<RiegoResponse> {
  const { data: res } = await api.post('/produccion/riego/', data)
  return withFactor(res)
}

export async function updateRiego(id: string, data: RiegoUpdate): Promise<RiegoResponse> {
  const { data: res } = await api.put(`/produccion/riego/${id}`, data)
  return withFactor(res)
}

export async function deleteRiego(id: string): Promise<void> {
  await api.delete(`/produccion/riego/${id}`)
}

export async function getRiegosEnCurso(): Promise<RiegoEnCurso[]> {
  const { data } = await api.get('/produccion/riego/en-curso')
  return (data as RiegoEnCurso[]).map(withFactor)
}

export async function iniciarRiego(data: RiegoIniciarInput): Promise<RiegoEnCurso> {
  const { data: res } = await api.post('/produccion/riego/iniciar', data)
  return withFactor(res)
}

export async function terminarRiego(id: string, fin?: string): Promise<RiegoResponse> {
  const { data: res } = await api.post(`/produccion/riego/${id}/terminar`, fin ? { fin } : {})
  return withFactor(res)
}

// Fertilizers added during a riego. A fresh idempotency key must be generated
// per attempt by the caller (newIdempotencyKey) and reused only on retries.
export async function addRiegoFertilizante(
  riegoId: string,
  input: RiegoFertilizanteInput & { idempotency_key?: string },
): Promise<RiegoFertilizante> {
  const { data } = await api.post(`/produccion/riego/${riegoId}/fertilizantes`, input)
  return parseFertilizante(data)
}

export async function terminarRiegoFertilizante(riegoId: string, id: string): Promise<RiegoFertilizante> {
  const { data } = await api.post(`/produccion/riego/${riegoId}/fertilizantes/${id}/terminar`)
  return parseFertilizante(data)
}

export async function deleteRiegoFertilizante(riegoId: string, id: string): Promise<void> {
  await api.delete(`/produccion/riego/${riegoId}/fertilizantes/${id}`)
}

export async function getRiegoFertilizantes(riegoId: string): Promise<RiegoFertilizante[]> {
  const { data } = await api.get(`/produccion/riego/${riegoId}/fertilizantes`)
  return (data as RiegoFertilizante[]).map(parseFertilizante)
}

// Planilla de cumplimiento de riego: parcelas (filas) x meses (columnas). Cada
// riego cae en el mes de su fecha (hora de Argentina). Los Decimal llegan como
// string (o null si el riego sigue en curso): pasar por Number() antes de formatear.
export type PlanillaTipo = TipoRiego | 'ambos'

export interface PlanillaRiegoCelda {
  fecha_inicio: string
  horas: string | null
  mm: string | null
  tipo: TipoRiego
  en_curso: boolean
}

export interface PlanillaRiegoFila {
  parcela_id: string
  parcela_nombre: string
  celdas: Record<string, PlanillaRiegoCelda[]>
}

export interface PlanillaRiegoResponse {
  meses: string[]
  filas: PlanillaRiegoFila[]
}

export async function getPlanillaRiego(params: {
  desde?: string
  hasta?: string
  tipo?: PlanillaTipo
  parcela_id?: string
}): Promise<PlanillaRiegoResponse> {
  const { data } = await api.get('/produccion/riego/planilla', { params })
  return data
}

// Cumplimiento por parcela y mes, por VOLUMEN: m3 aplicados vs esperados
// (calendario de campaña, riego estándar de 38,4 mm sobre la superficie).
// Decimal -> string. Sin superficie: m3_esperados, lámina, equivalentes y pct
// son null. cumplimiento_pct también es null en meses sin riegos esperados.
export interface PlanillaCumplimientoCelda {
  m3_aplicados: string
  m3_esperados: string | null
  lamina_aplicada_mm: string | null
  riegos_equivalentes: string | null
  riegos_esperados: string
  cumplimiento_pct: string | null
}

export interface PlanillaCumplimientoFila {
  parcela_id: string
  parcela_nombre: string
  celdas: Record<string, PlanillaCumplimientoCelda>
}

export interface PlanillaCumplimientoResponse {
  meses: string[]
  filas: PlanillaCumplimientoFila[]
}

export async function getPlanillaCumplimientoRiego(params: {
  desde?: string
  hasta?: string
  tipo?: PlanillaTipo
  parcela_id?: string
}): Promise<PlanillaCumplimientoResponse> {
  const { data } = await api.get('/produccion/riego/planilla/cumplimiento', { params })
  return data
}
