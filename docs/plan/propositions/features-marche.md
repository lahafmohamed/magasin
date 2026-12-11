# Nouvelles fonctionnalités : ce que demande le marché (10/12/2026)

Cible : boutiques de matériel informatique en Côte d'Ivoire, détail et gros, XOF, Wave / Orange / MTN / Moov, plusieurs boutiques, crédit aux clients professionnels.

## Méthode et niveau de preuve

- **Firecrawl** n'était pas utilisable (connecteur non authentifié). Recherche faite avec **WebSearch**, requêtes génériques sans nom de projet ni de client. **Aucune page n'a été ouverte** : ce que je cite de cette session vient des **extraits de résultats de recherche** et porte la mention « extrait de recherche ».
- Le dépôt contient déjà trois relevés sourcés du 25/11/2026 : `docs/plan/faits/fne.md`, `mobile-money.md` et `concurrents.md`. Je cite l'URL d'origine avec la mention « relevé du 25/11, non relu ».
- « **Non vérifié** » = vient de ma mémoire ou d'une source que je n'ai pas pu confirmer.
- Sources écartées : l'agence Kolonell (elle vend des intégrations et se contredit, comme le note déjà `mobile-money.md`), les montants d'amende lus seulement sur des blogs, et les pages MTN d'un autre pays (portail Rwanda).
- La colonne « Déjà là ? » suit `CLAUDE.md` (état du 2026-12-10) et la feuille de route `02-FEUILLE-DE-ROUTE.md`. La section « Code actuel » de `mobile-money.md` est **périmée** : Moov existe, `mouvements_caisse.reference_externe` aussi (migration 144), tout mode exige une caisse ouverte, et la vente comptoir envoie la référence Mobile Money (lot 4).

## Classement (valeur ÷ effort, du plus rentable au moins rentable)

| # | Proposition | Valeur | Effort | Déjà là ? |
|---|---|---|---|---|
| 1 | Facture prête pour la FNE : données et mentions | Très haute (obligation légale) | S–M | Partiel : lots 03-L et 13-H, rangs 242-243 |
| 2 | Envoyer facture, reçu, devis et relance par WhatsApp (`wa.me`) | Haute | S–M | Planifié : 03-L, 06-H, 01-F, rangs 242-246 |
| 3 | Numéros de série, garantie et dépôt SAV | Haute pour l'informatique | 3 × M | Planifié : 10-K, 03-I, 30-C, rangs 117-120 |
| 4 | Import Excel du catalogue et des soldes de départ | Haute à l'installation | M | Planifié : 10-G (rang 108), 19-G |
| 5 | Rapprocher les encaissements mobile money avec le relevé de l'opérateur | Haute | M | Partiel : 04-H, rang 247 (pointage manuel ; import du relevé « plus tard ») |
| 6 | Certification FNE par l'API de la DGI | Très haute, mais seulement une fois l'agrément obtenu | L | **Nouveau** (03-L ne prépare que le modèle) |
| 7 | Paiement Wave par lien ou QR, confirmé automatiquement | Moyenne à haute | M–L | **Nouveau** |
| 8 | Fidélité par points | Moyenne | M | Écarté « plus tard » par la fiche 30 |
| 9 | Catalogue en ligne et commande WhatsApp | Moyenne pour l'informatique | M–L | Écarté « plus tard » par la fiche 30 |
| 10 | Messages automatiques (API WhatsApp Cloud ou SMS Orange) | Moyenne | M–L, avec un coût par message | Écarté (SMS) par la fiche 30 ; rien pour l'API WhatsApp |
| 11 | QR marchand interopérable PI-SPI (BCEAO) | Basse aujourd'hui, à surveiller | L | **Nouveau** |

---

## 1. Facture prête pour la FNE : données et mentions (S–M)

