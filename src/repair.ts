import { PDFDocument } from 'pdf-lib'
import type { Submission } from './types'
import { buildLotEmail } from './email/draftEmail'
import { EXCEL_PDF_MARKER } from './excel/analyzeExcel'

/**
 * Remise en état, à l'ouverture, des soumissions créées avec des versions antérieures (sans
 * qu'il faille réimporter le fichier ni perdre le travail préliminaire) :
 *  1. lot sans e-mail préparé (ex. lot issu d'une scission) → brouillon généré, sans toucher aux
 *     fournisseurs ni aux lots déjà envoyés ;
 *  2. PDF généré depuis un Excel sans le repère « pas de page de garde » → repère ajouté (les pages
 *     ne changent pas).
 * Renvoie null si rien n'est à corriger.
 */
export async function repairSubmission(sub: Submission): Promise<Submission | null> {
  let changed = false
  const now = new Date().toISOString()

  const lots = sub.lots.map((lot) => {
    if (lot.emailSubject || lot.followUp.some((f) => f.status === 'envoye')) return lot
    changed = true
    const { subject, body } = buildLotEmail(lot, sub.info)
    return { ...lot, emailSubject: subject, emailBody: body, emailGeneratedAt: now }
  })

  let pdfData = sub.pdfData
  if (pdfData && /\.xlsx$/i.test(sub.pdfFileName ?? '')) {
    try {
      const doc = await PDFDocument.load(pdfData.slice(0))
      if (!(doc.getKeywords() ?? '').includes(EXCEL_PDF_MARKER)) {
        doc.setKeywords([EXCEL_PDF_MARKER])
        const bytes = await doc.save()
        pdfData = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
        changed = true
      }
    } catch (err) {
      console.error('Réparation du PDF Excel impossible', err)
    }
  }

  return changed ? { ...sub, lots, pdfData } : null
}
