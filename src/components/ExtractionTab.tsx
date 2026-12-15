import { useEffect, useRef, useState } from 'react'
import type { PlanFile, Submission, SubmissionInfo } from '../types'
import { uid } from '../types'
import { BUYER_OPTIONS, ENTITY_OPTIONS, KNOWN_CALCULATORS } from '../types'
import { analyzeSubmissionPdf, pdfHasExtractableText } from '../pdf/analyze'
import { analyzeNumberedPdf, isNumberedSubmission } from '../pdf/analyzeNumbered'
import { analyzeSubmissionPdfOcr } from '../pdf/analyzeOcr'
import { analyzeSubmissionExcel } from '../excel/analyzeExcel'
import { deletePlanFile, listAgentRules, listLotSupplierLearnings, listSuppliers, planFileUrl, uploadPlanFile } from '../storage'
import { runLotAgent } from '../agent/runLotAgent'
import { buildLotEmail } from '../email/draftEmail'
import { appendPdf, labelFromFileName, pageCountOf, removeDocument, shiftPages, submissionDocuments, tagLotTitles, uniqueLabel } from '../pdf/mergeDocs'
import type { SubmissionDocument } from '../types'

const isExcelFile = (f: File) => /\.xlsx$/i.test(f.name) || f.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const CALCULATOR_CUSTOM = '__custom__'

// Entities with no calculator explicitly assigned (e.g. TRANSFO GE/VD) fall back to the full list
// rather than an empty dropdown - hiding every option would be worse than showing everyone.
function calculatorsForEntity(entity: string) {
  const matches = KNOWN_CALCULATORS.filter((c) => c.entities.includes(entity))
  return matches.length > 0 ? matches : KNOWN_CALCULATORS
}

