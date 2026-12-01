import type { Cell, CellValue, Worksheet } from 'exceljs'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import type { PDFFont } from 'pdf-lib'
import type { DetectedZone, Lot, PrestationType } from '../types'
import { uid } from '../types'
import { suggestCategories } from '../data/categorize'
import type { AnalyzeResult } from '../pdf/analyze'

/**
 * Import d'une soumission au format Excel (.xlsx).
 *
 * Même convention que pour les PDF : fond JAUNE = fourniture seule, tout autre fond de couleur =
 * fourniture et pose, cellule sans fond = position non concernée. Les lignes de titre de
 * chapitre (n° sans unité ni quantité, ex. « 100 Terrassement ») définissent les lots, comme les
 * sous-chapitres d'un PDF CAN : plusieurs positions colorées du même chapitre et de la même
 * couleur forment UN lot ; une autre couleur (donc une autre prestation) forme un autre lot.
 * Un titre de chapitre lui-même en jaune = tout le chapitre est un lot « fourniture ».
 *
 * Un Excel n'a pas de pages : l'outil génère un PDF de soumission (une section par lot, positions
 * + unités + quantités, JAMAIS de prix) stocké comme `pdfData`, de sorte que l'aperçu, le PDF du
 * lot joint aux demandes de prix et l'agent acheteur fonctionnent comme pour un PDF importé.
 */

interface ParsedPosition {
  code: string
  designation: string
  unit: string
  qty: { label: string; value: string }[]
  color: 'jaune' | 'autre' | null
  chapterCode: string
  chapterTitle: string
  subCode: string
  subTitle: string
}

interface Columns {
  headerRow: number
  pos: number
  designation: number
  unit: number
  qty: { col: number; label: string }[]
}

type ArgbFill = { argb?: string; theme?: number; indexed?: number }

function cellText(v: CellValue | undefined): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number') return String(v)
  if (typeof v === 'boolean') return v ? 'oui' : 'non'
  if (v instanceof Date) return v.toLocaleDateString('fr-CH')
  if (typeof v === 'object') {
    const o = v as unknown as Record<string, unknown>
    if ('richText' in o && Array.isArray(o.richText)) {
      return (o.richText as { text: string }[]).map((r) => r.text).join('').trim()
    }
    if ('result' in o) return cellText(o.result as CellValue)
    if ('text' in o) return cellText(o.text as CellValue)
  }
  return ''
}

function norm(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
}

function formatQty(v: CellValue | undefined): string {
  const raw = v && typeof v === 'object' && 'result' in (v as object) ? (v as { result?: CellValue }).result : v
  if (typeof raw === 'number') {
    return Number.isInteger(raw) ? String(raw) : raw.toLocaleString('fr-CH', { maximumFractionDigits: 3 })
  }
  return cellText(raw as CellValue)
}

/** jaune → 'jaune' ; autre fond coloré → 'autre' ; blanc / sans fond → null. */
function fillColor(cell: Cell): 'jaune' | 'autre' | null {
  const fill = cell.fill as { type?: string; pattern?: string; fgColor?: ArgbFill } | undefined
  if (!fill || fill.type !== 'pattern' || !fill.pattern || fill.pattern === 'none') return null
  const c = fill.fgColor
  if (!c) return null
  if (c.argb) {
    const hex = c.argb.length === 8 ? c.argb.slice(2) : c.argb
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null
    if (r >= 245 && g >= 245 && b >= 245) return null // blanc
    if (r >= 220 && g >= 200 && b <= 120) return 'jaune' // jaune (FFFF00, FFEB84, FFF2CC écarté : b > 120)
    return 'autre'
  }
  // Couleurs de thème / indexées : seule la couleur indexée « jaune » de la palette Excel est
  // reconnue (5 et 13) ; toute autre couleur de thème est une couleur de prestation « autre ».
  if (c.indexed !== undefined) return c.indexed === 5 || c.indexed === 13 ? 'jaune' : c.indexed === 64 ? null : 'autre'
  if (c.theme !== undefined) return c.theme === 0 && !(c as { tint?: number }).tint ? null : 'autre'
  return null
}

