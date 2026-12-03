import axios from 'axios'
import * as SecureStore from 'expo-secure-store'

export const TOKEN_KEY = 'loslirios_token'
export const REFRESH_TOKEN_KEY = 'loslirios_refresh_token'
export const API_BASE = process.env.EXPO_PUBLIC_API_URL ?? 'http://192.168.0.111:8000'

const api = axios.create({
  baseURL: API_BASE,
  timeout: 30000,
})

api.interceptors.request.use(async (config) => {
  const token = await SecureStore.getItemAsync(TOKEN_KEY)
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

function hasIdempotencyKey(config: import('axios').InternalAxiosRequestConfig | undefined): boolean {
  if (!config?.data) return false
  try {
    const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data
    return typeof body?.idempotency_key === 'string' && body.idempotency_key.length > 0
  } catch {
    return false
  }
}

// Single-flight: concurrent 401s while the access token is expired share one
// POST /auth/refresh instead of each firing its own. Bare axios (not `api`)
// on purpose — avoids recursing back through these same interceptors.
let refreshPromise: Promise<string | null> | null = null

async function refreshAccessToken(): Promise<string | null> {
  const refreshToken = await SecureStore.getItemAsync(REFRESH_TOKEN_KEY)
  if (!refreshToken) return null
  if (!refreshPromise) {
    refreshPromise = axios
      .post(`${API_BASE}/auth/refresh`, { refresh_token: refreshToken })
      .then(async ({ data }) => {
        await SecureStore.setItemAsync(TOKEN_KEY, data.access_token)
        return data.access_token as string
      })
      .catch(() => null)
      .finally(() => {
        refreshPromise = null
      })
  }
  return refreshPromise
}

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    // No response at all can mean the request never reached the server (dropped
    // connection, DNS hiccup, momentary wifi flake) — but it can also mean a
    // timeout where the request DID reach the server and was processed, and only
    // the response got lost on the way back. Auto-retrying is only safe for
    // idempotent methods (GET) — retrying a plain POST here could silently
    // create a duplicate if the original write already succeeded. A write that
    // carries an idempotency_key is also safe to retry: the backend recognizes
    // the key and returns the record it already created instead of duplicating
    // it (2026-07-29, confirmed against a real "response lost, save actually
    // succeeded" case — the form was showing a false error on a write that had
    // gone through fine).
    const method = error.config?.method?.toLowerCase()
    const retryable = method === 'get' || (method !== 'get' && hasIdempotencyKey(error.config))
    if (!error.response && !error.config?._retried && retryable) {
      error.config._retried = true
      return api(error.config)
    }
    if (error.response?.status === 401) {
      const url = error.config?.url
      const isAuthEndpoint = url === '/auth/login' || url === '/auth/refresh'
      if (!isAuthEndpoint && !error.config?._refreshed) {
        error.config._refreshed = true
        const newToken = await refreshAccessToken()
        if (newToken) {
          error.config.headers.Authorization = `Bearer ${newToken}`
          return api(error.config)
        }
      }
      await SecureStore.deleteItemAsync(TOKEN_KEY)
      await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY)
      // Navigation handled by auth store watcher
    }
    return Promise.reject(error)
  }
)

export default api

// ─── Cosecha ──────────────────────────────────────────────────────────────────

import type { RegistroCosecha, RegistroCosechaCreate } from './types'

export async function getCosechas(params?: {
  temporada?: number
  limit?: number
}): Promise<RegistroCosecha[]> {
  const { data } = await api.get<RegistroCosecha[]>('/produccion/cosecha/', { params })
  return data
}

export async function createCosecha(payload: RegistroCosechaCreate): Promise<RegistroCosecha> {
  const { data } = await api.post<RegistroCosecha>('/produccion/cosecha/', payload)
  return data
}

export async function deleteCosecha(id: string): Promise<void> {
  await api.delete(`/produccion/cosecha/${id}`)
}

// ─── Riego en curso ───────────────────────────────────────────────────────────

import type { RiegoEnCurso, RiegoIniciarPayload, ValvulaReal } from './types'
import type { RiegoFertilizante } from './types'

// Decimal fields can arrive as strings in JSON: coerce factor_aplicado once
// here so the on-screen chronometer can multiply with it safely.
export function withFactor<T extends { factor_aplicado: number }>(r: T): T {
  return { ...r, factor_aplicado: Number(r.factor_aplicado) }
}

// Decimals (dosis, superficie, cantidad) arrive as strings.
export function parseFertilizante(f: RiegoFertilizante): RiegoFertilizante {
  return {
    ...f,
    dosis_lt_ha: Number(f.dosis_lt_ha),
    superficie_ha: Number(f.superficie_ha),
    cantidad: Number(f.cantidad),
  }
}

export function parseFertilizantes(list: RiegoFertilizante[] | undefined | null): RiegoFertilizante[] {
  return (list ?? []).map(parseFertilizante)
}

function parseRiegoEnCurso(r: RiegoEnCurso): RiegoEnCurso {
  return { ...withFactor(r), fertilizantes: parseFertilizantes(r.fertilizantes) }
}

export async function getRiegosEnCurso(): Promise<RiegoEnCurso[]> {
  const { data } = await api.get<RiegoEnCurso[]>('/produccion/riego/en-curso')
  return data.map(parseRiegoEnCurso)
}

