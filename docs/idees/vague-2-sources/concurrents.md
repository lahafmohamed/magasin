# Idées vues chez les concurrents (vague 2, 11/12/2026)

**Angle.** Les applis de gestion et de caisse vendues aux commerçants d'Afrique, et quelques grands POS pour PME. Je complète l'étude existante `docs/plan/faits/concurrents.md` (25/11/2026) sans la refaire. Elle note en ligne 249 que les fonctions détaillées des applis locales n'avaient pas été lues. Ce fichier part de là.

**Méthode.**
- Pages ouvertes (WebFetch, 11/12/2026) :
  - Digicaisse (Osiris) ;
  - Proboutik (WeAreTech) ;
  - Weebi (WeAreTech) ;
  - fiche App Store de Bumpa ;
  - page d'accueil d'OkCredit ;
  - MDN Contact Picker ;
  - page Square Retail (menus seulement).
- Le reste vient d'extraits de recherche, signalés comme tels.
- Kolonell et iambeezy sont écartés, comme dans `faits/` (ils vendent leurs services).
- Chaque idée a été cherchée (grep) dans `docs/plan/` (hors `banc`), dans `propositions/` et dans le fichier de la nuit (`mp-nuit-integration/docs/idees/2026-12-11-propositions.md`). Elle a aussi été cherchée dans `backend/src`, `frontend/src` et `ci-baseline.sql`.
- Aucun commerçant n'a été interrogé : tous les besoins sont **supposés**.

---

## 1. Canal de vente : boutique, WhatsApp, Facebook, TikTok, téléphone

- **Problème.** Une boutique d'habillement poste ses nouveautés sur WhatsApp et en direct sur TikTok. Elle reçoit des commandes par message et en vend aussi au comptoir. La patronne paie un « sponsor » Facebook de 20 000 F et ne sait pas ce qu'il a rapporté. Elle ne sait pas non plus si le direct du samedi fait plus que le comptoir.
- **Métier.** Habillement en premier, puis général et informatique (ventes au téléphone). Faible en alimentaire de quartier.
- **Ce qui existe.**
  - La facture n'a aucun champ de provenance. La table `factures` de `backend/src/db/ci-baseline.sql` (vers la ligne 2645) porte `cle_vente` et `facture_origine_id`, rien d'autre de ce genre. Une recherche de `canal|origine_vente|source_vente|provenance` dans la baseline ne donne rien. Le seul `source` voisin est `audit_log.source` (écran ou API, migration 120), sans rapport.
  - `backend/src/services/VenteComptoirService.ts:61` (`create`) n'a pas de champ de provenance.
  - Le lot 23-G (`fiches/23-tableau-bord-rapports.md:176`) prévoit des vues par jour, produit, catégorie, vendeur, client et heure, mais pas par canal.
  - Dans le plan, « Facebook » n'apparaît que pour la tarification WhatsApp (`faits/mobile-money.md:85`) et pour M10.
  - M9 (catalogue en ligne) parle de vendre en ligne, pas de mesurer d'où vient la vente.
- **Ce qu'il faudrait.**
  - **Base** : `factures.canal`, une liste courte réglable (comptoir par défaut, WhatsApp, Facebook, Instagram, TikTok, téléphone, autre). Les devis et les bons de livraison recopient le canal vers la facture.
  - **API** : un `canal` facultatif sur `POST /factures`, sur la vente comptoir et sur le devis. Ajouter `par=canal` à `GET /reports/ventes` (23-G), sur la définition `ventes_nettes` (un avoir compte dans le canal de sa facture).
  - **Écran** : une puce « Venue par » sous le client, à la vente. Elle est cachée par défaut et s'active par le profil métier (`frontend/src/config/profilsActivite.ts`, habillement). Dans les Rapports, ajouter « Ventes par canal » : montant, marge et nombre de clients nouveaux.
- **Lots recoupés.**
  - 23-G : une dimension de plus.
  - 25 : profil métier.
  - M9 et M2 : WhatsApp.
  - 05-D : `ventes_nettes`.
  - Le classement « Plus tard » de la vente en ligne n'est pas touché : ici, on mesure, on ne vend pas en ligne.
- **Effort.** S (colonne, puce, filtre), M avec le rapport et la marge par canal.
- **Valeur : 3/5.** C'est la question que se pose chaque semaine une boutique qui vend sur les réseaux, et rien ne la renseigne aujourd'hui. La valeur est faible pour qui ne vend qu'au comptoir.
- **Risque.**
  - Si la puce est obligatoire, la file d'attente ralentit. Il faut donc un défaut « comptoir » et un seul geste.
  - Un canal mal saisi donne un rapport faux et rassurant. Il faut afficher la part « non renseigné ».
