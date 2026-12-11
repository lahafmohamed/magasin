# Nouvelles fonctionnalités : ce qui manque hors feuille de route

Analyse du 2026-12-10, en lecture seule. Sources lues : `CLAUDE.md` (Module Status), `docs/plan/02-FEUILLE-DE-ROUTE.md` (les 265 lignes de lots), `docs/plan/fiches/30-ce-qui-manque.md`, `docs/plan/01-SUIVI.md` (questions 1 à 103), les tableaux « Premier mois / Plus tard » et les sections 8 de toutes les fiches, `backend/src/routes/`, `frontend/src/pages/`, `frontend/src/config/routeAccess.ts`, `backend/src/db/ci-baseline.sql`.

**Méthode d'exclusion.** Une idée est écartée quand elle a déjà un lot (feuille de route **ou** fiche seule, comme 14-E ou 16-E), quand la fiche 30 §6 la tranche (fidélité, promotions, prix barré, kit/PC monté, coursier, catalogue en ligne, devises, budget, réservation, SMS, consignes), ou quand une fiche l'a déjà classée « Plus tard » / « non » (échéancier en tranches `03-factures.md:118` et `04:101`, facture récurrente `03:122`, contrats de maintenance `03:119` et `19:89`, prêt d'appareil `05:99`, bon d'achat au porteur `05:100`, chèques à date de valeur `21:116`, alertes poussées `23:103` et `29:101`, réassort automatique `13:87`, liste de prix WhatsApp `10:121`, classement des vendeuses `20:105`). Les retraits décidés (TVA, POS, lots et séries, camions, comptabilité du commerçant) ne reviennent pas. Le besoin est **supposé** partout : aucun commerçant n'a été interrogé, comme pour la fiche 30.

Chaque idée retenue a été recherchée par synonymes dans `docs/plan/` et dans le code : 0 occurrence, sauf ce qui est cité en « Recoupement ».

## Classement (valeur / effort)

| # | Proposition | Valeur | Effort | Pour qui |
|---|---|---|---|---|
| 1 | Ventes manquées et « Prévenir à l'arrivage » | Forte | S puis M | vendeur, caissier, gérant |
| 2 | Référence de commande du client entreprise | Forte (informatique, grossiste) | S | gérant, vendeur |
| 3 | Remises consenties, par vendeur et par produit | Forte | S | patron, gérant |
| 4 | Devis perdus : motif et taux de transformation | Moyenne-forte | S | gérant, patron |
| 5 | Caractéristiques techniques filtrables | Forte (informatique) | M | vendeur au comptoir |
| 6 | Rachat et reprise d'occasion | Forte (informatique, téléphonie) | M puis L | gérant, caissier |
| 7 | Objectifs du mois par boutique et par vendeur | Moyenne | M | patron, gérant, vendeur |
| 8 | Stock en dépôt-vente (marchandise confiée par le fournisseur) | Moyenne-forte (téléphonie) | L | gérant, dépôt |
| 9 | Activité d'agent mobile money et crédit de communication | Moyenne, selon le client | M | caissier, patron |

Neuf propositions seulement : les autres pistes examinées sont déjà planifiées (liste en fin de fichier).

---

## 1. Ventes manquées et « Prévenir à l'arrivage »

- **Problème.** Un client demande une carte graphique ou un chargeur USB-C en rupture : le vendeur voit « Rupture ici » et le stock des autres sites, puis le client repart. La demande n'est notée nulle part. Résultat : le réapprovisionnement ne voit que ce qui s'est vendu, donc un article en rupture ne se vend pas, n'est jamais proposé, et reste en rupture. Le client n'est jamais rappelé quand l'article arrive.
- **Ce que ça fait.**
  - Étape 1 (S) : bouton « Noter la demande » à côté de « Rupture ici » (vente comptoir, nouvelle facture, devis). On saisit le produit (ou un texte libre si l'article n'est pas au catalogue), la quantité, la boutique et l'auteur. Rapport « Demandé mais pas en stock » (30 jours) et colonne « Demandé » dans les suggestions d'achat.
  - Étape 2 (M) : avec un client nommé et son téléphone, la demande devient « à prévenir ». Quand la réception ou le transfert fait entrer l'article dans la boutique, la liste « À prévenir » s'allume sur l'accueil du vendeur. Un lien `wa.me` prérempli dit « Bonjour, la RTX 4060 est arrivée chez Hitek Plateau ». La demande se clôt sur « prévenu », « vendu » ou « abandonné ».
