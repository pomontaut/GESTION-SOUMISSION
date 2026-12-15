import type { DetectedZone, Lot, SupplierRecord } from '../types'
import { isSupplierActive, matchSuppliersByProductKeywords, matchSuppliersForCategories } from '../data/matching'

/** Texte du lot pour la recherche par mots clefs : libellés + positions surlignées de ses zones. */
export function lotKeywordText(lot: Lot, zones: DetectedZone[] = []): string {
  const ids = new Set(lot.zoneIds)
  return [lot.title, lot.chapterTitle, lot.subChapterTitle, ...zones.filter((z) => ids.has(z.id)).map((z) => z.text)].join(' ')
}

/** Règle exécutable créée via le chat (table agent_consignes, colonne rule). */
export interface AgentRule {
  id: string
  action: 'ajouter_fournisseur' | 'exclure_fournisseur' | 'ajouter_categorie'
  fournisseur?: string
  categorie?: string
  motsCles: string[]
  prestation?: 'fourniture' | 'fourniture_pose'
  /** Mots du libellé du lot pour lesquels la règle NE s'applique PAS (ex. « bloc » : lot de blocs de coffrage béton). */
  sauf?: string[]
}

/**
 * Règles intégrées (15.12.2026), toujours appliquées en plus des règles du chat : un lot de COFFRAGE
 * (dalles, sommiers, bords de dalle, fourniture et pose) ne se consulte pas auprès des fabricants de
 * béton / préfabriqués béton (SILIDUR, CREABETON) : ce sont des fournisseurs de blocs/tuyaux/bordures,
 * pas des coffreurs. Les lots de « blocs de coffrage » béton les gardent (sauf: bloc).
 */
export const DEFAULT_RULES: AgentRule[] = ['Silidur', 'Creabeton'].map((fournisseur) => ({
  id: `defaut-exclure-${fournisseur.toLowerCase()}-coffrage`,
  action: 'exclure_fournisseur' as const,
  fournisseur,
  motsCles: ['coffrage', 'sommier'],
  sauf: ['bloc'],
}))

const norm = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()

/** Une règle vise un lot si le type de prestation convient et si un de ses mots-clés figure dans
 *  le libellé du lot / chapitre / sous-chapitre (sans mots-clés = tous les lots). */
export function ruleApplies(rule: AgentRule, lot: Lot): boolean {
  if (rule.prestation && rule.prestation !== lot.prestationType) return false
  const text = norm([lot.title, lot.chapterTitle, lot.subChapterTitle].join(' '))
  if (rule.sauf?.some((k) => k && text.includes(norm(k)))) return false
  if (!rule.motsCles?.length) return true
  return rule.motsCles.some((k) => k && text.includes(norm(k)))
}

function findSupplier(suppliers: SupplierRecord[], name: string): SupplierRecord | undefined {
  const wanted = norm(name)
  return suppliers.find((s) => norm(s.name) === wanted)
}

/** Toutes les lignes de la base d'une même société (une ligne par catégorie : « Creabeton »/« CREABETON »). */
function findCompanyRows(suppliers: SupplierRecord[], name: string): SupplierRecord[] {
  const wanted = norm(name)
  return suppliers.filter((s) => norm(s.name) === wanted)
}

/**
 * Applique les règles à la liste de fournisseurs d'un lot : ajouts (fournisseur ou catégorie
 * entière), puis exclusions. Les fournisseurs inactifs ne sont jamais ajoutés. `current` est la
 * liste déjà trouvée (matching par catégorie, apprentissages) ; renvoie aussi les catégories
 * du lot enrichies.
 */
export function applyRulesToLot(
  lot: Lot,
  current: SupplierRecord[],
  suppliers: SupplierRecord[],
  rules: AgentRule[],
  zones: DetectedZone[] = [],
): { suppliers: SupplierRecord[]; categories: string[] } {
  const active = [...DEFAULT_RULES, ...rules].filter((r) => ruleApplies(r, lot))
  const result = [...current]
  const categories = [...lot.categories]
  const add = (s: SupplierRecord) => {
    if (isSupplierActive(s) && !result.some((x) => x.id === s.id)) result.push(s)
  }
  // Mots clefs de la base fournisseur (noms de produits : EGCOBOX, …) retrouvés dans le lot.
  matchSuppliersByProductKeywords(lotKeywordText(lot, zones), suppliers, lot.prestationType).forEach(add)
  for (const r of active) {
    if (r.action === 'ajouter_categorie' && r.categorie) {
      if (!categories.some((c) => norm(c) === norm(r.categorie!))) categories.push(r.categorie)
      matchSuppliersForCategories(suppliers, [r.categorie], lot.prestationType).forEach(add)
    } else if (r.action === 'ajouter_fournisseur' && r.fournisseur) {
      const s = findSupplier(suppliers, r.fournisseur)
      if (s) add(s)
    }
  }
  // Exclusion par SOCIÉTÉ : toutes ses lignes (une par catégorie), sinon la ligne proposée par le
  // matching ou un apprentissage (autre identifiant que la première ligne du nom) passait au travers.
  const excluded = new Set(
    active
      .filter((r) => r.action === 'exclure_fournisseur' && r.fournisseur)
      .flatMap((r) => findCompanyRows(suppliers, r.fournisseur!).map((s) => s.id)),
  )
  return { suppliers: result.filter((s) => !excluded.has(s.id)), categories }
}

/**
 * Applique les règles aux lots DÉJÀ extraits d'une soumission, sans écraser le travail manuel :
 * un fournisseur déjà présent sur le lot (même ignoré à la main) n'est pas rajouté, un
 * fournisseur à qui la consultation a déjà été envoyée n'est jamais retiré. Renvoie les lots
 * et le nombre de lots modifiés.
 */
export function applyRulesToExistingLots(
  lots: Lot[],
  suppliers: SupplierRecord[],
  rules: AgentRule[],
  zones: DetectedZone[] = [],
): { lots: Lot[]; changed: number } {
  let changed = 0
  const next = lots.map((lot) => {
    const sent = new Set(lot.followUp.filter((f) => f.status === 'envoye').map((f) => f.supplierId))
    const existing = lot.suppliers.map((a) => suppliers.find((s) => s.id === a.supplierId)).filter((s): s is SupplierRecord => !!s)
    const { suppliers: desired, categories } = applyRulesToLot(lot, existing, suppliers, rules, zones)
    const known = new Set(lot.suppliers.map((a) => a.supplierId))
    const desiredIds = new Set(desired.map((s) => s.id))
    const toAdd = desired.filter((s) => !known.has(s.id))
    const toRemove = lot.suppliers.filter((a) => !desiredIds.has(a.supplierId) && !sent.has(a.supplierId))
    // seuls les fournisseurs visés par une règle d'exclusion sont retirés (pas les choix manuels)
    const removeIds = new Set(toRemove.map((a) => a.supplierId))
    if (toAdd.length === 0 && removeIds.size === 0 && categories.length === lot.categories.length) return lot
    changed++
    return {
      ...lot,
      categories,
      suppliers: [
        ...lot.suppliers.filter((a) => !removeIds.has(a.supplierId)),
        ...toAdd.map((s) => ({ supplierId: s.id, name: s.name, email: s.email, status: 'valide' as const })),
      ],
      followUp: [
        ...lot.followUp.filter((f) => !removeIds.has(f.supplierId)),
        ...toAdd.map((s) => ({
          supplierId: s.id,
          name: s.name,
          email: s.email,
          status: 'a_envoyer' as const,
          conforme: true,
          retained: false,
        })),
      ],
    }
  })
  return { lots: next, changed }
}
