"""Fertirriego: several fertilizers per goteo riego, added mid-riego, from insumos
tipo riego, each with its own start/end, debiting stock.
Run with: pytest
"""
from __future__ import annotations

from sqlalchemy import select

from app.models.insumo import Insumo, MovimientoStock, TipoInsumo, UnidadInsumo
from app.models.user import UserRole


async def _auth(client, create_user, role: UserRole = UserRole.encargado) -> dict:
    await create_user(email=f"{role.value}@test.com", password="Password123!", role=role)
    resp = await client.post(
        "/auth/login",
        data={"username": f"{role.value}@test.com", "password": "Password123!"},
    )
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


async def _goteo_en_curso(client, headers, parcela_id: str, valvula: str = "21", **extra) -> dict:
    resp = await client.post(
        "/produccion/riego/iniciar",
        json={
            "parcela_id": parcela_id,
            "cabezal": "1",
            "valvula": valvula,
            "tipo": "goteo",
            "responsable": "Juan Perez",
            **extra,
        },
        headers=headers,
    )
    assert resp.status_code == 201, resp.text
    return resp.json()


async def _stock(session_factory, insumo_id: str) -> float:
    async with session_factory() as session:
        insumo = await session.get(Insumo, insumo_id)
        return float(insumo.stock_actual)


async def _movimientos(session_factory, insumo_id: str) -> list[MovimientoStock]:
    async with session_factory() as session:
        return list(
            (
                await session.execute(
                    select(MovimientoStock).where(MovimientoStock.insumo_id == insumo_id)
                )
            ).scalars().all()
        )


def _body(insumo_id: str, dosis="10", **extra) -> dict:
    return {"insumo_id": insumo_id, "dosis_lt_ha": dosis, **extra}


async def test_agregar_a_riego_en_curso(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.5)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    riego = await _goteo_en_curso(client, headers, parcela.id)

    resp = await client.post(
        f"/produccion/riego/{riego['id']}/fertilizantes", json=_body(insumo.id, "10"), headers=headers
    )

    assert resp.status_code == 201, resp.text
    data = resp.json()
    assert data["riego_id"] == riego["id"]
    assert data["insumo_nombre"] == "Urea"
    assert data["insumo_unidad"] == "lt"
    assert float(data["dosis_lt_ha"]) == 10
    assert float(data["superficie_ha"]) == 1.5
    assert float(data["cantidad"]) == 15
    assert data["fin"] is None
    assert data["created_by_username"] == "encargado@test.com"
    assert await _stock(session_factory, insumo.id) == 85.0

    listado = await client.get(f"/produccion/riego/{riego['id']}/fertilizantes", headers=headers)
    assert [f["id"] for f in listado.json()] == [data["id"]]
    en_curso = await client.get("/produccion/riego/en-curso", headers=headers)
    assert [f["id"] for f in en_curso.json()[0]["fertilizantes"]] == [data["id"]]
    # GET /riego/{id} only serves finished riegos (its response requires `fin`).
    await client.post(f"/produccion/riego/{riego['id']}/terminar", json={}, headers=headers)
    detalle = await client.get(f"/produccion/riego/{riego['id']}", headers=headers)
    assert detalle.json()["fertilizantes"][0]["insumo_id"] == insumo.id
    assert detalle.json()["fertilizantes"][0]["fin"] is not None
    historial = await client.get("/produccion/riego/", headers=headers)
    assert historial.json()[0]["fertilizantes"][0]["id"] == data["id"]


async def test_dos_fertilizantes_en_el_mismo_riego(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=2.0)
    a = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    b = await create_insumo(
        nombre="Sulfato", tipo=TipoInsumo.riego, unidad=UnidadInsumo.kg, stock_actual=50.0
    )
    riego = await _goteo_en_curso(client, headers, parcela.id)

    r1 = await client.post(f"/produccion/riego/{riego['id']}/fertilizantes", json=_body(a.id, "5"), headers=headers)
    r2 = await client.post(f"/produccion/riego/{riego['id']}/fertilizantes", json=_body(b.id, "3"), headers=headers)

    assert r1.status_code == r2.status_code == 201
    assert r2.json()["insumo_unidad"] == "kg"
    assert float(r2.json()["cantidad"]) == 6
    assert await _stock(session_factory, a.id) == 90.0
    assert await _stock(session_factory, b.id) == 44.0
    en_curso = await client.get("/produccion/riego/en-curso", headers=headers)
    assert len(en_curso.json()[0]["fertilizantes"]) == 2