- **Question au propriétaire.** Les premières clientes en habillement vendent-elles par WhatsApp ou par des directs, et veulent-elles savoir combien chaque canal rapporte ?
- **Sources.**
  - Bumpa, fiche App Store (page ouverte) : « Record sales from any channel », « Understand your sales performance by channel eg. Facebook, Physical store, Instagram ». https://apps.apple.com/ng/app/bumpa/id1497638594
  - La part de la vente par réseaux sociaux en Côte d'Ivoire n'est **pas vérifiée**.

## 2. Dossier d'activité pour la banque ou la microfinance

- **Problème.** Le patron veut un prêt de 3 M pour un arrivage de fin d'année. L'agent de la microfinance demande, par exemple, « vos ventes des 6 derniers mois, ce que vos clients vous doivent, votre stock ». Aujourd'hui, le patron fait des captures d'écran, ou présente le cahier. L'ERP a tous les chiffres, mais rien ne les met dans un document qu'il peut remettre.
- **Métier.** Tous. Le besoin est plus fort chez le grossiste et en informatique, où les arrivages sont gros.
- **Ce qui existe.**
  - Les chiffres d'une période : `backend/src/services/ChiffresService.ts:51` (`chiffres`, 23-C).
  - Le compte de résultat : `GET /reports/pnl` (`backend/src/routes/reports.ts:13`).
  - La valeur du stock : `valeur_stock_au_cout()` (migration 125).
  - Les créances : `soldes_clients` (migration 136).
  - Un PDF « propre » existe déjà, celui du relevé client : `backend/src/services/PDFService.ts:209` (`relevePdf`, avec en-tête, logo et pagination).
  - Dans le plan, « financement », « microfinance », « prêt », « attestation » ne désignent que les échéances PI-SPI des microfinances (`faits/mobile-money.md:74`), les prêts **aux employés** (`fiches/20-employes-paie.md:103`, plus tard) et les papiers de l'entreprise (idée 9 de la nuit, qui joint RCCM et attestations à une **proforma**, pas des chiffres).
  - 22-H (export pour le cabinet) sert au comptable, sous forme de journaux. 23-H donne un résultat du mois à l'écran. 22-H (`22-comptabilite.md:177`) produit, pour un mois clos, le journal, la balance, les soldes et le stock en Excel ou CSV, à importer par un cabinet. Aucun des deux ne fait une synthèse d'activité lisible par un prêteur.
- **Ce qu'il faudrait.**
  - **API** : `GET /reports/dossier-activite?mois=6|12&location_id` (admin seulement). Il assemble les définitions uniques existantes, sans nouveau calcul : ventes nettes et marge par mois (`ventes_nettes`), encaissé par mode (23-C), dépenses, stock au coût et âge des créances (Relances), dettes fournisseur.
  - **PDF** : le même gabarit que `relevePdf`, sur 2 à 3 pages, daté. Il porte la mention « établi à partir des enregistrements du logiciel, non certifié ».
  - **Écran** : un bouton « Dossier pour un financement » dans les Rapports, avec le choix de la période et des boutiques.
  - **Pas de base** (aucune migration).
- **Lots recoupés.**
  - 23-C et 23-H : chiffres et résultat.
  - 15-E : valeur du stock à une date.
  - 22-H : export pour le cabinet, différent de ceci.
  - 27-B1 : gabarit PDF.
  - Idée 9 de la nuit : papiers de l'entreprise, qui pourraient être joints.
- **Effort.** M.
- **Valeur : 3/5.** Les arrivages et la fin d'année se financent souvent à crédit, et Digicaisse met cet argument en avant (Proboutik aussi, mais c'est la même équipe : Digicaisse est fait avec Proboutik). Mais le besoin est ponctuel (une ou deux fois par an), et rien ne prouve que les microfinances ivoiriennes acceptent un tel document.
- **Risque.**
  - Le document tombe aux mains d'un tiers : il est réservé à l'admin, sans aucun nom de client.
  - Un chiffre embelli engage le patron. Il faut une mention claire et aucun réglage « à la main ».
  - Les salaires payés hors de l'ERP manquent (même limite que 23-H).
