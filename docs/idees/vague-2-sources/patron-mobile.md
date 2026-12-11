# Le patron absent, le téléphone et la confiance — idées (vague 2, 11/12/2026)

Lecture seule. Aucun fichier du dépôt n'a été modifié. Chemins cités : checkout principal (`main`, `a4a8af3` + travail non commité).

**Ce qui existe déjà et ce que le plan prévoit, sur cet angle.** Une idée retenue ci-dessous doit dire ce qu'elle ajoute à cette liste.
- Rapport du soir : 08-L (`fiches/08-caisse.md:221-227`). C'est une carte de l'accueil avec un bouton `wa.me`.
- Accueil du patron : 23-E (`23-tableau-bord-rapports.md:161-167`).
- Alertes gardées par événement, avec seuil : 26-D1/D2 (`26-journal-notifications.md:139-150`).
- Code PIN du gérant : 24-I (`24-utilisateurs-roles.md:178-186`).
- Appareils connectés : 24-F (`:159-165`).
- Le gérant gère son équipe : 24-E (`:152-157`).
- Clôture à l'aveugle : 08-C/2 (`08-caisse.md:144-153`).
- Caisse oubliée : 08-H. Relève : 08-I. Remise au patron : 08-J.
- Rapport des remises : G3 (`propositions/features-gap.md:70-95`).
- Mobile et réseau : 29-D (léger en 3G), 29-F (ouvrir l'application hors ligne), 29-G (vendre hors ligne, plus tard), 29-I (icône sur l'écran d'accueil).

**Trois contraintes, toutes vérifiées.**
1. **Rien n'atteint un téléphone verrouillé.**
   - Le SSE n'atteint qu'un onglet ouvert (`backend/src/services/NotificationService.ts:91`, `broadcast`).
   - Il n'y a pas de service worker (lot 29-A ; `frontend/public/sw.js` est un kill switch).
   - Les notifications poussées sont « Plus tard » (`23:103`, `26:96`, `29:101`). Je ne les repropose pas.
2. **Un lien `wa.me` part du téléphone de l'employé : il ne contrôle rien** (`26-journal-notifications.md:103`). Les idées anti-fraude ci-dessous sont donc calculées par le serveur et **tirées par le patron**.
3. **Aucune question ouverte n'est tranchée ici.** La question 17 est réglée : un manquant de caisse est un constat. La question 6 de la fiche 24 (accord à distance) et les questions 1, 2 et 6 de la fiche 26 restent ouvertes.

« Accès du patron à distance » a été écarté par la vague 1 (`mp-nuit-integration/docs/idees/2026-12-11-propositions.md:398`) comme **objet général**. Les idées ci-dessous portent sur des mécanismes qu'aucun lot ne décrit. Chacune donne son écart en une phrase.

---

## 1. Les « manèges » : fiche de vigilance par employé

- **Scène.** Le patron vit à Yopougon, sa deuxième boutique est à Adjamé. Chaque soir, la caisse tombe juste. Pourtant la marge baisse. Trois tours de main suffisent sans jamais créer d'écart de caisse :
  - le vendeur encaisse 15 000 en espèces, imprime le ticket, puis annule la facture une heure plus tard et garde l'argent ;
  - il baisse le prix d'un article, le vend, puis remonte le prix ;
  - il passe les paiements en espèces en « Wave » après la clôture (08-K), ou fait toujours ses remises au même « client ».

  Aucune de ces actions, prise seule, ne dépasse un seuil.
- **Métier.** Tous. C'est surtout utile à partir d'un employé que le patron ne voit pas travailler.
- **Ce qui existe.**
  - Chaque geste est tracé avec son auteur, son montant et sa boutique : `audit_log` (`backend/src/db/ci-baseline.sql:1367-1384`, migrations 119 et 120).
  - Les actions `cancel` et `delete` sont tracées dans la transaction (`backend/src/services/FactureService.ts:1065`, `:1426`).
  - `changer_prix` est tracé avec l'avant et l'après (`backend/src/services/ProduitService.ts:636`).
  - Le changement de mode est tracé (`backend/src/services/PaiementService.ts:830`, `changerMode`).
  - Les remises par ligne sont en base (`ci-baseline.sql:2333-2334`).
  - Les filtres du journal sont des fragments SQL fixes (`backend/src/services/AuditService.ts:121-131`).
  - **Ce qui manque : rien ne croise ces lignes dans le temps.** 26-D réagit à **un** événement qui dépasse **un** seuil. G3 additionne les remises. Le « classement des vendeuses » (`20-employes-paie.md:101-106`, plus tard) mesure la performance, pas la vigilance.
- **Écart avec l'existant.** Des motifs calculés sur 7 à 30 jours et croisés par auteur, et non des alertes unitaires.
- **Ce qu'il faudrait.**
  - **Base** : rien de nouveau. Ce sont des lectures de `audit_log`, `factures`, `paiements`, `mouvements_caisse` et `document_lignes`.
  - **API** : `GET /reports/vigilance?du&au&location_id`, réservée au patron (à rapprocher de la question 1 de la fiche 26). Chaque motif est une requête nommée, comme `CATEGORIES_JOURNAL`, sans saisie libre :
    - **A** : vente payée en espèces puis annulée ou supprimée par la même personne dans les 24 h ;
    - **B** : prix baissé, vendu, puis remonté dans la journée (« prix yo-yo ») ;
    - **C** : part des espèces dans les encaissements d'un vendeur nettement sous celle de sa boutique. C'est un indice d'espèces détournées vers le mobile money personnel. Supposé.
    - **D** : remises concentrées sur un même client ou sur le Client comptoir ;
    - **E** : changements de mode (08-K) de l'espèce vers un autre mode ;
    - **F** : gestes faits en dehors des heures où la caisse est ouverte. On **signale** sans bloquer, alors que les « heures d'accès » de `24-utilisateurs-roles.md:90` sont un blocage classé plus tard.
  - **Écran** : une carte par employé, avec le nombre d'occurrences de chaque motif sur la période, l'écart à la moyenne de la boutique et un lien vers chaque pièce. Le texte reste neutre : « à regarder », jamais « fraude ». Une boutique unique voit la même page, sans colonne de boutique.
- **Lots recoupés.** 26-A2 (les traces), 26-D (les alertes unitaires), G3 (les remises), 08-K (le changement de mode), 23-C (une seule définition de l'encaissé, à réutiliser pour le motif C).
- **Effort.** M : 6 requêtes, une page, des tests sur une journée rejouée.
- **Valeur : 4/5.** Elle répond à la peur numéro 1 du patron absent avec des données déjà en base, et sans matériel. Ce n'est pas 5 : les motifs sont supposés et il faudra les régler sur de vraies boutiques.
- **Risque.**
  - Faux positifs, qui accusent un employé honnête : le texte doit rester neutre et la page n'affiche aucun score unique.
  - Confidentialité : la page ne doit jamais être visible des employés.
  - Le motif C n'a de sens qu'au-delà d'un volume minimal de ventes.
- **Question au propriétaire.** Cette page est-elle réservée au patron, ou le gérant voit-il celle de ses vendeurs, mais jamais la sienne ?
- **Sources.** Besoin supposé, non vérifié. Les faits divers trouvés (gérants qui vident la caisse au Sénégal, détournement de 127 M FCFA dans un hypermarché à Soubré) sont des anecdotes, pas une mesure de fréquence. Extraits de recherche, pages non ouvertes, 11/12/2026 :
  - https://www.dakaractu.com/Il-vide-la-boutique-de-son-patron-pour-tenter-de-partir-en-Europe-le-projet-de-Mohamed-Saliou-Diallo-finit-en-prison_a274502.html
  - https://www.koaci.com/index.php/article/2026/07/21/cote-divoire/societe/cote-divoire-detournement-presume-de-127-millions-fcfa-dans-un-hypermarche-trois-agents-seront-juges-ce-mardi_198757.html

## 2. Contrôle surprise lancé depuis le téléphone du patron

- **Scène.** Un mardi à 15 h, le patron est au marché. Depuis son téléphone, il touche « Contrôler la caisse d'Adjamé ». Le caissier doit compter son tiroir tout de suite, sans voir l'attendu, sans clôturer et sans arrêter de vendre ensuite. Le patron peut aussi demander « Compter 5 articles » : le serveur tire au hasard 5 articles chers ou souvent manquants, et le magasinier les compte à l'aveugle. Cinq minutes plus tard, le patron voit l'écart. Le fait qu'un contrôle puisse tomber à tout moment suffit souvent à dissuader. C'est une pratique classique de contrôle interne, non sourcée ici.
- **Métier.** Tous. Au magasin unique, c'est aussi utile quand le patron s'absente.
- **Ce qui existe.**
  - Le comptage du tiroir n'a lieu qu'à la clôture (`backend/src/services/CaisseMagasinService.ts:659`, `cloturerSession`). L'aperçu rend `dernier_mouvement_id` (`:588`), ce qui permet un comptage exact pendant que la vente continue.
  - Le comptage à l'aveugle d'un inventaire existe (`pourRole`, `backend/src/services/InventaireService.ts:148`).
  - L'inventaire tournant ne se fait **que par catégorie** (`backend/src/validation/inventaire-schemas.ts:6-11`) : on ne peut pas choisir une liste d'articles.
  - **Ce qui ne fait pas l'affaire.** 08-C/2 prévoit `sessions_comptages`, mais seulement à la clôture. 08-I prévoit la relève, qui clôture la session.
- **Écart avec l'existant.** Un comptage **en cours de session**, déclenché à distance, et un mini-inventaire de N articles **tirés par le serveur**.
- **Ce qu'il faudrait.**
  - **Base** :
    - `controles_surprise` : type `tiroir` ou `articles`, boutique, demandé par, demandé le, fait par, fait le, attendu (figé au moment du comptage), compté, écart, motif ;
    - pour les articles, des lignes au même format que `inventaire_lignes`, **sans** créer d'inventaire.
  - **API** :
    - `POST /controles` (patron, et gérant selon la question) ;
    - `GET /controles/en-attente`, lu par l'écran de caisse à chaque appel normal : pas de push, l'écran le voit à son prochain chargement ;
    - `POST /controles/:id/compter` (caissier ou magasinier, à l'aveugle) ;
    - l'écart d'articles n'est **jamais** appliqué au stock d'office. Le gérant peut ensuite lancer un ajustement motivé (12-D).
  - **Écran** :
    - le patron touche « Contrôler » sur la ligne de la boutique ;
    - un bandeau bloquant apparaît sur l'écran de vente : « Contrôle demandé par le patron : comptez le tiroir » ;
    - le résultat s'affiche dans le rapport du soir (08-L).
- **Lots recoupés.** 08-C/2 (même grille de billets), 12-A et 12-D (stock), 26-D (une alerte si l'écart dépasse le seuil), 08-L.
- **Effort.** M.
- **Valeur : 4/5.** Elle donne au patron un geste actif, pas seulement des chiffres, et réutilise le comptage exact déjà en place.
- **Risque.**
  - Un contrôle d'articles ne doit pas entrer en conflit avec l'index « un inventaire en cours par emplacement » (`ci-baseline.sql:7152`) ni avec le blocage `INVENTAIRE_EN_COURS` du lot 12-A (`backend/src/services/ProduitService.ts:143`). C'est la raison pour laquelle on n'ouvre pas d'inventaire.
  - Une vente faite pendant le comptage : réutiliser l'astuce `dernier_mouvement_id`.
  - Un caissier qui ignore le contrôle : l'écran de vente le bloque au bout de N minutes ?
- **Question au propriétaire.** Le contrôle doit-il bloquer la vente jusqu'au comptage, ou seulement l'afficher, avec le retard visible par le patron ?
- **Sources.** Besoin supposé, non vérifié.

## 3. Le pouls de la boutique : ouverte, silencieuse ou coupée

- **Scène.** À 10 h, le patron regarde son téléphone : aucune vente à Adjamé depuis l'ouverture. Trois explications sont possibles :
  - la boutique n'est pas ouverte ;
  - il y a une coupure d'électricité ou de réseau ;
  - le personnel vend « sur le cahier » et met l'argent dans sa poche.

  Aujourd'hui, l'ERP ne permet pas de les distinguer. Le patron appelle, et on lui répond « courant a coupé ».
- **Métier.** Tous. C'est le plus utile là où les délestages sont fréquents.
- **Ce qui existe.**
  - 29-B détecte la coupure **dans le navigateur seulement** (`frontend/src/hooks/useNetworkStatus.ts:13-50`, sonde `/api/health` toutes les 5 s). Le serveur n'en garde aucune trace.
  - `sessions` n'a pas de colonne « vu pour la dernière fois » (`ci-baseline.sql:3820-3826`). `utilisateurs.dernier_login` ne date que la connexion (`ci-baseline.sql:4425`).
  - 26-D2 ne couvre que la caisse **restée ouverte** le soir. 08-H couvre la caisse oubliée.
- **Écart avec l'existant.**
  - Côté serveur : la présence de chaque poste et l'historique des coupures, déclarées au retour du réseau.
  - Pour le patron : « pas encore ouverte » et « silence anormal ».
- **Ce qu'il faudrait.**
  - **Base** : `postes_presence` (session, boutique, vu_le), mis à jour au plus une fois par minute par le middleware `authenticate` (`backend/src/middleware/auth.ts:78`) ; `coupures` (boutique, utilisateur, du, au, ventes_en_attente).
  - **API** :
    - au retour du réseau, `useNetworkStatus` envoie l'intervalle hors ligne qu'il a mesuré (`POST /presence/coupure`, avec une clé anti-doublon comme 29-B) ;
    - `GET /reports/pouls?date` renvoie, par boutique : heure d'ouverture de la caisse, dernier signe de vie, coupures du jour, et la plus longue période sans vente pendant que la caisse est ouverte.
  - **Écran** : une ligne par boutique sur l'accueil du patron (23-E) avec trois états : « Pas ouverte à 9 h 30 », « Coupure depuis 10 h 12 », « Ouverte, aucune vente depuis 2 h ». Elle apparaît aussi dans le rapport du soir. Au magasin unique : la même ligne, sans liste.
- **Lots recoupés.** 29-B (mesure côté navigateur), 23-E, 08-L, 26-D2 (la tâche planifiée sous `pg_advisory_lock` peut calculer « pas ouverte »), 29-G (les ventes du cahier pendant la coupure, plus tard, question 99).
- **Effort.** M.
- **Valeur : 4/5.** C'est la seule idée de ce fichier dont le contexte est sourcé (délestages répétés à Abidjan en 2026, commerçants qui réclament des compensations). Elle transforme « courant a coupé » en fait daté.
- **Risque.**
  - Une coupure d'électricité côté boutique ne se voit qu'**après coup** : le poste éteint n'envoie rien. L'accueil affiche donc « dernier signe de vie à 10 h 12 », jamais « coupure » en direct.
  - Le seuil d'un silence anormal dépend du métier : un grossiste vend peu de fois, mais gros.
  - Écrire la présence à chaque requête : la limiter à une fois par minute.
- **Question au propriétaire.** À quelle heure chaque boutique doit-elle être ouverte ? Faut-il une heure par boutique, et la signaler seulement, ou aussi l'envoyer dans le rapport du soir ?
- **Sources.** Extraits de recherche, pages non ouvertes, 11/12/2026 :
  - https://www.koaci.com/article/2026/03/31/cote-divoire/societe/cote-divoire-les-commercants-exigent-des-compensations-apres-les-coupures-delectricite_195464.html
  - https://fr.allafrica.com/stories/202603300319.html
  - https://connectionivoirienne.net/2026/03/27/delestages-electriques-quand-le-modele-ivoirien-montre-ses-limites/

  Fréquence chez les premiers clients : non vérifié.

## 4. Le soir, une page légère que le patron va chercher lui-même

- **Scène.** Le patron est au village, en 2G, sur un Android d'entrée de gamme. Ouvrir l'ERP charge plus d'un mégaoctet de JavaScript avant d'afficher un chiffre. Il renonce, et attend que le gérant lui envoie « le point » sur WhatsApp, un point que le gérant rédige lui-même.
- **Métier.** Tous. Cette page sert surtout au patron qui ne travaille pas en boutique.
- **Ce qui existe.**
  - Le paquet `vendor` de la version actuelle pèse **1 086 913 octets** non compressés (`frontend/dist/assets/vendor-*.js`, mesuré localement).
  - 29-D vise 400 Ko pour la **vente comptoir**, pas pour le patron.
  - 08-L est une carte dans le `Dashboard` de la SPA, plus un bouton `wa.me` envoyé depuis le téléphone qui consulte.
  - Le backend ne sert aucune page HTML. Une recherche de `text/html` dans `backend/src` ne donne rien.
- **Écart avec l'existant.**
  - Une page rendue par le serveur, sans l'application, sous 30 Ko.
  - Elle s'ouvre par un lien d'appareil révocable, gardé en favori ou sur l'écran d'accueil.
  - Le patron la **tire lui-même** : elle ne peut pas être rédigée ni filtrée par l'employé.
- **Ce qu'il faudrait.**
  - **Base** : `liens_appareil` (utilisateur, jeton haché, appareil, créé le, dernier usage, révoqué le), sur le modèle de `sessions`.
  - **API** :
    - `GET /p/soir?date` renvoie du HTML et du CSS en ligne, sans script. Le contenu est celui de 08-L, construit sur `ChiffresService.chiffres` (`backend/src/services/ChiffresService.ts:51`) et sur le pouls (idée 3) ;
    - la page est en lecture seule, sans aucune action ;
    - le jeton est limité au patron, révocable depuis « Appareils connectés » (24-F), avec une limite de débit ;
    - un bouton « Partager » permet au patron de transférer la page à son associé, sous sa propre responsabilité.
  - **Écran** : rien dans la SPA, sauf « Créer mon lien du soir » dans Mon profil.
- **Lots recoupés.** 08-L (le contenu), 23-C (une seule définition), 24-F (les appareils), 29-D et 29-I, 03-L (les `liens_publics` prévus pour les documents : même famille de jetons).
- **Effort.** M (S si 08-L est déjà fait).
- **Valeur : 4/5.** Elle rend le contrôle possible là où il est le plus difficile, et ferme la porte au rapport arrangé par le gérant. Ce n'est pas 5 : le coût des données et la part des Android d'entrée de gamme ne sont pas vérifiés.
- **Risque.**
  - **Sécurité** : un lien qui donne les chiffres sans mot de passe. Il faut un jeton long et révocable, l'heure de dernier usage visible, la lecture seule, et aucune donnée client nominative.
  - Une deuxième façon de rendre les mêmes chiffres : la page doit appeler les mêmes services, jamais son propre SQL.
- **Question au propriétaire.** Accepte-t-on un lien sans mot de passe à chaque ouverture (plus simple en 2G), ou exige-t-on un code à 4 chiffres à chaque fois ?
- **Sources.** Taille du paquet : mesure locale. Débit et téléphones du patron : non vérifiés.

## 5. Absence du patron : pouvoirs délégués avec une date de fin

- **Scène.** Le patron part trois semaines à Guangzhou ou à Dubaï acheter de la marchandise. Pratique supposée pour l'informatique et l'habillement. Il doit soit donner son mot de passe au gérant, soit tout bloquer. À son retour, il ne sait pas ce qui a changé pendant son absence.
- **Métier.** Informatique et habillement (importateurs), grossiste.
- **Ce qui existe.**
  - Les rôles sont fixes : `utilisateurs.role_id` (`ci-baseline.sql:4429`).
  - Les affectations n'ont aucune date (`user_location_roles`, `ci-baseline.sql:4334-4340`).
  - Rien n'expire, à part la session.
  - 24-E donne au gérant la gestion de son équipe de façon **permanente**.
  - 24-I prévoit l'accord par code, mais sans durée.
  - Une recherche de « délégat », « temporaire » ou « voyage au sens absence » dans `docs/plan` ne donne aucune occurrence.
- **Écart avec l'existant.** Des pouvoirs bornés **dans le temps et en montant**, qui reviennent seuls à la date prévue, et un résumé de ce qui s'est passé pendant l'absence.
- **Ce qu'il faudrait.**
  - **Base** : `delegations` (de, à, du, au, pouvoirs jsonb pris dans une liste fermée : accorder une remise jusqu'à X, rembourser jusqu'à Y, recevoir la remise de caisse 08-J, débloquer un compte ; motif ; révoquée le).
  - **API** :
    - `AccordService` (24-I) et les contrôles de rôle consultent la délégation en cours ;
    - chaque geste fait sous délégation est tracé « sous délégation de … » (`AuditService.trace`) ;
    - `GET /delegations/:id/bilan` liste ce qui a été fait sous délégation, plus les motifs de l'idée 1 sur la période.
  - **Écran** : « Je m'absente » (dates, personne, pouvoirs) ; un bandeau chez le gérant (« Pouvoirs du patron jusqu'au 05/01 ») ; à la fin, une page « Pendant votre absence ».
- **Lots recoupés.** 24-I (accords), 24-E (équipe), 24-H (rôles), 08-J (destinataire de la remise), questions 2 et 8 de la fiche 24 (elles restent ouvertes et sont citées ici sans être tranchées).
- **Effort.** M.
- **Valeur : 3/5.** Elle évite le mot de passe prêté, qui est le vrai trou de sécurité. Mais elle dépend de 24-I et d'un usage supposé.
- **Risque.** Une délégation oubliée qui ne finit jamais : la date de fin doit être obligatoire, avec 30 jours au plus.
- **Question au propriétaire.** Les premiers clients s'absentent-ils longtemps ? À qui confient-ils la boutique aujourd'hui, et avec quels pouvoirs ?
- **Sources.** Pratique des achats à l'étranger : non vérifiée.

## 6. La photo comme preuve à la clôture

- **Scène.** Le soir, le caissier saisit « compté 87 500 » et « solde Wave 412 300 ». Le patron n'a que des chiffres tapés à la main. Une photo du tiroir étalé, une capture du solde Wave ou Orange Money, une photo de l'enveloppe remise et signée : cela suffit souvent à couper court aux discussions.
- **Métier.** Tous.
- **Ce qui existe.**
  - Les pièces jointes ne visent que des pièces commerciales (`backend/src/services/AttachmentService.ts:6-8`) : pas `sessions_caisse`.
  - 08-C/2 prévoit un solde du téléphone marchand **saisi en chiffre**, facultatif (`08-caisse.md:148`).
  - 08-J prévoit une `photo` sur les transferts d'argent (`08-caisse.md:207`).
  - 26-E prévoit des pièces jointes « là où il y a du papier ».
  - Aucun de ces lots ne prévoit une photo de clôture, ni une compression sur le téléphone.
- **Écart avec l'existant.** Une photo attachée à la **session de caisse**, compressée dans le navigateur (≤ 150 Ko, pour que la 3G suffise), et visible dans le rapport du soir.
- **Ce qu'il faudrait.**
  - **Base** : le type `session_caisse` dans `ATTACHMENT_ENTITY_TYPES`, avec un rôle de pièce : `tiroir`, `solde_operateur`, `remise`.
  - **API** : l'envoi passe par la route existante des pièces jointes, réservée à l'auteur de la clôture, une fois la session close.
  - **Écran** : dans la clôture, « Prendre en photo (facultatif) » avec `<input capture>`, réduction dans un canvas avant l'envoi, et une vignette dans 08-L.
- **Lots recoupés.** 08-C/2, 08-J, 26-E, 29-E (la caméra), 08-L.
- **Effort.** S (si 26-E est fait), sinon M.
- **Valeur : 3/5.** Peu coûteuse, avec un vrai effet dissuasif. Mais une photo ne prouve pas le montant compté.
- **Risque.**
  - Stockage : 150 Ko × boutiques × jours. Il faut une durée de conservation.
  - Une photo du tiroir peut montrer des personnes : ne cadrer que le tiroir.
- **Question au propriétaire.** Photo facultative (proposé), ou obligatoire au-delà d'un écart ?
- **Sources.** Besoin supposé, non vérifié.

## 7. Accord à distance : la demande voyage par `wa.me`, le serveur garde la main

- **Scène.** Un client exige 10 % de remise sur un ordinateur, et le patron est absent. Avec 24-I, il faut que le gérant soit **sur place** pour taper son code. Aujourd'hui, le vendeur appelle le patron, qui dit « fais-lui », et rien ne garde la trace de cet accord.
- **Métier.** Informatique (négociation), grossiste.
- **Ce qui existe.**
  - 24-I : un accord **sur place** par code PIN, la table `accords`, `accord: { pin, motif }` envoyé dans l'appel métier (`24-utilisateurs-roles.md:178-186`).
  - La question 6 de la fiche 24 demande « Accord à distance, par téléphone ? » (`:203`), **sans mécanisme décrit**.
- **Écart avec l'existant.** Un mécanisme dans lequel `wa.me` ne sert qu'à **porter le lien**. La décision se prend sur le serveur, par le patron connecté à son propre compte. Cela respecte la contrainte 2.
- **Ce qu'il faudrait.**
  - **Base** : `demandes_accord` (action, pièce en brouillon, montant, demandeur, statut, accordée par, motif, expire le, avec 10 minutes par défaut).
  - **API** : `POST /accords/demandes` ; `GET /accords/demandes/:id`, ouvert par le patron connecté ; `POST …/accorder` ou `…/refuser` ; la vente relit la demande et passe si celle-ci est accordée, non expirée, et porte sur **le même panier** (empreinte, comme 07-A).
  - **Écran** :
    - chez le vendeur : « Demander l'accord du patron » ouvre `wa.me/<numéro du patron>?text=…lien…`, puis l'écran attend la réponse en relisant toutes les 5 s ;
    - chez le patron : le lien ouvre une page légère (voir idée 4), avec « Accorder » ou « Refuser ».
- **Lots recoupés.** 24-I, 10-C et 03-E (plancher), 06-C2 (dépassement de crédit), 07-A (empreinte du panier), idée 4.
- **Effort.** M, après 24-I.
- **Valeur : 3/5.** Utile quand le patron s'absente souvent. Mais cette idée **dépend d'une question ouverte** et de 24-I.
- **Risque.**
  - Le panier modifié après l'accord : l'empreinte doit correspondre.
  - Le téléphone du patron volé : le lien seul ne suffit pas, il faut sa session.
- **Question au propriétaire.** C'est la question 6 de la fiche 24, telle quelle : un accord à distance par téléphone est-il voulu ? Ce fichier ne fournit qu'un mécanisme possible.
- **Sources.** Besoin supposé, non vérifié.

---

**Écartées.**
- Notifications poussées au téléphone : plus tard (`23:103`, `26:96`, `29:101`).
- Rapport du soir par `wa.me` depuis la boutique : 08-L.
- Alerte d'annulation, de paiement supprimé, d'écart, de caisse restée ouverte : 26-D1/D2.
- Clôture à l'aveugle : 08-C/2.
- Remises par vendeur : G3.
- Ticket vérifiable par QR : le QR est imposé par la FNE (`faits/fne.md:23`, 03-L), et « DUPLICATA » sur la réimpression est déjà traité (27, `27-documents-pdf.md:131`, `:176`).
- Retenir le manquant au caissier : question 17 tranchée.
- Heures d'accès bloquantes : plus tard (`24:90`). L'idée 1 se contente de les signaler.
- Vente pendant une coupure : 29-G (plus tard).
- Icône sur l'écran d'accueil : 29-I.
- Appareils connectés et coupure d'un compte : 24-F, 24-B.
- Caméra de surveillance : hors du champ de l'ERP.