- **Preuve du manque.**
  - `frontend/src/pages/VenteComptoir.tsx:487` : le message « Rupture ici. » et `<StockAilleurs>`, sans aucune action pour garder la demande.
  - `backend/src/services/ProduitService.ts:1354-1373` : `getReorderSuggestions()` ne lit que `stock_min` et le stock, aucune demande.
  - 0 occurrence de « liste d'attente », « vente perdue », « demande_client », « prévenir le client » dans `backend/src`, `frontend/src`, `ci-baseline.sql` et `docs/plan/`.
- **Recoupement.**
  - 13-I : montre où l'article se trouve, déjà en partie livré via `StockAilleurs`.
  - 16-F : quantité calculée sur les ventes, donc aveugle aux ruptures.
  - 01-E : chiffrer un article sur commande.
  - 04-I : acompte de commande et mise de côté.
  - 14-E : la boutique demande au dépôt.
  - Ce qui va au-delà : aucun de ces lots ne **garde la demande du client** et aucun ne **rappelle** le client. Le lien `wa.me` reprend le mécanisme de 03-L et 06-H.
- **Effort.** S pour l'étape 1 (une table `demandes_clients`, une route, un bouton, une colonne). M pour l'étape 2 (déclenchement à l'entrée de stock, liste, WhatsApp).
- **Risques.**
  - Saisie oubliée au comptoir : il faut un seul geste, sans client obligatoire.
  - Doublons quand trois vendeurs notent le même client : regrouper par produit et par téléphone.
  - Le déclenchement doit se brancher après `COMMIT` de la réception (`NotificationService.safely`), jamais dans sa transaction.
  - Données personnelles (question 66) : supprimer les demandes closes après 90 jours.

## 2. Référence de commande du client entreprise

- **Problème.** Une entreprise ou une administration achète des PC, des imprimantes ou des toners avec son propre bon de commande (« BC n° 2026/045 », service, interlocuteur). Sa comptabilité ne paie qu'une facture qui cite ce numéro. Aujourd'hui, le vendeur le glisse dans les notes. Il ne s'imprime pas à une place fixe, ne se recherche pas, et le relevé ne le montre pas. Le paiement de la facture est retardé d'autant.
- **Ce que ça fait.** Trois champs facultatifs sur le devis, le bon de livraison et la facture : `reference_client` (n° BC), `interlocuteur` et `objet`. Ils sont recopiés du devis au bon puis à la facture. Ils s'impriment dans l'en-tête du gabarit unique (27-C, 03-G), se recherchent dans les listes (« 2026/045 » trouve la facture) et apparaissent dans le relevé client (27-B1). Sur la fiche contact, un réglage « BC obligatoire » refuse la facture sans référence (422 en français).
- **Preuve du manque.**
  - `backend/src/db/ci-baseline.sql:2615-2645` (table `factures`) : ni référence client ni objet ; seulement `notes text` (`:2635`).
  - Même absence sur `devis` (`:2276` et suivantes).
  - 0 occurrence de « bon de commande du client », « reference_client » ou « purchase order » dans le code et le plan.
  - `docs/plan/fiches/02-bons-livraison.md:96` parle de « livraison partielle d'une commande d'entreprise » sans référence de la commande.
- **Recoupement.**
  - 03-G et 27-E : le contenu imprimé (NCC, échéance, vendeur, montant en lettres), sans la référence du client.
  - 01-C : proforma présentable.
  - 03-L : NCC du client.
  - Ce lot ajoute seulement trois champs et leur transport de pièce en pièce. À faire **avec** 27-C pour ne pas toucher deux fois le gabarit.
- **Effort.** S (une migration, la recopie dans `DevisService` et `BonLivraisonService`, `PDFService`, trois champs dans les formulaires).
- **Risques.**
  - Ne pas en faire un cycle de « commande client » complet : c'est un texte, pas une pièce.
  - Migration : `ci-baseline.sql`, la ligne de marqueur et l'empreinte.

## 3. Remises consenties, par vendeur et par produit

- **Problème.** Au comptoir informatique, tout se négocie. Le patron, loin de la boutique, ne sait pas combien chaque vendeur a lâché ce mois, ni sur quels produits. Une fuite de 2 % de marge passe inaperçue, car le chiffre d'affaires reste bon.
- **Ce que ça fait.** Un onglet « Remises » dans les Rapports, réservé au gérant et à l'admin, fait par période et par boutique :
  - le total concédé par rapport au prix catalogue du jour, en FCFA et en % ;
  - le détail par vendeur, par produit et par client ;
  - les 20 plus grosses remises, avec un lien vers la pièce ;
  - l'export CSV au format 12-F.
  
  Une tuile « Remises du mois » s'ajoute à l'accueil du patron (23-E).
- **Preuve du manque.**
  - Les données existent : `document_lignes.remise_pct` et `remise_montant` (`ci-baseline.sql:2386-2387`), et l'auteur de la vente `factures.cree_par` (`:2640`).
  - Le prix catalogue au moment de la vente est tracé par 26-A2 (« chaque ligne : prix catalogue, prix vendu, remise »).
  - Aucune route ne l'expose : `backend/src/routes/reports.ts:12-27` n'a ni remise ni vendeur.
  - La fiche 10 pose la question sans y répondre : « remise maximale par vendeur ? » (`10-produits-prix.md:258`).
- **Recoupement.**
  - 23-G1 : ventes **par vendeur**, mais en chiffre vendu, pas en remise consentie.
  - 10-C et 03-E : prix plancher, qui **empêchent** une remise trop forte.
  - 26-D : alerte de grosse remise, classée « Plus tard » (`23-tableau-bord-rapports.md:174`).
  - Ce lot **mesure** ce qui a été lâché sous le plancher. Il se branche sur 23-C (une définition par chiffre) et lit `ventes_nettes` pour ne pas compter une remise annulée.
- **Effort.** S (une requête et un onglet), si le prix catalogue de la ligne est lisible en base. Sinon, ajouter `document_lignes.prix_catalogue` et passer à M.
- **Risques.**
  - Un prix catalogue changé dans la journée fausse l'écart : figer le prix catalogue sur la ligne à la vente.
  - Le vendeur ne voit pas ce rapport (question 79).
  - Ne pas confondre avec la remise répartie sur le total (03-B) : la compter à part.

## 4. Devis perdus : motif et taux de transformation

- **Problème.** Le magasin informatique vit des proformas d'entreprise. Quand un devis est refusé ou expire, personne ne sait pourquoi (prix, délai, concurrent, rupture). Le gérant ne sait pas non plus quelle part de ses devis devient une vente.
- **Ce que ça fait.**
  - Passer un devis à « Refusé » ou « Annulé » demande un motif pris dans une liste fermée : prix trop élevé, délai, article indisponible, client injoignable, concurrent, autre (avec texte).
  - Un devis expiré sans suite compte comme « perdu sans réponse ».
  - Un bloc des Rapports montre le taux de transformation (devis facturés / devis émis, en nombre et en montant), par vendeur et par mois, avec les motifs de perte.
- **Preuve du manque.**
  - `backend/src/db/ci-baseline.sql:2298` : `devis_statut_check` connaît `refuse` et `annule`, mais la table `devis` (`:2276` et suivantes) n'a aucune colonne de motif.
  - `backend/src/services/DevisService.ts:64-66` : les transitions vers `refuse` ne demandent rien.
  - La fiche 01 cite Sage 100 comme mieux armé : « suivi des « devis perdus » » (`01-devis.md:88`), sans lot correspondant.
- **Recoupement.**
  - 01-A : cycle de vie, « Expiré » calculé.
  - 01-F : envoyer et relancer, puce « À relancer ».
  - Ce lot ajoute seulement le **pourquoi** et le **taux**. La liste « À relancer » de 01-F est l'endroit naturel où saisir le motif.
- **Effort.** S (colonne `motif_perte` avec CHECK, un schéma Zod sur la transition, un bloc de rapport).
- **Risques.**
  - Un motif obligatoire alourdit le geste : proposer le motif par défaut « sans réponse ».
  - Un devis converti en partie compte comme « gagné ».

## 5. Caractéristiques techniques filtrables

- **Problème.** « Un portable i5, 8 Go, SSD 512, sous 350 000, en stock ici ? » Le vendeur répond de mémoire ou fait défiler 60 fiches dont le nom ne suit aucune règle. La recherche par texte (10-F) trouve « i5 » dans un nom, mais ne sait ni comparer ni filtrer une mémoire ou une taille d'écran.
- **Ce que ça fait.**
  - Par catégorie, le gérant définit quelques caractéristiques avec leur type : processeur (liste), mémoire en Go (nombre), stockage (nombre), écran en pouces (nombre), état (neuf ou reconditionné).
  - La fiche produit les remplit.
  - Dans « Vendre » et l'Inventaire, des filtres par caractéristique et une fourchette de prix ne montrent que les articles en stock à la boutique.
  - Un comparateur de 2 ou 3 produits côte à côte aide le vendeur à expliquer la différence de prix.
  - Les caractéristiques peuvent s'imprimer sur le devis (proforma d'entreprise).
