# Idées : boutique informatique et boutique d'habillement (vague 2, 11/12/2026)

Angle : ce qui va **plus loin** que le bloc métier déjà planifié (informatique : 10-K, 03-I, 03-G, 30-C ; habillement : 10-J, 11-F, 07-J), ou ce qui lui manque.

**Lu avant d'écrire** : `BRIEF.md` ; `mp-nuit-integration/docs/idees/2026-12-11-propositions.md` (12 idées, liste « déjà proposé », pistes écartées) ; `docs/plan/propositions/features-gap.md` et `features-marche.md` ; `02-FEUILLE-DE-ROUTE.md` (rangs 117 à 124, 157 à 159, 217, 225) ; fiches 01, 03, 05, 07, 10, 11, 15, 19 et 30 ; `CLAUDE.md` ; `ci-baseline.sql` (table `produits`, `tiers`, `crm_interactions`, `attachments`).

**Méthode** : chaque idée a été cherchée par grep (synonymes) dans le plan, les propositions et le code. Les zéros cités (« 0 occurrence ») portent sur `docs/plan`, `docs/idees` de la nuit, `backend/src` et `frontend/src`.

**Numéros de série : pourquoi le module a été retiré.** Ce n'était pas une décision contre le besoin. Les routes et services ont été retirés le 2026-06-30, puis la migration `085_drop_dead_lot_serial_tables.sql` a supprimé `lots` et `numeros_serie` : « no UI was ever wired; both tables have been empty » (en-tête de la migration ; `CLAUDE.md`, ligne « Batch/lot, Serial… fully removed »). Les colonnes `produits.suivi_serial` et `produits.garantie_mois` sont restées (`ci-baseline.sql:3510-3511`). Le retour de la série est déjà planifié en version minimale, **sans stock par numéro** : 10-K (rang 117) et 03-I (rang 119). Les idées 1 et 2 s'appuient dessus sans le refaire.

---

## Informatique

### 1. Le parc d'un client entreprise et ses fins de garantie

- **Problème (scène).** Le responsable informatique d'une PME, d'une école ou d'une mairie appelle : « Vous nous avez vendu combien de postes depuis 2024 ? Lesquels sont encore sous garantie ? Il me faut la liste pour l'inventaire de fin d'année. » Après 10-K, le vendeur sait retrouver **une** vente à partir d'**un** numéro de série. Pour avoir la liste, il doit ouvrir 30 factures une par une. Il ne peut pas non plus appeler le client un mois avant la fin des garanties pour proposer un remplacement.
- **Métier** : informatique (client entreprise et administration).
- **Ce qui existe** : `produits.garantie_mois` et `suivi_serial` (`ci-baseline.sql:3510-3511`), inutilisés. Après 10-K : `document_ligne_series` (ligne, numéro). La fiche contact (`frontend/src/pages/TiersDetail.tsx`) a des onglets de pièces. La fiche 19 se contente d'écrire « garanties par client (10-K) » sur une ligne (`19-contacts-crm.md:85-92`), sans vue ni lot.
- **Ce qu'il faudrait**
  - **Base** : rien de plus que 10-K. Une vue `parc_client(tiers)` renvoie numéro, produit, facture, date de vente et fin de garantie, en excluant les lignes reprises par un retour (05-A/2, `retours_par_ligne`).
  - **API** : `GET /tiers/:id/parc` (rôles de vente) et `GET /tiers/:id/parc.csv`.
  - **Écrans**
    - Onglet « Parc » sur la fiche client : filtres « sous garantie », « finit dans 60 jours », « expirée » ; export Excel pour l'inventaire du client.
    - Liste « Garanties qui finissent ce mois » dans Relances, avec le bouton WhatsApp de 03-L.
