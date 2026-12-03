import api from '@/lib/api'

export type UnidadInsumo = 'kg' | 'lt'
export type TipoInsumo = 'fitosanitario' | 'vario' | 'riego'
export type TipoMovimientoStock = 'ingreso' | 'egreso' | 'egreso_aplicacion' | 'ajuste'

export interface InsumoResponse {
  id: string
  nombre: string
  unidad: UnidadInsumo
  tipo: TipoInsumo
  categoria: string | null
  stock_actual: number
  requiere_maquina: boolean
  is_active: boolean
  created_at: string
}

export interface InsumoUpdate {
  nombre?: string
  unidad?: UnidadInsumo
  tipo?: TipoInsumo
  categoria?: string
  requiere_maquina?: boolean
  is_active?: boolean
}

export interface MovimientoStockResponse {
  id: string
  insumo_id: string
  tipo: TipoMovimientoStock
  cantidad: number
  fecha: string
  observacion: string | null
  destino: string | null
  maquina_id: string | null
  maquina_nombre: string | null
  idempotency_key: string | null
  registro_fitosanitario_id: string | null
  created_by: string
  created_by_username: string | null
  created_at: string
}

export interface MovimientoStockListItem extends MovimientoStockResponse {
  insumo_nombre: string
  insumo_unidad: UnidadInsumo
}

export interface MovimientosPage {
  items: MovimientoStockListItem[]
  total: number
  limit: number
  offset: number
}

// Decimal fields arrive as strings: convert once here, never at the use site.
function parseInsumo(d: Record<string, unknown>): InsumoResponse {
  return {
    ...(d as unknown as InsumoResponse),
    stock_actual: Number(d.stock_actual),
    requiere_maquina: Boolean(d.requiere_maquina),
  }
}

function parseMovimiento(d: Record<string, unknown>): MovimientoStockResponse {
  return {
    ...(d as unknown as MovimientoStockResponse),
    cantidad: Number(d.cantidad),
    created_by_username: (d.created_by_username as string | null) ?? null,
    destino: (d.destino as string | null) ?? null,
    maquina_id: (d.maquina_id as string | null) ?? null,
    maquina_nombre: (d.maquina_nombre as string | null) ?? null,
    idempotency_key: (d.idempotency_key as string | null) ?? null,
  }
}

export async function getInsumos(isActive?: boolean, tipo?: TipoInsumo): Promise<InsumoResponse[]> {
  const params: Record<string, boolean | string> = {}
  if (isActive !== undefined) params.is_active = isActive
  if (tipo !== undefined) params.tipo = tipo
  const { data } = await api.get<Record<string, unknown>[]>('/insumos/', { params })
  return data.map(parseInsumo)
}

export async function createInsumo(data: {
  nombre: string
  unidad: UnidadInsumo
  tipo: TipoInsumo
  categoria?: string
  requiere_maquina?: boolean
  stock_actual?: number
}): Promise<InsumoResponse> {
  const { data: res } = await api.post('/insumos/', data)
  return parseInsumo(res)
}

export async function updateInsumo(id: string, data: InsumoUpdate): Promise<InsumoResponse> {
  const { data: res } = await api.put(`/insumos/${id}`, data)
  return parseInsumo(res)
}

export interface MovimientoCreate {
  tipo: 'ingreso' | 'egreso' | 'ajuste'
  cantidad: number | string
  fecha: string
  observacion?: string
  destino?: string
  maquina_id?: string
  idempotency_key?: string
}

export async function registrarMovimiento(
  insumoId: string,
  data: MovimientoCreate,
): Promise<MovimientoStockResponse> {
  const { data: res } = await api.post(`/insumos/${insumoId}/movimientos`, data)
  return parseMovimiento(res)
}

export async function getMovimientos(insumoId: string): Promise<MovimientoStockResponse[]> {
  const { data } = await api.get<Record<string, unknown>[]>(`/insumos/${insumoId}/movimientos`)
  return data.map(parseMovimiento)
}

export interface MovimientosFilter {
  insumo_id?: string
  tipo?: TipoMovimientoStock
  insumo_tipo?: TipoInsumo // category of the insumo, not the movement kind
  maquina_id?: string
  desde?: string
  hasta?: string
  limit?: number // server ceiling is 200
  offset?: number
}

// Global history, paginated server-side: GET /insumos/movimientos.
export async function listarMovimientos(filter: MovimientosFilter = {}): Promise<MovimientosPage> {
  const params = Object.fromEntries(Object.entries(filter).filter(([, v]) => v !== undefined && v !== ''))
  const { data } = await api.get<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number }>(
    '/insumos/movimientos',
    { params },
  )
  return {
    ...data,
    items: data.items.map((d) => ({
      ...parseMovimiento(d),
      insumo_nombre: String(d.insumo_nombre),
      insumo_unidad: d.insumo_unidad as UnidadInsumo,
    })),
  }
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}
