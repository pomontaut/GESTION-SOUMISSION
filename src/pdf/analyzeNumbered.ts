import { pdfjsLib } from './pdfjs'
import type { DetectedZone, Lot, PrestationType } from '../types'
import { uid } from '../types'
import { suggestCategories } from '../data/categorize'
import { groupLines, type TextLine } from './analyze'

/**
 * Méthode pour les soumissions « à positions numérotées » (export Messerli : « Pos. Description Un.
 * Quantité Prix », positions 3.1.1.4, chapitres « 3 SOUS SOL », bandeaux « CFC 211.5 - BETON ARME »),
 * qui n'ont PAS les bandeaux « CAN Construction : <code> » de l'analyse CAN (analyze.ts).
 *
 * 1. Surlignages = annotations PDF « Highlight » (couleur exacte + QuadPoints), jamais des pixels.
 *    jaune = fourniture seule ; orange / rose / autre couleur = fourniture et pose ;
 *    cyan clair, vert et turquoise = IGNORÉS (blocs de chapitre, démolitions : jamais des lots).
 * 2. Le texte sous chaque zone est rattaché à sa POSITION (dernier n° de position imprimé au-dessus),
 *    au chapitre de 1er niveau (« 3 SOUS SOL ») et au bandeau CFC en vigueur, ainsi qu'à la soumission (n° 301…).
 * 3. RÈGLE UTILISATEUR (02.12.2026, soumission 26-40 Vernier) : un lot = une FAMILLE d'article (armatures,
 *    coffrages, isolation…) × un type de prestation × une soumission. Les surlignages de la même famille
 *    répartis sur plusieurs ÉTAGES / chapitres (3 SOUS SOL, 4 REZ DE CHAUSSEE, 5 1er ETAGE…) forment UN SEUL
 *    lot (pages et positions réunies) : on consulte les fournisseurs une fois pour toute la famille, pas une
 *    fois par étage. Fourniture seule (jaune) et fourniture + pose restent des lots distincts.
 */

