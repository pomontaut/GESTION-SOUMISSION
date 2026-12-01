import { useState } from 'react'
import type { Lot } from '../types'

/**
 * « Réorganiser / grouper » : vue compacte (une ligne par lot) pour déplacer un lot loin dans la
 * liste, grouper plusieurs lots d'un coup ou supprimer un lot mal identifié.
 * Trois façons de déplacer : glisser-déposer d'une ligne (souris), flèches ▲ ▼ (tactile / précis),
 * ou « Placer en position… » (numéro). Cases à cocher + « Grouper » : fusion de plusieurs lots.
 */
export default function ReorderLotsModal({
  lots,
  onMove,
  onMerge,
  onDelete,
  onClose,
}: {
  lots: Lot[]
  /** Déplace le lot de l'index `from` vers l'index `to` (index final dans la liste). */
  onMove: (from: number, to: number) => void
  onMerge: (ids: string[]) => void
  onDelete: (id: string) => void
  onClose: () => void
}) {
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)

  function toggle(id: string) {
    const next = new Set(checked)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setChecked(next)
  }

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white rounded-xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200">
          <h3 className="font-medium text-slate-800">↕ Réorganiser / grouper les lots</h3>
          <button className="btn-secondary" onClick={onClose}>
            ✕ Fermer
          </button>
        </div>
        <p className="px-4 pt-3 text-sm text-slate-500">
          Glissez une ligne (⠿) à l'endroit voulu, ou utilisez ▲ ▼ / le champ « Position ». Cochez plusieurs lots puis
          « Grouper les lots cochés » pour les fusionner en un seul (le lot le plus haut de la liste est conservé).
          🗑 supprime un lot mal identifié.
        </p>
        <div className="flex items-center gap-2 px-4 py-3 border-b border-slate-100">
          <button
            className="btn-primary"
            disabled={checked.size < 2}
            onClick={() => {
              onMerge(lots.filter((l) => checked.has(l.id)).map((l) => l.id))
              setChecked(new Set())
            }}
          >
            Grouper les lots cochés ({checked.size})
          </button>
          {checked.size > 0 && (
            <button className="btn-secondary" onClick={() => setChecked(new Set())}>
              Décocher tout
            </button>
          )}
        </div>
        <ul className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {lots.map((lot, i) => (
            <li
              key={lot.id}
              draggable
              onDragStart={(e) => {
                setDragFrom(i)
                e.dataTransfer.effectAllowed = 'move'
              }}
              onDragOver={(e) => {
                e.preventDefault()
                setOverIdx(i)
              }}
              onDragEnd={() => {
                setDragFrom(null)
                setOverIdx(null)
              }}
              onDrop={(e) => {
                e.preventDefault()
                if (dragFrom !== null && dragFrom !== i) onMove(dragFrom, i)
                setDragFrom(null)
                setOverIdx(null)
              }}
              className={`flex items-center gap-2 px-4 py-2 text-sm ${
                overIdx === i && dragFrom !== null && dragFrom !== i ? 'bg-indigo-50 border-t-2 border-indigo-400' : ''
              } ${dragFrom === i ? 'opacity-40' : ''}`}
            >
              <span className="cursor-grab text-slate-300 text-lg leading-none select-none" title="Glisser pour déplacer">
                ⠿
              </span>
              <input type="checkbox" checked={checked.has(lot.id)} onChange={() => toggle(lot.id)} />
              <input
                className="input !w-14 !py-0.5 text-center"
                title="Position dans la liste : tapez un numéro puis Entrée"
                defaultValue={i + 1}
                key={`${lot.id}-${i}`}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return
                  const n = Math.max(1, Math.min(lots.length, Number((e.target as HTMLInputElement).value) || i + 1))
                  if (n - 1 !== i) onMove(i, n - 1)
                }}
              />
              <span className="flex-1 truncate" title={lot.title}>
                CFC {lot.cfcCode} — {lot.title}
              </span>
              <span className="text-xs text-slate-400 shrink-0">p.{lot.pages.join(', ')}</span>
              <button className="btn-secondary !py-0.5" disabled={i === 0} onClick={() => onMove(i, i - 1)} title="Monter d'un lot">
                ▲
              </button>
              <button
                className="btn-secondary !py-0.5"
                disabled={i === lots.length - 1}
                onClick={() => onMove(i, i + 1)}
                title="Descendre d'un lot"
              >
                ▼
              </button>
              <button
                className="text-slate-400 hover:text-red-600"
                title="Supprimer ce lot (mal identifié)"
                onClick={() => onDelete(lot.id)}
              >
                🗑
              </button>
            </li>
          ))}
          {lots.length === 0 && <li className="px-4 py-6 text-slate-500">Aucun lot.</li>}
        </ul>
      </div>
    </div>
  )
}
