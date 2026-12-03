# Insumos con máquina obligatoria y fertirriego con descuento por dosis × superficie

Fecha: 2026-12-03 · Estado: desplegado (main `de0884d`; migraciones `feaa0516172f` y `1227b4fae5e1` aplicadas en producción).

Sesión en [[2026-12-03-insumo-maquina-fertirriego]]. Actualiza [[2026-11-18-egreso-insumos-destino-libre]].

## Decisión

### Insumos
- Un insumo puede marcarse `requiere_maquina`. Su egreso exige `maquina_id` de una máquina activa (422 si falta). Para el resto de los insumos rige el destino libre de la decisión del 2026-11-18.
- El egreso de `requiere_maquina` guarda `movimientos_stock.maquina_id`, así el consumo se puede atribuir a una máquina sin clasificar texto.
- Cambio de stock protegido con lock de fila. El replay de una clave de idempotencia se resuelve antes de validar el stock, para que un reintento no falle por un stock que ya fue descontado.
- Una clave reusada con contenido distinto responde 409 (no se acepta como replay).

### Fertirriego
- Solo para riego por goteo. Un riego admite varios fertilizantes, cada uno con su propio inicio y cierre.
- El descuento de stock es dosis (lt/ha) × superficie de la válvula. Con varias válvulas, se suma la superficie. Sin superficie, 422: no se descuenta a ciegas.
- Cada descuento es un movimiento `egreso_aplicacion` vinculado al fertilizante (`riego_fertilizante_id`). Borrar el fertilizante o el riego devuelve el stock: el descuento siempre tiene su contrapartida.
- Cambiar válvula o cabezal con fertilizantes cargados responde 422. Evita que el descuento quede asociado a una superficie que ya no corresponde.
- Dosis acotada (> 0 y ≤ 100000) para evitar errores de carga que dejen stock absurdo.
- Los campos legacy `fertilizante_nombre` y `dosis` se siguen aceptando: los builds viejos de mobile los envían.

## Consecuencias
- La previsualización del descuento en el cliente requiere exponer la superficie por válvula. No está hecha.
- Sin índice único en base para dos fertilizantes abiertos del mismo insumo: se depende de los locks. Si se cambia el modo de concurrencia, revisar esto.
- Los egresos de texto libre anteriores siguen sin clasificar.