- **Besoin**
  - Toute entreprise, quel que soit son régime, doit émettre une facture normalisée électronique (FNE) ou un reçu normalisé (RNE).
  - Le papier a pris fin entre le 01/12/2025 et le 13/02/2026, selon le régime.
  - Des contrôles nationaux ont lieu depuis le 01/09/2026, et la DGI maintient son calendrier malgré la fédération des commerçants (FENACCI). Aucun report trouvé après septembre 2026 (recherche du 10/12, extraits seulement).
  - **Ce lot ne rend pas une vente conforme à lui seul** : seule la certification le fait, à la main sur la plateforme de la DGI ou par l'API (n° 6).
  - Il fait gagner deux choses : les données sont prêtes, donc la ressaisie sur la plateforme est rapide et sans rejet de format (NCC, téléphone), et le terrain du n° 6 est posé.
- **Preuves**
  - Arrêté 0337 du 09/05/2025, art. 2 et 6 (mentions obligatoires) : https://www.fne.dgi.gouv.ci/documents/arrete_0337_modalites_fne_2025.pdf (relevé du 25/11, non relu).
  - Fin du papier : communiqués du 05/09/2025 et du 27/01/2026, https://www.fne.dgi.gouv.ci/uploads/communiques/COMMUNIQUE%20MISE%20EN%20OEUVRE%20DE%20LA%20FNE.pdf et https://www.fne.dgi.gouv.ci/uploads/communiques/pdf_69793fb80d317_FIN_DE_L_USAGE_DE_LA_FACT_NOR_PHYSIQUE.pdf (relevé du 25/11, non relu).
  - « Un point de vente = une caisse » : guide utilisateur FNE, https://www.fne.dgi.gouv.ci/documents/FNE-Guide%20utilisateur.pdf (relevé du 25/11, non relu).
  - Communiqué « contrôle FNE » du 21/08/2026 : https://www.fne.dgi.gouv.ci/uploads/communiques/pdf_6a90297b2bf0b_communique_controle_fne_210826.pdf (relevé du 25/11, non relu).
  - Contrôles à partir du 01/09/2026 : https://www.koaci.com/article/2026/08/26/cote-divoire/economie/cote-divoire-operation-de-controle-de-la-facturation-normalisee-electronique-a-partir-du-1er-septembre-voici-les-entreprises-visees_199883.html (extrait de recherche).
  - La DGI maintient le calendrier : https://www.capmad.com/article/facturation-electronique-en-cote-divoire-la-dgi-maintient-le-calendrier-les-commercants-se-rebellent (extrait de recherche).
  - La FENACCI demande la suspension des contrôles : https://www.koaci.com/article/2026/08/30/cote-divoire/societe/cote-divoire-facturation-normalisee-electronique-la-fenacci-exige-la-suspension-des-controles-des-le-1er-septembre-et-rappelle-au-gouvernement-sa-promesse-de-concertation_200026.html (extrait de recherche).
  - Conformité exigée depuis le 29/10/2026 (NCC, téléphone à 10 chiffres, aucune valeur négative) : communiqué du 14/09/2026, https://www.fne.dgi.gouv.ci/uploads/communiques/pdf_6aa92f4c0b766_COMMUNIQUE_MISE_EN_CONFORMITE_FNE.pdf (relevé du 25/11, non relu).
- **Dans l'ERP**
  - Paramètres : NCC, régime (RME, TEE, RSI, RNI), RCCM, centre des impôts, références bancaires.
  - Sur chaque boutique : `establishment` et `pointOfSale` (sur la plateforme, un point de vente = une caisse).
  - Sur le contact : type B2B, B2C, B2G ou B2F, NCC au format contrôlé, téléphone à 10 chiffres.
  - Sur la facture : date et heure, régime, mode de règlement, et le terrain pour stocker plus tard le numéro certifié et le QR.
  - Pour un client RME ou TEE, aucune TVA ne devrait être à réintroduire. Le guide API liste un code `TVAD` (0 %, « exec leg pour TEE et RME ») : https://www.fne.dgi.gouv.ci/documents/FNE-procedureapi.pdf (relevé du 25/11, non relu). Qu'il suffise est une **déduction** de `fne.md`, pas un texte. Un client RSI ou RNI demande le lot 03-K (TVA optionnelle).