- **Question au propriétaire.** Les premiers clients empruntent-ils pour leurs arrivages ? Auprès de qui ? Le prêteur accepterait-il un relevé tiré du logiciel ?
- **Sources.**
  - Digicaisse (Orange Business et Proboutik, Sénégal), article du 27/05/2025 (page ouverte). Selon l'article, l'appli produit des documents financiers fiables qui aident à gagner la confiance des banques et des institutions de microfinance (paraphrase, mots exacts non relevés). https://www.osiris.sn/digicaisse-orange-business-propulse-les-commercants-et-boutiquiers-senegalais.html
  - Proboutik, article du 24/05/2024 (page ouverte). Elle offre un financement adossé aux crédits que le commerçant accorde à ses clients (paraphrase) ; prix 990 F/mois. https://www.wearetech.africa/fr/fils/solutions/senegal-proboutik-numerise-la-comptabilite-des-commercants-de-proximite
  - L'analyse des flux des commerçants par des fintechs pour juger leur solvabilité est citée par Digital Mag (extrait de recherche, page non ouverte). https://digitalmag.ci/fintech-en-afrique-linclusion-financiere-par-des-outils-accessibles-et-faciles-dusage/?amp=1
  - Le prêt **par** l'éditeur (le modèle de Moniepoint ou de Proboutik) est hors sujet : l'ERP ne prête pas.

## 3. Prendre le client dans le répertoire du téléphone

- **Problème.** Au comptoir, sur le téléphone de la boutique, le vendeur crée un client à crédit. Il recopie le nom et les 10 chiffres que le client lui dicte : faute de frappe, doublon, numéro faux. Plus tard, la relance WhatsApp part dans le vide. Or le numéro du client fidèle est souvent déjà dans le répertoire du téléphone.
- **Métier.** Tous, sur téléphone Android. Surtout la vente à crédit (alimentaire de quartier, demi-gros).
- **Ce qui existe.**
  - Création du client : `frontend/src/components/NouveauClientDialog.tsx`, choix : `frontend/src/components/TiersPicker.tsx`.
  - Téléphone : `tiers.telephone varchar(20)` (`ci-baseline.sql:4205`), validé en texte libre (`backend/src/validation/schemas.ts:233`, `createTiersSchema`).
  - 19-E (`fiches/19-contacts-crm.md:139`) prévoit le téléphone comme clé, normalisé, et 19-F la prévention des doublons, mais toujours par saisie au clavier.
  - Aucune occurrence de `navigator.contacts`, ni de « répertoire » au sens du téléphone, dans le plan ou le code.
- **Ce qu'il faudrait.**
  - **Écran seulement** : un bouton « Depuis mes contacts » dans `NouveauClientDialog` et `TiersPicker`, visible seulement si `'contacts' in navigator`. Il appelle `navigator.contacts.select(['name','tel'])`. Le numéro passe par la normalisation de 19-E, puis par l'anti-doublon de 19-F (« ce numéro est déjà Awa K. »).
  - Rien n'est envoyé au serveur en dehors du contact choisi.
  - Pas de base, pas d'API.
- **Lots recoupés.** 19-E (normalisation, sur laquelle l'idée s'appuie), 19-F (doublons), 19-B (nommer le client au comptoir), 06-H (relance `wa.me`).
- **Effort.** S, après 19-E.
- **Valeur : 3/5.** Le geste est quotidien pour la vente à crédit. Il supprime la cause la plus probable des numéros faux et des doublons. Il n'apporte rien sur un poste fixe ou un iPhone.
- **Risque.**
  - L'API est **expérimentale** et ne marche qu'en HTTPS, après un geste de l'utilisateur (MDN). D'après les données de compatibilité de MDN (`browser-compat-data`, `ContactsManager.json`, lu le 11/12/2026), seuls Chrome pour Android (version 80 et plus) et la WebView Android la gèrent. Chrome sur ordinateur, Firefox et Safari ne la gèrent pas, iOS seulement derrière un réglage, et Samsung Internet l'a retirée. Le bouton doit donc rester caché ailleurs.
  - Données personnelles : on ne lit qu'un contact, choisi par la personne. Jamais d'import du répertoire entier. La question 66 du suivi (données personnelles, déclaration) s'applique.
- **Question au propriétaire.** Les boutiques vendent-elles depuis le téléphone (Android) ou depuis un ordinateur ? Le client à crédit est-il souvent déjà dans le répertoire du téléphone de la boutique ?
- **Sources.**
  - OkCredit (page ouverte) : « Add customers straight from your phone contacts ». https://okcredit.in/en/
  - Khatabook : le même geste, par l'accès aux contacts (extrait de recherche). https://khatabook.com/blog/khatabook-app-features
  - MDN, Contact Picker API (page ouverte) : expérimentale, contexte sécurisé, interaction requise. https://developer.mozilla.org/en-US/docs/Web/API/Contact_Picker_API

## 4. Vendre sans savoir bien lire : le total dit à voix haute, des images et des chiffres

