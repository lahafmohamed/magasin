# Alimentaire, demi-gros et gros : idées nouvelles (vague 2, 11/12/2026)

Angle : un grossiste ou demi-grossiste de produits alimentaires à Abidjan (riz, huile, sucre, boissons, conserves). Il vend des sacs, des cartons et des casiers à des revendeurs de quartier, souvent à crédit, et livre parfois. Personne n'utilise encore l'ERP : chaque besoin est **supposé** tant que le propriétaire ne l'a pas confirmé avec un premier client.

**Sources lues** : le BRIEF ; `mp-nuit-integration/docs/idees/2026-12-11-propositions.md` (12 idées de la nuit et ses tableaux « déjà proposé » et « écartées ») ; `propositions/features-gap.md` et `features-marche.md` ; `02-FEUILLE-DE-ROUTE.md` ; les fiches 02, 06, 10, 11, 15, 16, 17, 19, 25 et 30 ; le code (`backend/src`, `frontend/src`, `ci-baseline.sql`). Chaque idée a été cherchée par synonymes, dans le plan comme dans le code.

**Ce que l'angle demandait et qui est déjà couvert** (voir « Écartées » en fin de fichier) : unités sac, carton et pièce ; prix par quantité ; vente au poids ; péremption ; revendeurs à crédit ; une facture pour plusieurs livraisons ; marchandise confiée ; enlèvement au magasin. Les idées ci-dessous ne portent que sur ce qui reste.

---

## 1. Prix plafonnés par l'État : vendre sous le plafond, et le prouver

