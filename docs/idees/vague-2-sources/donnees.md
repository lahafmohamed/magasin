# Tirer parti des données déjà enregistrées (vague 2, 11/12/2026)

Angle : des fonctionnalités qui n'exigent **aucune nouvelle saisie**. Elles relisent ce que l'ERP écrit déjà : lignes de vente, mouvements de stock valorisés, caisse, paiements, journal d'audit.

Lecture seule. Aucun fichier du dépôt n'a été modifié.

**Code lu** (checkout principal, `a4a8af3` plus le travail non commité) :
- `backend/src/db/ci-baseline.sql` : vues `ventes_nettes` (l. 9497) et `soldes_clients` (l. 9316) ; tables `document_lignes` (l. 2377), `factures` (l. 2615), `mouvements_stock` (l. 3060), `paiements` (l. 3106), `mouvements_caisse` (l. 2955), `sessions_caisse` (l. 3833), `audit_log` (l. 1367) ;
- `backend/src/services/ReportingService.ts` et `ChiffresService.ts`.

**Méthode.** Chaque idée a été cherchée par synonymes, avec `grep -rniE`, dans :
- `docs/plan/` : fiches, feuille de route, suivi, propositions ;
- `mp-nuit-integration/docs/idees/2026-12-11-propositions.md` ;
- `backend/src` et `frontend/src`, pour les termes de délai de paiement, de couverture, de rotation, de classe et de co-achat.

Deux écrans voisins ont été ouverts pour vérification :
- `frontend/src/pages/ClientAnalytics.tsx` : seulement le top des clients (`GET /factures/top-clients`), ni fréquence, ni inactivité ;
- `frontend/src/pages/CaisseAudit.tsx` et la vue `v_caisse_audit` (`ci-baseline.sql:4457`) : seulement l'argent sans mouvement de caisse (`is_orphan`), rien par personne.

Le besoin est **supposé** partout : personne n'utilise encore le logiciel et aucun commerçant n'a été interrogé. La valeur ne s'appuie jamais sur les données de démo ou de banc. Pour chaque idée, on donne l'historique minimal nécessaire et ce que l'écran montre avant.

**Modèle de calcul.** Aucune idée ne demande d'apprentissage automatique. Des moyennes, des médianes, des comptages et des règles à seuil suffisent, en SQL. Pour un commerçant qui a 1 à 5 boutiques et quelques milliers de lignes par mois, un modèle plus fin n'apporterait rien de vérifiable.

**Précautions communes à toutes les idées** (vérifiées dans le code) :
- **Chiffre d'affaires et quantités** : lire `ventes_nettes` (lot 05-D), jamais `factures.total`.
- **Stock vendable** : le stock « Défectueux » est exclu (`stock_vendable()`, lot 05-C/2).
- **Coût manquant** : `document_lignes.prix_achat_unitaire` vaut 0 par défaut. Une ligne à coût 0 est un **coût manquant**, pas une marge de 100 % ni une vente sous le coût. Elle est exclue des marges et signalée à part.
- **Client comptoir** : il est exclu de toute analyse par client (code `PASS`). Les ventes comptoir sont surtout anonymes, ce qui réduit la valeur des idées « client » en alimentaire et en habillement.
- **Heure de vente** : `factures.date_facture` est un `timestamp`. À la création directe (`FactureService.ts:639`), il est posé par `CURRENT_TIMESTAMP`. Mais `schemas.ts:321` et `:521` acceptent une date fournie, et le chemin de conversion d'un bon n'a pas été lu. Pour l'heure, `factures.created_at` est plus sûr. La vue `ventes_nettes` ne garde que le jour (`jour`) : une analyse horaire relit `factures`.
- **Droits** : coûts et marges sont réservés à l'admin et au gérant (lot 3, `seesCosts`). Avec un seul magasin, aucune colonne « boutique » n'apparaît (13-F).

---

## 1. Ruptures passées chiffrées : jours à zéro et ventes perdues estimées

- **Problème.** Le câble HDMI est resté 9 jours à zéro au Plateau le mois dernier. Personne ne l'a noté. Le réapprovisionnement 16-F calcule « vendu 30 j » sur les ventes : il voit 20 ventes au lieu de 35 possibles, propose trop peu, et la rupture recommence. Le patron ne sait pas ce que ses ruptures lui ont coûté.
- **Métier.** Tous ; surtout l'informatique (accessoires à forte rotation) et l'alimentaire de gros.
- **Ce qui existe.**
  - `mouvements_stock` (`ci-baseline.sql:3060`) : `produit_id`, `location_id`, `quantite`, `stock_avant`, `stock_apres`, `date_mouvement`, `type_mouvement`.
  - Depuis le lot 10-A, `stock_avant` et `stock_apres` sont ceux de l'emplacement (`ProduitService.ts:1015`). Les chemins plus anciens mélangeaient avec le total.
  - Le signe de `quantite` n'est pas uniforme : la vente écrit une quantité négative (`FactureService.ts:715`), le transfert une quantité calculée (`StockTransferService.ts:469`). Il faut donc le vérifier chemin par chemin.
  - `ProduitService.getReorderSuggestions` (`ProduitService.ts:1354`) ne regarde que `stock_min`, sans les ventes.
  - `features-gap.md:39` le note déjà : « 16-F : quantité calculée sur les ventes, donc aveugle aux ruptures ». G1 (« Ventes manquées ») ne compte que les demandes **déclarées** par le vendeur.
  - Recherche « jours de rupture / jours à zéro / ventes perdues / manque à gagner » : 0 occurrence dans le plan, hors du contrat de sauvegarde.
