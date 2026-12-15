# GESTION-SOUMISSION

Outil interne INDUNI de sourcing pour les demandes de prix soumission (React/Vite + Express/PostgreSQL, sans authentification, données partagées). Voir `README.md` pour l'architecture, le déploiement Railway et le schéma de données.

## Agent dédié : lots-fournisseurs

Ce projet a un sous-agent spécialisé, `.claude/agents/lots-fournisseurs.md`, expert de la détection de lots dans les PDF de soumission (format CAN) et de l'association des fournisseurs par catégorie/nature. C'est la mémoire du domaine métier accumulée sur ce projet (méthode de surlignage, quirks par bureau d'ingénieurs, règle nature ↔ prestation) - **toujours l'invoquer en priorité**, plutôt que de raisonner de zéro, pour toute tâche touchant :

- la détection de lots dans un PDF de soumission (`src/pdf/analyze.ts`), y compris déboguer un cas où elle ne correspond pas à l'analyse manuelle de l'utilisateur ;
- l'association fournisseurs ↔ lot (`src/data/matching.ts`, `src/data/categorize.ts`, `src/data/suppliersSeed.json`) ;
- la validation de la détection/du matching contre de nouveaux documents réels (PDF de soumission, Grilles Excel de suivi manuel des acheteurs).

Quand l'utilisateur fournit de nouveaux PDF/Excel réels (soumissions, Grilles de suivi), c'est cet agent qui doit les analyser - pas une analyse ad hoc dans la conversation principale. Les corrections qu'il propose sur `analyze.ts` doivent rester des règles générales motivées par un cas réel (jamais un correctif pour un seul document) et être revalidées sur l'ensemble des documents de test disponibles avant d'être appliquées, pour ne jamais régresser les cas de référence déjà confirmés manuellement par l'utilisateur (actuellement : Trelex et Clos du Midi, voir historique du projet).

## Règle de regroupement des lots : une famille d'article = UN lot, tous étages confondus

Règle donnée par l'utilisateur (02.12.2026, soumission 26-40 Immeuble Vernier, format Messerli à positions numérotées) : les surlignages d'une même famille d'article (armatures, coffrages, isolation…) qui reviennent à chaque **étage / chapitre** (3 SOUS SOL, 4 REZ DE CHAUSSEE, 5 1er ETAGE, 6 ETAGES 2 à 7…) forment **UN SEUL lot** : pages et positions réunies, fournisseurs consultés une seule fois. On ne crée PAS un lot par étage. Clé de regroupement (`src/pdf/analyzeNumbered.ts`) = prestation (fourniture seule / fourniture + pose) × famille × n° de soumission. Les couleurs cyan clair, vert et turquoise sont ignorées. Mémoire détaillée : `.claude/agents/lots-fournisseurs.md` (« Règles de regroupement confirmées »). Ne jamais revenir à un lot par étage sans accord explicite de l'utilisateur.

## TCO : agent acheteur-senior → TCO synthétique (une feuille)

Bouton « Générer un TCO » (onglet Suivi) : si des offres PDF/image sont jointes, `src/tco/runTcoAgent.ts` appelle `POST /api/tco/generate` (tâche asynchrone, suivi par `GET /api/tco/generate/:id`) ; `server/src/tcoAgent.ts` lit `.claude/agents/acheteur-senior.md` à chaque appel et force l'outil `emettre_tco` (données d'entrée seulement, aucun total). `src/export/tcoExcel.ts` génère le classeur au format de référence « TCO isolation TPG Bachet-de-Pesay » : UNE feuille, 6 sections, formules actives. Sans offre jointe : ancien comparatif de suivi (`src/tco/generateTco.ts`). Modèle : variable `TCO_MODEL` (défaut `claude-opus-5-5`). Ne pas rétablir de JSON libre ni d'onglets Analyse séparés.

## Relance en masse des fournisseurs (onglet Suivi)