- **Problème.** L'État plafonne le prix de plusieurs produits de grande consommation : riz, sucre, huile, tomate concentrée, lait, pâtes. Un plafond se fixe par produit et **par conditionnement**, et l'arrêté change de temps en temps : sucre fin 2024, nouveaux plafonds annoncés fin 2025 (extraits de recherche, voir les sources). À Grand-Bassam, en avril 2024, trois **demi-grossistes** ont été épinglés : ils vendaient le sac de 50 kg de sucre roux entre 36 500 et 37 000 FCFA, pour un plafond de 35 385 FCFA (saisies et convocations). Aujourd'hui, le gérant retient les plafonds de tête. Rien ne l'empêche, ni lui ni un vendeur qui arrondit, de facturer au-dessus. Quand le plafond baisse, rien ne lui dit non plus quel stock il a payé plus cher que ce qu'il pourra en tirer.
- **Métier.** Alimentaire (boutique, demi-gros, gros). Sans objet ailleurs.
- **Ce qui existe.**
  - `produits` n'a qu'un `prix_vente`, sans plancher ni plafond (`ci-baseline.sql:3490-3514`).
  - Le prix de la ligne est libre : `prix_unitaire` doit seulement être positif (`factureLigneSchema`, `backend/src/validation/schemas.ts:308` ; `devisLigneSchema`, `:566`).
  - L'écran avertit seulement d'une vente sous le coût (`frontend/src/pages/Inventaire.tsx:1879-1882` ; `isBelowCost` dans `NouveauDevis.tsx:49`).
  - Le plan prévoit le **plancher** (10-C) mais aucun plafond. Recherche « prix plafond / vie chère / réglementé / homologué » dans le plan et dans le code : 0 occurrence pour des prix (les résultats portent sur le plafond de crédit ou sur l'homologation PI-SPI).
- **Ce qu'il faudrait.**
  - **Base.** Une table `prix_reglementes` : produit, conditionnement (une fois 10-H fait), prix maximum, date de début et de fin, référence de l'arrêté. Tout est tracé au journal (26-A2).
  - **API.** Le serveur refuse ou avertit (au choix du propriétaire) une ligne de vente au-dessus du plafond en vigueur ce jour, avec le code 422 `PRIX_AU_DESSUS_DU_PLAFOND`.
  - **API.** Un nouveau plafond plus bas affiche un aperçu : le stock concerné et sa valeur au coût (`valeur_stock_au_cout()`), ainsi que la marge par unité au nouveau plafond, négative le cas échéant.
  - **Écran.** Un onglet « Prix réglementés » (gérant, admin) et un badge « Plafonné » sur la fiche produit et au comptoir.
  - **Écran.** Une affiche A4 « Prix plafonnés » à imprimer, sur le modèle de l'étiquette de rayon de 11-G. Depuis juillet 2026, l'affichage des prix plafonnés est obligatoire.
- **Lots recoupés.** 10-C (plancher) : même endroit du code, mais dans l'autre sens. 10-H (le plafond se fixe par conditionnement). 11-G (étiquette de rayon). 26-A2 (journal). **Ce qui est nouveau** : une borne haute datée et d'origine externe, et l'alerte sur le stock acheté au-dessus du nouveau plafond.
- **Effort.** M. Il dépend de 10-H pour le plafond « par sac ». Sans 10-H, le plafond se pose sur le produit.
- **Valeur.** 5. C'est un risque d'amende et de saisie, et il se joue sur les trois produits qui font le chiffre d'un demi-grossiste.
- **Risque.**
  - Un blocage strict empêcherait de vendre un produit de qualité ou d'origine différente, que l'arrêté ne vise pas. Il faut donc pouvoir rattacher le plafond au bon produit.
  - Les montants viennent d'arrêtés dont le texte n'a pas été trouvé en ligne. C'est au commerçant de les saisir, jamais à l'éditeur de les fournir.
- **Question au propriétaire.** Au-dessus du plafond, l'ERP doit-il refuser la vente, ou seulement avertir et tracer ?
- **Sources.**
  - Arrêté interministériel du 16/11/2022 : produits concernés, prix « de même origine, de même qualité et de même conditionnement », sanctions selon l'ordonnance 2013-662. https://www.koaci.com/article/2022/11/17/cote-divoire/economie/cote-divoire-plafonnement-des-prix-le-riz-le-sucre-la-tomate-concentree-le-lait-les-pates-alimentaires-lhuile-de-palme-raffinee-et-la-viande-de-boeuf-concernes_164765.html (page ouverte). L'article ne dit pas si le plafond diffère entre gros et détail.
  - Demi-grossistes de Grand-Bassam, 05/04/2024. https://www.koaci.com/article/2024/04/08/cote-divoire/societe/cote-divoire-bassam-trois-demi-grossistes-pratiquant-des-prix-du-sucre-au-dessus-de-ceux-fixes-par-letat-epingles_177072.html (page ouverte)
  - Affichage obligatoire, 31/07/2026 : riz, sucre, huile, tomate, pâtes et pain ; numéro vert 1343. https://connectionivoirienne.net/2026/07/31/lutte-contre-la-vie-chere-le-gouvernement-lance-laffichage-obligatoire-des-prix-plafonnes-des-produits-de-grande-consommation/ (page ouverte). L'article cite « supermarchés, supérettes et boutiques » et ne nomme pas les grossistes.
  - Sucre blanc plafonné à 815 F le kilo (arrêté du 26/12/2024) : **extrait de recherche, page non ouverte**. Nouveaux plafonds annoncés fin 2025 : https://www.koaci.com/article/2026/01/02/cote-divoire/societe/cote-divoire-face-aux-effets-de-linflation-le-gouvernement-instaure-un-plafonnement-des-prix-sur-des-produits-tels-que-le-riz-lhuile-la-viande-et-le-lait_193322.html (extrait, page non ouverte).

## 2. Compte d'emballages consignés par revendeur (casiers, bouteilles, bonbonnes)

- **Problème.** Le dépôt de boissons livre 30 casiers à un maquis et en reprend 22 vides. Le maquis lui doit donc 8 casiers. Ce n'est pas de l'argent tant qu'on ne les facture pas. Le dépôt doit lui-même des casiers à la brasserie. Aujourd'hui, ces soldes de casiers sont notés sur un cahier. Le soir, personne ne sait combien de vides sont dans la cour, ni combien sont « dehors » chez les clients. Pratique **supposée** : aucune source trouvée sur la consigne en Côte d'Ivoire.
- **Métier.** Dépôt de boissons, alimentaire qui vend du gaz en bonbonne ; grossiste.
- **Ce qui existe.**
  - Rien dans le code. « consigne » n'y apparaît que dans des commentaires d'interface, au sens d'« instruction » (par exemple `frontend/src/pages/NouvelleFacture.tsx:660`). Pas de type de mouvement d'emballage : `mouvements_stock_type_mouvement_check` (`ci-baseline.sql:3078`).
  - `propositions/features-gap.md:5` et `:206` rangent les consignes parmi les sujets tranchés par la fiche 30, sans les développer.
  - Le plan en a une ligne : « Consignes (bouteilles, gaz) | Plus tard | Article « casier consigné » vendu puis repris ; **avant** le premier client s'il vend des boissons » (`fiches/30-ce-qui-manque.md:100`, question 4 à `:168`).
- **Ce qu'il faudrait (ce qui va plus loin que la ligne de la fiche 30).**
  - La fiche 30 traite la consigne comme une vente suivie d'un retour en argent. La pratique supposée est plutôt un **solde en quantités** : un casier plein contre un casier vide, sans argent tant que le solde reste dans la tolérance.
  - **Base.** Une table `emballages` (casier 24, bouteille 65 cl, bonbonne 12,5 kg ; valeur de consigne) et un lien produit → emballage (« bière 65 cl » → 1 bouteille, et 1 casier pour 24). Une table `mouvements_emballage` : contact, emballage, quantité sortie ou rentrée, pièce d'origine (bon, facture, réception). Elle tient le solde par contact et par emballage, et le stock de vides par emplacement.
  - **API.** La vente ou le bon sort les emballages pleins avec le produit. Le retour de vides se saisit sur la même pièce, ou seul. Facturer un solde d'emballages non rendu se fait sur demande, en une facture « Consigne » au prix de consigne, jamais d'office.
  - **Écran.** Une tuile « Emballages » sur la fiche du contact (« Doit 8 casiers, 14 bouteilles »). Un champ « Vides rendus » au bon et au comptoir. Une page « Emballages dehors » triée par contact. Le même compte côté fournisseur : les vides rendus à la brasserie et le solde qu'elle réclame.
- **Lots recoupés.** Fiche 30 (ligne `:100`, plus tard, question 4) ; 10-H (casier = conditionnement) ; 02 (bons) ; 04-A (le solde d'emballages ne doit jamais entrer dans `soldes_clients` tant qu'il n'est pas facturé).
- **Effort.** L.
- **Valeur.** 4 si le premier client vend des boissons ou du gaz, sinon 1. Sans cette fonction, un dépôt de boissons garde son cahier à côté de l'ERP.
- **Risque.**
  - Mélanger les emballages et l'argent : il faudrait garder deux soldes séparés, jamais additionnés.
  - Le stock de vides ne doit pas entrer dans la valeur du stock vendable (`stock_vendable`, migration 140).
- **Question au propriétaire.** Chez le premier client boissons ou gaz, la consigne se règle-t-elle en casiers (échange) ou en argent ?
- **Sources.** Aucune sur les pratiques de consigne. Distribution Solibra par grossistes et maquis : https://www.financialafrik.com/liste-des-societes/solibra/ (extrait de recherche, page non ouverte). **Non vérifié.**

## 3. Vente en tournée depuis un camion chargé

- **Problème.** Le matin, le camion part avec 40 sacs de riz et 60 cartons d'huile. Le livreur sert les boutiques de quartier : certaines ont commandé la veille, d'autres achètent sur place. Il encaisse en espèces ou en Wave, prend des commandes et rapporte le reste le soir. Aujourd'hui, il faudrait un bon par client, saisi au retour, sans savoir ce qui était dans le camion. L'écart « chargé − vendu − revenu », sacs comme argent, ne se voit nulle part. Pratique **supposée**.
- **Métier.** Grossiste et demi-gros alimentaire, dépôt de boissons.
- **Ce qui existe.**
  - Les transferts en deux temps, avec le manquant en perte « manquant_transfert » (13-E/1, migration 129).
  - Une boutique créée a sa caisse (`trg_sync_magasin_caisse`, migration 115) et son Défectueux (migration 140).
  - L'ancien module camions/gasoil a été **retiré exprès** (CLAUDE.md, « Batch/lot, Serial, Camions/gasoil — fully removed »).
  - Le plan ne fait que nommer « Tournées et livreurs ; frais de livraison facturés » (`fiches/02-bons-livraison.md:95`) et « Tournées de livraison » (`fiches/19-contacts-crm.md:88`), comme « plus tard » sans lot. L'idée n° 12 de la nuit (stand temporaire) monte un site fixe pour plusieurs jours. Ici, c'est un site mobile, sur une journée.
- **Ce qu'il faudrait (nouveau par rapport aux lignes « plus tard »).**
  - **Base.** Un emplacement de type `vehicule`, qui n'est ni une boutique ni un dépôt : pas de caisse créée d'office. Une pièce `tournee` : véhicule, livreur, date, chargement (transfert dépôt → véhicule), clients prévus. Le **poids total chargé** se calcule si le produit porte un poids, une donnée qui viendra avec 10-H et 10-I.
  - **API.** Les ventes se font depuis l'emplacement du véhicule. L'argent entre dans une session de caisse de la tournée, ouverte au départ et clôturée au retour, pour respecter la règle « tout l'argent passe par la caisse ». Au retour, la clôture enchaîne le transfert du reste vers le dépôt, le manquant en perte, et l'argent compté contre l'attendu (08-B, 08-C).
  - **Écran.** « Préparer la tournée » (chargement, commandes de la veille déjà affectées). « Vendre » sur téléphone pour le livreur (rôle nouveau, quantités et prix seulement). « Bilan de tournée » : chargé, vendu, revenu, manquant, encaissé par mode, crédit accordé.
- **Lots recoupés.** 13-E (transferts), 08-B et 08-C (fonds, clôture), 02-G (livrer depuis le dépôt), 29-G (vente hors ligne, plus tard : souvent pas de réseau en tournée), 24-H (rôles), 06-A (crédit accordé au revendeur sur place).
- **Effort.** L.
- **Valeur.** 3. C'est très utile au grossiste qui livre, inutile au demi-grossiste qui ne fait que de l'enlèvement.
- **Risque.**
  - Cela ramène un domaine retiré exprès.
  - Le livreur seul avec l'argent et la marchandise, souvent sans réseau.
  - Une session de caisse « mobile » change la règle « une caisse par boutique » (migration 115).
- **Question au propriétaire.** Le premier grossiste vend-il depuis un camion (vente sur place), ou livre-t-il seulement des commandes déjà facturées ?
- **Sources.** Aucune. **Non vérifié.**

## 4. Reconditionner le vrac : du sac de 50 kg aux sachets de 1 kg

- **Problème.** Le demi-grossiste ouvre un sac de sucre de 50 kg et le met en 48 sachets de 1 kg, plus 2 kg perdus ou en vrac. Il remplit aussi des bouteilles de 1 litre à partir d'un fût d'huile. Le sachet est un **autre article**, avec son propre code, son prix et sa clientèle. Il ne s'agit pas d'un « carton de 12 » où chaque pièce reste la même. Aujourd'hui, il faudrait sortir le sac par une perte, puis rentrer 48 sachets par un ajustement. Le coût du sachet serait alors faux (0 ou au hasard), la marge aussi, et le sac apparaîtrait comme une perte dans « Pertes et écarts ».
- **Métier.** Alimentaire demi-gros et boutique.
- **Ce qui existe.**
  - 10-H prévoit le conditionnement d'un **même** produit, compté dans sa plus petite unité, « **aucune décomposition** » (`fiches/10-produits-prix.md:205-215`).
  - La fiche 11 cite les « codes pour le vrac reconditionné (sachets de riz) » (`fiches/11-etiquettes.md:19`), mais seulement pour l'étiquette.
  - Aucun type de mouvement « transformation » (`ci-baseline.sql:3078`). Manufacturing/BOM est marqué absent (CLAUDE.md).
  - L'article composé (panier garni, PC monté : plusieurs articles pour un seul) est classé « plus tard, après 10-H » (`fiches/30-ce-qui-manque.md`). Ici, c'est l'inverse : un article pour plusieurs.
- **Ce qu'il faudrait.**
  - **Base.** Une pièce `reconditionnements` : article source et quantité, article produit et quantité, consommables (sachets, étiquettes) en option, emplacement, auteur. Un type de mouvement `transformation`, en sortie et en entrée.
  - **API.** Une seule transaction : le stock bouge d'abord, puis les mouvements sont écrits (règle 15-C). La valeur sortie (CMP du sac, plus les sachets) passe à l'entrée. Le coût du sachet vaut cette valeur divisée par la quantité réellement obtenue. L'écart de rendement (48 au lieu de 50) se voit à part, sans perte de valeur.
  - **API.** Une recette mémorisée (« 1 sac → 50 sachets ») préremplit la saisie.
  - **Écran.** Produits → « Reconditionner » : source, produit, quantité obtenue, aperçu du coût par sachet. Un historique par article.
- **Lots recoupés.** 10-H (à ne pas confondre : un conditionnement reste le même article), 10-I (le vrac au poids), codes internes EAN-13 déjà livrés (`NumberingService.nextInternalBarcode`, migration 110), 15-C (valeur des mouvements), 15-D (pertes). **Ce qui est nouveau** : un article qui devient un autre, avec le coût transféré.
- **Effort.** M.
- **Valeur.** 4. C'est le geste quotidien de l'épicier demi-gros, sans quoi la marge des sachets, souvent la meilleure, est fausse.
- **Risque.**
  - Cela touche le cœur du stock et du CMP, et doit suivre exactement la règle 15-C.
  - Il ne faut pas que cela devienne une gestion de production.
- **Question au propriétaire.** Les premiers clients alimentaires reconditionnent-ils eux-mêmes (sucre, riz, huile en sachets ou en bouteilles) ?
- **Sources.** Aucune. **Non vérifié.**

## 5. Freinte du vrac : la perte normale n'est pas un vol

- **Problème.** Un sac de riz de 50 kg vendu au kilo donne rarement 50 kg : tare de la balance, grains tombés, poussière. Avec la vente au poids (10-I), chaque inventaire du vrac montrera un manquant. Le patron ne saura plus séparer ce qui est normal (1 à 2 %, chiffre **non vérifié**) d'un vol. « Pertes et écarts » classera tout en « inventaire » ou en « erreur ».
- **Métier.** Alimentaire (vrac au poids), demi-gros.
- **Ce qui existe.**
  - La liste fermée des motifs : casse, vol, périmé, erreur, consommation, don, trouvé, inventaire, manquant au transfert (`ci-baseline.sql:3077`, migration 127). Pas de « freinte ».
  - La démarque se définit une seule fois (`DEMARQUE_SQL`, `backend/src/services/ReportingService.ts`, lot 15-D).
  - L'inventaire valorise l'écart (12-F).
  - Recherche « freinte / perte normale » : 0 occurrence dans le plan comme dans le code. Le seul résultat pour « tolérance » est celui des achats (`fiches/25-parametres-profils.md:88`).
- **Ce qu'il faudrait.**
  - **Base.** Un motif `freinte` (migration du CHECK) et `produits.freinte_toleree_pct`, vide par défaut.
  - **API.** À la validation d'un inventaire, pour un produit vendu au poids, la partie du manquant comprise dans la tolérance (calculée sur la quantité vendue depuis le dernier inventaire) est classée « freinte ». Le surplus reste un manquant « inventaire ».
  - **Écran.** Dans « Pertes et écarts », une ligne « Freinte (normale) » séparée des manquants. Dans l'aperçu d'inventaire (12-B) : « 0,8 kg de freinte attendue, 3,2 kg au-delà ».
- **Lots recoupés.** 10-I (dépend de lui), 12-B et 12-F (aperçu et valeur), 15-D (démarque), 12-D/1 (motifs). **Ce qui est nouveau** : une perte attendue, chiffrée d'avance.
- **Effort.** S, après 10-I.
- **Valeur.** 3. Sans cette séparation, le rapport des pertes du vrac crie au vol chaque mois, et le patron cesse de le lire.
- **Risque.** Une tolérance trop large cache le vol. Elle doit rester visible et tracée au journal.
- **Question au propriétaire.** La freinte doit-elle être fixée par le gérant pour chaque produit, ou faut-il seulement l'afficher sans la tolérer ?
- **Sources.** Aucune pour le taux. **Non vérifié.**

## 6. Temps forts : Ramadan, Tabaski, fin d'année, rentrée

- **Problème.** Le demi-grossiste fait le gros de ses ventes de sucre, d'huile, de lait et de boissons avant et pendant le Ramadan, puis avant la Tabaski et les fêtes de fin d'année. Le Ramadan avance d'environ 11 jours chaque année. Comparer « mars 2026 » à « mars 2025 » compare donc un mois de jeûne à un mois normal. Le patron veut savoir combien de sacs il a vendus pendant le **dernier Ramadan**, pour commander à temps (délai fournisseur) avant le prochain. Les autorités communiquent d'ailleurs sur les stocks de sucre « à l'approche du Ramadan », preuve que la demande y bondit.
- **Métier.** Alimentaire surtout ; habillement (fêtes) et papeterie (rentrée) en bénéficieraient aussi.
- **Ce qui existe.**
  - `getYoYComparison` compare des mois civils, N contre N-1 (`backend/src/services/ReportingService.ts:630-680`).
  - `getRevenueForecast` fait une moyenne mobile sur 3 mois complets, sans saison (`:684`).
  - Le réapprovisionnement complète à 2 fois le minimum, sans regarder les ventes (`backend/src/services/ProduitService.ts:1351-1354`).
  - 16-F prévoit « Vendu 30 j » et cite le risque « ventes saisonnières » (`fiches/16-commandes-fournisseur.md:144`). « Prévision saisonnière » y est classée plus tard (`:90`).
- **Ce qu'il faudrait (nouveau par rapport à la ligne « plus tard »).**
  - **Base.** Une table `temps_forts` (nom, début, fin) que le gérant remplit année par année. Le préremplissage des dates du Ramadan et de la Tabaski est à trancher.
  - **API.** `GET /reports/temps-forts/:id` : quantités vendues par produit (`ventes_nettes`) pendant ce temps fort et pendant le précédent du même nom, plus les 30 jours d'avant. Le réapprovisionnement propose, N jours avant le prochain temps fort, « vendu au dernier Ramadan − stock − en commande ».
  - **Écran.** Un onglet des Rapports « Temps forts » et un bandeau dans Réapprovisionnement : « Ramadan dans 45 jours : 12 produits sous les ventes du dernier Ramadan ».
- **Lots recoupés.** 16-F (vitesse de vente), 16-C (en commande), 23-G1 (rapports de ventes), `ventes_nettes` (05-D). **Ce qui est nouveau** : une période nommée et mobile au lieu du mois civil.
- **Effort.** M.
- **Valeur.** 4. Une rupture de sucre pendant le Ramadan perd la meilleure semaine de l'année. Un sur-stock immobilise l'argent du grossiste.
- **Risque.**
  - Inutile la première année, sans historique : il faudrait pouvoir saisir à la main « l'an dernier : 300 sacs ».
  - Les dates religieuses varient d'un jour selon l'observation de la lune.
- **Question au propriétaire.** Les dates des temps forts sont-elles saisies par le commerçant, ou fournies d'office par l'éditeur ?
- **Sources.**
  - Stocks de sucre et Ramadan 2026 : https://fr.allafrica.com/stories/202602200238.html (extrait de recherche, page non ouverte).
  - CNLVC avant le Carême et le Ramadan 2026 : https://www.koaci.com/article/2026/02/11/cote-divoire/societe/cote-divoire-produits-de-grande-consommation-le-cnlvc-rassure-sur-leur-disponibilite-et-leur-accessibilite-a-lapproche-du-careme-et-du-ramadan_194254.html (extrait, page non ouverte).
  - Le décalage d'environ 11 jours par an vient du calendrier lunaire : connaissance générale, non sourcée ici.

## 7. Répartir un arrivage rare entre revendeurs

- **Problème.** En pénurie de sucre (2021, 2023 : le kilo serait passé de 700 à 1 500 F en 2023, extrait non ouvert), le grossiste reçoit 200 sacs pour 60 revendeurs. S'il sert au premier arrivé, un seul revendeur rafle tout et revend plus cher. La pratique supposée est de réserver un quota par revendeur fidèle, par exemple selon ses achats habituels. Aujourd'hui, le comptoir vend sans limite par client.
- **Métier.** Grossiste et demi-gros alimentaire.
- **Ce qui existe.**
  - Aucune limite de quantité par client. Recherche « quota / rationnement / max par client » : 0 occurrence dans le plan et le code métier.
  - Les réservations ont été retirées (`quantite_reservee`, migration 078) et la réservation de stock est écartée comme un piège au comptoir (`fiches/30-ce-qui-manque.md`).
- **Ce qu'il faudrait.**
  - **Base.** Une table `quotas` : produit, période, limite par client, et liste ou règle (« au prorata des achats des 90 derniers jours »).
  - **API.** Une vente qui dépasse le quota du client sur la période est refusée avec 409 `QUOTA_ATTEINT` (« Sucre : 3 sacs déjà pris cette semaine sur 4 »). Le Client comptoir a son propre quota par vente.
  - **Écran.** « Répartir l'arrivage » depuis une réception (17), avec une proposition calculée et modifiable, et le restant par revendeur.
  - Ce n'est **pas** une réservation : le stock n'est pas bloqué, seule la vente au-delà du quota est refusée.
- **Lots recoupés.** 17 (réception), 19-B (client nommé), 06-A (le crédit reste contrôlé à part). L'idée n° 2 de la nuit (prix convenu) partage la notion de « revendeur fidèle ».
- **Effort.** M.
- **Valeur.** 2. Elle ne sert qu'en pénurie, mais c'est alors que le grossiste perd ses revendeurs fidèles ou s'expose au reproche de rétention (l'association des sucriers a dénoncé en 2023 la « rétention des stocks »).
- **Risque.** Le Client comptoir anonyme contourne le quota en repassant. La limite par vente ne le retient qu'en partie.
- **Question au propriétaire.** En pénurie, le premier client grossiste rationne-t-il ses revendeurs, et selon quelle règle ?
- **Sources.**
  - https://www.koaci.com/article/2023/11/13/cote-divoire/economie/cote-divoire-hausse-du-prix-du-sucre-lassociation-des-industries-sucrieres-appelle-a-renoncer-aux-pratiques-speculatives-de-retention-des-stocks_173669.html (extrait de recherche, page non ouverte)
  - https://www.alwihdainfo.com/cote-d-ivoire-une-penurie-de-sucre-sur-le-marche-fait-grimper-les-prix-a108526/ (extrait, page non ouverte)
  - Le rationnement par le grossiste lui-même : **non vérifié**, aucune source.

---

## Tableau

| # | Idée | Valeur | Effort | Migration | Dépend de |
|---|---|---|---|---|---|
| 1 | Prix plafonnés par l'État | 5 | M | oui | 10-H (par sac), 10-C |
| 4 | Reconditionner le vrac | 4 | M | oui | 15-C, codes internes (110) |
| 6 | Temps forts (Ramadan, Tabaski) | 4 | M | oui | 16-F, 05-D |
| 2 | Compte d'emballages consignés | 4 si boissons, 1 sinon | L | oui | 10-H, question 4 de la fiche 30 |
| 5 | Freinte du vrac | 3 | S | oui | 10-I, 12-B |
| 3 | Vente en tournée depuis un camion | 3 | L | oui | 13-E, 08-B, 29-G |
| 7 | Répartir un arrivage rare | 2 | M | oui | 17, 19-B |

## Écartées (déjà couvertes)

- **Sac, carton, pièce et prix par quantité** : 10-H (`fiches/10-produits-prix.md:205`).
- **Vente au poids** : 10-I (`:217`).
- **Date de péremption** : 17-I (`fiches/17-receptions.md:178`) ; lots et FEFO plus tard (`:90`).
- **Pertes chiffrées** : 15-D.
- **Crédit en jours de retard** pour les revendeurs : question 4 de la fiche 06 (`06-relances-credit.md:190`) et 03-F.
- **Une facture pour plusieurs livraisons** : 03-J.
- **Crédit accordé au revendeur** : 06-A.
- **Prix convenu, dernier prix, ristourne fournisseur, marchandise confiée, enlèvement au magasin** : idées n° 2, 3, 5 et 10 de la nuit.
- **Unités gratuites** (« 10 + 1 ») : promotions classées plus tard (fiche 30 §6) ; un article offert à la réception compte déjà pour un vrai 0 (étape 5, CLAUDE.md).
- **Frais de transport à l'achat** : 17-H.
- **Frais de livraison facturés au client** : plus tard (`02-bons-livraison.md:95`, fiche 30 §6).
- **Paie à la semaine, primes au tonnage** : `20-employes-paie.md:106`.
- **Hausse du prix d'achat** : 16-H, 17-J.