- **Lots recoupés** : 10-K (le numéro), 03-I (l'impression), 30-C (le dépôt SAV). **Ce qui est nouveau** : la lecture **par client** et l'échéance comme occasion de vente.
- **Effort** : S (après 10-K).
- **Valeur** : 4/5. Le client entreprise est le gros panier de la boutique informatique (`features-gap.md`, n° 2). L'export de son parc est un service qu'un concurrent au cahier ne peut pas rendre. Une relance avant la fin d'une garantie peut amener une vente.
- **Risque** : les ventes faites avant 10-K n'ont pas de numéro, donc le parc est incomplet au début. Il faut le dire à l'écran (« ventes depuis le … »).
- **Question au propriétaire** : la liste « garanties qui finissent » doit-elle aller dans Relances, qui sert aujourd'hui au recouvrement, ou dans une page à part ?
- **Sources** : aucune donnée de marché (non vérifié). Code : `ci-baseline.sql:3490-3514`, `10-produits-prix.md:236-245`.

### 2. Licences, clés et abonnements revendus, avec leur date de fin

- **Problème (scène).** La boutique vend un antivirus « 4 postes, 1 an » et une licence Office. Un an après, l'antivirus du client expire. Il le renouvelle chez Jumia, ou il revient fâché parce que la clé ne s'active plus et que personne ne retrouve laquelle il a reçue. Aujourd'hui, la clé est écrite au stylo sur le ticket ou envoyée par WhatsApp, sans trace dans l'ERP.
- **Métier** : informatique.
- **Ce qui existe** : rien. 0 occurrence de « licence » ou « antivirus » dans le code et le plan, hors `faits/concurrents.md`, qui parle des licences des concurrents. 03-I prévoit une ligne « service » sans stock. 10-K prévoit des numéros saisis sur la ligne.
- **Ce qu'il faudrait**
  - **Base** : sur le produit, `duree_validite_mois`. Sur la ligne vendue (avec 10-K), la clé saisie, dans le même champ que la série mais **masquée** à l'écran comme à l'impression sauf pour le client, et la date de fin calculée.
  - **API** : `GET /licences?expire_dans=30` (rôles de vente).
  - **Écrans**
    - À la vente : « clé de licence » (scan ou saisie).
    - Ticket et facture : « valable jusqu'au … » ; la clé est imprimée en entier seulement sur l'exemplaire du client.
    - Liste « À renouveler », avec le bouton WhatsApp (03-L).
- **Lots recoupés** : 10-K (champ série), 03-I (ligne sans stock), 03-L (WhatsApp).
  - Ce n'est **pas** la « facture récurrente », écartée (`03-factures.md:115-122`) : rien n'est facturé tout seul, seule l'échéance se voit.
  - Ce n'est pas non plus un « contrat de maintenance » (plus tard).
- **Effort** : S (après 10-K).
- **Valeur** : 3/5. Le revenu est faible par vente, mais il revient chaque année et il est facile à capter. La clé retrouvée évite un litige.
- **Risque**
  - Une clé en clair dans la base est lisible par tout lecteur des factures. Il faut la masquer selon le rôle (03-E) et ne jamais l'écrire au journal (`redactSensitive`).
  - Pour une licence électronique, le stock n'a pas de sens : la vendre comme un service (03-I).
- **Question au propriétaire** : la boutique-type vend-elle des licences au détail, et sont-elles physiques (une carte avec un code) ou envoyées par le distributeur ? La réponse dit s'il faut un stock.
- **Sources**
  - Antivirus Kaspersky vendus en Côte d'Ivoire de 10 000 à 37 000 FCFA environ selon la durée et le nombre de postes : https://www.jumia.ci/mlp-boutique-kaspersky/ et https://www.jumia.ci/kaspersky-standard-antivirus-1-device-1-year-31786836.html
  - Distributeur Kaspersky à Abidjan (AITEK) : https://www.kaspersky.fr/partners/distribution
  - La pratique du renouvellement en boutique : non vérifiée.

### 3. Devis à options : « avec ou sans onduleur, 8 ou 16 Go »

- **Problème (scène).** Une école demande une proforma pour 10 postes. Le vendeur veut proposer, dans le même document, l'option « onduleur » et une variante de mémoire. Aujourd'hui, il fait trois devis (la duplication est prévue par 01-G) et l'économe compare trois PDF. Ou bien il met tout dans un seul devis, dont le total devient faux.
- **Métier** : informatique (entreprises, administrations) ; aussi le grossiste.
- **Ce qui existe** : devis et lignes (`backend/src/services/DevisService.ts`, `frontend/src/pages/NouveauDevis.tsx`), `calculateTotals`. Les lignes optionnelles n'existent pas : 0 occurrence de « optionnel » ou de « ligne optionnelle » dans le code. La fiche 01 classe « versions V1/V2, modèles » plus tard (`01-devis.md:95-99`).
- **Ce qu'il faudrait**
  - **Base** : `document_lignes.optionnelle boolean`, plus un groupe de variantes facultatif (`groupe_choix`, au plus une ligne retenue par groupe). Les lignes optionnelles restent **hors du total**.
  - **API** : `PATCH /devis/:id/options {lignes_retenues}`, qui recalcule le total. À la confirmation, les options non retenues disparaissent. Le bon de livraison ne voit que les lignes retenues (`devis_livraison`, migration 131).
  - **PDF** : une section « Options », avec le prix de chaque option et « Total avec toutes les options ».
- **Lots recoupés** : 01-C (proforma présentable), 01-G (dupliquer), 02-A (livraison par ligne de devis).
  - **Ce qui est nouveau** : un seul document avec un total juste et un choix du client, au lieu de versions séparées.
- **Effort** : M. Il faut toucher les totaux, le PDF, la confirmation et le livré cumulé.
- **Valeur** : 3/5. C'est utile pour les gros paniers B2B, mais le contournement par plusieurs devis existe.
- **Risque**
  - Une ligne optionnelle comptée par erreur dans le crédit (`CreditService.encours`) ou dans le livré.
  - Le test doit prouver que les options sont absentes de tous les totaux.
- **Question au propriétaire** : les clients entreprise de la boutique demandent-ils des variantes dans un même document, ou une proforma par configuration suffit-elle ?
- **Sources** : Odoo propose des « produits optionnels » sur le devis, que le client coche lui-même : https://www.odoo.com/documentation/17.0/applications/sales/sales/send_quotations/optional_products.html. La demande locale n'est pas vérifiée.

### 4. Accessoires et compatibilités : « quelle cartouche pour cette imprimante ? »

- **Problème (scène)**
  - Un client apporte une cartouche vide « HP 652 », ou dit seulement « c'est pour une Deskjet 2135 ». Le vendeur cherche de mémoire et vend parfois la mauvaise, qui revient (retour et avoir).
  - Au comptoir, un ordinateur part sans sacoche ni souris parce que personne n'y a pensé.
  - En habillement, c'est l'équivalent « ensemble » : la chemise et son pantalon assorti.
- **Métier** : informatique surtout (consommables, chargeurs, mémoire), habillement en second.
- **Ce qui existe** : la recherche texte (10-F à venir) et `frontend/src/components/ProductCombobox.tsx`. Aucune relation entre produits : 0 occurrence de « compatib » ou de « accessoire » dans le code. `features-gap.md` n° 5 propose des **attributs** descriptifs par catégorie, pas des liens d'un produit à un autre.
- **Ce qu'il faudrait**
  - **Base** : `produit_liens (produit_id, lie_id, type)`, avec `type` à `compatible` (« va avec ») ou `suggere` (« proposer avec »).
  - **API** : `GET /produits/:id/liens` ; la recherche trouve aussi un modèle d'appareil saisi en texte libre (« pour Deskjet 2135 » → les cartouches liées).
  - **Écrans**
    - Fiche produit : « Compatible avec » et « À proposer avec ».
    - Vente (comptoir et devis) : une rangée discrète « Souvent pris avec : sacoche, souris », en stock **ici** (07-C), ajoutée en un clic.
- **Lots recoupés** : 10-F (recherche), G5 (caractéristiques). **Ce qui est nouveau** : la relation entre produits et la suggestion à la vente.
  - Ce n'est pas un kit : 30 §6 l'écarte et le stock ne suit pas.
- **Effort** : M.
- **Valeur** : 3/5. Elle évite les erreurs de cartouche, qui coûtent un retour, et ajoute un petit panier. La saisie des liens est longue sans import (10-G).
- **Risque** : il faut alimenter les liens sur des centaines de références, sinon la fonction reste vide. Commencer par « À proposer avec » sur les 20 meilleures ventes.
- **Question au propriétaire** : la boutique-type vend-elle assez de consommables (encre, toner) pour que la compatibilité justifie la saisie ?
- **Sources** : Odoo a des « produits accessoires » proposés quand le produit principal est ajouté au panier : https://www.odoo.com/documentation/19.0/applications/sales/sales/products_prices/accessory_products.html. Le taux d'erreur de cartouche n'est pas vérifié.

### 5. Le parcours de paiement d'une administration : de la livraison au Trésor

- **Problème (scène).** La boutique a livré 15 ordinateurs à une direction régionale. Pour être payée, elle doit fournir un procès-verbal de réception signé et déposer la facture, puis le dossier est « liquidé », « mandaté » et enfin payé par le Trésor, souvent après 90 jours ou plus. Aujourd'hui, la facture est simplement « impayée » et en retard dans Relances. Le patron ne sait pas si le blocage vient d'une pièce manquante chez lui ou du Trésor. Il relance l'économe pour rien, ou il oublie de déposer le PV.
- **Métier** : informatique (B2G), et tout commerce qui vend à l'État.
- **Ce qui existe** : `factures.date_echeance` (`ci-baseline.sql:2622`), Relances (`frontend/src/pages/Relances.tsx`), pièces jointes (`attachments`, `ci-baseline.sql:1330`). Le plan prévoit `type_fne` B2G (03-L, `01-devis.md:113`) et G2 la référence du bon de commande. Aucun état de la créance : 0 occurrence de « mandat » dans le sens du mandatement, et de « PV de réception ».
- **Ce qu'il faudrait**
  - **Base** : sur la facture d'un client B2G, `etape_recouvrement`, avec les valeurs `a_deposer`, `deposee`, `liquidee`, `mandatee`, `payee`, et la date de chaque passage. C'est purement informatif : aucun effet sur l'argent ni sur le solde.
  - **Pièces attendues** : une petite liste de documents (PV signé, bon de commande, attestation). Une case est cochée quand la pièce jointe correspondante est ajoutée.
  - **Écrans**
    - Fiche facture : ligne de progression et pièces manquantes.
    - Relances : colonne « Étape » ; une facture « mandatée » ne se relance plus chez le client mais se suit au Trésor.
- **Lots recoupés**
  - G2 (référence de commande), 03-F (échéance), 06 (relances), 26-E (pièces jointes).
  - Idée n° 9 de la nuit (papiers de **l'entreprise**). Ici, ce sont les papiers **de la vente**.
- **Effort** : M.
- **Valeur** : 3/5. Elle est forte pour une boutique qui vend à l'État, où les montants sont gros et les retards documentés, et nulle pour les autres. Elle n'a d'intérêt que si le premier client fait du B2G.
- **Risque** : les étapes réelles du circuit de la dépense publique ivoirienne ne sont pas vérifiées, et elles varient (marché, bon de commande direct, régie). Il faut des libellés réglables, pas une procédure codée en dur.
- **Question au propriétaire** : le premier client informatique vend-il à des administrations ? Si oui, quelles sont les étapes et les pièces qu'il suit aujourd'hui sur papier ?
- **Sources**
  - Engagement de l'État à payer ses fournisseurs sous 90 jours, et retards dénoncés par les PME (Koaci, 31/10/2026) : https://www.koaci.com/article/2026/10/31/cote-divoire/economie/cote-divoire-retards-de-paiement-le-ccesp-veut-mettre-fin-a-lasphyxie-financiere-des-pme-ivoiriennes_202150.html
  - Désaccord sur les arriérés entre le Trésor et les fournisseurs (Koaci, 13/07/2025) : https://www.koaci.com/index.php/article/2025/07/13/cote-divoire/economie/cote-divoire-factures-impayees-des-fournisseurs-de-letat-le-tresor-ne-reconnait-que-18-milliard-de-du-sur-les-3904-milliards-reclames_188538.html
  - Les étapes du circuit (liquidation, mandatement) : non vérifiées.

---

## Habillement

### 6. Friperie : acheter une balle, trier par choix, vendre à l'étiquette de couleur

- **Problème (scène).** Une friperie achète une balle de 45 kg pour une somme fixe. À l'ouverture (le « cassé balle »), elle trie les pièces : premier choix, deuxième choix, rebut. Puis elle les vend à prix ronds, souvent par pastille de couleur (rouge 1 000, bleu 2 500). L'ERP exige une fiche produit par article, une réception avec un coût unitaire connu d'avance et un fournisseur. Rien de cela ne correspond. Le commerçant ne sait jamais si une balle a été rentable.
- **Métier** : habillement (friperie, très présente à Abidjan), et aussi chaussures et sacs d'occasion.
- **Ce qui existe**
  - Réception avec coût par ligne (`backend/src/services/ReceptionService.ts`).
  - CMP par emplacement (`StockCostingService.ts`).
  - Pertes avec motif (`mouvements_stock.motif_code`, migration 127).
  - Aucun lien entre une balle et ses ventes : 0 occurrence de « friperie » et de « balle » dans le code (« friperie » n'apparaît que dans `docs/plan/banc/populate.mjs`, données de banc).
- **Ce qu'il faudrait**
  - **Base**
    - Une fiche produit par **catégorie de prix** (« Pièce rouge 1 000 », « Pièce bleue 2 500 »), non par article.
    - Une table `arrivages_lot` (balle : fournisseur, coût total, poids, date d'ouverture) et une réception « au tri » : à l'ouverture, on saisit le nombre de pièces par catégorie et le rebut. Le coût total est réparti au prorata des prix de vente (méthode à choisir).
    - Chaque vente garde la balle d'origine **par catégorie**, en premier entré, premier sorti, ou simplement par période.
  - **Écrans**
    - « Ouvrir une balle » en une page.
    - Bilan de la balle : coût, pièces, vendues, chiffre d'affaires, marge, rebut.
    - Comparaison des fournisseurs de balles.
- **Lots recoupés**
  - 17-D (réception sans commande), 17-H (frais d'approche), 15-C (valeur des mouvements).
  - G6 (rachat d'occasion à des **particuliers**, autre circuit).
  - Ce qui est nouveau : un coût par lot réparti au tri, et la rentabilité par balle.
- **Effort** : L. Répartir le coût et rattacher une vente à sa balle touche le CMP. Une étape 1 en S est possible : « Ouvrir une balle » = une réception avec répartition du coût au prorata, sans bilan par balle.
- **Valeur** : 4/5 si le marché vise la friperie, sinon 1. C'est un segment large et mal servi par les logiciels de caisse classiques (supposé, non vérifié).
- **Risque**
  - Glisser vers un suivi par lot, retiré en 085 et classé plus tard (17-I).
  - Il faut se limiter à la balle comme unité d'achat, sans péremption ni lot par article.
- **Question au propriétaire** : la friperie fait-elle partie de la cible « habillement » ? Si oui, faut-il un bilan par balle, ou seulement « Ouvrir une balle » (le coût réparti) ?
- **Sources**
  - Marchés de friperie (« Kouté ») dans chaque commune d'Abidjan : https://news.abidjan.net/articles/416988/enquete-express-intensification-du-commerce-abidjan-pris-dassaut-par-les-marches-de-friperie
  - Tri par « premier choix » au marché de Yopougon : https://www.aip.ci/?p=32463
  - « Grand cassé balle » de Marcory, 200 exposants : https://www.aip.ci/cote-divoire-aip-plus-de-20-000-visiteurs-a-la-19e-edition-du-grand-casse-balle-a-marcory/
  - Part vendable d'une balle « economy » estimée à 30-40 %, d'après un blog promotionnel peu fiable : https://blog.iambeezy.app/fr/grossiste-friperie-abidjan-fournisseurs-budget-business-model-2026/
  - Pastilles de prix par couleur : non vérifié.

### 7. Ticket cadeau et règle d'échange appliquée à la caisse

- **Problème (scène)**
  - Une cliente achète une robe pour l'offrir et ne veut pas que le prix figure dans le paquet. Le caissier découpe le bas du ticket au ciseau.
  - Trois semaines plus tard, la personne qui a reçu la robe vient l'échanger sans ticket : le caissier ne sait pas si la vente est trop ancienne, ou si l'article était soldé et donc non échangeable.
  - Chaque vendeuse applique sa propre règle.
- **Métier** : habillement surtout ; l'informatique aussi, pour la règle (pas d'échange d'un logiciel ouvert).
- **Ce qui existe**
  - Ticket 80 mm (`frontend/src/utils/ticket.ts`) et pied de ticket réglable (`company_settings.ticket_message`, migration 109).
  - Le retour vérifie la ligne vendue et le reste à rendre (05-A/2, `ReturnService.ts`). Il ne contrôle ni la date ni la nature de l'article.
  - 07-J et 05-E prévoient l'échange par le scan du ticket.
  - 0 occurrence de « ticket cadeau », « sans prix » (dans ce sens) et « délai de retour » dans le plan et le code.
- **Ce qu'il faudrait**
  - **Ticket cadeau** : « Imprimer un ticket cadeau », depuis la vente et depuis la fiche facture. Il porte les articles, la taille et la couleur (10-J), le code-barres du ticket (07-J), **sans prix ni mode de paiement**. Rien à stocker en base. Le scan du ticket cadeau ouvre l'échange de 07-J. Le crédit rendu vaut le prix **payé**, et ce prix n'est jamais montré.
  - **Règle d'échange**
    - `company_settings` : délai d'échange en jours, délai de remboursement, et catégories non échangeables (par exemple sous-vêtements, articles soldés).
    - Au retour : au-delà du délai, ou pour un article exclu, refus 422 avec la règle en clair. Le gérant peut passer outre avec un motif tracé (05-F, accord).
    - La règle s'imprime au pied du ticket.
- **Lots recoupés**
  - 07-J (échange immédiat), 05-E (un seul retour), 05-F (accord du gérant), 07-K (ticket complet).
  - Bon d'achat au porteur : plus tard (`05-retours-avoirs.md:100`). Le ticket cadeau n'est **pas** un bon au porteur : il désigne une vente précise.
- **Effort** : S pour le ticket cadeau, S pour la règle (après 07-J et 05-F).
- **Valeur** : 4/5. Le cadeau est fréquent en habillement (fêtes, Tabaski, Noël, supposé). Une règle d'échange appliquée par le système évite les disputes entre vendeuses et clientes, et la fraude à l'échange.
- **Risque** : refuser un échange que le patron aurait accepté. Le passage outre par le gérant doit être rapide.
- **Question au propriétaire** : quelle règle d'échange proposer par défaut (proposé : échange 7 jours, pas de remboursement en espèces, soldes non échangés), et le remboursement doit-il être interdit en habillement ?
- **Sources**
  - Shopify POS imprime un « gift receipt » sans prix, avec le code-barres de la commande : https://help.shopify.com/en/manual/sell-in-person/shopify-pos/receipt-management/managing-receipts?locale=en et https://community.shopify.com/t/how-to-print-receipt-without-prices-for-gift-exchanges/177728
  - La pratique locale : non vérifiée.

### 8. Les tailles de la cliente fidèle, et « nouvel arrivage dans votre taille »

- **Problème (scène).** Mme Koné achète tous les mois : robe taille 42, chaussures 39, couleurs vives. Un arrivage de Dubaï arrive. La gérante se souvient de cinq clientes, oublie les trente autres, et envoie le même message WhatsApp à tout son répertoire, ce qui lasse. L'ERP ne sait pas quelle taille porte une cliente, alors que 10-J saura la taille de chaque article vendu.
- **Métier** : habillement, et aussi les chaussures.
- **Ce qui existe**
  - `tiers.notes` en texte libre (`ci-baseline.sql:4219`).
  - CRM réduit à des notes (19-C), fiche « qui répond au comptoir » (19-H), client nommé au comptoir (19-B).
  - G1 prévient un client **pour un produit** précis.
  - Fidélité par points : plus tard (M8, `30-ce-qui-manque.md:84-100`).
  - Rien ne relie une cliente à des tailles : 0 occurrence de « mensuration » ou « pointure » dans le code (« pointure » n'apparaît que dans le banc et la fiche 12).
- **Ce qu'il faudrait**
  - **Base** : aucune table pour la version déduite. Les tailles d'une cliente se **déduisent** de ses achats (10-J : `produits.taille`, `couleur`), avec une correction manuelle facultative (`tiers_preferences` : catégorie, taille).
  - **API** : `GET /reception/:id/clientes-interessees`, qui renvoie les clientes ayant acheté ces tailles dans ces catégories depuis 12 mois.
  - **Écrans**
    - Fiche cliente : « Porte : robes 42, chaussures 39 ».
    - Après une réception : « 12 clientes portent ces tailles », avec une liste `wa.me` un par un (03-L).
- **Lots recoupés**
  - 10-J (taille), 19-B, 19-H, G1 (prévenir), M10 (messages automatiques, que cette idée n'exige pas).
  - **Ce qui est nouveau** : le ciblage par taille déduite, à la réception.
- **Effort** : S (après 10-J et 19-B).
- **Valeur** : 4/5. Une boutique d'habillement vit de ses habituées, et l'arrivage est son moment de vente (supposé). Les données sortent des ventes nommées, sans saisie de plus.
- **Risque**
  - Le consentement et le spam : un envoi un par un depuis le téléphone de la boutique, jamais en masse.
  - Une taille déduite d'un cadeau est fausse : la correction manuelle prime.
- **Question au propriétaire** : la cliente doit-elle accepter d'être prévenue (une case sur sa fiche), ou un premier achat nommé suffit-il ?
- **Sources** : non vérifié. Aucune donnée de marché trouvée sur la prospection par taille en Afrique de l'Ouest.

### 9. Retouches et commandes sur mesure : un dépôt avec une date promise

- **Problème (scène)**
  - Un pantalon vendu doit être raccourci, ou une tenue en pagne est commandée chez le tailleur de la boutique.
  - La cliente laisse l'article et paie une avance. On lui promet le vêtement pour samedi, puis on l'oublie.
  - Le jour où elle revient, personne ne sait où est le vêtement ni ce qui reste à payer.
- **Métier** : habillement (prêt-à-porter avec retouche, boutique avec atelier de couture).
- **Ce qui existe**
  - 30-C prévoit un dépôt **SAV** informatique : numéro, appareil, panne, états reçu → prêt → rendu, reçu imprimé.
  - 04-I prévoit l'acompte de commande et la mise de côté (rang 217).
  - 0 occurrence de « couture » et de « sur mesure » au sens tailleur. « Retouche » n'apparaît que comme retouche de données ou de document.
- **Ce qu'il faudrait** : généraliser 30-C plutôt que créer un second module.
  - **Base** : `sav_dossiers` devient « dépôts », avec un `type` : `sav` ou `retouche`. Les champs sont adaptés (« article » au lieu d'« appareil », « travail demandé » au lieu de « panne », mesures en texte).
  - **Argent** : l'avance est un acompte de 04-I lié au dépôt. Le travail est une ligne de service (03-I).
  - **Écrans** : la même liste « Atelier », avec les filtres « à faire aujourd'hui » et « en retard », et un message « prêt » par WhatsApp.
- **Lots recoupés** : 30-C (structure), 04-I (avance), 03-I (service).
  - **Ce qui est nouveau** : l'usage en habillement, et la décision de concevoir 30-C sans en faire un objet propre à l'informatique.
- **Effort** : S de plus que 30-C, si la décision est prise avant d'écrire 30-C.
- **Valeur** : 3/5. Le besoin est fréquent dans une boutique avec retouche, mais il se contourne avec un carnet tant que les volumes sont faibles.
- **Risque**
  - Glisser vers un atelier de confection : tissus, temps passé, stock de mercerie. Il faut refuser, comme 30-C refuse l'atelier informatique.
- **Question au propriétaire** : 30-C doit-il être conçu d'emblée comme un « dépôt » commun à l'informatique et à l'habillement, et les boutiques visées font-elles des retouches sur place ?
- **Sources** : non vérifié.

---

**Écartées (déjà couvertes)**

- **Numéros de série, garantie, dépôt SAV** : 10-K, 03-I, 30-C ; M3.
- **Reprise d'occasion** : G6.
- **Variantes taille × couleur** : 10-J.
- **Étiquette avec la taille** : 11-F.
- **Échange immédiat** : 07-J, 05-E.
- **Renvoi au fournisseur sous garantie** : 05-G, absorbé par 18-H1.
- **Configuration de PC sur mesure** : kit, plus tard (`30-ce-qui-manque.md:99`).
- **Réservation de stock** : écartée (`30-ce-qui-manque.md`, migration 078) ; la mise de côté est dans 04-I.
- **Essayage à domicile, « à condition »** : idée 5 de la nuit.
- **Soldes et prix barré** : plus tard (`30-ce-qui-manque.md:84`, `10-produits-prix.md:109-112`).
- **Fidélité par points** : M8, plus tard.
- **Anniversaire** : plus tard (`19-contacts-crm.md:85-92`).
- **Fin de saison et stock dormant** : 15-H.
- **Uniformes par taille** : plus tard (`01-devis.md:99`).
- **Proforma pour l'administration** : 01-C, G2.
- **Caractéristiques techniques** : G5.
