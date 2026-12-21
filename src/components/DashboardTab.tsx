import { useId, useMemo, useState } from 'react'
import type { FollowUpEntry, Lot, LotPosition, Submission } from '../types'
import { uid } from '../types'
import { deleteOfferFile, offerFileUrl, uploadOfferFile } from '../storage'
import { extractAmountFromPdf } from '../pdf/extractAmount'
import { detectLotHeterogeneity } from '../data/categorize'
import GridView from './GridView'
import { exportTrackingGrid, hasGridData } from '../export/trackingGrid'
import { generateTcoWorkbook, tcoFilename } from '../tco/generateTco'
import { runTcoAgent } from '../tco/runTcoAgent'
import { exportTcoExcel } from '../export/tcoExcel'
import PdfPreviewModal from './PdfPreviewModal'
import RelanceModal, { type RelanceTarget } from './RelanceModal'

// Adresse du projet Claude « AGENT TCO » (variable Railway VITE_AGENT_TCO_URL, lue à la construction du site).
const AGENT_TCO_URL = (import.meta.env.VITE_AGENT_TCO_URL as string | undefined)?.trim() || ''

// Fournisseur à qui la consultation a réellement été envoyée (statut Envoyé, ou date d'envoi saisie
// pour un envoi fait hors de l'outil).
function sentFollowUp(lot: Lot): FollowUpEntry[] {
  return lot.followUp.filter((f) => f.status === 'envoye' || !!f.sentDate)
}

