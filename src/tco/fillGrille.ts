// Remplissage de la grille « Tableau comparatif vierge Test 2 » (modèle inchangé : seules les cases de
// saisie sont écrites, toutes les formules du modèle restent actives) à partir de la restitution de l'agent.
import { loadExcelJS } from '../lib/loadExcelJS'

export interface GrilleArticle { description: string; unite?: string; quantite?: number; budget_total_ligne?: number }
export interface GrilleLigne { article_index: number; pu: number; rabais_pct?: number; renchérissement_pct?: number; source?: string }
export interface GrillePoint { gravite?: string; offre?: string; donnee?: string; nature?: string; impact?: string; question?: string }
export interface GrilleFournisseur {
  entreprise: string
  date_offre?: string
  responsable?: string
  devise?: string
  lignes?: GrilleLigne[]
  rabais_global_pct?: number
  transport?: number
  supplement?: number
  escompte_pct?: number
  precisions?: Record<string, string | undefined>
}
export interface GrilleResult {
  projet?: { projet?: string; dossier?: string; travaux?: string; achats?: string }
  taux_eur_chf?: number
  articles?: GrilleArticle[]
  fournisseurs?: GrilleFournisseur[]
  points_a_clarifier?: GrillePoint[]
  synthese?: string
  recommandation?: string
  comparatif_technique?: string[]
  incoherences?: string[]
  leviers?: string[]
  documents_utilises?: string[]
  hypotheses?: string[]
}

// Blocs fournisseurs du modèle : 4 offres en CHF puis 1 en EUR (PU EUR → CHF au taux de W9).
const BLOCS_CHF = [
  { c: 'F', pu: 'F', rab: 'G', ren: 'H', val: 'G', gl: 'I' },
  { c: 'J', pu: 'J', rab: 'K', ren: 'L', val: 'K', gl: 'M' },
  { c: 'N', pu: 'N', rab: 'O', ren: 'P', val: 'O', gl: 'Q' },
  { c: 'R', pu: 'R', rab: 'S', ren: 'T', val: 'S', gl: 'U' },
]
const BLOC_EUR = { c: 'V', pu: 'V', rab: 'X', ren: 'Y', val: 'W', gl: 'Z' }
const L0 = 14
const L1 = 48 // 35 lignes d'articles dans le modèle

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const txt = (v: unknown) => (v == null ? '' : String(v))

/* eslint-disable @typescript-eslint/no-explicit-any */
export function remplirGrille(wb: any, r: GrilleResult): { alertes: string[]; nbOffres: number } {
  const ws = wb.getWorksheet('Feuil1') || wb.worksheets[0]
  const alertes: string[] = []
  const set = (adr: string, val: unknown) => {
    if (val !== null && val !== '' && val !== undefined) ws.getCell(adr).value = val
  }

  set('B5', txt(r.projet?.projet))
  set('B6', txt(r.projet?.dossier))
  set('B7', txt(r.projet?.travaux))
  set('B8', txt(r.projet?.achats))
  if (num(r.taux_eur_chf)) ws.getCell('W9').value = r.taux_eur_chf

  const tous = r.articles ?? []
  const articles = tous.slice(0, L1 - L0 + 1)
  if (tous.length > articles.length) alertes.push(`Le modèle contient ${L1 - L0 + 1} lignes : ${tous.length - articles.length} article(s) n'ont pas pu être reportés.`)
  articles.forEach((a, i) => {
    const row = L0 + i
    set(`A${row}`, txt(a.description))
    if (a.unite) set(`C${row}`, txt(a.unite))
    set(`D${row}`, num(a.quantite))
    set(`E${row}`, num(a.budget_total_ligne))
  })

  const four = r.fournisseurs ?? []
  const eur = four.filter((f) => f.devise === 'EUR')
  const chf = four.filter((f) => f.devise !== 'EUR')
  if (chf.length > 4) alertes.push(`Le modèle accepte 4 offres en CHF : ${chf.slice(4).map((f) => f.entreprise).join(', ')} non reportée(s).`)
  if (eur.length > 1) alertes.push(`Le modèle accepte 1 offre en EUR : ${eur.slice(1).map((f) => f.entreprise).join(', ')} non reportée(s).`)
  const placements = [
    ...chf.slice(0, 4).map((f, i) => [f, BLOCS_CHF[i]] as const),
    ...eur.slice(0, 1).map((f) => [f, BLOC_EUR] as const),
  ]

  for (const [f, b] of placements) {
    set(`${b.val}10`, txt(f.date_offre))
    set(`${b.val}11`, txt(f.entreprise))
    set(`${b.val}12`, txt(f.responsable))
    for (const l of f.lignes ?? []) {
      const i = Number(l.article_index)
      if (!Number.isInteger(i) || i < 0 || i >= articles.length) {
        alertes.push(`${f.entreprise} : ligne hors du métré (index ${l.article_index}).`)
        continue
      }
      const row = L0 + i
      if (num(l.pu) !== null) {
        const cell = ws.getCell(`${b.pu}${row}`)
        cell.value = l.pu
        if (l.source) cell.note = txt(l.source).slice(0, 250) // traçabilité [F] / [C] / [H]
      }
      if (num(l.rabais_pct) !== null) set(`${b.rab}${row}`, l.rabais_pct)
      if (num(l.renchérissement_pct) !== null) set(`${b.ren}${row}`, l.renchérissement_pct)
    }
    // Pied : rabais global et escompte en fraction (0-1), transport et supplément en montant.
    const g = b.gl
    if (num(f.rabais_global_pct) !== null) set(`${g}50`, (f.rabais_global_pct as number) / 100)
    set(`${g}51`, num(f.transport))
    set(`${g}52`, num(f.supplement))
    if (num(f.escompte_pct) !== null) set(`${g}53`, (f.escompte_pct as number) / 100)
    const p = f.precisions ?? {}
    const ligne = (row: number, v?: string) => { if (v) set(`${b.c}${row}`, txt(v)) }
    ligne(58, p.techniques); ligne(60, p.delais); ligne(63, p.frais_transport); ligne(64, p.nombre_transports)
    ligne(65, p.dechargement); ligne(66, p.temps_attente); ligne(69, p.certifications); ligne(70, p.epd); ligne(71, p.distance_transport)
  }
  return { alertes, nbOffres: placements.length }
}

