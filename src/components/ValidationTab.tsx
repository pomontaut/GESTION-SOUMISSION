import { useEffect, useMemo, useRef, useState } from 'react'
import { PDFDocument } from 'pdf-lib'
import type { Lot, PrestationType, Submission, SupplierRecord } from '../types'
import { uid } from '../types'
import { runLotAgent } from '../agent/runLotAgent'
import { suggestLotCategories } from '../data/categorize'
import { detectLotHeterogeneity } from '../data/categorize'
import { companyKey, dedupeLotSuppliers, supplierMatchesQuery } from '../data/matching'
import { buildLotEmail } from '../email/draftEmail'
import { sendLotEmailNow } from '../email/sendLotNow'
import { learnManualSupplier, listSuppliers, saveSupplier } from '../storage'
import { ALL_CATEGORIES } from '../data/suppliers'
import PdfPreviewModal from './PdfPreviewModal'
import type { ExcelLinesEditor } from './ExcelLinesBar'
import { setLotExcelLines } from '../excel/analyzeExcel'
import GridView from './GridView'
import { parseGridFile } from '../import/gridImport'
import { rebuildLotsFromGrid } from '../agent/lotsFromGrid'
import EmailPreviewModal from './EmailPreviewModal'
import ReorderLotsModal from './ReorderLotsModal'