- **Déjà là ?**
  - En partie : RCCM et NIF sur les reçus PDF (lot 4).
  - Le lot 03-L prévoit `facture_fne`, `tiers.type_fne` et `tiers.ncc`, mais au rang 242. Le lot 13-H prévoit la fiche boutique.
  - **Recommandation : avancer cette partie données avant le rang 242.**
- **Effort** : S–M (colonnes, formulaires, gabarits PDF, contrôles de format).

## 2. Envoyer par WhatsApp en deux gestes, avec `wa.me` (S–M)

- **Besoin**
  - Le concurrent réel est le cahier. Trois applis relevées (Karnet, eBoutik, BokkCom) proposent un message WhatsApp prêt. Kweeli et eBoutik font aussi leur support par WhatsApp.
  - Relancer une dette et envoyer un devis ou un reçu sont des gestes quotidiens.
- **Preuves**
  - Lien `wa.me/<numéro>?text=…` : texte prérempli, que l'utilisateur envoie lui-même, et un seul lien sans numéro ouvre le choix du contact. FAQ officielle : https://faq.whatsapp.com/5913398998672934/ et https://whatsapp.com/faq/en/general/26000030 (extrait de recherche).
  - Odoo réserve WhatsApp à l'offre Enterprise : https://www.odoo.com/documentation/19.0/applications/productivity/whatsapp.html (relevé du 25/11, non relu).
  - Message prêt : Karnet, https://play.google.com/store/apps/details?id=com.karnet.karnet ; eBoutik, https://play.google.com/store/apps/details?id=com.eboutik.eboutik ; BokkCom, https://apps.apple.com/us/app/bokkcom/id6758929272. Support par WhatsApp : Kweeli, https://www.kweeli.com/ (tous relevés du 25/11, non relus).
- **Dans l'ERP**
  - Boutons « Envoyer sur WhatsApp » sur une facture, un reçu, un devis, un relevé et une relance.
  - Le message contient le montant, le reste dû et un lien public signé vers le PDF. Ce lien expire et se révoque (prévu par 03-L : `liens_publics`).
  - Le numéro est normalisé en +225.
  - Gratuit, sans compte Meta, sans modèle à faire approuver.
- **Déjà là ?**
  - Non. « WhatsApp » n'est qu'un libellé dans Relances (fiche 30, §4).
  - Les lots 03-L, 06-H et 01-F sont planifiés aux rangs 242-246, sous le déclencheur « dès qu'un client le demande ».
  - **Recommandation : avancer, car c'est le moins cher des gains visibles.**
- **Effort** : S pour le lien de relance seul ; M avec le lien public vers le PDF (sécurité : jeton, expiration, débit).

## 3. Numéros de série, garantie et dépôt SAV (3 × M)

- **Besoin**
  - Une boutique informatique doit retrouver la vente d'un appareil à partir de son numéro de série, savoir si la garantie court encore, et recevoir l'appareil en réparation avec un numéro et un reçu.
  - Aujourd'hui, le suivi des séries a été supprimé (migration 085). Une note sur la fiche client est refusée au vendeur (403, rejoué par la fiche 30).
- **Preuves**
  - Zoho Inventory suit chaque unité par son numéro de série, « particulièrement utile en électronique pour la garantie et la réparation », et ajoute le numéro au scan, sur la facture comme sur la facture d'achat : https://www.zoho.com/inventory/help/advanced-inventory-tracking/serial-number-tracking.html et https://www.zoho.com/ae/inventory/serial-batch-tracking/ (extrait de recherche). Je n'ai pas trouvé chez eux de date de fin de garantie.
  - L'application Réparations d'Odoo a un ordre de réparation et une case « Sous garantie » (pièces non facturées). Documentation 18.0 et master, pas 19 : https://www.odoo.com/documentation/master/applications/inventory_and_mrp/repairs/repair_orders.html (extrait de recherche).
  - Chez Sage 100, séries et lots sont une **option** absente d'Essentials : https://fyssec.fr/wp-content/uploads/2025/08/DF-Sage-100-Gestion-Commerciale-1.pdf (relevé du 25/11, non relu).
