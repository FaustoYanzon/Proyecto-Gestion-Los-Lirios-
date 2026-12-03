// Fertirriego (goteo) products attached to a riego. Writes need connection (no offline
// queue): the server debits stock (dosis x valve surface), so a replay must never double-apply.
// Decimals arrive as JSON strings: converted to number here, in the API layer.
import api, { parseFertilizante } from './api'
import { getInsumosStock, type InsumoStock } from './depositos'
import type { RiegoFertilizante } from './types'

export type InsumosRiegoResult =
  | { ok: true; insumos: InsumoStock[] }
  | { ok: false; reason: 'forbidden' | 'offline' }

// GET /insumos is encargado-and-up on the backend; other roles get 403.
export async function getInsumosRiego(): Promise<InsumosRiegoResult> {
  try {
    return { ok: true, insumos: await getInsumosStock('riego') }
  } catch (e: unknown) {
    const status = (e as { response?: { status?: number } })?.response?.status
    return { ok: false, reason: status === 403 ? 'forbidden' : 'offline' }
  }
}

export async function agregarFertilizante(
  riegoId: string, body: { insumo_id: string; dosis_lt_ha: number; idempotency_key: string },
): Promise<RiegoFertilizante> {
  const { data } = await api.post<RiegoFertilizante>(`/produccion/riego/${riegoId}/fertilizantes`, body)
  return parseFertilizante(data)
}

export async function terminarFertilizante(riegoId: string, id: string): Promise<void> {
  await api.post(`/produccion/riego/${riegoId}/fertilizantes/${id}/terminar`, {})
}

// Dosis column accepts a positive decimal; comma is allowed (es-AR decimal-pad).
export function dosisValida(texto: string): boolean {
  const t = texto.trim()
  return /^\d{1,6}([.,]\d{1,3})?$/.test(t) && Number(t.replace(',', '.')) > 0
}

export function dosisANumero(texto: string): number {
  return Number(texto.trim().replace(',', '.'))
}

export function errorDetalle(e: unknown, fallback: string): string {
  const detail = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  return typeof detail === 'string' ? detail : fallback
}

export function sinConexion(e: unknown): boolean {
  return !(e as { response?: unknown })?.response
}
