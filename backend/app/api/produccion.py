import logging
import re
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func, outerjoin, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import (
    get_current_user,
    get_db,
    require_encargado_estricto,
    require_encargado_up,
    require_gerencial_up,
)
from app.core import ciclo_campana, cumplimiento_riego, fenologia
from app.api.remitos import remito_response_completo
from app.models.alta_produccion import Comprador, IngresoPasero, Productor, RemitoLinea
from app.services.alta_produccion import (
    get_parametros,
    remitos_por_cosecha,
    saldo_cosecha,
    saldos_cosecha,
)
from app.services.aplicaciones import (
    cargar_registro_con_orden_bloqueada,
    eliminar_registro,
    reactivar_registro,
    revertir_movimiento_stock,
)
from app.services.despacho_cosecha import registrar_despacho
from app.services import fertirriego as fertirriego_svc
from app.models.finanzas import (
    ClasificacionEgreso,
    Egreso,
    Finca,
    FormaPago,
    MonedaTipo,
    OrigenPago,
    TipoEgreso,
)
from app.models.insumo import Insumo, MovimientoStock, TipoMovimientoStock
from app.models.parcela import Parcela, TipoParcela, TipoRiego, VariedadUva
from app.models.produccion import (
    CLASIFICACION_POR_TAREA,
    CicloCampana,
    ClasificacionTarea,
    CultivoCosecha,
    DestinoCosecha,
    EstadoCampana,
    EstadoFenologico,
    EstadoVariedadCampana,
    OrigenCosecha,
    RegistroCosecha,
    RegistroFitosanitario,
    RegistroRiego,
    RegistroTrabajo,
    RiegoFertilizante,
    TipoEnvase,
    UnidadMedida,
)
from app.models.trabajador import Trabajador
from app.models.user import User, UserRole
from app.models.valvula import Valvula
from app.schemas.valvula import ValvulaResponse
from app.schemas.alta_produccion import DespachoCosechaCreate, DespachoCosechaResponse, IngresoPaseroResponse
from app.schemas.produccion import (
    CicloCampanaCreate,
    CicloCampanaResponse,
    CicloCampanaUpdate,
    CosechaResumenPorDestino,
    CosechaResumenPorOrigen,
    CosechaResumenPorParcela,
    CosechaResumenPorSemana,
    CosechaTotalesResponse,
    CumplimientoRiegoParcela,
    EficienciaHidricaParcela,
    EstadoActualResponse,
    EstadoActualVariedad,
    EstadoVariedadCampanaCreate,
    EstadoVariedadCampanaResponse,
    FaseCalendarioResponse,
    FaseVariedadResponse,
    PlanillaCumplimientoRiegoCelda,
    PlanillaCumplimientoRiegoFila,
    PlanillaCumplimientoRiegoResponse,
    PlanillaRiegoCelda,
    PlanillaRiegoFila,
    PlanillaRiegoResponse,
    RegistroCargaMasiva,
    RegistroCosechaCreate,
    RegistroCosechaResponse,
    RegistroCosechaUpdate,
    RegistroFitosanitarioCreate,
    RegistroFitosanitarioResponse,
    RegistroFitosanitarioUpdate,
    RegistroRiegoCreate,
    RegistroRiegoEnCursoResponse,
    RegistroRiegoIniciar,
    RegistroRiegoResponse,
    RegistroRiegoTerminar,
    RegistroRiegoUpdate,
    RiegoFertilizanteCreate,
    RiegoFertilizanteResponse,
    RegistroTrabajoCreate,
    RegistroTrabajoResponse,
    RegistroTrabajoUpdate,
    RendimientoAnio,
    RendimientoHistoricoParcela,
    ResumenTarea,
    ResumenTrabajador,
    ResumenTrabajoPorParcela,
    ResumenTrabajoTotal,
)

logger = logging.getLogger("app")

router = APIRouter(prefix="/produccion", tags=["Produccion"])


def _get_clasificacion(tarea: str) -> ClasificacionTarea:
    return ClasificacionTarea(CLASIFICACION_POR_TAREA.get(tarea, "general"))


# Tareas que no son mano de obra sino un gasto de inversión/reparación
# cargado a través del mecanismo de Tarea (p.ej. "Tejido" usado alguna vez
# para un arreglo mayor de parral en vez de mantenimiento rutinario). El
# Egreso generado para estas tareas usa esta clasificación en vez del
# default de Sueldos Personal/Obreros.
EGRESO_OVERRIDE_POR_TAREA: dict[str, tuple[TipoEgreso, ClasificacionEgreso]] = {
    "Arreglo Parral": (TipoEgreso.repuestos_reparacion, ClasificacionEgreso.rep_repuestos_parral),
    "Arreglo Riego": (TipoEgreso.repuestos_reparacion, ClasificacionEgreso.rep_repuestos_riego),
}


async def _resolve_responsable_nombre(db: AsyncSession, responsable_id: str) -> str:
    """Valida un responsable_id contra el catálogo de Trabajador y devuelve
    su nombre completo, para que `responsable` (texto denormalizado) quede
    siempre sincronizado con el registro vinculado. Mismo patrón que
    `trabajador_id` en RegistroTrabajo (create_trabajo)."""
    t = await db.get(Trabajador, responsable_id)
    if t is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Trabajador not found")
    return t.nombre_completo


async def _resolve_insumo(db: AsyncSession, insumo_id: str) -> Insumo:
    insumo = await db.get(Insumo, insumo_id)
    if insumo is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Insumo not found")
    return insumo


def _calcular_cantidad_total(dosis_por_ha: float, parcela: Parcela) -> Decimal:
    if parcela.superficie_ha is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="La parcela no tiene hectáreas cargadas — no se puede calcular la cantidad total aplicada.",
        )
    return (Decimal(str(dosis_por_ha)) * Decimal(str(parcela.superficie_ha))).quantize(Decimal("0.01"))


async def _aplicar_movimiento_stock(
    db: AsyncSession,
    fito: RegistroFitosanitario,
    insumo: Insumo,
    cantidad_total: Decimal,
    created_by: str,
) -> None:
    """Descuenta `cantidad_total` del insumo y deja un MovimientoStock trazable,
    vinculado 1:1 al RegistroFitosanitario que lo generó."""
    insumo.stock_actual = insumo.stock_actual - cantidad_total
    db.add(
        MovimientoStock(
            insumo_id=insumo.id,
            tipo=TipoMovimientoStock.egreso_aplicacion,
            cantidad=cantidad_total,
            fecha=fito.fecha,
            registro_fitosanitario_id=fito.id,
            created_by=created_by,
        )
    )
    await db.flush()


def _build_egreso_for_trabajo(
    registro: RegistroTrabajo,
    user_id: str,
    parcela_nombre: str | None,
    finca: Finca,
) -> Egreso:
    parts = [registro.tarea, registro.trabajador_nombre]
    if parcela_nombre:
        parts.append(parcela_nombre)
    tipo, clasificacion = EGRESO_OVERRIDE_POR_TAREA.get(
        registro.tarea, (TipoEgreso.sueldos_personal, ClasificacionEgreso.obreros)
    )
    return Egreso(
        fecha=registro.fecha,
        tipo=tipo,
        clasificacion=clasificacion,
        descripcion=" | ".join(parts)[:500],
        monto=registro.monto_total,
        moneda=MonedaTipo.ars,
        origen=OrigenPago.no_oficial,
        finca=finca,
        forma_pago=FormaPago.efectivo,
        parcela_id=registro.parcela_id,
        fuente="trabajo_diario",
        referencia_id=registro.id,
        created_by=user_id,
    )


# ── Dashboard ─────────────────────────────────────────────────────────────────

