import { PDFDocument } from 'pdf-lib'
import type { Lot, DetectedZone, Submission, SubmissionDocument } from '../types'

/**
 * Plusieurs soumissions PDF pour un même projet (ex. BA et MA) : elles sont FUSIONNÉES en un seul
 * PDF (`Submission.pdfData`, stocké tel quel côté serveur) ; les n° de pages des lots/zones/caviardages
 * du 2e document (et suivants) sont décalés du nombre de pages qui le précèdent. `documents` garde
 * le découpage (pageStart/pageCount) pour afficher l'origine d'un lot et retirer un document.
 */

/** « 27-01 - Jardin de Lully - BA - Achats (ID 1).pdf » → « BA » ; sinon début du nom. */
export function labelFromFileName(name: string): string {
  const base = name.replace(/\.(pdf|xlsx)$/i, '')
  const m = base.match(/(?:^|[\s_-])(BA|MA|GC|CVC|CVSE|ELEC|SAN|AME|ARCH)(?=[\s_-]|$)/i)
  if (m) return m[1].toUpperCase()
  return base.slice(0, 12) || 'PDF'
}

export function uniqueLabel(label: string, taken: string[]): string {
  if (!taken.includes(label)) return label
  let n = 2
  while (taken.includes(`${label} ${n}`)) n++
  return `${label} ${n}`
}

export async function pageCountOf(data: ArrayBuffer): Promise<number> {
  return (await PDFDocument.load(data.slice(0), { ignoreEncryption: true })).getPageCount()
}

/** Documents de la soumission ; une ancienne soumission à PDF unique = un seul document. */
export async function submissionDocuments(s: Submission): Promise<SubmissionDocument[]> {
  if (s.documents && s.documents.length) return s.documents
  if (!s.pdfData || s.excel) return []
  const fileName = s.pdfFileName ?? 'soumission.pdf'
  return [{ id: 'doc-1', label: labelFromFileName(fileName), fileName, pageStart: 1, pageCount: await pageCountOf(s.pdfData) }]
}

/** Document auquel appartient une page du PDF fusionné (seulement s'il y en a plusieurs). */
export function docOfPage(docs: SubmissionDocument[] | undefined, page: number): SubmissionDocument | undefined {
  if (!docs || docs.length < 2) return undefined
  return docs.find((d) => page >= d.pageStart && page < d.pageStart + d.pageCount)
}

export function docLabelOfLot(s: Pick<Submission, 'documents'>, lot: Pick<Lot, 'pages'>): string {
  return (lot.pages.length ? docOfPage(s.documents, lot.pages[0])?.label : '') ?? ''
}

export async function appendPdf(existing: ArrayBuffer | undefined, added: ArrayBuffer): Promise<ArrayBuffer> {
  const out = existing ? await PDFDocument.load(existing.slice(0), { ignoreEncryption: true }) : await PDFDocument.create()
  const src = await PDFDocument.load(added.slice(0), { ignoreEncryption: true })
  const pages = await out.copyPages(src, src.getPageIndices())
  pages.forEach((p) => out.addPage(p))
  return toArrayBuffer(await out.save())
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

export function shiftPages(zones: DetectedZone[], lots: Lot[], offset: number): { zones: DetectedZone[]; lots: Lot[] } {
  if (!offset) return { zones, lots }
  return {
    zones: zones.map((z) => ({ ...z, page: z.page + offset })),
    lots: lots.map((l) => ({
      ...l,
      pages: l.pages.map((p) => p + offset),
      redactions: l.redactions?.map((r) => ({ ...r, page: r.page + offset })),
    })),
  }
}

/** Ajoute « — BA » au titre des lots quand le projet a plusieurs documents (distingue les lots de même famille). */
export function tagLotTitles(lots: Lot[], docs: SubmissionDocument[]): Lot[] {
  if (docs.length < 2) return lots
  return lots.map((l) => {
    const d = docOfPage(docs, l.pages[0] ?? 0)
    if (!d || l.title.endsWith(` — ${d.label}`)) return l
    return { ...l, title: `${l.title} — ${d.label}` }
  })
}

/** Retire un document : pages supprimées du PDF fusionné, lots/zones renumérotés. */
export async function removeDocument(s: Submission, docId: string): Promise<Partial<Submission>> {
  const docs = await submissionDocuments(s)
  const doc = docs.find((d) => d.id === docId)
  if (!doc || !s.pdfData) return {}
  const start = doc.pageStart
  const end = doc.pageStart + doc.pageCount - 1
  const mapPage = (p: number) => (p > end ? p - doc.pageCount : p)
  const keepPage = (p: number) => p < start || p > end

  const out = await PDFDocument.load(s.pdfData.slice(0), { ignoreEncryption: true })
  for (let i = end - 1; i >= start - 1; i--) out.removePage(i)

  const rest = docs.filter((d) => d.id !== docId).map((d) => (d.pageStart > end ? { ...d, pageStart: d.pageStart - doc.pageCount } : d))
  const lots = s.lots
    .map((l) => ({
      ...l,
      pages: l.pages.filter(keepPage).map(mapPage),
      redactions: l.redactions?.filter((r) => keepPage(r.page)).map((r) => ({ ...r, page: mapPage(r.page) })),
    }))
    .filter((l) => l.pages.length > 0)
    .map((l) => ({ ...l, title: rest.length < 2 ? untag(l.title, rest.concat(doc)) : l.title }))
  const zones = s.zones.filter((z) => keepPage(z.page)).map((z) => ({ ...z, page: mapPage(z.page) }))
  return {
    pdfData: rest.length ? toArrayBuffer(await out.save()) : undefined,
    pdfFileName: rest.length ? rest.map((d) => d.fileName).join(' + ') : undefined,
    documents: rest,
    lots: rest.length ? lots : [],
    zones: rest.length ? zones : [],
  }
}

function untag(title: string, docs: SubmissionDocument[]): string {
  for (const d of docs) if (title.endsWith(` — ${d.label}`)) return title.slice(0, -(` — ${d.label}`).length)
  return title
}
