# Rapports de la nuit : notes à coller et points clés par lot

## W1 Idées (`ba34f21`)
- **Pour 01-SUIVI.md, après la question 103** :
  « 104 à 115. Questions des idées du 11/12 (`docs/idees/2026-12-11-propositions.md`) : prix par boutique ; dernier prix vu par le caissier ; ristournes fournisseur ; marchandise confiée ; monnaie due au Client comptoir ; retenue sur salaire des achats du personnel (à faire valider par un juriste) ; apporteurs d'affaires ; appels d'offres ; enlèvement séparé ; espace d'entraînement ; stands. »
- **Pour 02-FEUILLE-DE-ROUTE.md, section « Plus tard »** :
  « Idées du 11/12 non classées, à ordonner après réponse du propriétaire : voir `docs/idees/2026-12-11-propositions.md`. »

## W2 Perf boucles (`d1c5c46`)
Requêtes par geste (1 / 5 / 20 lignes) :

| Geste | Avant | Après |
|---|---|---|
| Transfert, création | 8 / 16 / 46 | 8 / 8 / 8 |
| Transfert, expédition | 13 / 29 / 89 | 13 / 13 / 13 |
| Transfert, réception | 13 / 25 / 70 | 13 / 17 / 32 |
| BL, livraison | 15 / 31 / 91 | 16 / 16 / 16 |
| BL, facturation | 27 / 31 / 46 | 28 / 28 / 28 |
| BL, annulation | 13 / 25 / 70 | 14 / 18 / 33 |
| Compensation | 29 / 49 / 124 | 29 / 41 / 86 |
| Paie | 14 / 18 / 33 | 14 / 14 / 14 |

- La réception, l'annulation du BL et la compensation croissent encore avec les lignes, mais moins vite :
  - réception et annulation : l'entrée valorisée `costedStockIn` reste par ligne ;
  - compensation : le paiement et son application restent par facture (triggers par ligne).
- Quand un même produit est sur deux lignes d'un BL, la valeur de chaque mouvement est maintenant répartie au prorata. Chaque ligne peut différer d'un centime de l'ancien calcul ; le total est exact.
- **CLAUDE.md, Audit « Reste »** : « BonLivraisonService écrit ses 5 traces dans la transaction (W2, 2026-12-11). »
- **CLAUDE.md, Coding Conventions (Stock movements)** : « Un geste multi-lignes verrouille en une passe (`= ANY … ORDER BY produit_id FOR UPDATE`), bouge le stock en une requête `unnest`, puis insère ses mouvements en une requête `unnest … WITH ORDINALITY ORDER BY rang`. Seule l'entrée valorisée (`costedStockIn`) reste par ligne. `src/test/compteRequetes.ts` et `RequetesParGeste.test.ts` mesurent le nombre de requêtes à 1, 5 et 20 lignes. »

## W3 Index (`542542d`)
- **CLAUDE.md, après la ligne 146** :
  « `147` = index mesurés (travail de nuit W3) : `idx_ff_lignes_facture`, `idx_bl_devis`, `idx_bl_facture`, `idx_devis_facture`, `idx_avoir_retour`, `idx_mouvements_stock_reference`, `idx_factures_jour` (`(date_facture::date)` des factures non supprimées, le prédicat `jour` de `ventes_nettes`). Chacun est admis par `scripts/mesure-index.mjs` (EXPLAIN ANALYZE, banc de 48 000 factures) : liste des retours 1,8 s → 15 ms, mois de `ventes_nettes` 400 → 10 ms. Trigrammes sur `tiers` écartés (plus lents sur une recherche fréquente). Bloc écrit à la main en fin de `ci-baseline.sql`. **`scripts/ci-db-setup.mjs` ne lit pas `.env` : toujours préfixer `DB_NAME=`**, sinon il vise `magasin_ci`. »
  Remplacer aussi « Highest migration is 146 » par 147, et « next number after 146 » par « after 147 ».
- **Si le numéro 147 est déjà pris** :
  1. Renommer le fichier.
  2. Mettre à jour la 1re ligne de `ci-baseline.sql` et son bloc de commentaire.
  3. Mettre à jour `index147.test.ts`.
  4. Régénérer l'empreinte : `NODE_ENV=test DB_NAME=<x>_test node scripts/ci-db-setup.mjs --reset-test-db && DB_NAME=<x>_test node scripts/schema-check.mjs empreinte --sortie src/db/schema-empreinte.json`.
- **Piste suivante, non faite** : `soldes_clients` agrège toutes les factures (environ 70 ms à 48 000 factures). Il faudrait changer la vue et ajouter un index partiel.
- `backend/scripts/mesure-index.mjs` est un nouvel outil en lecture seule. Le garder ou non, c'est à toi : CLAUDE.md dit que `scripts/` ne contient que la CI et la sauvegarde.

