"""GET/PUT /produccion/riego/{id} on a riego still in progress (fin NULL) must
answer 200, not 500 from response validation.
Run with: pytest tests/test_riego_en_curso_get.py
"""
from __future__ import annotations

from app.models.user import UserRole


async def _auth(client, create_user, role: UserRole = UserRole.gerencial) -> dict:
    await create_user(email=f"{role.value}@test.com", password="Password123!", role=role)
    resp = await client.post(
        "/auth/login",
        data={"username": f"{role.value}@test.com", "password": "Password123!"},
    )
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


async def _iniciar(client, headers, parcela_id: str) -> dict:
    resp = await client.post(
        "/produccion/riego/iniciar",
        json={
            "parcela_id": parcela_id,
            "cabezal": "1",
            "valvula": "21",
            "tipo": "goteo",
            "responsable": "Juan Perez",
        },
        headers=headers,
    )
    assert resp.status_code == 201, resp.text
    return resp.json()


async def test_get_riego_en_curso_devuelve_200_con_fin_null(client, create_user, create_parcela):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    riego = await _iniciar(client, headers, parcela.id)

    resp = await client.get(f"/produccion/riego/{riego['id']}", headers=headers)

    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["fin"] is None
    assert data["duracion_horas"] is None
    assert data["mm_aplicados"] is None
    assert data["litros_aplicados"] == 0.0
    assert data["n_valvulas"] == 1
    assert data["fertilizantes"] == []


async def test_put_riego_en_curso_sigue_en_curso(client, create_user, create_parcela):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    riego = await _iniciar(client, headers, parcela.id)

    resp = await client.put(
        f"/produccion/riego/{riego['id']}", json={"responsable": "Pedro Gomez"}, headers=headers
    )

    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["responsable"] == "Pedro Gomez"
    assert data["fin"] is None
    assert data["duracion_horas"] is None
    en_curso = await client.get("/produccion/riego/en-curso", headers=headers)
    assert [r["id"] for r in en_curso.json()] == [riego["id"]]


async def test_riego_terminado_conserva_respuesta_completa(client, create_user, create_parcela):
    headers = await _auth(client, create_user)
    parcela = await create_parcela()
    riego = await _iniciar(client, headers, parcela.id)
    term = await client.post(f"/produccion/riego/{riego['id']}/terminar", json={}, headers=headers)
    assert term.status_code == 200, term.text

    resp = await client.get(f"/produccion/riego/{riego['id']}", headers=headers)

    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["fin"] is not None
    assert isinstance(data["duracion_horas"], float)
    assert data["mm_aplicados"] is not None
    assert data["litros_aplicados"] >= 0
    assert data == term.json()

    # A finished riego cannot be reopened through PUT.
    reopen = await client.put(
        f"/produccion/riego/{riego['id']}", json={"fin": None}, headers=headers
    )
    assert reopen.status_code == 422
