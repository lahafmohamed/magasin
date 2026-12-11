# Idées nouvelles : ce qu'aucun lot ne prévoit (11/12/2026)

Travail de nuit, lot W1. Lecture seule. Aucun code n'a été modifié et aucune base n'a été touchée.

**Sources lues** (checkout principal, état du 10/12) :
- `docs/plan/00-CADRAGE.md` ;
- `02-FEUILLE-DE-ROUTE.md` (les 265 lignes de lots, « Plus tard », « Lots absorbés ») ;
- `01-SUIVI.md` (questions 1 à 103) ;
- `propositions/features-gap.md` et `features-marche.md` ;
- `faits/*.md` ;
- `fiches/30-ce-qui-manque.md` ;
- les tableaux « Premier mois / Plus tard » des fiches 01, 03, 08, 10, 15, 17, 19, 20, 27.

**Code** : les chemins cités sont ceux du worktree à `a4a8af3`.

**Méthode.** Chaque idée retenue a passé deux recherches par synonymes :
- dans `docs/plan/` (`grep -rniE --include='*.md' --exclude-dir=banc`) : 0 occurrence, sauf ce qui est cité en « Lots recoupés » ;
- dans `backend/src`, `frontend/src` et `ci-baseline.sql`.

Le besoin est **supposé** partout, comme dans la fiche 30 : aucun commerçant n'a été interrogé. Aucune question ouverte n'est tranchée ici. Quand une idée dépend d'une question de `01-SUIVI.md`, son numéro est cité sans être choisi.

## En tête : top 3

1. **Monnaie due au client (n° 6, S).**
   - Elle sert les quatre métiers et chaque boutique, chaque jour.
   - Elle s'appuie sur ce qui existe déjà : espèces reçues, monnaie rendue (migration 117) et acompte client.
   - Le manque de petite monnaie est un fait de presse à Abidjan. Les articles trouvés datent toutefois de 2014 à 2020, plus une étude de 2024.
2. **Prix convenu avec un client, et le dernier prix accordé (n° 2, S puis M).**
   - Au comptoir informatique et chez le grossiste, tout se négocie.
   - Aujourd'hui, le vendeur ne voit nulle part ce qu'il a accordé la dernière fois à ce client.
   - L'étape 1 est une simple lecture des lignes de facture existantes.
3. **Fiche de fiabilité du fournisseur (n° 4, S).**
   - Les données sont déjà en base : date prévue, date réelle, écart reçu, prix payé.
   - Rien ne les rassemble par fournisseur.
   - Lecture seule, aucune migration, utile dès la première commande d'un grossiste ou d'une boutique informatique.

## 1. Déjà proposé : ne pas refaire

### Les 20 propositions du 10/12

| # | Idée | Où |
|---|---|---|
| G1 | Ventes manquées, « Prévenir à l'arrivage » | `propositions/features-gap.md` n° 1 |
| G2 | Référence de commande du client entreprise (BC, interlocuteur, objet) | `features-gap.md` n° 2 |
| G3 | Remises consenties par vendeur et par produit | `features-gap.md` n° 3 |
| G4 | Devis perdus : motif et taux de transformation | `features-gap.md` n° 4 |
| G5 | Caractéristiques techniques filtrables | `features-gap.md` n° 5 |
| G6 | Rachat et reprise d'occasion | `features-gap.md` n° 6 |
| G7 | Objectifs du mois par boutique et par vendeur | `features-gap.md` n° 7 |
| G8 | Stock en dépôt-vente (confié **par** le fournisseur) | `features-gap.md` n° 8 |
| G9 | Activité d'agent mobile money, crédit de communication | `features-gap.md` n° 9 |
| M1 | Facture prête pour la FNE (données, mentions) | `propositions/features-marche.md` n° 1 ; 03-L, 13-H |
| M2 | Envoi WhatsApp par `wa.me` | `features-marche.md` n° 2 ; 03-L, 06-H, 01-F |
| M3 | Numéros de série, garantie, dépôt SAV | `features-marche.md` n° 3 ; 10-K, 03-I, 30-C |
| M4 | Import Excel du catalogue et des soldes de départ | `features-marche.md` n° 4 ; 10-G, 19-G |
| M5 | Rapprochement mobile money avec le relevé de l'opérateur | `features-marche.md` n° 5 ; 04-H |
| M6 | Certification FNE par l'API de la DGI | `features-marche.md` n° 6 |
| M7 | Paiement Wave par lien ou QR, confirmé automatiquement | `features-marche.md` n° 7 |
| M8 | Fidélité par points | `features-marche.md` n° 8 ; fiche 30 §6 (plus tard) |
| M9 | Catalogue en ligne et commande WhatsApp | `features-marche.md` n° 9 ; fiche 30 §6 |
| M10 | Messages automatiques (WhatsApp Cloud, SMS Orange) | `features-marche.md` n° 10 |
| M11 | QR marchand interopérable PI-SPI | `features-marche.md` n° 11 |

### Déjà écartées ou classées « Plus tard » (les idées ci-dessous n'y retombent pas)

