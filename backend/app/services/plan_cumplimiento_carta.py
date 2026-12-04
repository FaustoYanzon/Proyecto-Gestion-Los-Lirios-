"""Phytosanitary plan compliance per product for the INTERNAL carta PDF.

Mirrors frontend/components/trazabilidad/CumplimientoPlan.tsx: plan vs applied
dose per product for the parcela's variety over one campaign (May -> April).
The monthly numbers come from `calcular_avance` (single source of truth); this
module only rolls them up per product and classifies the state.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.lotes_pasa import temporada_de
from app.models.parcela import Parcela
from app.services.plan_avance import AvanceClave, calcular_avance, orden_campania

logger = logging.getLogger(__name__)

TOLERANCIA_PCT = Decimal("5")
_ZERO = Decimal("0")
_CIEN = Decimal("100")

# Problems first, then surplus / unplanned, then on-plan, then not-yet-due.
_PRIORIDAD = {"sin_aplicar": 0, "bajo": 0, "exceso": 1, "no_planificado": 1, "ok": 2, "por_venir": 3}


@dataclass(frozen=True)
class FilaCumplimiento:
    producto: str
    unidad: str | None
    plan: Decimal | None
    aplicado: Decimal
    pct: Decimal | None
    estado: str  # sin_aplicar | bajo | ok | exceso | no_planificado | por_venir
    planificado: bool


@dataclass(frozen=True)
class CumplimientoPlan:
    temporada: int
    filas: list[FilaCumplimiento]
    planificados: int
    en_plan: int
    corte_mes_actual: bool  # True when the campaign is the current one (plan cut at current month)
    estado_campania: str  # "actual" | "pasada" | "futura"


def _corte(temporada: int, hoy: date) -> int:
    """Last campaign-order index (May=0) whose plan already counts."""
    actual = temporada_de(hoy)
    if temporada < actual:
        return 11
    if temporada == actual:
        return orden_campania(hoy.month)
    return -1


def _estado(plan: Decimal, aplicado: Decimal, has_plan: bool) -> tuple[Decimal | None, str]:
    if not has_plan:
        return None, "no_planificado"
    if plan <= 0:
        return None, "exceso" if aplicado > 0 else "por_venir"
    pct = aplicado / plan * _CIEN
    if aplicado <= 0:
        return pct, "sin_aplicar"
    if pct < _CIEN - TOLERANCIA_PCT:
        return pct, "bajo"
    if pct > _CIEN + TOLERANCIA_PCT:
        return pct, "exceso"
    return pct, "ok"


def resumir_cumplimiento(items: list[AvanceClave], temporada: int, hoy: date) -> CumplimientoPlan:
    """Roll the monthly avance rows up per product (empty `filas` = no plan)."""
    corte = _corte(temporada, hoy)
    acumulado: dict[str, dict] = {}
    for it in items:
        fila = acumulado.setdefault(
            it.insumo_id,
            {"nombre": it.insumo_nombre, "unidad": it.unidad, "plan": None, "aplicado": _ZERO, "planificado": False},
        )
        if it.dosis_plan is not None:
            fila["planificado"] = True
            # Only months already due count toward the plan total.
            if orden_campania(it.mes) <= corte:
                fila["plan"] = (fila["plan"] or _ZERO) + it.dosis_plan
        # Applied counts in full, including early applications of future months.
        fila["aplicado"] += it.dosis_aplicada_promedio

    filas: list[FilaCumplimiento] = []
    for a in acumulado.values():
        pct, estado = _estado(a["plan"] or _ZERO, a["aplicado"], a["planificado"])
        filas.append(FilaCumplimiento(
            producto=a["nombre"], unidad=a["unidad"], plan=a["plan"], aplicado=a["aplicado"],
            pct=pct, estado=estado, planificado=a["planificado"],
        ))
    filas.sort(key=lambda f: (_PRIORIDAD[f.estado], f.producto.lower()))

    actual = temporada_de(hoy)
    return CumplimientoPlan(
        temporada=temporada,
        filas=filas,
        planificados=sum(1 for f in filas if f.planificado and f.estado != "por_venir"),
        en_plan=sum(1 for f in filas if f.estado == "ok"),
        corte_mes_actual=temporada == actual,
        estado_campania="pasada" if temporada < actual else "actual" if temporada == actual else "futura",
    )


async def calcular_cumplimiento_carta(
    db: AsyncSession, parcela: Parcela, desde: date, hoy: date | None = None,
) -> CumplimientoPlan | None:
    """Plan compliance for the campaign containing `desde`. None = omit the
    section (parcela without variedad, or a calculation error that is logged so
    the PDF is still produced); empty `filas` = no plan loaded."""
    if parcela.variedad is None:
        return None
    temporada = temporada_de(desde)
    try:
        items = await calcular_avance(db, temporada, None, parcela.variedad, parcela.id)
        return resumir_cumplimiento(items, temporada, hoy or date.today())
    except (SQLAlchemyError, ArithmeticError, KeyError, ValueError, TypeError):
        logger.exception("No se pudo calcular el cumplimiento del plan para la carta (parcela %s)", parcela.id)
        return None
