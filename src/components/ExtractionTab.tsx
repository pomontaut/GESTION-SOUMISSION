import { useRef, useState } from 'react'
import type { Submission, SubmissionInfo } from '../types'
import { ENTITY_OPTIONS, KNOWN_CALCULATORS } from '../types'
import { analyzeSubmissionPdf, pdfHasExtractableText } from '../pdf/analyze'
import { analyzeNumberedPdf, isNumberedSubmission } from '../pdf/analyzeNumbered'
import { analyzeSubmissionPdfOcr } from '../pdf/analyzeOcr'
import { labelFromFileName, submissionDocs, LEGACY_DOC_ID } from '../documents'
import { uid } from '../types'

const CALCULATOR_CUSTOM = '__custom__'

export default function ExtractionTab({
  submission,
  onUpdate,
}: {
  submission: Submission
  onUpdate: (s: Submission) => void
}) {
  const [analyzing, setAnalyzing] = useState(false)
  const [ocrProgress, setOcrProgress] = useState<{ page: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [entityCustom, setEntityCustom] = useState(!submission.info.entity || !ENTITY_OPTIONS.includes(submission.info.entity))
  const [calculatorCustom, setCalculatorCustom] = useState(
    !submission.info.calculatorName || !KNOWN_CALCULATORS.some((c) => c.name === submission.info.calculatorName),
  )
  const fileInputRef = useRef<HTMLInputElement>(null)

  function updateInfo(patch: Partial<SubmissionInfo>) {
    onUpdate({ ...submission, info: { ...submission.info, ...patch } })
  }

  function handleEntitySelect(value: string) {
    if (value === CALCULATOR_CUSTOM) {
      setEntityCustom(true)
      updateInfo({ entity: '' })
    } else {
      setEntityCustom(false)
      updateInfo({ entity: value })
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

  async function handleFiles(files: File[]) {
    const pdfs = files.filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf')
    if (!pdfs.length) return
    setError(null)
    setAnalyzing(true)
    setOcrProgress(null)
    // Part des documents existants (l'ancien PDF unique devient le document 1)
    let docs = submissionDocs(submission)
    let zones = submission.zones.map((z) => ({ ...z, docId: z.docId ?? docs[0]?.id }))
    let lots = submission.lots.map((l) => ({ ...l, docId: l.docId ?? docs[0]?.id }))
    const failed: string[] = []
    for (const file of pdfs) {
      try {
        const buffer = await file.arrayBuffer()
        const hasText = await pdfHasExtractableText(buffer)
        const result = hasText
          ? (await isNumberedSubmission(buffer))
            ? await analyzeNumberedPdf(buffer)
            : await analyzeSubmissionPdf(buffer)
          : await analyzeSubmissionPdfOcr(buffer, (page, total) => setOcrProgress({ page, total }))
        // Même nom de fichier = remplacement de ce document
        const same = docs.find((d) => d.fileName === file.name)
        const docId = same ? same.id : docs.length === 0 ? LEGACY_DOC_ID : uid()
        docs = same
          ? docs.map((d) => (d.id === docId ? { ...d, data: buffer } : d))
          : [...docs, { id: docId, label: uniqueLabel(labelFromFileName(file.name), docs.map((d) => d.label)), fileName: file.name, data: buffer }]
        zones = [...zones.filter((z) => z.docId !== docId), ...result.zones.map((z) => ({ ...z, docId }))]
        lots = [...lots.filter((l) => l.docId !== docId), ...result.lots.map((l) => ({ ...l, docId }))]
      } catch (err) {
        console.error(err)
        failed.push(file.name)
      }
    }
    if (failed.length) {
      setError(
        `Impossible d'analyser : ${failed.join(', ')}. Vérifiez qu'il s'agit bien d'un PDF de soumission avec des surlignages (voir l'onglet Annexe).`,
      )
    }
    if (docs.length) {
      onUpdate({
        ...submission,
        name: submission.info.projectName || submission.name || docs[0].fileName.replace(/\.pdf$/i, ''),
        documents: docs,
        pdfFileName: undefined,
        pdfData: undefined,
        zones,
        lots,
      })
    }
    setAnalyzing(false)
    setOcrProgress(null)
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault()
    handleFiles(Array.from(e.dataTransfer.files))
  }

  function removeDocument(docId: string) {
    const doc = docs.find((d) => d.id === docId)
    if (!doc) return
    const nLots = submission.lots.filter((l) => (l.docId ?? docs[0]?.id) === docId).length
    if (!confirm(`Retirer « ${doc.fileName} » et ses ${nLots} lot(s) ? Les autres documents sont conservés.`)) return
    const keep = (x: { docId?: string }) => (x.docId ?? docs[0]?.id) !== docId
    onUpdate({
      ...submission,
      documents: docs.filter((d) => d.id !== docId),
      pdfFileName: undefined,
      pdfData: undefined,
      zones: submission.zones.filter(keep),
      lots: submission.lots.filter(keep),
    })
  }

  function resetAll() {
    if (!confirm('Réinitialiser tous les PDF, les zones et les lots de cette soumission ? Les informations de chantier sont conservées.')) return
    onUpdate({ ...submission, documents: [], pdfFileName: undefined, pdfData: undefined, zones: [], lots: [] })
  }

  const docs = submissionDocs(submission)

  const zonesByColor = {
    jaune: submission.zones.filter((z) => z.color === 'jaune').length,
    autre: submission.zones.filter((z) => z.color === 'autre').length,
  }

  return (
    <div className="space-y-6">
      <div className="card">
        <h3 className="font-semibold text-slate-800 mb-1">Informations du chantier</h3>
        <p className="text-sm text-slate-500 mb-4">
          Ces informations apparaissent sur le dashboard de suivi (onglet 3) et dans les e-mails.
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
              {KNOWN_CALCULATORS.map((c) => (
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
        <h3 className="font-semibold text-slate-800 mb-1">Importer vos soumissions (PDF)</h3>
        <p className="text-sm text-slate-500 mb-4">
          Le fichier reste local à votre navigateur. L'outil détecte les zones surlignées (jaune = fourniture
          uniquement, toute autre couleur = fourniture et pose) et regroupe automatiquement les articles d'un même
          sous-chapitre en un seul lot. Un même projet peut avoir
          plusieurs soumissions (ex. BA et MA) : importez-les ensemble ou l'une après l'autre, chacune garde ses propres lots.
        </p>
        <div
          className="border-2 border-dashed border-indigo-200 rounded-xl p-10 text-center bg-indigo-50/40"
          onDragOver={(e) => e.preventDefault()}
          onDrop={onDrop}
        >
          <p className="text-slate-600 mb-3">📄 Glissez-déposez vos PDF ici (un ou plusieurs), ou</p>
          <button className="btn-secondary" onClick={() => fileInputRef.current?.click()}>
            Choisir un fichier
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf"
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
              : docs.length === 0
                ? 'Aucun fichier sélectionné'
                : `${docs.length} document(s) importé(s)`}
          </p>
        </div>
        {docs.length > 0 && (
          <ul className="mt-4 space-y-2">
            {docs.map((d) => (
              <li key={d.id} className="flex items-center gap-3 text-sm bg-slate-50 rounded-lg px-3 py-2">
                <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 font-semibold">{d.label}</span>
                <span className="flex-1 truncate text-slate-700">{d.fileName}</span>
                <span className="text-slate-500">
                  {submission.lots.filter((l) => (l.docId ?? docs[0].id) === d.id).length} lot(s)
                </span>
                <button className="text-red-600 hover:underline" onClick={() => removeDocument(d.id)}>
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
          Les lots sont créés automatiquement par sous-chapitre (onglet 2). Ajustez le titre, le type de prestation
          ou fusionnez/scindez des lots directement dans l'onglet suivant.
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

function uniqueLabel(label: string, taken: string[]): string {
  if (!taken.includes(label)) return label
  let n = 2
  while (taken.includes(`${label} ${n}`)) n++
  return `${label} ${n}`
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="label">{label}</label>
      {children}
    </div>
  )
}
