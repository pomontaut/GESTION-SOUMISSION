import { pdfjsLib } from './pdfjs'
import type { DetectedZone, Lot, PrestationType } from '../types'
import { uid } from '../types'
import { suggestCategories, suggestCategoriesByKeywords } from '../data/categorize'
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

// « 3.00 m, y c contre-flèche » (suite d'un libellé) n'est pas une position : pas suivi d'une unité
const POS_RE = /^(\d+(?:\.\d+)+)\s(?!(?:m|cm|mm|ml|m2|m²|m3|kg|%)\b)/
const CHAPTER_RE = /^(\d{1,2})\s+([A-ZÀ-Þ][A-ZÀ-Þ0-9 '’\-/().]{2,})$/
const CFC_HEAD_RE = /^CFC\s+(\d{3}(?:\.\d+)?(?:-\d{3}(?:\.\d+)?)*)\s*-\s*(.+)$/
// variante « Art. Libellé » (ETEC SA) : « CFC 211.0 Installations du maçon » sans tiret ; les récapitulatifs « CFC 211.5 Total … » sont exclus
const CFC_HEAD_PLAIN_RE = /^CFC\s+(\d{3}(?:\.\d+)?)\s+(?!Total\b)([A-Za-zÀ-ÿ].+)$/
// chapitre de 1er niveau en casse mixte (« 3  Armatures, fourniture et pose », « 12 Essais de matériaux ») : seulement pour les documents « Art. Libellé »
const CHAPTER_MIXED_RE = /^(\d{1,2})\s+(?!TOTAL\b)([A-ZÀ-Þ][^\n]{2,})$/
const SOUM_RE = /^Soumission\s*n°\s*(\d{3})/
const BANNER_RE = /^(Projet|Objets|Page|Soumission)\s*:?/
const COL_HEAD_RE = /^(?:Pos\.\s+Description|Art\.\s+Libell[ée])/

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
  ['Essais de matériaux', /essais?\s+de\s+mat[ée]ri|[ée]prouvette/i],
  ['Armatures', /armature|acier\s*b\s*500|b\s*500\s*[ab]|treillis|distanceur|ligature|barres?\s+d'/i],
  ['Coffrages', /coffrage|étayage|etayage|banche/i],
  ['Éléments préfabriqués', /pr[ée]fabriqu|pilier\s+de\s+type|plaques?\s+de\s+r[ée]partition|parcova|saut[\s-]de[\s-]loup/i],
  ['Isolation', /isolant|isolation|\bxps\b|\beps\b|laine de|polystyr|foamglass|joint\s+thermique/i],
  ['Joints', /joints?\s+de\s+(dallage|dilatation)|joindal|fuko/i],
  ['Étanchéité', /étanch|etanch|bitume|barrapren|sikadur|combiflex|waterstop|sika/i],
  ['Maçonnerie', /brique|plot|parpaing|linteau|kubrix|silico|agglom|ma[çc]onnerie|enduit/i],
  ['Béton', /b[ée]ton|\bbpe\b|ciment|mortier|chape/i],
  ['Canalisations', /tuyau|canalisation|drainage|caniveau|caillebotis|\baco\b|regard|\bpvc\b|\bpe\b|\bpp\b/i],
  ['Finitions de surface', /talochage|finitions?\b|h[ée]licopt|surfaçage|produit de cure/i],
  ['Fixations / Divers', /cheville|ancrage|goujon|\bvis\b|boulon|scell|schöck|schock|isokorb/i],
]
export function familyOf(text: string): string {
  return FAMILIES.find(([, rx]) => rx.test(text))?.[0] ?? 'Autres'
}
/**
 * Famille d'une zone, par ordre de priorité : le TITRE DU CHAPITRE de 1er niveau quand il nomme une famille, puis le titre de la position parente (5.8 pour 5.8.1), puis le début du libellé surligné (jamais le texte entier d'abord : « … avec armature traversante » ne fait pas d'un joint de dallage une armature), puis tout le texte. Détail du premier : (« 3 Armatures,
 * fourniture et pose » : consoles Schöck, goujons, coupleurs… = Armatures ; « 2 Coffrages » = Coffrages), sinon le texte
 * surligné (chapitres « 3 SOUS SOL » = étages, sans famille).
 */
export function zoneFamily(text: string, chapterTitle: string, parent = '', head = ''): string {
  // zone qui COMMENCE par son n° de position : le parent passe avant le libellé ; zone de suite de position (texte sans n°) : libellé, texte, parent en dernier
  const startsWithPos = /^\d+(?:\.\d+)+\s/.test(text)
  const chain = startsWithPos ? [chapterTitle, parent, head || text.slice(0, 90), text] : [chapterTitle, head || text.slice(0, 90), text, parent]
  for (const t of chain) {
    const f = familyOf(t)
    if (f !== 'Autres') return f
  }
  return 'Autres'
}

export function isNumberedSubmissionText(pagesText: string[]): boolean {
  const joined = pagesText.slice(0, 60)
  const hasCan = joined.some((t) => /CAN Construction\s*:\s*\d+/.test(t))
  const hasPos = joined.filter((t) => /(?:Pos\.\s+Description|Art\.\s+Libell[ée]|\bU\s+Quantité\s+Prix en CHF)/.test(t)).length >= 3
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
  text: string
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
  /** titre de la position parente (ex. « 5.8 Pose d'isolation Foamglass » pour 5.8.1) et début du libellé surligné */
  parent: string
  head: string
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
  let artMode = false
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
      if (COL_HEAD_RE.test(l.text) && /^Art\./.test(l.text)) artMode = true
      if (BANNER_RE.test(l.text) || COL_HEAD_RE.test(l.text)) {
        stateAt.push({ soum, chapterCode, chapterTitle, cfc, cfcTitle })
        return
      }
      const c = l.text.match(CFC_HEAD_RE) ?? (artMode ? l.text.match(CFC_HEAD_PLAIN_RE) : null)
      if (c) {
        cfc = c[1]
        cfcTitle = c[2].trim()
        const next = lines[i + 1]
        if (next && /^[A-ZÀ-Þ0-9 '’\-/().,]+$/.test(next.text) && !POS_RE.test(next.text) && !CHAPTER_RE.test(next.text)) cfcTitle += ' ' + next.text.trim()
      } else {
        const ch = l.text.match(CHAPTER_RE) ?? (artMode && !POS_RE.test(l.text) ? l.text.match(CHAPTER_MIXED_RE) : null)
        if (ch) {
          chapterCode = ch[1]
          chapterTitle = ch[2].trim()
        }
      }
      const pm = l.text.match(POS_RE)
      if (pm) pageAnchors.push({ page: p, y: l.y, pos: pm[1], text: l.text })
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
      const firstPos = [...positions][0] ?? ''
      const section = [...anchors].reverse().find((an) => an.pos === firstPos)?.text ?? ''
      const parentPos = firstPos.split('.').length >= 3 ? firstPos.split('.').slice(0, -1).join('.') : ''
      const parent = (parentPos ? [...anchors].reverse().find((an) => an.pos === parentPos)?.text ?? '' : '') || (/^\d+(?:\.\d+)+\s/.test(text) ? '' : section)
      hits.push({
        kind, page: p, y: idx[0].l.y, text, soum: st.soum, chapterCode: st.chapterCode, chapterTitle: st.chapterTitle,
        cfc: st.cfc, cfcTitle: st.cfcTitle, positions: [...positions], parent, head: text.split(/\s(?:m²|m2|m3|ml|kg|u|bloc|gl|pce|to|h|jour)\s+[\d ]/)[0].slice(0, 90),
      })
    }
  }

  const zones: DetectedZone[] = hits.map((h) => ({
    id: uid(),
    page: h.page,
    chapterCode: h.chapterCode,
    chapterTitle: h.chapterTitle,
    subChapterCode: h.positions.join(', '),
    subChapterTitle: zoneFamily(h.text, h.chapterTitle, h.parent, h.head),
    cfcCode: h.cfc,
    text: h.text,
    color: h.kind,
  }))

  // lots : famille × prestation × soumission — les étages / chapitres différents sont REGROUPÉS dans un même lot
  interface G { kind: 'jaune' | 'autre'; family: string; h: Hit; pages: Set<number>; zoneIds: string[]; sample: string; firstOrder: number }
  const groups = new Map<string, G>()
  hits.forEach((h, i) => {
    const family = zoneFamily(h.text, h.chapterTitle, h.parent, h.head)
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
        categories: (() => {
          const text = `${g.family} ${g.h.cfcTitle} ${g.sample}`
          const cats = suggestCategories(text)
          if (cats.length) return cats
          const ids = new Set(g.zoneIds)
          return suggestCategoriesByKeywords(`${text} ${zones.filter((z) => ids.has(z.id)).map((z) => z.text).join(' ')}`)
        })(),
        suppliers: [],
        followUp: [],
      }
    })

  return { zones, lots, numPages: doc.numPages, ignored }
}