| Sujet | Renvoi |
|---|---|
| Échéancier, facture récurrente, contrats de maintenance | `03-factures.md:115-122`, `19-contacts-crm.md:89` |
| Prêt d'appareil, bon d'achat au porteur | `05-retours-avoirs.md:99-100` |
| Chèques à date de valeur, tontine, loyer prévu | `21-tresorerie.md:114-116` |
| Alertes poussées, heures de pointe | `23-tableau-bord-rapports.md:103`, `29-mobile-hors-ligne.md:101` |
| Réassort automatique, demande de boutique à boutique | `13-emplacements-transferts.md:87`, `14-demandes.md:108` |
| Liste de prix WhatsApp, formules de prix, photo produit | `10-produits-prix.md:109-121` |
| Classement des vendeuses, primes au tonnage, pointage, congés | `20-employes-paie.md:101-106`, `:209` |
| Fidélité, promotions, kits, coursier, devises, budget, réservation, SMS, consignes | `30-ce-qui-manque.md:84-100` |
| Plusieurs fournisseurs par produit, minimum de commande | `16-commandes-fournisseur.md:86-90` |
| Lots et « premier périmé » | `17-receptions.md:90` (plus tard) ; 17-I (date de péremption à l'arrivée, rang 258) |

## 2. Idées nouvelles

Douze idées. La grille de chaque fiche : problème, métier, ce qui existe (vérifié par recherche), ce qu'il faudrait, lots recoupés, effort, risque, question au propriétaire.

### 1. Prix de vente par boutique

- **Problème.** Le même chargeur ne se vend pas au même prix au Plateau et à Yopougon : loyer, clientèle, concurrence du quartier. Aujourd'hui, un produit a un seul prix. Le gérant de la boutique moins chère remise donc à chaque vente, ce qui fausse le rapport des remises (G3) et le plancher (10-C).
- **Métier.** Tous, à partir de deux boutiques. Inutile au magasin unique, qui ne doit rien en voir (cadrage, « Taille »).
- **Ce qui existe.**
  - `backend/src/db/ci-baseline.sql:3497` : `produits.prix_vente`, un seul prix.
  - `ci-baseline.sql:4055` (table `stock_par_location`) : quantité, valeur et CMP par emplacement, mais aucun prix.
  - `backend/src/services/FactureService.ts:570` et `:590` : le prix catalogue d'une vente est lu dans `produits.prix_vente`, sans emplacement.
  - Recherche « prix par boutique » dans le plan : la seule occurrence est le prix d'**abonnement** d'Odoo (`28-deploiement-demo.md:104`).
- **Ce qu'il faudrait.**
  - **Base** : `produit_prix_emplacement(produit_id, location_id, prix_vente)`. Le prix de la boutique s'il existe, sinon celui du produit.
  - **API** : une seule fonction de résolution du prix catalogue, appelée par la facture, le devis, la vente comptoir et les étiquettes (11-H, réimprimer les prix changés).
  - **Écran** : onglet « Prix par boutique » de la fiche produit (10-D), caché sous deux boutiques.
- **Lots recoupés.**
  - 10-H : `resolvePrix(produit, conditionnement, quantité, client)` doit gagner l'emplacement. **À concevoir avec 10-H** pour n'avoir qu'une résolution.
  - 10-C : le plancher par boutique ?
  - 11-H : étiquettes par boutique.
  - 13-F : rien à l'écran pour un seul magasin.
- **Effort.** M (une table, la résolution, un onglet, les étiquettes).
- **Risque.**
  - Deux sources de prix à garder justes.
  - Le devis fait dans une boutique et livré depuis le dépôt (02-G) doit garder le prix de la boutique qui vend, jamais celui du site qui livre.
- **Question au propriétaire.** Un même article se vend-il à des prix différents selon la boutique, chez le premier client à plusieurs sites ? Si oui, le plancher est-il aussi par boutique ?

### 2. Prix convenu avec un client, et le dernier prix accordé

- **Problème.** « La dernière fois vous m'avez fait 82 000. » Le vendeur ne peut pas le vérifier sans fouiller les factures. Une entreprise ou un revendeur fidèle obtient parfois un prix convenu pour un temps (« 4 500 le toner jusqu'au 31/03 »). Aujourd'hui, on le retient de tête, et chaque vendeur fait un prix différent.
- **Métier.** Informatique (entreprises, écoles), grossiste (revendeurs). Peu utile en habillement.
- **Ce qui existe.**
  - Les lignes de facture gardent le prix vendu (`ci-baseline.sql:2377`, table `document_lignes`).
  - `backend/src/services/DevisService.ts:143-147` compare déjà prix du devis et prix catalogue.
  - Rien ne lit « le dernier prix de ce produit pour ce client ».
  - 16-H fait exactement cela, mais côté **fournisseur** (`02-FEUILLE-DE-ROUTE.md`, rang 253).
  - 10-H prévoit un **niveau** de tarif par client (`tiers.niveau_tarif`), mais pas un prix par client et par produit.
  - Recherche « prix convenu / spécial / accordé » : 0 occurrence dans le plan, hors dépôt-vente (G8).