## W4 Bundle (`bbe8e1a`)
- **CLAUDE.md** : « Bundle (W4, 2026-12-11) : xlsx est chargé au premier export (`hooks/useExportExcel`, import dynamique). `vite.config.ts` nomme quatre paquets : socle (react, react-dom, react-router, clsx, tailwind-merge), charts, xlsx, dates (date-fns, react-day-picker). Le reste suit les pages. `node scripts/mesure-bundle.mjs` après `npm run build` donne le poids brut et gzip du premier chargement, de Connexion et de Vente comptoir (555 809 octets avant toute route, 167 265 en gzip). »
- **Prochains gains, non faits** :
  - Connexion charge zod et `schemas.ts` (101 Ko) ;
  - `App.tsx` importe `Layout` et `ui/dialog` en statique ;
  - `@tanstack/react-virtual` est installé mais jamais importé.

## W5 Traces (`1818e70`)
- **CLAUDE.md, Journal d'audit « Reste »** : « Nuit 2026-12-11 (W5) : dépenses, paiements client (vente comptoir comprise), réceptions, retours, factures et paiements fournisseur, avoirs (depuis un retour, manuel), ouverture et clôture de caisse, ouverture d'inventaire tracent dans leur transaction (`trace`, avec numéro, montant, boutique ; champs changés pour une modification). Un renvoi idempotent ne trace pas deux fois. La modification d'une dépense est désormais tracée. Restent en `noter` : connexion, mot de passe, contacts (TiersController), pièces jointes, code-barres, réglages, demandes, devis, employés, paie, emplacements, et l'annulation d'un inventaire (sans transaction). `TraceDansTransaction.test.ts` fige la liste des fichiers qui appellent encore `noter` : elle ne peut que rétrécir. »
- Le chiffre « 58 traces » de CLAUDE.md est périmé : il reste 33 appels à `noter(`, dans 12 fichiers.

## W6 Types (`3dcccef`)
- **CLAUDE.md, Frontend quality** : « `api.ts` : 70 `Promise<any>` (93 avant le lot W6). Paie, employés, dépenses, comptes, trésorerie et pièces jointes sont typés (types exportés depuis `api.ts`). Restent les services lus par des pages en cours de refonte. `GET /admin/users` renvoie `pagination.pages` (pas `totalPages`), et la case « Compte actif » à la création est ignorée par le serveur (`adminCreateUserSchema` sans `actif`). »

## W7 Étiquettes et UI (`0103b11`)
- **CLAUDE.md, Étiquettes** : « Grandes impressions par paquets (lot 11-E, 2026-12-11) : plus de plafond sur le total. Au-delà de 300 étiquettes en rouleau ou de 20 planches A4, l'écran propose « Imprimer le paquet N sur M » (`decouperEnPaquets`, `utils/etiquettes.ts`). Les paquets sont numérotés, marqués « envoyé à l'impression » et réimprimables un par un. »
- **Fiche 11, lot 11-E** : « Livré le 2026-12-11. Reste : mesurer le rendu de chaque paquet en moins de 2 s. »
- Non modifiés, et c'est voulu :
  - les `type="number"` de StockValuation et Reporting sont des axes Recharts, pas des champs ;
  - CaisseHistorique était déjà conforme.

## W8 Scan comptoir (`74dcf4e`, plus la correction `ebb3f03`)
- **CLAUDE.md, Vente comptoir** : « **Le scan arrive toujours au panier (lot 07-D, 2026-12-11)** : `hooks/useScanner.ts` reconnaît une rafale de douchette (≥ 6 caractères à < 50 ms d'écart, puis Entrée ; seuils dans `SCANNER`) partout sur la page. Il rend au champ sa valeur, neutralise l'Entrée et ajoute l'article par code-barres ou référence exacts (`components/productMatch.ts`). « Vente enregistrée » est un panneau : le panier est vidé et la clé renouvelée à la confirmation de la vente, et le panneau s'efface au premier article suivant. Le curseur revient au champ de scan après +, −, un billet et un changement de mode. La quantité tapée est ramenée au stock (`NumericField` `plafond`). Espèces reçues > 10 × le total : confirmation, focus sur « Corriger ». Code inconnu : message (`role="status"`) et bip. Le panier est figé pendant l'encaissement. »
- **Fiche 07, lot 07-D** : « Fait le 2026-12-11, les quatre cas D4 testés. Reste : douchette sans Entrée hors du champ de scan, premier caractère d'une rafale sur un bouton. »

## Revue Fable : constats laissés de côté
- **#3** : quantité ramenée au stock pendant la frappe (« 13 » devient 5). C'est un choix du lot, à valider par toi.
- **#7** : un ancien transfert avec un même produit sur deux lignes donne un coût moyen légèrement différent. Les totaux restent justes.
- **#8** : la mémoire utilisée par une très grande liste d'étiquettes n'a pas été mesurée.
- **#6** : la date de paiement est tracée comme « changée » alors qu'elle est identique.
