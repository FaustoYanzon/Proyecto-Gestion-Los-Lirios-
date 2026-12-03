import type { ReactNode } from 'react'

// Consistent section wrapper for the ficha: anchor target + heading + spacing.
// scroll-mt leaves room for the sticky section nav.
export default function SeccionFicha({
  id, titulo, descripcion, children,
}: {
  id: string
  titulo: string
  descripcion?: string
  children: ReactNode
}) {
  return (
    <section id={id} aria-labelledby={`${id}-titulo`} className="scroll-mt-16 space-y-3">
      <div>
        <h2 id={`${id}-titulo`} className="text-lg font-semibold text-gray-900">{titulo}</h2>
        {descripcion && <p className="text-xs text-gray-500 mt-0.5">{descripcion}</p>}
      </div>
      {children}
    </section>
  )
}