- **Problème.** La vendeuse recrutée dans le quartier compte bien mais lit mal. Elle cherche « Lait Bonnet Rouge 400 g » en tapant, se trompe d'article, et n'ose pas relire le total. Les applis de cahier marchent chez elle parce qu'on y tape des montants. Un ERP rempli de texte l'exclut, ou oblige le patron à vendre lui-même.
- **Métier.** Alimentaire et commerce général, avec du personnel peu scolarisé. Peu utile en informatique.
- **Ce qui existe.**
  - `produits.image_url` existe mais n'est pas utilisée (`ci-baseline.sql:3507`). La photo du produit est classée « plus tard » (`fiches/10-produits-prix.md:114`).
  - 07-L (`fiches/07-vente-comptoir.md:221`) prévoit une grille de favoris par magasin et le scan par caméra, mais sans image ni voix.
  - Aucun `speechSynthesis` dans `frontend/src`.
  - Recherche « illettré / alphabétisé / vocal / pictogramme / faible lecture », puis « lire » près de « vendeur » ou « personnel » dans les fiches 07, 24 et 25 : 0 occurrence.
- **Ce qu'il faudrait, en allant au-delà de 07-L.**
  - Des favoris avec photo (`image_url` enfin écrite, depuis l'appareil photo du téléphone).
  - Un bouton « Écouter » qui lit en français le total, la monnaie à rendre et le reste à crédit (`speechSynthesis`, sans serveur).
  - Les logos des opérateurs mobile money à la place de leurs noms.
  - Le tout est un réglage du poste, pas un profil métier.
  - **Base** : rien de neuf (stocker la photo est le lot « photo » repoussé).
- **Lots recoupés.** 07-L (favoris, caméra), la photo produit de la fiche 10 (plus tard), 07-H (écran unique « Vendre »), 24 (code PIN du vendeur).
- **Effort.** M (photo et stockage des images), S pour la voix seule.
- **Valeur : 2/5.** Le besoin est réel pour une partie du personnel de l'alimentaire, et Digicaisse en fait un argument de vente. Mais la cible de nolyx a déjà des vendeurs qui lisent, et l'utilité n'a été vue chez aucun client.
- **Risque.**
  - La qualité de la voix française du navigateur Android d'entrée de gamme n'est **pas vérifiée**.
  - Les photos alourdissent l'écran sur un réseau faible (29).
  - Le dioula et les autres langues locales ne sont pas couverts par la synthèse vocale : **non vérifié**.
- **Question au propriétaire.** Des vendeurs des premiers clients ont-ils du mal à lire l'écran ? Le patron vend-il lui-même pour cette raison ?
- **Sources.**
  - Digicaisse, 27/05/2025 (page ouverte) : un système audio intégré (paraphrase) rend l'appli utilisable « y compris [par] ceux qui ne savent pas lire ». https://www.osiris.sn/digicaisse-orange-business-propulse-les-commercants-et-boutiquiers-senegalais.html
  - Weebi, 23/08/2022 (page ouverte) : « ardoise numérique multilingue », qui sert aussi de calculatrice. https://www.wearetech.africa/fr/fils/solutions/au-senegal-weebi-aide-les-commercants-a-gerer-leur-business

## 5. Payer le fournisseur et rembourser le client par Wave depuis l'ERP (payout)

- **Problème.** Le patron règle un fournisseur par Wave depuis son téléphone, puis quelqu'un doit ressaisir le paiement dans l'ERP, avec la référence. C'est souvent oublié, et la dette fournisseur reste ouverte. Même chose pour un avoir remboursé à un client par Wave : le remboursement hors espèces quand la caisse est fermée attend encore une décision du propriétaire (CLAUDE.md, étape 6).
- **Métier.** Tous. Le besoin est plus fort chez le grossiste (beaucoup de paiements fournisseur) et en informatique (remboursements).
- **Ce qui existe.**
  - Paiement d'une facture fournisseur : `backend/src/services/FactureFournisseurService.ts:473` (`recordPayment`, une session ouverte et un mouvement de caisse depuis l'étape 6).
  - Remboursement d'avoir : `backend/src/services/CreditNoteService.ts:1117` (`rembourser`).
  - La référence est recopiée dans `mouvements_caisse.reference_externe` (migration 144).
  - Faits opérateurs : `faits/mobile-money.md:32`. Wave fait le payout (annulable 3 jours), en lot et en B2B ; Orange et MTN ont une API **non vérifiée**.
  - Dans le plan, « virement Wave groupé » est classé plus tard, **pour les salaires seulement** (`fiches/20-employes-paie.md:209`). M7 traite l'**encaissement** Wave, jamais le décaissement. `18-factures-fournisseur.md:92` demande le compte qui paie (Wave de la boutique, du patron), saisi à la main. `21-tresorerie.md:157` prévoit `comptes_argent.api_cle_ref` pour lire les soldes et relevés, pas pour payer. `05-retours-avoirs.md:106` prévoit le remboursement Wave avec référence, saisi à la main. Aucun lot ne fait émettre le paiement par l'ERP.
