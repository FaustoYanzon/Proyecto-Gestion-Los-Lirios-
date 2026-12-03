from datetime import date
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db, require_encargado_up, require_gerencial_up
from app.core.normalizacion import normalizar_nombre
from app.models.insumo import (
    Insumo,
    MovimientoStock,
    TipoInsumo,
    TipoMovimientoStock,
    etiqueta_maquina,
)
from app.models.maquinaria import Maquina
from app.models.user import User, UserRole
from app.schemas.insumo import (
    InsumoCreate,
    InsumoResponse,
    InsumoUpdate,
    MovimientoStockCreate,
    MovimientoStockListItem,
    MovimientoStockPage,
    MovimientoStockResponse,
)

router = APIRouter(prefix="/insumos", tags=["Insumos"])


def _dos_decimales(valor: Decimal | float | str) -> Decimal:
    return Decimal(str(valor)).quantize(Decimal("0.01"))


@router.get("/", response_model=list[InsumoResponse])
async def list_insumos(
    is_active: bool | None = Query(None),
    tipo: TipoInsumo | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[Insumo]:
    stmt = select(Insumo).order_by(Insumo.nombre.asc())
    if is_active is not None:
        stmt = stmt.where(Insumo.is_active == is_active)
    if tipo is not None:
        stmt = stmt.where(Insumo.tipo == tipo)
    return list((await db.execute(stmt)).scalars().all())


@router.get("/movimientos", response_model=MovimientoStockPage)
async def list_movimientos_global(
    insumo_id: str | None = Query(None),
    tipo: TipoMovimientoStock | None = Query(None),
    insumo_tipo: TipoInsumo | None = Query(None),
    maquina_id: str | None = Query(None),
    desde: date | None = Query(None),
    hasta: date | None = Query(None),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> MovimientoStockPage:
    """Stock movement history across insumos, newest first."""
    filtros = []
    if insumo_id:
        filtros.append(MovimientoStock.insumo_id == insumo_id)
    if tipo is not None:
        filtros.append(MovimientoStock.tipo == tipo)
    if insumo_tipo is not None:
        # Category of the insumo (fitosanitario / vario / riego), not the movement kind.
        filtros.append(Insumo.tipo == insumo_tipo)
    if maquina_id:
        filtros.append(MovimientoStock.maquina_id == maquina_id)
    if desde is not None:
        filtros.append(MovimientoStock.fecha >= desde)
    if hasta is not None:
        filtros.append(MovimientoStock.fecha <= hasta)

    total = (
        await db.execute(
            select(func.count())
            .select_from(MovimientoStock)
            .join(Insumo, Insumo.id == MovimientoStock.insumo_id)
            .where(*filtros)
        )
    ).scalar_one()
    rows = (
        await db.execute(
            select(MovimientoStock, Insumo.nombre, Insumo.unidad)
            .join(Insumo, Insumo.id == MovimientoStock.insumo_id)
            .where(*filtros)
            .order_by(MovimientoStock.fecha.desc(), MovimientoStock.created_at.desc())
            .limit(limit)
            .offset(offset)
        )
    ).all()
    items = [
        MovimientoStockListItem(
            **MovimientoStockResponse.model_validate(mov, from_attributes=True).model_dump(),
            insumo_nombre=nombre,
            insumo_unidad=unidad,
        )
        for mov, nombre, unidad in rows
    ]
    return MovimientoStockPage(items=items, total=total, limit=limit, offset=offset)


@router.get("/{insumo_id}", response_model=InsumoResponse)
async def get_insumo(
    insumo_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> Insumo:
    insumo = await db.get(Insumo, insumo_id)
    if insumo is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Insumo not found")
    return insumo


@router.post("/", response_model=InsumoResponse, status_code=status.HTTP_201_CREATED)
async def create_insumo(
    data: InsumoCreate,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> Insumo:
    nombre_normalizado = normalizar_nombre(data.nombre)
    existentes = (
        await db.execute(select(Insumo).where(Insumo.is_active.is_(True)))
    ).scalars().all()
    for existente in existentes:
        if normalizar_nombre(existente.nombre) == nombre_normalizado:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f'Ya existe un insumo activo con ese nombre: "{existente.nombre}".',
            )

    insumo = Insumo(**data.model_dump())
    db.add(insumo)
    await db.flush()
    await db.refresh(insumo)
    return insumo


@router.put("/{insumo_id}", response_model=InsumoResponse)
async def update_insumo(
    insumo_id: str,
    data: InsumoUpdate,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> Insumo:
    insumo = await db.get(Insumo, insumo_id)
    if insumo is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Insumo not found")

    update_data = data.model_dump(exclude_unset=True)
    if update_data.get("requiere_maquina", True) is None:
        del update_data["requiere_maquina"]  # column is NOT NULL
    if "nombre" in update_data:
        nombre_normalizado = normalizar_nombre(update_data["nombre"])
        existentes = (
            await db.execute(
                select(Insumo).where(Insumo.is_active.is_(True), Insumo.id != insumo_id)
            )
        ).scalars().all()
        for existente in existentes:
            if normalizar_nombre(existente.nombre) == nombre_normalizado:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f'Ya existe un insumo activo con ese nombre: "{existente.nombre}".',
                )

    for field, value in update_data.items():
        setattr(insumo, field, value)

    await db.flush()
    await db.refresh(insumo)
    return insumo


@router.post(
    "/{insumo_id}/movimientos",
    response_model=MovimientoStockResponse,
    status_code=status.HTTP_201_CREATED,
)
async def registrar_movimiento(
    insumo_id: str,
    data: MovimientoStockCreate,
    response: Response,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_encargado_up),
) -> MovimientoStock:
    if data.tipo == TipoMovimientoStock.egreso_aplicacion:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="El egreso por aplicación se genera automáticamente al registrar un Fitosanitario, no se carga a mano.",
        )
    if data.tipo == TipoMovimientoStock.egreso and current_user.role == UserRole.regador:
        # require_encargado_up still lets regador in (legacy); manual egreso is encargado+.
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="El egreso de insumos requiere rol encargado o superior.",
        )
    if data.tipo == TipoMovimientoStock.ajuste and current_user.role not in (
        UserRole.super_admin,
        UserRole.gerencial,
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Un ajuste de stock requiere rol gerencial o superior.",
        )

    # Row lock serializes concurrent movements on the same insumo (read-modify-write of
    # stock_actual); populate_existing so a stale identity-map copy is never used.
    insumo = (
        await db.execute(
            select(Insumo)
            .where(Insumo.id == insumo_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if insumo is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Insumo not found")

    key = data.idempotency_key or None

    async def _existente() -> MovimientoStock | None:
        return (
            await db.execute(select(MovimientoStock).where(MovimientoStock.idempotency_key == key))
        ).scalar_one_or_none()

    def _replay(existente: MovimientoStock) -> MovimientoStock:
        # The key belongs to one movement of one insumo: reusing it elsewhere is a client bug,
        # not a retry, and must not look like a success.
        if (
            existente.insumo_id != insumo_id
            or existente.tipo != data.tipo
            or existente.maquina_id != data.maquina_id
            or _dos_decimales(existente.cantidad) != _dos_decimales(data.cantidad)
            or existente.fecha != data.fecha
            or (data.destino is not None and existente.destino != data.destino)
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="La clave de idempotencia ya se usó para otro movimiento.",
            )
        response.status_code = status.HTTP_200_OK
        return existente

    if key:
        existente = await _existente()
        if existente is not None:
            # Retry of an already applied movement: replay it, stock untouched.
            return _replay(existente)

    maquina: Maquina | None = None
    destino: str | None = None
    if data.tipo != TipoMovimientoStock.egreso and data.maquina_id:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Solo los egresos se asignan a una máquina.",
        )
    if data.tipo == TipoMovimientoStock.egreso:
        if insumo.tipo == TipoInsumo.fitosanitario:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Los fitosanitarios salen por aplicación, no por egreso manual.",
            )
        if insumo.requiere_maquina:
            if not data.maquina_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Este insumo requiere indicar la máquina a la que se le aplica.",
                )
            maquina = await db.get(Maquina, data.maquina_id)
            if maquina is None or not maquina.is_active:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="La máquina indicada no existe o está inactiva.",
                )
            destino = data.destino or etiqueta_maquina(maquina)
        else:
            if data.maquina_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Este insumo no se asigna a una máquina.",
                )
            if not data.destino:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Indicá dónde se usó (máquina, tractor o parcela).",
                )
            destino = data.destino
        if data.cantidad <= 0:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="La cantidad del egreso debe ser mayor a cero.",
            )

    signo = 1 if data.tipo in (TipoMovimientoStock.ingreso, TipoMovimientoStock.ajuste) else -1
    movimiento = MovimientoStock(
        insumo_id=insumo_id,
        tipo=data.tipo,
        cantidad=data.cantidad,
        fecha=data.fecha,
        observacion=data.observacion,
        destino=destino,
        maquina_id=maquina.id if maquina else None,
        maquina=maquina,
        idempotency_key=key,
        created_by=current_user.id,
    )
    try:
        async with db.begin_nested():
            insumo.stock_actual = insumo.stock_actual + (signo * data.cantidad)
            db.add(movimiento)
            await db.flush()
    except IntegrityError:
        # Lost the race against a concurrent retry with the same key: the savepoint rolled
        # back both the stock change and the insert, so replay the winner.
        existente = await _existente() if key else None
        if existente is None:
            raise
        await db.refresh(insumo)
        return _replay(existente)
    await db.refresh(movimiento)
    return movimiento


@router.get("/{insumo_id}/movimientos", response_model=list[MovimientoStockResponse])
async def list_movimientos(
    insumo_id: str,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_encargado_up),
) -> list[MovimientoStock]:
    insumo = await db.get(Insumo, insumo_id)
    if insumo is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Insumo not found")
    stmt = (
        select(MovimientoStock)
        .where(MovimientoStock.insumo_id == insumo_id)
        .order_by(MovimientoStock.fecha.desc(), MovimientoStock.created_at.desc())
    )
    return list((await db.execute(stmt)).scalars().all())