export default function ValidationTab({
  submission,
  onUpdate,
  onEditLot,
}: {
  submission: Submission
  onUpdate: (s: Submission) => void
  onEditLot: (lotId: string) => void
}) {
  const [previewLot, setPreviewLot] = useState<Lot | null>(null)
  const [previewEmailLot, setPreviewEmailLot] = useState<Lot | null>(null)
  const [sendingLotId, setSendingLotId] = useState<string | null>(null)
  const [sendResult, setSendResult] = useState<Record<string, { ok: boolean; error?: string }>>({})
  const [suppliers, setSuppliers] = useState<SupplierRecord[]>([])
  // Catégorie de rattachement dans la base fournisseurs, affichée à côté du nom
  const categoryById = useMemo(() => new Map(suppliers.map((x) => [x.id, x.category])), [suppliers])
  const [searchByLot, setSearchByLot] = useState<Record<string, string>>({})
  const [draggingLotId, setDraggingLotId] = useState<string | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  const [reorderOpen, setReorderOpen] = useState(false)
  const lastDragY = useRef(0)
  const [addingLot, setAddingLot] = useState(false)
  const [newLot, setNewLot] = useState({ title: '', cfc: '', prestation: 'fourniture_pose' as PrestationType, pages: '' })
  const [newLotError, setNewLotError] = useState<string | null>(null)
  const [importMsg, setImportMsg] = useState('')
  const [importBusy, setImportBusy] = useState(false)
  const lotElsRef = useRef<Map<string, HTMLDivElement>>(new Map())

  useEffect(() => {
    listSuppliers().then(setSuppliers)
  }, [])

  // Lots créés avant ce correctif : une société qui y figure deux fois (plusieurs lignes en base)
  // est ramenée à une seule ligne.
  useEffect(() => {
    let changed = false
    const lots = submission.lots.map((l) => {
      const d = dedupeLotSuppliers(l)
      if (d !== l) changed = true
      return d
    })
    if (changed) onUpdate({ ...submission, lots })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submission.lots])

  // Lots detected before the supplier base was completed carry a stale, empty address copy -
  // fill those blanks from the shared supplier record (never overwriting an address already set).
  useEffect(() => {
    if (suppliers.length === 0) return
    const byId = new Map(suppliers.map((s) => [s.id, s]))
    // Fallback for a record that was replaced/renamed: same company name with one single known address.
    const emailsByName = new Map<string, Set<string>>()
    for (const s of suppliers) {
      const e = (s.email ?? '').trim()
      if (!e) continue
      const k = s.name.toLowerCase().replace(/\(.*?\)/g, ' ').split(/\s+/).filter(Boolean).join(' ')
      emailsByName.set(k, (emailsByName.get(k) ?? new Set()).add(e))
    }
    const emailFor = (id: string, name: string): string => {
      const direct = (byId.get(id)?.email ?? '').trim()
      if (direct) return direct
      const k = name.toLowerCase().replace(/\(.*?\)/g, ' ').split(/\s+/).filter(Boolean).join(' ')
      const set = emailsByName.get(k)
      return set && set.size === 1 ? [...set][0] : ''
    }
    let changed = false
    const lots = submission.lots.map((lot) => {
      const missing = (id: string, email: string, name: string) => !email.trim() && emailFor(id, name)
      if (!lot.suppliers.some((s) => missing(s.supplierId, s.email, s.name)) && !lot.followUp.some((f) => missing(f.supplierId, f.email, f.name)))
        return lot
      changed = true
      return {
        ...lot,
        suppliers: lot.suppliers.map((s) => (missing(s.supplierId, s.email, s.name) ? { ...s, email: emailFor(s.supplierId, s.name) } : s)),
        followUp: lot.followUp.map((f) => (missing(f.supplierId, f.email, f.name) ? { ...f, email: emailFor(f.supplierId, f.name) } : f)),
      }
    })
    if (changed) onUpdate({ ...submission, lots })
  }, [suppliers, submission.lots])

  // Reordering lots is what makes "Grouper avec le lot précédent" actually usable: that checkbox
  // only ever merges with the lot directly above, but two lots worth grouping (e.g. detected from
  // non-adjacent pages) aren't always next to each other in the list - dragging one next to the
  // other first is what lets you then group them. Position is tracked by comparing the pointer's Y
  // position against each card's own vertical midpoint (via lotElsRef), not by index math on the
  // move event, so the drop target stays correct as it moves under the finger.
  function computeDropIndex(clientY: number) {
    let insertAt = submission.lots.length
    for (let i = 0; i < submission.lots.length; i++) {
      const el = lotElsRef.current.get(submission.lots[i].id)
      if (!el) continue
      const rect = el.getBoundingClientRect()
      if (clientY < rect.top + rect.height / 2) {
        insertAt = i
        break
      }
    }
    setDropIndex(insertAt)
  }

  function handleLotDragMove(clientY: number) {
    lastDragY.current = clientY
    computeDropIndex(clientY)
  }

  // Défilement automatique pendant le glissement : près du bord haut/bas de la fenêtre la page défile
  // (sans quoi on ne pouvait déposer que parmi les lots visibles à l'écran).
  useEffect(() => {
    if (!draggingLotId) return
    const timer = window.setInterval(() => {
      const y = lastDragY.current
      const edge = 110
      let dy = 0
      if (y < edge) dy = -Math.round(8 + ((edge - y) / edge) * 26)
      else if (y > window.innerHeight - edge) dy = Math.round(8 + ((y - (window.innerHeight - edge)) / edge) * 26)
      if (dy !== 0) {
        window.scrollBy(0, dy)
        computeDropIndex(y)
      }
    }, 16)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draggingLotId, submission.lots])

  function moveLot(from: number, to: number) {
    if (from === to || from < 0 || to < 0 || from >= submission.lots.length || to >= submission.lots.length) return
    const lots = [...submission.lots]
    const [moved] = lots.splice(from, 1)
    lots.splice(to, 0, moved)
    onUpdate({ ...submission, lots })
  }

  /** Suppression d'un lot mal identifié (les zones détectées restent, comme dans l'onglet « Lots »). */
  function deleteLot(lotId: string) {
    const lot = submission.lots.find((l) => l.id === lotId)
    if (!lot) return
    const sent = lot.followUp.some((f) => f.status === 'envoye')
    const msg = sent
      ? `Ce lot a DÉJÀ été envoyé à des fournisseurs. Le supprimer efface aussi son suivi (offres, relances).\n\nSupprimer quand même « ${lot.title} » ?`
      : `Supprimer le lot « ${lot.title} » ?`
    if (!window.confirm(msg)) return
    onUpdate({ ...submission, lots: submission.lots.filter((l) => l.id !== lotId) })
  }

  function handleLotDragEnd() {
    if (draggingLotId !== null && dropIndex !== null) {
      const lots = [...submission.lots]
      const fromIndex = lots.findIndex((l) => l.id === draggingLotId)
      if (fromIndex !== -1) {
        const [moved] = lots.splice(fromIndex, 1)
        // Removing the dragged lot shifts every later index down by one - compensate so the drop
        // lands where it visually appeared to, not one slot further down the list.
        const target = Math.max(0, Math.min(fromIndex < dropIndex ? dropIndex - 1 : dropIndex, lots.length))
        lots.splice(target, 0, moved)
        onUpdate({ ...submission, lots })
      }
    }
    setDraggingLotId(null)
    setDropIndex(null)
  }

  /** Ajout manuel d'un lot : même format qu'un lot détecté (catégories, fournisseurs proposés, e-mail). */
  async function addManualLot() {
    const title = newLot.title.trim()
    if (!title) return setNewLotError("Indiquez l'intitulé du lot.")
    let total: number | null = null
    if (submission.pdfData) {
      try {
        total = (await PDFDocument.load(submission.pdfData.slice(0))).getPageCount()
      } catch {
        total = null
      }
    }
    const pages = new Set<number>()
    for (const part of newLot.pages.split(/[,;\s]+/).filter(Boolean)) {
      const m = part.match(/^(\d+)(?:\s*[-–àa]\s*(\d+))?$/)
      if (!m) return setNewLotError(`« ${part} » n'est pas un numéro de page (ex. 12, 14-16)`)
      const a = Number(m[1])
      const b = m[2] ? Number(m[2]) : a
      for (let n = Math.min(a, b); n <= Math.max(a, b); n++) pages.add(n)
    }
    if (pages.size === 0) return setNewLotError('Indiquez au moins une page du PDF (ex. 12, 14-16).')
    const bad = [...pages].filter((n) => n < 1 || (total !== null && n > total))
    if (bad.length) return setNewLotError(`Page(s) hors du PDF${total ? ` (1–${total})` : ''} : ${bad.join(', ')}`)
    const base: Lot = {
      id: uid(),
      title,
      cfcCode: newLot.cfc.trim(),
      chapterCode: '',
      chapterTitle: title,
      subChapterCode: '',
      subChapterTitle: '',
      prestationType: newLot.prestation,
      pages: [...pages].sort((a, b) => a - b),
      positionCount: 1,
      zoneIds: [],
      validated: false,
      categories: suggestLotCategories(title, ''),
      suppliers: [],
      followUp: [],
    }
    const [lot] = runLotAgent([base], suppliers, submission.info)
    onUpdate({ ...submission, lots: [...submission.lots, lot] })
    setNewLot({ title: '', cfc: '', prestation: newLot.prestation, pages: '' })
    setNewLotError(null)
    setAddingLot(false)
  }

  /** Grille rédigée à la main (Excel) : l'agent refait les lots d'après le PDF et la grille. */
  async function importGrid(file: File) {
    setImportBusy(true)
    setImportMsg('Lecture de la grille…')
    try {
      const grid = await parseGridFile(file)
      if (
        submission.lots.some((l) => l.followUp.some((f) => f.status === 'envoye')) &&
        !confirm('Des consultations sont déjà marquées « envoyées » : elles seront perdues si les lots sont refaits. Continuer ?')
      ) {
        setImportMsg('')
        return
      }
      setImportMsg(`Grille : ${grid.lotLabels.length} lot(s), ${grid.suppliers.length} fournisseur(s). L'agent refait les lots…`)
      const r = await rebuildLotsFromGrid(submission, grid, suppliers)
      onUpdate({ ...submission, lots: r.lots })
      setImportMsg(
        `✅ ${r.lots.length} lot(s) refaits ${r.usedAgent ? "par l'agent" : 'par n° CFC'} · ${r.unassignedZones} position(s) non rattachée(s)${r.warning ? ' — ' + r.warning : ''}`,
      )
    } catch (e) {
      setImportMsg(`❌ ${e instanceof Error ? e.message : e}`)
    } finally {
      setImportBusy(false)
    }
  }

  // Soumission importée d'un Excel : « Ajouter une ligne » (lignes manquantes du fichier) régénère le PDF.
  function excelEditorFor(lotId: string): ExcelLinesEditor | undefined {
    const excel = submission.excel
    if (!excel) return undefined
    return {
      excel,
      zones: submission.zones,
      lots: submission.lots,
      onChange: async (positionIds) => {
        const res = await setLotExcelLines(excel, submission.lots, submission.zones, lotId, positionIds)
        onUpdate({ ...submission, pdfData: res.pdfData, lots: res.lots, zones: res.zones })
      },
    }
  }

  function updateLot(id: string, patch: Partial<Lot>) {
    onUpdate({ ...submission, lots: submission.lots.map((l) => (l.id === id ? { ...l, ...patch } : l)) })
  }

  // Fixing a wrong/missing e-mail here also updates the shared supplier record - the same
  // fournisseur will otherwise keep showing up without an address on every future lot too.
  function updateSupplierEmail(lot: Lot, supplierId: string, email: string) {
    updateLot(lot.id, {
      suppliers: lot.suppliers.map((s) => (s.supplierId === supplierId ? { ...s, email } : s)),
      followUp: lot.followUp.map((f) => (f.supplierId === supplierId ? { ...f, email } : f)),
    })
    const record = suppliers.find((s) => s.id === supplierId)
    if (record && record.email !== email) {
      saveSupplier({ ...record, email }).catch(() => {
        // the lot's own copy is already updated regardless of whether this succeeds
      })
      setSuppliers((prev) => prev.map((s) => (s.id === supplierId ? { ...s, email } : s)))
    }
  }

  // Adding a supplier here (rather than via "Modifier fournisseurs / e-mail") means the automatic
  // match missed it - worth remembering for next time (see saveLotSupplierLearning). A follow-up
  // row is seeded immediately too, so the new supplier shows up in the Suivi tab right away
  // instead of only after the lot's e-mail gets (re)generated.
  /** Crée le fournisseur dans la base (sans quitter l'onglet) puis l'ajoute au lot. */
  async function createSupplierForLot(lot: Lot, data: { name: string; email: string; category: string }) {
    const record: SupplierRecord = {
      id: uid(),
      name: data.name.trim(),
      email: data.email.trim(),
      category: data.category.trim(),
      status: 'Actif / à confirmer',
    }
    await saveSupplier(record)
    setSuppliers((prev) => [...prev, record])
    addSupplierToLot(lot, record)
  }

  function addSupplierToLot(lot: Lot, supplier: SupplierRecord) {
    if (lot.suppliers.some((x) => x.supplierId === supplier.id || companyKey(x.name) === companyKey(supplier.name))) return
    updateLot(lot.id, {
      suppliers: [
        ...lot.suppliers,
        { supplierId: supplier.id, name: supplier.name, email: supplier.email, status: 'valide' },
      ],
      followUp: [
        ...lot.followUp,
        {
          supplierId: supplier.id,
          name: supplier.name,
          email: supplier.email,
          status: 'a_envoyer',
          conforme: true,
          retained: false,
        },
      ],
    })
    learnManualSupplier(lot, supplier.id)
    setSearchByLot((prev) => ({ ...prev, [lot.id]: '' }))
  }

  // Reuses SupplierAssignment.status (otherwise unused elsewhere) as the send checkbox:
  // "valide" = will be sent, "ignore" = excluded from this consultation but kept on the lot.
  function toggleSend(lot: Lot, supplierId: string, checked: boolean) {
    updateLot(lot.id, {
      suppliers: lot.suppliers.map((s) =>
        s.supplierId === supplierId ? { ...s, status: checked ? 'valide' : 'ignore' } : s,
      ),
    })
  }

  // The algorithm always splits by sub-chapter code, which is correct on most bureaux (see
  // analyze.ts file header) but not every one - some buyers genuinely consult the same suppliers
  // for a run of adjacent sub-chapters (e.g. armature + treillis + accessoires all going to the
  // same ferrailleurs). No signal in the PDF tells the two cases apart, so merging is manual here
  // rather than a guess baked into the detection itself. Regenerates the merged lot's page range,
  // fournisseurs/suivi (deduped by supplierId) and e-mail draft; the PDF attachment is derived from
  // `pages` on demand everywhere else, so it updates for free.
  function mergeLotIntoPrevious(lotId: string) {
    const idx = submission.lots.findIndex((l) => l.id === lotId)
    if (idx <= 0) return
    mergeLots([submission.lots[idx - 1].id, lotId])
  }

  /** Fusionne plusieurs lots (n'importe lesquels) dans celui qui est le plus haut dans la liste. */
  function mergeLots(ids: string[]) {
    const chosen = submission.lots.filter((l) => ids.includes(l.id))
    if (chosen.length < 2) return
    const [base, ...others] = chosen

    const mergedSuppliers = [...base.suppliers]
    const mergedFollowUp = [...base.followUp]
    for (const o of others) {
      for (const s of o.suppliers) {
        if (!mergedSuppliers.some((x) => x.supplierId === s.supplierId)) mergedSuppliers.push(s)
      }
      for (const f of o.followUp) {
        if (!mergedFollowUp.some((x) => x.supplierId === f.supplierId)) mergedFollowUp.push(f)
      }
    }

    const mergedRaw: Lot = {
      ...base,
      pages: Array.from(new Set(chosen.flatMap((l) => l.pages))).sort((a, b) => a - b),
      positionCount: chosen.reduce((n, l) => n + l.positionCount, 0),
      zoneIds: chosen.flatMap((l) => l.zoneIds),
      categories: Array.from(new Set(chosen.flatMap((l) => l.categories))),
      suppliers: mergedSuppliers,
      followUp: mergedFollowUp,
      redactions: chosen.flatMap((l) => l.redactions ?? []),
    }
    // un même fournisseur présent dans plusieurs lots (même sous des catégories différentes) n'est gardé qu'une fois
    const merged = dedupeLotSuppliers(mergedRaw)
    const { subject, body } = buildLotEmail(merged, submission.info)
    merged.emailSubject = subject
    merged.emailBody = body
    merged.emailGeneratedAt = new Date().toISOString()

    const dropIds = new Set(others.map((l) => l.id))
    onUpdate({
      ...submission,
      lots: submission.lots.map((l) => (l.id === base.id ? merged : l)).filter((l) => !dropIds.has(l.id)),
    })
  }

  const heterogeneityByLot = useMemo(() => {
    const map = new Map<string, ReturnType<typeof detectLotHeterogeneity>>()
    for (const lot of submission.lots) {
      const texts = submission.zones.filter((z) => lot.zoneIds.includes(z.id)).map((z) => z.text)
      map.set(lot.id, detectLotHeterogeneity(texts))
    }
    return map
  }, [submission.lots, submission.zones])

  // A lot's stored emailSubject/emailBody is only ever a draft until the lot is actually sent -
  // regenerating it here at the point of use (rather than only reacting to "Informations du
  // chantier" edits) is what guarantees the acheteur always sees/sends the current chantier info
  // even if the info was filled in during an earlier session, before a deploy, or without
  // triggering a change event on the form. Nothing is lost by doing this: a pre-send lot's stored
  // body is never a manual edit (those only get persisted by EmailPreviewModal's onSent), so
  // there is no draft to accidentally overwrite. Once sent, the stored body is a historical record
  // and is left untouched.
  function freshEmail(lot: Lot): { subject: string; body: string } {
    if (lot.followUp.some((f) => f.status === 'envoye')) {
      return { subject: lot.emailSubject ?? '', body: lot.emailBody ?? '' }
    }
    return buildLotEmail(lot, submission.info)
  }

  async function sendLot(lot: Lot) {
    const included = lot.suppliers.filter((s) => s.status !== 'ignore' && s.email)
    const { subject, body } = freshEmail(lot)
    setSendingLotId(lot.id)
    setSendResult((prev) => ({ ...prev, [lot.id]: { ok: false } }))
    try {
      await sendLotEmailNow({
        submission,
        lot,
        // A lot's suppliers can include the same company more than once - suppliersSeed.json
        // stores one row per (supplier, category) pair, so a multi-category lot can match the
        // same physical company/email under several distinct supplierIds.
        bcc: [...new Set(included.map((s) => s.email))],
        subject,
        body,
      })
      setSendResult((prev) => ({ ...prev, [lot.id]: { ok: true } }))
      const today = new Date().toISOString().slice(0, 10)
      const includedIds = new Set(included.map((s) => s.supplierId))
      updateLot(lot.id, {
        followUp: lot.followUp.map((f) =>
          includedIds.has(f.supplierId) ? { ...f, status: 'envoye' as const, sentDate: f.sentDate ?? today } : f,
        ),
      })
    } catch (err) {
      setSendResult((prev) => ({
        ...prev,
        [lot.id]: { ok: false, error: err instanceof Error ? err.message : "Échec de l'envoi" },
      }))
    } finally {
      setSendingLotId(null)
    }
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-slate-500">
        Fournisseurs proposés par lot, prêts à recevoir la consultation. Décochez ceux à ne pas solliciter cette
        fois-ci - ils restent dans la base, juste exclus de cet envoi. Le suivi des offres se fait ensuite dans
        l'onglet Suivi.
      </p>

      <div className="flex items-center gap-3 flex-wrap text-sm text-slate-600">
        <span>
          {submission.lots.filter((l) => l.validated).length}/{submission.lots.length} liste(s) de fournisseurs validée(s) — l'onglet « 3. Envoi par fournisseur » regroupe ensuite les envois (par lot ou par fournisseur).
        </span>
        <button
          className="btn-secondary !py-1"
          disabled={submission.lots.every((l) => l.validated)}
          onClick={() => onUpdate({ ...submission, lots: submission.lots.map((l) => ({ ...l, validated: true })) })}
        >
          ✓ Tout valider
        </button>
        <button
          className="btn-secondary !py-1"
          title="Vue compacte : déplacer un lot loin dans la liste, grouper plusieurs lots, supprimer un lot"
          onClick={() => setReorderOpen(true)}
        >
          ↕ Réorganiser / grouper les lots
        </button>
      </div>

      <details className="card !p-3">
        <summary className="cursor-pointer text-sm text-slate-500">
          Cas exceptionnel : corriger les lots avec une grille rédigée à la main (Excel)
        </summary>
        <div className="mt-3 flex items-center gap-3 flex-wrap">
        <label className={`btn-secondary cursor-pointer ${importBusy ? 'opacity-50 pointer-events-none' : ''}`}>
            ⭱ Importer une grille rédigée à la main (Excel)
            <input
              type="file"
              accept=".xlsx"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (f) importGrid(f)
              }}
            />
          </label>
          <span className="text-xs text-slate-500">
            {importMsg || "Facultatif : les lots et fournisseurs sont déjà proposés automatiquement d'après le PDF."}
          </span>
        </div>
      </details>

      <GridView submission={submission} mode="brut" />

      {!submission.pdfData && (
        <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          ⚠ PDF d'origine introuvable sur le serveur : ré-importez-le dans l'onglet Extraction. Les envois sont bloqués tant qu'il manque.
        </p>
      )}

      {submission.lots.map((lot, idx) => {
        const heterogeneity = heterogeneityByLot.get(lot.id)
        const included = lot.suppliers.filter((s) => s.status !== 'ignore')
        return (
          <div key={lot.id}>
            {draggingLotId && draggingLotId !== lot.id && dropIndex === idx && (
              <div className="h-1 rounded bg-indigo-400 mb-2" />
            )}
            <div
              ref={(el) => {
                if (el) lotElsRef.current.set(lot.id, el)
                else lotElsRef.current.delete(lot.id)
              }}
              className={`card overflow-x-auto ${draggingLotId === lot.id ? 'opacity-40' : ''}`}
            >
            <div className="flex items-center gap-2 mb-3 flex-wrap">
              <LotDragHandle
                onDragStart={() => setDraggingLotId(lot.id)}
                onDragMove={handleLotDragMove}
                onDragEnd={handleLotDragEnd}
              />
              <button
                className="text-slate-400 hover:text-slate-700 disabled:opacity-30 text-sm leading-none"
                title="Monter ce lot d'un cran"
                disabled={idx === 0}
                onClick={() => moveLot(idx, idx - 1)}
              >
                ▲
              </button>
              <button
                className="text-slate-400 hover:text-slate-700 disabled:opacity-30 text-sm leading-none"
                title="Descendre ce lot d'un cran"
                disabled={idx === submission.lots.length - 1}
                onClick={() => moveLot(idx, idx + 1)}
              >
                ▼
              </button>
              <button
                title="Voir le PDF et la zone détectée pour ce lot"
                className="text-slate-400 hover:text-indigo-600 text-lg leading-none"
                onClick={() => setPreviewLot(lot)}
                disabled={!submission.pdfData}
              >
                🔍
              </button>
              <h3 className="font-semibold text-slate-800">
                CFC {lot.cfcCode} — {lot.title}
              </h3>
              <span className="px-2 py-0.5 rounded-full text-xs bg-green-100 text-green-700">
                {lot.validated ? 'Validé' : 'Proposé'}
              </span>
              <span className="text-xs text-slate-500">
                {lot.prestationType === 'fourniture' ? 'Fourniture' : 'Fourniture + pose'} · {included.length}/
                {lot.suppliers.length} fournisseur(s) sélectionné(s)
              </span>
              <span className="text-xs text-slate-400">pages {lot.pages.join(', ')}</span>
              {idx > 0 && (
                <label className="flex items-center gap-1 text-xs text-slate-500 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={false}
                    onChange={(e) => e.target.checked && mergeLotIntoPrevious(lot.id)}
                  />
                  Grouper avec le lot précédent
                </label>
              )}
              <div className="flex gap-2 ml-auto">
                <button
                  className="btn-secondary !py-1 !text-red-600"
                  title="Supprimer ce lot (mal identifié)"
                  onClick={() => deleteLot(lot.id)}
                >
                  🗑 Supprimer
                </button>
                <button
                  className={`!py-1 ${lot.validated ? 'btn-secondary' : 'btn-primary'}`}
                  title="Valider la liste de fournisseurs de ce lot : le lot devient disponible pour l'onglet « Envoi par fournisseur »"
                  onClick={() => updateLot(lot.id, { validated: !lot.validated })}
                >
                  {lot.validated ? '↩ Dévalider' : '✓ Valider la liste'}
                </button>
                <button
                  className="btn-primary !py-1"
                  disabled={sendingLotId === lot.id || included.every((s) => !s.email) || !lot.emailSubject || !submission.pdfData}
                  title={
                    !submission.pdfData
                      ? "PDF d'origine introuvable : ré-importez-le dans l'onglet Extraction"
                      : !lot.emailSubject
                        ? "Aucun e-mail préparé pour ce lot"
                        : undefined
                  }
                  onClick={() => sendLot(lot)}
                >
                  🚀 {sendingLotId === lot.id ? 'Envoi...' : 'Envoyer ce lot'}
                </button>
                <button
                  className="btn-secondary !py-1"
                  disabled={!lot.emailSubject}
                  title={!lot.emailSubject ? "Aucun e-mail préparé pour ce lot" : undefined}
                  onClick={() => setPreviewEmailLot(lot)}
                >
                  👁 Prévisualiser
                </button>
              </div>
            </div>

            {sendResult[lot.id]?.ok && (
              <p className="text-sm text-green-600 mb-3">✅ E-mail envoyé à {included.length} fournisseur(s).</p>
            )}
            {sendResult[lot.id]?.error && <p className="text-sm text-red-600 mb-3">⚠ {sendResult[lot.id].error}</p>}

            {heterogeneity && (
              <p className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
                ⚠️ Ce lot semble mélanger des produits différents ({heterogeneity.categories.join(', ')}) — vérifiez
                s'il ne faudrait pas le scinder.{' '}
                <button className="underline" onClick={() => onEditLot(lot.id)}>
                  Vérifier / scinder
                </button>
              </p>
            )}

            {lot.suppliers.length === 0 ? (
              <p className="text-sm text-slate-400 mb-2">Aucun fournisseur trouvé automatiquement pour ce lot.</p>
            ) : (
              <table className="w-full text-sm min-w-[500px] mb-3">
                <thead>
                  <tr className="text-left text-slate-500 border-b border-slate-200">
                    <th className="py-1.5 pr-2">Fournisseur</th>
                    <th className="py-1.5 pr-2">Email</th>
                    <th className="py-1.5 pr-2 text-center">Envoi</th>
                  </tr>
                </thead>
                <tbody>
                  {lot.suppliers.map((s) => (
                    <tr key={s.supplierId} className="border-b border-slate-100">
                      <td className="py-1.5 pr-2">
                        {s.name}
                        {categoryById.get(s.supplierId) && (
                          <span className="ml-2 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-xs whitespace-nowrap">
                            {categoryById.get(s.supplierId)}
                          </span>
                        )}
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          className={`input !py-1 ${s.email ? '' : 'border-amber-400'}`}
                          placeholder="adresse@exemple.ch"
                          value={s.email}
                          onChange={(e) => updateSupplierEmail(lot, s.supplierId, e.target.value)}
                        />
                      </td>
                      <td className="py-1.5 pr-2 text-center">
                        <input
                          type="checkbox"
                          checked={s.status !== 'ignore'}
                          onChange={(e) => toggleSend(lot, s.supplierId, e.target.checked)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <SupplierSearchAdd
              lot={lot}
              suppliers={suppliers}
              query={searchByLot[lot.id] ?? ''}
              onQueryChange={(q) => setSearchByLot((prev) => ({ ...prev, [lot.id]: q }))}
              onAdd={(s) => addSupplierToLot(lot, s)}
              onCreate={(data) => createSupplierForLot(lot, data)}
            />
            </div>
          </div>
        )
      })}
      {draggingLotId && dropIndex === submission.lots.length && (
        <div className="h-1 rounded bg-indigo-400" />
      )}

      {addingLot ? (
        <div className="card space-y-3">
          <h3 className="font-semibold text-slate-800">＋ Ajouter un lot manuellement</h3>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="text-sm md:col-span-2">
              Intitulé du lot
              <input className="input mt-1" value={newLot.title} onChange={(e) => setNewLot({ ...newLot, title: e.target.value })} placeholder="ex. 856 Forages à la carotteuse" />
            </label>
            <label className="text-sm">
              CFC (optionnel)
              <input className="input mt-1" value={newLot.cfc} onChange={(e) => setNewLot({ ...newLot, cfc: e.target.value })} placeholder="ex. 211.4" />
            </label>
            <label className="text-sm">
              Prestation
              <select className="input mt-1" value={newLot.prestation} onChange={(e) => setNewLot({ ...newLot, prestation: e.target.value as PrestationType })}>
                <option value="fourniture">Fourniture</option>
                <option value="fourniture_pose">Fourniture + pose</option>
              </select>
            </label>
            <label className="text-sm md:col-span-2">
              Pages du PDF
              <input className="input mt-1" value={newLot.pages} onChange={(e) => setNewLot({ ...newLot, pages: e.target.value })} placeholder="ex. 12, 14-16" />
            </label>
          </div>
          {newLotError && <p className="text-sm text-red-600">⚠ {newLotError}</p>}
          <div className="flex gap-2">
            <button className="btn-primary" onClick={addManualLot}>Créer le lot</button>
            <button className="btn-secondary" onClick={() => { setAddingLot(false); setNewLotError(null) }}>Annuler</button>
          </div>
          <p className="text-xs text-slate-500">Les catégories et fournisseurs sont proposés d'après l'intitulé, comme pour un lot détecté ; tout reste modifiable ensuite.</p>
        </div>
      ) : (
        <button className="btn-secondary" onClick={() => setAddingLot(true)} disabled={!submission.pdfData}>
          ＋ Ajouter un lot manuellement
        </button>
      )}

      {submission.lots.length === 0 && (
        <p className="text-slate-500 text-sm">Aucun lot — importez un PDF dans l'onglet 1.</p>
      )}

      {reorderOpen && (
        <ReorderLotsModal
          lots={submission.lots}
          onMove={moveLot}
          onMerge={mergeLots}
          onDelete={deleteLot}
          onClose={() => setReorderOpen(false)}
        />
      )}

      {previewLot && submission.pdfData && (
        <PdfPreviewModal
          lot={submission.lots.find((l) => l.id === previewLot.id) ?? previewLot}
          pdfData={submission.pdfData}
          onClose={() => setPreviewLot(null)}
          onRedactionsChange={(redactions) => updateLot(previewLot.id, { redactions })}
          onPagesChange={(pages) => updateLot(previewLot.id, { pages })}
          excelEditor={excelEditorFor(previewLot.id)}
        />
      )}

      {previewEmailLot &&
        (() => {
          const included = previewEmailLot.suppliers.filter((s) => s.status !== 'ignore' && s.email)
          const { subject, body } = freshEmail(previewEmailLot)
          return (
            <EmailPreviewModal
              lot={submission.lots.find((l) => l.id === previewEmailLot.id) ?? previewEmailLot}
              onRedactionsChange={(redactions) => updateLot(previewEmailLot.id, { redactions })}
              onPagesChange={(pages) => updateLot(previewEmailLot.id, { pages })}
              excelEditor={excelEditorFor(previewEmailLot.id)}
              submission={submission}
              initialSubject={subject}
              initialBody={body}
              bcc={[...new Set(included.map((s) => s.email))]}
              onClose={() => setPreviewEmailLot(null)}
              onSent={(subject, body) => {
                const today = new Date().toISOString().slice(0, 10)
                const includedIds = new Set(included.map((s) => s.supplierId))
                updateLot(previewEmailLot.id, {
                  emailSubject: subject,
                  emailBody: body,
                  followUp: previewEmailLot.followUp.map((f) =>
                    includedIds.has(f.supplierId)
                      ? { ...f, status: 'envoye' as const, sentDate: f.sentDate ?? today }
                      : f,
                  ),
                })
                setSendResult((prev) => ({ ...prev, [previewEmailLot.id]: { ok: true } }))
                setPreviewEmailLot(null)
              }}
            />
          )
        })()}
    </div>
  )
}

// Starts a drag only after a deliberate long-press (not a plain tap or a scroll gesture) -
// distinguishing the two matters most on touch devices, where a finger landing on the handle to
// scroll the page must not be hijacked into a reorder. Pointer capture on the handle itself means
// the drag keeps tracking correctly even once the finger has moved well past the handle's own
// bounds, for both touch and mouse.
function LotDragHandle({
  onDragStart,
  onDragMove,
  onDragEnd,
}: {
  onDragStart: () => void
  onDragMove: (clientY: number) => void
  onDragEnd: () => void
}) {
  const longPressTimer = useRef<number | null>(null)
  const isDragging = useRef(false)
  const startPos = useRef({ x: 0, y: 0 })

  function clearLongPressTimer() {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  function handlePointerDown(e: React.PointerEvent<HTMLButtonElement>) {
    startPos.current = { x: e.clientX, y: e.clientY }
    e.currentTarget.setPointerCapture(e.pointerId)
    longPressTimer.current = window.setTimeout(() => {
      isDragging.current = true
      onDragStart()
    }, 350)
  }

  function handlePointerMove(e: React.PointerEvent<HTMLButtonElement>) {
    if (isDragging.current) {
      e.preventDefault()
      onDragMove(e.clientY)
      return
    }
    const dx = Math.abs(e.clientX - startPos.current.x)
    const dy = Math.abs(e.clientY - startPos.current.y)
    if (dx > 8 || dy > 8) clearLongPressTimer()
  }

  function handlePointerUp() {
    clearLongPressTimer()
    if (isDragging.current) {
      isDragging.current = false
      onDragEnd()
    }
  }

  return (
    <button
      type="button"
      className="text-slate-300 hover:text-slate-500 cursor-grab active:cursor-grabbing text-lg leading-none px-1 touch-none select-none"
      title="Maintenir appuyé puis glisser pour déplacer ce lot (utile pour le rapprocher d'un lot à regrouper)"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      ⠿
    </button>
  )
}

// Recherche dans toute la base fournisseurs (pas seulement la catégorie du lot) + création d'un
// nouveau fournisseur directement ici (formulaire en ligne, sans changer de page).
function SupplierSearchAdd({
  lot,
  suppliers,
  query,
  onQueryChange,
  onAdd,
  onCreate,
}: {
  lot: Lot
  suppliers: SupplierRecord[]
  query: string
  onQueryChange: (q: string) => void
  onAdd: (s: SupplierRecord) => void
  onCreate: (data: { name: string; email: string; category: string }) => Promise<void>
}) {
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState({ name: '', email: '', category: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const listId = `cat-list-${lot.id}`

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q.length < 2) return []
    return suppliers
      .filter((s) => supplierMatchesQuery(s, q) && !lot.suppliers.some((x) => x.supplierId === s.id || companyKey(x.name) === companyKey(s.name)))
      .slice(0, 15)
  }, [query, suppliers, lot.suppliers])

  function openForm() {
    setForm({ name: query.trim(), email: '', category: lot.categories[0] ?? '' })
    setError('')
    setCreating(true)
  }

  async function submit() {
    const email = form.email.trim()
    if (!form.name.trim()) return setError('Le nom est obligatoire.')
    if (email && !email.split(/[,;\s]+/).filter(Boolean).every((a) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a))) {
      return setError('Adresse e-mail invalide.')
    }
    if (suppliers.some((s) => companyKey(s.name) === companyKey(form.name))) {
      return setError('Ce fournisseur existe déjà dans la base : recherchez-le par son nom.')
    }
    setBusy(true)
    try {
      await onCreate(form)
      setCreating(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-1">
      <input
        className="input"
        placeholder="Rechercher un fournisseur à ajouter (nom, famille, produit)..."
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
      />
      {query.trim().length >= 2 && matches.length > 0 && (
        <div className="space-y-1.5 mt-2">
          {matches.map((s) => (
            <div key={s.id} className="flex items-center justify-between text-sm bg-slate-50 rounded px-3 py-1.5">
              <span>
                <strong>{s.name}</strong> · {s.category}
                {s.nature ? ` · ${s.nature}` : ''} · {s.email || "pas d'e-mail enregistré"}
              </span>
              <button className="btn-secondary !py-1" onClick={() => onAdd(s)}>
                Ajouter
              </button>
            </div>
          ))}
        </div>
      )}
      {!creating && (
        <p className="text-sm text-slate-400 mt-2">
          {query.trim().length >= 2 && matches.length === 0 ? `Aucun fournisseur trouvé pour « ${query} ». ` : ''}
          <button className="underline text-indigo-600" onClick={openForm}>
            ＋ Nouveau fournisseur
          </button>
        </p>
      )}
      {creating && (
        <div className="mt-2 p-3 rounded border border-indigo-200 bg-indigo-50/40">
          <div className="grid grid-cols-3 gap-2">
            <input className="input" placeholder="Nom du fournisseur" autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <input className="input" placeholder="E-mail(s) de commande" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            <input className="input" list={listId} placeholder="Catégorie" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} />
            <datalist id={listId}>
              {ALL_CATEGORIES.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </div>
          {error && <p className="text-sm text-red-600 mt-2">{error}</p>}
          <div className="flex gap-2 mt-2">
            <button className="btn-primary !py-1" onClick={submit} disabled={busy}>
              {busy ? 'Ajout…' : 'Ajouter à la base et à ce lot'}
            </button>
            <button className="btn-secondary !py-1" onClick={() => setCreating(false)}>
              Annuler
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