const POS_RE = /^(\d+(?:\.\d+)+)\s/
const CHAPTER_RE = /^(\d{1,2})\s+([A-ZÀ-Þ][A-ZÀ-Þ0-9 '’\-/().]{2,})$/
const CFC_HEAD_RE = /^CFC\s+(\d{3}(?:\.\d+)?(?:-\d{3}(?:\.\d+)?)*)\s*-\s*(.+)$/
const SOUM_RE = /^Soumission\s*n°\s*(\d{3})/
const BANNER_RE = /^(Projet|Objets|Page|Soumission)\s*:?/
const COL_HEAD_RE = /^Pos\.\s+Description/

export const IGNORED_HIGHLIGHT_COLORS: Record<string, [number, number, number]> = {
  'cyan clair': [0.75, 1, 1],
  vert: [0.6, 0.98, 0.6],
  turquoise: [0.69, 0.93, 0.93],
}
const TOL = 0.04

/** null = couleur ignorée ; sinon type de prestation. */
export function classifyHighlightColor(rgb: ArrayLike<number>): 'jaune' | 'autre' | null {
  const c = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255]
  const close = (t: number[]) => c.every((v, i) => Math.abs(v - t[i]) <= TOL)
  if (Object.values(IGNORED_HIGHLIGHT_COLORS).some(close)) return null
  return close([1, 1, 0]) ? 'jaune' : 'autre'
}

const FAMILIES: Array<[string, RegExp]> = [
  ['Armatures', /armature|acier\s*b\s*500|b\s*500\s*[ab]|treillis|distanceur|ligature|barres?\s+d'/i],
  ['Coffrages', /coffrage|étayage|etayage|banche/i],
  ['Isolation', /isolant|isolation|\bxps\b|\beps\b|laine de|polystyr/i],
  ['Étanchéité', /étanch|etanch|bitume|barrapren|sikadur|combiflex|waterstop|sika/i],
  ['Maçonnerie', /brique|plot|parpaing|linteau|kubrix|silico/i],
  ['Béton', /b[ée]ton|\bbpe\b|ciment|mortier|chape/i],
  ['Canalisations', /tuyau|canalisation|drainage|regard|\bpvc\b|\bpe\b|\bpp\b/i],
  ['Fixations / Divers', /cheville|ancrage|goujon|\bvis\b|boulon|scell|schöck|schock|isokorb/i],
]
export function familyOf(text: string): string {
  return FAMILIES.find(([, rx]) => rx.test(text))?.[0] ?? 'Autres'
}

export function isNumberedSubmissionText(pagesText: string[]): boolean {
  const joined = pagesText.slice(0, 60)
  const hasCan = joined.some((t) => /CAN Construction\s*:\s*\d+/.test(t))
  const hasPos = joined.filter((t) => /Pos\.\s+Description/.test(t)).length >= 3
  return !hasCan && hasPos
}

export async function isNumberedSubmission(data: ArrayBuffer): Promise<boolean> {
  const doc = await pdfjsLib.getDocument({ data: data.slice(0) }).promise
  const texts: string[] = []
  for (let p = 1; p <= Math.min(doc.numPages, 60); p++) {
    const tc = await (await doc.getPage(p)).getTextContent()
    texts.push(tc.items.map((it) => ('str' in it ? it.str : '')).join(' '))
  }
  return isNumberedSubmissionText(texts)
}

interface Anchor {
  page: number
  y: number
  pos: string
}
interface Quad {
  x0: number
  y0: number
  x1: number
  y1: number
}

function quadsOf(a: { quadPoints?: unknown; rect: number[] }): Quad[] {
  const q = a.quadPoints as Array<Array<{ x: number; y: number }>> | undefined
  if (Array.isArray(q) && q.length && Array.isArray(q[0]) && q[0].length >= 4) {
    return q.map((pts) => {
      const xs = pts.map((p) => p.x)
      const ys = pts.map((p) => p.y)
      return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
    })
  }
  const [x0, y0, x1, y1] = a.rect
  return [{ x0, y0, x1, y1 }]
}

interface Hit {
  kind: 'jaune' | 'autre'
  page: number
  y: number
  text: string
  soum: string
  chapterCode: string
  chapterTitle: string
  cfc: string
  cfcTitle: string
  positions: string[]
}

export async function analyzeNumberedPdf(data: ArrayBuffer): Promise<{ zones: DetectedZone[]; lots: Lot[]; numPages: number; ignored: number }> {
  const doc = await pdfjsLib.getDocument({ data: data.slice(0) }).promise
  const hits: Hit[] = []
  let ignored = 0

  // état courant, conservé d'une page à l'autre
  let soum = ''
  let chapterCode = ''
  let chapterTitle = ''
  let cfc = ''
  let cfcTitle = ''
  const anchors: Anchor[] = []

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p)
    const [annots, tc] = await Promise.all([page.getAnnotations(), page.getTextContent()])
    const lines: TextLine[] = groupLines(tc.items as Array<{ str: string; transform: number[] }>)

    // état tel qu'il est AU DÉBUT de chaque ligne (les en-têtes changent l'état en cours de page)
    const stateAt: Array<{ soum: string; chapterCode: string; chapterTitle: string; cfc: string; cfcTitle: string }> = []
    const pageAnchors: Anchor[] = []
    lines.forEach((l, i) => {
      const m = l.text.match(SOUM_RE)
      if (m && l.y > 760) soum = m[1]
      if (BANNER_RE.test(l.text) || COL_HEAD_RE.test(l.text)) {
        stateAt.push({ soum, chapterCode, chapterTitle, cfc, cfcTitle })
        return
      }
      const c = l.text.match(CFC_HEAD_RE)
      if (c) {
        cfc = c[1]
        cfcTitle = c[2].trim()
        const next = lines[i + 1]
        if (next && /^[A-ZÀ-Þ0-9 '’\-/().,]+$/.test(next.text) && !POS_RE.test(next.text) && !CHAPTER_RE.test(next.text)) cfcTitle += ' ' + next.text.trim()
      } else {
        const ch = l.text.match(CHAPTER_RE)
        if (ch) {
          chapterCode = ch[1]
          chapterTitle = ch[2].trim()
        }
      }
      const pm = l.text.match(POS_RE)
      if (pm) pageAnchors.push({ page: p, y: l.y, pos: pm[1] })
      stateAt.push({ soum, chapterCode, chapterTitle, cfc, cfcTitle })
    })
    anchors.push(...pageAnchors)

    for (const a of annots as Array<{ subtype: string; color?: Uint8ClampedArray; rect: number[]; quadPoints?: unknown }>) {
      if (a.subtype !== 'Highlight' || !a.color) continue
      const kind = classifyHighlightColor(a.color)
      if (kind === null) {
        ignored++
        continue
      }
      const quads = quadsOf(a)
      const inside = (x: number, y: number) => quads.some((q) => x >= q.x0 - 2 && x <= q.x1 + 2 && y >= q.y0 - 2 && y <= q.y1 + 2)
      const idx = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.items.some((it) => inside(it.x, it.y + 2)))
      if (!idx.length) continue
      const text = idx.map(({ l }) => l.text).join(' ').replace(/\s+/g, ' ').trim()
      const st = stateAt[idx[0].i] ?? { soum, chapterCode, chapterTitle, cfc, cfcTitle }
      // positions couvertes : dernier n° imprimé à/au-dessus de chaque ligne retenue (sur la page, sinon page précédente)
      const positions = new Set<string>()
      for (const { l } of idx) {
        const above = [...anchors].reverse().find((an) => an.page < p || (an.page === p && an.y >= l.y - 1))
        if (above) positions.add(above.pos)
      }
      hits.push({
        kind, page: p, y: idx[0].l.y, text, soum: st.soum, chapterCode: st.chapterCode, chapterTitle: st.chapterTitle,
        cfc: st.cfc, cfcTitle: st.cfcTitle, positions: [...positions],
      })
    }
  }

  const zones: DetectedZone[] = hits.map((h) => ({
    id: uid(),
    page: h.page,
    chapterCode: h.chapterCode,
    chapterTitle: h.chapterTitle,
    subChapterCode: h.positions.join(', '),
    subChapterTitle: familyOf(h.text),
    cfcCode: h.cfc,
    text: h.text,
    color: h.kind,
  }))

  // lots : famille × prestation × soumission — les étages / chapitres différents sont REGROUPÉS dans un même lot
  interface G { kind: 'jaune' | 'autre'; family: string; h: Hit; pages: Set<number>; zoneIds: string[]; sample: string; firstOrder: number }
  const groups = new Map<string, G>()
  hits.forEach((h, i) => {
    const family = familyOf(h.text)
    const key = `${h.kind}|${family}|${h.soum}` // pas de chapitre/étage ni de CFC dans la clé : voir règle ci-dessus
    const g = groups.get(key)
    if (g) {
      g.pages.add(h.page)
      g.zoneIds.push(zones[i].id)
      if (g.sample.length < 800) g.sample += ' ' + h.text.slice(0, 200)
    } else {
      groups.set(key, { kind: h.kind, family, h, pages: new Set([h.page]), zoneIds: [zones[i].id], sample: h.text.slice(0, 200), firstOrder: i })
    }
  })

  const familyOrder: string[] = []
  Array.from(groups.values()).forEach((g) => { if (!familyOrder.includes(g.family)) familyOrder.push(g.family) })

  const lots: Lot[] = Array.from(groups.values())
    .sort((a, b) => familyOrder.indexOf(a.family) - familyOrder.indexOf(b.family) || Math.min(...a.pages) - Math.min(...b.pages))
    .map((g): Lot => {
      const title = g.h.soum ? `${g.family} — Soum. ${g.h.soum}` : g.family
      return {
        id: uid(),
        title,
        cfcCode: g.h.cfc,
        chapterCode: g.h.chapterCode,
        chapterTitle: g.h.chapterTitle,
        subChapterCode: g.family,
        subChapterTitle: g.h.cfcTitle,
        prestationType: (g.kind === 'jaune' ? 'fourniture' : 'fourniture_pose') as PrestationType,
        pages: Array.from(g.pages).sort((a, b) => a - b),
        positionCount: g.zoneIds.length,
        zoneIds: g.zoneIds,
        validated: false,
        categories: suggestCategories(`${g.family} ${g.h.cfcTitle} ${g.sample}`),
        suppliers: [],
        followUp: [],
      }
    })

  return { zones, lots, numPages: doc.numPages, ignored }
}