export default function ExtractionTab({
  submission,
  onUpdate,
  onImported,
}: {
  submission: Submission
  onUpdate: (s: Submission) => void
  onImported?: () => void
}) {
  const [analyzing, setAnalyzing] = useState(false)
  const [ocrProgress, setOcrProgress] = useState<{ page: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [entityCustom, setEntityCustom] = useState(!submission.info.entity || !ENTITY_OPTIONS.includes(submission.info.entity))
  const [calculatorCustom, setCalculatorCustom] = useState(
    !submission.info.calculatorName || !KNOWN_CALCULATORS.some((c) => c.name === submission.info.calculatorName),
  )
  const fileInputRef = useRef<HTMLInputElement>(null)
  const plansInputRef = useRef<HTMLInputElement>(null)
  const [planBusy, setPlanBusy] = useState(false)
  const [planError, setPlanError] = useState<string | null>(null)

  // Every lot's e-mail draft is generated once (at extraction, or on merge) from whatever
  // "Informations du chantier" holds at that moment - so a field filled in afterwards (typically
  // "Lien vers les documents", since the OneDrive folder is often created only once lots already
  // exist) would otherwise stay silently missing from every already-drafted e-mail forever, with
  // no visible sign anything is stale. Regenerating on every info change keeps drafts in sync;
  // lots already sent are left untouched since their stored e-mail is now a historical record of
  // what the fournisseur actually received, not a draft.
  function updateInfo(patch: Partial<SubmissionInfo>) {
    const info = { ...submission.info, ...patch }
    const lots = submission.lots.map((lot) => {
      if (lot.followUp.some((f) => f.status === 'envoye')) return lot
      const { subject, body } = buildLotEmail(lot, info)
      return { ...lot, emailSubject: subject, emailBody: body, emailGeneratedAt: new Date().toISOString() }
    })
    onUpdate({ ...submission, info, lots })
  }

  async function addPlans(files: FileList | File[]) {
    const list = Array.from(files)
    if (!list.length) return
    setPlanError(null)
    setPlanBusy(true)
    const added: PlanFile[] = []
    try {
      const total = (submission.info.plans ?? []).reduce((n, p) => n + p.size, 0) + list.reduce((n, f) => n + f.size, 0)
      if (list.some((f) => f.size > 30 * 1024 * 1024)) throw new Error('Un plan dépasse 30 Mo : réduisez-le ou utilisez le lien vers les documents.')
      if (total > 28 * 1024 * 1024) throw new Error('Total des plans > 28 Mo : trop lourd pour être annexé à un e-mail. Utilisez le lien vers les documents pour les gros plans.')
      for (const f of list) {
        const id = uid()
        await uploadPlanFile(submission.id, id, f)
        added.push({ id, name: f.name, mime: f.type || 'application/octet-stream', size: f.size })
      }
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : "Échec de l'ajout des plans")
    } finally {
      setPlanBusy(false)
    }
    if (added.length) updateInfo({ plans: [...(submission.info.plans ?? []), ...added] })
  }

  async function removePlan(plan: PlanFile) {
    try {
      await deletePlanFile(submission.id, plan.id)
    } catch (err) {
      console.warn('Suppression du plan impossible', err)
    }
    updateInfo({ plans: (submission.info.plans ?? []).filter((p) => p.id !== plan.id) })
  }

  function handleEntitySelect(value: string) {
    // The calculator dropdown is scoped to the entity - a calculator picked for the previous
    // entity that doesn't handle the new one would otherwise stay selected but disappear from the
    // visible options, an inconsistent state the acheteur can't fix from the dropdown itself. A
    // free-text ("Autre") calculator isn't tied to any entity, so it's left untouched.
    const stillValid = calculatorsForEntity(value).some((c) => c.name === submission.info.calculatorName)
    const calculatorPatch =
      calculatorCustom || stillValid ? {} : { calculatorName: '', calculatorEmail: '', calculatorPhone: '' }
    if (value === CALCULATOR_CUSTOM) {
      setEntityCustom(true)
      updateInfo({ entity: '', ...calculatorPatch })
    } else {
      setEntityCustom(false)
      updateInfo({ entity: value, ...calculatorPatch })
    }
  }

  function handleCalculatorSelect(value: string) {
    if (value === CALCULATOR_CUSTOM) {
      setCalculatorCustom(true)
      updateInfo({ calculatorName: '', calculatorEmail: '', calculatorPhone: '' })
      return
    }
    setCalculatorCustom(false)
    const found = KNOWN_CALCULATORS.find((c) => c.name === value)
    if (found) {
      updateInfo({ calculatorName: found.name, calculatorEmail: found.email, calculatorPhone: found.phone })
    }
  }

  const [docs, setDocs] = useState<SubmissionDocument[]>([])
  useEffect(() => {
    let cancelled = false
    submissionDocuments(submission)
      .then((d) => !cancelled && setDocs(d))
      .catch(() => !cancelled && setDocs([]))
    return () => {
      cancelled = true
    }
  }, [submission.pdfData, submission.documents, submission.excel])

  async function analyzePdf(buffer: ArrayBuffer) {
    const hasText = await pdfHasExtractableText(buffer)
    return hasText
      ? (await isNumberedSubmission(buffer))
        ? await analyzeNumberedPdf(buffer)
        : await analyzeSubmissionPdf(buffer)
      : await analyzeSubmissionPdfOcr(buffer, (page, total) => setOcrProgress({ page, total }))
  }

  async function handleFiles(files: File[]) {
    if (!files.length) return
    setError(null)
    setAnalyzing(true)
    setOcrProgress(null)
    try {
      const excelFile = files.find(isExcelFile)
      if (excelFile) {
        if (files.length > 1 || submission.pdfData) {
          if (files.length > 1) throw new Error("Importez un fichier Excel seul (pas avec d'autres fichiers).")
          if (!confirm("L'import Excel remplace les PDF déjà importés de cette soumission. Continuer ?")) return
        }
        await importExcel(excelFile)
        return
      }
      if (submission.excel) {
        throw new Error("Cette soumission vient d'un Excel : réinitialisez-la avant d'importer des PDF.")
      }
      const pdfs = files.filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf')
      if (!pdfs.length) throw new Error('Aucun PDF dans la sélection.')

      let cur: Submission = { ...submission }
      const failed: string[] = []
      for (const file of pdfs) {
        try {
          const buffer = await file.arrayBuffer()
          // Même nom de fichier = remplacement de ce document (retiré puis réimporté)
          const curDocs = await submissionDocuments(cur)
          const same = curDocs.find((d) => d.fileName === file.name)
          if (same) cur = { ...cur, ...(await removeDocument(cur, same.id)) }
          const baseDocs = await submissionDocuments(cur)
          const offset = baseDocs.reduce((n, d) => Math.max(n, d.pageStart + d.pageCount - 1), 0)

          const result = await analyzePdf(buffer)
          const shifted = shiftPages(result.zones, result.lots, offset)
          const [suppliers, learnings, rules] = await Promise.all([listSuppliers(), listLotSupplierLearnings(), listAgentRules()])
          const newLots = runLotAgent(shifted.lots, suppliers, cur.info, learnings, rules, shifted.zones)

          const merged = await appendPdf(cur.pdfData, buffer)
          const nextDocs: SubmissionDocument[] = [
            ...baseDocs,
            {
              id: uid(),
              label: uniqueLabel(labelFromFileName(file.name), baseDocs.map((d) => d.label)),
              fileName: file.name,
              pageStart: offset + 1,
              pageCount: await pageCountOf(buffer),
            },
          ]
          cur = {
            ...cur,
            pdfData: merged,
            pdfFileName: nextDocs.map((d) => d.fileName).join(' + '),
            documents: nextDocs,
            zones: [...cur.zones, ...shifted.zones],
            lots: tagLotTitles([...cur.lots, ...newLots], nextDocs),
          }
        } catch (err) {
          console.error(err)
          failed.push(file.name)
        }
      }
      if (failed.length) {
        setError(
          `Impossible d'analyser : ${failed.join(', ')}. Vérifiez qu'il s'agit bien d'une soumission (PDF surligné, voir l'onglet Annexe).`,
        )
      }
      if (cur.pdfData !== submission.pdfData) {
        onUpdate({ ...cur, name: submission.info.projectName || submission.name || pdfs[0].name.replace(/\.pdf$/i, '') })
        onImported?.()
      }
    } catch (err) {
      console.error(err)
      setError(
        err instanceof Error && /Excel|PDF dans/.test(err.message)
          ? err.message
          : "Impossible d'analyser ce fichier. Vérifiez qu'il s'agit bien d'une soumission (PDF surligné ou Excel avec cellules colorées, voir l'onglet Annexe).",
      )
    } finally {
      setAnalyzing(false)
      setOcrProgress(null)
    }
  }

  async function importExcel(file: File) {
    const buffer = await file.arrayBuffer()
    // Excel : un PDF de soumission est généré (une section par lot) et sert de « PDF d'origine » ;
    // ensuite le traitement est identique à celui d'un PDF (fournisseurs proposés + e-mails préparés).
    const excel = await analyzeSubmissionExcel(buffer)
    const [suppliers, learnings, rules] = await Promise.all([listSuppliers(), listLotSupplierLearnings(), listAgentRules()])
    const lots = runLotAgent(excel.lots, suppliers, submission.info, learnings, rules, excel.zones)
    onUpdate({
      ...submission,
      name: submission.info.projectName || file.name.replace(/\.(pdf|xlsx)$/i, ''),
      pdfFileName: file.name,
      pdfData: excel.pdfData,
      documents: undefined,
      excel: excel.excel,
      zones: excel.zones,
      lots,
    })
    onImported?.()
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault()
    handleFiles(Array.from(e.dataTransfer.files))
  }

  async function handleRemoveDocument(d: SubmissionDocument) {
    const n = submission.lots.filter((l) => l.pages.some((p) => p >= d.pageStart && p < d.pageStart + d.pageCount)).length
    if (!confirm(`Retirer « ${d.fileName} » et ses lots (${n}) ? Les autres documents sont conservés.`)) return
    try {
      onUpdate({ ...submission, ...(await removeDocument(submission, d.id)) })
    } catch (err) {
      console.error(err)
      setError('Impossible de retirer ce document.')
    }
  }

  function resetAll() {
    if (!confirm('Réinitialiser tous les PDF, les zones et les lots de cette soumission ? Les informations de chantier sont conservées.')) return
    onUpdate({ ...submission, pdfFileName: undefined, pdfData: undefined, documents: undefined, excel: undefined, zones: [], lots: [] })
  }

  const zonesByColor = {
    jaune: submission.zones.filter((z) => z.color === 'jaune').length,
    autre: submission.zones.filter((z) => z.color === 'autre').length,
  }

  return (
    <div className="space-y-6">
      <div className="card">
        <h3 className="font-semibold text-slate-800 mb-1">Informations du chantier</h3>
        <p className="text-sm text-slate-500 mb-4">
          Ces informations apparaissent sur le dashboard de suivi (onglet 4) et dans les e-mails.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          <Field label="N° de chantier">
            <input
              className="input"
              value={submission.info.siteNumber}
              onChange={(e) => updateInfo({ siteNumber: e.target.value })}
            />
          </Field>
          <Field label="Nom du chantier">
            <input
              className="input"
              value={submission.info.projectName}
              onChange={(e) => updateInfo({ projectName: e.target.value })}
            />
          </Field>
          <Field label="Lieu du futur chantier">
            <input
              className="input"
              placeholder="ex: Carouge (GE)"
              value={submission.info.siteLocation}
              onChange={(e) => updateInfo({ siteLocation: e.target.value })}
            />
          </Field>
          <Field label="Acheteur">
            <select
              className="input"
              value={submission.info.buyerName ?? ''}
              onChange={(e) => updateInfo({ buyerName: e.target.value })}
            >
              <option value="">— Choisir —</option>
              {BUYER_OPTIONS.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Entité">
            <select
              className="input"
              value={entityCustom ? CALCULATOR_CUSTOM : submission.info.entity}
              onChange={(e) => handleEntitySelect(e.target.value)}
            >
              <option value="">— Choisir —</option>
              {ENTITY_OPTIONS.map((e) => (
                <option key={e} value={e}>
                  {e}
                </option>
              ))}
              <option value={CALCULATOR_CUSTOM}>Autre (saisie libre)</option>
            </select>
            {entityCustom && (
              <input
                className="input mt-2"
                placeholder="Saisir l'entité"
                value={submission.info.entity}
                onChange={(e) => updateInfo({ entity: e.target.value })}
              />
            )}
          </Field>
          <Field label="Calculateur">
            <select
              className="input"
              value={calculatorCustom ? CALCULATOR_CUSTOM : submission.info.calculatorName}
              onChange={(e) => handleCalculatorSelect(e.target.value)}
            >
              <option value="">— Choisir —</option>
              {calculatorsForEntity(submission.info.entity).map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
              <option value={CALCULATOR_CUSTOM}>Autre (saisie libre)</option>
            </select>
            {calculatorCustom && (
              <input
                className="input mt-2"
                placeholder="Nom du calculateur"
                value={submission.info.calculatorName}
                onChange={(e) => updateInfo({ calculatorName: e.target.value })}
              />
            )}
          </Field>
          <Field label="Email du calculateur">
            <input
              className="input"
              placeholder="ex: j.dupont@induni.ch"
              value={submission.info.calculatorEmail}
              onChange={(e) => updateInfo({ calculatorEmail: e.target.value })}
            />
          </Field>
          <Field label="Téléphone du calculateur">
            <input
              className="input"
              placeholder="ex: 076 490 58 17"
              value={submission.info.calculatorPhone}
              onChange={(e) => updateInfo({ calculatorPhone: e.target.value })}
            />
          </Field>
          <Field label="Date limite de retour des offres">
            <input
              type="date"
              className="input"
              value={submission.info.deadline}
              onChange={(e) => updateInfo({ deadline: e.target.value })}
            />
          </Field>
          <Field label="Lien vers les documents (OneDrive)">
            <input
              className="input"
              placeholder="https://..."
              value={submission.info.documentsLink}
              onChange={(e) => updateInfo({ documentsLink: e.target.value })}
            />
          </Field>
        </div>
      </div>

      <div className="card">
        <h3 className="font-semibold text-slate-800 mb-1">Plans (pièces jointes)</h3>
        <p className="text-sm text-slate-500 mb-4">
          Glissez ici les plans du projet : ils sont annexés à chaque demande de prix envoyée aux fournisseurs, en plus
          du PDF du lot et du lien vers les documents (28 Mo au total au maximum ; au-delà, utilisez le lien).
        </p>
        <div
          className="border-2 border-dashed border-emerald-200 rounded-xl p-8 text-center bg-emerald-50/40"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            addPlans(e.dataTransfer.files)
          }}
        >
          <p className="text-slate-600 mb-3">📐 Glissez-déposez vos plans ici, ou</p>
          <button className="btn-secondary" disabled={planBusy} onClick={() => plansInputRef.current?.click()}>
            {planBusy ? 'Envoi en cours…' : 'Choisir des fichiers'}
          </button>
          <input
            ref={plansInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) addPlans(e.target.files)
              e.target.value = ''
            }}
          />
        </div>
        {planError && <p className="text-sm text-red-600 mt-3">{planError}</p>}
        {(submission.info.plans ?? []).length > 0 && (
          <ul className="mt-4 divide-y divide-slate-100 text-sm">
            {(submission.info.plans ?? []).map((p) => (
              <li key={p.id} className="flex items-center gap-3 py-2">
                <span className="truncate flex-1" title={p.name}>
                  📎 {p.name}
                </span>
                <span className="text-slate-400">{(p.size / 1024 / 1024).toFixed(2)} Mo</span>
                <a className="btn-secondary" href={planFileUrl(submission.id, p.id)} target="_blank" rel="noreferrer">
                  Ouvrir
                </a>
                <button className="btn-danger" onClick={() => removePlan(p)}>
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <h3 className="font-semibold text-slate-800 mb-1">Importer vos soumissions (PDF ou Excel)</h3>
        <p className="text-sm text-slate-500 mb-4">
          Le fichier reste local à votre navigateur. L'outil détecte les zones surlignées d'un PDF ou les lignes colorées d'un Excel (jaune = fourniture
          uniquement, toute autre couleur = fourniture et pose) et regroupe automatiquement les articles d'un même
          sous-chapitre en un seul lot. Un même projet peut avoir
          plusieurs soumissions PDF (ex. BA et MA) : sélectionnez-les ensemble ou ajoutez-les l'une après l'autre, chacune garde ses propres lots.
        </p>
        <div
          className="border-2 border-dashed border-indigo-200 rounded-xl p-10 text-center bg-indigo-50/40"
          onDragOver={(e) => e.preventDefault()}
          onDrop={onDrop}
        >
          <p className="text-slate-600 mb-3">📄 Glissez-déposez vos PDF (un ou plusieurs) ou un Excel ici, ou</p>
          <button className="btn-secondary" onClick={() => fileInputRef.current?.click()}>
            Choisir un fichier
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              e.target.value = ''
              if (files.length) handleFiles(files)
            }}
          />
          <p className="text-sm text-slate-500 mt-3">
            {analyzing
              ? ocrProgress
                ? `Analyse OCR en cours (page ${ocrProgress.page}/${ocrProgress.total})… ce PDF n'a pas de texte ni de surlignage natif exploitable, l'outil relit chaque page par reconnaissance optique - cela peut prendre plusieurs minutes.`
                : 'Analyse en cours…'
              : docs.length > 1
                ? `${docs.length} documents importés`
                : submission.pdfFileName
                  ? `Fichier: ${submission.pdfFileName}`
                  : 'Aucun fichier sélectionné'}
          </p>
        </div>
        {docs.length > 1 && (
          <ul className="mt-4 space-y-2">
            {docs.map((d) => (
              <li key={d.id} className="flex items-center gap-3 text-sm bg-slate-50 rounded-lg px-3 py-2">
                <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 font-semibold">{d.label}</span>
                <span className="flex-1 truncate text-slate-700">{d.fileName}</span>
                <span className="text-slate-500">
                  {d.pageCount} p. · {submission.lots.filter((l) => l.pages.some((p) => p >= d.pageStart && p < d.pageStart + d.pageCount)).length} lot(s)
                </span>
                <button className="text-red-600 hover:underline" onClick={() => handleRemoveDocument(d)}>
                  Retirer
                </button>
              </li>
            ))}
          </ul>
        )}
        {error && <p className="text-sm text-red-600 mt-3">{error}</p>}
        <button className="btn-danger mt-4" onClick={resetAll}>
          ⟲ Réinitialiser les PDF, les zones et les lots
        </button>
      </div>

      <div className="card">
        <h3 className="font-semibold text-slate-800 mb-1">Zones détectées</h3>
        <p className="text-sm text-slate-500 mb-4">
          Les lots sont créés automatiquement par sous-chapitre, avec leurs fournisseurs déjà proposés et l'e-mail
          groupé déjà prérédigé pour chacun — retrouvez tout ça dans l'onglet Suivi. Un lot reste modifiable
          (fournisseurs, e-mail, fusion/scission) depuis là si besoin.
        </p>
        {submission.zones.length === 0 ? (
          <p className="text-slate-500">Aucune zone détectée pour l'instant — importez un PDF ci-dessus.</p>
        ) : (
          <div className="flex gap-4 text-sm">
            <span className="px-3 py-1.5 rounded-full bg-yellow-100 text-yellow-800">
              🟨 {zonesByColor.jaune} zone(s) fourniture
            </span>
            <span className="px-3 py-1.5 rounded-full bg-orange-100 text-orange-800">
              🟧 {zonesByColor.autre} zone(s) fourniture et pose
            </span>
            <span className="px-3 py-1.5 rounded-full bg-slate-100 text-slate-700">
              {submission.lots.length} lot(s) proposé(s)
            </span>
          </div>
        )}
      </div>
    </div>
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
