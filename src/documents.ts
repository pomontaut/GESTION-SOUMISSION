import type { Lot, Submission, SubmissionDocument } from './types'

export const LEGACY_DOC_ID = 'doc-1'

/** Documents d'une soumission, y compris l'ancien PDF unique des soumissions déjà enregistrées. */
export function submissionDocs(s: Submission): SubmissionDocument[] {
  if (s.documents && s.documents.length) return s.documents
  if (s.pdfData) {
    return [{ id: LEGACY_DOC_ID, label: labelFromFileName(s.pdfFileName ?? ''), fileName: s.pdfFileName ?? 'soumission.pdf', data: s.pdfData }]
  }
  return []
}

/** Document auquel se rapportent les pages d'un lot (docId absent = premier document). */
export function docForLot(s: Submission, lot: { docId?: string }): SubmissionDocument | undefined {
  const docs = submissionDocs(s)
  return docs.find((d) => d.id === lot.docId) ?? (lot.docId ? undefined : docs[0])
}

export function docLabelForLot(s: Submission, lot: Pick<Lot, 'docId'>): string {
  const docs = submissionDocs(s)
  if (docs.length < 2) return ''
  return docForLot(s, lot)?.label ?? ''
}

/** « 27-01 - Jardin de Lully - BA - Achats (ID 1).pdf » → « BA » ; sinon début du nom. */
export function labelFromFileName(name: string): string {
  const base = name.replace(/\.pdf$/i, '')
  const m = base.match(/(?:^|[\s_-])(BA|MA|GC|CVC|CVSE|ELEC|SAN|AME|ARCH)(?=[\s_-]|$)/i)
  if (m) return m[1].toUpperCase()
  return base.slice(0, 12) || 'PDF'
}
