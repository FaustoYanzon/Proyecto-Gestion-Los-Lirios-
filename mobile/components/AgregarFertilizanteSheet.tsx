// "Agregar fertilizante" to a riego en curso (goteo). Online only: the server debits stock.
// One idempotency key per attempt; it rotates when insumo/dosis change, so a retry of the
// same content is absorbed by the backend but a corrected attempt is a new one.
import { useEffect, useRef, useState } from 'react'
import { View, Text, TouchableOpacity, ScrollView, ActivityIndicator, Alert, StyleSheet } from 'react-native'
import { FormModal } from './FormModal'
import FertilizanteFields, { mensajeSinInsumos } from './FertilizanteFields'
import { newIdempotencyKey } from '../lib/idempotency'
import {
  agregarFertilizante, dosisANumero, dosisValida, errorDetalle, getInsumosRiego, sinConexion,
  type InsumosRiegoResult,
} from '../lib/fertirriego'
import { colors } from '../lib/theme'

export default function AgregarFertilizanteSheet({
  riegoId, titulo, onClose, onAdded,
}: {
  /** null = closed. */
  riegoId: string | null
  titulo: string
  onClose: () => void
  onAdded: () => void
}) {
  const [res, setRes] = useState<InsumosRiegoResult | null>(null)
  const [insumoId, setInsumoId] = useState('')
  const [dosis, setDosis] = useState('')
  const [loading, setLoading] = useState(false)
  const submittingRef = useRef(false)
  const keyRef = useRef(newIdempotencyKey())

  useEffect(() => {
    if (!riegoId) return
    setInsumoId(''); setDosis(''); setRes(null)
    keyRef.current = newIdempotencyKey()
    let vivo = true
    getInsumosRiego().then((r) => { if (vivo) setRes(r) })
    return () => { vivo = false }
  }, [riegoId])

  function rotarKey() { keyRef.current = newIdempotencyKey() }

  async function guardar() {
    if (submittingRef.current || !riegoId) return
    if (!insumoId) { Alert.alert('Falta el fertilizante', 'Elegí un fertilizante de la lista.'); return }
    if (!dosisValida(dosis)) { Alert.alert('Dosis inválida', 'Ingresá una dosis mayor a 0 (L/ha).'); return }
    submittingRef.current = true
    setLoading(true)
    try {
      await agregarFertilizante(riegoId, {
        insumo_id: insumoId, dosis_lt_ha: dosisANumero(dosis), idempotency_key: keyRef.current,
      })
      onAdded()
    } catch (e: unknown) {
      Alert.alert(
        'Error',
        sinConexion(e)
          ? 'Sin conexión. Agregar un fertilizante descuenta stock y necesita señal; probá de nuevo cuando vuelva.'
          : errorDetalle(e, 'No se pudo agregar el fertilizante.'),
      )
    } finally {
      submittingRef.current = false
      setLoading(false)
    }
  }

  const sinInsumos = mensajeSinInsumos(res)
  const insumos = res?.ok ? res.insumos : []

  return (
    <FormModal title="Agregar fertilizante" onBack={onClose} color={colors.cielo}>
      {riegoId ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
          <Text style={styles.sub}>{titulo}</Text>
          {!res ? (
            <ActivityIndicator color={colors.cielo} style={{ marginVertical: 24 }} />
          ) : sinInsumos ? (
            <Text style={styles.warn}>{sinInsumos}</Text>
          ) : (
            <>
              <FertilizanteFields
                insumos={insumos}
                insumoId={insumoId}
                dosis={dosis}
                onInsumo={(v) => { setInsumoId(v); rotarKey() }}
                onDosis={(v) => { setDosis(v); rotarKey() }}
              />
              <Text style={styles.hint}>Se descuenta del stock según la dosis y la superficie de las válvulas.</Text>
              <TouchableOpacity
                style={[styles.primaryBtn, loading && { opacity: 0.6 }]}
                onPress={guardar}
                disabled={loading}
              >
                {loading ? <ActivityIndicator color={colors.blanco} size="small" /> : <Text style={styles.primaryBtnText}>Agregar</Text>}
              </TouchableOpacity>
            </>
          )}
        </ScrollView>
      ) : null}
    </FormModal>
  )
}

const styles = StyleSheet.create({
  sub: { fontSize: 14, fontWeight: '700', color: colors.ink, marginBottom: 16 },
  warn: { fontSize: 14, color: colors.ink60, lineHeight: 20, marginTop: 8 },
  hint: { fontSize: 12, color: colors.ink60, marginBottom: 16 },
  primaryBtn: {
    backgroundColor: colors.cielo, borderRadius: 12, paddingVertical: 14,
    alignItems: 'center', justifyContent: 'center',
  },
  primaryBtnText: { color: colors.blanco, fontSize: 16, fontWeight: '700' },
})
