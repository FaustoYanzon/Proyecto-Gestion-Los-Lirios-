"""Insumos that require a machine: egreso must name an active registered machine."""
from __future__ import annotations

from app.models.finanzas import Finca
from app.models.insumo import Insumo, TipoInsumo, UnidadInsumo
from app.models.maquinaria import Maquina, TipoMaquina
from app.models.user import UserRole


async def _auth(client, create_user, role: UserRole = UserRole.encargado):
    await create_user(email="encargado@test.com", password="Password123!", role=role)
    resp = await client.post(
        "/auth/login",
        data={"username": "encargado@test.com", "password": "Password123!"},
    )
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


async def _maquina(db_session, is_active: bool = True) -> Maquina:
    maquina = Maquina(
        tipo=TipoMaquina.tractor,
        marca="John Deere",
        modelo="5075",
        finca=Finca.los_mimbres,
        is_active=is_active,
    )
    db_session.add(maquina)
    await db_session.commit()
    await db_session.refresh(maquina)
    return maquina


async def _insumo(db_session, requiere: bool, nombre: str = "Aceite motor") -> Insumo:
    insumo = Insumo(
        nombre=nombre,
        unidad=UnidadInsumo.lt,
        stock_actual=100,
        tipo=TipoInsumo.vario,
        requiere_maquina=requiere,
    )
    db_session.add(insumo)
    await db_session.commit()
    await db_session.refresh(insumo)
    return insumo


def _egreso(**extra):
    body = {"tipo": "egreso", "cantidad": "10", "fecha": "2026-11-18"}
    body.update(extra)
    return body


async def test_requiere_maquina_sin_maquina_422(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, True)

    resp = await client.post(
        f"/insumos/{insumo.id}/movimientos", json=_egreso(destino="Algo"), headers=headers
    )

    assert resp.status_code == 422
    assert "máquina" in resp.json()["detail"]


async def test_maquina_inexistente_o_inactiva_422(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, True)
    inactiva = await _maquina(db_session, is_active=False)

    r1 = await client.post(
        f"/insumos/{insumo.id}/movimientos", json=_egreso(maquina_id="no-existe"), headers=headers
    )
    r2 = await client.post(
        f"/insumos/{insumo.id}/movimientos", json=_egreso(maquina_id=inactiva.id), headers=headers
    )

    assert r1.status_code == 422
    assert r2.status_code == 422
    got = await client.get(f"/insumos/{insumo.id}", headers=headers)
    assert float(got.json()["stock_actual"]) == 100.0


async def test_destino_se_completa_con_la_maquina(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, True)
    maquina = await _maquina(db_session)

    resp = await client.post(
        f"/insumos/{insumo.id}/movimientos", json=_egreso(maquina_id=maquina.id), headers=headers
    )

    assert resp.status_code == 201
    body = resp.json()
    assert body["maquina_id"] == maquina.id
    assert body["maquina_nombre"] == "Tractor John Deere 5075"
    assert body["destino"] == "Tractor John Deere 5075"
    assert body["created_by_username"]


async def test_destino_explicito_se_respeta(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, True)
    maquina = await _maquina(db_session)

    resp = await client.post(
        f"/insumos/{insumo.id}/movimientos",
        json=_egreso(maquina_id=maquina.id, destino="Los Mimbres"),
        headers=headers,
    )

    assert resp.status_code == 201
    assert resp.json()["destino"] == "Los Mimbres"


async def test_replay_idempotente_con_maquina(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, True)
    maquina = await _maquina(db_session)
    otra = await _maquina(db_session)
    body = _egreso(maquina_id=maquina.id, idempotency_key="key-maq-1")

    first = await client.post(f"/insumos/{insumo.id}/movimientos", json=body, headers=headers)
    second = await client.post(f"/insumos/{insumo.id}/movimientos", json=body, headers=headers)
    distinta = await client.post(
        f"/insumos/{insumo.id}/movimientos",
        json=_egreso(maquina_id=otra.id, idempotency_key="key-maq-1"),
        headers=headers,
    )

    assert first.status_code == 201
    assert second.status_code == 200
    assert second.json()["id"] == first.json()["id"]
    assert second.json()["maquina_nombre"] == "Tractor John Deere 5075"
    assert distinta.status_code == 409
    got = await client.get(f"/insumos/{insumo.id}", headers=headers)
    assert float(got.json()["stock_actual"]) == 90.0


async def test_update_requiere_maquina(client, create_user, create_insumo):
    headers = await _auth(client, create_user)
    insumo = await create_insumo(nombre="Gasoil", tipo=TipoInsumo.vario)

    assert (await client.get(f"/insumos/{insumo.id}", headers=headers)).json()["requiere_maquina"] is False
    resp = await client.put(
        f"/insumos/{insumo.id}", json={"requiere_maquina": True}, headers=headers
    )
    assert resp.status_code == 200
    assert resp.json()["requiere_maquina"] is True
    assert resp.json()["nombre"] == "Gasoil"

    resp = await client.put(f"/insumos/{insumo.id}", json={"requiere_maquina": None}, headers=headers)
    assert resp.json()["requiere_maquina"] is True


