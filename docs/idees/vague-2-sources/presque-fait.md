# Presque fait : ce que la base sait déjà et que l'écran ne dit pas (11/12/2026)

**Angle.** Des données déjà écrites par le code, ou des routes sans écran, qui donnent une fonctionnalité utile au commerçant presque sans base nouvelle.

**Méthode.**
- J'ai croisé les 843 colonnes de `backend/src/db/ci-baseline.sql` avec `frontend/src` et `backend/src`, puis les 30 routeurs avec `frontend/src/services/api.ts`.
- Chaque idée a été cherchée par synonymes (`grep -rniE`) dans `docs/plan/` (sans `banc/`), dans `propositions/*.md` et dans `mp-nuit-integration/docs/idees/2026-12-11-propositions.md`.
- Le code cité est celui de `main` (`a4a8af3` + l'arbre de travail).
- Aucun commerçant n'a été interrogé : **toutes les scènes sont supposées**. Aucune recherche web : aucun fait de marché n'est avancé.

**Top 2** : n° 1 (habitudes de paiement du client) et n° 3 (écarts de caisse dans la durée). Les deux sont en lecture seule, sans migration, et répondent aux deux peurs du patron : le crédit qui ne rentre pas et l'argent qui manque au tiroir.

---

## 1. Habitudes de paiement d'un client : « il paie, mais à 60 jours »

- **Problème.** Le gérant ouvre un crédit à une école ou à un revendeur. Il choisit le plafond de mémoire, alors que les vraies questions sont : ce client a-t-il payé ses dernières factures, en combien de jours, et quel a été son plus long retard ? Le vendeur qui vend à crédit ne le sait pas non plus. Aujourd'hui, l'écran ne montre que la dette **actuelle**, jamais la façon dont le client a payé par le passé.
- **Métier.** Informatique (entreprises, administrations), grossiste et demi-gros (revendeurs). Peu utile en habillement (vente au comptant).
- **Ce qui existe.**
  - `factures.date_facture` et `date_echeance`, calculée d'après `tiers.delai_paiement` (`backend/src/services/FactureService.ts:603-639`) ;
  - `paiements.date_paiement`, `facture_id` et `avoir_id` (`ci-baseline.sql:3106`) ;
  - le relevé `mouvements_client()` (`ci-baseline.sql:9345`) ;
  - la tuile « Crédit » et le formulaire « Pas de crédit / Plafond / Sans limite » (`frontend/src/pages/TiersDetail.tsx`, lot 06-A).
  
  Aucun calcul de délai réel n'existe :
  - `grep -riE "delai_moyen|retard_moyen|AVG(.*date_paiement"` ne trouve rien ;
  - `ClientAnalytics.tsx` ne lit que `getTopClients` (montants).
- **Ce qu'il faudrait.**
  - Base : rien.
  - API : `GET /tiers/:id/habitudes-paiement` (gérant, admin ; le vendeur selon la question). Sur 12 mois, et seulement pour les factures soldées par de l'argent (les déductions d'avoir sont exclues, `methode_paiement <> 'avoir'`) :
    - délai moyen et délai médian entre la facture et son dernier paiement ;
    - part des factures payées avant l'échéance ;
    - plus long retard ;
    - nombre de factures payées en plusieurs fois.
  - Écran : une ligne sous la tuile « Crédit », par exemple « Paie en 41 jours en moyenne · 3 factures sur 8 à l'heure · pire retard 75 jours ». La même ligne s'affiche dans le formulaire du plafond, au moment où le gérant le fixe.
- **Lots recoupés.**
  - 06-C : affiche « plus grand retard » de la dette en cours, pas l'historique.
  - 19-H : fiche au comptoir.
  - 06-F : promesse datée.
  - 06-D : file par échéance (retards en cours).
  - 03-F : délai en jours.
  - 19-D : achats sur 12 mois et dernier achat, sans délai de paiement.
  - Ce qui est nouveau : la mesure du passé, qui aide à décider d'un plafond.