export default function DashboardTab({
  submission,
  onUpdate,
  onEditLot,
}: {
  submission: Submission
  onUpdate: (s: Submission) => void
  onEditLot: (lotId: string) => void
}) {
  const [uploadingKey, setUploadingKey] = useState<string | null>(null)
  const [previewLot, setPreviewLot] = useState<Lot | null>(null)
  // Relance en masse : fournisseurs cochés (clé `lotId|supplierId`).
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [relanceSnapshot, setRelanceSnapshot] = useState<RelanceTarget[] | null>(null)
  const [generatingTcoId, setGeneratingTcoId] = useState<string | null>(null)
  const [tcoStatus, setTcoStatus] = useState('')

  function updateLot(id: string, patch: Partial<Lot>) {
    onUpdate({ ...submission, lots: submission.lots.map((l) => (l.id === id ? { ...l, ...patch } : l)) })
  }

  function updateFollowUp(lotId: string, supplierId: string, patch: Partial<FollowUpEntry>) {
    const lot = submission.lots.find((l) => l.id === lotId)
    if (!lot) return
    updateLot(lotId, {
      followUp: lot.followUp.map((f) => (f.supplierId === supplierId ? { ...f, ...patch } : f)),
    })
  }

  // Dropping the supplier's offer stores the file server-side and, when it's a PDF, tries to
  // pick out the quote's total automatically so "Montant estimé" doesn't have to be retyped by
  // hand - it stays a plain editable field afterwards for whenever the heuristic misses.
  async function handleOfferFile(lotId: string, supplierId: string, file: File) {
    const key = `${lotId}:${supplierId}`
    setUploadingKey(key)
    try {
      const fileId = uid()
      await uploadOfferFile(submission.id, fileId, file)
      const patch: Partial<FollowUpEntry> = { offerFileId: fileId, offerFileName: file.name }
      if (file.type === 'application/pdf') {
        const amount = await extractAmountFromPdf(await file.arrayBuffer())
        if (amount) patch.estimatedAmount = amount
      }
      updateFollowUp(lotId, supplierId, patch)
    } catch (err) {
      alert(err instanceof Error ? err.message : "Échec de l'envoi du fichier")
    } finally {
      setUploadingKey(null)
    }
  }

  async function handleRemoveOffer(lotId: string, supplierId: string, fileId: string) {
    try {
      await deleteOfferFile(submission.id, fileId)
    } catch {
      // The reference is cleared locally regardless - a stray blob server-side isn't worth blocking on.
    }
    updateFollowUp(lotId, supplierId, { offerFileId: undefined, offerFileName: undefined })
  }

  // Flags lots the agent grouped together that actually mix distinct product categories - worth a
  // manual look before the automatically-picked suppliers go out.
  const heterogeneityByLot = useMemo(() => {
    const map = new Map<string, ReturnType<typeof detectLotHeterogeneity>>()
    for (const lot of submission.lots) {
      const texts = submission.zones.filter((z) => lot.zoneIds.includes(z.id)).map((z) => z.text)
      map.set(lot.id, detectLotHeterogeneity(texts))
    }
    return map
  }, [submission.lots, submission.zones])

  /** Ouvre l'e-mail de relance (fournisseur en « À », le calculateur en copie « Cc » pour garder une trace)
   *  et date la relance. */
  function relance(lotId: string, supplierId: string) {
    const lot = submission.lots.find((l) => l.id === lotId)
    const f = lot?.followUp.find((x) => x.supplierId === supplierId)
    updateFollowUp(lotId, supplierId, { relanceDate: new Date().toISOString().slice(0, 10) })
    if (!lot || !f) return
    const info = submission.info
    const projet = info.projectName || submission.name
    const subject = `RELANCE – Demande de prix – ${projet} – CFC ${lot.cfcCode} ${lot.title}`
    const body = [
      'Bonjour,',
      '',
      `Sauf erreur de notre part, nous n'avons pas encore reçu votre offre pour la demande de prix « ${lot.title} » (CFC ${lot.cfcCode}) du projet ${projet}${f.sentDate ? `, envoyée le ${f.sentDate}` : ''}.`,
      info.deadline ? `Nous vous remercions de nous la faire parvenir d'ici le ${info.deadline}.` : 'Nous vous remercions de nous la faire parvenir dans les meilleurs délais.',
      "Si vous ne souhaitez pas remettre d'offre, merci de nous en informer.",
      '',
      'Meilleures salutations,',
      info.calculatorName,
      info.calculatorPhone,
    ].join('\n')
    const cc = info.calculatorEmail ? `&cc=${encodeURIComponent(info.calculatorEmail)}` : ''
    window.location.href = `mailto:${encodeURIComponent(f.email)}?subject=${encodeURIComponent(subject)}${cc}&body=${encodeURIComponent(body)}`
  }

  const selKey = (lotId: string, supplierId: string) => `${lotId}|${supplierId}`
  const hasOffer = (f: FollowUpEntry) => !!(f.offeredAmount || f.returnDate || f.offerFileId)

  function toggleSelected(lotId: string, supplierId: string, checked: boolean) {
    setSelected((prev) => {
      const n = new Set(prev)
      if (checked) n.add(selKey(lotId, supplierId))
      else n.delete(selKey(lotId, supplierId))
      return n
    })
  }

  /** Coche/décoche tout un lot ; « sans offre » = uniquement ceux dont l'offre n'est pas encore reçue. */
  function selectLot(lot: Lot, mode: 'pending' | 'none') {
    setSelected((prev) => {
      const n = new Set(prev)
      for (const f of lot.followUp) {
        const k = selKey(lot.id, f.supplierId)
        if (mode === 'none') n.delete(k)
        else if (!hasOffer(f)) n.add(k)
      }
      return n
    })
  }

  const relanceTargets: RelanceTarget[] = submission.lots.flatMap((l) =>
    sentFollowUp(l)
      .filter((f) => selected.has(selKey(l.id, f.supplierId)))
      .map((entry) => ({ lot: l, entry })),
  )

  /** Date « relancé » des envois réussis, en UNE seule mise à jour (sinon chaque lot écraserait la précédente). */
  function markRelanced(keys: string[]) {
    const today = new Date().toISOString().slice(0, 10)
    const set = new Set(keys)
    onUpdate({
      ...submission,
      lots: submission.lots.map((l) => ({
        ...l,
        followUp: l.followUp.map((f) => (set.has(selKey(l.id, f.supplierId)) ? { ...f, relanceDate: today } : f)),
      })),
    })
    setSelected((prev) => {
      const n = new Set(prev)
      keys.forEach((k) => n.delete(k))
      return n
    })
  }

  /** Case « Reçu » : coche sans exiger de fichier ; la date de retour passe au jour (modifiable). */
  function toggleReceived(lotId: string, supplierId: string, checked: boolean) {
    updateFollowUp(lotId, supplierId, {
      returnDate: checked ? new Date().toISOString().slice(0, 10) : '',
    })
  }

  function setRetained(lotId: string, supplierId: string) {
    const lot = submission.lots.find((l) => l.id === lotId)
    if (!lot) return
    updateLot(lotId, {
      followUp: lot.followUp.map((f) => ({ ...f, retained: f.supplierId === supplierId })),
    })
  }

  function exportCsv() {
    const rows = [
      ['Lot', 'CFC', 'Fournisseur', 'Email', 'Statut', 'Date envoi', 'Date relance', 'Montant estimé', 'Montant offert', 'Conforme', 'Date retour', 'Notes', 'Retenu'],
    ]
    for (const lot of submission.lots) {
      for (const f of sentFollowUp(lot)) {
        rows.push([
          lot.title,
          lot.cfcCode,
          f.name,
          f.email,
          f.status,
          f.sentDate ?? '',
          f.relanceDate ?? '',
          f.estimatedAmount ?? '',
          f.offeredAmount ?? '',
          f.conforme ? 'oui' : 'non',
          f.returnDate ?? '',
          f.notes ?? '',
          f.retained ? 'oui' : 'non',
        ])
      }
    }
    const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\n')
    downloadBlob(csv, `${submission.info.projectName || 'soumission'}-suivi.csv`, 'text/csv')
  }

  async function handleTrackingGrid() {
    try {
      await exportTrackingGrid(submission)
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Échec de la génération du tableau de suivi')
    }
  }

  async function handleGenerateTco(lot: Lot) {
    setGeneratingTcoId(lot.id)
    try {
      if (lot.followUp.some((f) => f.offerFileId)) {
        // Offres jointes : l'agent acheteur les lit et produit le TCO synthétique (format de référence).
        const tco = await runTcoAgent(lot, submission, setTcoStatus)
        await exportTcoExcel(tco, tcoFilename(lot))
      } else {
        // Aucune offre jointe : comparatif de suivi simple, à partir des montants saisis.
        downloadBlobFile(await generateTcoWorkbook(lot, submission), tcoFilename(lot))
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Échec de la génération du TCO')
    } finally {
      setGeneratingTcoId(null)
      setTcoStatus('')
    }
  }

  function exportJson() {
    const { pdfData: _pdfData, ...rest } = submission
    downloadBlob(JSON.stringify(rest, null, 2), `${submission.info.projectName || 'soumission'}.json`, 'application/json')
  }

  return (
    <div className="space-y-6">
      <div className="card">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <Field label="Statut d'avancement">
            <select
              className="input"
              value={submission.info.progressStatus}
              onChange={(e) =>
                onUpdate({ ...submission, info: { ...submission.info, progressStatus: e.target.value as any } })
              }
            >
              <option value="en_cours">En cours</option>
              <option value="termine">Terminé</option>
              <option value="annule">Annulé</option>
            </select>
          </Field>
          <Field label="Statut d'approbation">
            <select
              className="input"
              value={submission.info.approvalStatus}
              onChange={(e) =>
                onUpdate({ ...submission, info: { ...submission.info, approvalStatus: e.target.value as any } })
              }
            >
              <option value="en_attente">En attente</option>
              <option value="approuve">Approuvé</option>
              <option value="refuse">Refusé</option>
            </select>
          </Field>
        </div>
        <div className="mt-4">
          <GridView submission={submission} mode="final" />
        </div>
        <div className="flex gap-2 mt-4">
          <button
            className="btn-primary"
            disabled={!hasGridData(submission)}
            title={hasGridData(submission) ? '' : "Aucun lot n'a de fournisseur"}
            onClick={handleTrackingGrid}
          >
            ⭳ Générer le tableau de suivi (Excel)
          </button>
          <button className="btn-secondary" onClick={exportCsv}>
            ⭳ Exporter en CSV
          </button>
          <button className="btn-secondary" onClick={exportJson}>
            ⭳ Exporter tout (JSON, sans fichiers joints)
          </button>
        </div>
      </div>

      {submission.lots.map((fullLot) => {
        // Le suivi ne concerne que les fournisseurs à qui la consultation a été envoyée.
        const lot = { ...fullLot, followUp: sentFollowUp(fullLot) }
        const heterogeneity = heterogeneityByLot.get(lot.id)
        return (
        <div key={lot.id} className="card overflow-x-auto">
          <div className="flex items-center gap-2 mb-3 flex-wrap">
            <button
              title="Voir le PDF et la zone détectée pour ce lot"
              className="text-slate-400 hover:text-indigo-600 text-lg leading-none"
              onClick={() => setPreviewLot(fullLot)}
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
              {lot.prestationType === 'fourniture' ? 'Fourniture' : 'Fourniture + pose'} · {lot.followUp.length} fournisseur(s) sollicité(s) ·{' '}
              {lot.followUp.filter((f) => f.offeredAmount || f.returnDate || f.offerFileId).length}/{lot.followUp.length} offre(s) reçue(s)
            </span>
            <span className="text-xs text-slate-400">pages {lot.pages.join(', ')}</span>
            <div className="flex gap-2 ml-auto">
              {lot.followUp.length > 0 && (
                <button
                  className="btn-secondary !py-1"
                  title="Coche les fournisseurs de ce lot dont l'offre n'est pas encore reçue, pour une relance en masse"
                  onClick={() => selectLot(lot, 'pending')}
                >
                  ☑ Cocher ceux sans offre
                </button>
              )}
              <button
                className="btn-secondary !py-1"
                disabled={lot.followUp.length === 0 || generatingTcoId === lot.id}
                title={lot.followUp.length === 0 ? 'Aucun fournisseur sollicité pour ce lot' : undefined}
                onClick={() => handleGenerateTco(lot)}
              >
                📊 {generatingTcoId === lot.id ? tcoStatus || 'Génération...' : 'Générer un TCO'}
              </button>
              {AGENT_TCO_URL && (
                <a className="btn-secondary !py-1" href={AGENT_TCO_URL} target="_blank" rel="noopener noreferrer">
                  🤖 Agent TCO
                </a>
              )}
              <button className="btn-secondary !py-1" onClick={() => onEditLot(lot.id)}>
                ✎ Modifier fournisseurs / e-mail
              </button>
            </div>
          </div>

          {heterogeneity && (
            <p className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
              ⚠️ Ce lot semble mélanger des produits différents ({heterogeneity.categories.join(', ')}) — vérifiez
              s'il ne faudrait pas le scinder.{' '}
              <button className="underline" onClick={() => onEditLot(lot.id)}>
                Vérifier / scinder
              </button>
            </p>
          )}

          {lot.followUp.length === 0 ? (
            <p className="text-sm text-slate-400">
              {fullLot.followUp.length === 0
                ? 'Aucun fournisseur trouvé automatiquement pour ce lot — '
                : "Aucun fournisseur sollicité pour l'instant : ils apparaissent ici une fois la consultation envoyée — "}
              <button className="underline" onClick={() => onEditLot(lot.id)}>
                {fullLot.followUp.length === 0 ? 'ouvrez-le pour en ajouter manuellement' : 'ouvrir le lot'}
              </button>
              .
            </p>
          ) : (
            <table className="w-full text-sm min-w-[900px]">
              <thead>
                <tr className="text-left text-slate-500 border-b border-slate-200">
                  <th className="py-1.5 pr-2 w-6">
                    <input
                      type="checkbox"
                      title="Tout cocher / décocher pour la relance en masse"
                      checked={lot.followUp.every((f) => selected.has(selKey(lot.id, f.supplierId)))}
                      onChange={(e) => {
                        const all = e.target.checked
                        setSelected((prev) => {
                          const n = new Set(prev)
                          for (const f of lot.followUp) {
                            if (all) n.add(selKey(lot.id, f.supplierId))
                            else n.delete(selKey(lot.id, f.supplierId))
                          }
                          return n
                        })
                      }}
                    />
                  </th>
                  <th className="py-1.5 pr-2">Fournisseur</th>
                  <th className="py-1.5 pr-2">Statut</th>
                  <th className="py-1.5 pr-2">Date envoi</th>
                  <th className="py-1.5 pr-2">Relance</th>
                  <th className="py-1.5 pr-2">Offre reçue</th>
                  <th className="py-1.5 pr-2">Montant estimé (HT)</th>
                  <th className="py-1.5 pr-2">Montant offert (HT)</th>
                  <th className="py-1.5 pr-2">Délai</th>
                  <th className="py-1.5 pr-2">Validité offre</th>
                  <th className="py-1.5 pr-2">Conditions paiement</th>
                  <th className="py-1.5 pr-2">Conforme</th>
                  <th className="py-1.5 pr-2">Date retour</th>
                  <th className="py-1.5 pr-2">Notes</th>
                  <th className="py-1.5 pr-2">Retenu</th>
                </tr>
              </thead>
              <tbody>
                {lot.followUp.map((f) => (
                  <tr key={f.supplierId} className="border-b border-slate-100">
                    <td className="py-1.5 pr-2">
                      <input
                        type="checkbox"
                        checked={selected.has(selKey(lot.id, f.supplierId))}
                        onChange={(e) => toggleSelected(lot.id, f.supplierId, e.target.checked)}
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      {f.name}
                      <div className="text-xs text-slate-400">{f.email}</div>
                    </td>
                    <td className="py-1.5 pr-2">
                      <span className={`px-1.5 py-0.5 rounded text-xs ${f.status === 'envoye' ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600'}`}>
                        {f.status === 'envoye' ? 'Envoyé' : 'À envoyer'}
                      </span>
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        type="date"
                        className="input !py-1"
                        value={f.sentDate ?? ''}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { sentDate: e.target.value })}
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <button
                        className="btn-secondary !py-1"
                        title="Ouvre un e-mail de relance dans votre messagerie (pas d'envoi automatique) ; pour envoyer depuis la plateforme, cochez les fournisseurs"
                        onClick={() => relance(lot.id, f.supplierId)}
                      >
                        Relancer
                      </button>
                      {f.relanceDate && <div className="text-xs text-slate-400 mt-0.5">{f.relanceDate}</div>}
                    </td>
                    <td className="py-1.5 pr-2">
                      <label className="flex items-center gap-1 text-xs mb-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={!!f.returnDate}
                          onChange={(e) => toggleReceived(lot.id, f.supplierId, e.target.checked)}
                        />
                        Reçu
                      </label>
                      {f.returnDate && (
                        <input
                          type="date"
                          className="input !py-1 mb-1"
                          title="Date de réception (modifiable)"
                          value={/^\d{4}-\d{2}-\d{2}$/.test(f.returnDate) ? f.returnDate : ''}
                          onChange={(e) => updateFollowUp(lot.id, f.supplierId, { returnDate: e.target.value || new Date().toISOString().slice(0, 10) })}
                        />
                      )}
                      <OfferDropCell
                        fileName={f.offerFileName}
                        fileUrl={f.offerFileId ? offerFileUrl(submission.id, f.offerFileId) : undefined}
                        busy={uploadingKey === `${lot.id}:${f.supplierId}`}
                        onFile={(file) => handleOfferFile(lot.id, f.supplierId, file)}
                        onRemove={
                          f.offerFileId ? () => handleRemoveOffer(lot.id, f.supplierId, f.offerFileId!) : undefined
                        }
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input !py-1 w-24"
                        placeholder="CHF HT"
                        title="Toujours en HT - le comparatif compare systématiquement les montants hors taxe"
                        value={f.estimatedAmount ?? ''}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { estimatedAmount: e.target.value })}
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input !py-1 w-24"
                        placeholder="CHF HT"
                        title="Toujours en HT - le comparatif compare systématiquement les montants hors taxe"
                        value={f.offeredAmount ?? ''}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { offeredAmount: e.target.value })}
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input !py-1 w-24"
                        placeholder="8 semaines"
                        value={f.deliveryTime ?? ''}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { deliveryTime: e.target.value })}
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        type="date"
                        className="input !py-1"
                        value={f.offerValidUntil ?? ''}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { offerValidUntil: e.target.value })}
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input !py-1 w-28"
                        placeholder="30 jours net"
                        value={f.paymentTerms ?? ''}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { paymentTerms: e.target.value })}
                      />
                    </td>
                    <td className="py-1.5 pr-2 text-center">
                      <input
                        type="checkbox"
                        checked={f.conforme}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { conforme: e.target.checked })}
                      />
                      {!f.conforme && (
                        <input
                          className="input !py-1 w-28 mt-1"
                          placeholder="Motif"
                          value={f.nonConformityReason ?? ''}
                          onChange={(e) => updateFollowUp(lot.id, f.supplierId, { nonConformityReason: e.target.value })}
                        />
                      )}
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        type="date"
                        className="input !py-1"
                        value={f.returnDate ?? ''}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { returnDate: e.target.value })}
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input !py-1 w-32"
                        value={f.notes ?? ''}
                        onChange={(e) => updateFollowUp(lot.id, f.supplierId, { notes: e.target.value })}
                      />
                    </td>
                    <td className="py-1.5 pr-2 text-center">
                      <input
                        type="radio"
                        name={`retained-${lot.id}`}
                        checked={f.retained}
                        onChange={() => setRetained(lot.id, f.supplierId)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {lot.followUp.length > 0 && <PositionsGrid lot={lot} onUpdate={(patch) => updateLot(lot.id, patch)} />}
        </div>
        )
      })}

      {relanceTargets.length > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 bg-slate-900 text-white rounded-xl shadow-xl px-4 py-2.5 flex items-center gap-3 text-sm">
          <span>{relanceTargets.length} fournisseur(s) coché(s)</span>
          <button className="bg-indigo-500 hover:bg-indigo-400 rounded-lg px-3 py-1 font-medium" onClick={() => setRelanceSnapshot(relanceTargets)}>
            ✉️ Relancer la sélection
          </button>
          <button className="text-slate-300 hover:text-white" onClick={() => setSelected(new Set())}>
            Tout décocher
          </button>
        </div>
      )}

      {relanceSnapshot && (
        <RelanceModal
          targets={relanceSnapshot}
          info={submission.info}
          projet={submission.info.projectName || submission.name}
          onClose={() => setRelanceSnapshot(null)}
          onSent={markRelanced}
        />
      )}

      {previewLot && submission.pdfData && (
        <PdfPreviewModal lot={previewLot} pdfData={submission.pdfData} onClose={() => setPreviewLot(null)} />
      )}
    </div>
  )
}

