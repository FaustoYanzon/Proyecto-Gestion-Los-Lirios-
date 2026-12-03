// Insumo (tipo riego) select + dosis input, shared by the "iniciar riego" form and the
// "Agregar fertilizante" sheet. Controlled: the parent owns the values.
import { View, Text, TextInput, StyleSheet } from 'react-native'
import SelectField from './SelectField'
import { colors } from '../lib/theme'
import type { InsumoStock } from '../lib/depositos'
import type { InsumosRiegoResult } from '../lib/fertirriego'

export const SIN_FERTILIZANTES = 'No hay fertilizantes cargados; pedile a un encargado que los cargue en Insumos'
export const SIN_PERMISO = 'Tu rol no puede ver los fertilizantes; pedile a un encargado que lo cargue.'

export function mensajeSinInsumos(res: InsumosRiegoResult | null): string | null {
  if (!res) return null
  if (!res.ok) {
    return res.reason === 'forbidden' ? SIN_PERMISO : 'No se pudieron cargar los fertilizantes. Revisá la conexión.'
  }
  return res.insumos.length === 0 ? SIN_FERTILIZANTES : null
}

export default function FertilizanteFields({
  insumos, insumoId, dosis, onInsumo, onDosis, emptyText,
}: {
  insumos: InsumoStock[]
  insumoId: string
  dosis: string
  onInsumo: (id: string) => void
  onDosis: (v: string) => void
  emptyText?: string
}) {
  return (
    <View>
      <SelectField
        label="Fertilizante"
        value={insumoId}
        options={insumos.map((i) => ({
          value: i.id,
          label: i.nombre,
          sub: `Stock: ${i.stock_actual.toLocaleString('es-AR')} ${i.unidad}`,
        }))}
        onChange={onInsumo}
        placeholder="Elegir fertilizante…"
        emptyText={emptyText}
      />
      <Text style={styles.label}>DOSIS (L/HA)</Text>
      <TextInput
        style={styles.input}
        value={dosis}
        onChangeText={onDosis}
        placeholder="0.0"
        placeholderTextColor={colors.niebla}
        keyboardType="decimal-pad"
      />
    </View>
  )
}

const styles = StyleSheet.create({
  label: {
    fontSize: 11, fontWeight: '700', color: colors.ink60,
    letterSpacing: 0.6, textTransform: 'uppercase', marginBottom: 8, marginTop: 4,
  },
  input: {
    backgroundColor: colors.blanco, borderRadius: 12, borderWidth: 1, borderColor: colors.borde,
    paddingHorizontal: 14, fontSize: 15, color: colors.ink, marginBottom: 14, height: 48,
  },
})