- **Dans l'ERP**
  - **Numéros de série (10-K)** : numéros scannés à la vente, avec un avertissement mais sans blocage ; « Garantie 12 mois, jusqu'au … » imprimé ; recherche globale par numéro.
  - **Services (03-I)** : une ligne « service » pour facturer la main-d'œuvre.
  - **Dépôt SAV (30-C)** : numéro `SAV-AAAA-#####`, appareil, accessoires, panne, date promise, états reçu → chez le fournisseur → prêt → rendu ; reçu imprimé ; message « prêt » par WhatsApp (n° 2).
- **Déjà là ?**
  - Les colonnes `garantie_mois` et `suivi_serial` existent, inutilisées.
  - Les trois lots sont planifiés aux rangs 117 à 120, c'est-à-dire le bloc « premier client informatique » de la fiche 30.
  - **Recommandation : faire ce bloc avant d'installer un client informatique.**
- **Effort** : 3 × M.

## 4. Import Excel du catalogue et des soldes de départ (M)

- **Besoin** : saisir 800 articles fiche par fiche bloque l'installation. Reprendre le cahier de crédit (qui doit combien) aussi.
- **Preuves**
  - Loyverse importe un CSV avec un aperçu (« X articles créés ou modifiés ») avant de valider : https://help.loyverse.com/help/importing-and-exporting (extrait de recherche).
  - Odoo propose des modèles, un test avant import et un identifiant externe pour réimporter sans doublon : https://www.odoo.com/documentation/19.0/applications/essentials/export_import_data.html (relevé du 25/11, non relu).
- **Dans l'ERP** :
  - Modèle `.xlsx` à télécharger.
  - Simulation : lignes créées, modifiées, en erreur, avec leur numéro.
  - Import par référence (réimporter = mettre à jour les prix).
  - Stock initial par emplacement, au travers du mouvement « Stock initial ».
  - Soldes clients de départ.
- **Déjà là ?** Non : aucune route d'import (fiche 30, §4). Planifié : 10-G (rang 108) et 19-G.
- **Effort** : M (catalogue) + M (soldes de départ).

## 5. Rapprocher les encaissements mobile money avec le relevé de l'opérateur (M)

- **Besoin** : un paiement Wave contesté est introuvable, et le total encaissé par opérateur doit coller au relevé du portefeuille.
- **Preuves**
  - L'API Wave lie chaque clé à **un seul portefeuille marchand** ; le portail Wave Business crée et révoque les clés et choisit les API autorisées : https://docs.wave.com/business (extrait de recherche).
  - Wave expose `GET /v1/transactions` (un jour par appel) et `GET /v1/balance` : https://docs.wave.com/balance-api (relevé du 25/11, non relu).
- **Dans l'ERP**
  - **Étape 1 (04-H)** : page « Encaissements », recherche par référence, téléphone ou montant, total par opérateur, case « pointé ».
  - **Étape 2 (nouvelle)** : import du relevé (appel Wave avec la clé de la boutique ; un export CSV du portail est **non vérifié**), puis rapprochement automatique par référence et montant.
  - Les références sont déjà portées par `paiements.reference` et `mouvements_caisse.reference_externe`.
- **Déjà là ?**
  - Les briques existent : modes Wave, Orange, MTN et Moov ; référence recopiée ; « tout l'argent passe par la caisse » (étape 6).
  - Le journal 04-H est planifié au rang 247 ; l'import du relevé est noté « plus tard ».
