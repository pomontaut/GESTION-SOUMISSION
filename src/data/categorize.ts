import { ALL_CATEGORIES, CATEGORY_PHRASES } from './suppliers'

const STOPWORDS = new Set([
  'DE', 'DU', 'DES', 'LA', 'LE', 'LES', 'ET', 'EN', 'POUR', 'AVEC', 'SUR', 'AU', 'AUX', 'A', 'D',
  'ACC', 'SPECIAL', 'SPECIAUX', 'TYPE',
  // CAN boilerplate vocabulary: too generic (appears in almost every article) to be
  // discriminating for supplier-category matching.
  'MUR', 'MURS', 'DALLE', 'DALLES', 'RADIER', 'RADIERS', 'BETON', 'BETONNAGE', 'BETONNE',
  'COFFRAGE', 'COFFRAGES', 'ELEMENT', 'ELEMENTS', 'ELEMENTS', 'TRAVAUX', 'SURFACE', 'SURFACES',
  'ENSEMBLE', 'TOUTES', 'TOUTE', 'TOUS', 'COMPRIS', 'SUJETIONS', 'REPRISE', 'FOURNITURE', 'POSE',
  'EQUIVALENT', 'SELON', 'INDICATION', 'INDICATIONS', 'ARTICLE', 'ARTICLES', 'PLUS', 'VALUE',
  'PIECES', 'HAUTEUR', 'LARGEUR', 'EPAISSEUR', 'LONGUEUR', 'DIAMETRE', 'JUSQU', 'ENTRE',
])

function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
}

function significantWords(s: string): string[] {
  return normalize(s)
    .split(' ')
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w))
}

// A trailing parenthetical on a category name is a brand/product qualifier ("ARMATURES DE
// POINCONNEMENT (DURA)", "PILIERS BETON (Orso B)") that a submission's chapter title
// essentially never repeats verbatim - a real lot titled "Armatures de poinçonnement" has no
// way to also say "DURA". Required only when it actually appears (the literal full-name check
// below still uses the untouched category name), never as part of the word-overlap ratio.
function stripQualifier(category: string): string {
  return category.replace(/\s*\([^)]*\)\s*$/, '').trim()
}

// A category's required word and the word a real chapter title actually uses are sometimes a
// different derivation of the same real-world term, not just a plural - curated one confirmed
// pair at a time from real submissions, same spirit as STOPWORDS above:
//  - "ISOLANTS" (category noun) vs "isolation/isolations" (the verb-derived noun CAN titles use).
//  - "DESAMIANTAGE" (the trade name) vs "amiante" (what the text actually names: the material).
//  - "EXTRUDES" (category qualifier) vs "XPS" (the material's own name for extruded polystyrene,
//    almost always how a real position names it - "Swisspor XPS 300 SF").
const WORD_ALIASES: Record<string, string[]> = {
  ISOLANTS: ['ISOLATION', 'ISOLATIONS'],
  ISOLANT: ['ISOLATION', 'ISOLATIONS'],
  DESAMIANTAGE: ['AMIANTE'],
  EXTRUDES: ['XPS'],
  // « Acier d'armature résistant à la corrosion, Inox 4A / ACIGRIP » : le texte dit INOX, pas INOXYDABLE.
  INOXYDABLE: ['INOX', 'ACIGRIP'],
  // « Consoles pour dalles en porte-à-faux, type Schoeck-Isokorb » : la catégorie dit ISOLANTES, le texte « isolation ».
  ISOLANTES: ['ISOLATION', 'ISOKORB'],
}

// Tolerates a simple singular/plural mismatch between a category's word and the submission
// text ("APPUIS"/"un appui", "ETANCHEITE"/"étanchéités") - real chapter titles don't reliably
// use the same number as the category list, and the plain substring check below would
// otherwise miss both directions.
function haystackHasWord(haystack: string, word: string): boolean {
  // Whole-token matching (singular/plural tolerated), never a raw substring: "ESSAIS" used to be
  // found inside "NECESSAIRES" ("y compris rhabillage si nécessaire" is in almost every CAN article),
  // which proposed ESSAIS BETON suppliers (agnostic of nature) on any lot, e.g. a joint-injection
  // lot on "26-20 Surville 3". A long category word (>= 6 letters) may still match as the START of a
  // longer token (derived forms: ETANCHEITE/ETANCHEITES, ARMATURE/ARMATURES), never mid-word.
  const tokens = haystack.split(' ')
  const singular = word.endsWith('S') ? word.slice(0, -1) : word
  const hit = (w: string) =>
    tokens.some((t) => t === w || t === `${w}S` || (w.length >= 6 && t.startsWith(w)))
  if (hit(word) || hit(singular)) return true
  return (WORD_ALIASES[word] ?? []).some((alias) => hit(alias))
}

