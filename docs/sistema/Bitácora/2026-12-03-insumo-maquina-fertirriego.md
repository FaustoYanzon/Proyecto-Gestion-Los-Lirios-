# 2026-12-03 — Insumos con máquina y fertirriego múltiple

Hecho y desplegado el 2026-12-03. Código en `main` (HEAD `de0884d`). Decisiones en [[2026-12-03-insumo-maquina-y-fertirriego]] y actualización de [[2026-11-18-egreso-insumos-destino-libre]].

**Despliegue.**
- Railway aplicó las migraciones `feaa0516172f` y `1227b4fae5e1` al hacer push a `main`.
- Backup previo: `pg_backups/loslirios_prod_20261203_132849.dump` (no se lee el contenido).
- Web publicada en Vercel (deploy manual).
- OTA `production`: iOS grupo `584d451c`, Android grupo `5d6877fc`. Los fingerprints coinciden con el build Android 10 (`bc733f64`) y el build iOS 7 (`10cc6f4a`), así que el OTA llega a los binarios vigentes.

## 1. Insumos: casilla «requiere máquina»
- Nuevo campo `requiere_maquina` en el insumo. Si está marcado, el egreso exige `maquina_id` de una máquina activa: sin ese dato responde 422.
- Nueva columna `movimientos_stock.maquina_id`.
- Idempotencia reforzada en egresos: el replay con la misma clave se resuelve antes de validar el stock; el stock se bloquea por fila durante el movimiento; una clave reusada con otro contenido responde 409.
- `GET /insumos/movimientos` pagado, con filtros `insumo_id`, `tipo`, `insumo_tipo` (categoría), `maquina_id`, `desde` y `hasta`.
- Web: formulario tipo → insumo → máquina o destino; historial con filtro por categoría; historial por insumo. Sin filtro por máquina en la UI (pendiente).
- Mobile: tipo (Fito / Vario / Riego) → insumo → máquina o destino libre. Fitosanitario no se egresa a mano: el backend responde 422 y la app no lo ofrece.
- Regador conserva acceso a `GET /insumos/`. Una restricción que había puesto un agente se revirtió porque cortaba la pantalla de Riego.

## 2. Fertirriego múltiple (solo goteo)
- Un riego puede llevar varios fertilizantes. Se agregan con el riego en curso y cada uno tiene inicio y «Terminar» propio.
- El producto se elige de los insumos de tipo riego.
- Descuento de stock: dosis (lt/ha) × superficie de la válvula o válvulas. Si hay varias válvulas, se suman. Sin superficie cargada responde 422.
- Cada descuento genera un movimiento `egreso_aplicacion` vinculado por `movimientos_stock.riego_fertilizante_id`.
- Borrar un fertilizante, o borrar el riego, devuelve el stock.
- Terminar el riego cierra los fertilizantes abiertos.
- Cambiar válvula o cabezal con fertilizantes cargados responde 422.
- Dosis acotada: mayor que 0 y máximo 100000.
- Los campos legacy `fertilizante_nombre` y `dosis` siguen aceptándose para no romper builds viejos.
- Endpoints bajo `/produccion/riego/{id}/fertilizantes`.

## 3. Verificación
- `pytest`: 806 passed.
- `tsc --noEmit` limpio en `frontend/` y `mobile/`. `npm run lint` con 0 errores.
- Fausto probó en web y mobile: insumo con máquina, historial por categoría y fertirriego. Funcionó.

## 4. Lecciones
- **OTA:** la actualización se descarga al abrir la app y se aplica en la **segunda** apertura. Si «no aparece el cambio», cerrar la app por completo y abrirla dos veces antes de depurar.
- **Hook de Stop:** corre la suite completa de pytest (8 a 25 min según la carga de la máquina) y vence a los 540 s si hay otra suite en paralelo. No es un fallo del código: correr la suite sola.
- **Consultas a producción desde Claude:** el clasificador las bloquea. Las corre Fausto con `!`.
- **`fingerprint:compare`:** necesita el UUID completo del build. Obtenerlo con `eas build:list --json`.

## 5. Pendientes
- **Play Console:** solicitar acceso a producción (ya habilitado) y declarar el estado de comerciante antes del 2027-02-01.
- **`GET /riego/{id}` falla con un riego en curso:** `RegistroRiegoResponse` exige fin. Usar `/riego/en-curso` mientras tanto.
- **Sin índice único en la base** para dos fertilizantes abiertos del mismo insumo en el mismo riego. Hoy lo protegen los locks de fila.
- **Previsualización del descuento de stock en el cliente:** requiere exponer la superficie por válvula en la API.
- **Historial web sin filtro por máquina** en la UI (el filtro existe en la API).
- **Carrera y cola offline:** ya listadas en [[2026-11-19-handoff-mobile-depositos-pendientes]].
- **Decisión abierta:** anulación de FRE/BOD (hoy 409).
- **Clasificar el destino de los egresos antiguos de texto libre** por máquina o parcela.