- **Effort** : M (04-H) + M (import et rapprochement).

## 6. Certification FNE par l'API de la DGI (L)

- **Besoin** : une fois les données prêtes (n° 1), chaque vente doit recevoir son numéro certifié, son QR et son sticker. Sans cela, le commerçant ressaisit chaque facture sur la plateforme de la DGI.
- **Preuves**
  - Guide API de mai 2025 : https://www.fne.dgi.gouv.ci/documents/FNE-procedureapi.pdf (relevé du 25/11, non relu). Il documente une API REST avec une clé Bearer par entreprise :
    - `/external/invoices/sign` pour une vente, `/external/invoices/{id}/refund` pour un avoir ;
    - une **seule** valeur de mode de paiement par facture ;
    - des remises en **pourcentage** ;
    - un avoir en quantité seulement, sans avoir en montant pur ;
    - aucune création de RNE.
  - Liste DGI des éditeurs agréés (28/11/2025, « non exhaustive ») : https://www.fne.dgi.gouv.ci/documents/entreprises_agrees_FNE.pdf (relevé du 25/11, non relu).
  - Sage communique sur son module FNE : https://www.sage.com/fr-ma/blog/la-fne-en-cote-divoire-guide-complet-sage-cote-divoire/ (extrait de recherche).
- **Dans l'ERP**
  - Une file de certification après le COMMIT de la vente, avec reprise et idempotence locale (l'API ne documente aucune clé d'idempotence).
  - Le QR et la référence imprimés sur la facture A4 et le ticket 80 mm.
  - Une facture certifiée ne s'annule plus, elle passe par un avoir.
  - Le suivi du solde de stickers.
- **Écarts avec le modèle actuel**
  - Paiements mixtes contre un mode unique.
  - Remise répartie en montant contre un pourcentage.
  - Avoir libre en montant (lot 05-B) contre un avoir en quantité seulement.
  - Vente comptoir sans réseau : aucune procédure publiée.