- **Ce qu'il faudrait.**
  - **Base** : `decaissements_operateur` (pièce payée, opérateur, numéro, montant, frais, statut `en_cours/reussi/echoue/annule`, identifiant Wave, clé d'idempotence).
  - **API** : depuis la facture fournisseur, un bouton « Payer par Wave ». Il crée le payout. Le paiement et son mouvement de caisse ne s'écrivent qu'au retour « réussi » (webhook ou relecture), avec la référence Wave. Même chose pour le remboursement d'avoir.
  - **Écran** : le numéro du fournisseur (repris du contact), une confirmation montrant le montant **et les frais**, puis le statut.
- **Lots recoupés.**
  - M7 : clés par boutique, webhook signé, URL publique. Mêmes prérequis, à faire **après** M7.
  - Étape 6 : un mouvement par paiement.
  - 18 : factures fournisseur.
  - 05-B : remboursement d'avoir.
  - Fiche 20 : salaires groupés, plus tard.
- **Effort.** L (paiement sortant réel, états intermédiaires, annulation, sécurité).
- **Valeur : 2/5.** La ressaisie disparaît et la dette fournisseur reste juste. Mais le geste est hebdomadaire et non quotidien, il sort de l'argent sans retour possible, et il exige un compte Wave Business relié à l'API.
- **Risque.**
  - **Le plus élevé de la liste** : l'ERP déplace de l'argent réel. Il faut une double confirmation, un plafond, l'admin seul, et le journal dans la transaction (`AuditService.trace`).
  - Un payout réussi dont le webhook se perd laisse une dette affichée alors qu'elle est payée. Il faut relire le statut à chaque fois.
  - Le refus 409 `CAISSE_FERMEE` reste à concilier avec un paiement qui aboutit plus tard (même écart que M7).
- **Question au propriétaire.** Les premiers clients paient-ils leurs fournisseurs par Wave ou par Orange Money ? Accepteraient-ils de confier à l'ERP l'accès en paiement à leur compte marchand ?
- **Sources.** Les faits Wave sont repris de `docs/plan/faits/mobile-money.md:32` et `:40`, lus le 25/11/2026 : https://docs.wave.com/payout et https://docs.wave.com/b2b/payout. Aucune page n'a été relue cette nuit.

---

**Écartées** (déjà couvertes) :
- Compte prépayé du client (Weebi) : l'acompte client existe (04-B, 04-E).
- Relance automatique par SMS et solde envoyé au client (Proboutik, OkCredit) : M10, et 06 « plus tard ».
- Lien public du relevé : 06 (`06-relances-credit.md:179`) et 03-L.
- Score de risque du client : 06 « plus tard » (`:99`).
- Vérification d'un paiement mobile money, faux justificatifs : bouton « vérifié sur le téléphone du magasin » (`07-vente-comptoir.md:134`), `08-caisse.md:118`, M5, M7.
- Ticket en attente : 07-I.
- Favoris et scan : 07-L.
- Stock bas, péremption, rôles par boutique, historique avant/après du stock (Moniebook) : 16, 17-I, 13-C, 26-A2.
- « Marge potentielle » du stock : existe déjà (`ProduitService.ts:923`).
- Bénéfice par client (Vyapar) : marges par client existantes.
- Dupliquer : 01-G.
- Cartes cadeaux, fidélité, kiosque, vente en ligne (Square) : fiche 30, plus tard, et M8 et M9.
- Virements groupés des salaires : fiche 20, plus tard.
- Comptabilité SYSCOHADA (Weebi) : fiche 22.

**Non vérifié** :
- Usage réel de chaque idée par la cible ivoirienne.
- Acceptation d'un dossier tiré d'un logiciel par les microfinances de Côte d'Ivoire.
- La part réelle de Chrome pour Android chez les vendeurs des premiers clients.
- Voix française de `speechSynthesis` sur Android d'entrée de gamme.
- API de payout d'Orange et de MTN en Côte d'Ivoire.
- Kweeli : sa page n'a rendu que son titre (« gestion commerciale et boutique en ligne », POS, stock, Mobile Money), donc ses fonctions restent inconnues.