- **Effort.** S (une requête et une ligne d'écran).
- **Valeur.** 4. Le crédit est le premier risque d'argent du grossiste et de l'informaticien. Le chiffre aide à décider au moment même où le plafond se choisit.
- **Risque.**
  - Les factures soldées par acompte ou compensation n'ont pas de « jour de paiement » net : il faut les exclure et le dire.
  - Un client neuf n'a pas d'historique : afficher « pas encore d'historique », jamais 0.
- **Question au propriétaire.** Le vendeur qui vend à crédit voit-il cette ligne, ou seulement le gérant ?
- **Sources.** Code seulement ; scène non vérifiée.

## 2. Ce que la boutique doit à ses clients : acomptes et avoirs qui dorment

- **Problème.** Un client a versé 50 000 d'avance sur une commande, ou il a un avoir de 12 000 après un retour. Il l'oublie, ou le vendeur ne le lui rappelle pas quand il revient. La boutique garde une dette envers lui sans le savoir, et le client, s'il s'en souvient seul, croit qu'on a voulu la garder. Aucune liste ne répond à « à qui doit-on de l'argent, et depuis quand ? ». Depuis 04-A, un client que son avance couvre **sort** même de Relances.
- **Métier.** Tous ; surtout informatique (acompte sur commande) et habillement (avoirs après échange).
- **Ce qui existe.**
  - La vue `soldes_clients` (`ci-baseline.sql:9316`) : `acomptes_disponibles`, `avoirs_disponibles`, `solde` (négatif quand la boutique doit).
  - `acomptes_clients.montant_restant` et `date_acompte` (`:1186`).
  - Le reste des avoirs `factures_avoir`, défini en 137.
  - Aujourd'hui, la liste n'apparaît que comme NOTICE de la migration 136 et, client par client, sur `TiersDetail.tsx:1009-1061`. `FactureDetail.tsx:780` propose les acomptes, mais seulement sur une facture déjà ouverte (04-B).
- **Ce qu'il faudrait.**
  - Base : rien.
  - API : `GET /reports/avances-clients` (gérant, admin) : client, téléphone, acomptes restants, avoirs restants, date du plus ancien, dernière visite.
  - Écran :
    - une puce « La boutique leur doit » dans la future page « Crédit clients » (06-B), avec un lien WhatsApp quand 03-L existera ;
    - au comptoir, une mention « A 12 000 d'avoir » dès que le client est nommé (19-B).
- **Lots recoupés.**
  - 06-B : une seule page des créances, du côté de ce que le client doit.
  - 04-B : l'acompte proposé sur la facture.
  - 04-I : l'acompte lié au devis, proposé à **sa** facture.
  - 04-F : le surplus d'un versement devient un acompte. Aucun des deux ne liste les avances oubliées.
  - 19-B, 19-H.
  - Idée n° 6 de la nuit (« monnaie due ») : un cas particulier, qui viendrait s'ajouter à cette liste.
  - Ce qui est nouveau : le sens inverse de la dette, en liste, et le rappel au comptoir.
- **Effort.** S.
- **Valeur.** 3. Cela fait revenir le client et évite un litige. Le montant est faible par client, mais réel.
- **Risque.**
  - Montrer l'avoir au caissier, c'est lui permettre de l'imputer. Le rôle qui peut l'imputer reste celui de 05-B (gérant, admin) : l'écran doit seulement dire « à signaler au gérant ».
- **Question au propriétaire.** Le caissier voit-il au comptoir qu'un client nommé a une avance ou un avoir ?
- **Sources.** Code seulement.

## 3. Écarts de caisse dans la durée : par boutique, par personne, par jour

- **Problème.** Chaque soir, l'écart est noté, puis oublié. Le patron ne voit pas que « −2 000 », « −5 000 » et « −1 500 » tombent toujours le samedi, ou toujours à la clôture de la même personne. Un vol régulier de petits montants ne se voit qu'en cumulant. La question 17 a tranché : le manquant reste « un simple constat ». Ce constat-là, cumulé, n'existe nulle part.
- **Métier.** Tous, dès qu'une autre personne que le patron tient la caisse.
- **Ce qui existe.**
  - `sessions_caisse.ecart`, `ecart_corrige` (08-K), `cloturee_par_user_id`, `ouverte_par_user_id`, `ecart_ouverture`, `motif_ecart_ouverture`, `commentaire_cloture`, `date_cloture`, `magasin_id` (`ci-baseline.sql:3833`).
  - `GET /caisse/historique` (`CaisseMagasinService.ts:1224`) et `CaisseHistorique.tsx` affichent les écarts **session par session**, sans total.
  - `grep "GROUP BY.*cloturee_par"` ne trouve rien.
  - `CaisseAudit.tsx` (vue `v_caisse_audit`, `ci-baseline.sql:4457`) rapproche des paiements et des mouvements, pas des écarts.
- **Ce qu'il faudrait.**
  - Base : rien.
  - API : `GET /caisse/ecarts?du&au&magasin_id` (gérant pour ses boutiques, admin). Elle donne, par boutique et par personne qui a clôturé :
    - le nombre de clôtures ;
    - le nombre de clôtures en écart ;
    - le cumul des manquants et le cumul des surplus, séparés ;
    - le plus gros écart ;
    - la répartition par jour de la semaine.
    
    L'écart d'ouverture compte à part.
  - Écran : un bandeau en tête de `CaisseHistorique.tsx`, du type « Ce mois : 22 clôtures, 6 en écart, −14 500 manquants, +2 000 surplus ». En dessous, un tableau par personne, avec le commentaire de chaque clôture en écart.
- **Lots recoupés.**
  - 08-C/2 : motif choisi, `ecart_max`.
  - 08-I : responsable du tiroir ; les écarts ne prennent un vrai nom qu'avec 08-I. Avant ce lot, regrouper par « clôturé par ».
  - 23-F : l'écart de la veille.
  - 26-D1 : alerte sur un écart.
  - 08-L : rapport du soir ; l'écart **d'un** soir.
  - 08-F : l'onglet « Journées » filtre par responsable et par écart, mais ne fait aucun total.
  - Ce qui est nouveau : le cumul et la répartition dans le temps. Ils trouveraient leur place en tête de l'onglet « Journées » de 08-F.
- **Effort.** S.
- **Valeur.** 4. Le vol au comptoir est la crainte qui pousse un patron absent à s'équiper (supposé, non vérifié). Le cumul transforme un bruit quotidien en preuve.
- **Risque.**
  - Accuser à tort : sans 08-I, « clôturé par » ne désigne pas celui qui a tenu le tiroir. L'écran doit le dire.
  - La question 17 interdit toute retenue : le tableau ne propose aucune action sur la paie.
- **Question au propriétaire.** Le gérant d'une boutique voit-il les écarts par personne, ou seulement le patron (admin) ?
- **Sources.** Code seulement.

## 4. Les articles qui reviennent : retours par produit, motif et fournisseur

- **Problème.** Le même modèle de chargeur revient trois fois en un mois « défectueux », et le gérant continue d'en commander au même fournisseur. En habillement, une taille revient toujours « trop petit ». Chaque retour est vu seul, dans `Retours.tsx`. Personne ne voit l'article qui pose problème.
- **Métier.** Informatique (accessoires, téléphones), habillement (taille, défaut) ; alimentaire peu concerné.
- **Ce qui existe.**
  - `retour_lignes.produit_id`, `quantite`, `raison` (texte, NOT NULL), `etat` (`revendable` / `defectueux`, migration 140, `ci-baseline.sql:9625`), `total_ligne`.
  - `retours.date_retour` et `location_id`.
  - `produits.fournisseur_id`.
  - `ReturnService.getStats()` (`backend/src/services/ReturnService.ts:716`) ne compte que des statuts et des montants, jamais par produit.
  - `grep "taux de retour|retours par produit"` dans le plan : 0.
- **Ce qu'il faudrait.**
  - Base : rien. Le motif est un texte libre, mais l'écran propose déjà des motifs fixes (« Produit défectueux »…), donc un regroupement par motif est possible.
  - API : `GET /reports/retours-produits?du&au` (gérant, admin). Par produit :
    - vendus (`ventes_nettes`, côté facture) ;
    - rendus, dont défectueux ;
    - taux de retour ;
    - motif le plus fréquent ;
    - fournisseur.
    
    Et un total par fournisseur.
  - Écran : un onglet « Retours » dans Rapports, ou une carte sur la fiche produit (« 3 rendus sur 20 vendus, 3 défectueux »).
- **Lots recoupés.**
  - 05-G et 18-H : rendre au fournisseur. Ce rapport dit **quoi** rendre ou ne plus commander.
  - Idée n° 4 de la nuit (fiabilité fournisseur) : elle mesure délais et manquants **à la réception**, pas les retours des clients. Les deux peuvent partager le même bloc de la fiche fournisseur.
  - 23-G1 : rapports de ventes.
- **Effort.** S.
- **Valeur.** 3. C'est une décision d'achat directe (changer de fournisseur ou de modèle), mais elle ne sert qu'au-delà de quelques dizaines de retours.
- **Risque.**
  - Avec peu de ventes, le taux ne veut rien dire : afficher les nombres bruts, et un taux seulement au-delà d'un seuil.
- **Question au propriétaire.** Faut-il rendre le motif obligatoire dans une liste fermée, comme pour les corrections de stock (12-D) ?
- **Sources.** Code seulement.

## 5. « Qu'est-ce que je prends chez lui ? » : la fiche fournisseur avec ses articles

- **Problème.** Le commercial du distributeur passe à la boutique, ou appelle. Le gérant doit dire tout de suite ce qu'il lui faut chez lui. Aujourd'hui, la fiche fournisseur montre des pièces et un solde, jamais ses articles. L'Inventaire ne filtre pas par fournisseur, et Réapprovisionnement mélange tous les fournisseurs avant de les grouper.
- **Métier.** Tous ; surtout le grossiste et l'informatique (plusieurs distributeurs).
- **Ce qui existe.**
  - `produits.fournisseur_id`, modifiable depuis la fiche produit (`Inventaire.tsx:1831-1866`, `ProduitService.ts:608`).
  - `GET /produits/reorder-suggestions`, déjà groupé par fournisseur (`ProduitService.ts:1352-1368`).
  - Le dernier prix payé par ligne de réception.
  
  Il manque : aucun filtre `fournisseur_id` dans `ProduitService.getAll`, et rien sur `TiersDetail.tsx` pour un fournisseur.
- **Ce qu'il faudrait.**
  - Base : rien.
  - API : `fournisseur_id` en filtre de `GET /produits` ; `reorder-suggestions?fournisseur_id=`.
  - Écran : un onglet « Ses articles » sur la fiche fournisseur : article, stock vendable, minimum, dernier prix payé, vendus sur 30 jours (16-F). Un bouton « Commander ce qui manque chez lui » crée la commande brouillon déjà groupée (le code de Réapprovisionnement existe). Plus un filtre « Fournisseur » dans l'Inventaire.
- **Lots recoupés.**
  - 16-F : quantité proposée.
  - 16-H : dernier prix.
  - 16-C : déjà commandé.
  - 18-I : fiche fournisseur côté factures.
  - Idée n° 4 de la nuit (fiabilité).
  - Ce qui est nouveau : l'entrée par le fournisseur plutôt que par le produit, avec l'action de commander.
- **Effort.** S.
- **Valeur.** 3. Cela fait gagner du temps à chaque passage d'un commercial et réutilise un écran qui existe.
- **Risque.**
  - Beaucoup de produits n'ont pas de fournisseur par défaut. On peut compléter la liste par « acheté chez lui » (lignes de réception), mais les deux listes peuvent se contredire.
- **Question au propriétaire.** Un produit acheté chez deux fournisseurs doit-il apparaître sur les deux fiches (« plusieurs fournisseurs par produit » est classé plus tard, `16-commandes-fournisseur.md:86-90`) ?
- **Sources.** Code seulement.

## 6. « Souvent acheté avec » au comptoir et sur le devis

- **Problème.** Le client achète un ordinateur portable et repart sans sacoche ni souris. Il achète une imprimante, mais pas le câble USB ni la cartouche de rechange. Le bon vendeur y pense ; le nouveau, non. La vente additionnelle se perd faute de rappel.
- **Métier.** Informatique surtout ; habillement (ceinture, chaussettes) ; alimentaire de détail, peu concerné.
- **Ce qui existe.**
  - Toutes les lignes de vente sont en base : `document_lignes` par facture, et la vue `ventes_nettes` (138).
  - `GET /produits/suggestions` (`ProduitService.ts:1273`) n'est qu'une suggestion de nom (trigramme). Elle n'a aucun appelant à l'écran.
  - `grep "achetés ensemble|souvent avec|vente croisée|achete_avec"` : 0 dans le plan et le code.
- **Ce qu'il faudrait.**
  - Base : rien. L'index `idx_document_lignes_lookup (document_type, document_id)` existe (`ci-baseline.sql:6389`), ainsi que `idx_document_lignes_produit`. La durée de la requête reste à mesurer.
  - API : `GET /produits/:id/achetes-avec?jours=180`. Elle donne les 3 produits les plus souvent présents sur les mêmes factures, avec un minimum de co-achats (5 par exemple), en stock à la boutique (`stock_vendable`).
  - Écran : une ligne discrète sous l'article ajouté, dans `VenteComptoir.tsx` et `NouveauDevis` : « Souvent pris avec : Souris (12), Sacoche (8) », ajout d'un geste.
- **Lots recoupés.**
  - 07-H : un seul écran « Vendre ».
  - 07-L : rapidité.
  - 01-C : devis.
  - Les kits et le « PC monté » sont classés plus tard (fiche 30 §6). Ici, rien n'est figé : c'est une suggestion calculée.
- **Effort.** S (API), M avec l'écran propre aux deux pages.
- **Valeur.** 3. Gain de chiffre d'affaires direct en informatique, sans saisie en plus. Faible pour une boutique qui a peu d'historique.
- **Risque.**
  - Lenteur en 3G (29-D) : à charger après l'ajout, jamais avant.
  - Bruit si l'historique est faible : seuil minimal.
  - Encombrement de l'écran de caisse.
- **Question au propriétaire.** Est-ce souhaité au comptoir, où chaque seconde compte, ou seulement sur le devis ?
- **Sources.** Code seulement ; l'intérêt commercial n'est pas vérifié.

## 7. Arrivée prévue d'après le délai déclaré du fournisseur

- **Problème.** Le gérant saisit « délai de livraison : 7 jours » sur la fiche du fournisseur, et ce chiffre ne sert à rien. Chaque commande demande de retaper une date d'arrivée. Sans cette date, la commande n'est jamais signalée « En retard » : ni dans la liste, ni dans « À traiter ». Ces deux endroits l'affichent pourtant déjà quand la date existe.
- **Métier.** Grossiste, informatique (imports, distributeurs).
- **Ce qui existe.**
  - `tiers.delai_livraison` (défaut 7) est saisi par `Tiers.tsx:135,393` et validé (`schemas.ts:242,260`), mais n'est lu que par `TiersService.ts`. Aucun usage en aval.
  - `commandes_fournisseur.date_livraison_prevue` (`ci-baseline.sql:1641`) se saisit à la main (`CommandeDetail.tsx:459-497`).
  - La pastille « En retard » existe sur la liste (`Commandes.tsx:89-104`) et sur la fiche (`CommandeDetail.tsx:658-759`).
  - Les commandes en retard sont déjà comptées dans `getAlerts().pending_orders` (`ReportingService.ts:818-826`) et affichées sur l'accueil (`Dashboard.tsx:2005`). **Tout cela ne marche qu'avec une date.**
- **Ce qu'il faudrait.**
  - Base : rien.
  - API : au passage d'une commande à « envoyée » sans date, poser `date_livraison_prevue = date d'envoi + tiers.delai_livraison`.
  - Écran : la date préremplie et modifiable, libellée « prévue (délai habituel) ».
- **Lots recoupés.**
  - 16-F : utilise `delai_livraison` comme couverture, pas comme date.
  - 21-A : une commande datée tombe au bon jour de la prévision.
  - Idée n° 4 de la nuit : le délai **mesuré**. Ici, c'est le délai **déclaré**.
  - Question 3 de la fiche 16.
- **Effort.** S (quelques lignes dans `CommandeService`).
- **Valeur.** 2. Cela rend utile un signal qui existe déjà, mais seulement si les commandes passent par l'application.
- **Risque.**
  - Une date calculée peut être prise pour une promesse du fournisseur.
- **Question au propriétaire.** Faut-il préremplir l'arrivée prévue d'après la fiche du fournisseur ? La question 3 de la fiche 16 (« Arrivée prévue le » suffit-il ?) reste à trancher d'abord.
- **Sources.** Code seulement.

## 8. Inventaire ciblé : « compter d'abord ce qui compte »

- **Problème.** Faire un inventaire complet ferme la boutique une journée. Le gérant voudrait compter chaque semaine 30 articles, mais lesquels ? Aujourd'hui, l'inventaire partiel ne se choisit que par catégorie. Les articles chers, ceux qui avaient un écart la dernière fois, ou ceux jamais comptés depuis l'ouverture ne sont proposés nulle part.
- **Métier.** Informatique (petits articles chers : téléphones, disques, cartouches), habillement ; le grossiste en vrac un peu moins.
- **Ce qui existe.**
  - `inventaire_lignes.quantite_theorique`, `quantite_comptee`, `compte_le` et `ecart_applique` (`ci-baseline.sql:2791`), par inventaire validé et par emplacement.
  - Les mouvements valorisés et la démarque `DEMARQUE_SQL` (15-D).
  - La valeur au coût de chaque ligne de stock.
  - La création d'un inventaire par emplacement et par catégorie (`InventairesPhysiques.tsx`, `/api/inventaires`, migration 111).
  - Il n'existe aucune date de « dernier comptage » par produit.
- **Ce qu'il faudrait.**
  - Base : rien. La date se lit dans `inventaire_lignes` des inventaires validés.
  - API : `GET /inventaires/a-compter?location_id&n=30`. Elle classe les produits en stock par :
    - jamais compté, ou compté il y a longtemps ;
    - écart lors du dernier comptage ou perte récente ;
    - valeur au coût.
    
    `POST /inventaires` accepte une liste de `produit_ids` : la feuille actuelle ajoute déjà des lignes « hors feuille ».
  - Écran : un choix « Les 30 à compter cette semaine » à côté de « Catégorie » dans la fenêtre « Nouvel inventaire », avec la raison de chaque produit.
- **Lots recoupés.**
  - La « fréquence automatique » est classée **plus tard** (`12-inventaire-physique.md:99`). Ici, il n'y a ni calendrier ni tâche : juste un choix proposé à la demande.
  - 12-A : le verrou pendant le comptage s'applique déjà par ligne de feuille.
  - 12-E : comptage au téléphone.
  - 15-H : le stock qui dort.
- **Effort.** S (API), M avec la feuille par liste de produits.
- **Valeur.** 3. La démarque se trouve là où l'on compte. Cela rend l'inventaire tournant praticable dans une petite boutique.
- **Risque.**
  - Le verrou 12-A bloque « Ajuster » sur ces produits pendant le comptage : la feuille doit rester courte et se valider dans la journée.
- **Question au propriétaire.** Est-ce trop proche de la « fréquence automatique » que vous avez classée plus tard, ou acceptable comme simple proposition à la demande ?
- **Sources.** Code seulement.

---

## Écartées (vues dans le code, mais déjà couvertes)

| Trouvaille | Renvoi |
|---|---|
| `GET /crm/rappels` sans écran | D7 de 06, puis 06-F |
| `crm_taches.assigne_a` jamais affiché | Le plan supprime les tâches : 19-C, `DROP TABLE crm_taches` |
| `devis.conditions` accepté, jamais affiché | 01-C, 27-E2 |
| `bons_livraison.adresse_livraison` absente du papier | Fiche 02, `02-bons-livraison.md:76`, 02-F |
| `shifts_employes` et `POST /employes/shifts` sans écran | Pointage écarté (`20-employes-paie.md:101-106`) |
| `commissions_ventes.statut` toujours « en_attente » | B2 de la fiche 20, lots 20-B1 et 20-B2 |
| `stock_locations.responsable_id` sans écran | 08-I, 14 (`14-demandes.md:173`) |
| `user_sessions.ip_address` et `user_agent` | 24-F (« Appareils connectés ») |
| `audit_log` par pièce (index 120) | 26-F |
| Pièces jointes : 9 types en API, 2 à l'écran | 26-E |
| Catégories de dépenses figées, sans route de gestion | 09-E |
| `taux_rotation`, dernière vente | 15-H |
| `mouvements_stock.cmp_apres`, historique de prix | 15-C, 10-C |
| `GET /reports/consolidated`, `employes/stats`, `payroll/stats` sans écran | 23-E (accueil du patron), 20-F |
| `produits.garantie_mois`, `image_url`, `suivi_serial` | 10-K, M3, photo produit plus tard (`10-produits-prix.md:109-121`) |
| `sessions_caisse.notes_ouverture` et `notes_fermeture` | Doublons hérités de `commentaire_*`, déjà utilisés |
| Mes ventes du jour (commissions) | 23-I |