// Categories where ANY single trigger word is enough (the category name lists alternatives -
// "FORAGES / SCIAGES" is forage OR sciage - rather than words that must all appear together).
const CATEGORY_TRIGGERS: Record<string, string[]> = {
  'FORAGES SCIAGES': ['FORAGE', 'SCIAGE'],
  // « Boîtes d'armature de reprise (type ACITOP) » = boîtes d'attente d'armatures (le mot ATTENTES n'est jamais imprimé).
  // Coupleurs d'armatures (type BARON, Ancotech) : mots clefs de la base, jamais le nom de la catégorie.
  BARTEC: ['COUPLEUR'],
  'ARMATURE D ANCRAGE': ['COUPLEUR', 'EMBOUT D ANCRAGE'],
  'BOITES ATTENTES': ['BOITES D ARMATURE', 'BOITE D ARMATURE', 'BOITES ARMATURE', 'ACITOP'],
}

/** Suggests likely supplier categories for a lot based on its title/content text. */
export function suggestCategories(text: string, max = 3): string[] {
  const haystack = normalize(text)
  const scored: { category: string; score: number }[] = []

  for (const category of ALL_CATEGORIES) {
    const normCat = normalize(category)
    if (!normCat) continue
    if (haystack.includes(normCat)) {
      scored.push({ category, score: 100 + normCat.length })
      continue
    }
    const triggers = CATEGORY_TRIGGERS[normCat]
    if (triggers?.some((t) => haystack.includes(t))) {
      scored.push({ category, score: 100 + normCat.length })
      continue
    }
    const words = significantWords(stripQualifier(category))
    if (words.length === 0) continue // category is only generic/stopword terms - too vague to match on
    const matched = words.filter((w) => haystackHasWord(haystack, w)).length
    const ratio = matched / words.length
    if (ratio >= 0.75) {
      scored.push({ category, score: ratio * 50 + words.length })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  const seen = new Set<string>()
  const result: string[] = []
  for (const s of scored) {
    if (seen.has(s.category)) continue
    seen.add(s.category)
    result.push(s.category)
    if (result.length >= max) break
  }
  return result
}

/**
 * Categories for a whole lot: the chapter title is the authoritative signal, the zone text
 * (textSample - up to ~800 chars of article descriptions) is only a fallback.
 *
 * Real errors on TPG Bachet de Pesay (16.10.2026): "130 Maconnerie en briques silico-calcaires"
 * also proposed ACIER ARMATURE suppliers (the article text mentions "armatures de joints en
 * acier"), and "814 chape ciment" also proposed Coupe-feu suppliers ("feuille de separation",
 * "protection", "coupe" matched COUPE/FEU/PROTECTION by plain substring). Both titles alone
 * categorize correctly; the body text added unrelated trades of the same weight. So when the
 * title yields at least one category, body text is ignored; it only helps lots whose title says
 * nothing usable (e.g. "R893 Toiture..." whose content is the real signal).
 */
export function suggestLotCategories(title: string, bodyText: string, max = 3): string[] {
  const fromTitle = suggestCategories(title, max)
  if (fromTitle.length > 0) return fromTitle
  const fromBody = suggestCategories(`${title} ${bodyText}`, max)
  if (fromBody.length > 0) return fromBody
  return suggestCategoriesByKeywords(`${title} ${bodyText}`, max)
}

/**
 * Dernier recours quand ni le titre ni le texte ne nomment une catégorie (ex. « Coffrages », mot
 * volontairement ignoré car présent partout) : expressions de la colonne « Mots clefs de recherche »
 * de la base (>= 2 mots, propres à une seule catégorie). Une catégorie n'est proposée que si au moins
 * 2 expressions DISTINCTES figurent dans le texte (une seule est trop fortuite).
 */
export function suggestCategoriesByKeywords(text: string, max = 3, minHits = 2): string[] {
  const hay = ` ${normalize(text).toLowerCase()} `
  const hits = new Map<string, number>()
  for (const [phrase, category] of CATEGORY_PHRASES) {
    if (hay.includes(` ${phrase} `)) hits.set(category, (hits.get(category) ?? 0) + 1)
  }
  return [...hits]
    .filter(([, n]) => n >= minHits)
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([c]) => c)
}

/**
 * Affinité famille -> catégories (noms normalisés). Pour une famille listée, une catégorie hors
 * affinité (béton prêt à l'emploi, coupe-feu, étais, isolation, préfabriqués...) n'est jamais retenue
 * sur un mot isolé d'une position : il faut qu'au moins la moitié des positions du lot la nomment.
 */
const FAMILY_AFFINITY: Record<string, RegExp> = {
  Armatures: /ARMATURE|ACIER|GOUJON|CONSOLE|BOITES|CONNECTEUR|BARTEC|COUPLEUR|ANCRAGE|PANIER|TREILLIS|POINCONN/,
}

/** Découpe le texte surligné d'une zone en positions (« 3.9 Goujons… 3.9.1 … ») et renvoie leur libellé (sans n° ni quantité). */
export function positionLabels(text: string): string[] {
  return text
    .split(/(?=(?:^|\s)\d+(?:\.\d+)+\s+(?=[A-ZÀ-Ý]))/)
    .map((seg) => seg.trim().replace(/^\d+(?:\.\d+)+\s+/, ''))
    .map((seg) => seg.split(/\s(?:m²|m2|m3|ml|kg|u|bloc|gl|pce|to|h|jour)\s+[\d ]/)[0].slice(0, 150))
    .filter((seg) => seg.length > 3)
}

/**
 * Catégories d'un lot construit sur des positions numérotées. Le titre (famille + titre CFC) garde son
 * rôle d'ancre ; le corps est lu POSITION PAR POSITION (jamais en vrac tronqué : « goujons » ou
 * « poinçonnement » arrivent après 200 caractères, tandis qu'un « étais » isolé ou une « manchette
 * antifeu » ne doivent pas faire proposer un autre métier). Une catégorie du corps est retenue si
 *  - elle figure dans l'affinité de la famille (au moins une position la nomme), ou
 *  - elle est hors affinité mais nommée par >= 50 % des positions du lot.
 * Les familles sans affinité déclarée (toutes sauf Armatures à ce jour) gardent le calcul historique.
 */
export function suggestNumberedLotCategories(family: string, headerText: string, zoneTexts: string[], max = 10): string[] {
  const affinity = FAMILY_AFFINITY[family]
  if (!affinity) {
    // Famille sans affinité déclarée : comportement historique (titre + échantillon de texte), validé sur
    // Coffrages / Isolation / Étanchéité / Canalisations / Préfabriqués / Essais de Jardin de Lully.
    const text = `${family} ${headerText} ${zoneTexts.map((z) => z.slice(0, 200)).join(' ').slice(0, 800)}`
    const cats = suggestCategories(text)
    return cats.length ? cats : suggestCategoriesByKeywords(`${text} ${zoneTexts.join(' ')}`)
  }
  const base = suggestCategories(`${family} ${headerText}`, max)
  const labels = zoneTexts.flatMap(positionLabels)
  const votes = new Map<string, number>()
  for (const label of labels) {
    for (const c of suggestCategories(label, 2)) votes.set(c, (votes.get(c) ?? 0) + 1)
  }
  const total = Math.max(labels.length, 1)
  const kept = [...votes]
    .filter(([c, n]) => {
      const share = n / total
      return affinity.test(normalize(c)) || share >= 0.5
    })
    .sort((a, b) => b[1] - a[1])
    .map(([c]) => c)
  const out = [...new Set([...base, ...kept])].slice(0, max)
  if (out.length) return out
  return suggestCategoriesByKeywords(`${family} ${headerText} ${zoneTexts.join(' ')}`)
}

/** The single most likely category for one zone's text, or null if nothing matched. */
export function topCategoryFor(text: string): string | null {
  return suggestCategories(text, 1)[0] ?? null
}

export interface LotHeterogeneity {
  /** distinct top categories found, one per zone that matched something */
  categories: string[]
  /** zone text excerpt for each distinct category, for display */
  examples: Record<string, string>
}

/**
 * A lot is built by grouping every highlighted zone under the same chapter/sous-chapitre - but
 * that grouping says nothing about whether those zones actually describe similar products.
 * Categorizing each zone on its own (instead of the lot's title as a whole) and comparing the
 * results is a cheap way to flag a lot worth double-checking before it goes out to a single
 * supplier category.
 */
export function detectLotHeterogeneity(zoneTexts: string[]): LotHeterogeneity | null {
  const examples: Record<string, string> = {}
  for (const text of zoneTexts) {
    const top = topCategoryFor(text)
    if (top && !(top in examples)) examples[top] = text.trim().slice(0, 120)
  }
  const categories = Object.keys(examples)
  if (categories.length < 2) return null
  return { categories, examples }
}
