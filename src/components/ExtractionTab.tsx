import { useRef, useState } from 'react'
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

  async function handleFile(file: File) {
    setError(null)
    setAnalyzing(true)
    setOcrProgress(null)
    try {
      const buffer = await file.arrayBuffer()
      // Excel : un PDF de soumission est généré (une section par lot) et sert de « PDF d'origine » ;
      // ensuite le traitement est identique à celui d'un PDF (fournisseurs proposés + e-mails préparés).
      const excel = isExcelFile(file) ? await analyzeSubmissionExcel(buffer) : null
      let result: { zones: typeof submission.zones; lots: typeof submission.lots }
      if (excel) result = excel
      else {
        const hasText = await pdfHasExtractableText(buffer)
        result = hasText
          ? (await isNumberedSubmission(buffer))
            ? await analyzeNumberedPdf(buffer)
            : await analyzeSubmissionPdf(buffer)
          : await analyzeSubmissionPdfOcr(buffer, (page, total) => setOcrProgress({ page, total }))
      }
      const [suppliers, learnings, rules] = await Promise.all([listSuppliers(), listLotSupplierLearnings(), listAgentRules()])
      const lots = runLotAgent(result.lots, suppliers, submission.info, learnings, rules, result.zones)
      onUpdate({
        ...submission,
        name: submission.info.projectName || file.name.replace(/\.(pdf|xlsx)$/i, ''),
        pdfFileName: file.name,
        pdfData: excel ? excel.pdfData : buffer,
        excel: excel ? excel.excel : undefined,
        zones: result.zones,
        lots,
      })
      onImported?.()
    } catch (err) {
      console.error(err)
      setError(
        "Impossible d'analyser ce fichier. Vérifiez qu'il s'agit bien d'une soumission (PDF surligné ou Excel avec cellules colorées, voir l'onglet Annexe).",
      )
    } finally {
      setAnalyzing(false)
      setOcrProgress(null)
    }
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault()
    const file = e.dataTransfer.files[0]
    if (file) handleFile(file)
  }

  function resetAll() {
    if (!confirm('Réinitialiser le PDF, les zones et les lots de cette soumission ? Les informations de chantier sont conservées.')) return
    onUpdate({ ...submission, pdfFileName: undefined, pdfData: undefined, excel: undefined, zones: [], lots: [] })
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
        <h3 className="font-semibold text-slate-800 mb-1">Importer votre soumission (PDF ou Excel)</h3>
        <p className="text-sm text-slate-500 mb-4">
          Le fichier reste local à votre navigateur. L'outil détecte les zones surlignées d'un PDF ou les lignes colorées d'un Excel (jaune = fourniture
          uniquement, toute autre couleur = fourniture et pose) et regroupe automatiquement les articles d'un même
          sous-chapitre en un seul lot.
        </p>
        <div
          className="border-2 border-dashed border-indigo-200 rounded-xl p-10 text-center bg-indigo-50/40"
          onDragOver={(e) => e.preventDefault()}
          onDrop={onDrop}
        >
          <p className="text-slate-600 mb-3">📄 Glissez-déposez votre PDF ou Excel ici, ou</p>
          <button className="btn-secondary" onClick={() => fileInputRef.current?.click()}>
            Choisir un fichier
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) handleFile(file)
            }}
          />
          <p className="text-sm text-slate-500 mt-3">
            {analyzing
              ? ocrProgress
                ? `Analyse OCR en cours (page ${ocrProgress.page}/${ocrProgress.total})… ce PDF n'a pas de texte ni de surlignage natif exploitable, l'outil relit chaque page par reconnaissance optique - cela peut prendre plusieurs minutes.`
                : 'Analyse en cours…'
              : submission.pdfFileName
                ? `Fichier: ${submission.pdfFileName}`
                : 'Aucun fichier sélectionné'}
          </p>
        </div>
        {error && <p className="text-sm text-red-600 mt-3">{error}</p>}
        <button className="btn-danger mt-4" onClick={resetAll}>
          ⟲ Réinitialiser le PDF, les zones et les lots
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