- **Preuve du manque.**
  - `backend/src/db/ci-baseline.sql:3490-3514` (table `produits`) : nom, description libre et catégorie en texte, aucun attribut structuré.
  - 0 occurrence de « caractéristique » ou « attribut » dans `ci-baseline.sql`, `backend/src/services` et `docs/plan/fiches`.
- **Recoupement.**
  - 10-F : recherche texte.
  - 10-J : tailles et couleurs. Ce sont des **variantes** qui créent des fiches et des stocks ; ici, ce sont des **attributs** descriptifs, sans effet sur le stock.
  - 10-G : import Excel, qui devra lire ces colonnes.
  - Bien concevoir la table (`categorie_attributs`, `produit_attributs`) pour que 10-J puisse s'y appuyer plus tard, sans la remplacer.
- **Effort.** M (deux tables, un écran de définition par catégorie, des filtres dans `ProductCombobox` et l'Inventaire, le comparateur).
- **Risques.**
  - Saisie lourde sur 800 articles : à faire par l'import (10-G) et de façon facultative.
  - Une catégorie en texte libre (migration 112 et suivantes) rend fragile le rattachement des attributs : à faire après 10-D (une page « Produits »).
  - Ne pas glisser vers un configurateur de PC (kit, écarté par la fiche 30).

## 6. Rachat et reprise d'occasion

- **Problème.** La boutique de téléphonie ou d'informatique rachète des téléphones et des portables à des particuliers, au comptant ou en reprise contre un neuf (« votre iPhone 11 vaut 120 000 sur le 13 »). Aujourd'hui, c'est impossible proprement :
  - une réception exige un fournisseur et ne paie qu'un fournisseur ;
  - le vendeur particulier n'a aucune pièce d'identité enregistrée, ce qui est le premier rempart contre le recel ;
  - la reprise ne peut pas régler une partie de la vente ;
  - un appareil d'occasion se mélange au neuf dans le coût moyen.
- **Ce que ça fait.**
  - Étape 1 (M), « Rachat » : le vendeur particulier est un contact avec sa pièce d'identité (type, numéro, photo en pièce jointe, 26-E) et son téléphone. L'appareil est décrit (modèle, IMEI ou numéro de série, état, accessoires). L'argent sort du tiroir comme une sortie (08-D) et l'appareil entre en stock sur une fiche produit marquée « occasion », distincte du neuf, avec son coût. Un bon de rachat signé est imprimé.
  - Étape 2 (M), « Reprise » : dans « Vendre », « Reprendre un appareil » crée le même rachat et le déduit de la vente, comme un mode de règlement « reprise » sans argent. Ce mode n'entre pas dans les encaissements (23-C), à l'image de la déduction d'avoir (05-B).
  - Recherche par IMEI : avec 10-K, un appareil racheté qui a été vendu par la boutique retrouve sa vente d'origine.
- **Preuve du manque.**
  - `ci-baseline.sql:3490-3514` : aucun état neuf ou occasion sur `produits`.
  - `ci-baseline.sql:4200` et suivantes (table `tiers`) : aucune pièce d'identité.
  - `ci-baseline.sql:1210` et `:2198` : les CHECK des modes de règlement n'ont aucun mode de reprise.
  - 0 occurrence de « occasion », « rachat », « seconde main », « trade-in » dans le code et le plan.
- **Recoupement.**
  - 17-D : « Achat direct », qui prévoit un « Fournisseur divers » sans identité et sans lien avec une vente.
  - 10-K : numéros de série et garantie, à réutiliser pour l'IMEI. **Pas de suivi de série séparé** : lots et séries ont été retirés par décision.
  - 30-C : dépôt SAV.
  - Ce qui va au-delà : l'identité du vendeur, la reprise comme règlement, et le neuf séparé de l'occasion.
- **Effort.** M (étape 1) + M (étape 2), soit L au total. Dépend de 10-K, 17-D, 08-D et 26-E.
- **Risques.**
  - **Juridique** : rachat d'objets volés. Pièce d'identité obligatoire, journal (26-A), recherche IMEI ; à valider par le propriétaire.
  - Prix de reprise négocié trop haut : plafond par le gérant (24-I).
  - Garantie de l'occasion : une durée propre (10-K).
  - Si le premier client n'est ni en informatique ni en téléphonie (question 100), la proposition attend.

## 7. Objectifs du mois par boutique et par vendeur

- **Problème.** Le patron fixe de tête un objectif à chaque boutique (« Cocody 15 M ce mois ») et le suit par téléphone. L'accueil affiche un « Objectif » qui n'en est pas un : c'est la période précédente (« Objectif atteint 162 % »). La fiche 23 le retire. Le vendeur ne sait pas où il en est, alors que sa commission en dépend.
- **Ce que ça fait.**
  - L'admin saisit un objectif mensuel de vendu net par boutique, et facultativement par vendeur. Il peut le copier depuis le mois précédent.
  - L'accueil du patron montre « 9,8 M sur 15 M, 65 %, il reste 12 jours » par boutique, avec le rythme nécessaire par jour.
  - Le vendeur voit sa seule ligne (23-I).
  - Le calcul lit `ventes_nettes` et 23-C : les retours baissent la progression.
- **Preuve du manque.**
  - `frontend/src/pages/Dashboard.tsx:2046` : `objectifPct = previousCA > 0 ? (currentCA / previousCA) * 100 : 0`, donc la cible est la période précédente.
  - Le constat est dans `fiches/23-tableau-bord-rapports.md:43` et `:77`.
  - Aucune table d'objectifs dans `ci-baseline.sql`.
- **Recoupement.**
  - 23-D : retire ce faux objectif.
  - 23-E : accueil du patron.
  - 23-I : mes ventes du jour.
  - 20-B : commission au vrai vendeur.
  - Fiche 20 : « classement des vendeuses », classé « Plus tard » pour l'habillement.
  - Ce qui va au-delà : une **cible fixée par le patron**, pas un classement. Le placer après 23-E.
- **Effort.** M (une table `objectifs(mois, location_id, utilisateur_id, montant)`, une saisie admin, deux blocs).
- **Risques.**
  - La pression sur les vendeurs peut pousser aux remises : le coupler à la proposition 3.
  - Montrer au vendeur le chiffre de la boutique dépend de la question 53 (« le vendeur voit-il les ventes des autres ? »). Proposé : sa ligne seulement.

## 8. Stock en dépôt-vente (marchandise confiée par le fournisseur)

- **Problème.** Les grossistes en téléphonie et en accessoires confient souvent de la marchandise : la boutique ne la paie qu'une fois vendue et rend le reste. Aujourd'hui, la seule façon de la faire entrer, c'est une réception. Elle entre alors dans la valeur du stock et dans le coût moyen comme si elle était achetée. La dette envers le fournisseur naît au mauvais moment, ou jamais. Et le compte « vendu ce mois sur son stock » se fait à la main.
- **Ce que ça fait.**
  - Un emplacement ou une marque « confié par <fournisseur> » sur les lignes de stock reçues en dépôt-vente.
  - La vente sort le stock normalement et crée, en fin de période ou à la demande, un « relevé de dépôt-vente » : quantités vendues × prix convenu. Ce relevé devient la facture fournisseur à payer (18).
  - Les invendus repartent par un retour fournisseur (18-H) sans avoir.
  - La valeur du stock confié est montrée à part, hors de la valeur de la boutique (comme le Défectueux, 05-C/2).
- **Preuve du manque.**
  - 0 occurrence de « dépôt-vente », « consignation » au sens fournisseur, « marchandise confiée » dans le code et le plan.
  - `CLAUDE.md` : `valeur_stock_au_cout()` compte tout le stock vendable, sans notion de propriétaire.
- **Recoupement.**
  - 18-H1/H2 : retour fournisseur.
  - 15-A : une seule valeur du stock.
  - 16-A : une commande n'est pas une dette ; même principe ici, la dette naît de la vente.
  - Les « consignes » de la fiche 30 sont autre chose : des bouteilles reprises au client.
- **Effort.** L (propriété du stock dans `stock_par_location`, valorisation, relevé, facture). À découper : étape 1 = suivi du stock confié et relevé ; étape 2 = facture fournisseur générée.
- **Risques.**
  - Toucher au cœur du stock et du coût moyen (122, 126, 140) : un stock confié ne doit jamais entrer dans le coût moyen du stock propre. Il faut des tests sur `verifier-base.mjs`.
  - Le besoin réel est à vérifier (question à ajouter : « recevez-vous de la marchandise en dépôt-vente ? »).

## 9. Activité d'agent mobile money et crédit de communication

- **Problème.** Beaucoup de boutiques de téléphonie et d'informatique à Abidjan sont aussi points Orange Money, MTN, Moov ou Wave (dépôt et retrait) et vendent du crédit de communication. Cet argent ne leur appartient pas : c'est un fonds de roulement (float) avec l'opérateur. Seule la commission est un revenu. Mélangé au tiroir de la vente, il fausse :
  - l'écart de caisse ;
  - le « vendu du jour » ;
  - le plafond de sortie de 25 000 F (un retrait client de 100 000 F serait refusé ou passerait en « autre sortie »).
- **Ce que ça fait.**
  - Un « compte agent » par opérateur et par boutique (solde électronique et espèces dédiées).
  - Les opérations « dépôt client » et « retrait client » déplacent l'électronique et les espèces sans toucher au vendu.
  - La vente de crédit de communication (unités) a sa marge.
  - La commission du mois est saisie ou calculée.
  - Le tiroir de la vente reste séparé : sa clôture n'est pas faussée.
  - Le rapport du soir (08-L) peut ajouter la ligne « agent ».
- **Preuve du manque.**
  - `ci-baseline.sql:2979` : `mouvements_caisse_categorie_check` n'a que des catégories de vente et de dépense, aucune opération pour compte de tiers.
  - 0 occurrence de « agent », « dépôt-retrait », « crédit de communication » au sens métier dans le code et le plan.
- **Recoupement.**
  - 21-C et le lot mobile money de la fiche 21 (`21-tresorerie.md:156`) : les numéros **marchands** de la boutique, c'est-à-dire l'argent des ventes reçu par Wave.
  - 08-J : où est l'argent.
  - Ici, c'est l'activité d'**agent**, un autre métier. Elle ne doit pas se greffer sur la caisse existante.
- **Effort.** M (tables `comptes_agent` et `operations_agent`, un écran caissier, un bloc de rapport). À cacher par défaut (25-B).
- **Risques.**
  - Hors du cœur de l'ERP.
  - Réglementation des opérateurs (les relevés font foi chez eux).
  - Ne rien proposer avant d'avoir demandé au premier client s'il est agent : une question au propriétaire, à ajouter à la suite de la question 100.

---

## Top 3 recommandé

1. **Ventes manquées et « Prévenir à l'arrivage » (n° 1).** Sert tous les métiers, et l'étape 1 est un S. Elle comble l'angle mort du réapprovisionnement (ce qu'on ne vend pas parce qu'on ne l'a pas) et donne au vendeur un geste commercial que le cahier ne permet pas : rappeler le client. Elle s'insère naturellement à côté de 13-I et de 16-F. Elle est rentable dès la première semaine.
2. **Référence de commande du client entreprise (n° 2).** C'est un S, à faire en même temps que 27-C et 03-G (gabarit unique), sans surcoût de conception. Elle débloque le paiement des clients entreprise et administration, qui sont le gros panier d'un magasin informatique (question 100 : informatique proposé).
3. **Remises consenties par vendeur (n° 3).** C'est un S si le prix catalogue de la ligne est lisible. Elle répond directement au patron qui suit de loin (« où part ma marge ? »), avec des données déjà en base. Elle complète 10-C et 03-E : le plancher empêche l'excès, ce rapport mesure l'usage.

