import { useMemo, useState } from 'react'
import type { DetectedZone, ExcelPosition, ExcelSource, Lot } from '../types'

export interface ExcelLinesEditor {
  excel: ExcelSource
  zones: DetectedZone[]
  lots: Lot[]
  /** Remplace les lignes (positions Excel) du lot puis régénère le PDF. */
  onChange: (positionIds: string[]) => Promise<void>
}

/** Soumission Excel : lignes du lot, retrait d'une ligne et « Ajouter une ligne » (lignes manquantes du fichier). */
export default function ExcelLinesBar({ lot, editor }: { lot: Lot; editor: ExcelLinesEditor }) {
  const { excel, zones, lots } = editor
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const inLotIds = useMemo(() => {
    const byId = new Map(zones.map((z) => [z.id, z]))
    const ids: string[] = []
    for (const zid of lot.zoneIds) {
      const pid = byId.get(zid)?.positionId
      if (pid && !ids.includes(pid)) ids.push(pid)
    }
    return ids
  }, [lot.zoneIds, zones])

  const posById = useMemo(() => new Map(excel.positions.map((p) => [p.id, p])), [excel])
  const lines = excel.positions.filter((p) => inLotIds.includes(p.id))

  // positions du fichier déjà retenues dans un autre lot (info affichée dans la liste)
  const otherLot = useMemo(() => {
    const byId = new Map(zones.map((z) => [z.id, z]))
    const m = new Map<string, string>()
    for (const l of lots) {
      if (l.id === lot.id) continue
      for (const zid of l.zoneIds) {
        const pid = byId.get(zid)?.positionId
        if (pid && !m.has(pid)) m.set(pid, l.title)
      }
    }
    return m
  }, [lots, zones, lot.id])

  const available = useMemo(() => {
    const words = query
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    return excel.positions.filter((p) => {
      if (inLotIds.includes(p.id)) return false
      if (!words.length) return true
      const hay = `${p.code} ${p.designation} ${p.chapterCode} ${p.chapterTitle}`
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
      return words.every((w) => hay.includes(w))
    })
  }, [excel, inLotIds, query])

  async function apply(ids: string[]) {
    setBusy(true)
    setError(null)
    try {
      await editor.onChange(ids)
      setSelected(new Set())
    } catch (err) {
      console.error(err)
      setError('Impossible de mettre à jour le PDF du lot.')
    } finally {
      setBusy(false)
    }
  }

  const qtyOf = (p: ExcelPosition) => p.qty.map((q) => q.value).filter(Boolean).slice(-1)[0] ?? ''

  return (
    <div className="border-b border-slate-200 bg-white text-sm">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <span className="text-slate-600">
          Lignes du lot : <strong>{lines.length}</strong>
        </span>
        <button className="btn-secondary" onClick={() => setOpen((v) => !v)}>
          {open ? 'Masquer la liste' : 'Voir les lignes'}
        </button>
        <button
          className="btn-secondary"
          onClick={() => {
            setAdding((v) => !v)
            setOpen(true)
          }}
        >
          ＋ Ajouter une ligne
        </button>
        {busy && <span className="text-slate-500">Mise à jour du PDF…</span>}
        {error && <span className="text-red-600">{error}</span>}
      </div>

      {open && (
        <ul className="max-h-40 overflow-auto divide-y divide-slate-100 px-4 pb-2">
          {lines.map((p) => (
            <li key={p.id} className="flex items-center gap-3 py-1">
              <span className="w-20 shrink-0 text-slate-500">{p.code}</span>
              <span className="flex-1 truncate" title={p.designation}>
                {p.designation}
              </span>
              <span className="text-slate-400 shrink-0">
                {qtyOf(p)} {p.unit}
              </span>
              <button
                className="text-slate-400 hover:text-red-600 disabled:opacity-30"
                title={lines.length <= 1 ? 'Un lot garde au moins une ligne' : 'Retirer cette ligne du lot'}
                disabled={busy || lines.length <= 1}
                onClick={() => apply(inLotIds.filter((id) => id !== p.id))}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}

      {adding && (
        <div className="border-t border-slate-100 bg-slate-50 px-4 py-3">
          <p className="text-slate-600 mb-2">
            Lignes du fichier Excel qui ne sont pas dans ce lot (cochez celles à ajouter ; elles figureront dans le PDF
            du lot) :
          </p>
          <input
            className="input mb-2"
            placeholder="Filtrer : n° de position, mots de la désignation…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <ul className="max-h-56 overflow-auto divide-y divide-slate-200 bg-white rounded border border-slate-200">
            {available.slice(0, 300).map((p) => (
              <li key={p.id}>
                <label className="flex items-center gap-3 px-3 py-1.5 cursor-pointer hover:bg-slate-50">
                  <input
                    type="checkbox"
                    checked={selected.has(p.id)}
                    onChange={(e) => {
                      const next = new Set(selected)
                      if (e.target.checked) next.add(p.id)
                      else next.delete(p.id)
                      setSelected(next)
                    }}
                  />
                  <span className="w-20 shrink-0 text-slate-500">{p.code}</span>
                  <span className="flex-1 truncate" title={p.designation}>
                    {p.designation}
                  </span>
                  <span className="text-slate-400 shrink-0">
                    {qtyOf(p)} {p.unit}
                  </span>
                  {otherLot.has(p.id) ? (
                    <span className="shrink-0 text-xs bg-amber-100 text-amber-700 rounded px-1.5 py-0.5" title={otherLot.get(p.id)}>
                      déjà dans un autre lot
                    </span>
                  ) : (
                    <span className="shrink-0 text-xs bg-slate-100 text-slate-500 rounded px-1.5 py-0.5">non retenue</span>
                  )}
                </label>
              </li>
            ))}
            {available.length === 0 && <li className="px-3 py-2 text-slate-500">Aucune ligne.</li>}
          </ul>
          {available.length > 300 && <p className="text-xs text-slate-400 mt-1">300 premières lignes affichées : affinez le filtre.</p>}
          <div className="mt-2 flex gap-2">
            <button
              className="btn-primary"
              disabled={busy || selected.size === 0}
              onClick={async () => {
                await apply([...inLotIds, ...[...selected].filter((id) => posById.has(id))])
                setAdding(false)
              }}
            >
              Ajouter {selected.size > 0 ? `${selected.size} ligne(s)` : 'la sélection'}
            </button>
            <button className="btn-secondary" onClick={() => setAdding(false)}>
              Annuler
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