- **Ce qu'il faudrait.**
  - **Base.** Rien. Aucune migration. Une fonction SQL `jours_en_rupture(produit, location, du, au)` reconstitue les intervalles où le stock de l'emplacement est à 0. Elle lit le `stock_apres` du dernier mouvement de chaque jour, fiable depuis 10-A. Avant 10-A, ou si un chemin écrit mal `stock_apres`, elle repart de `stock_par_location` et remonte les quantités en normalisant le signe d'après `type_mouvement`. Un test par chemin d'écriture est nécessaire : vente, transfert, inventaire, retour, bon de livraison.
  - **API.**
    - `GET /reports/ruptures?du&au&location_id` (gérant, admin) : par produit et par boutique, jours à zéro, nombre de ruptures, ventes par jour **hors jours de rupture**, ventes perdues estimées (vitesse × jours à zéro) et leur valeur au prix moyen pratiqué.
    - 16-F reprendrait cette vitesse corrigée au lieu de « vendu 30 j ».
  - **Écran.** Un onglet « Ruptures » dans les Rapports, trié par valeur perdue estimée, et une colonne « dont N jours en rupture » dans Réapprovisionnement.
- **Calcul.** Une moyenne par jour ouvert. Un jour sans session de caisse ouverte dans la boutique (`sessions_caisse.date_ouverture`) ne compte ni comme vente ni comme rupture : boutique fermée, dimanche.
- **Historique nécessaire.** 30 jours de mouvements après la mise en service. Avant, l'écran dit « Pas encore assez d'historique (12 jours) » et ne montre que les ruptures en cours (23-F).
- **Lots recoupés.**
  - 16-F, qui gagne la vitesse corrigée ; c'est ce qui est nouveau.
  - G1 (demandes déclarées), qui est complémentaire.
  - 23-F, 26-D (ruptures du jour).
  - 10-A (fiabilité des mouvements).
