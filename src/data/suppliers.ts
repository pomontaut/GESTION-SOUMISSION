import seedRaw from './suppliersSeed.json'
import categoriesRaw from './categories.json'
import type { SupplierRecord } from '../types'
import { uid } from '../types'

interface RawSupplierRow {
  category: string
  name: string
  nature: string
  frequency: string
  email: string
  referentAchat: string
  backupAchat: string
  contactContrat: string
  contactCommande: string
  zone: string
  status: string
  comments: string
  keywords?: string[]
}

export const ALL_CATEGORIES: string[] = categoriesRaw as string[]

const kwPlain = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/**
 * Expressions (>= 2 mots) de la colonne « Mots clefs de recherche » portées par UNE SEULE catégorie
 * (clé normalisée sans accents/ponctuation -> catégorie). Les expressions partagées entre catégories
 * voisines et les mots seuls (« dalle », « béton »…) sont écartés : trop ambigus pour proposer une catégorie.
 */
export const CATEGORY_PHRASES: Map<string, string> = (() => {
  const owners = new Map<string, Set<string>>()
  for (const r of seedRaw as RawSupplierRow[]) {
    for (const k of r.keywords ?? []) {
      const n = kwPlain(k)
      if (n.split(' ').length < 2) continue
      if (!owners.has(n)) owners.set(n, new Set())
      owners.get(n)!.add(r.category)
    }
  }
  const out = new Map<string, string>()
  for (const [k, cats] of owners) if (cats.size === 1) out.set(k, [...cats][0])
  return out
})()

export function buildSupplierSeed(): SupplierRecord[] {
  return (seedRaw as RawSupplierRow[]).map((r) => ({
    id: uid(),
    name: r.name,
    category: r.category,
    nature: r.nature,
    frequency: r.frequency,
    email: r.email,
    referentAchat: r.referentAchat,
    backupAchat: r.backupAchat,
    contactContrat: r.contactContrat,
    contactCommande: r.contactCommande,
    zone: r.zone,
    status: r.status,
    comments: r.comments,
    keywords: r.keywords ?? [],
  }))
}

/** Bump whenever suppliersSeed.json / categories.json are regenerated from the reference Excel. */
export const SUPPLIER_SEED_VERSION = '2026-12-15'