function feuilleTexte(wb: any, nom: string, colonnes: string[], lignes: unknown[][]) {
  const ws = wb.addWorksheet(nom)
  ws.addRow(colonnes).font = { bold: true }
  for (const l of lignes) ws.addRow(l)
  ws.columns.forEach((c: any) => { c.width = 38 })
  ws.eachRow((row: any) => row.eachCell((cell: any) => { cell.alignment = { wrapText: true, vertical: 'top' } }))
}

export async function buildGrilleWorkbook(r: GrilleResult, modele: ArrayBuffer): Promise<ArrayBuffer> {
  const ExcelJS = await loadExcelJS()
  const wb: any = new (ExcelJS as any).Workbook()
  await wb.xlsx.load(modele)
  const { alertes } = remplirGrille(wb, r)
  // Les valeurs en cache du modèle (0) sont retirées : Excel et les visualiseurs recalculent les formules.
  wb.getWorksheet('Feuil1')?.eachRow((row: any) => row.eachCell((cell: any) => {
    const v = cell.value
    if (v && typeof v === 'object' && v.formula) cell.value = { formula: v.formula }
  }))
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true }
  const points: GrillePoint[] = [...(r.points_a_clarifier ?? [])]
  for (const a of alertes) points.push({ gravite: 'Majeur', offre: '—', donnee: 'Grille', nature: a, impact: 'Données non reportées dans la grille', question: '' })
  feuilleTexte(wb, 'Points à clarifier', ['Gravité', 'Offre', 'Donnée', 'Nature du doute', 'Impact', 'Question au fournisseur'],
    points.map((p) => [p.gravite, p.offre, p.donnee, p.nature, p.impact, p.question]))
  feuilleTexte(wb, 'Synthèse', ['Rubrique', 'Contenu'], [
    ['Synthèse', r.synthese],
    ['Recommandation', r.recommandation],
    ...(r.incoherences ?? []).map((t) => ['Incohérence de chiffrage', t]),
    ...(r.leviers ?? []).map((t) => ['Levier de négociation', t]),
    ...(r.comparatif_technique ?? []).map((t) => ['Comparatif technique', t]),
  ])
  feuilleTexte(wb, 'Sources et hypothèses', ['Nature', 'Détail'], [
    ...(r.documents_utilises ?? []).map((t) => ['Document', t]),
    ...(r.hypotheses ?? []).map((t) => ['Hypothèse [H]', t]),
    ['Rappel', 'Montants HT, sans TVA. [F] fourni, [C] calculé, [H] hypothèse. Les prix unitaires saisis portent en commentaire la source.'],
  ])
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer
}

/** Remplit la grille Test 2 et télécharge le classeur. */
export async function exportTcoGrille(r: GrilleResult, fileName: string): Promise<void> {
  const res = await fetch('/templates/grille_tco.xlsx', { cache: 'no-store' })
  if (!res.ok) throw new Error(`Modèle « Tableau comparatif vierge Test 2 » introuvable (${res.status})`)
  const buf = await buildGrilleWorkbook(r, await res.arrayBuffer())
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.click()
  URL.revokeObjectURL(url)
}
