from __future__ import annotations

import enum
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import TYPE_CHECKING

from sqlalchemy import Boolean, Date, DateTime, Enum as SAEnum, ForeignKey, Index, Numeric, String, Text, text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.database import Base

if TYPE_CHECKING:
    from app.models.maquinaria import Maquina
    from app.models.produccion import RegistroFitosanitario
    from app.models.user import User


class UnidadInsumo(str, enum.Enum):
    kg = "kg"
    lt = "lt"


class TipoInsumo(str, enum.Enum):
    fitosanitario = "fitosanitario"
    vario = "vario"
    riego = "riego"


class TipoMovimientoStock(str, enum.Enum):
    ingreso = "ingreso"
    egreso_aplicacion = "egreso_aplicacion"
    ajuste = "ajuste"
    egreso = "egreso"


class Insumo(Base):
    __tablename__ = "insumos"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    nombre: Mapped[str] = mapped_column(String(150), nullable=False)
    unidad: Mapped[UnidadInsumo] = mapped_column(SAEnum(UnidadInsumo), nullable=False)
    tipo: Mapped[TipoInsumo] = mapped_column(
        SAEnum(TipoInsumo), nullable=False, server_default=TipoInsumo.fitosanitario.value
    )
    categoria: Mapped[str | None] = mapped_column(String(50), nullable=True)
    stock_actual: Mapped[Decimal] = mapped_column(Numeric(10, 2), default=0, nullable=False)
    # Egresos of this insumo (engine oil, fuel) must name a registered machine.
    requiere_maquina: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=text("false"), nullable=False
    )
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
        nullable=False,
    )

    registros_fitosanitarios: Mapped[list[RegistroFitosanitario]] = relationship(
        "RegistroFitosanitario", back_populates="insumo"
    )
    movimientos: Mapped[list[MovimientoStock]] = relationship(
        "MovimientoStock", back_populates="insumo"
    )


class MovimientoStock(Base):
    __tablename__ = "movimientos_stock"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    insumo_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("insumos.id"), nullable=False
    )
    tipo: Mapped[TipoMovimientoStock] = mapped_column(SAEnum(TipoMovimientoStock), nullable=False)
    cantidad: Mapped[float] = mapped_column(Numeric(10, 2), nullable=False)
    fecha: Mapped[date] = mapped_column(Date, nullable=False)
    observacion: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Free text for now (máquina, tractor or parcela): classified later, once every
    # insumo is loaded. Only set on manual egresos.
    destino: Mapped[str | None] = mapped_column(String(200), nullable=True)
    # Client-generated per attempt: a retry returns the stored movement instead of
    # applying the stock change twice.
    idempotency_key: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Único cuando no es null: un egreso automático por aplicación tiene siempre
    # un solo movimiento asociado, fácil de encontrar y revertir en update/delete
    # del RegistroFitosanitario (ver app/api/produccion.py).
    registro_fitosanitario_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("registros_fitosanitarios.id"), nullable=True
    )
    maquina_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("maquinas.id"), nullable=True, index=True
    )
    # Unique when set: the automatic egreso of one fertirriego row (see
    # app/api/produccion.py), found and reverted when that row or its riego is deleted.
    riego_fertilizante_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("riego_fertilizantes.id"), nullable=True
    )
    created_by: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False
    )

    __table_args__ = (
        Index("ix_movimientos_stock_insumo_fecha", "insumo_id", "fecha"),
        Index(
            "uq_movimientos_stock_registro_fitosanitario",
            "registro_fitosanitario_id",
            unique=True,
            postgresql_where=text("registro_fitosanitario_id IS NOT NULL"),
        ),
        Index(
            "uq_movimientos_stock_riego_fertilizante",
            "riego_fertilizante_id",
            unique=True,
            postgresql_where=text("riego_fertilizante_id IS NOT NULL"),
            sqlite_where=text("riego_fertilizante_id IS NOT NULL"),
        ),
        Index(
            "uq_movimientos_stock_idempotency_key",
            "idempotency_key",
            unique=True,
            postgresql_where=text("idempotency_key IS NOT NULL"),
            sqlite_where=text("idempotency_key IS NOT NULL"),
        ),
    )

    insumo: Mapped[Insumo] = relationship("Insumo", back_populates="movimientos")
    registro_fitosanitario: Mapped[RegistroFitosanitario | None] = relationship(
        "RegistroFitosanitario", back_populates="movimiento_stock"
    )
    # selectin: the response schema reads these in async code, where lazy loads fail.
    created_by_user: Mapped[User] = relationship("User", lazy="selectin")
    maquina: Mapped[Maquina | None] = relationship("Maquina", lazy="selectin")

    @property
    def maquina_nombre(self) -> str | None:
        if self.maquina is None:
            return None
        return etiqueta_maquina(self.maquina)

    @property
    def created_by_username(self) -> str | None:
        return self.created_by_user.username if self.created_by_user else None


def etiqueta_maquina(maquina: Maquina) -> str:
    """Human label, e.g. "Tractor John Deere 5075"."""
    return f"{maquina.tipo.value.capitalize()} {maquina.marca} {maquina.modelo}".strip()