async def test_create_insumo_con_requiere_maquina(client, create_user, db_session):
    headers = await _auth(client, create_user)

    resp = await client.post(
        "/insumos/",
        json={"nombre": "Nafta", "unidad": "lt", "tipo": "vario", "requiere_maquina": True},
        headers=headers,
    )

    assert resp.status_code == 201
    assert resp.json()["requiere_maquina"] is True


async def test_insumo_sin_requisito_no_cambia_y_rechaza_maquina(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, False, nombre="Grasa")
    maquina = await _maquina(db_session)

    ok = await client.post(
        f"/insumos/{insumo.id}/movimientos", json=_egreso(destino="Parcela 3"), headers=headers
    )
    con_maquina = await client.post(
        f"/insumos/{insumo.id}/movimientos",
        json=_egreso(destino="x", maquina_id=maquina.id),
        headers=headers,
    )

    assert ok.status_code == 201
    assert ok.json()["destino"] == "Parcela 3"
    assert ok.json()["maquina_id"] is None
    assert ok.json()["maquina_nombre"] is None
    assert con_maquina.status_code == 422


async def test_ingreso_con_maquina_422(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, True)
    maquina = await _maquina(db_session)

    resp = await client.post(
        f"/insumos/{insumo.id}/movimientos",
        json={"tipo": "ingreso", "cantidad": "5", "fecha": "2026-11-18", "maquina_id": maquina.id},
        headers=headers,
    )

    assert resp.status_code == 422


async def test_listado_global_de_movimientos(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, True)
    maquina = await _maquina(db_session)
    await client.post(
        f"/insumos/{insumo.id}/movimientos", json=_egreso(maquina_id=maquina.id), headers=headers
    )
    await client.post(
        f"/insumos/{insumo.id}/movimientos",
        json={"tipo": "ingreso", "cantidad": "5", "fecha": "2026-11-01"},
        headers=headers,
    )

    todos = await client.get("/insumos/movimientos", headers=headers)
    egresos = await client.get(
        "/insumos/movimientos",
        params={"tipo": "egreso", "desde": "2026-11-10", "insumo_id": insumo.id, "limit": 10},
        headers=headers,
    )

    assert todos.status_code == 200
    assert todos.json()["total"] == 2
    assert todos.json()["items"][0]["tipo"] == "egreso"  # newest first
    assert egresos.json()["total"] == 1
    item = egresos.json()["items"][0]
    assert item["maquina_nombre"] == "Tractor John Deere 5075"
    assert item["insumo_nombre"] == "Aceite motor"
    assert item["created_by_username"]


async def test_replay_tras_desactivar_maquina_devuelve_original(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, True)
    maquina = await _maquina(db_session)
    body = _egreso(maquina_id=maquina.id, idempotency_key="key-maq-2")
    first = await client.post(f"/insumos/{insumo.id}/movimientos", json=body, headers=headers)

    maquina.is_active = False
    await db_session.commit()
    second = await client.post(f"/insumos/{insumo.id}/movimientos", json=body, headers=headers)

    assert first.status_code == 201
    assert second.status_code == 200
    assert second.json()["id"] == first.json()["id"]
    got = await client.get(f"/insumos/{insumo.id}", headers=headers)
    assert float(got.json()["stock_actual"]) == 90.0


async def test_replay_tras_cambiar_requiere_maquina_sigue_200(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, False)
    body = _egreso(destino="Parcela 3", idempotency_key="key-toggle")
    first = await client.post(f"/insumos/{insumo.id}/movimientos", json=body, headers=headers)

    await client.put(f"/insumos/{insumo.id}", json={"requiere_maquina": True}, headers=headers)
    second = await client.post(f"/insumos/{insumo.id}/movimientos", json=body, headers=headers)

    assert second.status_code == 200
    assert second.json()["id"] == first.json()["id"]


async def test_misma_clave_con_otro_contenido_409(client, create_user, db_session):
    headers = await _auth(client, create_user)
    insumo = await _insumo(db_session, False)
    base = _egreso(destino="Parcela 3", idempotency_key="key-contenido")
    first = await client.post(f"/insumos/{insumo.id}/movimientos", json=base, headers=headers)

    otra_cantidad = await client.post(
        f"/insumos/{insumo.id}/movimientos", json={**base, "cantidad": "11"}, headers=headers
    )
    otra_fecha = await client.post(
        f"/insumos/{insumo.id}/movimientos", json={**base, "fecha": "2026-11-19"}, headers=headers
    )
    otro_destino = await client.post(
        f"/insumos/{insumo.id}/movimientos", json={**base, "destino": "Parcela 4"}, headers=headers
    )
    misma_cantidad = await client.post(
        f"/insumos/{insumo.id}/movimientos", json={**base, "cantidad": "10.00"}, headers=headers
    )

    assert first.status_code == 201
    assert otra_cantidad.status_code == 409
    assert otra_fecha.status_code == 409
    assert otro_destino.status_code == 409
    assert misma_cantidad.status_code == 200
    got = await client.get(f"/insumos/{insumo.id}", headers=headers)
    assert float(got.json()["stock_actual"]) == 90.0