Cases à cocher par fournisseur (+ « ☑ Cocher ceux sans offre » par lot, case d'en-tête = tout le lot) → barre « Relancer la sélection » → `RelanceModal` : e-mail type modifiable (variables `{fournisseur} {lot} {cfc} {projet} {envoi}`, mémorisable dans le navigateur, aperçu). Envoi via `POST /api/send-email/relances` (`server/src/routes/email.ts`, Resend) : UN e-mail par fournisseur, le fournisseur TOUJOURS en Cci (« À » = `RESEND_FROM`, soumissions@induni.ch, qui reçoit donc une copie de CHAQUE relance) ; réponse ligne par ligne, seuls les envois réussis sont datés (`relanceDate`, une seule mise à jour). Le bouton « Relancer » de la ligne reste un simple `mailto:` (aucun envoi automatique).

## Soumissions « Art. Libellé » / « U Quantité Prix en CHF » (Jardin de Lully BA et MA)

Un PDF à positions décimales sans bandeau CAN est analysé par `src/pdf/analyzeNumbered.ts`, pas par l'analyse CAN : sinon un seul chapitre (ex. « 12 Essais de matériaux ») ressortait et toutes les autres zones
surlignées étaient perdues (BA, 15 p., production). Famille d'une zone = chapitre › position parente › début du libellé › texte (`zoneFamily`). Détail et résultats de référence BA (18 zones, 9 lots) / MA (32 zones, 7 lots) :
`.claude/agents/lots-fournisseurs.md`. Les deux soumissions d'un même projet sont deux PDF distincts (BA : CFC 211.5 béton et béton armé, MA : CFC 211.6 maçonnerie), chacun avec ses propres lots.

## Base fournisseurs (source Excel, mise à jour, non-écrasement)

Source = classeur « base_fournisseur_soumission_Induni_ID_8472914.xlsx » (onglet Feuil1 : catégorie, fournisseur, nature, fréquence, contact soumission, VD/GE/VS, mots clefs, CAN). Régénération : `python3 -I script/build_suppliers_seed.py <classeur.xlsx>` (écrit `src/data/suppliersSeed.json` + `categories.json`, conserve statut/référents/commentaires de l'ancien seed), puis incrémenter `SUPPLIER_SEED_VERSION` (`src/data/suppliers.ts`). Au chargement, `syncSuppliersToReference` (`src/storage.ts`) aligne la base PostgreSQL partagée sur le seed, une fois par version et par navigateur : lignes du seed ajoutées/alignées (identifiant conservé, donc valeurs de l'Excel prioritaires, y compris statut/commentaires saisis dans l'app), fournisseurs absents du seed SUPPRIMÉS (miroir exact, décision du 27.10.2026) : tout fournisseur ajouté à la main doit être ajouté à l'Excel. Les mots clefs (expressions >= 2 mots propres à une catégorie) servent de dernier recours à `suggestCategoriesByKeywords`. Historique et chiffres : `.claude/agents/lots-fournisseurs.md`.

## Exclusion SILIDUR / CREABETON du coffrage de dalles et sommiers (15.12.2026)

Fabricants de béton/préfabriqués (nature Fourniture), pas coffreurs : jamais proposés sur un lot dont le libellé contient « coffrage » ou « sommier » (sauf « bloc »). Règle intégrée `DEFAULT_RULES` dans `src/agent/rules.ts`, appliquée par `applyRulesToLot` (import + « Appliquer aux lots »), en plus des règles du chat. Une exclusion vise toute la société (toutes ses lignes de la base) ; le chat (`enregistrer_regle`, action `exclure_fournisseur`) accepte désormais « Creabeton »/« CREABETON » comme une seule société. Détail : `.claude/agents/lots-fournisseurs.md`.

## Matching des lots à positions numérotées : lecture par position, affinité de famille (15.12.2026)

`suggestNumberedLotCategories` (`src/data/categorize.ts`, appelé par `analyzeNumbered.ts`) : pour la famille « Armatures », le corps du lot est lu position par position (plus de texte tronqué à 200 car. par zone) ; seules les catégories de l'affinité armatures (acier, goujons, consoles, boîtes d'attente, coupleurs, poinçonnement, inox…) sont retenues sur une position isolée, une autre catégorie (étais, béton, coupe-feu, isolation) exige >= 50 % des positions. Autres familles : calcul historique inchangé. Référence Jardin de Lully BA, lot Armatures : 3 catégories/10 lignes avant, 9 catégories/36 lignes (16 sociétés) après, sans étais. Détail et points à confirmer : `.claude/agents/lots-fournisseurs.md` (section 15.12.2026 « Fiabilisation du matching »).