function OfferDropCell({
  fileName,
  fileUrl,
  busy,
  onFile,
  onRemove,
}: {
  fileName?: string
  fileUrl?: string
  busy: boolean
  onFile: (file: File) => void
  onRemove?: () => void
}) {
  const [dragOver, setDragOver] = useState(false)
  const inputId = useId()

  return (
    <div
      className={`w-36 rounded border border-dashed px-2 py-1.5 text-xs transition-colors ${
        dragOver ? 'border-indigo-400 bg-indigo-50' : 'border-slate-300'
      }`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragOver(false)
        const file = e.dataTransfer.files[0]
        if (file) onFile(file)
      }}
    >
      {busy ? (
        <span className="text-slate-400">Envoi...</span>
      ) : fileName ? (
        <div className="flex items-center justify-between gap-1">
          {fileUrl ? (
            <a
              href={fileUrl}
              target="_blank"
              rel="noreferrer"
              className="text-indigo-600 truncate"
              title={fileName}
            >
              📎 {fileName}
            </a>
          ) : (
            <span className="truncate" title={fileName}>
              📎 {fileName}
            </span>
          )}
          {onRemove && (
            <button type="button" onClick={onRemove} className="text-slate-400 hover:text-red-600">
              ✕
            </button>
          )}
        </div>
      ) : (
        <label htmlFor={inputId} className="cursor-pointer text-slate-400 block">
          ⭱ Glisser l'offre ici
          <input
            id={inputId}
            type="file"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) onFile(file)
              e.target.value = ''
            }}
          />
        </label>
      )}
    </div>
  )
}