- **Effort.** M : la reconstitution des intervalles doit être testée sur les chemins de transfert (13-E), d'inventaire et de retour.
- **Valeur.** 4 sur 5. C'est la seule façon de savoir ce que coûte une rupture sans rien demander au vendeur, et elle rend 16-F juste. L'estimation reste fragile pour un produit qui se vend rarement.
- **Risque.**
  - Les mouvements antérieurs à 10-A (stock fantôme repris par `REPRISE-10A`) faussent la reconstitution : le calcul part de la mise en service du client.
  - Un « vendu par jour » sur un produit lent (moins d'une vente par semaine) n'a pas de sens : on affiche « — » sous un seuil.
- **Question au propriétaire.** Affiche-t-on une valeur « ventes perdues estimées » en francs, au risque qu'un chiffre estimé soit pris pour un fait, ou seulement les jours à zéro ?
- **Sources.** Aucune (besoin supposé).

## 2. « Souvent pris avec » : produits vendus ensemble

- **Problème.** Le client achète une imprimante. Le vendeur oublie le câble USB et la cartouche de rechange, et le client revient pester (ou achète ailleurs). Un vendeur nouveau ne sait pas ce qui va avec quoi. Le patron ne sait pas quels articles ranger côte à côte, ni quels « kits » ont un sens.
- **Métier.** L'informatique surtout (accessoires et consommables). Habillement : ensembles, ceinture. Grossiste : produits commandés ensemble par les revendeurs. Faible en alimentaire de détail.
- **Ce qui existe.**
  - Les lignes de chaque vente : `document_lignes (document_type='facture', document_id, produit_id, quantite)`, à lire par `ventes_nettes` (`facture_id`, `produit_id`).
  - Rien ne croise deux produits d'une même facture.
  - Recherche « ensemble / souvent / associé / complément / accessoire » : seuls des sens sans rapport dans le plan (07 D1 « envoyée 3 fois ensemble »), rien dans `VenteComptoir.tsx`.
  - Les kits sont classés « Plus tard » (`30-ce-qui-manque.md:99`). Cette idée ne crée **pas** de kit : elle mesure seulement.
- **Ce qu'il faudrait.**
  - **Base.** Rien au départ. Plus tard, si le calcul est lent : une table `produits_associes(produit_a, produit_b, nb_factures, confiance, calcule_le)` recalculée chaque nuit.
  - **Calcul.** Par paire de produits sur 180 jours de factures non annulées :
    - le nombre de factures communes ;
    - la confiance P(B | A), c'est-à-dire la part des factures avec A qui ont aussi B ;
    - le « lift », pour écarter les produits présents partout (sac, câble générique).
    - Une paire n'est gardée qu'au-delà d'un minimum, 5 factures communes par exemple. Ce sont de simples comptages, sans modèle.
  - **API.** `GET /produits/:id/souvent-avec?location_id` (tous les rôles qui vendent ; quantités et noms seulement, jamais de coût).
  - **Écran.**
    - Dans « Vendre », sous la ligne ajoutée : une ligne discrète « Souvent pris avec : Câble USB 2 m · Cartouche 302 », avec un ajout en un geste et le stock de la boutique (rien si l'article y est à zéro).
    - Dans les Rapports, gérant : « Paires fréquentes ».
- **Historique nécessaire.** Environ 300 à 500 factures de plus d'une ligne. Avant, rien ne s'affiche (pas de suggestion vide).
- **Lots recoupés.**
  - Aucun lot ne le prévoit.
  - À rapprocher de 07-D (le scan arrive au panier), 13-I (stock ailleurs), et des kits « Plus tard ».
- **Effort.** S (requête et ligne d'écran), M avec la table nocturne.
- **Valeur.** 3 sur 5. Elle augmente le panier de l'informatique et sert de mémoire au vendeur nouveau. Elle est faible là où les tickets n'ont qu'un article.
- **Risque.**
  - Le comptoir ne doit pas être encombré : une suggestion au plus par ligne, jamais un pop-up.
  - Les paires venues d'une seule grosse facture d'entreprise sont écartées par le minimum de factures.
- **Question au propriétaire.** La suggestion s'affiche-t-elle au comptoir (aide à vendre) ou seulement dans les Rapports (aide à ranger et à acheter) ?
- **Sources.** Aucune (besoin supposé).

## 3. Le rythme de chaque client, et ce qu'il a cessé d'acheter

- **Problème.** Un revendeur passe tous les 7 jours chercher ses cartons ; il n'est pas venu depuis 3 semaines. Le filtre « Ne revient plus » de 19-D, fixé à 60 jours, ne le signalera que dans un mois, quand il sera parti chez un concurrent. À l'inverse, l'entreprise qui commande des toners tous les trimestres y figure à tort. Autre cas : un client revient toujours, mais n'achète plus le riz chez nous. Il a trouvé moins cher ailleurs.
- **Métier.** Grossiste et demi-gros (revendeurs, cantines) d'abord ; l'informatique (entreprises, écoles). Inutile pour le Client comptoir.
- **Ce qui existe.**
  - `ventes_nettes` : `tiers_id`, `jour`, `produit_id`, `montant`.
  - `frontend/src/pages/ClientAnalytics.tsx` ne montre que le top des clients (`GET /factures/top-clients`). 19-D prévoit de supprimer cette page.
  - 19-D (`19-contacts-crm.md:131-137`) prévoit « Dernier achat », « Achats sur 12 mois » et un seuil **unique** de 60 jours.
  - Recherche « rythme / n'achète plus / ne prend plus » : 0 occurrence dans le plan avec ce sens.
- **Ce qu'il faudrait.**
  - **Base.** Aucune migration.
  - **Calcul**, par client hors `PASS` :
    - l'intervalle médian entre deux jours d'achat sur 12 mois ;
    - « en retard » quand le temps écoulé depuis le dernier achat dépasse 2 fois cette médiane, avec un plancher de 14 jours ;
    - le chiffre mensuel moyen, qui donne le « chiffre en jeu ».
    - Pour les produits : un produit acheté au moins 3 fois sur les 6 premiers mois, et jamais sur les 2 derniers, devient « a cessé d'acheter ».
    - Médiane et règles suffisent.
  - **API.** Un drapeau `en_retard_sur_rythme` et `jours_retard` dans `GET /tiers` (calcul SQL, tri serveur, avec 19-D), plus `GET /tiers/:id/produits-abandonnes`.
  - **Écran.**
    - Une puce « En retard sur son rythme » dans la liste des contacts, triée par chiffre en jeu.
    - Sur la fiche : « Vient tous les 7 jours environ ; dernier passage il y a 22 jours » et « N'achète plus : Riz 25 kg (dernier achat le 3 sept.) ».
- **Historique nécessaire.** Au moins 4 achats du client sur la période. En dessous, la fiche ne dit rien (pas de faux « en retard »).
- **Lots recoupés.**
  - 19-D (colonnes, filtre 60 jours) : ce qui est nouveau, c'est le seuil **propre au client** et les produits abandonnés.
  - 06-H (relance WhatsApp), qui pourrait servir au rappel.
  - Ce n'est pas le « score de risque » (`06-relances-credit.md:99`, plus tard) : il ne s'agit que d'un fait d'achat, sans note.
- **Effort.** S (une requête de plus sur 19-D).
- **Valeur.** 4 sur 5 pour le grossiste : perdre un revendeur régulier, c'est perdre un flux. 2 sur 5 pour la boutique de détail anonyme.
- **Risque.**
  - Performance à 5 000 contacts : calculer la nuit, ou index `factures(tiers_id, date_facture)` (déjà cité par 19-D).
  - Les achats saisonniers (rentrée scolaire) donnent de faux retards : une médiane sur 12 mois les atténue sans les supprimer.
- **Question au propriétaire.** Remplace-t-on le seuil unique de 60 jours de 19-D par le rythme de chaque client, ou garde-t-on les deux (60 jours tant que le client a moins de 4 achats) ?
- **Sources.** Aucune (besoin supposé).

## 4. Délai réel de paiement de chaque client, et une trésorerie qui en tient compte

- **Problème.** Le client « Lycée X » a une échéance à 30 jours mais paie toujours à 75 jours. La trésorerie prévisionnelle (21-A) compte son argent au jour de l'échéance, puis le met « en retard ». Le patron prévoit de payer le fournisseur avec un argent qui n'arrivera pas avant six semaines. Au comptoir, rien ne dit au gérant qui accorde du crédit (06-A) que ce client paie en moyenne 45 jours après l'échéance.
- **Métier.** Les ventes à crédit : informatique (entreprises, administrations), grossiste (revendeurs).
- **Ce qui existe.**
  - `paiements (facture_id, montant, date_paiement, source, deleted_at)` (`ci-baseline.sql:3106`) et `factures (date_facture, date_echeance, tiers_id)`.
  - `ComptabiliteService.getTresoreriePrevisionnelle` (`ComptabiliteService.ts:62`) place une facture à son échéance, ou au jour 0 si elle est en retard (lot 21-A).
  - Recherche « délai réel / moyen de paiement / jours pour payer » : 0 occurrence dans le plan. 06-D parle de la file de relance par échéance, pas du comportement observé.
- **Ce qu'il faudrait.**
  - **Base.** Aucune migration.
  - **Calcul.** Par client, sur ses factures **soldées** des 12 derniers mois :
    - le délai pondéré par le montant entre la facture et le paiement qui la solde ;
    - le retard médian par rapport à l'échéance.
    - Ne comptent que les paiements en argent (`source = 'direct'`). Les déductions d'avoir et les applications d'acompte ne mesurent pas un délai (23-C, `Encaissement.ts`).
    - Moyenne pondérée et médiane suffisent.
  - **API.** `delai_paiement_observe` et `retard_median` dans `GET /tiers/:id` (gérant, admin), plus une option `?selon_habitudes=true` dans `GET /comptabilite/tresorerie`, qui déplace chaque facture due à « date de facture + délai observé du client » au lieu de son échéance.
  - **Écran.**
    - Une tuile « Paie en moyenne à 62 jours (échéance 30) » sur la fiche client, à côté du crédit.
    - Dans Trésorerie, un choix « Selon les échéances / Selon les habitudes des clients ».
- **Historique nécessaire.** 3 factures soldées du client. Sinon, « Pas encore d'historique de paiement », et la trésorerie garde l'échéance.
- **Lots recoupés.**
  - 21-A et 21-B (trésorerie), 06-A (crédit accordé), 06-D (échéance) : ce qui est nouveau, c'est la date **attendue d'après le comportement**.
  - Ne doit pas devenir le « score de risque » classé plus tard (`06:99`) : un fait affiché, sans note ni blocage automatique.
- **Effort.** S (fiche), M (option de trésorerie et tests contre 21-A).
- **Valeur.** 4 sur 5 pour qui vend à crédit : c'est la différence entre « on me doit » et « je serai payé quand ». 1 sur 5 pour qui vend au comptant.
- **Risque.**
  - Les factures payées en plusieurs fois : on prend la date du paiement qui solde, ou le délai pondéré de chaque paiement, à fixer dans les tests.
  - Les anciennes imputations d'avoir en mode « virement » (`137`, non réécrites) faussent légèrement le délai.
- **Question au propriétaire.** La trésorerie « selon les habitudes » doit-elle être une option, ou l'affichage par défaut quand le client a assez d'historique ?
- **Sources.** Aucune (besoin supposé).

## 5. « Prix à revoir » : le prix vraiment obtenu face au prix affiché

- **Problème.** La souris est affichée à 5 000, mais se vend à 4 500 neuf fois sur dix : le prix affiché est une fiction, et chaque vendeur négocie différemment. À l'inverse, le chargeur se vend toujours au prix affiché, deux par jour, avec une marge plus faible que sa catégorie : le prix pourrait monter. Enfin, le coût de la clé USB a monté il y a deux mois et son prix n'a jamais bougé. 17-J ne l'a montré qu'à cette réception-là, et le gérant a fermé la fenêtre.
- **Métier.** Informatique (négociation constante), grossiste ; moins en habillement (prix ronds affichés).
- **Ce qui existe.**
  - Par ligne vendue : `document_lignes.prix_unitaire`, `remise_pct`, `remise_montant`, `total_ligne`, `prix_achat_unitaire` (`ci-baseline.sql:2377`). Le **prix catalogue du jour n'est pas sur la ligne** (`features-gap.md:90-92`).
  - 26-A2 écrit « prix catalogue, prix vendu, remise » de chaque ligne dans `audit_log.new_values`. 10-C prévoit l'historique des prix.
  - Ce qui recoupe : G3 **mesure** les remises par vendeur et par produit ; 17-J **propose** un prix au moment d'une réception plus chère ; 10-C et 07-E posent un plancher.
  - Aucun ne tient une liste **permanente** des produits dont le prix est à revoir.
- **Ce qu'il faudrait.**
  - **Base.** Aucune, si le prix catalogue est relu dans `audit_log`. Sinon, une colonne `document_lignes.prix_catalogue`, partagée avec G3.
  - **Calcul**, par produit sur 90 jours de `ventes_nettes` (marge : uniquement les lignes à coût connu). Quatre règles :
    1. **Toujours bradé** : prix net médian inférieur au prix catalogue actuel de plus de X %, sur au moins 10 ventes.
    2. **Marge sous sa catégorie** : marge en pourcentage du produit inférieure à la moitié de la médiane de sa catégorie, avec une rotation au-dessus de la médiane.
    3. **Coût monté, prix immobile** : `cmp` actuel (ou `mouvements_stock.cmp_apres`) en hausse de plus de 5 % depuis le dernier changement de prix de vente.
    4. **Vendu sous le coût** : au moins une vente du produit sous le coût moyen sur la période (lignes à coût 0 exclues).
    - Ce sont des règles à seuil, sans modèle d'élasticité : sur ces volumes, il ne serait pas fiable.
  - **API.** `GET /reports/prix-a-revoir?location_id` (gérant, admin), avec pour chaque produit la règle déclenchée, les chiffres qui la justifient et un prix proposé (médiane pratiquée, ou coût + marge de la catégorie, arrondi au franc par `arrondiFranc`).
  - **Écran.** Une liste dans les Rapports, avec une action « Changer le prix » qui passe par les droits et l'historique de 10-C, et « Ignorer 90 jours ».
- **Historique nécessaire.** 10 ventes du produit sur la période pour les règles 1 et 2 ; une réception pour la règle 3.
- **Lots recoupés.**
  - G3 (mesure des remises) et 17-J (proposition à la réception), 10-C et 07-E (plancher), 15-G (une seule marge), 11-H (réimprimer les étiquettes changées).
  - Ce qui est nouveau : une liste **tenue dans le temps**, qui fait le lien entre ces quatre constats et une action.
- **Effort.** M. Règle 1 : il faut le prix catalogue d'origine, lu dans `audit_log` ou ajouté sur la ligne (`document_lignes.prix_catalogue`, que G3 recommande déjà).
- **Valeur.** 3 sur 5. Les points de marge perdus sont invisibles aujourd'hui. Mais l'idée dépend de 10-C et de la décision de G3 sur le prix catalogue.
- **Risque.**
  - Un vendeur qui change `prix_unitaire` au lieu de poser une remise rend la règle 1 aveugle sans `prix_catalogue` sur la ligne.
  - Le coût est montré au gérant seul.
- **Question au propriétaire.** Le patron veut-il une proposition de prix chiffrée, ou seulement la liste des produits qui posent problème, à charge pour lui de fixer le prix ?
- **Sources.** Aucune (besoin supposé).

## 6. Le résumé en phrases : ce qui a changé, et pourquoi

- **Problème.** Le patron lit « Vendu cette semaine : 3,1 M (−12 %) ». Il ne sait pas pourquoi : une boutique fermée deux jours, la rupture des cartouches, ou un gros client qui n'est pas venu ? Le rapport du soir (08-L) et l'accueil (23-E) donnent des chiffres, mais personne ne fait le lien.
- **Métier.** Tous, et surtout le patron absent avec plusieurs boutiques.
- **Ce qui existe.**
  - Les chiffres : `ChiffresService.chiffres(du, au, location)` (`ChiffresService.ts:51`), `ventes_nettes`, `soldes_clients`, `getPertes` (`ReportingService.ts:150`), sessions et écarts de caisse.
  - 08-L (`08-caisse.md:221-227`) liste des chiffres de la journée ; 23-E (`23-tableau-bord-rapports.md:161-167`) une ligne par boutique ; 23-G (étape 2) une comparaison avec la période précédente.
  - Recherche « résumé / langage / en phrases / pourquoi » : 0 occurrence avec ce sens dans le plan.
- **Ce qu'il faudrait.**
  - **Base.** Aucune migration.
  - **Calcul.** Une décomposition de l'écart entre deux périodes de même longueur. La variation du vendu est répartie par boutique, par catégorie, par produit et par client hors comptoir (la somme des écarts égale l'écart total, au franc). Les 3 plus grosses contributions, positives ou négatives, deviennent des phrases. On y ajoute des faits marquants pris dans des listes existantes : ruptures (idée 1), clients en retard (idée 3), dette échue nouvelle, écart de caisse, pertes. Ce sont des **gabarits de phrases** remplis par des requêtes. Un modèle de langage n'est pas nécessaire et ferait courir le risque d'inventer un chiffre.
  - Exemple : « Semaine du 1er au 7 déc. : vendu 3 120 000 F, 420 000 F de moins que la semaine d'avant. Surtout : cartouches HP (−260 000 F, en rupture 4 jours au Plateau) ; Lycée Moderne n'a rien commandé (−180 000 F, il commande d'habitude tous les 10 jours). En plus : Cocody +90 000 F. »
  - **API.** `GET /reports/resume?periode=semaine|mois&location_id` (gérant, admin) : la liste des phrases, chacune avec ses chiffres et un lien vers l'écran qui la prouve.
  - **Écran.** Une carte « Ce qui a changé » sur l'accueil du patron (23-E). Le même texte, copiable, sert au bouton WhatsApp de 08-L.
- **Historique nécessaire.** Deux périodes complètes. Avant, la carte n'apparaît pas.
- **Lots recoupés.**
  - 08-L (rapport du soir), 23-E (accueil), 23-G étape 2 (comparaison), 23-C (une définition par chiffre).
  - Ce qui est nouveau : l'**explication** de l'écart, produit par produit, client par client, et sa forme rédigée.
- **Effort.** M (décomposition, gabarits, tests « somme des contributions = écart »).
- **Valeur.** 4 sur 5. Le patron du marché visé lit son téléphone, pas un tableau (`faits/concurrents.md:170`, « en 10 secondes »). La phrase lui donne la cause, pas seulement le symptôme.
- **Risque.**
  - Le bruit : sous un seuil, en francs et en pourcentage, aucune phrase. Une semaine « normale » ne produit qu'une phrase.
  - Pour le gérant d'une seule boutique, rien d'une autre boutique (13-D1).
- **Question au propriétaire.** Un résumé chaque semaine (lundi matin) suffit-il, ou le veut-il aussi chaque soir dans le rapport 08-L ?
- **Sources.** `docs/plan/faits/concurrents.md:170` (attente « en 10 secondes », hypothèse métier, non vérifiée sur le terrain).

## 7. Recoupements dans le temps : les gestes sensibles de chaque personne

- **Problème.** Une annulation isolée est normale. Mais l'annulation d'une vente en espèces juste après le départ du client, deux fois par semaine, toujours par la même caissière et souvent en fin de journée, est un schéma. D'autres schémas existent :
  - une vendeuse dont les ventes au Client comptoir portent trois fois plus de remises que les autres ;
  - un mode de paiement changé d'« espèces » en « Wave » le lendemain, toujours sur la même session ;
  - de petits manquants de caisse (2 000, 3 000) chaque fois que le même caissier ferme.
  26-D enverra une alerte par geste ; le patron en recevra 40 par mois, et ne verra pas le schéma.
- **Métier.** Tous dès 2 employés, surtout quand le patron est absent.
- **Ce qui existe.** Tout est déjà écrit, avec l'auteur :
  - `audit_log` (`user_id`, `action`, `table_name`, `montant`, `motif`, `magasin_id`, `created_at`, l. 1367 ; en ajout seul depuis 119) et ses catégories `CATEGORIES_JOURNAL` (`backend/src/routes/audit.ts`, `AuditService.ts`) : argent, annulation, suppression, prix, stock, droits ;
  - `mouvements_caisse.reverses_mouvement_id` et `categorie = 'correction'` (08-K, `PaiementService.changerMode`, `PaiementService.ts:830`) ;
  - `paiements.deleted_at` et `cree_par` ;
  - `sessions_caisse.ecart`, `ouverte_par_user_id`, `cloturee_par_user_id` ;
  - `factures.cree_par` et les remises de ligne ;
  - `mouvements_stock.utilisateur_id` et `motif_code` (pertes, `getPertes` « par personne »).
  - Ce qui recoupe : 26-D (`26-journal-notifications.md:139-150`) alerte **geste par geste**, 26-C2 permet de chercher, 15-D donne les pertes par personne.
  - `CaisseAudit.tsx` et `v_caisse_audit` ne repèrent que l'argent sans mouvement de caisse, rien par personne. 08-F prévoit de supprimer cette page.
  - Recherche « par caissier / schéma / répété / taux d'annulation » : rien dans le plan au-delà du « tiroir par caissier » (08-I).
- **Ce qu'il faudrait.**
  - **Base.** Aucune migration ; au besoin, un calcul de nuit.
  - **Calcul.** Sur 30 et 90 jours, par personne et par boutique, des **taux** rapportés à son activité :
    - annulations ;
    - suppressions de paiement ;
    - changements de mode ;
    - remises par vente ;
    - part des ventes au Client comptoir ;
    - écarts de caisse cumulés à ses clôtures ;
    - pertes saisies.
    - Chaque taux est comparé à la médiane des collègues de la boutique et à la propre moyenne de la personne sur les mois précédents. Une ligne n'est signalée qu'au-delà de deux fois la médiane, **et** au-dessus d'un plancher en nombre absolu (5 gestes au moins). Ce sont des règles et des médianes.
  - **API.** `GET /reports/gestes-sensibles?du&au&location_id` (admin seul ; le gérant selon la question 1 de la fiche 26).
  - **Écran.** Un tableau personne × geste, où les cases au-dessus du seuil sont marquées. Chaque case mène à la page Journal (26-C2) filtrée sur la personne et la catégorie. Le libellé reste neutre : « à regarder », jamais « suspect ».
- **Historique nécessaire.** 30 jours et au moins 2 personnes dans la boutique. Avec une seule personne, la comparaison se fait seulement à son propre passé, à partir de 60 jours.
- **Lots recoupés.**
  - 26-D (alerte par geste), 26-C2 (journal lisible), 08-I (responsable du tiroir : sans lui, un écart n'appartient à personne), 08-K, 15-D, G3.
  - Ce qui est nouveau : **la fréquence et la comparaison**, pas l'événement.
  - Ce n'est pas le « classement des vendeuses » (`20-employes-paie.md:101-106`, plus tard), qui porte sur les ventes.
- **Effort.** M.
- **Valeur.** 4 sur 5. Le vol interne et l'arrangement de caisse sont la crainte supposée du patron absent. Les données existent et ne sont pas exploitées.
- **Risque.**
  - **Humain et juridique** : un taux élevé n'est pas une preuve (horaires du soir, rôle différent).
  - La question 17 (un manquant de caisse reste un constat) s'applique : aucune retenue, aucune sanction automatique.
  - Accès strictement réservé.
  - Les 58 traces encore écrites « après coup » (`noter`, 26-A2 reste ouvert) peuvent manquer.
- **Question au propriétaire.** Le gérant voit-il ce tableau pour sa boutique, ou l'admin seul ? Si le propriétaire ne tranche pas, le tableau attend 08-I, pour que chaque écart de caisse soit attribué à une personne.
- **Sources.** Aucune (crainte supposée).

## 8. Surstock et jours de couverture : l'argent immobilisé dans ce qui se vend trop lentement

- **Problème.** 15-H montrera les produits qui ne se vendent plus. Mais le pire est souvent ailleurs : 60 cartons d'un produit qui se vend à 3 par mois, soit 20 mois de stock, pas « dormant » puisqu'il se vend. Le gérant en recommande pourtant, parce qu'il « part bien ». Et personne ne voit, au moment de passer la commande, que le produit a déjà 8 mois de stock.
- **Métier.** Grossiste et alimentaire de gros (gros volumes), informatique (produits chers qui se démodent).
- **Ce qui existe.**
  - `stock_par_location (quantite, valeur_stock, cmp)`, `valeur_stock_au_cout()` (125), et `ventes_nettes` pour la vitesse.
  - 15-H (`15-valorisation-cmp.md:180-186`) : jours **sans vente**.
  - 16-F (`16-commandes-fournisseur.md:138-144`) : une cible égale aux ventes par jour × (délai + couverture), et « Jours restants » dans Réapprovisionnement. Elle sert à **proposer** une quantité, jamais à signaler un excès.
  - Recherche « surstock / couverture / budget d'achat » : seule la question 34 (« couverture de 30 jours par défaut ? ») et 16-F, tous deux pour **commander**, jamais pour **arrêter** de commander.
- **Ce qu'il faudrait.**
  - **Base.** Aucune migration ; le seuil se règle dans `company_settings` (une colonne).
  - **Calcul**, par produit et par boutique :
    - les jours de couverture = stock vendable ÷ ventes par jour sur 90 jours (hors jours de rupture si l'idée 1 existe) ;
    - le surstock = quantité au-delà de N jours de couverture (réglage, 120 proposé), et sa valeur au CMP.
    - Ce sont des moyennes simples.
  - **API.** `GET /produits/surstock?location_id&jours=` (gérant, admin) et un champ `jours_couverture` dans la ligne de commande fournisseur.
  - **Écran.**
    - Un onglet « Surstock » à côté de « Le stock qui dort » (15-H) : produit, stock, vendu par mois, mois de stock, valeur au-delà de 4 mois, triés par valeur.
    - Dans la commande fournisseur en brouillon, un avertissement par ligne : « Déjà 8 mois de stock à ce rythme (valeur 1,2 M) ». C'est un avertissement, jamais un refus.
    - Une ligne « Argent immobilisé au-delà de 4 mois de ventes : 4,8 M » pour l'accueil du patron (23-E).
- **Historique nécessaire.** 90 jours de ventes du produit. Un produit plus récent affiche « Trop récent ».
- **Lots recoupés.**
  - 15-H (dormant), 16-F (quantité proposée), 16-C (déjà commandé), 15-A (valeur unique), 13-I (stock ailleurs).
  - Ce qui est nouveau : le surstock d'un produit **qui se vend**, et le garde-fou **à la commande**.
- **Effort.** S (onglet et requête), S (avertissement dans la commande).
- **Valeur.** 4 sur 5 pour le grossiste et l'informatique : c'est de l'argent qui manque en trésorerie et que personne ne voit.
- **Risque.**
  - Saisonnalité : une couverture de 6 mois en juin pour la rentrée de septembre est voulue. C'est un avertissement modifiable, jamais un blocage.
  - Une vente exceptionnelle à une entreprise peut gonfler la vitesse : utiliser la médiane mensuelle plutôt que la moyenne.
- **Question au propriétaire.** À partir de combien de mois de ventes un stock est-il « trop » chez les premiers clients ?
- **Sources.** Aucune (besoin supposé).

## 9. Les 20 % qui font 80 % : classer les produits pour savoir où regarder

- **Problème.** Le gérant a 1 200 références et peu de temps. Il compte tout le stock une fois par an, ou jamais. Il surveille tout autant les vis que les ordinateurs portables. Une cinquantaine de produits font l'essentiel de la marge. Ce sont eux qu'il faudrait compter chaque mois, ne jamais laisser en rupture et suivre au prix près, mais rien ne les désigne.
- **Métier.** Tous, au-delà de quelques centaines de références.
- **Ce qui existe.**
  - `ventes_nettes` (montant, coût) et `ReportingService.getProductPerformance` (`ReportingService.ts:412`), qui donne un classement des meilleurs, sans classes.
  - L'inventaire tournant par catégorie existe (fiche 12) ; la « fréquence automatique » de comptage est classée plus tard (`12-inventaire-physique.md:99`).
  - Recherche « ABC / 80 % / 20/80 / Pareto » (sans tenir compte de la casse, les seules occurrences de « abc » sont des données de test : `08-caisse.md:54`, `11-etiquettes.md:72`) : 0 occurrence avec ce sens dans le plan.
- **Ce qu'il faudrait.**
  - **Base.** Aucune migration ; le classement se calcule à la volée, ou chaque mois.
  - **Calcul.** Le classement sur 12 mois par marge (ou par chiffre d'affaires pour qui ne voit pas les coûts) :
    - A = les produits qui font 80 % du cumul ;
    - B = les 15 % suivants ;
    - C = le reste.
    - Le calcul est refait chaque mois ; c'est un tri et une somme cumulée.
  - **API.** Un champ `classe_abc` dans `GET /produits` (gérant, admin) et un filtre.
  - **Écran.** Une pastille A, B ou C dans l'Inventaire. Un filtre « Classe A » dans la création d'inventaire (une feuille de comptage des A en un geste). Le réapprovisionnement et les ruptures (idée 1) sont triés A d'abord.
  - **Usage proposé, pas imposé** : compter les A chaque mois, les B chaque trimestre.
- **Historique nécessaire.** 3 mois. Avant, aucune pastille.
- **Lots recoupés.**
  - Fiche 12 (inventaire tournant), 16-F (ordre des propositions), 15-F (page par produit).
  - La « fréquence automatique » plus tard : ici, on ne **planifie** rien, on classe.
- **Effort.** S.
- **Valeur.** 3 sur 5. Le gain est surtout pour l'inventaire et l'attention du gérant ; c'est une aide, pas une fonction visible au client.
- **Risque.**
  - Un produit nouveau est classé C par défaut. Il porte la mention « nouveau » pendant ses 3 premiers mois.
  - La classe par marge révèle les coûts : elle est montrée au gérant seul, et les autres voient une classe par quantité.
- **Question au propriétaire.** Classer par marge (ce qui rapporte) ou par chiffre d'affaires (ce qui se vend) ?
- **Sources.** Aucune (pratique de gestion de stock courante, non vérifiée chez la cible).

---

## Tableau de synthèse

| # | Idée | Données principales | Calcul | Effort | Valeur | Historique minimal |
|---|---|---|---|---|---|---|
| 1 | Ruptures passées chiffrées | `mouvements_stock`, `stock_par_location`, `sessions_caisse` | intervalles + moyenne | M | 4 | 30 jours |
| 2 | Souvent pris avec | `ventes_nettes` (facture × produit) | comptages, confiance, lift | S–M | 3 | ~300 factures multi-lignes |
| 3 | Rythme de chaque client | `ventes_nettes` (tiers, jour, produit) | médiane d'intervalle | S | 4 (gros) / 2 | 4 achats |
| 4 | Délai réel de paiement | `paiements`, `factures` | moyenne pondérée, médiane | S–M | 4 (crédit) | 3 factures soldées |
| 5 | Prix à revoir | `document_lignes`, `ventes_nettes`, `cmp_apres`, `audit_log` | 4 règles à seuil | M | 3 | 10 ventes |
| 6 | Résumé en phrases | `ChiffresService`, `ventes_nettes`, listes 1, 3 | décomposition + gabarits | M | 4 | 2 périodes |
| 7 | Gestes sensibles par personne | `audit_log`, `mouvements_caisse`, `sessions_caisse`, `paiements` | taux vs médiane | M | 4 | 30 jours, 2 personnes |
| 8 | Surstock et couverture | `stock_par_location`, `ventes_nettes` | stock ÷ vitesse | S | 4 (gros) | 90 jours |
| 9 | Classes A/B/C | `ventes_nettes` | tri + cumul | S | 3 | 3 mois |

**Top 2 :** n° 8 (surstock, S, de l'argent visible tout de suite, avec le garde-fou à la commande) et n° 7 (gestes sensibles : les données existent, et c'est la crainte du patron absent). Ordre de lecture proposé : d'abord 8 et 3 (S, sans migration, sur des lots déjà prévus : 15-H, 19-D), puis 1 (qui rend 16-F juste), puis 6, qui assemble les autres. Comme dans le cadrage, aucune ne passe avant les erreurs d'argent ou de stock.

**Écartées** (déjà couvertes) :
- **Stock dormant** : 15-H.
- **Quoi commander et combien, « jours restants »** : 16-F, 16-C, 16-D.
- **Prévision de rupture** : 16-F (« Jours restants », tri par urgence). Les ruptures du jour : 23-F, 26-D.
- **Clients qui ne reviennent plus, seuil fixe** : 19-D. Le n° 3 va plus loin.
- **Heures et jours de pointe** : 23-G étape 2 (« par heure ») et « Plus tard » (`23-tableau-bord-rapports.md:103`).
- **Alerte par geste anormal, vente sous le coût, grosse remise** : 26-D, 03-E, 07-E. Le n° 7 va plus loin.
- **Remises par vendeur** : G3.
- **Prix proposé après une hausse de coût** : 17-J. Le n° 5 va plus loin.
- **Prévision du chiffre d'affaires du mois** : elle existe (`ReportingService.getRevenueForecast`, `ReportingService.ts:684`, moyenne mobile sur 3 mois), et 23-D prévoit de retirer `/reports/forecast`. Elle n'est pas reproposée.
- **Score de risque client** : « Plus tard » (`06-relances-credit.md:99`). Le n° 4 n'en donne que le fait.
- **Classement des vendeuses** : « Plus tard » (`20-employes-paie.md:101-106`).
- **Rééquilibrage entre boutiques** : `features-gap.md` (écartées), 13-I, 14-E.
- **Saisie inhabituelle (coût ou quantité hors norme à la réception)** : 17-J (coût qui bouge de plus de 5 %) et 17-E (écarts). Un contrôle avant validation par rapport à l'historique serait une petite extension de 17-J, pas une idée à part.