function rowColor(ws: Worksheet, r: number, cols: Columns): 'jaune' | 'autre' | null {
  const order = [cols.designation, cols.pos, cols.unit, ...cols.qty.map((q) => q.col)]
  for (const c of order) {
    const color = fillColor(ws.getCell(r, c))
    if (color) return color
  }
  return null
}

function findColumns(ws: Worksheet): Columns | null {
  const maxRow = Math.min(ws.rowCount, 40)
  for (let r = 1; r <= maxRow; r++) {
    const row = ws.getRow(r)
    let pos = 0
    let designation = 0
    let unit = 0
    const qty: { col: number; label: string }[] = []
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      const t = norm(cellText(cell.value))
      if (!t) return
      if (!pos && /^(n[°o]?\s*\.?\s*pos|pos(ition)?\.?$|n[°o]\s*(art|position))/.test(t)) pos = col
      else if (!designation && /^(designation|libelle|description|texte)/.test(t)) designation = col
      else if (!unit && /^(unite|un\.?$|u\.?$)/.test(t)) unit = col
      else if (/^(qte|quantite|qt[ée]\.?|quant)/.test(t)) qty.push({ col, label: cellText(cell.value) })
    })
    if (pos && designation && (unit || qty.length)) {
      return { headerRow: r, pos, designation, unit: unit || 0, qty }
    }
  }
  return null
}

function sheetScore(ws: Worksheet, cols: Columns): number {
  let n = 0
  for (let r = cols.headerRow + 1; r <= ws.rowCount; r++) {
    if (cellText(ws.getCell(r, cols.pos).value) && rowColor(ws, r, cols)) n++
  }
  return n
}

export function parseExcelPositions(ws: Worksheet, cols: Columns): ParsedPosition[] {
  const out: ParsedPosition[] = []
  let chapterCode = ''
  let chapterTitle = ''
  let chapterColor: 'jaune' | null = null
  let subCode = ''
  let subTitle = ''
  for (let r = cols.headerRow + 1; r <= ws.rowCount; r++) {
    const code = cellText(ws.getCell(r, cols.pos).value)
    const designation = cellText(ws.getCell(r, cols.designation).value)
    if (!code || !designation) continue
    if (!/^\d/.test(code)) continue // « Remarques », totaux, TVA…
    const unit = cols.unit ? cellText(ws.getCell(r, cols.unit).value) : ''
    const qty = cols.qty.map((q) => ({ label: q.label, value: formatQty(ws.getCell(r, q.col).value) }))
    const hasQty = qty.some((q) => q.value !== '' && q.value !== '0')
    const color = rowColor(ws, r, cols)

    if (!unit && !hasQty) {
      // Titre de chapitre (ou de sous-chapitre s'il porte un point : 100.1)
      if (code.includes('.') && chapterCode) {
        subCode = code
        subTitle = designation
      } else {
        chapterCode = code
        chapterTitle = designation
        subCode = ''
        subTitle = ''
        chapterColor = color === 'jaune' ? 'jaune' : null
      }
      continue
    }
    out.push({
      code,
      designation,
      unit,
      qty,
      color: color ?? chapterColor,
      chapterCode,
      chapterTitle,
      subCode,
      subTitle,
    })
  }
  return out
}

// ---------- PDF de soumission généré (sans prix) ----------

/** Repère inscrit dans les mots-clés du PDF généré : sert à ne PAS ajouter de page de garde (voir extractPages.ts). */
export const EXCEL_PDF_MARKER = 'induni-soumission-excel'

const PAGE_W = 595
const PAGE_H = 842
const MARGIN = 40

