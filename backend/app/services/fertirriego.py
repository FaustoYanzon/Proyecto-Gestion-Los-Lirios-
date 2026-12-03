"""Fertirriego: fertilizers injected during a goteo riego, each with its own
start/end, discounting stock from insumos tipo `riego`.

Each RiegoFertilizante owns one MovimientoStock (`egreso_aplicacion`) linked by
`movimientos_stock.riego_fertilizante_id`; deleting the row (or its riego)
deletes that movement and gives the quantity back.

No commits here: `get_db` commits (or rolls back) the whole request.
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.insumo import Insumo, MovimientoStock, TipoInsumo, TipoMovimientoStock
from app.models.parcela import TipoRiego
from app.models.produccion import RegistroRiego, RiegoFertilizante
from app.models.valvula import Valvula

_TZ_CAMPO = ZoneInfo("America/Argentina/San_Juan")
_DOS_DECIMALES = Decimal("0.01")
_MAX_CANTIDAD = Decimal(10) ** 8  # Numeric(10, 2) holds < 10^8


def dos_decimales(valor: Decimal | float | str) -> Decimal:
    # Via str() so float noise never leaks into the Decimal.
    return Decimal(str(valor)).quantize(_DOS_DECIMALES)


def _422(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=detail)


def validar_riego_admite_fertirriego(riego: RegistroRiego) -> None:
    if riego.tipo != TipoRiego.goteo:
        raise _422("El riego a manto no lleva fertirriego.")
    if riego.fin is not None:
        raise _422("El riego ya terminó: no se pueden agregar fertilizantes.")


async def superficie_del_riego(db: AsyncSession, riego: RegistroRiego) -> Decimal:
    """Surface (ha) the fertilizer is spread over: the sum of the riego's valvulas.

    `riego.valvula` is a comma-separated list of valvula names ("1,2,3"); every
    one must exist with a loaded surface, otherwise the dose cannot be computed.
    """
    # Set: "1,1" must not count the same valvula twice.
    nombres = sorted({v.strip() for v in (riego.valvula or "").split(",") if v.strip()})
    if not nombres:
        raise _422("La válvula no tiene superficie cargada")
    filas = (
        await db.execute(select(Valvula).where(Valvula.nombre.in_(nombres)))
    ).scalars().all()
    por_nombre = {v.nombre: v for v in filas}
    total = Decimal("0")
    for nombre in nombres:
        valvula = por_nombre.get(nombre)
        if valvula is None or valvula.superficie_ha is None:
            raise _422("La válvula no tiene superficie cargada")
        total += Decimal(str(valvula.superficie_ha))
    if total <= 0:
        raise _422("La válvula no tiene superficie cargada")
    return total


async def bloquear_insumo(db: AsyncSession, insumo_id: str) -> Insumo | None:
    """Row lock (FOR UPDATE) before touching stock_actual; serializes concurrent
    read-modify-write on the same insumo. populate_existing avoids a stale copy."""
    return (
        await db.execute(
            select(Insumo)
            .where(Insumo.id == insumo_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


def validar_insumo_de_riego(insumo: Insumo | None) -> Insumo:
    if insumo is None or not insumo.is_active:
        raise _422("El insumo no existe o está inactivo.")
    if insumo.tipo != TipoInsumo.riego:
        raise _422("El insumo debe ser de tipo riego.")
    return insumo


def validar_dosis(dosis: Decimal) -> Decimal:
    if dosis <= 0:
        raise _422("La dosis debe ser mayor a cero.")
    return dos_decimales(dosis)


async def tiene_abierto(db: AsyncSession, riego_id: str, insumo_id: str) -> bool:
    return (
        await db.execute(
            select(RiegoFertilizante.id).where(
                RiegoFertilizante.riego_id == riego_id,
                RiegoFertilizante.insumo_id == insumo_id,
                RiegoFertilizante.fin.is_(None),
            )
        )
    ).first() is not None


def fecha_de_hoy() -> date:
    return datetime.now(_TZ_CAMPO).date()


async def crear_fertilizante(
    db: AsyncSession,
    *,
    riego: RegistroRiego,
    insumo: Insumo,
    dosis_lt_ha: Decimal,
    superficie_ha: Decimal,
    inicio: datetime,
    fecha: date,
    user_id: str,
    idempotency_key: str | None = None,
) -> RiegoFertilizante:
    """Insert the row and its stock egreso. `insumo` must already be row-locked and
    validated; the caller flushes inside a savepoint when it needs race handling."""
    cantidad = dos_decimales(dosis_lt_ha * superficie_ha)
    if cantidad >= _MAX_CANTIDAD:
        # Numeric(10, 2) overflow would otherwise surface as a Postgres 500.
        raise _422("La cantidad calculada es demasiado grande: revisá la dosis.")
    fert = RiegoFertilizante(
        id=str(uuid.uuid4()),
        riego_id=riego.id,
        insumo_id=insumo.id,
        dosis_lt_ha=dosis_lt_ha,
        superficie_ha=superficie_ha,
        cantidad=cantidad,
        inicio=inicio,
        idempotency_key=idempotency_key,
        created_by=user_id,
    )
    db.add(fert)
    await db.flush()  # the movement FK needs the row to exist
    movimiento = MovimientoStock(
        insumo_id=insumo.id,
        tipo=TipoMovimientoStock.egreso_aplicacion,
        cantidad=cantidad,
        fecha=fecha,
        observacion="Fertirriego",
        riego_fertilizante_id=fert.id,
        created_by=user_id,
    )
    db.add(movimiento)
    # Negative stock is allowed, as everywhere else in the system.
    insumo.stock_actual = insumo.stock_actual - cantidad
    await db.flush()
    return fert


async def revertir_fertilizantes(db: AsyncSession, ferts: list[RiegoFertilizante]) -> None:
    """Give the quantity of each row back to its insumo and delete its movement.

    Does NOT delete the rows themselves (the caller does, or the riego cascade
    does); the movements must go first because they reference the rows.
    """
    for fert in sorted(ferts, key=lambda f: f.insumo_id):  # stable lock order
        movimiento = (
            await db.execute(
                select(MovimientoStock).where(MovimientoStock.riego_fertilizante_id == fert.id)
            )
        ).scalar_one_or_none()
        if movimiento is None:
            continue
        insumo = await bloquear_insumo(db, movimiento.insumo_id)
        if insumo is not None:
            insumo.stock_actual = insumo.stock_actual + movimiento.cantidad
        await db.delete(movimiento)
    await db.flush()


def _utc(valor: datetime) -> datetime:
    # SQLite (tests) returns naive datetimes; treat them as UTC like the rest of the module.
    return valor if valor.tzinfo is not None else valor.replace(tzinfo=timezone.utc)


def cerrar_abiertos(riego: RegistroRiego, fin: datetime) -> None:
    """Close open fertilizers at `fin`, never before their own start (a backdated
    riego end must not produce fin < inicio)."""
    for fert in riego.fertilizantes:
        if fert.fin is None:
            fert.fin = fin if _utc(fin) >= _utc(fert.inicio) else fert.inicio