- **Ce qu'il faudrait.**
  - **Étape 1 (S), sans migration.** Sur la ligne de vente, une fois le client nommé : « Dernier prix pour ce client : 82 000 le 12/10 (FAC-2026-00412) ».
    - Lecture des lignes de factures non annulées.
    - Réservé aux rôles qui voient ce client (question 65).
  - **Étape 2 (M).** Table `prix_convenus(tiers_id, produit_id, prix, du, au, cree_par)`, saisie par le gérant. Ce prix devient le prix proposé, et le plancher (10-C) ne s'applique pas en dessous du prix convenu. Le geste est tracé au journal (`AuditService.trace`).
- **Lots recoupés.**
  - 10-H : niveaux de tarif ; le prix convenu passe avant le niveau.
  - 10-C et 03-E : plancher.
  - 19-H : « fiche qui répond au comptoir ».
  - 19-B : nommer le client au comptoir.
  - G3 : une remise sous le prix convenu n'en est pas une.
- **Effort.** S (étape 1), M (étape 2).
- **Risque.**
  - Fuite de prix entre clients : le vendeur ne doit voir que le client en cours.
  - Un prix convenu périmé qui reste appliqué : il faut une date de fin obligatoire.
- **Question au propriétaire.** Le caissier et le vendeur voient-ils le dernier prix accordé (cela rejoint la question 65) ? Un prix convenu peut-il descendre sous le plancher sans l'accord du gérant ?

### 3. Ristourne du fournisseur (remise de fin d'année sur volume)

- **Problème.** Distributeurs et grossistes promettent souvent une remise sur le volume acheté dans l'année ou le trimestre, versée en avoir ou en marchandise. Le patron ne sait pas où il en est (« encore 2 M d'achats pour passer à 3 % »). Quand l'avoir arrive, il ne baisse ni la dette, ni le coût, ni la marge de façon juste. Pratique **supposée** : aucune source trouvée pour la Côte d'Ivoire.
- **Métier.** Grossiste, informatique (distributeurs de marques). Faible ailleurs.
- **Ce qui existe.**
  - Achats par fournisseur : `factures_fournisseur` (`ci-baseline.sql:2711`), réceptions.
  - Aucun accord de remise. La seule « ristourne » du code est le compte de **vente** 708 du plan comptable (`backend/src/db/069_plan_comptable.sql:105`), sans usage côté achat.
  - Pas d'avoir fournisseur avant 18-H.
  - Recherche « ristourne / remise de fin / RFA / remise sur volume » : 0 occurrence dans le plan.
- **Ce qu'il faudrait.**
  - **Étape 1 (S).** Table `accords_fournisseur(tiers_id, du, au, paliers jsonb, base 'achats_factures')`. Une carte sur la fiche fournisseur : « Acheté 18,2 M sur 20 M, palier 2 % à 1,8 M près, remise estimée 364 000 ». Lecture seule.
  - **Étape 2 (M), après 18-H.** La remise reçue est un avoir fournisseur qui baisse la dette. Son effet sur le coût moyen (stock encore là contre stock vendu) suit la règle des frais d'approche (17-H, étape 2, `17-receptions.md:173`), en sens inverse.
- **Lots recoupés.**
  - 18-H1/H2 : retour fournisseur et avoir.
  - 17-H : répartition sur le stock présent.
  - 22-D : journal des achats.
  - 16-A : la dette naît de la facture.
- **Effort.** S (suivi), M (avoir et coût).
- **Risque.**
  - Le coût moyen (126, 15-C) : une remise qui baisse un stock déjà vendu ne doit pas créer de réévaluation fausse.
  - Mettre l'étape 2 sous `verifier-base.mjs`.
- **Question au propriétaire.** Les fournisseurs des premiers clients accordent-ils des remises de fin d'année ? Sur quoi : montant acheté, quantité, ou par marque ?

### 4. Fiche de fiabilité du fournisseur

- **Problème.** Le gérant choisit entre deux fournisseurs au prix, sans voir que l'un livre avec dix jours de retard et un carton manquant sur trois. Le réapprovisionnement (16-F) calcule une quantité sans tenir compte du délai réel du fournisseur.
- **Métier.** Grossiste, informatique (imports) ; boutique à plusieurs fournisseurs.
- **Ce qui existe.** Toutes les données sont en base :
  - `commandes_fournisseur.date_livraison_prevue` et `date_livraison_reelle` (`ci-baseline.sql:1646-1647`), cette dernière posée par `backend/src/services/CommandeService.ts:135` ;
  - écart par ligne de réception (`backend/src/services/ReceptionService.ts:404`) ;
  - un `ecart_moyen` global, qui n'est pas calculé par fournisseur (`ReceptionService.ts:608`) ;
  - prix payé par réception.
  
  17-E montre les écarts **réception par réception**. Aucun lot ne les cumule par fournisseur. Recherche « délai réel / ponctualité / performance fournisseur » : 0 occurrence dans le plan.
- **Ce qu'il faudrait.** Lecture seule, sans migration.
  - Un bloc « Fiabilité » sur la fiche fournisseur, sur 6 ou 12 mois : délai moyen et pire délai, part des commandes livrées complètes, manquants et casse (avec 17-F), évolution du prix d'achat des 5 articles les plus achetés.
  - Route `GET /tiers/:id/fiabilite-fournisseur` (gérant, admin).
  - Plus tard, le délai moyen sert de couverture à 16-F.
