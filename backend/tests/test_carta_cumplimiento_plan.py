"""Plan compliance section of the INTERNAL carta PDF (never in the public one)."""
from __future__ import annotations

from datetime import date
from decimal import Decimal
from io import BytesIO

from pypdf import PdfReader

from app.models.parcela import VariedadUva
from app.models.user import UserRole
from app.services.plan_avance import AvanceClave, EstadoAvance
from app.services.plan_cumplimiento_carta import resumir_cumplimiento
from tests.helpers_plan import auth, crear_plan
from tests.test_trazabilidad_enlaces import DESDE, HASTA, _crear_enlace, _login
from tests.test_plan_avance import _registro

TITULO = "Cumplimiento del plan fitosanitario"


def _texto(pdf: bytes) -> str:
    return "".join(p.extract_text() for p in PdfReader(BytesIO(pdf)).pages)


def _clave(mes: int, insumo: str, plan: str | None, aplicado: str) -> AvanceClave:
    return AvanceClave(
        VariedadUva.flame, mes, insumo, insumo, "lt", None if plan is None else Decimal(plan),
        Decimal(aplicado), None, EstadoAvance.ok, Decimal("1"),
    )


def test_resumen_plan_corta_en_el_mes_actual_y_clasifica():
    items = [
        _clave(5, "ok", "2", "2"), _clave(11, "ok", "2", "0"),  # Nov is not due in Oct
        _clave(5, "bajo", "2", "1"), _clave(5, "sin", "2", "0"), _clave(5, "mas", "2", "3"),
        _clave(5, "libre", None, "1"), _clave(12, "venir", "2", "0"),
    ]
    r = resumir_cumplimiento(items, 2026, date(2026, 10, 10))
    estados = {f.producto: f.estado for f in r.filas}
    assert estados == {
        "ok": "ok", "bajo": "bajo", "sin": "sin_aplicar", "mas": "exceso",
        "libre": "no_planificado", "venir": "por_venir",
    }
    assert (r.en_plan, r.planificados) == (1, 4)
    # Past campaign counts all 12 months; future counts none.
    assert next(f for f in resumir_cumplimiento(items, 2026, date(2027, 7, 1)).filas if f.producto == "ok").estado == "bajo"
    assert all(f.estado != "ok" for f in resumir_cumplimiento(items, 2026, date(2026, 1, 1)).filas)


async def test_carta_interna_tiene_seccion_y_publica_no(
    client, db_session, create_user, create_parcela, create_insumo,
):
    headers, user_id = await auth(client, create_user)
    parcela = await create_parcela(nombre="Parral 9", variedad=VariedadUva.flame, superficie_ha=2.0)
    insumo = await create_insumo(nombre="Mancozeb Plan")
    await crear_plan(client, headers, insumo.id, ["flame"], dosis_por_ha=2.0, mes=5)
    await _registro(db_session, user_id, parcela.id, insumo.id, date(2026, 5, 20), 2.0)

    resp = await client.get(
        f"/trazabilidad/parcela/{parcela.id}/carta-pdf",
        params={"desde": DESDE, "hasta": HASTA}, headers=headers,
    )
    assert resp.status_code == 200
    texto = _texto(resp.content)
    assert TITULO in texto
    assert "Campaña 2026/2027" in texto
    assert "Mancozeb Plan" in texto
    assert "En plan" in texto
    assert "productos en plan a la fecha" in texto

    enlace = await _crear_enlace(client, headers, parcela.id)
    pub = await client.get(f"/trazabilidad/publica/{enlace['token']}/pdf")
    assert pub.status_code == 200
    texto_pub = _texto(pub.content)
    assert TITULO not in texto_pub
    assert "En plan" not in texto_pub
    assert "plan" not in pub_json_keys(await client.get(f"/trazabilidad/publica/{enlace['token']}"))


def pub_json_keys(resp) -> set[str]:
    assert resp.status_code == 200
    return {k for k in resp.json() if "plan" in k}


async def test_carta_parcela_sin_plan_no_se_rompe(client, create_user, create_parcela):
    parcela = await create_parcela(variedad=VariedadUva.flame)
    headers = await _login(client, create_user, email="admin@test.com", role=UserRole.super_admin)
    resp = await client.get(
        f"/trazabilidad/parcela/{parcela.id}/carta-pdf",
        params={"desde": DESDE, "hasta": HASTA}, headers=headers,
    )
    assert resp.status_code == 200
    assert "Sin plan fitosanitario cargado para esta campaña" in _texto(resp.content)


async def test_carta_parcela_sin_variedad_omite_seccion(client, create_user, create_parcela):
    parcela = await create_parcela()
    headers = await _login(client, create_user, email="admin@test.com", role=UserRole.super_admin)
    resp = await client.get(
        f"/trazabilidad/parcela/{parcela.id}/carta-pdf",
        params={"desde": DESDE, "hasta": HASTA}, headers=headers,
    )
    assert resp.status_code == 200
    assert TITULO not in _texto(resp.content)