En réserve, selon la réponse à la question 100 : si le premier client est en **informatique ou en téléphonie**, le n° 5 (caractéristiques) et l'étape 1 du n° 6 (rachat) passent juste après le bloc métier 10-K / 03-I / 30-C.

## Pistes examinées et écartées (déjà couvertes)

| Piste | Pourquoi écartée |
|---|---|
| Rééquilibrage du stock entre boutiques | 14-E (demander ce qui manque avec un minimum par boutique), 13-I, 16-D, 16-F ; « réassort automatique » et « demande de boutique à boutique » sont « Plus tard » (`13:87`, `14:108`) |
| Vente à tempérament, échéancier | « Plus tard » (`03:118`, `04:101`) ; 03-F et 06-F couvrent l'échéance et la promesse |
| Notifications poussées au téléphone du patron | « Plus tard » (`23:103`, `26:96`, `29:101`) ; 08-L (rapport du soir) et 26-D, étape 4 (WhatsApp) |
| Contrats de maintenance, facture récurrente | « non » ou « Plus tard » (`03:119-122`, `19:89`) |
| Prêt d'appareil pendant une réparation | « Plus tard » (`05:99`) ; 30-C |
| Billetage du tiroir | Fiche 08 : « billets… plus tard » (verdict de `01-SUIVI.md`) |
| Liste de prix revendeur sur WhatsApp | « Plus tard » (`10:121`) ; 10-G (export), 10-H (niveaux de prix) |
| Fidélité, promotions, kits, coursier, devises, catalogue en ligne | Fiche 30 §6 |