function safe(text: string, font: PDFFont): string {
  const set = new Set(font.getCharacterSet())
  const map: Record<string, string> = {
    '≥': '>=', '≤': '<=', '−': '-', '‑': '-', '→': '->', '⌀': 'Ø', '’': "'", '‘': "'", '“': '"', '”': '"',
    ' ': ' ', ' ': ' ', '\t': ' ', '\n': ' ', '\r': ' ',
  }
  let s = ''
  for (const ch of text) {
    const rep = map[ch] ?? ch
    for (const c of rep) s += set.has(c.codePointAt(0)!) ? c : '?'
  }
  return s
}

function wrap(text: string, font: PDFFont, size: number, maxW: number): string[] {
  const words = text.split(' ')
  const lines: string[] = []
  let cur = ''
  for (const w of words) {
    const test = cur ? cur + ' ' + w : w
    if (font.widthOfTextAtSize(test, size) <= maxW) cur = test
    else {
      if (cur) lines.push(cur)
      cur = w
    }
  }
  if (cur) lines.push(cur)
  return lines.length ? lines : ['']
}

interface LotDraft {
  key: string
  color: 'jaune' | 'autre'
  chapterCode: string
  chapterTitle: string
  subCode: string
  subTitle: string
  positions: ParsedPosition[]
}

async function buildSubmissionPdf(
  drafts: LotDraft[],
  sheetName: string,
): Promise<{ data: ArrayBuffer; pagesByKey: Map<string, number[]>; positionPage: Map<ParsedPosition, number> }> {
  const pdf = await PDFDocument.create()
  pdf.setKeywords([EXCEL_PDF_MARKER])
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const pagesByKey = new Map<string, number[]>()
  const positionPage = new Map<ParsedPosition, number>()

  const qtyLabels = (d: LotDraft) => (d.positions[0]?.qty ?? []).map((q) => q.label)

  for (const d of drafts) {
    const labels = qtyLabels(d)
    const qtyColW = 62
    const unitW = 34
    const posW = 56
    const tableRight = PAGE_W - MARGIN
    const qtyStart = tableRight - qtyColW * labels.length
    const unitX = qtyStart - unitW
    const desX = MARGIN + posW
    const desW = unitX - desX - 6

    let page = pdf.addPage([PAGE_W, PAGE_H])
    let y = PAGE_H - MARGIN
    const pages: number[] = [pdf.getPageCount()]

    const title = d.subCode ? `${d.chapterCode} ${d.chapterTitle} — ${d.subCode} ${d.subTitle}` : `${d.chapterCode} ${d.chapterTitle}`
    const drawHeader = (continued: boolean) => {
      page.drawText(safe(`Soumission — ${sheetName}`, font), { x: MARGIN, y, size: 8, font, color: rgb(0.4, 0.4, 0.4) })
      y -= 16
      for (const l of wrap(safe(title + (continued ? ' (suite)' : ''), bold), bold, 12, PAGE_W - 2 * MARGIN)) {
        page.drawText(l, { x: MARGIN, y, size: 12, font: bold })
        y -= 15
      }
      page.drawText(d.color === 'jaune' ? 'Prestation : fourniture uniquement' : 'Prestation : fourniture et pose', {
        x: MARGIN, y, size: 9, font,
      })
      y -= 18
      page.drawText('N° pos.', { x: MARGIN, y, size: 8, font: bold })
      page.drawText('Désignation', { x: desX, y, size: 8, font: bold })
      page.drawText('Unité', { x: unitX, y, size: 8, font: bold })
      labels.forEach((l, i) => page.drawText(safe(l, bold), { x: qtyStart + i * qtyColW, y, size: 8, font: bold }))
      y -= 4
      page.drawLine({ start: { x: MARGIN, y }, end: { x: tableRight, y }, thickness: 0.5, color: rgb(0.5, 0.5, 0.5) })
      y -= 12
    }
    drawHeader(false)

    for (const p of d.positions) {
      const lines = wrap(safe(p.designation, font), font, 8, desW)
      const h = lines.length * 10 + 4
      if (y - h < MARGIN) {
        page = pdf.addPage([PAGE_W, PAGE_H])
        y = PAGE_H - MARGIN
        pages.push(pdf.getPageCount())
        drawHeader(true)
      }
      page.drawText(safe(p.code, font), { x: MARGIN, y, size: 8, font })
      lines.forEach((l, i) => page.drawText(l, { x: desX, y: y - i * 10, size: 8, font }))
      page.drawText(safe(p.unit, font), { x: unitX, y, size: 8, font })
      p.qty.forEach((q, i) => page.drawText(safe(q.value, font), { x: qtyStart + i * qtyColW, y, size: 8, font }))
      positionPage.set(p, pdf.getPageCount())
      y -= h
    }
    pagesByKey.set(d.key, pages)
  }

  const bytes = await pdf.save()
  const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  return { data, pagesByKey, positionPage }
}