@router.get("/dashboard/rendimiento-historico", response_model=list[RendimientoHistoricoParcela])
async def dashboard_rendimiento_historico(
    anios: list[int] = Query(default=[]),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[RendimientoHistoricoParcela]:
    if not anios:
        today = date.today()
        current_campaign = today.year if today.month >= 5 else today.year - 1
        anios = [current_campaign - 2, current_campaign - 1, current_campaign]

    stmt = select(Parcela).where(
        Parcela.is_active.is_(True),
        Parcela.tipo == TipoParcela.parral,
    ).order_by(Parcela.nombre.asc())
    parcelas = list((await db.execute(stmt)).scalars().all())
    parcela_ids = [p.id for p in parcelas]

    ciclos = list(
        (await db.execute(
            select(CicloCampana).where(
                CicloCampana.parcela_id.in_(parcela_ids),
                CicloCampana.anio.in_(anios),
                CicloCampana.rendimiento_kg_ha.is_not(None),
            )
        )).scalars().all()
    )

    best: dict[tuple[str, int], Decimal] = {}
    for c in ciclos:
        key = (c.parcela_id, c.anio)
        if key not in best or c.rendimiento_kg_ha > best[key]:
            best[key] = c.rendimiento_kg_ha

    result: list[RendimientoHistoricoParcela] = []
    for p in parcelas:
        campanas = [
            RendimientoAnio(
                anio=anio,
                rendimiento_kg_ha=best.get((p.id, anio)),
                kg_totales=(
                    best[(p.id, anio)] * Decimal(str(p.superficie_ha))
                    if (p.id, anio) in best and p.superficie_ha is not None
                    else None
                ),
            )
            for anio in anios
        ]
        if not any(c.rendimiento_kg_ha is not None for c in campanas):
            continue
        result.append(RendimientoHistoricoParcela(
            parcela_id=p.id,
            parcela_nombre=p.nombre,
            variedad=p.variedad.value if p.variedad is not None else None,
            superficie_ha=p.superficie_ha,
            campanas=campanas,
        ))

    return result


@router.get("/dashboard/eficiencia-hidrica", response_model=list[EficienciaHidricaParcela])
async def dashboard_eficiencia_hidrica(
    anio: int = Query(..., ge=2000, le=2100),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[EficienciaHidricaParcela]:
    start = date(anio, 5, 1)
    end = date(anio + 1, 4, 30)

    parcelas = list(
        (await db.execute(
            select(Parcela).where(
                Parcela.is_active.is_(True),
                Parcela.tipo == TipoParcela.parral,
                Parcela.superficie_ha.is_not(None),
            )
        )).scalars().all()
    )
    parcela_ids = [p.id for p in parcelas]

    # litros_aplicados depends on the tipo: goteo on its valve count
    # (RegistroRiego.contar_valvulas), manto on the frozen litros_manto. Neither
    # can be summed with func.sum in SQL, so the raw columns are fetched and the
    # sum is done in Python.
    litros_rows = (await db.execute(
        select(
            RegistroRiego.parcela_id, RegistroRiego.duracion_horas, RegistroRiego.valvula,
            RegistroRiego.tipo, RegistroRiego.n_valvulas_manto, RegistroRiego.litros_manto,
        )
        .where(
            RegistroRiego.parcela_id.in_(parcela_ids),
            RegistroRiego.fecha >= start,
            RegistroRiego.fecha <= end,
            RegistroRiego.duracion_horas.is_not(None),  # riegos en curso (sin terminar) no aportan aun
        )
    )).all()
    litros_por_parcela: dict[str, float] = defaultdict(float)
    for row in litros_rows:
        litros_por_parcela[row.parcela_id] += cumplimiento_riego.litros_de_registro(
            row.duracion_horas, row.tipo, row.valvula, row.n_valvulas_manto, row.litros_manto
        )

    ciclos = list(
        (await db.execute(
            select(CicloCampana).where(
                CicloCampana.parcela_id.in_(parcela_ids),
                CicloCampana.anio == anio,
                CicloCampana.rendimiento_kg_ha.is_not(None),
            )
        )).scalars().all()
    )
    best_rend: dict[str, Decimal] = {}
    for c in ciclos:
        if c.parcela_id not in best_rend or c.rendimiento_kg_ha > best_rend[c.parcela_id]:
            best_rend[c.parcela_id] = c.rendimiento_kg_ha

    items: list[EficienciaHidricaParcela] = []
    for p in parcelas:
        litros = round(litros_por_parcela.get(p.id, 0.0), 2)
        # Equivalent depth over the whole parcela (per-record mm is per valve-ha and
        # would be inflated by the valve count).
        mm = cumplimiento_riego.lamina_mm(litros, p.superficie_ha) or 0.0
        if mm == 0.0 and litros == 0.0:
            continue
        rend = best_rend.get(p.id)
        eficiencia = float(rend) / mm if rend is not None and mm > 0 else None
        objetivo = (
            p.superficie_ha * RegistroRiego.LITROS_OBJETIVO_ANUAL_POR_HA
            if p.superficie_ha is not None
            else None
        )
        porcentaje = round(litros / objetivo * 100, 1) if objetivo else None
        items.append(EficienciaHidricaParcela(
            parcela_id=p.id,
            parcela_nombre=p.nombre,
            variedad=p.variedad.value if p.variedad is not None else None,
            superficie_ha=p.superficie_ha,
            mm_aplicados_total=mm,
            litros_totales=litros,
            litros_objetivo_anual=objetivo,
            porcentaje_cumplimiento=porcentaje,
            rendimiento_kg_ha=float(rend) if rend is not None else None,
            eficiencia_kg_por_mm=eficiencia,
        ))

    items.sort(key=lambda x: (x.eficiencia_kg_por_mm is None, -(x.eficiencia_kg_por_mm or 0.0)))
    return items


# ── Trabajo diario ─────────────────────────────────────────────────────────────

@router.get("/trabajo/", response_model=list[RegistroTrabajoResponse])
async def list_trabajo(
    fecha_desde: date | None = Query(None),
    fecha_hasta: date | None = Query(None),
    parcela_id: str | None = Query(None),
    trabajador_nombre: str | None = Query(None),
    tarea: str | None = Query(None),
    clasificacion: ClasificacionTarea | None = Query(None),
    skip: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=1000),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[RegistroTrabajo]:
    stmt = select(RegistroTrabajo).order_by(RegistroTrabajo.fecha.desc())
    if fecha_desde is not None:
        stmt = stmt.where(RegistroTrabajo.fecha >= fecha_desde)
    if fecha_hasta is not None:
        stmt = stmt.where(RegistroTrabajo.fecha <= fecha_hasta)
    if parcela_id is not None:
        stmt = stmt.where(RegistroTrabajo.parcela_id == parcela_id)
    if trabajador_nombre is not None:
        stmt = stmt.where(RegistroTrabajo.trabajador_nombre.ilike(f"%{trabajador_nombre}%"))
    if tarea is not None:
        stmt = stmt.where(RegistroTrabajo.tarea == tarea)
    if clasificacion is not None:
        stmt = stmt.where(RegistroTrabajo.clasificacion == clasificacion)
    stmt = stmt.offset(skip).limit(limit)
    return list((await db.execute(stmt)).scalars().all())


# Static sub-routes must be defined before /{registro_id} to avoid shadowing

@router.post(
    "/trabajo/masivo",
    response_model=list[RegistroTrabajoResponse],
    status_code=status.HTTP_201_CREATED,
)
async def create_trabajo_masivo(
    carga: RegistroCargaMasiva,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> list[RegistroTrabajo]:
    # Reintento del mismo envío lógico (p. ej. el usuario re-tocó "Confirmar"
    # después de una respuesta lenta, ya con el guard de doble-tap liberado) —
    # devolver lo ya creado en vez de duplicar el lote entero.
    if carga.idempotency_key:
        existing = await db.execute(
            select(RegistroTrabajo).where(RegistroTrabajo.idempotency_key == carga.idempotency_key)
        )
        existing_rows = list(existing.scalars())
        if existing_rows:
            return existing_rows

    nombres_vistos: dict[str, str] = {}
    for item in carga.trabajadores:
        key = item.trabajador_nombre.strip().lower()
        if key in nombres_vistos:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f'"{item.trabajador_nombre}" está cargado más de una vez en esta carga.',
            )
        nombres_vistos[key] = item.trabajador_nombre

    clasificacion = carga.clasificacion or _get_clasificacion(carga.tarea)
    parcela_nombre: str | None = None
    if carga.parcela_id:
        p = await db.get(Parcela, carga.parcela_id)
        if p:
            parcela_nombre = p.nombre

    registros: list[RegistroTrabajo] = []
    for item in carga.trabajadores:
        registro = RegistroTrabajo(
            fecha=carga.fecha,
            parcela_id=carga.parcela_id,
            trabajador_nombre=item.trabajador_nombre,
            trabajador_id=item.trabajador_id if hasattr(item, "trabajador_id") else None,
            clasificacion=clasificacion,
            tarea=carga.tarea,
            cantidad=item.cantidad,
            unidad_medida=carga.unidad_medida,
            precio_unitario=carga.precio_unitario,
            detalle=carga.detalle,
            idempotency_key=carga.idempotency_key,
            created_by=current_user.id,
        )
        db.add(registro)
        registros.append(registro)

    await db.flush()
    for r in registros:
        await db.refresh(r)
        egreso = _build_egreso_for_trabajo(r, current_user.id, parcela_nombre, carga.finca)
        db.add(egreso)

    return registros


@router.get("/trabajo/resumen/por-trabajador", response_model=list[ResumenTrabajador])
async def resumen_por_trabajador(
    fecha_desde: date | None = Query(None),
    fecha_hasta: date | None = Query(None),
    parcela_id: str | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[ResumenTrabajador]:
    stmt = select(RegistroTrabajo)
    if fecha_desde is not None:
        stmt = stmt.where(RegistroTrabajo.fecha >= fecha_desde)
    if fecha_hasta is not None:
        stmt = stmt.where(RegistroTrabajo.fecha <= fecha_hasta)
    if parcela_id is not None:
        stmt = stmt.where(RegistroTrabajo.parcela_id == parcela_id)
    records = (await db.execute(stmt)).scalars().all()

    agg: dict[str, dict] = defaultdict(
        lambda: {"total_jornales": Decimal("0"), "monto_total": Decimal("0"), "tareas": set()}
    )
    for r in records:
        w = agg[r.trabajador_nombre]
        w["total_jornales"] += r.cantidad
        w["monto_total"] += r.monto_total
        w["tareas"].add(r.tarea)

    result = [
        ResumenTrabajador(
            trabajador_nombre=nombre,
            total_jornales=data["total_jornales"],
            monto_total=data["monto_total"],
            tareas_realizadas=sorted(data["tareas"]),
        )
        for nombre, data in agg.items()
    ]
    return sorted(result, key=lambda x: x.monto_total, reverse=True)


@router.get("/trabajo/resumen/por-tarea", response_model=list[ResumenTarea])
async def resumen_por_tarea(
    fecha_desde: date | None = Query(None),
    fecha_hasta: date | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[ResumenTarea]:
    stmt = select(RegistroTrabajo)
    if fecha_desde is not None:
        stmt = stmt.where(RegistroTrabajo.fecha >= fecha_desde)
    if fecha_hasta is not None:
        stmt = stmt.where(RegistroTrabajo.fecha <= fecha_hasta)
    records = (await db.execute(stmt)).scalars().all()

    agg: dict[str, dict] = defaultdict(
        lambda: {"clasificacion": None, "count": 0, "cantidad_total": Decimal("0"), "monto_total": Decimal("0")}
    )
    for r in records:
        t = agg[r.tarea]
        t["clasificacion"] = r.clasificacion
        t["count"] += 1
        t["cantidad_total"] += r.cantidad
        t["monto_total"] += r.monto_total

    result = [
        ResumenTarea(
            tarea=tarea,
            clasificacion=data["clasificacion"],
            total_registros=data["count"],
            cantidad_total=data["cantidad_total"],
            monto_total=data["monto_total"],
        )
        for tarea, data in agg.items()
    ]
    return sorted(result, key=lambda x: x.monto_total, reverse=True)


@router.get("/trabajo/resumen/total", response_model=ResumenTrabajoTotal)
async def resumen_trabajo_total(
    fecha_desde: date | None = Query(None),
    fecha_hasta: date | None = Query(None),
    parcela_id: str | None = Query(None),
    trabajador_nombre: str | None = Query(None),
    tarea: str | None = Query(None),
    clasificacion: ClasificacionTarea | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> ResumenTrabajoTotal:
    """Total real (SUM en SQL, sin el límite de paginación de 100 filas de
    GET /trabajo/), con los mismos filtros que esa lista -- evita que el
    total mostrado en TareasTable termine sumando solo la página visible.
    """
    stmt = select(
        func.count(RegistroTrabajo.id),
        func.coalesce(func.sum(RegistroTrabajo.monto_total), 0),
    )
    if fecha_desde is not None:
        stmt = stmt.where(RegistroTrabajo.fecha >= fecha_desde)
    if fecha_hasta is not None:
        stmt = stmt.where(RegistroTrabajo.fecha <= fecha_hasta)
    if parcela_id is not None:
        stmt = stmt.where(RegistroTrabajo.parcela_id == parcela_id)
    if trabajador_nombre is not None:
        stmt = stmt.where(RegistroTrabajo.trabajador_nombre.ilike(f"%{trabajador_nombre}%"))
    if tarea is not None:
        stmt = stmt.where(RegistroTrabajo.tarea == tarea)
    if clasificacion is not None:
        stmt = stmt.where(RegistroTrabajo.clasificacion == clasificacion)
    total_registros, monto_total = (await db.execute(stmt)).one()
    return ResumenTrabajoTotal(total_registros=total_registros, monto_total=monto_total)


@router.get("/trabajo/resumen/por-parcela", response_model=list[ResumenTrabajoPorParcela])
async def resumen_trabajo_por_parcela(
    fecha_desde: date | None = Query(None),
    fecha_hasta: date | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[ResumenTrabajoPorParcela]:
    if fecha_desde is None or fecha_hasta is None:
        today = date.today()
        anio = today.year if today.month >= 5 else today.year - 1
        fecha_desde = fecha_desde or date(anio, 5, 1)
        fecha_hasta = fecha_hasta or today

    stmt = select(RegistroTrabajo).where(
        RegistroTrabajo.fecha >= fecha_desde, RegistroTrabajo.fecha <= fecha_hasta
    )
    records = list((await db.execute(stmt)).scalars().all())

    parcela_ids = {r.parcela_id for r in records if r.parcela_id}
    parcela_map: dict[str, str] = {}
    for pid in parcela_ids:
        p = await db.get(Parcela, pid)
        if p:
            parcela_map[pid] = p.nombre

    agg: dict[str | None, dict] = defaultdict(
        lambda: {"monto_total": Decimal("0"), "n": 0, "nombre": "Sin parcela"}
    )
    for r in records:
        key = r.parcela_id
        agg[key]["monto_total"] += r.monto_total
        agg[key]["n"] += 1
        if key and key in parcela_map:
            agg[key]["nombre"] = parcela_map[key]

    return sorted(
        [
            ResumenTrabajoPorParcela(
                parcela_id=pid,
                parcela_nombre=data["nombre"],
                monto_total=data["monto_total"],
                n_registros=data["n"],
            )
            for pid, data in agg.items()
        ],
        key=lambda x: x.monto_total,
        reverse=True,
    )


@router.get("/trabajo/{registro_id}", response_model=RegistroTrabajoResponse)
async def get_trabajo(
    registro_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> RegistroTrabajo:
    result = await db.execute(select(RegistroTrabajo).where(RegistroTrabajo.id == registro_id))
    registro = result.scalar_one_or_none()
    if registro is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")
    return registro


@router.post("/trabajo/", response_model=RegistroTrabajoResponse, status_code=status.HTTP_201_CREATED)
async def create_trabajo(
    trabajo_data: RegistroTrabajoCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> RegistroTrabajo:
    if trabajo_data.idempotency_key:
        existing = await db.execute(
            select(RegistroTrabajo).where(RegistroTrabajo.idempotency_key == trabajo_data.idempotency_key)
        )
        existing_row = existing.scalars().first()
        if existing_row:
            return existing_row

    data = trabajo_data.model_dump()
    finca = data.pop("finca")  # not a DB field — used only for egreso generation
    trabajador_id = data.get("trabajador_id")
    if trabajador_id is not None:
        t = await db.get(Trabajador, trabajador_id)
        if t is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Trabajador not found")
        data["trabajador_nombre"] = t.nombre_completo
    data["clasificacion"] = trabajo_data.clasificacion or _get_clasificacion(trabajo_data.tarea)
    data["created_by"] = current_user.id
    registro = RegistroTrabajo(**data)
    db.add(registro)
    await db.flush()
    await db.refresh(registro)

    parcela_nombre: str | None = None
    if registro.parcela_id:
        p = await db.get(Parcela, registro.parcela_id)
        if p:
            parcela_nombre = p.nombre
    db.add(_build_egreso_for_trabajo(registro, current_user.id, parcela_nombre, finca))

    return registro


@router.put("/trabajo/{registro_id}", response_model=RegistroTrabajoResponse)
async def update_trabajo(
    registro_id: str,
    trabajo_data: RegistroTrabajoUpdate,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> RegistroTrabajo:
    result = await db.execute(select(RegistroTrabajo).where(RegistroTrabajo.id == registro_id))
    registro = result.scalar_one_or_none()
    if registro is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")

    update_data = trabajo_data.model_dump(exclude_unset=True)
    if "clasificacion" not in update_data and "tarea" in update_data:
        update_data["clasificacion"] = _get_clasificacion(update_data["tarea"])
    for field, value in update_data.items():
        setattr(registro, field, value)
    if "cantidad" in update_data or "precio_unitario" in update_data:
        registro.monto_total = registro.cantidad * registro.precio_unitario

    await db.flush()
    await db.refresh(registro)

    # Sync linked egreso
    egreso_res = await db.execute(
        select(Egreso).where(Egreso.fuente == "trabajo_diario", Egreso.referencia_id == registro_id)
    )
    linked = egreso_res.scalar_one_or_none()
    if linked is not None:
        parcela_nombre: str | None = None
        if registro.parcela_id:
            p = await db.get(Parcela, registro.parcela_id)
            if p:
                parcela_nombre = p.nombre
        parts = [registro.tarea, registro.trabajador_nombre]
        if parcela_nombre:
            parts.append(parcela_nombre)
        linked.fecha = registro.fecha
        linked.monto = registro.monto_total
        linked.parcela_id = registro.parcela_id
        linked.descripcion = " | ".join(parts)[:500]
        if "tarea" in update_data:
            linked.tipo, linked.clasificacion = EGRESO_OVERRIDE_POR_TAREA.get(
                registro.tarea, (TipoEgreso.sueldos_personal, ClasificacionEgreso.obreros)
            )

    return registro


@router.delete("/trabajo/{registro_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_trabajo(
    registro_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> None:
    result = await db.execute(select(RegistroTrabajo).where(RegistroTrabajo.id == registro_id))
    registro = result.scalar_one_or_none()
    if registro is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")

    egreso_res = await db.execute(
        select(Egreso).where(Egreso.fuente == "trabajo_diario", Egreso.referencia_id == registro_id)
    )
    linked = egreso_res.scalar_one_or_none()
    if linked is not None:
        await db.delete(linked)

    await db.delete(registro)
    await db.flush()


# ── Riego ──────────────────────────────────────────────────────────────────────

@router.get("/riego/", response_model=list[RegistroRiegoResponse])
async def list_riego(
    fecha_desde: date | None = Query(None),
    fecha_hasta: date | None = Query(None),
    parcela_id: str | None = Query(None),
    cabezal: str | None = Query(None),
    responsable: str | None = Query(None),
    skip: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=1000),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[RegistroRiego]:
    stmt = select(RegistroRiego).where(RegistroRiego.fin.is_not(None)).order_by(RegistroRiego.fecha.desc())
    if fecha_desde is not None:
        stmt = stmt.where(RegistroRiego.fecha >= fecha_desde)
    if fecha_hasta is not None:
        stmt = stmt.where(RegistroRiego.fecha <= fecha_hasta)
    if parcela_id is not None:
        stmt = stmt.where(RegistroRiego.parcela_id == parcela_id)
    if cabezal is not None:
        stmt = stmt.where(RegistroRiego.cabezal == cabezal)
    if responsable is not None:
        stmt = stmt.where(RegistroRiego.responsable.ilike(f"%{responsable}%"))
    stmt = stmt.offset(skip).limit(limit)
    return list((await db.execute(stmt)).scalars().all())


@router.get("/valvulas", response_model=list[ValvulaResponse])
async def list_valvulas(
    parcela_id: str | None = Query(None),
    cabezal: int | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[Valvula]:
    stmt = select(Valvula).where(Valvula.is_active.is_(True)).order_by(
        Valvula.parcela_id, Valvula.orden.asc().nulls_last(), Valvula.nombre
    )
    if parcela_id is not None:
        stmt = stmt.where(Valvula.parcela_id == parcela_id)
    if cabezal is not None:
        stmt = stmt.where(Valvula.cabezal == cabezal)
    return list((await db.execute(stmt)).scalars().all())


_PARCELAS_CON_MANTO = (TipoParcela.parral, TipoParcela.potrero)


def _validar_manto_sin_fertirriego(data: dict) -> None:
    if data.get("fertilizante_nombre") or data.get("fertilizante_dosis_lt_ha"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="El riego a manto no lleva fertirriego.",
        )


def _rechazar_pasero(parcela: Parcela | None, accion: str) -> None:
    """Block new writes on a pasero (raisin drying yard: no irrigation, no fito).

    Historical records are left alone; only creates and parcela changes call this.
    """
    if parcela is not None and parcela.tipo == TipoParcela.pasero:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Los paseros no admiten {accion}.",
        )


async def _normalizar_riego(
    db: AsyncSession, data: dict, riego: RegistroRiego | None = None
) -> dict:
    """Apply the goteo/manto rules to the merged riego state and return what to persist.

    `data` is the full resulting state (create payload, or current values merged
    with the PUT body). `riego` is the stored record on PUT, None on create.
    """
    tipo = data.get("tipo") or TipoRiego.goteo
    if (
        riego is not None
        and riego.tipo == TipoRiego.manto
        and tipo == riego.tipo
        and data.get("parcela_id") == riego.parcela_id
    ):
        if riego.n_valvulas_manto is None:
            # Historical manto keeps its stored valves (CSV count; the 4x factor is
            # shared): only a change of tipo or parcela moves it to surface rules.
            return data
        # n_valvulas_manto is frozen at creation so later superficie edits (or a
        # cleared superficie) never rewrite past litros nor block unrelated edits.
        # Only the cheap invariants are re-applied; no parcela lookup.
        _validar_manto_sin_fertirriego(data)
        data["cabezal"] = None
        data["valvula"] = None
        data["n_valvulas_manto"] = riego.n_valvulas_manto
        return data

    if tipo == TipoRiego.goteo:
        if not data.get("cabezal") or not data.get("valvula"):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="El riego por goteo necesita cabezal y válvulas.",
            )
        parcela_id = data.get("parcela_id")
        # A stored goteo record that is already on a pasero may keep being edited
        # (e.g. fixing the responsable); only creating one or moving it there fails.
        ya_en_su_parcela = (
            riego is not None and riego.tipo == TipoRiego.goteo and riego.parcela_id == parcela_id
        )
        if parcela_id and not ya_en_su_parcela:
            _rechazar_pasero(await db.get(Parcela, parcela_id), "riego por goteo")
        data["n_valvulas_manto"] = None
        return data

    _validar_manto_sin_fertirriego(data)
    parcela = await db.get(Parcela, data.get("parcela_id"))
    # valvulas_manto_de has no None guard: superficie must be checked here first.
    if (
        parcela is None
        or parcela.tipo not in _PARCELAS_CON_MANTO
        or parcela.superficie_ha is None
        or parcela.superficie_ha <= 0
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="El riego a manto necesita un parral o potrero con superficie cargada.",
        )
    # Manto waters the whole parcel: valves sent by older clients are dropped.
    data["cabezal"] = None
    data["valvula"] = None
    data["n_valvulas_manto"] = RegistroRiego.valvulas_manto_de(parcela.superficie_ha)
    if riego is None:
        # Older clients send mm computed with an old rate; drop it: the server
        # freezes the manto mm itself (_congelar_manto) when the riego finishes.
        data["mm_aplicados"] = None
    return data


async def _congelar_manto(db: AsyncSession, riego: RegistroRiego) -> None:
    """Freeze the litres and mm of a finished manto riego.

    Uses the parcela surface and the mm_riego_manto parameter in force NOW, so later
    edits of either never rewrite the history. Without a valid surface the litres stay
    NULL (counted as 0) and mm_aplicados is left untouched.
    """
    parcela = await db.get(Parcela, riego.parcela_id)
    mm = (await get_parametros(db)).mm_riego_manto
    litros = RegistroRiego.litros_manto_de(
        float(mm), parcela.superficie_ha if parcela is not None else None
    )
    riego.litros_manto = litros
    if litros is not None:
        riego.mm_aplicados = float(mm)


def _horas_entre(inicio: datetime, fin: datetime) -> float:
    """Hours between two datetimes, treating naive values as UTC.

    Stored values and request values may differ in tz-awareness (naive client
    payloads, SQLite in tests); mixing them would raise TypeError.
    """
    if inicio.tzinfo is None:
        inicio = inicio.replace(tzinfo=timezone.utc)
    if fin.tzinfo is None:
        fin = fin.replace(tzinfo=timezone.utc)
    return (fin - inicio).total_seconds() / 3600


# Static sub-routes must be defined before /{riego_id} to avoid shadowing
@router.get("/riego/en-curso", response_model=list[RegistroRiegoEnCursoResponse])
async def list_riego_en_curso(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[RegistroRiego]:
    stmt = select(RegistroRiego).where(RegistroRiego.fin.is_(None)).order_by(RegistroRiego.inicio.desc())
    return list((await db.execute(stmt)).scalars().all())


_TZ_CAMPO = ZoneInfo("America/Argentina/San_Juan")
_DOS_DECIMALES = Decimal("0.01")


def _natural_key(nombre: str) -> list[tuple[int, int, str]]:
    """Sort key so 'Parral 2' < 'Parral 10' (numeric chunks compare as numbers)."""
    return [
        (0, int(chunk), "") if chunk.isdigit() else (1, 0, chunk.lower())
        for chunk in re.findall(r"\d+|\D+", nombre)
    ]


def _a_decimal_2(valor: float | None) -> Decimal | None:
    # Via str() so float noise (51.2000000001) never leaks into the Decimal.
    return None if valor is None else Decimal(str(valor)).quantize(_DOS_DECIMALES)


def _hoy_campo() -> date:
    """Today in the farm's timezone; module-level so tests can pin it."""
    return datetime.now(_TZ_CAMPO).date()


def _resolver_rango_planilla(desde: date | None, hasta: date | None) -> tuple[date, date]:
    """Missing bounds default to the campaña (May 1 -> Apr 30, not the calendar year)
    of the other bound, or of today when both are missing."""
    if desde is None and hasta is None:
        anio = _campana_actual(_hoy_campo())
        desde, hasta = date(anio, 5, 1), date(anio + 1, 4, 30)
    elif hasta is None:
        hasta = date(_campana_actual(desde) + 1, 4, 30)
    elif desde is None:
        desde = date(_campana_actual(hasta), 5, 1)
    if desde > hasta:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="'desde' must not be after 'hasta'.",
        )
    return desde, hasta


def _meses_del_rango(desde: date, hasta: date) -> list[str]:
    meses: list[str] = []
    y, m = desde.year, desde.month
    while (y, m) <= (hasta.year, hasta.month):
        meses.append(f"{y:04d}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return meses


async def _parcelas_planilla(db: AsyncSession, parcela_id: str | None) -> list[Parcela]:
    """Active parral/potrero parcelas in natural order ('Parral 2' before 'Parral 10')."""
    stmt = select(Parcela).where(
        Parcela.is_active.is_(True), Parcela.tipo.in_(_PARCELAS_CON_MANTO)
    )
    if parcela_id is not None:
        stmt = stmt.where(Parcela.id == parcela_id)
    return sorted((await db.execute(stmt)).scalars().all(), key=lambda p: _natural_key(p.nombre))


def _riegos_esperados_en(inicio: date, fin: date) -> float:
    """Standard riegos expected in [inicio, fin]: each calendar window contributes its
    riegos_esperados prorated by the share of its FULL length that overlaps the range."""
    if fin < inicio:
        return 0.0
    # Wide range so no window is clipped to the query and its full length is known.
    ventanas = ciclo_campana.ventanas_en_rango(
        inicio - timedelta(days=366), fin + timedelta(days=366)
    )
    total = 0.0
    for estado, v_inicio, v_fin in ventanas:
        solape = (min(v_fin, fin) - max(v_inicio, inicio)).days + 1
        if solape > 0:
            total += (
                ciclo_campana.RIEGOS_ESPERADOS[estado] * solape / ((v_fin - v_inicio).days + 1)
            )
    return total


@router.get("/riego/planilla", response_model=PlanillaRiegoResponse)
async def get_planilla_riego(
    desde: date | None = Query(None),
    hasta: date | None = Query(None),
    tipo: Literal["goteo", "manto", "ambos"] = Query("ambos"),
    parcela_id: str | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> PlanillaRiegoResponse:
    """Parcela x month grid (paper sheet): each riego lands in the month of its `fecha`."""
    desde, hasta = _resolver_rango_planilla(desde, hasta)
    meses = _meses_del_rango(desde, hasta)
    parcelas = await _parcelas_planilla(db, parcela_id)

    # `fecha` (indexed) is the date every other riego view uses; bounds are inclusive.
    riegos_stmt = select(RegistroRiego).where(
        RegistroRiego.parcela_id.in_([p.id for p in parcelas]),
        RegistroRiego.fecha >= desde,
        RegistroRiego.fecha <= hasta,
    ).order_by(RegistroRiego.fecha, RegistroRiego.inicio)
    if tipo != "ambos":
        riegos_stmt = riegos_stmt.where(RegistroRiego.tipo == TipoRiego(tipo))

    celdas_por_parcela: dict[str, dict[str, list[PlanillaRiegoCelda]]] = defaultdict(dict)
    for riego in (await db.execute(riegos_stmt)).scalars().all():
        en_curso = riego.fin is None
        celdas_por_parcela[riego.parcela_id].setdefault(riego.fecha.strftime("%Y-%m"), []).append(
            PlanillaRiegoCelda(
                fecha_inicio=riego.fecha,
                horas=None if en_curso else _a_decimal_2(riego.duracion_horas),
                mm=None if en_curso else _a_decimal_2(riego.mm_aplicados),
                tipo=riego.tipo,
                en_curso=en_curso,
            )
        )

    return PlanillaRiegoResponse(
        meses=meses,
        filas=[
            PlanillaRiegoFila(
                parcela_id=p.id,
                parcela_nombre=p.nombre,
                celdas=celdas_por_parcela.get(p.id, {}),
            )
            for p in parcelas
        ],
    )


@router.get("/riego/planilla/cumplimiento", response_model=PlanillaCumplimientoRiegoResponse)
async def get_planilla_cumplimiento_riego(
    desde: date | None = Query(None),
    hasta: date | None = Query(None),
    tipo: Literal["goteo", "manto", "ambos"] = Query("ambos"),
    parcela_id: str | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> PlanillaCumplimientoRiegoResponse:
    """Parcela x month grid of applied vs expected VOLUME (calendar windows, standard riego).

    Expected and applied are both clipped to [desde, hasta]; the current month is
    prorated up to today and later months have no expected nor percentage.

    The `tipo` filter only narrows APPLIED litres; the expected volume is always the
    full standard-riego volume. With tipo=goteo (or manto) the percentage is therefore
    that type's contribution over the full expected volume, not a per-type compliance.
    """
    desde, hasta = _resolver_rango_planilla(desde, hasta)
    meses = _meses_del_rango(desde, hasta)
    parcelas = await _parcelas_planilla(db, parcela_id)
    hoy = _hoy_campo()

    riegos_stmt = select(
        RegistroRiego.parcela_id, RegistroRiego.fecha, RegistroRiego.duracion_horas,
        RegistroRiego.tipo, RegistroRiego.valvula, RegistroRiego.n_valvulas_manto,
        RegistroRiego.litros_manto,
    ).where(
        RegistroRiego.parcela_id.in_([p.id for p in parcelas]),
        RegistroRiego.fecha >= desde,
        RegistroRiego.fecha <= hasta,
        RegistroRiego.duracion_horas.is_not(None),  # in-progress riegos have no volume yet
    )
    if tipo != "ambos":
        riegos_stmt = riegos_stmt.where(RegistroRiego.tipo == TipoRiego(tipo))
    litros_por_parcela_mes: dict[tuple[str, str], float] = defaultdict(float)
    for pid, fecha, horas, tipo_riego, valvula, n_manto, l_manto in (await db.execute(riegos_stmt)).all():
        litros_por_parcela_mes[(pid, fecha.strftime("%Y-%m"))] += (
            cumplimiento_riego.litros_de_registro(horas, tipo_riego, valvula, n_manto, l_manto)
        )

    # Expected is the same for every parcela: compute it once per month.
    esperados: dict[str, float] = {}
    for mes in meses:
        anio, num = int(mes[:4]), int(mes[5:])
        inicio_mes = date(anio, num, 1)
        fin_mes = (
            date(anio + 1, 1, 1) if num == 12 else date(anio, num + 1, 1)
        ) - timedelta(days=1)
        esperados[mes] = _riegos_esperados_en(
            max(inicio_mes, desde), min(fin_mes, hasta, hoy)
        )

    filas: list[PlanillaCumplimientoRiegoFila] = []
    for p in parcelas:
        celdas: dict[str, PlanillaCumplimientoRiegoCelda] = {}
        for mes in meses:
            litros = litros_por_parcela_mes.get((p.id, mes), 0.0)
            riegos_esp = esperados[mes]
            litros_esp = cumplimiento_riego.litros_esperados(riegos_esp, p.superficie_ha)
            pct = cumplimiento_riego.cumplimiento_pct(litros, riegos_esp, p.superficie_ha)
            lamina = cumplimiento_riego.lamina_mm(litros, p.superficie_ha)
            equivalentes = cumplimiento_riego.riegos_equivalentes(litros, p.superficie_ha)
            celdas[mes] = PlanillaCumplimientoRiegoCelda(
                m3_aplicados=_a_decimal_2(litros / 1000),
                m3_esperados=_a_decimal_2(None if litros_esp is None else litros_esp / 1000),
                lamina_aplicada_mm=_a_decimal_2(lamina),
                riegos_equivalentes=_a_decimal_2(equivalentes),
                riegos_esperados=_a_decimal_2(riegos_esp),
                cumplimiento_pct=None if pct is None else Decimal(str(round(pct, 1))),
            )
        filas.append(
            PlanillaCumplimientoRiegoFila(parcela_id=p.id, parcela_nombre=p.nombre, celdas=celdas)
        )
    return PlanillaCumplimientoRiegoResponse(meses=meses, filas=filas)


@router.post("/riego/iniciar", response_model=RegistroRiegoEnCursoResponse, status_code=status.HTTP_201_CREATED)
async def iniciar_riego(
    riego_data: RegistroRiegoIniciar,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> RegistroRiego:
    if riego_data.idempotency_key:
        existing = await db.execute(
            select(RegistroRiego).where(RegistroRiego.idempotency_key == riego_data.idempotency_key)
        )
        existing_row = existing.scalars().first()
        if existing_row:
            return existing_row

    data = riego_data.model_dump()
    # Not a column of RegistroRiego: created as RiegoFertilizante rows below.
    fertilizantes_in: list[dict] = data.pop("fertilizantes", [])
    if data.get("responsable_id"):
        data["responsable"] = await _resolve_responsable_nombre(db, data["responsable_id"])
    data = await _normalizar_riego(db, data)
    if fertilizantes_in and data["tipo"] != TipoRiego.goteo:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="El riego a manto no lleva fertirriego.",
        )
    if len({f["insumo_id"] for f in fertilizantes_in}) != len(fertilizantes_in):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Hay un fertilizante repetido en el riego.",
        )

    if data["tipo"] == TipoRiego.manto:
        # Checked after the idempotency block so a retried request returns its record.
        en_curso = await db.execute(
            select(RegistroRiego.id).where(
                RegistroRiego.parcela_id == data["parcela_id"],
                RegistroRiego.tipo == TipoRiego.manto,
                RegistroRiego.fin.is_(None),
            )
        )
        if en_curso.first() is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Ya hay un riego a manto en curso en esta parcela.",
            )

    now = datetime.now(timezone.utc)
    riego = RegistroRiego(
        fecha=now.astimezone(ZoneInfo("America/Argentina/San_Juan")).date(),
        inicio=now,
        fin=None,
        created_by=current_user.id,
        **data,
    )
    db.add(riego)
    try:
        # Savepoint: a lost race must not poison the request's transaction.
        async with db.begin_nested():
            await db.flush()
    except IntegrityError as exc:
        if "ux_registros_riego_manto_en_curso" not in str(exc.orig):
            raise
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Ya hay un riego a manto en curso en esta parcela.",
        ) from exc
    await db.refresh(riego)
    if fertilizantes_in:
        superficie = await fertirriego_svc.superficie_del_riego(db, riego)
        # Sorted: same lock order everywhere avoids deadlocks between two requests.
        for item in sorted(fertilizantes_in, key=lambda f: f["insumo_id"]):
            insumo = fertirriego_svc.validar_insumo_de_riego(
                await fertirriego_svc.bloquear_insumo(db, item["insumo_id"])
            )
            await fertirriego_svc.crear_fertilizante(
                db,
                riego=riego,
                insumo=insumo,
                dosis_lt_ha=fertirriego_svc.validar_dosis(item["dosis_lt_ha"]),
                superficie_ha=superficie,
                inicio=riego.inicio,
                fecha=riego.fecha,
                user_id=current_user.id,
            )
    await db.refresh(riego, ["fertilizantes"])
    return riego


@router.get("/riego/{riego_id}", response_model=RegistroRiegoResponse)
async def get_riego(
    riego_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> RegistroRiego:
    result = await db.execute(select(RegistroRiego).where(RegistroRiego.id == riego_id))
    riego = result.scalar_one_or_none()
    if riego is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Riego not found")
    return riego


@router.post("/riego/", response_model=RegistroRiegoResponse, status_code=status.HTTP_201_CREATED)
async def create_riego(
    riego_data: RegistroRiegoCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> RegistroRiego:
    if riego_data.idempotency_key:
        existing = await db.execute(
            select(RegistroRiego).where(RegistroRiego.idempotency_key == riego_data.idempotency_key)
        )
        existing_row = existing.scalars().first()
        if existing_row:
            return existing_row

    data = riego_data.model_dump()
    if data.get("responsable_id"):
        data["responsable"] = await _resolve_responsable_nombre(db, data["responsable_id"])
    data = await _normalizar_riego(db, data)
    data["created_by"] = current_user.id
    # duracion_horas computed by RegistroRiego.__init__
    riego = RegistroRiego(**data)
    if riego.tipo == TipoRiego.manto and riego.fin is not None:
        await _congelar_manto(db, riego)
    db.add(riego)
    await db.flush()
    await db.refresh(riego)
    return riego


@router.put("/riego/{riego_id}", response_model=RegistroRiegoResponse)
async def update_riego(
    riego_id: str,
    riego_data: RegistroRiegoUpdate,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> RegistroRiego:
    result = await db.execute(select(RegistroRiego).where(RegistroRiego.id == riego_id))
    riego = result.scalar_one_or_none()
    if riego is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Riego not found")

    update_data = riego_data.model_dump(exclude_unset=True)
    if "fin" in update_data and update_data["fin"] is None and riego.fin is not None:
        # The response model needs `fin`, so reopening used to end in a 500.
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Un riego terminado no se puede reabrir.",
        )
    # Validate the resulting state, not just the patch: a goteo<->manto switch
    # depends on fields the client may not have re-sent.
    merged = {
        field: getattr(riego, field) for field in RegistroRiegoUpdate.model_fields
    }
    merged["n_valvulas_manto"] = riego.n_valvulas_manto
    merged.update(update_data)
    if riego.fertilizantes and any(
        field in update_data and update_data[field] != getattr(riego, field)
        for field in ("valvula", "cabezal")
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "El riego tiene fertilizantes cargados: la superficie y el descuento de "
                "stock quedaron fijos. Eliminá los fertilizantes antes de cambiar válvula o cabezal."
            ),
        )
    merged = await _normalizar_riego(db, merged, riego)
    if merged.get("tipo") == TipoRiego.manto and riego.fertilizantes:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="El riego tiene fertilizantes cargados: no puede pasar a manto.",
        )
    ya_terminado = riego.fin is not None
    # Captured before the merge is applied: decides whether a manto must be refrozen.
    era_manto_terminado = riego.tipo == TipoRiego.manto and riego.fin is not None
    parcela_anterior = riego.parcela_id
    mm_anterior = riego.mm_aplicados
    for field, value in merged.items():
        setattr(riego, field, value)
    if ("inicio" in update_data or "fin" in update_data) and riego.fin is not None:
        riego.duracion_horas = _horas_entre(riego.inicio, riego.fin)
    # recalcular_mm is a no-op for manto (its mm is fixed per riego).
    if ({"inicio", "fin", "tipo", "parcela_id"} & update_data.keys()) and riego.duracion_horas is not None:
        riego.recalcular_mm()
    if not ya_terminado and riego.fin is not None:
        # Finishing through PUT must close the open fertilizers like /terminar does.
        fertirriego_svc.cerrar_abiertos(riego, riego.fin)
    if riego.tipo == TipoRiego.manto:
        # Refreeze only when the riego just finished, became manto or moved parcela;
        # any other edit (e.g. responsable) keeps the stored litres.
        if riego.fin is not None and (not era_manto_terminado or riego.parcela_id != parcela_anterior):
            await _congelar_manto(db, riego)
        else:
            # The server owns the manto mm: a client-sent value must not diverge from litros_manto.
            riego.mm_aplicados = mm_anterior
    else:
        riego.litros_manto = None

    await db.flush()
    await db.refresh(riego)
    return riego


@router.delete("/riego/{riego_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_riego(
    riego_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> None:
    # Lock first and read the fertilizers after it: a concurrent POST fertilizantes
    # (which locks the same row) can then neither slip in nor leave an orphan movement.
    riego = await _riego_bloqueado(db, riego_id)
    if riego is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Riego not found")
    await db.refresh(riego, ["fertilizantes"])
    # Stock goes back before the rows (and their movements' FK target) are cascaded away.
    await fertirriego_svc.revertir_fertilizantes(db, list(riego.fertilizantes))
    await db.delete(riego)
    await db.flush()


async def _riego_bloqueado(db: AsyncSession, riego_id: str) -> RegistroRiego | None:
    return (
        await db.execute(
            select(RegistroRiego)
            .where(RegistroRiego.id == riego_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


@router.post("/riego/{riego_id}/terminar", response_model=RegistroRiegoResponse)
async def terminar_riego(
    riego_id: str,
    body: RegistroRiegoTerminar,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> RegistroRiego:
    # Locked: a fertilizer being added at the same time must see the riego finished.
    riego = await _riego_bloqueado(db, riego_id)
    if riego is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Riego not found")
    if riego.fin is not None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Este riego ya fue terminado")

    riego.fin = body.fin or datetime.now(timezone.utc)
    riego.duracion_horas = _horas_entre(riego.inicio, riego.fin)
    fertirriego_svc.cerrar_abiertos(riego, riego.fin)
    if riego.tipo == TipoRiego.manto:
        await _congelar_manto(db, riego)
    else:
        riego.recalcular_mm()

    await db.flush()
    await db.refresh(riego)
    return riego


# ── Fertirriego (fertilizers added during a goteo riego) ───────────────────────

async def _get_fertilizante(
    db: AsyncSession, riego_id: str, fertilizante_id: str
) -> RiegoFertilizante:
    fert = (
        await db.execute(
            select(RiegoFertilizante).where(
                RiegoFertilizante.id == fertilizante_id,
                RiegoFertilizante.riego_id == riego_id,
            )
        )
    ).scalar_one_or_none()
    if fert is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Fertilizante not found")
    return fert


@router.get("/riego/{riego_id}/fertilizantes", response_model=list[RiegoFertilizanteResponse])
async def list_fertilizantes_riego(
    riego_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[RiegoFertilizante]:
    riego = await db.get(RegistroRiego, riego_id)
    if riego is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Riego not found")
    return list(riego.fertilizantes)


@router.post(
    "/riego/{riego_id}/fertilizantes",
    response_model=RiegoFertilizanteResponse,
    status_code=status.HTTP_201_CREATED,
)
async def agregar_fertilizante_riego(
    riego_id: str,
    data: RiegoFertilizanteCreate,
    response: Response,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> RiegoFertilizante:
    key = data.idempotency_key or None

    async def _existente() -> RiegoFertilizante | None:
        return (
            await db.execute(
                select(RiegoFertilizante)
                .where(RiegoFertilizante.idempotency_key == key)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()

    def _replay(existente: RiegoFertilizante) -> RiegoFertilizante:
        # A key belongs to one fertilizer of one riego: reuse elsewhere is a client bug.
        if (
            existente.riego_id != riego_id
            or existente.insumo_id != data.insumo_id
            or fertirriego_svc.dos_decimales(existente.dosis_lt_ha)
            != fertirriego_svc.dos_decimales(data.dosis_lt_ha)
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="La clave de idempotencia ya se usó para otro fertilizante.",
            )
        response.status_code = status.HTTP_200_OK
        return existente

    # Before any validation: a retry of an applied request must replay, not fail
    # because the riego has meanwhile ended or the fertilizer is now "duplicate".
    if key:
        existente = await _existente()
        if existente is not None:
            return _replay(existente)

    riego = await _riego_bloqueado(db, riego_id)
    if riego is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Riego not found")
    fertirriego_svc.validar_riego_admite_fertirriego(riego)
    superficie = await fertirriego_svc.superficie_del_riego(db, riego)
    dosis = fertirriego_svc.validar_dosis(data.dosis_lt_ha)

    # Lock before reading/writing stock; the duplicate check below runs under it,
    # so two simultaneous adds of the same insumo cannot both pass.
    insumo = fertirriego_svc.validar_insumo_de_riego(
        await fertirriego_svc.bloquear_insumo(db, data.insumo_id)
    )
    if await fertirriego_svc.tiene_abierto(db, riego.id, insumo.id):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Ese fertilizante ya está en curso en este riego.",
        )

    try:
        async with db.begin_nested():
            fert = await fertirriego_svc.crear_fertilizante(
                db,
                riego=riego,
                insumo=insumo,
                dosis_lt_ha=dosis,
                superficie_ha=superficie,
                inicio=datetime.now(timezone.utc),
                fecha=fertirriego_svc.fecha_de_hoy(),
                user_id=current_user.id,
                idempotency_key=key,
            )
    except IntegrityError:
        # Lost the race against a concurrent retry with the same key: the savepoint
        # rolled back the row and the stock change, so replay the winner.
        existente = await _existente() if key else None
        if existente is None:
            raise
        await db.refresh(insumo)
        return _replay(existente)
    await db.refresh(fert, ["insumo", "created_by_user"])
    return fert


@router.post(
    "/riego/{riego_id}/fertilizantes/{fertilizante_id}/terminar",
    response_model=RiegoFertilizanteResponse,
)
async def terminar_fertilizante_riego(
    riego_id: str,
    fertilizante_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> RiegoFertilizante:
    fert = await _get_fertilizante(db, riego_id, fertilizante_id)
    if fert.fin is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="Este fertilizante ya fue terminado"
        )
    fert.fin = datetime.now(timezone.utc)
    await db.flush()
    await db.refresh(fert)
    return fert


@router.delete(
    "/riego/{riego_id}/fertilizantes/{fertilizante_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_fertilizante_riego(
    riego_id: str,
    fertilizante_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> None:
    fert = await _get_fertilizante(db, riego_id, fertilizante_id)
    await fertirriego_svc.revertir_fertilizantes(db, [fert])
    await db.delete(fert)
    await db.flush()


# ── Fitosanitarios ─────────────────────────────────────────────────────────────

@router.get("/fitosanitarios/", response_model=list[RegistroFitosanitarioResponse])
async def list_fitosanitarios(
    fecha_desde: date | None = Query(None),
    fecha_hasta: date | None = Query(None),
    parcela_id: str | None = Query(None),
    producto_nombre: str | None = Query(None),
    skip: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=1000),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[RegistroFitosanitario]:
    # id as tiebreaker: one confirmation writes many rows with the same fecha, and
    # without a total order skip/limit pages could drop or repeat rows.
    stmt = select(RegistroFitosanitario).order_by(
        RegistroFitosanitario.fecha.desc(), RegistroFitosanitario.id
    )
    if fecha_desde is not None:
        stmt = stmt.where(RegistroFitosanitario.fecha >= fecha_desde)
    if fecha_hasta is not None:
        stmt = stmt.where(RegistroFitosanitario.fecha <= fecha_hasta)
    if parcela_id is not None:
        stmt = stmt.where(RegistroFitosanitario.parcela_id == parcela_id)
    if producto_nombre is not None:
        stmt = stmt.where(RegistroFitosanitario.producto_nombre.ilike(f"%{producto_nombre}%"))
    stmt = stmt.offset(skip).limit(limit)
    return list((await db.execute(stmt)).scalars().all())


# Static route — must be before /{fitosanitario_id} on same method+depth
# (3-segment path vs 2-segment path — no conflict, but kept here for clarity)
@router.get("/fitosanitarios/alertas/carencia", response_model=list[RegistroFitosanitarioResponse])
async def alertas_carencia(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[RegistroFitosanitario]:
    today = date.today()
    stmt = (
        select(RegistroFitosanitario)
        .where(RegistroFitosanitario.fecha_habilitacion_cosecha >= today)
        .order_by(RegistroFitosanitario.fecha_habilitacion_cosecha.asc())
    )
    return list((await db.execute(stmt)).scalars().all())


@router.get("/fitosanitarios/{fitosanitario_id}", response_model=RegistroFitosanitarioResponse)
async def get_fitosanitario(
    fitosanitario_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> RegistroFitosanitario:
    result = await db.execute(
        select(RegistroFitosanitario).where(RegistroFitosanitario.id == fitosanitario_id)
    )
    fito = result.scalar_one_or_none()
    if fito is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")
    return fito


@router.post(
    "/fitosanitarios/",
    response_model=RegistroFitosanitarioResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_fitosanitario(
    fito_data: RegistroFitosanitarioCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> RegistroFitosanitario:
    if fito_data.idempotency_key:
        existing = await db.execute(
            select(RegistroFitosanitario).where(
                RegistroFitosanitario.idempotency_key == fito_data.idempotency_key
            )
        )
        existing_row = existing.scalars().first()
        if existing_row:
            return existing_row

    data = fito_data.model_dump()
    if data.get("responsable_id"):
        data["responsable"] = await _resolve_responsable_nombre(db, data["responsable_id"])

    insumo = await _resolve_insumo(db, data["insumo_id"])
    parcela = await db.get(Parcela, data["parcela_id"])
    if parcela is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Parcela not found")
    _rechazar_pasero(parcela, "aplicaciones fitosanitarias")
    cantidad_total = _calcular_cantidad_total(data["dosis_por_ha"], parcela)
    data["producto_nombre"] = insumo.nombre
    data["unidad"] = insumo.unidad
    data["cantidad_total"] = cantidad_total
    data["created_by"] = current_user.id
    # fecha_habilitacion_* computed by RegistroFitosanitario.__init__
    fito = RegistroFitosanitario(**data)
    db.add(fito)
    await db.flush()

    await _aplicar_movimiento_stock(db, fito, insumo, cantidad_total, current_user.id)

    await db.refresh(fito)
    return fito


@router.put("/fitosanitarios/{fitosanitario_id}", response_model=RegistroFitosanitarioResponse)
async def update_fitosanitario(
    fitosanitario_id: str,
    fito_data: RegistroFitosanitarioUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_gerencial_up),
) -> RegistroFitosanitario:
    result = await db.execute(
        select(RegistroFitosanitario).where(RegistroFitosanitario.id == fitosanitario_id)
    )
    fito = result.scalar_one_or_none()
    if fito is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")

    update_data = fito_data.model_dump(exclude_unset=True)
    if update_data.get("parcela_id") and update_data["parcela_id"] != fito.parcela_id:
        # Checked before any mutation or stock revert so a 422 leaves everything intact.
        _rechazar_pasero(
            await db.get(Parcela, update_data["parcela_id"]), "aplicaciones fitosanitarias"
        )
    recalcular_stock = any(
        campo in update_data for campo in ("insumo_id", "dosis_por_ha", "parcela_id")
    )

    for field, value in update_data.items():
        setattr(fito, field, value)
    if "fecha" in update_data or "dias_carencia" in update_data:
        fito.fecha_habilitacion_cosecha = fito.fecha + timedelta(days=fito.dias_carencia)
    if "fecha" in update_data or "dias_reingreso" in update_data:
        fito.fecha_habilitacion_reingreso = fito.fecha + timedelta(days=fito.dias_reingreso)

    if recalcular_stock:
        await revertir_movimiento_stock(db, fito)
        if fito.insumo_id:
            insumo = await _resolve_insumo(db, fito.insumo_id)
            parcela = await db.get(Parcela, fito.parcela_id)
            if parcela is None:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Parcela not found")
            cantidad_total = _calcular_cantidad_total(fito.dosis_por_ha, parcela)
            fito.producto_nombre = insumo.nombre
            fito.unidad = insumo.unidad
            fito.cantidad_total = cantidad_total
            await db.flush()
            await _aplicar_movimiento_stock(db, fito, insumo, cantidad_total, current_user.id)

    await db.flush()
    await db.refresh(fito)
    return fito


async def _registro_con_orden_bloqueada(db: AsyncSession, registro_id: str) -> RegistroFitosanitario:
    fito = await cargar_registro_con_orden_bloqueada(db, registro_id)
    if fito is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")
    return fito


@router.delete("/fitosanitarios/{fitosanitario_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_fitosanitario(
    fitosanitario_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_gerencial_up),
) -> None:
    """Eliminar: la aplicación sale del sistema. Devuelve el stock, borra el
    registro y sus fotos y, si vino de una orden, también la saca de la orden
    (su válvula, la parcela si se queda sin válvulas, la orden si se queda sin
    parcelas). Para volverla a pendiente está POST .../reactivar."""
    fito = await _registro_con_orden_bloqueada(db, fitosanitario_id)
    # Captured before the delete: the instance is gone after the flush.
    registro_id, producto = fito.id, fito.producto_nombre
    parcela_id, fecha = fito.parcela_id, fito.fecha
    eliminado = await eliminar_registro(db, fito)

    # The DB keeps no trace of a delete: log who removed what and what left the
    # order, so a "my order lost a parcel" report can be traced.
    logger.info(
        "fitosanitario eliminado registro=%s producto=%s parcela=%s fecha=%s orden=%s "
        "orden_valvula_quitada=%s orden_parcela_quitada=%s orden_eliminada=%s "
        "registros_eliminados=%s user=%s",
        registro_id,
        producto,
        parcela_id,
        fecha,
        eliminado.orden_id,
        eliminado.orden_valvula_quitada,
        eliminado.orden_parcela_quitada,
        eliminado.orden_eliminada,
        eliminado.registros_eliminados,
        current_user.id,
    )


@router.post("/fitosanitarios/{fitosanitario_id}/reactivar", status_code=status.HTTP_204_NO_CONTENT)
async def reactivar_fitosanitario(
    fitosanitario_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_estricto),
) -> None:
    """Reactivar: una aplicación que vino de una orden vuelve a pendiente en
    esa orden (se devuelve el stock y se borra el registro y sus fotos) para
    confirmarla de nuevo. Para una válvula es lo mismo que "deshacer"."""
    fito = await _registro_con_orden_bloqueada(db, fitosanitario_id)
    # Finca check before the 409 so an encargado can't probe other fincas' records.
    if current_user.role not in (UserRole.super_admin, UserRole.gerencial):
        parcela = await db.get(Parcela, fito.parcela_id)
        if parcela is None or parcela.finca != current_user.finca:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="No podés reactivar aplicaciones fuera de tu finca.",
            )
    if fito.orden_parcela is None and fito.orden_valvula is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Esta aplicación no viene de una orden: no hay nada que reactivar.",
        )
    registro_id = fito.id
    orden_id = await reactivar_registro(db, fito)

    # The action deletes data (registro, photos, stock movement): leave an audit trail.
    logger.info(
        "fitosanitario reactivado registro=%s orden=%s user=%s",
        registro_id, orden_id, current_user.id,
    )


# ── Ciclo Campaña ──────────────────────────────────────────────────────────────

@router.get("/campana/", response_model=list[CicloCampanaResponse])
async def list_campana(
    parcela_id: str | None = Query(None),
    anio: int | None = Query(None),
    estado_fenologico: EstadoFenologico | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[CicloCampana]:
    stmt = select(CicloCampana).order_by(CicloCampana.fecha_estado.desc())
    if parcela_id is not None:
        stmt = stmt.where(CicloCampana.parcela_id == parcela_id)
    if anio is not None:
        stmt = stmt.where(CicloCampana.anio == anio)
    if estado_fenologico is not None:
        stmt = stmt.where(CicloCampana.estado_fenologico == estado_fenologico)
    return list((await db.execute(stmt)).scalars().all())


# Must be before /campana/{campana_id} — same method (GET) + same path depth
@router.get(
    "/campana/estado-actual/",
    response_model=list[EstadoActualResponse],
    deprecated=True,
    description="Deprecated: use GET /fenologia/estado-actual. Nothing writes CicloCampana any more.",
)
async def estado_actual(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[EstadoActualResponse]:
    """Deprecated: per-parcela CicloCampana state; superseded by /fenologia/estado-actual."""
    # Subquery: latest cycle date per parcel
    subq = (
        select(
            CicloCampana.parcela_id,
            func.max(CicloCampana.fecha_estado).label("max_fecha"),
        )
        .group_by(CicloCampana.parcela_id)
        .subquery()
    )
    # LEFT JOIN so parcels without any cycle still appear
    stmt = (
        select(
            Parcela.id.label("parcela_id"),
            Parcela.nombre.label("parcela_nombre"),
            CicloCampana.id.label("ciclo_id"),
            CicloCampana.anio,
            CicloCampana.estado_fenologico,
            CicloCampana.fecha_estado,
        )
        .where(Parcela.is_active.is_(True), Parcela.tipo == TipoParcela.parral)
        .outerjoin(subq, Parcela.id == subq.c.parcela_id)
        .outerjoin(
            CicloCampana,
            (CicloCampana.parcela_id == Parcela.id)
            & (CicloCampana.fecha_estado == subq.c.max_fecha),
        )
        .order_by(Parcela.nombre.asc())
    )
    rows = (await db.execute(stmt)).all()
    return [
        EstadoActualResponse(
            id=row.ciclo_id,
            parcela_id=row.parcela_id,
            parcela_nombre=row.parcela_nombre,
            anio=row.anio,
            estado_fenologico=row.estado_fenologico,
            fecha_estado=row.fecha_estado,
        )
        for row in rows
    ]



# Una confirmación manual (EstadoVariedadCampana) pisa el cálculo automático mientras
# sea "reciente" — pasado ese umbral se la considera vieja y el motor
# automático vuelve a tomar el control (evita que quede congelada para
# siempre en un estado que ya se pasó de fecha).
UMBRAL_VIGENCIA_MANUAL_DIAS = 45


@router.get("/fenologia/estado-actual", response_model=list[FaseVariedadResponse])
async def fenologia_estado_actual(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(get_current_user),
) -> list[FaseVariedadResponse]:
    """Estado fenológico por variedad: automático por el calendario único de
    Ciclo de Campaña (`app.core.ciclo_campana`, igual para todas las
    variedades), salvo override manual reciente.

    Agrupa los parrales activos por variedad. El estado "de hoy" es el mismo
    para todas (un solo calendario), pero cada variedad puede tener su
    propia confirmación manual (EstadoVariedadCampana) que lo reemplaza mientras esté
    vigente (últimos `UMBRAL_VIGENCIA_MANUAL_DIAS` días) — y las tareas
    recomendadas sí varían por variedad (app.core.fenologia). Alimenta las
    notificaciones de inicio (mobile y web), el modo "Fenología" del mapa, y
    la página Ciclo de Campaña.
    """
    # Single source of truth: the per-variedad store (EstadoVariedadCampana)
    # shared with /estado-campana/actual. CicloCampana is not read here.
    estados = await _estados_actuales_por_variedad(db)

    items: list[FaseVariedadResponse] = []
    for variedad, info in estados.items():
        # EstadoCampana and EstadoFenologico share the same 7 values.
        estado_fenologico = EstadoFenologico(info.estado_campana.value)
        items.append(FaseVariedadResponse(
            variedad=variedad.value,
            tipo_uso=fenologia.TIPO_USO_POR_VARIEDAD.get(variedad, fenologia.TipoUso.otro).value,
            fase=estado_fenologico.value,
            fase_label=fenologia.ESTADO_LABELS[estado_fenologico],
            estado_fenologico=estado_fenologico,
            riesgo_oidio=fenologia.RIESGO_OIDIO_POR_VARIEDAD.get(variedad, fenologia.RiesgoSanitario.medio).value,
            tareas_recomendadas=fenologia.tareas_recomendadas(variedad, estado_fenologico),
            proxima_fase=info.proxima_estado_campana.value,
            proxima_fase_label=ciclo_campana.ESTADO_CAMPANA_LABELS[info.proxima_estado_campana],
            proxima_fase_fecha=info.proxima_fecha,
            parcelas=info.parcelas,
            fuente=info.fuente,
            fecha_confirmacion=info.fecha_confirmacion,
        ))

    items.sort(key=lambda x: x.variedad)
    return items


@router.get("/fenologia/calendario", response_model=list[FaseCalendarioResponse])
async def fenologia_calendario(
    _: User = Depends(get_current_user),
) -> list[FaseCalendarioResponse]:
    """Calendario único de Ciclo de Campaña (de cuándo a cuándo es cada
    estado, se repite todos los años, igual para todas las variedades) —
    para Documentación. No depende de la fecha de hoy ni de la DB, es el
    mismo calendario que usa `fenologia/estado-actual` para calcular el
    estado vigente.
    """
    return [
        FaseCalendarioResponse(
            fase=estado.value,
            fase_label=ciclo_campana.ESTADO_CAMPANA_LABELS[estado],
            desde_mes=dm, desde_dia=dd, hasta_mes=hm, hasta_dia=hd,
        )
        for estado, dm, dd, hm, hd in ciclo_campana.calendario_completo()
    ]


@router.delete("/fenologia/overrides")
async def limpiar_overrides_fenologicos(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> dict[str, int]:
    """Elimina los overrides manuales por variedad (EstadoVariedadCampana) de
    la campaña actual, para que `estado-actual` vuelva al calendario
    automático. CicloCampana (rendimiento/historial por parcela) no se toca.
    """
    result = await db.execute(
        select(EstadoVariedadCampana).where(
            EstadoVariedadCampana.anio == _campana_actual()
        )
    )
    registros = list(result.scalars().all())
    for r in registros:
        await db.delete(r)
    await db.flush()
    return {"eliminados": len(registros)}


@router.get("/campana/{campana_id}", response_model=CicloCampanaResponse)
async def get_campana(
    campana_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> CicloCampana:
    result = await db.execute(select(CicloCampana).where(CicloCampana.id == campana_id))
    campana = result.scalar_one_or_none()
    if campana is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Ciclo not found")
    return campana


@router.post("/campana/", response_model=CicloCampanaResponse, status_code=status.HTTP_201_CREATED)
async def create_campana(
    campana_data: CicloCampanaCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> CicloCampana:
    campana = CicloCampana(**campana_data.model_dump(), created_by=current_user.id)
    db.add(campana)
    await db.flush()
    await db.refresh(campana)
    return campana


@router.put("/campana/{campana_id}", response_model=CicloCampanaResponse)
async def update_campana(
    campana_id: str,
    campana_data: CicloCampanaUpdate,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> CicloCampana:
    result = await db.execute(select(CicloCampana).where(CicloCampana.id == campana_id))
    campana = result.scalar_one_or_none()
    if campana is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Ciclo not found")
    for field, value in campana_data.model_dump(exclude_unset=True).items():
        setattr(campana, field, value)
    await db.flush()
    await db.refresh(campana)
    return campana


@router.delete("/campana/{campana_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_campana(
    campana_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> None:
    result = await db.execute(select(CicloCampana).where(CicloCampana.id == campana_id))
    campana = result.scalar_one_or_none()
    if campana is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Ciclo not found")
    await db.delete(campana)
    await db.flush()


# ── Estado de Campaña (calendario único, ver app.core.ciclo_campana) ───────────
# Sistema aparte de Ciclo Campaña de arriba (CicloCampana sigue existiendo tal
# cual, solo para rendimiento_kg_ha e historial por parcela). Acá el estado se
# calcula igual para todas las variedades por fecha de calendario, con
# override manual por variedad ENTERA (no por parcela).

def _campana_actual(hoy: date | None = None) -> int:
    hoy = hoy or date.today()
    return hoy.year if hoy.month >= 5 else hoy.year - 1


async def _estados_actuales_por_variedad(
    db: AsyncSession, hoy: date | None = None,
) -> dict[VariedadUva, EstadoActualVariedad]:
    hoy = hoy or date.today()
    anio = _campana_actual(hoy)
    estado_auto, fecha_inicio_auto, _ = ciclo_campana.estado_y_ventana_actual(hoy)
    proxima_estado, proxima_fecha = ciclo_campana.calcular_proximo_estado(hoy)

    # Parcelas activas por variedad (solo parrales, que son los que tienen
    # ciclo fenológico/riego relevante para esto).
    parcelas_rows = (await db.execute(
        select(Parcela.variedad, Parcela.nombre).where(
            Parcela.is_active.is_(True),
            Parcela.tipo == TipoParcela.parral,
            Parcela.variedad.is_not(None),
        )
    )).all()
    parcelas_por_variedad: dict[VariedadUva, list[str]] = defaultdict(list)
    for variedad, nombre in parcelas_rows:
        parcelas_por_variedad[variedad].append(nombre)

    # Override manual más reciente por variedad, para la campaña actual.
    overrides_rows = (await db.execute(
        select(EstadoVariedadCampana)
        .where(EstadoVariedadCampana.anio == anio)
        .order_by(EstadoVariedadCampana.fecha_confirmacion.desc())
    )).scalars().all()
    override_por_variedad: dict[VariedadUva, EstadoVariedadCampana] = {}
    for o in overrides_rows:
        if o.variedad not in override_por_variedad:
            override_por_variedad[o.variedad] = o  # el primero es el más reciente

    resultado: dict[VariedadUva, EstadoActualVariedad] = {}
    for variedad, parcelas in parcelas_por_variedad.items():
        override = override_por_variedad.get(variedad)
        vigente = (
            override is not None
            and (hoy - override.fecha_confirmacion).days <= UMBRAL_VIGENCIA_MANUAL_DIAS
        )
        if vigente:
            estado = override.estado_campana
            fuente = "manual"
            fecha_inicio = override.fecha_confirmacion
            fecha_confirmacion = override.fecha_confirmacion
            observaciones = override.observaciones
        else:
            estado = estado_auto
            fuente = "automatico"
            fecha_inicio = fecha_inicio_auto
            fecha_confirmacion = None
            observaciones = None

        resultado[variedad] = EstadoActualVariedad(
            variedad=variedad,
            estado_campana=estado,
            estado_campana_label=ciclo_campana.ESTADO_CAMPANA_LABELS[estado],
            fecha_inicio=fecha_inicio,
            riegos_esperados=ciclo_campana.riegos_esperados(estado),
            fuente=fuente,
            fecha_confirmacion=fecha_confirmacion,
            observaciones=observaciones,
            proxima_estado_campana=proxima_estado,
            proxima_fecha=proxima_fecha,
            parcelas=sorted(parcelas),
        )
    return resultado


@router.get("/estado-campana/actual", response_model=list[EstadoActualVariedad])
async def estado_campana_actual(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(get_current_user),
) -> list[EstadoActualVariedad]:
    estados = await _estados_actuales_por_variedad(db)
    return sorted(estados.values(), key=lambda e: e.variedad.value)


@router.get("/estado-campana/cumplimiento-riego", response_model=list[CumplimientoRiegoParcela])
async def estado_campana_cumplimiento_riego(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(get_current_user),
) -> list[CumplimientoRiegoParcela]:
    hoy = date.today()
    estados_por_variedad = await _estados_actuales_por_variedad(db, hoy)

    parcelas = list((await db.execute(
        select(Parcela).where(
            Parcela.is_active.is_(True),
            Parcela.tipo == TipoParcela.parral,
        )
    )).scalars().all())

    items: list[CumplimientoRiegoParcela] = []
    for p in parcelas:
        estado_info = estados_por_variedad.get(p.variedad) if p.variedad else None
        if estado_info is None:
            continue
        # Volumes, not the sum of per-valve mm: see app/core/cumplimiento_riego.py.
        riego_rows = (await db.execute(
            select(
                RegistroRiego.duracion_horas, RegistroRiego.tipo,
                RegistroRiego.valvula, RegistroRiego.n_valvulas_manto, RegistroRiego.litros_manto,
            ).where(
                RegistroRiego.parcela_id == p.id,
                RegistroRiego.fecha >= estado_info.fecha_inicio,
                RegistroRiego.fecha <= hoy,
                RegistroRiego.duracion_horas.is_not(None),  # riegos en curso no aportan aun
            )
        )).all()
        litros = sum(
            cumplimiento_riego.litros_de_registro(
                r.duracion_horas, r.tipo, r.valvula, r.n_valvulas_manto, r.litros_manto
            )
            for r in riego_rows
        )
        esperados = estado_info.riegos_esperados
        lamina = cumplimiento_riego.lamina_mm(litros, p.superficie_ha)
        equivalentes = cumplimiento_riego.riegos_equivalentes(litros, p.superficie_ha)
        pct = cumplimiento_riego.cumplimiento_pct(litros, esperados, p.superficie_ha)
        litros_esp = cumplimiento_riego.litros_esperados(esperados, p.superficie_ha)
        items.append(CumplimientoRiegoParcela(
            parcela_id=p.id,
            parcela_nombre=p.nombre,
            variedad=p.variedad,
            estado_campana=estado_info.estado_campana,
            estado_campana_label=estado_info.estado_campana_label,
            riegos_esperados=esperados,
            mm_aplicados=None if lamina is None else round(lamina, 2),
            riegos_equivalentes=None if equivalentes is None else round(equivalentes, 2),
            cumplimiento_pct=None if pct is None else round(pct, 1),
            litros_aplicados=round(litros, 2),
            litros_esperados=None if litros_esp is None else round(litros_esp, 2),
        ))
    return items


@router.post(
    "/estado-campana/",
    response_model=EstadoVariedadCampanaResponse,
    status_code=status.HTTP_201_CREATED,
)
async def crear_estado_variedad_campana(
    data: EstadoVariedadCampanaCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_gerencial_up),
) -> EstadoVariedadCampana:
    override = EstadoVariedadCampana(**data.model_dump(), created_by=current_user.id)
    db.add(override)
    await db.flush()
    await db.refresh(override)
    return override


# ── Cosecha ────────────────────────────────────────────────────────────────────

async def _enrich_cosecha(
    registro: RegistroCosecha,
    db: AsyncSession,
    saldo_kg: Decimal | None = None,
    remitos: dict[str, tuple[str, str]] | None = None,
) -> RegistroCosechaResponse:
    resp = RegistroCosechaResponse.model_validate(registro)
    resp.saldo_kg = saldo_kg if saldo_kg is not None else await saldo_cosecha(db, registro)
    if remitos is None:
        remitos = await remitos_por_cosecha(db, [registro])
    if registro.id in remitos:
        resp.remito_id, resp.remito_numero = remitos[registro.id]
    if registro.parcela_id:
        p = await db.get(Parcela, registro.parcela_id)
        resp.parcela_nombre = p.nombre if p else None
    return resp


# Static sub-routes must come before /{cosecha_id}

@router.get("/cosecha/resumen/totales", response_model=CosechaTotalesResponse)
async def cosecha_totales(
    temporada: int | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> CosechaTotalesResponse:
    if temporada is None:
        today = date.today()
        temporada = today.year if today.month >= 5 else today.year - 1

    stmt = select(RegistroCosecha).where(RegistroCosecha.temporada == temporada)
    records = list((await db.execute(stmt)).scalars().all())

    by_destino: dict[str, dict] = defaultdict(lambda: {"kg": 0.0, "n": 0})
    by_origen: dict[str, dict] = defaultdict(lambda: {"kg": 0.0, "n": 0})
    parcelas_set: set[str | None] = set()
    total_kg = 0.0

    for r in records:
        by_destino[r.destino.value]["kg"] += r.kg_total
        by_destino[r.destino.value]["n"] += 1
        by_origen[r.origen.value]["kg"] += r.kg_total
        by_origen[r.origen.value]["n"] += 1
        parcelas_set.add(r.parcela_id)
        total_kg += r.kg_total

    return CosechaTotalesResponse(
        temporada=temporada,
        kg_total=round(total_kg, 2),
        n_registros=len(records),
        n_parcelas=len({p for p in parcelas_set if p is not None}),
        resumen_por_destino=[
            CosechaResumenPorDestino(destino=d, kg_total=round(v["kg"], 2), n_registros=v["n"])
            for d, v in sorted(by_destino.items(), key=lambda x: x[1]["kg"], reverse=True)
        ],
        resumen_por_origen=[
            CosechaResumenPorOrigen(origen=o, kg_total=round(v["kg"], 2), n_registros=v["n"])
            for o, v in sorted(by_origen.items(), key=lambda x: x[1]["kg"], reverse=True)
        ],
    )


@router.get("/cosecha/resumen/por-parcela", response_model=list[CosechaResumenPorParcela])
async def cosecha_resumen_por_parcela(
    temporada: int | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[CosechaResumenPorParcela]:
    if temporada is None:
        today = date.today()
        temporada = today.year if today.month >= 5 else today.year - 1

    stmt = select(RegistroCosecha).where(RegistroCosecha.temporada == temporada)
    records = list((await db.execute(stmt)).scalars().all())

    parcela_ids = {r.parcela_id for r in records if r.parcela_id}
    parcela_map: dict[str, str] = {}
    for pid in parcela_ids:
        p = await db.get(Parcela, pid)
        if p:
            parcela_map[pid] = p.nombre

    agg: dict[str | None, dict] = defaultdict(
        lambda: {"kg": 0.0, "n": 0, "variedad": None, "nombre": "Sin parcela"}
    )
    for r in records:
        key = r.parcela_id
        agg[key]["kg"] += r.kg_total
        agg[key]["n"] += 1
        if key and key in parcela_map:
            agg[key]["nombre"] = parcela_map[key]
        if r.variedad:
            agg[key]["variedad"] = r.variedad

    return sorted(
        [
            CosechaResumenPorParcela(
                parcela_id=pid,
                parcela_nombre=data["nombre"],
                variedad=data["variedad"],
                kg_total=round(data["kg"], 2),
                n_registros=data["n"],
            )
            for pid, data in agg.items()
        ],
        key=lambda x: x.kg_total,
        reverse=True,
    )


@router.get("/cosecha/resumen/por-semana", response_model=list[CosechaResumenPorSemana])
async def cosecha_resumen_por_semana(
    temporada: int | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[CosechaResumenPorSemana]:
    if temporada is None:
        today = date.today()
        temporada = today.year if today.month >= 5 else today.year - 1

    stmt = (
        select(RegistroCosecha)
        .where(RegistroCosecha.temporada == temporada)
        .where(RegistroCosecha.semana.is_not(None))
    )
    records = list((await db.execute(stmt)).scalars().all())

    agg: dict[int, dict] = defaultdict(lambda: {"kg": 0.0, "n": 0})
    for r in records:
        w = r.semana
        agg[w]["kg"] += r.kg_total
        agg[w]["n"] += 1

    return [
        CosechaResumenPorSemana(semana=w, kg_total=round(d["kg"], 2), n_registros=d["n"])
        for w, d in sorted(agg.items())
    ]


@router.get("/cosecha/", response_model=list[RegistroCosechaResponse])
async def list_cosecha(
    fecha_desde: date | None = Query(None),
    fecha_hasta: date | None = Query(None),
    temporada: int | None = Query(None),
    parcela_id: str | None = Query(None),
    destino: DestinoCosecha | None = Query(None),
    cultivo: CultivoCosecha | None = Query(None),
    origen: OrigenCosecha | None = Query(None),
    skip: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=1000),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[RegistroCosechaResponse]:
    stmt = select(RegistroCosecha).order_by(RegistroCosecha.fecha.desc())
    if fecha_desde is not None:
        stmt = stmt.where(RegistroCosecha.fecha >= fecha_desde)
    if fecha_hasta is not None:
        stmt = stmt.where(RegistroCosecha.fecha <= fecha_hasta)
    if temporada is not None:
        stmt = stmt.where(RegistroCosecha.temporada == temporada)
    if parcela_id is not None:
        stmt = stmt.where(RegistroCosecha.parcela_id == parcela_id)
    if destino is not None:
        stmt = stmt.where(RegistroCosecha.destino == destino)
    if cultivo is not None:
        stmt = stmt.where(RegistroCosecha.cultivo == cultivo)
    if origen is not None:
        stmt = stmt.where(RegistroCosecha.origen == origen)
    stmt = stmt.offset(skip).limit(limit)

    records = list((await db.execute(stmt)).scalars().all())
    saldos = await saldos_cosecha(db, records)
    remitos = await remitos_por_cosecha(db, records)
    return [await _enrich_cosecha(r, db, saldos[r.id], remitos) for r in records]


@router.get("/cosecha/{cosecha_id}", response_model=RegistroCosechaResponse)
async def get_cosecha(
    cosecha_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> RegistroCosechaResponse:
    result = await db.execute(select(RegistroCosecha).where(RegistroCosecha.id == cosecha_id))
    registro = result.scalar_one_or_none()
    if registro is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")
    return await _enrich_cosecha(registro, db)


async def _validar_productor(db: AsyncSession, productor_id: str | None) -> None:
    if productor_id is not None and await db.get(Productor, productor_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Productor not found")


async def _validar_comprador(db: AsyncSession, comprador_id: str | None) -> None:
    if comprador_id is not None and await db.get(Comprador, comprador_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Comprador not found")


# Estática: va antes de cualquier ruta parametrizada de /cosecha/{...}.
@router.post(
    "/cosecha/despacho", response_model=DespachoCosechaResponse, status_code=status.HTTP_201_CREATED
)
async def despachar_cosecha(
    data: DespachoCosechaCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_estricto),
) -> DespachoCosechaResponse:
    """Formulario "De -> Para": crea la cosecha y, según el destino, el remito
    (bodega BOD / comprador FRE / pasero TRA) y el ingreso al pasero, todo en
    una transacción. Repetir la idempotency_key devuelve lo ya creado."""
    resultado = await registrar_despacho(db, data, current_user.id)
    return DespachoCosechaResponse(
        cosecha=await _enrich_cosecha(resultado.cosecha, db),
        remito=await remito_response_completo(db, resultado.remito.id),
        ingreso_pasero=(
            IngresoPaseroResponse.model_validate(resultado.ingreso) if resultado.ingreso else None
        ),
    )


@router.post("/cosecha/", response_model=RegistroCosechaResponse, status_code=status.HTTP_201_CREATED)
async def create_cosecha(
    cosecha_data: RegistroCosechaCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> RegistroCosechaResponse:
    if cosecha_data.idempotency_key:
        existing = await db.execute(
            select(RegistroCosecha).where(RegistroCosecha.idempotency_key == cosecha_data.idempotency_key)
        )
        existing_row = existing.scalars().first()
        if existing_row:
            return await _enrich_cosecha(existing_row, db)

    await _validar_productor(db, cosecha_data.productor_id)
    await _validar_comprador(db, cosecha_data.comprador_id)
    data = cosecha_data.model_dump()
    data["created_by"] = current_user.id
    f = cosecha_data.fecha
    data["temporada"] = f.year if f.month >= 5 else f.year - 1
    registro = RegistroCosecha(**data)
    db.add(registro)
    await db.flush()
    await db.refresh(registro)
    return await _enrich_cosecha(registro, db)


# Campos de la cosecha que el remito y el ingreso al pasero ya "copiaron": si
# cambian con vínculos existentes, el comprobante y el stock quedan mintiendo.
# Los demás (observaciones, cuadrilla, n_ciu, acarreo, patente...) son inocuos.
CAMPOS_COSECHA_SINCRONIZADOS = (
    "kg_total", "destino", "parcela_id", "comprador_id", "productor_id", "fecha", "variedad",
    "origen", "comprador", "proveedor_tercero",
)


async def _vinculos_cosecha(db: AsyncSession, cosecha_id: str) -> tuple[int, int]:
    """(líneas de remito, ingresos al pasero) que referencian la cosecha."""
    lineas = await db.scalar(
        select(func.count()).select_from(RemitoLinea).where(RemitoLinea.cosecha_id == cosecha_id)
    )
    ingresos = await db.scalar(
        select(func.count()).select_from(IngresoPasero).where(IngresoPasero.cosecha_id == cosecha_id)
    )
    return int(lineas or 0), int(ingresos or 0)


def _detalle_vinculos(lineas: int, ingresos: int) -> str:
    partes = []
    if lineas:
        partes.append(f"{lineas} línea(s) de remito")
    if ingresos:
        partes.append(f"{ingresos} ingreso(s) al pasero")
    return " y ".join(partes)


@router.put("/cosecha/{cosecha_id}", response_model=RegistroCosechaResponse)
async def update_cosecha(
    cosecha_id: str,
    cosecha_data: RegistroCosechaUpdate,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> RegistroCosechaResponse:
    result = await db.execute(select(RegistroCosecha).where(RegistroCosecha.id == cosecha_id))
    registro = result.scalar_one_or_none()
    if registro is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")

    update_data = cosecha_data.model_dump(exclude_unset=True)
    await _validar_productor(db, update_data.get("productor_id"))
    await _validar_comprador(db, update_data.get("comprador_id"))
    lineas, ingresos = await _vinculos_cosecha(db, registro.id)
    antes = {c: getattr(registro, c) for c in CAMPOS_COSECHA_SINCRONIZADOS}
    for field, value in update_data.items():
        setattr(registro, field, value)

    if "fecha" in update_data:
        f = registro.fecha
        registro.temporada = f.year if f.month >= 5 else f.year - 1

    if "kg_total" not in update_data:
        if registro.cantidad_envases and registro.peso_unitario_kg:
            registro.kg_total = round(registro.cantidad_envases * registro.peso_unitario_kg, 2)
        elif registro.bruto_kg is not None and registro.tara_kg is not None:
            registro.kg_total = round(registro.bruto_kg - registro.tara_kg, 2)

    if lineas or ingresos:
        cambiados = [
            c for c in CAMPOS_COSECHA_SINCRONIZADOS
            if (round(getattr(registro, c), 2) != round(antes[c], 2) if c == "kg_total"
                else getattr(registro, c) != antes[c])
        ]
        if cambiados:
            # La excepción hace rollback de la sesión: ningún cambio queda aplicado.
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"No se pueden modificar {', '.join(cambiados)}: la cosecha tiene "
                    f"{_detalle_vinculos(lineas, ingresos)} vinculados. Primero hay que resolver el remito o el ingreso vinculado."
                ),
            )

    await db.flush()
    await db.refresh(registro)
    return await _enrich_cosecha(registro, db)


@router.delete("/cosecha/{cosecha_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_cosecha(
    cosecha_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_gerencial_up),
) -> None:
    result = await db.execute(select(RegistroCosecha).where(RegistroCosecha.id == cosecha_id))
    registro = result.scalar_one_or_none()
    if registro is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Registro not found")
    lineas, ingresos = await _vinculos_cosecha(db, registro.id)
    if lineas or ingresos:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"No se puede eliminar la cosecha: tiene {_detalle_vinculos(lineas, ingresos)} "
                "vinculados. Primero hay que resolver el remito o el ingreso vinculado."
            ),
        )
    await db.delete(registro)
    await db.flush()
