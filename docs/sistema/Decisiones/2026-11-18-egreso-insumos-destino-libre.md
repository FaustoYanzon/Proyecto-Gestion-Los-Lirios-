# Egreso manual de insumos varios con destino libre

Fecha: 2026-11-18 · Estado: implementado, sin desplegar.

## Decisión
- Nuevo tipo de movimiento `egreso` en `movimientos_stock` para la **salida manual** de insumos varios (combustible, aceite, etc.). Los fitosanitarios siguen saliendo solo por aplicación (422 si se intenta egreso manual).
- El egreso lleva `destino` obligatorio, **texto libre** (máquina, tractor o parcela). Se guarda así hasta cargar todos los insumos; después se clasifica por máquina o parcela (queda como pendiente, posible FK).
- El stock **puede quedar negativo**, igual que el egreso por aplicación; la app avisa antes de confirmar.
- Lo carga encargado o superior. `require_encargado_up` admite regador (heredado), por eso el endpoint rechaza el egreso del regador con 403. El ingreso por API sigue admitiendo regador; la app lo limita con `puedeAltaProduccion`.
- `idempotency_key` opcional (String 64, índice único parcial) en ingreso y egreso: un reintento con la misma clave devuelve el movimiento original (200) sin tocar el stock. Cierra el riesgo de duplicado aceptado en la primera versión de Depósitos.

## Migración
`b3e9a1d4c7f2`: `ALTER TYPE tipomovimientostock ADD VALUE 'egreso'` (irreversible en Postgres), columnas `destino` e `idempotency_key`, índice `uq_movimientos_stock_idempotency_key`. Orden de salida: backup, push (Railway migra), verificar, y recién después el OTA.

## Pendiente
Clasificar destinos por máquina/parcela; detalle e historial de movimientos en web; regenerar `Modelo de Datos.md` después de migrar producción (el generador lee la base de producción).

## Rollback (atención)
Si después de migrar alguien cargó un egreso y se vuelve a un deploy anterior, el código viejo no conoce `egreso`: `GET /insumos/{id}/movimientos` daría 500 y el stock ya tiene el descuento. Antes de volver atrás hay que convertir o borrar esas filas a mano. El `downgrade` no puede quitar el valor del enum.

## Conocido, fuera de este cambio
- `stock_actual` se calcula en Python y se escribe como valor fijo: dos movimientos simultáneos sobre el mismo insumo podrían pisarse (anterior a este cambio). Arreglo futuro: `UPDATE ... SET stock_actual = stock_actual + :delta` o `with_for_update()`.
- La web (`frontend/lib/api/insumos.ts`) no conoce `egreso`, `destino` ni `idempotency_key`; se agregan con el historial web.

## Actualización 2026-12-03 (desplegado)
Esta decisión queda **parcialmente reemplazada** por [[2026-12-03-insumo-maquina-y-fertirriego]]:
- **Destino obligatorio:** deja de ser texto libre para los insumos marcados `requiere_maquina`. Esos egresos exigen `maquina_id` activa (422 si falta) y lo guardan en `movimientos_stock.maquina_id`. Para el resto de los insumos sigue valiendo el destino libre.
- **Concurrencia:** el riesgo de `stock_actual` (read-modify-write) de la sección "Conocido" queda cubierto con lock de fila en el stock. Se resuelve en la práctica, no con el `UPDATE ... SET stock_actual = stock_actual + :delta` propuesto como arreglo de fondo.
- **Web:** ya conoce `egreso`, `destino` e `idempotency_key`. Tiene formulario tipo → insumo → máquina/destino e historial con filtro por categoría. Falta el filtro por máquina en la UI.
- **Pendiente sin cambio:** clasificar los destinos de texto libre de egresos antiguos por máquina o parcela.
- **Rol:** sin cambio (encargado o superior para egresar). Regador conserva el `GET /insumos/`.