export interface ExcelAnalyzeResult extends AnalyzeResult {
  pdfData: ArrayBuffer
  sheetName: string
}

export async function analyzeSubmissionExcel(data: ArrayBuffer): Promise<ExcelAnalyzeResult> {
  const ExcelJS = (await import('exceljs')).default
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(data.slice(0))

  let best: { ws: Worksheet; cols: Columns; score: number } | null = null
  for (const ws of wb.worksheets) {
    const cols = findColumns(ws)
    if (!cols) continue
    const score = sheetScore(ws, cols)
    if (!best || score > best.score) best = { ws, cols, score }
  }
  if (!best) throw new Error("Aucune feuille de soumission trouvée (colonnes « N° pos. », « Désignation », « Unité », « Qté »).")

  const positions = parseExcelPositions(best.ws, best.cols).filter((p) => p.color)
  const sheetName = best.ws.name
  const cfc = (sheetName.match(/CAN\s*(\d+)/i) ?? sheetName.match(/(\d{3})/))?.[1] ?? ''

  const groups = new Map<string, LotDraft>()
  for (const p of positions) {
    const color = p.color!
    const key = `${color}|${p.chapterCode}|${p.subCode}`
    const g = groups.get(key)
    if (g) g.positions.push(p)
    else
      groups.set(key, {
        key,
        color,
        chapterCode: p.chapterCode,
        chapterTitle: p.chapterTitle,
        subCode: p.subCode,
        subTitle: p.subTitle,
        positions: [p],
      })
  }
  const drafts = Array.from(groups.values())

  const { data: pdfData, pagesByKey, positionPage } = await buildSubmissionPdf(drafts, sheetName)

  const zones: DetectedZone[] = []
  const lots: Lot[] = drafts.map((d): Lot => {
    const zoneIds: string[] = []
    for (const p of d.positions) {
      const id = uid()
      zoneIds.push(id)
      zones.push({
        id,
        page: positionPage.get(p) ?? 1,
        chapterCode: d.chapterCode,
        chapterTitle: d.chapterTitle,
        subChapterCode: d.subCode,
        subChapterTitle: d.subTitle,
        cfcCode: cfc,
        text: p.designation,
        color: d.color,
      })
    }
    const title = d.subCode ? `${d.chapterCode} ${d.chapterTitle} — ${d.subCode} ${d.subTitle}` : `${d.chapterCode} ${d.chapterTitle}`
    const sample = d.positions.map((p) => p.designation.slice(0, 200)).join(' ').slice(0, 800)
    return {
      id: uid(),
      title,
      cfcCode: cfc,
      chapterCode: d.chapterCode,
      chapterTitle: d.chapterTitle,
      subChapterCode: d.subCode,
      subChapterTitle: d.subTitle,
      prestationType: (d.color === 'jaune' ? 'fourniture' : 'fourniture_pose') as PrestationType,
      pages: pagesByKey.get(d.key) ?? [1],
      positionCount: zoneIds.length,
      zoneIds,
      validated: false,
      categories: suggestCategories(`${title} ${d.chapterTitle} ${d.subTitle} ${sample}`),
      suppliers: [],
      followUp: [],
    }
  })

  return { zones, lots, numPages: lots.reduce((n, l) => n + l.pages.length, 0), pdfData, sheetName }
}