- **Déjà là ?** Non. 03-L ne prépare que le terrain. Le déclencheur de la feuille de route est « quand l'agrément est obtenu ».
- **Effort** : L, plus la validation par la DGI (spécimens, contrôle technique de l'éditeur).

## 7. Paiement Wave par lien ou QR, confirmé automatiquement (M–L)

- **Besoin** : à distance (client pro, vente à crédit relancée) ou au comptoir, le caissier n'aurait plus à recopier la référence : le paiement arrive confirmé.
- **Preuves**
  - L'API Checkout de Wave :
    - crée, lit, fait expirer et rembourse des sessions (`/v1/checkout/sessions`) ;
    - signe ses requêtes en HMAC-SHA256 ;
    - envoie un webhook avec l'en-tête `Wave-Signature`, dont le secret est remis par un représentant Wave.
    - Sources : https://docs.wave.com/checkout et https://docs.wave.com/webhook (extrait de recherche).
  - Orange Money Web Payment est ouvert aux marchands en Côte d'Ivoire : https://developer.orange.com/apis/om-webpay (extrait de recherche).
  - MTN MoMo propose « RequestToPay » (asynchrone, avec callback) : https://momodeveloper.mtn.co.rw/docs/services/collection. C'est le portail du **Rwanda** : les détails pour la Côte d'Ivoire ne sont **pas vérifiés**.
- **Dans l'ERP**
  - « Envoyer un lien Wave » depuis une facture due, avec le message WhatsApp du n° 2.
  - À réception du webhook, le paiement est écrit avec son mouvement dans la session ouverte de la boutique.
- **Écarts avec le modèle actuel**
  - Il faut un état « en attente de paiement », qui n'existe pas.
  - Un webhook peut arriver caisse fermée, alors qu'aujourd'hui tout paiement exige une session ouverte (409 `CAISSE_FERMEE`).
  - Il faut une clé par portefeuille, donc par boutique.
  - Il faut une URL publique pour le webhook.
  - Au comptoir, Wave demande d'ouvrir `wave_launch_url` dans le navigateur du client ; l'afficher en QR reste une déduction à tester (`mobile-money.md`, relevé du 25/11).
- **Déjà là ?** Non.
- **Effort** : M pour Wave seul ; L pour plusieurs opérateurs ou un agrégateur.

## 8. Fidélité par points (M)

- **Besoin** : faire revenir le client particulier (accessoires, consommables).
- **Preuves**
  - Loyverse : points à chaque vente, convertibles en remise, soldes importables en CSV : https://help.loyverse.com/help/how-customer-loyalty-program (extrait de recherche).
  - Odoo : programmes de fidélité, cartes cadeaux et portefeuilles électroniques : https://www.odoo.com/documentation/17.0/applications/sales/sales/products_prices/loyalty_discount.html et https://www.odoo.com/documentation/16.0/applications/sales/sales/products_prices/ewallets_giftcards.html (extrait de recherche).
- **Dans l'ERP** : points par tranche de FCFA, utilisés comme remise sur la ligne ou sur le total (le moteur de remise du lot 03-B existe), solde sur la fiche contact.
- **Déjà là ?**
  - Non : 0 occurrence (fiche 30, §4).
  - La fiche 30 le classe « plus tard », derrière le client nommé au comptoir (19-B, rang 134).
  - Aucune preuve locale de demande : à garder bas.
- **Effort** : M (les points interagissent avec le chiffre d'affaires net, `ventes_nettes`, et les avoirs).

## 9. Catalogue en ligne et commande WhatsApp (M–L)

- **Besoin** : montrer le stock disponible et ses prix, et recevoir des commandes par WhatsApp.
- **Preuves**
  - Le catalogue gratuit de WhatsApp Business accepte jusqu'à 500 articles : https://blog.whatsapp.com/introducing-catalogs-for-small-businesses?lang=fr (extrait de recherche).
  - Côté boutiques, des plateformes de commerce sur WhatsApp existent en Afrique (Vendy, avec Paystack) : https://techcabal.com/fr/?p=148052 (extrait de recherche).
  - Le paiement dans WhatsApp n'est pas proposé en Afrique de l'Ouest : **non vérifié** (source de blog écartée).
- **Dans l'ERP** : une page publique « catalogue » par boutique (photo, prix, disponible oui ou non, jamais la quantité ni le coût) et un bouton « Commander sur WhatsApp » qui envoie un `wa.me` prérempli.
- **Déjà là ?** Non. Les photos (`image_url`) ne sont pas utilisées. La fiche 30 l'écarte : « le catalogue gratuit de WhatsApp Business suffit ».
- **Effort** : M (page en lecture seule) ; L s'il faut prendre une commande en ligne.

## 10. Messages automatiques : API WhatsApp Cloud ou SMS Orange (M–L)

- **Besoin** : reçu, rappel d'échéance ou « appareil prêt » envoyés sans geste du vendeur.
- **Preuves**
  - WhatsApp facture chaque message livré. Depuis le **01/10/2026**, les messages « utilitaires » sont de nouveau payants, même dans la fenêtre de 24 h : https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing et https://support.twilio.com/hc/en-us/articles/53100480177819-Notice-Changes-to-WhatsApp-s-Pricing-October-2026 (extrait de recherche).
  - Pour la Côte d'Ivoire, l'utilitaire coûte environ 0,0040 USD selon SleekFlow : https://sleekflow.io/blog/whatsapp-business-price (relevé du 25/11, non relu ; grille de Meta non ouverte).
  - L'API SMS d'Orange Côte d'Ivoire fonctionne par forfaits prépayés, avec accusés de réception. Validation d'un nom d'expéditeur : 5 jours ouvrés (15 chez MTN). Sources : https://developer.orange.com/apis/sms-ci/pricing et https://developer.orange.com/apis/sms-ci/faq (extrait de recherche).
- **Dans l'ERP** : un service de notification branché sur les événements déjà émis après le COMMIT (facture, paiement), avec des modèles approuvés, le consentement du client et un journal des envois.
- **Déjà là ?** Non. Le SMS a été écarté au cadrage au profit de WhatsApp.
- **Effort** : M–L, plus un coût récurrent et la gestion des modèles. À faire seulement après le n° 2, et si un client le demande.

## 11. QR marchand interopérable PI-SPI (L, à surveiller)

- **Besoin** : un seul QR au comptoir, lisible par Wave, Orange Money ou un compte bancaire.
- **Preuves**
  - La BCEAO a lancé PI-SPI le 30/09/2025 et annonce aux commerçants une « acceptation universelle » par QR standardisé : https://www.bceao.int/fr/content/lancement-officiel-de-la-plateforme-interoperable-du-systeme-de-paiement-instantane-pi-spi (extrait de recherche).
  - Les transactions interopérables de monnaie électronique y passent obligatoirement depuis le 02/11/2026, pour les banques et les établissements de monnaie électronique (date d'après `mobile-money.md`, BCEAO 02/10/2026) : https://fr.apanews.net/news/uemoa-la-pi-spi-rend-les-virements-instantanes-et-gratuits-expert/ (extrait de recherche).
  - Aucune obligation pour les commerçants trouvée. Wave et Moov sont absents de la liste BCEAO des API homologuées au 09/11/2026 : https://www.bceao.int (liste citée par `mobile-money.md`, URL exacte non relevée, relevé du 25/11, non relu).
- **Dans l'ERP** : plus tard, une demande de paiement par l'API Business d'un participant homologué. Aujourd'hui, il suffit que le mode de paiement accepte la référence PI-SPI.
- **Déjà là ?** Non.
- **Effort** : L, avec un prestataire. Rien à faire avant que les commerçants l'utilisent vraiment, ce qui n'est **pas vérifié**.

---

## Top 3 recommandé

1. **Facture prête pour la FNE, données et mentions (n° 1, S–M).**
   - L'obligation est déjà contrôlée (depuis le 01/09/2026). Ce lot ne certifie rien, mais il rend la ressaisie sur la plateforme rapide et sans rejet.
   - Il pose le terrain de la certification (n° 6) sans attendre l'agrément, a priori sans TVA pour les RME et TEE (code `TVAD`, déduction).
   - Il faut le sortir du rang 242.
2. **Envoi WhatsApp par `wa.me` (n° 2, S–M).**
   - Gratuit, sans dépendance externe, proposé par trois applis locales relevées, et réservé à l'offre Enterprise chez Odoo.
   - Il sert la relance du crédit pro, le devis, le reçu et le SAV.
   - Il faut avancer 03-L et 06-H.
3. **Séries, garantie et dépôt SAV (n° 3, 3 × M).**
   - C'est ce qui distingue un logiciel pour boutique informatique d'une caisse générique.
   - Les lots sont déjà écrits (rangs 117-120) et Sage le vend en option.
   - Il faut le faire avant le premier client informatique.

Juste après : le rapprochement mobile money (n° 5), puis le lien Wave confirmé automatiquement (n° 7) une fois l'état « en attente » conçu.

## Non vérifié

- L'état de l'API FNE après le guide de mai 2025 ; la liste des éditeurs agréés après le 28/11/2025 ; un éventuel report des contrôles après septembre 2026.
- Les montants d'amende FNE (blogs seulement).
- La validité d'une FNE imprimée sur un ticket de 80 mm.
- Les frais marchands Wave, Orange et MTN en Côte d'Ivoire ; l'environnement de production MTN pour la Côte d'Ivoire.
- La liste des événements webhook Wave et leur politique de relance (non trouvées dans les extraits officiels).
- Une demande réelle de fidélité ou de catalogue chez des commerçants ivoiriens en informatique : aucune enquête trouvée.