function downloadBlob(content: string, filename: string, type: string) {
  downloadBlobFile(new Blob([content], { type }), filename)
}

function downloadBlobFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

// Per-CAN-article price grid (see types.ts Lot.positions) - no supplier returns this in a common
// structured format, so it's entered by hand here rather than extracted automatically, unlike the
// single lump "Montant offert" above. Collapsed by default since most lots won't need this level
// of detail; useful when the lump-sum totals alone don't explain why offers differ.
function PositionsGrid({ lot, onUpdate }: { lot: Lot; onUpdate: (patch: Partial<Lot>) => void }) {
  // `unitPrices` defaults to {} defensively - a position saved before this field existed (or any
  // future shape drift) must never crash the grid, just show empty PU cells.
  const positions = (lot.positions ?? []).map((p) => ({ ...p, unitPrices: p.unitPrices ?? {} }))

  function addPosition() {
    onUpdate({ positions: [...positions, { id: uid(), code: '', title: '', unitPrices: {} }] })
  }
  function updatePosition(id: string, patch: Partial<LotPosition>) {
    onUpdate({ positions: positions.map((p) => (p.id === id ? { ...p, ...patch } : p)) })
  }
  function removePosition(id: string) {
    onUpdate({ positions: positions.filter((p) => p.id !== id) })
  }
  function updateUnitPrice(posId: string, supplierId: string, amount: string) {
    onUpdate({
      positions: positions.map((p) =>
        p.id === posId ? { ...p, unitPrices: { ...p.unitPrices, [supplierId]: amount } } : p,
      ),
    })
  }

  return (
    <details className="mt-3">
      <summary className="cursor-pointer text-sm text-slate-500 hover:text-indigo-600">
        📐 Comparatif par article CAN {positions.length > 0 ? `(${positions.length})` : ''}
      </summary>
      <p className="text-xs text-slate-400 mt-1">
        La quantité est celle du métré, commune à tous les fournisseurs - un fournisseur qui ne
        donne que son prix unitaire (PU) sans quantité ni total reste comparable : le total par
        article se calcule automatiquement (PU × quantité).
      </p>
      <div className="mt-2 overflow-x-auto">
        <table className="text-sm min-w-[700px]">
          <thead>
            <tr className="text-left text-slate-500 border-b border-slate-200">
              <th className="py-1 pr-2">Code</th>
              <th className="py-1 pr-2">Désignation</th>
              <th className="py-1 pr-2">Quantité</th>
              <th className="py-1 pr-2">Unité</th>
              {lot.followUp.map((f) => (
                <th key={f.supplierId} className="py-1 pr-2">
                  {f.name} (PU HT)
                </th>
              ))}
              <th></th>
            </tr>
          </thead>
          <tbody>
            {positions.map((p) => (
              <tr key={p.id} className="border-b border-slate-100">
                <td className="py-1 pr-2">
                  <input
                    className="input !py-1 w-20"
                    placeholder="541.201"
                    value={p.code}
                    onChange={(e) => updatePosition(p.id, { code: e.target.value })}
                  />
                </td>
                <td className="py-1 pr-2">
                  <input
                    className="input !py-1 w-40"
                    value={p.title}
                    onChange={(e) => updatePosition(p.id, { title: e.target.value })}
                  />
                </td>
                <td className="py-1 pr-2">
                  <input
                    className="input !py-1 w-20"
                    placeholder="120.5"
                    value={p.quantity ?? ''}
                    onChange={(e) => updatePosition(p.id, { quantity: e.target.value })}
                  />
                </td>
                <td className="py-1 pr-2">
                  <input
                    className="input !py-1 w-16"
                    placeholder="m2"
                    value={p.unit ?? ''}
                    onChange={(e) => updatePosition(p.id, { unit: e.target.value })}
                  />
                </td>
                {lot.followUp.map((f) => (
                  <td key={f.supplierId} className="py-1 pr-2">
                    <input
                      className="input !py-1 w-24"
                      placeholder="CHF HT"
                      value={p.unitPrices[f.supplierId] ?? ''}
                      onChange={(e) => updateUnitPrice(p.id, f.supplierId, e.target.value)}
                    />
                  </td>
                ))}
                <td>
                  <button onClick={() => removePosition(p.id)} className="text-slate-400 hover:text-red-600">
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <button className="btn-secondary !py-1 mt-2" onClick={addPosition}>
          + Ajouter un article
        </button>
      </div>
    </details>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="label">{label}</label>
      {children}
    </div>
  )
}
