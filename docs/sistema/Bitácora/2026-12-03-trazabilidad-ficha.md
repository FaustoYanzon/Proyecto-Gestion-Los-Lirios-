# 2026-12-03 — Trazabilidad: ficha reorganizada y cumplimiento fitosanitario (web)

Solo frontend, sin migraciones ni OTA. `main` 847aef6; web desplegada en Vercel (alias frontend-six-jade-79.vercel.app).

## Hecho
- **Desplegable de parcelas:** nombres completos («Parral 3», «Potrero 2», sin «P.») y orden numérico natural. Helper nuevo `frontend/lib/trazabilidadParcela.ts`; `formatParcelaLabel` no se tocó (lo usan otras 9 pantallas). La lista sigue limitada a parrales activos.
- **Ficha en secciones** (una columna, navegación por anclas fija): Resumen (4 números, carencia, eventos) · Fitosanitarios · Riego · Cosecha y destino · Fotos y análisis · Enlaces públicos (gerencial+, plegado).
- **Eventos:** botones Todos / Cosecha / Fito / Riego con conteo y paginación de 5 por página (Anterior/Siguiente y números).
- **Cumplimiento del plan fitosanitario** (`CumplimientoPlan.tsx`): acordeón por producto con plan vs aplicado (`getAvance` con `parcela_id`), detalle mensual, aplicaciones del período dentro de cada producto, filtro por estado, orden con problemas primero, paginación de 10. Separado del semáforo de **carencia**.
- **Corte a la fecha:** en la campaña en curso el plan cuenta solo hasta el mes actual (mayo→abril); meses futuros visibles con «Aún no corresponde»; estado local «Por venir». Campaña terminada: 12 meses. Lo aplicado suma todos los meses y se compara contra el plan contado a la fecha.
- **Refactor:** estados/colores del avance movidos a `components/produccion/formato.ts` (`ESTADO_AVANCE_UI`, `ordenCampania`), compartidos con la pantalla de Cumplimiento fitosanitario de Producción.
- PDF de la carta y página pública del QR **sin cambios** (decisión de Fausto: el cumplimiento del plan queda solo en la web).

## Pendiente
- Carta PDF y página pública no llevan el cumplimiento del plan ni el orden nuevo de secciones.
- Potreros no aparecen en el desplegable.
- Verificación visual en producción por Fausto (parcela con plan, campaña anterior vs actual).