// Catálogo real de válvulas (nombre físico del GeoJSON, ej. "21", "SU1") —
// reemplaza VALVULAS_POR_PARCELA/CABEZAL_VALVULAS hardcodeados. El cabezal es
// un atributo de la válvula, no de la parcela (caso real: Parral 2 reparte
// sus válvulas entre 2 cabezales distintos).
export async function getValvulasReales(): Promise<ValvulaReal[]> {
  const { data } = await api.get<ValvulaReal[]>('/produccion/valvulas')
  return data
}

export async function iniciarRiego(payload: RiegoIniciarPayload): Promise<RiegoEnCurso> {
  const { data } = await api.post<RiegoEnCurso>('/produccion/riego/iniciar', payload)
  return parseRiegoEnCurso(data)
}

export async function terminarRiego(id: string): Promise<void> {
  await api.post(`/produccion/riego/${id}/terminar`, {})
}

// ─── Estado de Campaña (calendario único) ─────────────────────────────────────

import type {
  CumplimientoRiegoParcela, EstadoActualVariedad, EstadoVariedadCampanaPayload,
} from './types'

export async function getEstadoCampanaActual(): Promise<EstadoActualVariedad[]> {
  const { data } = await api.get<EstadoActualVariedad[]>('/produccion/estado-campana/actual')
  return data
}

export async function getCumplimientoRiego(): Promise<CumplimientoRiegoParcela[]> {
  const { data } = await api.get<CumplimientoRiegoParcela[]>(
    '/produccion/estado-campana/cumplimiento-riego',
  )
  return data
}

export async function postEstadoVariedadCampana(
  payload: EstadoVariedadCampanaPayload,
): Promise<void> {
  await api.post('/produccion/estado-campana/', payload)
}

// ─── Órdenes de Aplicación ──────────────────────────────────────────────────

import type {
  OrdenAplicacion, OrdenAplicacionParcelaItem, OrdenAplicacionValvulaItem, RegistroFitosanitario,
  ResultadoValvula,
} from './types'

export async function getOrdenesPendientes(): Promise<OrdenAplicacion[]> {
  const { data } = await api.get<OrdenAplicacion[]>('/ordenes-aplicacion/pendientes')
  return data
}

export async function getOrdenesCampania(temporada: number): Promise<OrdenAplicacion[]> {
  const { data } = await api.get<OrdenAplicacion[]>('/ordenes-aplicacion/', {
    params: { temporada },
  })
  return data
}

// Every fito record of the campaign (May -> April). The backend defaults to
// 100 rows, so page in batches of 1000 until a short page comes back.
export async function getRegistrosCampania(temporada: number): Promise<RegistroFitosanitario[]> {
  const LOTE_MAX = 1000
  const todos: RegistroFitosanitario[] = []
  for (let skip = 0; ; skip += LOTE_MAX) {
    const { data } = await api.get<RegistroFitosanitario[]>('/produccion/fitosanitarios/', {
      params: {
        fecha_desde: `${temporada}-05-01`,
        fecha_hasta: `${temporada + 1}-04-30`,
        limit: LOTE_MAX,
        skip,
      },
    })
    todos.push(...data)
    if (data.length < LOTE_MAX) return todos
  }
}

export async function confirmarAplicacionOrden(
  ordenId: string,
  ordenParcelaId: string,
  observaciones?: string,
): Promise<OrdenAplicacionParcelaItem> {
  const { data } = await api.post<OrdenAplicacionParcelaItem>(
    `/ordenes-aplicacion/${ordenId}/parcelas/${ordenParcelaId}/confirmar`,
    { observaciones: observaciones || undefined },
  )
  return data
}

export async function confirmarValvulaOrden(
  ordenId: string,
  ordenValvulaId: string,
  body: { resultado: ResultadoValvula; responsable_id?: string; observaciones?: string },
): Promise<OrdenAplicacionValvulaItem> {
  const { data } = await api.post<OrdenAplicacionValvulaItem>(
    `/ordenes-aplicacion/${ordenId}/valvulas/${ordenValvulaId}/confirmar`,
    body,
  )
  return data
}

// Reverts a confirmed valve to pendiente; backend returns stock and deletes the fito record.
export async function deshacerValvulaOrden(ordenId: string, ordenValvulaId: string): Promise<void> {
  await api.post(`/ordenes-aplicacion/${ordenId}/valvulas/${ordenValvulaId}/deshacer`)
}

export async function subirFotoValvula(ordenValvulaId: string, uri: string): Promise<void> {
  const formData = new FormData()
  // Mismo shape de React Native que subirFotoAplicacion (no es un File del DOM).
  formData.append('file', {
    uri, name: 'aplicacion.jpg', type: 'image/jpeg',
  } as any)
  await api.post(`/ordenes-aplicacion/valvulas/${ordenValvulaId}/fotos`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  })
}

export async function subirFotoAplicacion(ordenParcelaId: string, uri: string): Promise<void> {
  const formData = new FormData()
  // Ver nota de FormData con uri/name/type en perfil.tsx (upload de avatar) --
  // mismo shape de React Native, no es un File real del DOM.
  formData.append('file', {
    uri, name: 'aplicacion.jpg', type: 'image/jpeg',
  } as any)
  await api.post(`/ordenes-aplicacion/parcelas/${ordenParcelaId}/fotos`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  })
}