async def test_mismo_insumo_abierto_409_y_se_puede_repetir_tras_terminar(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"

    primero = await client.post(url, json=_body(insumo.id, "10"), headers=headers)
    duplicado = await client.post(url, json=_body(insumo.id, "10"), headers=headers)
    assert duplicado.status_code == 409
    assert await _stock(session_factory, insumo.id) == 90.0

    terminar = await client.post(f"{url}/{primero.json()['id']}/terminar", headers=headers)
    assert terminar.status_code == 200
    assert terminar.json()["fin"] is not None
    otra_vez = await client.post(f"{url}/{primero.json()['id']}/terminar", headers=headers)
    assert otra_vez.status_code == 409

    segundo = await client.post(url, json=_body(insumo.id, "10"), headers=headers)
    assert segundo.status_code == 201
    assert await _stock(session_factory, insumo.id) == 80.0


async def test_manto_y_riego_terminado_422(
    client, create_user, create_parcela, create_valvula, create_insumo
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela(superficie_ha=2.0)
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)

    manto = await client.post(
        "/produccion/riego/iniciar",
        json={"parcela_id": parcela.id, "tipo": "manto", "responsable": "Juan"},
        headers=headers,
    )
    r_manto = await client.post(
        f"/produccion/riego/{manto.json()['id']}/fertilizantes", json=_body(insumo.id), headers=headers
    )
    assert r_manto.status_code == 422
    assert "manto" in r_manto.json()["detail"]

    goteo = await _goteo_en_curso(client, headers, parcela.id)
    await client.post(f"/produccion/riego/{goteo['id']}/terminar", json={}, headers=headers)
    r_fin = await client.post(
        f"/produccion/riego/{goteo['id']}/fertilizantes", json=_body(insumo.id), headers=headers
    )
    assert r_fin.status_code == 422
    assert "terminó" in r_fin.json()["detail"]


async def test_valvula_sin_superficie_422(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=None)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    sin_catalogo = await _goteo_en_curso(client, headers, parcela.id, valvula="99")

    for r in (riego, sin_catalogo):
        resp = await client.post(
            f"/produccion/riego/{r['id']}/fertilizantes", json=_body(insumo.id), headers=headers
        )
        assert resp.status_code == 422
        assert resp.json()["detail"] == "La válvula no tiene superficie cargada"
    assert await _stock(session_factory, insumo.id) == 100.0


async def test_insumo_invalido_y_dosis_422(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    fito = await create_insumo(nombre="Cobre", tipo=TipoInsumo.fitosanitario, stock_actual=100.0)
    riego_insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"

    no_riego = await client.post(url, json=_body(fito.id), headers=headers)
    inexistente = await client.post(url, json=_body("no-existe"), headers=headers)
    cero = await client.post(url, json=_body(riego_insumo.id, "0"), headers=headers)
    negativa = await client.post(url, json=_body(riego_insumo.id, "-2"), headers=headers)

    assert no_riego.status_code == 422
    assert no_riego.json()["detail"] == "El insumo debe ser de tipo riego."
    assert inexistente.status_code == 422
    assert cero.status_code == 422
    assert negativa.status_code == 422
    assert await _stock(session_factory, fito.id) == 100.0
    assert await _stock(session_factory, riego_insumo.id) == 100.0


async def test_insumo_inactivo_422(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    async with session_factory() as session:
        (await session.get(Insumo, insumo.id)).is_active = False
        await session.commit()
    riego = await _goteo_en_curso(client, headers, parcela.id)

    resp = await client.post(
        f"/produccion/riego/{riego['id']}/fertilizantes", json=_body(insumo.id), headers=headers
    )

    assert resp.status_code == 422


async def test_delete_fertilizante_revierte_stock(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user, UserRole.gerencial)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=2.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"
    fert = (await client.post(url, json=_body(insumo.id, "10"), headers=headers)).json()
    assert await _stock(session_factory, insumo.id) == 80.0
    assert len(await _movimientos(session_factory, insumo.id)) == 1

    resp = await client.delete(f"{url}/{fert['id']}", headers=headers)

    assert resp.status_code == 204
    assert await _stock(session_factory, insumo.id) == 100.0
    assert await _movimientos(session_factory, insumo.id) == []
    assert (await client.get(url, headers=headers)).json() == []
    assert (await client.delete(f"{url}/{fert['id']}", headers=headers)).status_code == 404


async def test_delete_fertilizante_requiere_gerencial(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    gerencial = await _auth(client, create_user, UserRole.gerencial)
    encargado = await _auth(client, create_user, UserRole.encargado)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    riego = await _goteo_en_curso(client, gerencial, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"
    fert = (await client.post(url, json=_body(insumo.id, "10"), headers=encargado)).json()

    resp = await client.delete(f"{url}/{fert['id']}", headers=encargado)

    assert resp.status_code == 403
    assert await _stock(session_factory, insumo.id) == 90.0


async def test_delete_riego_revierte_todo_el_stock(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user, UserRole.gerencial)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=2.0)
    a = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    b = await create_insumo(nombre="Sulfato", tipo=TipoInsumo.riego, stock_actual=40.0)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"
    await client.post(url, json=_body(a.id, "10"), headers=headers)
    await client.post(url, json=_body(b.id, "5"), headers=headers)

    resp = await client.delete(f"/produccion/riego/{riego['id']}", headers=headers)

    assert resp.status_code == 204
    assert await _stock(session_factory, a.id) == 100.0
    assert await _stock(session_factory, b.id) == 40.0
    assert await _movimientos(session_factory, a.id) == []
    assert await _movimientos(session_factory, b.id) == []


async def test_terminar_riego_cierra_fertilizantes_abiertos(
    client, create_user, create_parcela, create_valvula, create_insumo
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    a = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    b = await create_insumo(nombre="Sulfato", tipo=TipoInsumo.riego)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"
    primero = (await client.post(url, json=_body(a.id), headers=headers)).json()
    await client.post(url, json=_body(b.id), headers=headers)
    cerrado = (await client.post(f"{url}/{primero['id']}/terminar", headers=headers)).json()

    resp = await client.post(f"/produccion/riego/{riego['id']}/terminar", json={}, headers=headers)

    assert resp.status_code == 200
    ferts = {f["insumo_id"]: f for f in resp.json()["fertilizantes"]}
    assert all(f["fin"] is not None for f in ferts.values())
    assert ferts[b.id]["fin"].startswith(resp.json()["fin"][:19])
    # The one already ended keeps its own end.
    assert ferts[a.id]["fin"] == cerrado["fin"]


async def test_idempotent_replay_y_reuso_de_clave(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    a = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    b = await create_insumo(nombre="Sulfato", tipo=TipoInsumo.riego, stock_actual=100.0)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"
    body = _body(a.id, "10", idempotency_key="key-1")

    primera = await client.post(url, json=body, headers=headers)
    replay = await client.post(url, json=body, headers=headers)
    otro_contenido = await client.post(url, json=_body(b.id, "10", idempotency_key="key-1"), headers=headers)
    otra_dosis = await client.post(url, json=_body(a.id, "99", idempotency_key="key-1"), headers=headers)

    assert primera.status_code == 201
    assert replay.status_code == 200
    assert replay.json()["id"] == primera.json()["id"]
    assert otro_contenido.status_code == 409
    assert otra_dosis.status_code == 409
    assert await _stock(session_factory, a.id) == 90.0
    assert await _stock(session_factory, b.id) == 100.0
    assert len((await client.get(url, headers=headers)).json()) == 1


async def test_replay_gana_aunque_el_riego_ya_termino(
    client, create_user, create_parcela, create_valvula, create_insumo
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"
    body = _body(insumo.id, idempotency_key="key-2")
    primera = await client.post(url, json=body, headers=headers)
    await client.post(f"/produccion/riego/{riego['id']}/terminar", json={}, headers=headers)

    replay = await client.post(url, json=body, headers=headers)

    assert replay.status_code == 200
    assert replay.json()["id"] == primera.json()["id"]


async def test_regador_puede_agregar_y_terminar(
    client, create_user, create_parcela, create_valvula, create_insumo
):
    headers = await _auth(client, create_user, UserRole.regador)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"

    agregado = await client.post(url, json=_body(insumo.id), headers=headers)
    terminado = await client.post(f"{url}/{agregado.json()['id']}/terminar", headers=headers)

    assert agregado.status_code == 201
    assert terminado.status_code == 200
    assert terminado.json()["fin"] is not None


async def test_iniciar_con_fertilizantes_y_solo_goteo(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela(superficie_ha=3.0)
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    await create_valvula(parcela.id, nombre="22", superficie_ha=0.5, orden=2)
    a = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    b = await create_insumo(nombre="Sulfato", tipo=TipoInsumo.riego, stock_actual=100.0)

    riego = await _goteo_en_curso(
        client,
        headers,
        parcela.id,
        valvula="21,22",
        fertilizantes=[
            {"insumo_id": a.id, "dosis_lt_ha": "10"},
            {"insumo_id": b.id, "dosis_lt_ha": "4"},
        ],
    )

    assert len(riego["fertilizantes"]) == 2
    por_insumo = {f["insumo_id"]: f for f in riego["fertilizantes"]}
    assert float(por_insumo[a.id]["superficie_ha"]) == 1.5  # sum of the riego's valvulas
    assert float(por_insumo[a.id]["cantidad"]) == 15
    assert por_insumo[a.id]["inicio"] == riego["inicio"]
    assert await _stock(session_factory, a.id) == 85.0
    assert await _stock(session_factory, b.id) == 94.0

    manto = await client.post(
        "/produccion/riego/iniciar",
        json={
            "parcela_id": parcela.id,
            "tipo": "manto",
            "responsable": "Juan",
            "fertilizantes": [{"insumo_id": a.id, "dosis_lt_ha": "10"}],
        },
        headers=headers,
    )
    assert manto.status_code == 422
    assert await _stock(session_factory, a.id) == 85.0


async def test_iniciar_con_insumo_invalido_no_deja_riego_ni_stock(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    fito = await create_insumo(nombre="Cobre", tipo=TipoInsumo.fitosanitario, stock_actual=100.0)

    resp = await client.post(
        "/produccion/riego/iniciar",
        json={
            "parcela_id": parcela.id,
            "cabezal": "1",
            "valvula": "21",
            "responsable": "Juan",
            "fertilizantes": [{"insumo_id": fito.id, "dosis_lt_ha": "10"}],
        },
        headers=headers,
    )

    assert resp.status_code == 422
    assert (await client.get("/produccion/riego/en-curso", headers=headers)).json() == []
    assert await _stock(session_factory, fito.id) == 100.0


async def test_iniciar_legacy_fertilizante_libre_sigue_funcionando(
    client, create_user, create_parcela
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()

    riego = await _goteo_en_curso(
        client, headers, parcela.id, fertilizante_nombre="Urea", fertilizante_dosis_lt_ha=5
    )

    assert riego["fertilizante_nombre"] == "Urea"
    assert riego["fertilizantes"] == []


async def test_put_a_manto_con_fertilizantes_422(
    client, create_user, create_parcela, create_valvula, create_insumo
):
    headers = await _auth(client, create_user, UserRole.gerencial)
    parcela = await create_parcela(superficie_ha=2.0)
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    await client.post(
        f"/produccion/riego/{riego['id']}/fertilizantes", json=_body(insumo.id), headers=headers
    )

    resp = await client.put(
        f"/produccion/riego/{riego['id']}", json={"tipo": "manto"}, headers=headers
    )

    assert resp.status_code == 422


async def test_listar_insumos_regador_puede_listar_riego(client, create_user, create_insumo):
    await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    await create_insumo(nombre="Cobre", tipo=TipoInsumo.fitosanitario)
    regador = await _auth(client, create_user, UserRole.regador)

    ok = await client.get("/insumos/?tipo=riego", headers=regador)
    # Regador keeps the catalogue access it always had (old builds depend on it).
    sin_tipo = await client.get("/insumos/", headers=regador)

    assert ok.status_code == 200
    assert [i["nombre"] for i in ok.json()] == ["Urea"]
    assert sin_tipo.status_code == 200


async def test_listar_insumos_obrero_403_y_encargado_libre(client, create_user, create_insumo):
    await create_insumo(nombre="Cobre", tipo=TipoInsumo.fitosanitario)
    obrero = await _auth(client, create_user, UserRole.obrero)
    encargado = await _auth(client, create_user, UserRole.encargado)

    assert (await client.get("/insumos/?tipo=riego", headers=obrero)).status_code == 403
    assert (await client.get("/insumos/", headers=encargado)).status_code == 200


async def test_dosis_fuera_de_rango_y_overflow_son_422(
    client, create_user, create_parcela, create_valvula, create_insumo, session_factory
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=5000.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego, stock_actual=100.0)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    url = f"/produccion/riego/{riego['id']}/fertilizantes"

    enorme = await client.post(url, json=_body(insumo.id, "100001"), headers=headers)
    decimales = await client.post(url, json=_body(insumo.id, "1.2345"), headers=headers)
    # 99999 x 5000 ha = 4.9e8 >= 10^8: cantidad would overflow Numeric(10, 2).
    overflow = await client.post(url, json=_body(insumo.id, "99999"), headers=headers)
    en_iniciar = await client.post(
        "/produccion/riego/iniciar",
        json={
            "parcela_id": parcela.id, "cabezal": "1", "valvula": "21", "responsable": "J",
            "fertilizantes": [{"insumo_id": insumo.id, "dosis_lt_ha": "99999"}],
        },
        headers=headers,
    )

    assert enorme.status_code == decimales.status_code == overflow.status_code == 422
    assert en_iniciar.status_code == 422
    assert await _stock(session_factory, insumo.id) == 100.0


async def test_fin_nunca_antes_de_inicio_con_terminar_atrasado(
    client, create_user, create_parcela, create_valvula, create_insumo
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    fert = (
        await client.post(
            f"/produccion/riego/{riego['id']}/fertilizantes", json=_body(insumo.id), headers=headers
        )
    ).json()

    resp = await client.post(
        f"/produccion/riego/{riego['id']}/terminar",
        json={"fin": "2020-01-01T00:00:00+00:00"},
        headers=headers,
    )

    assert resp.status_code == 200
    cerrado = resp.json()["fertilizantes"][0]
    assert cerrado["fin"][:19] == fert["inicio"][:19]


async def test_put_valvula_o_cabezal_con_fertilizantes_422(
    client, create_user, create_parcela, create_valvula, create_insumo
):
    headers = await _auth(client, create_user, UserRole.gerencial)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.0)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    riego = await _goteo_en_curso(client, headers, parcela.id)
    await client.post(
        f"/produccion/riego/{riego['id']}/fertilizantes", json=_body(insumo.id), headers=headers
    )
    url = f"/produccion/riego/{riego['id']}"

    r_valvula = await client.put(url, json={"valvula": "21,22"}, headers=headers)
    r_cabezal = await client.put(url, json={"cabezal": "2"}, headers=headers)
    # PUT responses need a finished riego (pre-existing); other edits stay allowed.
    await client.post(f"{url}/terminar", json={}, headers=headers)
    r_ok = await client.put(url, json={"responsable": "Otro"}, headers=headers)

    assert r_valvula.status_code == r_cabezal.status_code == 422
    assert "fertilizantes" in r_valvula.json()["detail"]
    assert r_ok.status_code == 200


async def test_valvulas_repetidas_no_duplican_superficie(
    client, create_user, create_parcela, create_valvula, create_insumo
):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    await create_valvula(parcela.id, nombre="21", superficie_ha=1.5)
    insumo = await create_insumo(nombre="Urea", tipo=TipoInsumo.riego)
    riego = await _goteo_en_curso(client, headers, parcela.id, valvula="21,21")

    resp = await client.post(
        f"/produccion/riego/{riego['id']}/fertilizantes", json=_body(insumo.id), headers=headers
    )

    assert float(resp.json()["superficie_ha"]) == 1.5
