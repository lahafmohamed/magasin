# Plan de la nuit 2026-12-11 — 8 lots (W1..W8), écrit par l'orchestrateur Fable

Base `a4a8af3`. Lot N : base `nuit_<N>_test`, branche `nuit/2026-12-11-<sujet>`, worktree `C:/Users/Mohamed/Desktop/projet/mp-nuit-<sujet>` (DÉJÀ créé, node_modules en jonction, backend/.env copié). COMMUN.md et FICHIERS-INTERDITS.txt s'appliquent.

## Propriété des fichiers partagés
| Fichier | Propriétaire |
|---|---|
| frontend/src/services/api.ts, frontend/src/types/** | W6 |
| backend/src/db/** (147, ci-baseline.sql, schema-empreinte.json) | W3 |
| ReportingService.ts, ChiffresService.ts, TiersService.ts | W3 (seulement réécriture mesurée) |
| MouvementValeur.test.ts | W2 |
| TraceAvantApres.test.ts | W5 |
| vite.config.ts, index.html, hooks/useExportExcel.ts | W4 |
| NumericField.tsx, ui/money-input.tsx, ProductCombobox.tsx | W8 (ajouts compatibles seulement) |
| validation/schemas.ts, config/routeAccess.ts, navConfig.tsx, App.tsx, server.ts, DevisService.ts, DemandeService.ts, FactureService.ts | Personne |
Seul W3 ajoute une migration. Personne ne lance npm install ni n'ajoute de dépendance.

## W1 · Idées (branche idees, aucune base, aucun code)
Fichier unique : `docs/idees/2026-12-11-propositions.md` (nouveau). Lire en lecture seule dans le checkout PRINCIPAL (chemins absolus, ils sont plus récents que le worktree) : docs/plan/00-CADRAGE.md, 02-FEUILLE-DE-ROUTE.md, 01-SUIVI.md, docs/plan/propositions/features-gap.md et features-marche.md (non suivis par git), docs/plan/faits/*.md, docs/plan/fiches/30-ce-qui-manque.md.
1. Liste « déjà proposé » (20 idées existantes + lots proches), une ligne chacune avec renvoi.
2. 12 à 18 idées réellement nouvelles (pistes à vérifier contre les 265 lots : lots/péremption, kits, soldes de saison, bons d'achat, livraison à domicile, contrats de maintenance IT, hausse de prix fournisseur, comparaison entre boutiques, accès patron à distance…).
3. Par idée : problème, métier, ce qui existe (fichiers/tables/routes cités, vérifiés par grep), ce qu'il faudrait (base/API/écran), lots recoupés, effort S/M/L, risque, question au propriétaire.
4. Tableau valeur/effort + top 3 en tête ; pistes écartées et « Non vérifié » à la fin.
Fini : git diff --stat a4a8af3 ne montre que ce fichier ; chaque idée cite un chemin réel ; aucune redite. Ne pas trancher une question ouverte. Faits de marché non sourcés marqués « non vérifié ».

## W2 · Perf backend : boucles de requêtes stock/argent (branche perf-boucles, base nuit_2_test, pas de migration)
Possède : StockTransferService.ts, BonLivraisonService.ts, CompensationService.ts, PayrollService.ts, DocumentConversion.ts, LivraisonDevis.ts + tests StockTransferService.test.ts, StockTransferUneFois.test.ts, TransfertExpedierRecevoir.test.ts, BonLivraisonService.test.ts, BonLivreFige.test.ts, CoutLivraison.test.ts, LivraisonFacturation.test.ts, CompensationService.test.ts, MouvementValeur.test.ts ; nouveaux backend/src/test/compteRequetes.ts, backend/src/services/RequetesParGeste.test.ts.
Mesure : compteRequetes.ts compte les requêtes d'un geste ; RequetesParGeste.test.ts joue chaque geste à 1, 5, 20 lignes. L'écrire EN PREMIER, noter « avant ». Cible : le nombre de requêtes ne croît plus avec les lignes (sauf costedStockIn, gardé par ligne).
1. StockTransferService.create (~293, 315) : un SELECT … WHERE produit_id = ANY($1) ORDER BY produit_id FOR UPDATE, puis INSERT … SELECT FROM unnest().
2. Expédition (~448) : verrou groupé ordonné, décrément groupé, mouvements groupés (modèle FactureService.create).
3. BonLivraisonService.updateStatut (~508 livraison, ~585 annulation) : même recette ; nom du produit en rupture lu seulement en cas d'erreur.
4. CompensationService (~217, 247) : résoudre magasins.id une fois avant la boucle ; insertions de paiement restent par facture (triggers par ligne).
5. PayrollService.createRun (~193) : INSERT … unnest() pour les bulletins.
6. DocumentConversion.ts:115, LivraisonDevis.ts:349 (reduce sans arrondi) : corriger avec roundMoney seulement si un test montre un écart.
7. Les 5 noter de BonLivraisonService (~237, 382, 637, 796, 857) → AuditService.trace(client, …) avant COMMIT avec documentNumero et montant.
Fini : suite backend complète verte sur nuit_2_test (une fois à la fin), tsc --noEmit, lint ; tableau avant/après.
Risques : trigger 126 (valeur au prorata quand plusieurs lignes partagent une mise à jour) — bouger le stock d'abord, mouvement ensuite ; MouvementValeur.test.ts reste vert, nouveau site d'insertion ajouté à sa liste. Même produit sur deux lignes : validation à solde courant. Ne pas changer les règles. Si le temps manque : 1–3 d'abord.

## W3 · Perf backend : index mesurés par EXPLAIN, migration 147 (branche perf-index, base nuit_3_test)
Possède : backend/src/db/147_index_mesures.sql (nouveau), ci-baseline.sql, schema-empreinte.json, backend/src/db/index147.test.ts (nouveau), backend/scripts/mesure-index.mjs (nouveau, lecture seule), et ReportingService/ChiffresService/TiersService seulement pour une réécriture mesurée.
Peupler (vitest vide la base : jamais mesurer pendant un run) :
1. NODE_ENV=test DB_NAME=nuit_3_test MODE_DEMO=true node scripts/ci-db-setup.mjs --reset-test-db
2. DB_NAME=nuit_3_test node seed-hitek-demo.mjs puis DB_NAME=nuit_3_test node seed-month-activity.mjs (options à lire dans le script). **ATTENTION : seed-month-activity n'a aucune garde et écrit dans la base du .env (pbdsarl) si DB_NAME n'est pas surchargé. Toujours préfixer DB_NAME=nuit_3_test, et vérifier avant que le script lit bien process.env.DB_NAME (dotenv ne l'écrase pas). En cas de doute, modifier le .env de TON worktree pour DB_NAME=nuit_3_test.**
3. Si volume faible : multiplier par generate_series (viser ≥ 50 000 document_lignes, 100 000 mouvements_stock). Donner les volumes.
4. ANALYZE avant mesure.
Requêtes à mesurer (tirées du code) : lignes de facture fournisseur (facture_fournisseur_lignes.facture_id), devis_livraison() et retours_par_ligne() (document_lignes.parent_ligne_id), recherche de contacts TiersService (~205, 870 : ILIKE multi-colonnes, pg_trgm installé, aucun index trigramme sur tiers), chaîne des pièces (bons_livraison.devis_id, .facture_id, devis.facture_id, factures_avoir.retour_id, factures_fournisseur.reception_id), mouvements_stock.transfer_id, paiements.mouvement_caisse_id, listes paginées les plus lues (factures, audit), vues ventes_nettes et soldes_clients telles que les rapports les appellent.
Admission : gain ≥ ×2 ou disparition d'un seq scan sur grande table. Au plus 8 index.
Étapes : mesure-index.mjs (avant) → 147_index_mesures.sql (CREATE INDEX IF NOT EXISTS, pas CONCURRENTLY, un commentaire par index) → node migrate.mjs, ANALYZE, après ; retirer les index sans gain → bloc à la main en fin de ci-baseline.sql + 1re ligne `-- nolyx-derniere-migration: 147_index_mesures.sql` → empreinte sur base neuve (node scripts/ci-db-setup.mjs --reset-test-db && node scripts/schema-check.mjs empreinte --sortie src/db/schema-empreinte.json, avec NODE_ENV=test DB_NAME=nuit_3_test) → index147.test.ts (pg_indexes).
Fini : schema-check baseline-a-jour et comparer code 0 ; verifier-baseline contre l'ancien baseline (git show a4a8af3:backend/src/db/ci-baseline.sql dans un fichier temporaire) code 0 ; suite backend complète verte ; tsc, lint ; tableau avant/après + volumes. Mesurer aussi le coût d'écriture d'un index trigramme (INSERT de 1 000 contacts). Rapport : notes prêtes pour CLAUDE.md et comment renuméroter si 147 est pris.

## W4 · Perf frontend : premier chargement léger (branche perf-bundle, aucune base)
Possède : frontend/vite.config.ts, frontend/index.html, frontend/src/hooks/useExportExcel.ts, useExportExcel.test.ts (nouveau), frontend/scripts/mesure-bundle.mjs (nouveau).
Mesure : mesure-bundle.mjs lit dist/ après build, imprime brut + gzip du JS chargé avant toute route (entrée + modulepreload), et de la première visite « Connexion » et « Vente comptoir ». Lancer AVANT toute modif (repère : vendor 1 086 913 octets, xlsx statique via useExportExcel.ts:2).
1. useExportExcel : `const XLSX = await import('xlsx')` dans la fonction ; garder la forme d'appel exportToExcel(data, columns, filename) (appelants Tiers.tsx, Employes.tsx non possédés) ; erreur via getErrorMessage ; tests : neutralisation des formules et liste vide.
2. manualChunks : socle (react, react-dom, react-router), charts, xlsx (asynchrone), dates (date-fns, react-day-picker). Vérifier que charts et dates ne sont plus préchargés sur Connexion.
3. build.modulePreload si un paquet inutile reste préchargé.
4. Signaler sans toucher : @tanstack/react-virtual jamais importé ; App.tsx importe ui/dialog et Layout en statique.
Fini : tsc -b, lint, vitest, build verts ; xlsx absent du premier chargement ; chiffres avant/après ; cible fiche 400 Ko pour Vente comptoir, dire l'écart. Rester à 4–5 paquets.

## W5 · Rangement backend : traces d'argent et de stock dans leur transaction (branche traces-transaction, base nuit_5_test, pas de migration)
Possède : DepenseServiceV2.ts (~244, 423, 513), PaiementService.ts (~526, 678, 800), ReceptionService.ts (~470, 711), ReturnService.ts (~242, 693), FactureFournisseurService.ts (~437, 606), CreditNoteService.ts (~590, 798), CaisseMagasinService.ts (~508, 836), InventaireService.ts (~421, 907) ; TraceAvantApres.test.ts, TraceDansTransaction.test.ts (nouveau).
Hors lot (restent noter) : connexion, paie, demandes, devis, employés, pièces jointes, réglages, code-barres, emplacements. BonLivraisonService = W2.
1. Déplacer chaque appel avant COMMIT, sur le client de la transaction, avec documentNumero, montant, motif, magasinId connus, champsChanges pour une modification.
2. PaiementService : la trace sort du bloc afterCommit ; la notification y reste.
3. Renvoi idempotent (cle_saisie, clé d'idempotence, cloture_cle) : pas de seconde trace.
4. Site sans transaction : trace sur la connexion du geste s'il y en a une, sinon rester noter et le dire.
5. TraceDansTransaction.test.ts : par geste déplacé, succès = une ligne audit_log avec numéro et montant ; échec provoqué après la trace = aucune ligne. Test statique : liste des fichiers appelant encore noter = sous-ensemble d'une liste figée (BonLivraisonService peut en sortir).
Fini : 0 noter dans les 8 services (ou exceptions listées) ; suite complète verte sur nuit_5_test ; tsc, lint.
Risques : une trace qui échoue annule le geste (voulu) — recordId nul ou magasinId invalide ferait échouer une vente, les tests de succès couvrent chaque geste. Journal en ajout seul : compter, ne rien supprimer. Ne toucher que l'emplacement de la trace.

## W6 · Rangement frontend : typer api.ts (branche types-api, aucune base)
Périmètre exact : payrollService (10), employeService (5), depenseService (3), adminUserService (3), comptabiliteService (1), attachmentService (1) = 23 des 93 Promise<any>. Ne pas typer les autres (consommés par des pages interdites non commitées).
Possède : frontend/src/services/api.ts, frontend/src/types/** ; adaptations de types seulement dans pages/Payroll.tsx, ParametresFinance.tsx, Employes.tsx, DepensesV2.tsx, UserManagement.tsx, AuditLog.tsx, Tresorerie.tsx, components/AttachmentPanel.tsx et leurs tests (vérifier qu'aucun n'est dans FICHIERS-INTERDITS.txt).
1. Type de réponse lu dans contrôleur + service backend (lecture seule), enveloppe {success,data,pagination} comprise ; NUMERIC = string.
2. Remplacer Promise<any> ; corriger les pages sans `as any` ni ts-ignore.
3. Bug réel révélé : corriger si trivial et signaler.
4. Ne pas réorganiser api.ts.
Fini : grep -c "Promise<any>" api.ts ≤ 70 ; tsc -b, lint, vitest, build verts ; aucun any ajouté.

## W7 · Design : étiquettes par paquets (lot 11-E) + résidus de conformité (branche ui-finitions, aucune base)
Possède : pages/Etiquettes.tsx, utils/etiquettes.ts + tests ; pages/DemandeForm.tsx, StockValuation.tsx, Reporting.tsx, CaisseHistorique.tsx ; pages/NouveauDevis.tsx, NouveauBonLivraison.tsx, NouvelleFacture.tsx, NouvelAvoir.tsx ; components/DemandeDecisionDialog.tsx, CommandeProductPicker.tsx, DashboardDemandeWidgets.tsx, components/reporting/PertesEcarts.tsx ; leurs tests. (Vérifier chacun contre FICHIERS-INTERDITS.txt.)
A · 11-E : TOTAL_MAX = 2000 bloque l'impression (Etiquettes.tsx ~36, 188, 464). Au-delà de 300 étiquettes en rouleau ou 20 planches : « Imprimer le paquet 1 sur 6 », puis le suivant. Découpage = fonction pure testée dans utils/etiquettes.ts (1 531 étiquettes → 6 paquets). Le bouton dit quel paquet part ; paquet imprimé marqué fait en mots. Lire docs/plan/fiches/11-etiquettes.md (lot 11-E) d'abord.
B · Résidus : type="number" (DemandeForm ~663, StockValuation ~327, Reporting ~496, CommandeProductPicker ~678, DemandeDecisionDialog ~290) → NumericField/MoneyInput consommés tels quels ; texte tronqué sans title (DashboardDemandeWidgets ~282, 285 ; PertesEcarts ~422, 434) ; colonnes chiffrées text-right → numeric: true dans les 4 pages de création ; ligne cliquable sans clavier (CaisseHistorique ~348) → vrai lien/bouton ; montants formatCurrency dans le JSX d'une cellule → <Money> (pas dans phrases/toasts).
Fini : tsc -b, lint, vitest, build verts ; plus de type="number" dans les fichiers possédés ; test des paquets vert ; liste constaté → corrigé. Pas de refonte de mise en page. Vérifier chaque onChange (chaîne vs nombre).

## W8 · UX : le scan arrive toujours au panier (lot 07-D) (branche scan-comptoir, aucune base)
Possède : frontend/src/hooks/useScanner.ts + test (nouveaux), pages/VenteComptoir.tsx + VenteComptoir.test.tsx, components/ProductCombobox.tsx + test, components/NumericField.tsx et components/ui/money-input.tsx en ajout compatible seulement (prop optionnelle, aucune valeur par défaut changée).
Lire d'abord docs/plan/fiches/07-vente-comptoir.md (lot 07-D, défaut D4).
1. useScanner : rafale (≥ 6 caractères, < 50 ms entre deux, puis Entrée) partout sur la page → ajout au panier ; seuils en constantes nommées ; caractères tombés dans un champ retirés.
2. Fenêtre « Vente enregistrée » → panneau qui disparaît au scan suivant (article non perdu).
3. Curseur rendu au champ de scan après +, −, billet, mode de paiement.
4. Quantité plafonnée au stock, message français.
5. Espèces reçues > 10 × total : confirmation useConfirm(), confirmLabel qui répète la conséquence.
6. Code inconnu : message visible (role="status"), bip si l'API audio existe, sans dépendance.
Fini : les 4 cas D4 en tests Testing Library verts ; frappe humaine rapide non prise pour un scan (test du hook) ; tsc -b, lint, vitest, build verts. Ne pas toucher à la clé anti-doublon 07-A ni au flux d'encaissement ; raccourcis à une touche inactifs pendant une rafale (canRunSingleKeyShortcut).

## Réserve
R1 · 24-B « Renvoyer, c'est tout couper » : middleware/auth.ts, NotificationService.ts, routes/notifications.ts, AdminUserService.ts, AuthController.ts.
R2 · SQL des contrôleurs vers services : AcompteController → AcompteService, ProduitController → ProduitService.