- **Lots recoupés.**
  - 17-E : écarts par réception.
  - 17-F : casse et refus.
  - 16-H : dernier prix.
  - 16-F : quantité proposée.
  - 19-D : liste des contacts, côté client seulement.
- **Effort.** S.
- **Risque.**
  - `date_livraison_reelle` n'est posée qu'à la réception complète : il faut mesurer le délai sur la **première** réception.
  - Une commande sans date prévue est exclue, et la page le dit.
- **Question au propriétaire.** Utile dès le premier client, ou seulement avec plusieurs fournisseurs pour un même article (classé « plus tard », `16-commandes-fournisseur.md:90`) ?

### 5. Marchandise sortie sans être vendue (« à condition », revendeur, essai)

- **Problème.** C'est l'inverse du dépôt-vente G8 : ici, c'est **la boutique** qui confie. Le grossiste remet 20 cartons à un revendeur qui paiera ce qu'il aura vendu. La boutique d'habillement laisse une cliente emporter trois robes « à condition ». L'informatique prête un écran à une entreprise pour essai. Aujourd'hui, il n'y a que deux voies : vendre à crédit (dette fictive, chiffre d'affaires gonflé, plafond 06-A dépassé) ou ne rien noter (stock faux, vol possible). Pratique **supposée**.
- **Métier.** Grossiste et demi-gros (revendeurs), habillement, informatique.
- **Ce qui existe.**
  - `stock_locations.location_type` n'admet que `depot`, `magasin`, `defectueux` (`ci-baseline.sql:9600-9603`).
  - `backend/src/services/StockLocationService.ts:29` : la création n'accepte que `magasin` ou `depot`.
  - Les transferts (13-E) déplacent entre sites de la boutique, jamais vers un tiers.
  - Recherche « confié / à condition / à l'essai / ambulant » : seule G8 (sens inverse) dans le plan ; rien dans le code.
- **Ce qu'il faudrait.**
  - Une pièce « Sortie confiée » : client, articles, prix convenu, date de retour.
  - Le stock passe dans un emplacement « Chez les clients », hors stock vendable comme le Défectueux (`stock_vendable()`, lot 05-C/2).
  - Au retour, en une fiche : ce qui revient rentre, ce qui est gardé devient une vente (facture avec le prix convenu), ce qui manque devient une vente ou une perte, au choix du gérant.
  - Liste « Confié, à récupérer » avec l'âge de chaque sortie.
- **Lots recoupés.**
  - G8 : même mécanique de stock hors propriété, en miroir.
  - 05-C/2 : emplacement non vendable.
  - 13-E : expédier puis réceptionner.
  - 06-A : la sortie confiée n'est pas un crédit.
  - 04-I : mise de côté.
- **Effort.** M (pièce, emplacement, conversion en vente).
- **Risque.**
  - Le stock « chez les clients » doit rester dans la valeur du stock (il nous appartient) tout en restant hors du vendable.
  - C'est une nouvelle définition à ajouter à `valeur_stock_au_cout()` et à `verifier-base.mjs`.
- **Question au propriétaire.** Les premiers clients confient-ils de la marchandise ? Le revendeur paie-t-il au prix de gros (10-H) ou à un prix fixé à la sortie ?

### 6. Monnaie due au client

- **Problème.** « Ya pas monnaie. » Un client paie 10 000 pour 9 750 et la caisse n'a pas de pièces. Le caissier rend un bonbon, arrondit en perdant 250 sans trace, ou note « je vous dois 250 » sur un bout de papier. Le soir, l'écart de caisse n'est pas expliqué, et le client ne retrouve jamais ses 250.
- **Métier.** Tous, au comptoir, surtout l'alimentaire et la vente générale.
- **Ce qui existe.**
  - La vente comptoir enregistre `especes_recues` et `monnaie_rendue` (`ci-baseline.sql:2647-2648`, migration 117). Elle calcule la monnaie (`backend/src/services/VenteComptoirService.ts:126-131`) et l'affiche (`frontend/src/pages/VenteComptoir.tsx:241`, `:683`).
  - Mais la monnaie est **toujours** supposée rendue.
  - L'acompte client existe et passe par la caisse (`backend/src/services/AcompteService.ts:161`, lot 04-E).
  - Recherche « monnaie due / pas de monnaie / petite monnaie » : 0 occurrence dans le plan. Le mot « monnaie » n'y désigne que la monnaie rendue.
- **Ce qu'il faudrait.**
  - Une case « Monnaie non rendue » sur l'écran d'encaissement.
  - Les espèces reçues entrent en entier. Le reste devient une **avance du client** du même montant, rattachée à la vente : un acompte client sans nouvel encaissement, puisque l'argent est déjà dans le tiroir.
  - Un client nommé retrouve son avance à la vente suivante (proposée, jamais déduite d'office : 04-B). Pour le Client comptoir, le ticket imprime un bon de monnaie numéroté, à présenter.
  - La clôture explique l'écart : « dont 1 250 F de monnaie due ».
- **Lots recoupés.**
  - 04-B : l'acompte se propose.
  - 08-C : clôture.
  - 27-F : ticket.
  - 19-B : client nommé.
  - La question 17 (manquant de caisse : simple constat) n'est pas touchée : ici, l'argent n'a pas disparu, il est dû.
- **Effort.** S pour le client nommé. M avec le bon au porteur du Client comptoir, qui rejoint le « bon d'achat au porteur » classé plus tard (`05-retours-avoirs.md:100`).
- **Risque.**
  - Le bon au porteur peut se recopier : il faut un numéro unique, un usage unique et un code-barres (27-F).
  - Ne pas faire de la monnaie due un moyen de fidélité.
- **Faits.** Le manque de petite monnaie à Abidjan, les clients forcés d'acheter des bonbons ou des mouchoirs et le trafic de pièces sont décrits par la presse. Les articles trouvés datent de 2014, 2016, 2019 et 2020, plus une étude de 2024 sur Daloa. **Aucune source sur 2025-2026 : non vérifié pour aujourd'hui.** (extraits de recherche, pages non ouvertes, recherche du 11/12/2026)
  - https://connectionivoirienne.net/2014/08/15/cote-divoire-petite-monnaie-piece-rare-abidjan-reportage/
  - https://afrique.le360.ma/cote-divoire-senegal-gabon/economie/2020/06/15/30871-zones-franc-cfa-voici-pourquoi-la-petite-monnaie-disparu-30871/
  - https://news.abidjan.net/articles/419568/enquete-abidjan-pourquoi-la-petite-monnaie-se-fait-rare
  - https://doaj.org/article/fc0a7d1b28fa4b9c93b266cbe4e5a816 (Akofena, septembre 2024)
- **Question au propriétaire.** Le manque de monnaie est-il encore fréquent chez les premiers clients ? Monnaie due au Client comptoir sous forme de bon, ou seulement à un client nommé ?

### 7. Achats du personnel à crédit

- **Problème.** La vendeuse prend un téléphone ou des articles « à payer à la fin du mois ». Aujourd'hui, elle devient un client à crédit (souvent refusé, puisque le plafond est à 0 par défaut, 06-A), ou bien l'achat est noté sur un cahier et retenu de tête sur le salaire. La dette n'apparaît pas sur le bulletin, et la paie et la dette se contredisent.
- **Métier.** Tous, de 2 à 20 employés.
- **Ce qui existe.**
  - `employes` (`ci-baseline.sql:2474`) n'est relié à aucun contact `tiers`.
  - Le bulletin a une colonne `deductions` (`ci-baseline.sql:3362`) qui baisse le net (`backend/src/services/PayrollService.ts:80-84`).
  - 20-C prévoit des lignes « Avance, prime, retenue » avec motif, mais sans lien avec une vente.
  - Recherche « achat du personnel / employé client » : 0 occurrence dans le plan (`01-SUIVI.md:192` ne parle que d'avance et de retenue).
- **Ce qu'il faudrait.**
  - Un employé peut être rattaché à son contact client (`employes.tiers_id`).
  - Une vente à crédit à un employé est autorisée dans un plafond « personnel » fixé par l'admin.
  - À la paie, une ligne « Achat du personnel » propose (sans l'imposer) de retenir tout ou partie de la dette, dans une limite par paie. La retenue écrit un paiement de la facture, de mode `retenue_salaire`, sans argent ni caisse, comme la déduction d'avoir (05-B), et donc hors des encaissements (23-C).
- **Lots recoupés.** 20-C (lignes de bulletin), 20-A (payer un salaire sort l'argent), 06-A (crédit accordé), 05-B (règlement sans argent), 23-C.
- **Effort.** M.
- **Risque.**
  - **Juridique, non vérifié.** La loi ivoirienne sur les retenues sur salaire et la quotité saisissable n'a pas été trouvée (Loi n° 2015-532 portant Code du travail, passage sur les retenues non lu). Le droit français interdit la retenue pour « fournitures diverses » (art. L3251-1) : ce n'est **pas** transposable, et c'est une raison de demander. Recherche du 11/12/2026, extraits seulement :
    - https://www.uvci.online/portail/externes/documents/textes_officiels/Le_code_du_travail_ivoirien_-_20251.pdf
    - https://travail-industrie.com/code-du-travail/l3251-1
  - Ne pas confondre avec un manquant de caisse, qui reste un simple constat (question 17).
- **Question au propriétaire.** Le personnel achète-t-il à crédit ? Peut-on le retenir sur salaire, avec quelle limite (à faire valider par un juriste ou le cabinet) ?

### 8. Apporteur d'affaires (commission hors personnel)

- **Problème.** En informatique, une grosse commande d'entreprise arrive souvent par un intermédiaire : un technicien, l'informaticien de l'entreprise, un démarcheur. Il touche un pourcentage. Aujourd'hui, ce versement sort du tiroir en « autre sortie », sans lien avec la vente. La marge de l'affaire est donc fausse, et personne ne sait combien on doit encore à qui. Pratique **supposée**.
- **Métier.** Informatique surtout, et grossiste (intermédiaire vers les cantines et les ONG).
- **Ce qui existe.**
  - `commissions_ventes.employe_id` est obligatoire (`ci-baseline.sql:1683`).
  - Le trigger `enregistrer_commission_vente()` (`ci-baseline.sql:539`) ne cherche que des employés.
  - Aucun contact ne peut toucher une commission.
  - Recherche « apporteur / démarcheur / intermédiaire » : 0 occurrence dans le plan comme dans le code.
- **Ce qu'il faudrait.**
  - Sur un devis ou une facture : « Apporté par » (un contact) et un taux ou un montant.
  - La commission est due quand la facture est **payée** (choix à faire, voir la question 88 pour les vendeurs), et reprise au retour (comme 20-B2).
  - Une liste « Commissions à verser » ; le versement est une sortie d'argent liée (09-F).
  - La marge de l'affaire (05-D) déduit la commission.
- **Lots recoupés.** 20-B1/B2 (commission du vendeur), 09-F (sortie d'argent), 23-G1 (rapports de ventes), G2 (BC du client entreprise).
- **Effort.** M.
- **Risque.**
  - Pratique sensible (rétrocommission auprès de l'acheteur d'une administration).
  - Le pourcentage ne doit pas s'imprimer sur la facture du client, et il doit rester invisible pour le vendeur.
- **Question au propriétaire.** Les premiers clients informatiques paient-ils des apporteurs ? Faut-il les suivre dans l'ERP, ou est-ce volontairement hors des livres ?

### 9. Papiers de l'entreprise et leurs dates de fin

- **Problème.** Pour répondre à une administration ou à une grande entreprise, la boutique informatique joint une attestation de régularité fiscale, une attestation CNPS, le RCCM et la DFE. Certaines expirent (durée **non vérifiée**). On s'en aperçoit le jour du dépôt de l'offre. Il en va de même pour le bail, l'assurance et la patente (dépense « taxes et patente » absente, `09-depenses.md:125`).
- **Métier.** Informatique (proformas d'administration, `01-devis.md:15`), grossiste (ONG, cantines).
- **Ce qui existe.**
  - `company_settings` garde `nif`, `rc`, `ai`, `cb` (`ci-baseline.sql:1726-1729`), sans date ni fichier.
  - Les pièces jointes n'acceptent que des pièces commerciales (`backend/src/services/AttachmentService.ts:6-8` : facture, commande, tiers, employé, devis, avoir, dépense…), pas l'entreprise elle-même.
  - Recherche « attestation / patente / régularité fiscale » dans le plan : seulement les conditions d'agrément de l'**éditeur** (`faits/fne.md:45`) et la catégorie de dépense.
- **Ce qu'il faudrait.**
  - Une page « Papiers de l'entreprise » (admin) : type, numéro, date de fin, fichier (pièce jointe d'un nouveau type `entreprise`).
  - Une alerte à J-30 sur l'accueil du patron (23-E).
  - Un bouton « Dossier » qui joint en un PDF la proforma (01-C) et les papiers valides.
- **Lots recoupés.** 25-H (identité ivoirienne), 26-E (pièces jointes là où il y a du papier), 01-C (proforma présentable), 23-E (accueil du patron).
- **Effort.** S (page et alerte), M avec le dossier en un PDF.
- **Risque.**
  - Faible. Ne pas en faire une gestion documentaire.
  - Les documents sont sensibles : réservés à l'admin et au gérant, et jamais dans la démo.
- **Question au propriétaire.** Les premiers clients répondent-ils à des appels d'offres ou à des administrations ? Quels papiers leur sont demandés ?

### 10. Contrôle à l'enlèvement : « payé à la caisse, retiré au magasin »

- **Problème.** Chez le demi-grossiste, le client paie à la caisse puis va chercher ses sacs ou ses cartons au magasin ou à l'arrière-cour, parfois en plusieurs fois. Le magasinier ne sait pas ce qui a déjà été enlevé. Un même ticket peut servir deux fois, ou un client repasser « oublié un carton ». Pratique **supposée**.
- **Métier.** Grossiste, alimentaire demi-gros ; informatique avec dépôt.
- **Ce qui existe.**
  - La facture sort le stock à la vente. Il n'existe pas d'état « payé, pas encore enlevé ».
  - 02-G (livrer depuis le dépôt) passe par un bon de livraison, trop lourd pour un ticket comptoir.
  - 27-F prévoit le code-barres du numéro sur le ticket, mais pour la réimpression et le retour.
  - Recherche « enlèvement / retrait au dépôt / contrôle à la sortie » : 0 occurrence dans le plan comme dans le code.
- **Ce qu'il faudrait.**
  - Le magasinier (rôle dépôt, quantités seules) scanne le ticket et voit les lignes et le reste à enlever. Il pointe ce qui part. Un ticket entièrement enlevé est refusé au second scan.
  - **Étape 1** : contrôle seul. Le stock sort toujours à la vente, comme aujourd'hui.
  - **Étape 2**, si le propriétaire le veut : le stock sort à l'enlèvement, depuis le site qui remet, comme 02-G.
- **Lots recoupés.** 27-F (code-barres du ticket), 02-G (sortie depuis le dépôt), 04-I (retrait différé, mise de côté), 29-E (caméra comme lecteur), 24-H (rôles).
- **Effort.** M (étape 1).
- **Risque.**
  - L'étape 2 touche au cœur du stock (`stock_par_location`, mouvement après le stock, 15-C). Ne pas la faire sans 02-G.
  - Au comptoir, il ne faut pas ajouter de geste au caissier.
- **Question au propriétaire.** Chez le premier grossiste, la marchandise est-elle remise à la caisse ou ailleurs ? Le pointage doit-il bloquer ou seulement avertir ?

### 11. Espace d'entraînement sur son propre catalogue

- **Problème.** Une nouvelle vendeuse apprend sur la vraie caisse. Ses ventes d'essai faussent le stock et le tiroir, puis on les annule, ce qui laisse des trous de numéro (question 93) et des lignes au journal. La démo par métier (28-G2) sert aux prospects : ce n'est ni son catalogue, ni ses prix, ni son écran.
- **Métier.** Tous. Le turnover des vendeurs est supposé.
- **Ce qui existe.**
  - Une base se marque « démo » (`company_settings.mode_demo`, `ci-baseline.sql:1736`, migration 114).
  - `backend/seed-hitek-demo.mjs` vide et remplit une base marquée.
  - `deploy/provision-client.sh` (option `--demo`) et `deploy/reset-demo.sh` remettent à neuf chaque nuit.
  - Rien ne copie le **catalogue d'un client** dans une base d'entraînement.
  - Recherche « entraînement / s'exercer » : 0 occurrence dans le plan. « Aide et formation » y renvoie aux **guides** de 30-A (`30-ce-qui-manque.md:94`), pas à un lieu pour pratiquer.
- **Ce qu'il faudrait.**
  - Par client, une seconde instance marquée démo, remise à neuf chaque nuit avec le catalogue, les prix, les boutiques et les comptes du client, mais sans clients, ventes ni argent réels.
  - Un bandeau rouge permanent « Entraînement : rien n'est réel ».
  - Un lien « S'entraîner » dans le menu d'aide (30-A).
  - Côté outillage, un `export-catalogue` et un `seed-entrainement` à ajouter à `deploy/`.
- **Lots recoupés.** 28-G2 (démos par métier, remise à neuf), 30-A (aide), 28-F (installer un client), 10-G (export du catalogue, réutilisable).
- **Effort.** M.
- **Risque.**
  - **Coût serveur** : une base et un processus de plus par client.
  - **Confusion** : vendre pour de vrai dans l'espace d'entraînement. Il faut un bandeau, une autre adresse et une autre couleur.
  - **Données** : jamais de contacts réels copiés (question 66).
- **Question au propriétaire.** Un espace d'entraînement est-il compris dans l'abonnement, ou proposé à part ? Remis à neuf chaque nuit, ou à la demande ?

### 12. Stand temporaire : foire, rentrée scolaire, salon

- **Problème.** Une boutique tient un stand quelques jours (foire, salon, rentrée scolaire, marché du samedi). Aujourd'hui, il faudrait créer une boutique, ce qui crée aussi sa caisse et son Défectueux, lui transférer du stock, puis la fermer : six écrans. Le patron ne voit pas non plus le bilan du stand (vendu, marge, frais de place, invendus revenus). Besoin **supposé**.
- **Métier.** Habillement, vente générale, informatique (salons) ; papeterie à la rentrée (supposé).
- **Ce qui existe.**
  - Créer un emplacement « magasin » crée sa caisse (`trg_sync_magasin_caisse`, `ci-baseline.sql:8774`, migration 115) et son Défectueux (migration 140).
  - Les transferts en deux temps existent (13-E/1).
  - 13-G prévoit de fermer et rouvrir un site depuis l'écran.
  - Recherche « foire / stand / rentrée scolaire / éphémère » : 0 occurrence dans le plan.
- **Ce qu'il faudrait.**
  - Un assistant « Ouvrir un stand » : nom, dates, boutique d'attache, articles et quantités emportés. Il produit une boutique temporaire, sa caisse et un transfert.
  - Un assistant « Fermer le stand » : transfert retour des invendus, clôture de caisse, remise de l'argent (08-B), fermeture du site (13-G).
  - Une page « Bilan du stand » : vendu, marge (`ventes_nettes`), sorties d'argent du stand (place, transport), manquants.
- **Lots recoupés.** 13-G (fermer, rouvrir), 13-E (transferts), 08-B (fonds et remise), 23-E et 23-H (chiffres par boutique), 13-F (rien à l'écran pour un seul magasin : le stand ne doit pas faire basculer l'écran en mode « plusieurs sites » au-delà de sa durée).
- **Effort.** M. C'est surtout de l'assemblage de lots existants.
- **Risque.**
  - Le Défectueux créé avec la boutique : c'est un emplacement de plus à fermer.
  - Un stand sans réseau dépend de 29-G (vente hors ligne, plus tard).
- **Question au propriétaire.** Les premiers clients vendent-ils hors de leurs boutiques ? Combien de fois par an ?

## 3. Tableau valeur / effort

| # | Idée | Valeur (supposée) | Effort | Migration | Dépend de |
|---|---|---|---|---|---|
| 6 | Monnaie due au client | Forte, tous | S (puis M) | oui (lien de l'avance à la vente) | 04-B, 08-C |
| 2 | Prix convenu, dernier prix accordé | Forte (informatique, grossiste) | S puis M | étape 2 | 19-B, 10-C |
| 4 | Fiabilité du fournisseur | Moyenne-forte (grossiste, informatique) | S | non | 17-E |
| 9 | Papiers de l'entreprise | Moyenne (informatique B2G) | S puis M | oui | 25-H, 26-E |
| 1 | Prix par boutique | Forte, à partir de 2 boutiques | M | oui | 10-H, 10-C |
| 5 | Marchandise confiée | Moyenne-forte (grossiste, habillement) | M | oui | 05-C/2, 13-E |
| 7 | Achats du personnel | Moyenne, tous | M | oui | 20-C, 20-A, 06-A |
| 10 | Contrôle à l'enlèvement | Moyenne (grossiste) | M | oui | 27-F, 02-G |
| 8 | Apporteur d'affaires | Moyenne (informatique) | M | oui | 20-B, 09-F |
| 3 | Ristourne fournisseur | Moyenne (grossiste, informatique) | S puis M | oui | 18-H, 17-H |
| 11 | Espace d'entraînement | Moyenne, tous | M | non (outillage) | 28-G2, 30-A |
| 12 | Stand temporaire | Basse à moyenne | M | non | 13-G, 13-E |

Classement de lecture : les S à données déjà en base d'abord (4, 2 étape 1), puis la monnaie due, la seule idée utile chaque jour à tous les métiers. Aucun de ces lots ne passe avant les erreurs d'argent ou de stock (cadrage, ordre de priorité 1).

## 4. Pistes examinées et écartées

| Piste (du plan de la nuit ou de la recherche) | Pourquoi écartée |
|---|---|
| Lots, péremption | 17-I (rang 258) ; « lots, premier périmé » plus tard (`17-receptions.md:90`) ; lots et séries retirés par décision (migration 085) |
| Kits, PC monté, panier garni, liste scolaire | Fiche 30 §6 : plus tard (`30-ce-qui-manque.md:99`) |
| Soldes de saison, prix barré | Fiche 30 §6 (`:84`) ; `10-produits-prix.md` (« Prix barré et soldes », plus tard) |
| Bons d'achat | `05-retours-avoirs.md:100` (bon au porteur, plus tard) ; la monnaie due (n° 6) n'en reprend que le cas « monnaie » |
| Livraison à domicile, coursier | Fiche 30 §6 (`:88`) ; question 6 de la fiche 30 |
| Contrats de maintenance IT | `03-factures.md:119`, `19-contacts-crm.md:89` (plus tard) |
| Hausse de prix fournisseur | 16-H (dernier prix), 17-J (nouveau prix de vente proposé), 11-H (réimprimer les prix changés) |
| Comparaison entre boutiques | 23-E (une ligne par boutique), 23-H (résultat par boutique), 15-F |
| Accès du patron à distance | 23-E, 08-L (rapport du soir), 29-I (écran d'accueil) ; l'accord à distance est la question 6 de la fiche 24 (`24-utilisateurs-roles.md:203`), à ne pas trancher |
| Clients qui ne reviennent plus | 19-D, filtre « Ne revient plus » (`19-contacts-crm.md:133`) |
| Frais des opérateurs mobile money | 21-D (absorbé par 13-H et 21-C) ; nature « frais opérateur » (09-E) |
| Suivi d'un conteneur, transitaire | 17-H (frais d'approche, `17-receptions.md:173`) ; « Arrivée prévue le » (`16-commandes-fournisseur.md:160`) |
| Timbre de quittance, AIRSI | Données FNE de 03-L (`faits/fne.md:46`, `:67`) |
| Saisir après coup les ventes du cahier (coupure de courant) | Variante de 29-G (`vendue_le`, `29-mobile-hors-ligne.md:174`), plus tard (question 99) |
| Manquant de caisse retenu au caissier | Question 17 tranchée : simple constat |
| Perte d'inventaire imputée à un employé | Question 7 de la fiche 12, ouverte (`02-FEUILLE-DE-ROUTE.md:794`) |
| Extension de garantie vendue | Ligne de service (03-I) et garantie (10-K) ; aucun besoin propre démontré |

## 5. Non vérifié

- **Tous les besoins** : aucun commerçant interrogé.
- **Petite monnaie** : sources de 2014 à 2020, plus une étude de 2024 limitée à Daloa ; rien sur 2025-2026.
- **Retenue sur salaire** : le droit ivoirien n'a pas été lu (seul un PDF du Code du travail de 2015 a été trouvé, sans le passage) ; la quotité saisissable est inconnue.
- **Papiers d'entreprise** : la liste des pièces exigées par les administrations ivoiriennes et leurs durées de validité.
- **Pratiques de marché** : ristourne des distributeurs en Côte d'Ivoire, apporteurs d'affaires, enlèvement séparé chez le demi-grossiste, marchandise « à condition ».
- **Coût d'une seconde instance par client** (espace d'entraînement) sur le serveur actuel.
