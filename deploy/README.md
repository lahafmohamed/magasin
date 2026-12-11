# Déploiement multi-clients (modèle SaaS single-tenant)

Outillage pour vendre le programme en abonnement : **une instance par client**
(DB + backend pm2 + frontend statique + vhost nginx) sur un même VPS.
Aucune instance n'a encore été installée par ces scripts (audit du
2026-11-27) : les instances existantes ont été montées à la main, et
`ecosystem.config.js`, à la racine, reste celui de l'instance `hitek`.

## Layout sur le VPS

```
~/clients/<slug>/
  magasin/            clone du dépôt (backend + frontend buildés)
  nginx-<slug>.conf   vhost généré (symlinké dans /etc/nginx/sites-enabled)
  suspendu.html       page affichée quand le client est suspendu
  SUSPENDED           fichier drapeau (présent = accès coupé, 503)
~/backups/<slug>/     dumps horaires + quotidien/ + mensuel/ (voir « Sauvegardes »)
~/.config/nolyx/sauvegarde.env   réglages de la copie hors serveur (hors dépôt, chmod 600)
```

Un client = un slug (`[a-z0-9-]`), un domaine, un port API unique, une base
`<slug>_db` avec son utilisateur `<slug>_user`, un process pm2 `<slug>-api`.
Aucun secret dans pm2 : `backend/.env` (chmod 600) est chargé par dotenv.

## Provisionner un nouveau client

```bash
./deploy/provision-client.sh acme acme.nolyxci.com 6200
```

Le script crée la DB, clone, écrit `.env`, builde, **bootstrap la base vierge
via `backend/scripts/ci-db-setup.mjs`** (baseline + données de référence +
admin + `schema_migrations`) — la chaîne de migrations n'est pas rejouable sur
une DB vierge, le baseline est la seule voie supportée. Puis pm2 + vhost +
cron de sauvegarde. Il affiche à la fin :

- les identifiants admin générés (changement forcé au 1er login) ;
- les deux commandes `sudo` restantes (symlink nginx + certbot).

Ports : garder une convention, ex. 6100 hitek, 6000 pbd, 6200+ nouveaux
clients. Le script refuse un port déjà écouté.

## Instance de démonstration (outil de vente)

```bash
./deploy/provision-client.sh demo demo.nolyxci.com 6300 --demo
```

Connexion : `demo / Demo2026!` (pas de changement forcé). Reset nocturne des
données (les visiteurs peuvent tout toucher, la démo redevient propre) :

```cron
0 4 * * * /chemin/deploy/reset-demo.sh >> ~/clients/demo/reset.log 2>&1
```

**Seule une base marquée démo se vide** (lot 28-G1). `reset-demo.sh` lance
`seed-hitek-demo.mjs`, qui vide ventes, achats, stock, caisse, écritures,
contacts, personnel et journal de la base désignée par le `.env`, puis
recharge la boutique informatique de démonstration (le « Client comptoir »
compris). Il refuse toute base dont `company_settings.mode_demo` n'est pas
vrai (code de sortie 2, rien n'est touché). `provision-client.sh --demo` pose
la marque ; un client normal ne l'a jamais. Comptes, réglages, sites et plan
comptable ne sont pas touchés.

Une démo installée avant la migration 114 refuse son reset chaque nuit tant
qu'elle n'est pas marquée. Une seule fois, **sur la base de la démo
seulement** :

```bash
cd ~/clients/demo/magasin/backend && node migrate.mjs
psql -d demo_db -c "INSERT INTO company_settings (id, mode_demo) VALUES (1, true) ON CONFLICT (id) DO UPDATE SET mode_demo = true"
```

La démo a sa caisse dès l'installation (lot 08-G) : la vente en espèces
demande seulement de l'ouvrir. Pas encore fait (lot 28-G2) : démos par
métier, comptes et mots de passe remis à neuf chaque nuit, caisse ouverte
d'office après le reset.

## Suspension pour impayé

```bash
./deploy/suspend-client.sh acme on    # coupe l'accès (503 + page FR) — immédiat
./deploy/suspend-client.sh acme off   # réactive
```

Sans sudo, sans reload nginx : le vhost teste le fichier `SUSPENDED` à chaque
requête. Les données et l'API restent intactes — la réactivation est
instantanée après paiement.

> Limite connue : le backend écoute sur toutes les interfaces. Le pare-feu du
> VPS doit bloquer les ports API en entrée (seuls 80/443/SSH ouverts), sinon
> `http://IP:<port>` contournerait la suspension. Vérifier : `sudo ufw status`.

## Sauvegardes (lot 28-A)

Objectif : **jamais plus d'une heure de ventes perdue, même si le serveur
brûle.**

- **Toutes les heures, 24 h sur 24** (cron posé par le provisionnement, ou par
  `bash deploy/cron-sauvegarde.sh`, qui remplace l'ancienne ligne nocturne) :
  `backup-all-clients.sh` appelle pour chaque client
  `backend/scripts/backup-db.sh ~/backups/<slug>`. Une heure fixe dans la
  journée aurait dépendu du fuseau du serveur ; toutes les heures, non.
- **Chaque passage** : `pg_dump`, fichier relu par `pg_restore --list` avant
  d'exister, puis copie **chiffrée** (`age`) envoyée par `rclone` vers un
  stockage chez un autre hébergeur et **vérifiée** sur place (taille de
  l'objet distant). Les pièces jointes sont dans la base : elles suivent.
- **Rétention au nombre**, en local comme à distance : 48 horaires, la
  première de chaque jour pendant 30 jours, la première de chaque mois pendant
  12 mois. Des semaines d'échecs ne vident jamais le dossier ; le distant n'est
  jamais « synchronisé » (une perte du disque local ne l'efface pas).
- **Échec** (dump, relecture, chiffrement, envoi, stockage non réglé) : code
  de sortie 1, ligne dans `~/backups/backup.log`, appel de
  `BACKUP_ALERT_URL`. Un client en échec n'arrête pas les suivants.
- **État pour l'admin** : `~/backups/<slug>/derniere-sauvegarde.json`, lu par
  `GET /api/health/sauvegarde` (variable `BACKUP_STATUS_FILE` du `.env` du
  client) et affiché dans Paramètres : dernière sauvegarde, dernière copie
  hors du serveur, alerte si plus de 2 heures.
- Avant une mise à jour, `update-client.sh` fait une sauvegarde locale
  (`--local`) : un stockage distant en panne ne bloque pas une mise à jour.

### Mise en service (une fois par serveur, par l'exploitant)

Tant que ces étapes ne sont pas faites, chaque passage horaire garde la copie
locale mais finit en échec « copie hors serveur » (et alerte si
`BACKUP_ALERT_URL` est réglée).

1. **Outils** : `age` (paquet `age` sous Debian/Ubuntu) et `rclone`
   (paquet ou https://rclone.org/install/).
2. **Clé de chiffrement, créée HORS du serveur** (sur votre poste) :
   `age-keygen -o nolyx-sauvegardes.key`. Gardez ce fichier dans votre
   gestionnaire de mots de passe **et** sur papier : sans lui, aucune copie ne
   se relit. Seule la ligne `# public key: age1…` va sur le serveur.
3. **Stockage** : un seau chez un autre hébergeur que le VPS (Backblaze B2,
   Cloudflare R2, Scaleway, Wasabi… — compatible S3), avec une clé d'accès
   limitée à ce seau. `rclone config` crée le remote ; vérifiez par
   `rclone lsd <remote>:`.
4. **Réglages** : `mkdir -p ~/.config/nolyx && cp deploy/sauvegarde.env.example ~/.config/nolyx/sauvegarde.env && chmod 600 ~/.config/nolyx/sauvegarde.env`,
   puis remplir `BACKUP_REMOTE`, `BACKUP_AGE_RECIPIENTS`, `BACKUP_ALERT_URL`
   (et `BACKUP_OK_URL` pour être prévenu si le cron s'arrête). **Jamais dans
   le dépôt : il est public.**
5. **Cron** : `bash deploy/cron-sauvegarde.sh`, puis `crontab -l` pour voir la
   ligne horaire.
6. **Clients existants** : ajouter au `backend/.env` de chacun
   `BACKUP_STATUS_FILE=$HOME/backups/<slug>/derniere-sauvegarde.json`
   (chemin absolu), puis `pm2 restart <slug>-api`. Les nouveaux clients
   l'ont d'office.
7. **Preuve** : lancer un passage à la main
   (`bash deploy/backup-all-clients.sh`), puis la restauration depuis le
   distant ci-dessous. La mise en service est faite quand une copie de moins
   d'une heure existe hors du serveur **et** se restaure.

### Restaurer depuis la copie hors serveur

```bash
# la clé privée est apportée le temps de l'opération, puis effacée
bash deploy/recuperer-sauvegarde.sh acme ./nolyx-sauvegardes.key   # affiche le .dump obtenu
bash deploy/test-restore.sh acme ~/restauration/acme/<fichier>.dump
shred -u ./nolyx-sauvegardes.key
```

`recuperer-sauvegarde.sh` prend la plus récente du palier `horaire` (ou
`quotidien` / `mensuel` en 4e argument) et la déchiffre. La restauration
complète d'un client (base, numérotation, pm2) est le lot 28-B.

### Test de restauration

Une sauvegarde non testée n'existe pas :

```bash
bash deploy/test-restore.sh acme            # dernier dump local
bash deploy/test-restore.sh acme <fichier>  # un dump donné
```

Restaure dans une base jetable, vérifie les comptages et l'équilibre
débit/crédit du grand livre, puis supprime la base.

## Propriétaire de la base et rôle de l'API (lot 28-I)

Chaque client a deux rôles PostgreSQL :

- `<slug>_owner`, **sans connexion**, possède la base, le schéma et chaque
  table. Les migrations, le vidage de la démo et la restauration tournent sous
  ce rôle : l'utilisateur système de déploiement s'y connecte par le socket,
  sans mot de passe, et agit en son nom (`SET ROLE`, variable `DB_OWNER_ROLE`
  lue par `migrate.mjs`, `ci-db-setup.mjs` et `seed-hitek-demo.mjs` ; fonctions
  dans `lib-proprio.sh`).
- `<slug>_user`, le rôle de `backend/.env`, celui de l'API : lire et écrire les
  données, utiliser les séquences. Il ne crée, ne vide, ne modifie ni ne
  supprime aucune table, ne retire aucun trigger, et sur le journal d'audit il
  ne peut que lire et ajouter. Plus personne d'autre ne se connecte à la base.

`provision-client.sh` installe les deux rôles sur un client neuf ;
`update-client.sh` migre sous le propriétaire puis réapplique et contrôle les
droits. Les tables créées par une migration sont ouvertes à l'API par les
privilèges par défaut ; une table que l'API doit seulement lire le dit dans sa
migration (`REVOKE` explicite).

**Client provisionné avant 28-I** (l'API possède encore sa base ;
`update-client.sh` l'annonce à chaque passage) — une fois, après une sauvegarde :

```bash
bash deploy/droits-base.sh acme
# base qui ne suit pas les noms <slug>_db / <slug>_user :
bash deploy/droits-base.sh --base <base> --app <rôle de l'API> --proprio <slug>_owner
```

Le script crée le propriétaire, lui passe la base et chaque objet, ne laisse à
l'API que les données, puis contrôle le catalogue (sortie en erreur si un objet
n'appartient pas au propriétaire, si l'API peut vider une table ou toucher au
journal). Rejouable.

Il **refuse avant toute écriture** :

- un rôle d'API qui est l'utilisateur qui lance le script (il resterait membre
  du propriétaire, donc capable de tout) ;
- un rôle d'API qui possède une autre base : `REASSIGN OWNED` reprend les
  bases du rôle **sur tout le serveur**, pas seulement celle où il tourne
  (vérifié sur PostgreSQL 18 : lancé dans une base, il a changé le propriétaire
  d'une seconde base du même rôle).

Et il s'arrête, sans changer aucun droit, si un objet appartient à un troisième
rôle (ni l'API ni le propriétaire) : les droits sont donnés au nom du
propriétaire et ne couvriraient pas cet objet.

### Instance hitek (`HitekDb`, hors `~/clients/`)

Les deux refus la visent : l'API s'y connecte avec le compte système
`mohamed` (socket), qui possède `HitekDb`, chaque objet et d'autres bases, et
n'a pas `CREATEROLE`. On ne la reprend pas en place : on la **restaure sous un
propriétaire neuf**, ce que `pg_restore --no-owner --role` fait proprement.
Rien de cette procédure n'a tourné sur le serveur ; elle a été rejouée de bout
en bout sur une base locale (PostgreSQL 18 sous Windows, connexion par mot de
passe et non par socket — voir la feuille de route, Suivi 28-I).

1. Migrations 119 et 120 : elles passent sous `mohamed` comme aujourd'hui
   (`node migrate.mjs`, après la sauvegarde habituelle). `mohamed` possède
   `audit_log`, et ni l'une ni l'autre n'écrit de ligne du journal : l'ACL posée
   à la main (`UPDATE`/`DELETE` retirés au propriétaire) ne gêne pas.
2. En superutilisateur PostgreSQL (accès root, une fois) :
   ```sql
   CREATE ROLE hitek_owner NOLOGIN;
   CREATE ROLE hitek_api LOGIN PASSWORD '<nouveau mot de passe>';
   GRANT hitek_owner, hitek_api TO mohamed;
   CREATE DATABASE "HitekDb28i" OWNER hitek_owner;
   ```
3. Sous `mohamed`, API arrêtée (une vente passée après la sauvegarde serait
   perdue) :
   ```bash
   pm2 stop hitektest-api
   pg_dump -Fc -d HitekDb -f ~/backups/hitektest/avant-28i.dump
   pg_restore --no-owner --no-acl --role=hitek_owner -d HitekDb28i ~/backups/hitektest/avant-28i.dump
   bash deploy/droits-base.sh --base HitekDb28i --app hitek_api --proprio hitek_owner
   ```
4. `backend/.env` : `DB_NAME=HitekDb28i`, `DB_USER=hitek_api`, son mot de passe,
   `DB_HOST=localhost` (vérifier que `pg_hba.conf` accepte `hitek_api` par mot
   de passe). `pm2 restart hitektest-api`, puis `curl localhost:6100/api/health`
   et une connexion réelle. `HitekDb` reste intacte : revenir en arrière =
   remettre l'ancien `.env`.
5. Migrations suivantes, sous le propriétaire :
   `env DB_HOST=/var/run/postgresql DB_USER=mohamed DB_PASSWORD= DB_OWNER_ROLE=hitek_owner node migrate.mjs`
   puis le même `droits-base.sh`.

Limite : un attaquant qui obtient un shell sous l'utilisateur système de
déploiement garde l'accès propriétaire par le socket. La séparation protège
contre une faille de l'application (injection SQL, mot de passe de `.env`
volé), pas contre la prise du serveur.

## Journal d'audit en ajout seul (lot 26-B)

Depuis la migration 119, une ligne du journal ne se modifie ni ne s'efface :
`UPDATE`, `DELETE` et `TRUNCATE` sur `audit_log` répondent « Journal d'audit :
ajout seul ». Seul `seed-hitek-demo.mjs` (démo) vide le journal, en coupant le
trigger de vidage dans sa transaction. Une migration de rattrapage qui devrait
corriger des lignes fait de même et le dit en tête de fichier. Le propriétaire
de la table peut retirer le trigger : depuis 28-I, l'API ne l'est plus.

## Restaurer un client (lot 28-B)

```bash
bash deploy/restore-client.sh acme                      # dernière sauvegarde locale
bash deploy/restore-client.sh acme <fichier.dump>       # une sauvegarde donnée
bash deploy/restore-client.sh acme <fichier> --saut 5000
```

Le client doit exister sur le serveur (sur un serveur neuf :
`provision-client.sh`, puis `recuperer-sauvegarde.sh` pour la copie hors
serveur, puis cette commande). Le script relit la sauvegarde, arrête l'API,
met la base actuelle de côté (`~/backups/<slug>/avant-restauration_….dump`),
restaure, joue les migrations du code en place, **fait sauter la numérotation
de 1 000** (aucun numéro déjà remis à un client ne revient ; saut écrit au
journal d'audit avec la date de la sauvegarde), puis contrôle les chiffres
(`backend/scripts/verifier-base.mjs` : grand livre équilibré, stock, valeur du
stock, payé des factures). Un contrôle en échec laisse l'API arrêtée (code 1).
À la fin : « Données jusqu'au … : ressaisissez les ventes faites depuis ».

`verifier-base.mjs --json > avant.json` avant une opération risquée, puis
`verifier-base.mjs --comparer avant.json` après : chaque chiffre qui change est
nommé. `test-restore.sh` l'appelle et sort en code 1 sur un contrôle en échec.

## Mettre à jour les clients (nouvelle version du logiciel)

```bash
bash deploy/update-client.sh acme    # un client
bash deploy/update-client.sh --all   # tout le parc
```

Par client : sauvegarde DB → `git pull --ff-only` → build backend →
`node migrate.mjs` → build frontend → `pm2 restart` → health check. Le
frontend étant servi depuis `dist/` par nginx, seul l'API redémarre (~2 s de
coupure).

**La première étape en échec arrête ce client** (lot 28-D1) : son API n'est
pas redémarrée, l'étape fautive est nommée, le script sort en code 1. Avec
`--all`, les clients suivants sont mis à jour quand même, et la dernière ligne
nomme ceux qui ont échoué. Après une migration ratée, **ne pas redémarrer
l'API à la main** : l'ancien code tourne encore en mémoire, le nouveau est
compilé, et les migrations précédant la fautive sont peut-être appliquées.
Corriger, puis relancer la mise à jour de ce client. (Version testée et retour
arrière automatique : lot 28-D2.)

**Avant la mise à jour qui apporte la migration 121** (lot 10-A, stock
fantôme), lister les produits que la reprise va ranger dans un emplacement
(stock saisi sans emplacement, ventes déduites du total seul) — la version en
place n'a pas encore `verifier-base.mjs`, d'où la requête :

```bash
psql -d <slug>_db -c "SELECT p.reference, p.stock AS total, COALESCE(SUM(spl.quantite) FILTER (WHERE sl.actif), 0) AS emplacements FROM produits p LEFT JOIN stock_par_location spl ON spl.produit_id = p.id LEFT JOIN stock_locations sl ON sl.id = spl.location_id GROUP BY p.id HAVING p.stock IS DISTINCT FROM COALESCE(SUM(spl.quantite) FILTER (WHERE sl.actif), 0) ORDER BY p.reference"
```

Garder la sortie avec la sauvegarde. Après la mise à jour, la liste des
produits repris se lit par
`SELECT * FROM mouvements_stock WHERE reference_liee = 'REPRISE-10A'`, et
`node scripts/verifier-base.mjs` (dossier `backend` du client) ne signale plus
d'écart entre total et emplacements. La reprise échoue sans rien écrire si la
base n'a aucun emplacement actif. Depuis la 122, le stock d'un produit ne
s'écrit plus en direct : un script maison qui faisait
`UPDATE produits SET stock = …` échoue (« il change par un mouvement à un
emplacement »).

**Mise à jour vers la 126 (lot 15-C)** : chaque mouvement de stock porte sa
valeur, et la valeur de chaque ligne de stock au moment de la mise à jour est
gardée (`stock_valeur_ouverture`). `verifier-base.mjs` contrôle ensuite, ligne
par ligne, « ouverture + valeur des mouvements = valeur du stock » : un écart
désigne un chemin qui a bougé le stock sans mouvement, ou un script maison qui
écrit le mouvement avant de bouger le stock (il doit bouger le stock d'abord,
dans la même transaction). Rien à faire à la main ; lancer le contrôle après
la mise à jour.

**Mise à jour vers la 127 (lot 12-D/1)** : une correction de stock hors
inventaire (`POST /api/produits/:id/mouvements`, `PATCH /api/produits/:id/stock`)
est réservée au gérant et à l'admin, n'accepte plus que `ajustement` ou
`perte`, et exige `motif_code` (`casse`, `vol`, `perime`, `erreur`,
`consommation`, `don`, `trouve`). Un script ou un compte dépôt qui passait par
ces routes reçoit 403 ou 400 : le dépôt corrige désormais par un inventaire.
Les écarts d'inventaires déjà validés reçoivent le motif `inventaire`.

**Mise à jour vers la 128 (lot 13-C)** : une seule table d'affectations
(`user_location_roles`). Les affectations de l'ancien écran « Affectations »
(`utilisateur_locations`) y sont **ajoutées** : un employé peut donc gagner un
emplacement qu'il n'avait que sur cet écran. **Avant la mise à jour**, lister
ces droits ajoutés et les montrer au patron (à retirer ensuite sur la fiche de
l'utilisateur s'il n'en veut pas) :

```sql
SELECT u.username, sl.nom AS emplacement, ul.est_defaut
  FROM utilisateur_locations ul
  JOIN utilisateurs u ON u.id = ul.utilisateur_id
  JOIN stock_locations sl ON sl.id = ul.location_id
 WHERE NOT EXISTS (SELECT 1 FROM user_location_roles r
                    WHERE r.utilisateur_id = ul.utilisateur_id
                      AND r.location_id = ul.location_id)
 ORDER BY 1, 2;
```

Chaque employé affecté garde au plus un emplacement par défaut (celui de sa
fiche, sinon celui de l'ancien écran, sinon sa plus ancienne affectation).
L'écran « Affectations » et `/api/user-location-assignments` n'existent plus :
les emplacements se cochent sur la fiche de l'utilisateur (admin), l'équipe se
lit dans le panneau de l'emplacement (gérant, admin).

**Mise à jour du lot 13-D1 (sans migration)** : un vendeur ou un caissier ne
vend, ne livre, ne facture et n'encaisse plus que dans les boutiques cochées
sur sa fiche ; l'argent entre dans le tiroir de **sa** boutique, même pour la
facture d'une autre. Exception : un compte sans aucune affectation vend encore
quand il n'existe qu'un magasin actif. **Avant la mise à jour**, lister les
vendeurs qui n'auraient plus de boutique (ils recevraient « Vous n’êtes
affecté à aucune boutique ») et les affecter sur leur fiche :

```sql
SELECT u.username, r.nom AS role
  FROM utilisateurs u JOIN roles r ON r.id = u.role_id
 WHERE u.actif AND r.nom IN ('magasin_staff', 'caissier')
   AND NOT EXISTS (SELECT 1 FROM user_location_roles ulr
                     JOIN stock_locations sl ON sl.id = ulr.location_id
                    WHERE ulr.utilisateur_id = u.id
                      AND sl.location_type = 'magasin' AND sl.actif)
   AND (EXISTS (SELECT 1 FROM user_location_roles x WHERE x.utilisateur_id = u.id)
        OR (SELECT count(*) FROM stock_locations
             WHERE location_type = 'magasin' AND actif) > 1)
 ORDER BY 1;
```

**Mise à jour vers la 129 (lot 13-E/1)** : un transfert s'expédie (le stock
quitte le départ), puis se réceptionne (il entre à l'arrivée, le manquant
devient une perte). Les transferts déjà livrés ne changent pas. Un transfert
resté « en cours » d'avant la mise à jour n'a pas de date d'expédition : il ne
se réceptionne pas ici. **Avant la mise à jour**, vérifier qu'il n'y en a pas
(l'ancienne exécution passait par « en cours » dans la même transaction, la
requête doit rendre 0) :

```sql
SELECT numero_transfer, date_transfer FROM stock_transfers WHERE statut::text = 'en_cours';
```

« Exécuter » d'un coup est désormais réservé au gérant et à l'admin : prévenir
le dépôt qu'il clique « Expédier », et la boutique « Réceptionner » (menu
Transferts, ouvert au vendeur et au caissier pour leurs boutiques).

**Mise à jour vers la 130 (lot 03-B)** : une vente se compte en francs
entiers. La migration arrondit au franc inférieur, en faveur du client, chaque
facture ouverte dont le reste dû a des centimes (« 1 F dû à vie » après
7 003 payés sur 7 003,50) : total, reste et statut recalculés, une ligne au
journal d'audit et un crédit « ajustement » au compte client par facture.
**Avant la mise à jour**, lister ces factures pour les garder avec la
sauvegarde :

```sql
SELECT numero_facture, total, montant_paye, total - COALESCE(montant_paye, 0) AS reste
  FROM factures
 WHERE deleted_at IS NULL AND statut IN ('en_attente', 'partielle')
   AND total - COALESCE(montant_paye, 0) > 0
   AND total - COALESCE(montant_paye, 0) <> trunc(total - COALESCE(montant_paye, 0))
 ORDER BY numero_facture;
```

**Lire la sortie de `migrate.mjs`** : la dernière NOTICE dit combien de
factures ont été arrondies, et une NOTICE « laissée telle quelle » nomme
chaque facture dont le reste ne tombe pas juste même arrondi (déjà payée en
partie avec des centimes) — à régler à la main avec le patron (avoir ou
paiement). Ensuite, une facture ou une ligne de facture en centimes est
refusée par la base (422) : un script maison qui écrit des centimes sur une
facture échoue. Les paiements, acomptes client, mouvements de caisse,
dépenses et compensations n'acceptent plus de centimes (400) ; les achats les
gardent.

**Mise à jour du lot 03-A (sans migration)** : un bon de livraison reprend le
prix et les remises de sa ligne de devis, et la facture recopie le bon ; une
ligne livrée 0 n'est plus ni sortie du stock ni facturée. `POST
/api/devis/:id/convert` n'existe plus (404) : un script qui l'appelait facture
chaque bon par `POST /api/bons-livraison/:id/convert`. Les anciens bons ne sont
pas corrigés : **après la mise à jour**, lancer `node scripts/verifier-base.mjs`
(dossier `backend` du client) et lire ses « points à vérifier » — bons dont le
total diffère de la somme des lignes, ou dont une ligne ne vaut pas livré ×
prix (forme laissée par l'ancienne modification d'un bon : ligne livrée 0
enregistrée livrée en entier, à 0 F). Les voir avec le patron **avant de les
facturer** : la facture les compte comme avant (livré × prix), puisque le stock
est sorti pour cette quantité.

**Mise à jour du lot 02-A (migration 131)** : confirmer un devis ne crée plus
de bon de livraison ; on livre par « Livrer » sur la fiche du devis, en une ou
plusieurs fois. Un script qui attendait le bon automatique après `PATCH
/api/devis/:id/statut` crée désormais le bon par `POST /api/bons-livraison`. Un
bon ne livre plus au-delà du reste de sa ligne de devis (409 `RESTE_DEPASSE`)
ni plus que commandé (409 `LIVRE_SUPERIEUR_COMMANDE`), et un produit absent du
devis demande `hors_devis: true` (422 `PRODUIT_HORS_DEVIS` sinon). Les devis
déjà livrés au-delà (ancien bon automatique plus des bons partiels) ne sont pas
corrigés : **après la mise à jour**, `node scripts/verifier-base.mjs` les liste
dans ses « points à vérifier » (« ligne(s) de devis livrée(s) au-delà du devis :
DEV-… (référence : 20 livrés pour 10) ») ; leur fiche dit « N livrés en trop »
et ne propose plus « Livrer ». Les voir avec le patron : la marchandise en trop
est sortie du stock, chez le client ou à reprendre par un retour.

**Mise à jour du lot 15-B (sans migration)** : un bon garde le coût moyen du
jour de sa livraison, et sa facture le reprend. Les bons livrés avant la mise
à jour et pas encore facturés n'ont pas ce coût : `verifier-base.mjs` les
liste dans ses « points à vérifier » (« bon(s) livré(s) non facturé(s) sans
coût de livraison ») ; leur facture prendra le coût moyen du jour de leur
site. Rien à faire, sinon savoir que leur marge est celle du jour de la
facture.

**Mise à jour du lot 06-A (migration 132)** : le crédit se donne. Un plafond
de 0 voulait dire « sans limite » ; il veut dire « pas de crédit ». Après la
mise à jour, **tout client dont le plafond était à 0 ne peut plus acheter à
crédit** (facture impayée ou bon de livraison refusés en 422, « Pas de crédit
accordé à … ») tant que le gérant ne lui en ouvre pas un : Contacts →
Modifier → Crédit « Plafond » ou « Sans limite ». Le client comptoir n'achète
plus jamais à crédit. Ses factures déjà dues restent dues. `verifier-base.mjs`
liste dans ses « points à vérifier » les clients qui doivent de l'argent sans
crédit accordé (« client(s) doivent de l'argent sans crédit accordé »), les
plus gros encours d'abord : les passer en revue avec le patron le jour de la
mise à jour, avant la première vente.

**Mise à jour du lot 02-C (sans migration)** : l'encours contrôlé compte les
bons de livraison non facturés (à livrer et livrés), et « Marquer comme
livré » recontrôle le crédit. Après la mise à jour, **un bon « à livrer »
d'un client sans crédit (tous les clients restés à 0 après le lot 06-A), bloqué
ou au-delà de son plafond est refusé au moment de le livrer** (422, la
marchandise ne sort pas). `verifier-base.mjs` les liste (« bon(s) de livraison
à livrer seront refusés à « livré » faute de crédit »), avec les clients
au-delà de leur plafond bons compris : ouvrir ou relever leur crédit avec le
patron, ou annuler ces bons, avant la première livraison.

**Mise à jour du lot 01-A (migration 133)** : le statut d'un devis suit sa
vie. La migration passe à « Facturé » les devis « Confirmé » déjà tout livrés
et tout facturés (sans bon en attente), données seulement ; **lire sa NOTICE**
dans la sortie de `migrate.mjs` (« 133 : N devis … passent de « Confirmé » à
« Facturé » : DEV-… »), puis `node scripts/verifier-base.mjs` ne doit plus en
lister. `migrate.mjs` imprime désormais les NOTICE de chaque migration (`NOTICE :
…` sous sa ligne) : avant ce lot elles étaient jetées, celles de la 130
comprises. Après la mise à jour : un devis dont la date de validité est passée
s'affiche « Expiré » et ne se confirme plus qu'en le prolongeant (409
`DEVIS_EXPIRE` pour un script qui le confirmait) ; refuser, annuler ou
modifier un devis livré ou confirmé est refusé (409) ; un devis avec un bon ne
se supprime plus.

**Mise à jour du lot 05-A/1 (sans migration)** : on ne crédite plus une
facture au-delà de son total (avoirs et retours additionnés), ni une facture
annulée. Rien n'est corrigé dans les données : **après la mise à jour**, `node
scripts/verifier-base.mjs` liste dans ses « points à vérifier » les factures
déjà créditées au-delà (« facture(s) créditée(s) au-delà de leur total : FAC-…
(X F crédités pour Y F) »), les factures annulées qui portent un retour ou un
avoir actif, et les avoirs sans facture d'origine. Les voir avec le patron :
sur ces factures, un retour encore en attente ne s'approuve plus (422) et aucun
nouvel avoir ne passe ; un avoir créé par erreur et jamais utilisé se supprime
(un avoir imputé ou remboursé ne se supprime plus, 409), un retour en attente
s'annule. Un script qui créait un avoir « Retour marchandise » sans retour
reçoit 422 : il passe par `POST /api/avoirs/from-retour`, ou choisit un autre
motif.

**Mise à jour du lot 05-A/2 (migration 134)** : une ligne de retour rend une
ligne vendue, au prix de cette ligne (un produit vendu sur deux lignes à deux
prix ne se rend plus au prix moyen). La migration ajoute le lien
`retour_lignes.document_ligne_id` et y rattache chaque ancienne ligne de retour
dont le produit n'est que sur une ligne de sa facture ; **lire sa NOTICE**
(« 134 : N ligne(s) de retour rattachée(s) à leur ligne vendue ; M sans
rattachement … ») : les M lignes restent sans lien et sont comptées par produit
dans l'ordre des lignes, rien n'est perdu. Rien d'autre n'est corrigé dans les
données : **après la mise à jour**, `node scripts/verifier-base.mjs` liste les
lignes de facture déjà rendues au-delà de la quantité vendue (« FAC-… (« article
» : R rendus pour Q) » — plus rien ne s'y rend) et les lignes de retour dont le
produit n'est pas sur la facture (« RET-… (« article », absent de FAC-…) »). Un
script qui crée des retours peut continuer d'envoyer `produit_id` seul (les
lignes du produit se rendent dans leur ordre) ; il envoie `document_ligne_id`
pour choisir la ligne, et reçoit 422 `LIGNE_HORS_FACTURE` pour une ligne d'une
autre facture ou d'un autre produit.

**Mise à jour du lot 19-A (migration 135)** : une dette ne disparaît plus avec
son contact. La migration rétablit le Client comptoir (code `PASS`) s'il avait
été supprimé, décoché « Client » ou doté d'un plafond (vivant, client, sans
crédit), et fait passer « archivés » les contacts supprimés qui ont des pièces :
ils reviennent dans « Crédit clients » tant qu'ils doivent et dans la puce
« Archivés » de la liste des contacts, chacun avec une ligne « Système » au
journal. **Lire ses NOTICE** (« 135 : Client comptoir (PASS) rétabli … », « 135 :
N contact(s) supprimé(s) qui ont des pièces passent archivés … : CLI-… »,
« 135 : autre(s) client(s) de passage créé(s) à la main … : TI-… — rien n'est
changé (fusion : lot 19-F) »). Après la mise à jour, le total de « Crédit
clients » rejoint celui de l'accueil (il pouvait être plus bas). `node
scripts/verifier-base.mjs` liste les contacts qui doivent sans être client
(« contact(s) doivent sans être client » : leur recocher « Client » avec le
patron) et les clients de passage faits à la main (leurs ventes restent à leur
nom). Un script qui supprimait un contact reçoit 409 `CONTACT_AVEC_PIECES` dès
que le contact a des pièces : il l'archive (`POST /api/tiers/:id/archiver`,
gérant ou admin).

**Mise à jour du lot 04-A (migration 136)** : un seul solde client. La fiche,
la liste des contacts, le relevé (écran et PDF), le plafond de crédit, Relances,
les Rapports et l'accueil lisent la même définition (factures dues − acomptes −
avoirs à utiliser). **Lire ses NOTICE** : « 136 : dette clients … F nette des
acomptes et avoirs (… client(s) doivent) ; la boutique doit … F à … client(s) ;
factures dues … F, acomptes à utiliser … F, avoirs à utiliser … F », puis
« 136 : N client(s) changent de solde (ancien calcul → nouveau …) : CODE (« nom »)
: −40 000 F → 160 000 F, … » — ce sont les fiches qui affichaient un faux solde :
le prévenir si un client a reçu un relevé ou un rappel d'après l'ancien chiffre.
Une troisième NOTICE, « 136 : N client(s) dont le solde ne suit pas les
mouvements … », liste les clients dont les restes des factures ne suivent pas
leurs paiements (le plus souvent un acompte d'avant juillet 2026 compté sur une
facture sans ligne de paiement) ; `node scripts/verifier-base.mjs` les donne aussi
(« client(s) dont le solde ne suit pas les mouvements »). Pour chacun :
`POST /api/tiers/recompute-allocations` en admin avec `{"tiers_id": <id>}` pour
simuler, puis `{"tiers_id": <id>, "appliquer": true, "accepter_ecarts": true}`
après accord du patron ; relancer le vérificateur : la ligne disparaît. Le
chiffre `dettes_clients` du vérificateur est désormais net des acomptes et
avoirs : un `--comparer` contre un relevé pris avant la mise à jour le signale
une fois (normal) ; le nouveau chiffre `credits_clients` (ce que la boutique doit
à ses clients) n'est pas comparé à une référence qui ne l'a pas. Au plafond de
crédit, une vente que l'acompte du client couvre passe désormais, même sans
crédit accordé ; un crédit bloqué reste refusé.

**Mise à jour du lot 05-B (migration 137)** : un avoir rembourse ce qui a été
payé et se déduit de ce qui est dû. Un avoir validé se déduit désormais tout
de suite de sa facture d'origine, jusqu'à ce qu'elle doit (une ligne de
paiement « Avoir », sans argent ni caisse) ; le reste reste sur l'avoir, se
rembourse dans la limite de l'argent reçu pour la vente ou se déduit d'une autre
facture choisie. Les déductions ne comptent plus dans les encaissements du jour
(`/paiements/stats`, accueil). **Lire ses NOTICE** : « 137 : avoirs utilisés
repris à 100 % : N remboursé(s), M imputé(s) ; K avoir(s) à utiliser pour X F »,
puis, s'il y en a, « 137 : N facture(s) dont les avoirs ont été remboursés
au-delà de l'argent reçu (avant le lot 05-B) : FAC-… : X F remboursés, Y F reçus
— à vérifier, rien n'est modifié » : de l'argent est sorti pour une vente qui
n'en avait pas reçu autant (D1). Voir avec le patron et contrôler la caisse de
ces jours-là ; `node scripts/verifier-base.mjs` les liste aussi (« vente(s) dont
les avoirs ont rendu plus que l'argent reçu »), plus rien ne s'y rembourse. Une
NOTICE « 137 : N client(s) changent de solde … » n'est pas attendue : la
signaler. Les anciens avoirs validés ne sont pas déduits d'office : la fiche de
l'avoir dit ce qu'il en reste et propose « Déduire d’une facture ». Pour un
script : `POST /api/avoirs/:id/rembourser` exige `reste_lu` (le reste de l'avoir
lu avant l'envoi ; 409 `AVOIR_MODIFIE` s'il a changé) et accepte `montant` (par
défaut tout ce qui se rembourse) ; `POST /api/avoirs/:id/apply-to-facture`
accepte `montant` et `reste_lu` ; une ligne de paiement `avoir` ne se modifie
ni ne se supprime (409 `PAIEMENT_AVOIR` : annuler l'avoir défait ses
déductions) et n'a pas de reçu (422).

**Mise à jour du lot 05-D (migration 138)** : le chiffre d'affaires et la marge
de tous les écrans (Rapports, accueil, Factures) sont désormais nets des
avoirs, chaque avoir compté au jour où il a été fait. Rien n'est écrit : les
chiffres d'un client qui a fait des avoirs baissent dès la mise à jour, y
compris pour les mois passés. **Lire ses NOTICE** : « 138 : N avoir(s)
déduit(s) du chiffre d'affaires, X F en tout » ; s'il y en a, « 138 : avoirs
non déduits, leur facture d'origine est annulée ou supprimée … » (la vente
est déjà hors du chiffre d'affaires, l'avoir ne l'enlève pas une seconde fois :
à voir avec le patron, `verifier-base.mjs` liste aussi ces factures) et « 138 :
N ligne(s) d'avoir de retour dont le coût n'est pas retrouvé … » (la marge
perd leur prix entier). Après la mise à jour, `node scripts/verifier-base.mjs`
donne `chiffre_affaires_net`, contrôle que la vue se rapproche des factures et
des avoirs, et liste en point à vérifier les retours approuvés sans avoir
(l'article est revenu en stock mais la vente compte encore : « Créer l’avoir
du retour »).

**Mise à jour du lot 05-C/1 (migration 139)** : un retour a sa boutique,
celle où le client rapporte l'article. À l'approbation, l'article rentre en
stock dans cette boutique, et non plus dans celle de la vente ; l'avoir du
retour prend cette boutique, donc un remboursement en espèces sort de son
tiroir (sa caisse doit être ouverte). Les anciens retours sont rattachés :
**lire sa NOTICE** « Lot 05-C/1 : N ligne(s) de retour approuvé situées, dont
M sans mouvement « retour » retrouvé (emplacement de la facture) ; K retour(s)
rattaché(s) à une boutique. » Quand M n'est pas nul, ces lignes ont été
placées à l'emplacement de leur facture faute de mouvement « retour » : c'est
là que l'annulation d'un tel retour reprendrait l'article, à vérifier avant
d'en annuler un. Un retour annulé reste sans boutique. Pour un script :
`POST /api/retours` accepte `location_id` (une boutique active ; un dépôt, une
boutique désactivée ou inconnue → 422 `RETOUR_HORS_BOUTIQUE`) ; sans lui, la
boutique par défaut de l'utilisateur, sinon celle de la vente, sinon la
principale.

**Mise à jour du lot 05-C/2 (migration 140)** : chaque boutique reçoit un
emplacement « Défectueux · <boutique> » (même adresse, même état actif ou
non) ; **lire sa NOTICE** « 140 : N emplacement(s) « Défectueux » créé(s), un
par boutique ; … » — N doit être le nombre de boutiques (type « magasin »),
actives ou non. Un article rendu « Défectueux » y rentre à l'approbation de
son retour : il ne se vend pas et ne compte plus dans le stock affiché, les
alertes, le réapprovisionnement ni la valeur vendable (la page « Valorisation
du stock » le donne à part). La migration ne déplace rien : les anciens
retours restent « Bon état », et un article revenu en panne avant le lot,
compté dans le stock vendable, se sort par une perte (motif « Casse »). Une
boutique dont le Défectueux contient des articles ne se désactive plus (409) :
sortir d'abord ces articles. Après la mise à jour, `node
scripts/verifier-base.mjs` contrôle un Défectueux par boutique, qui suit son
état. Pour un script : `GET /api/stock-locations` ne rend les Défectueux
qu'avec `inclure_defectueux=true` ; `POST /api/retours` accepte `etat`
(`revendable` par défaut, `defectueux`) sur chaque ligne ; un Défectueux ne
vend pas, ne reçoit pas le stock initial d'un produit neuf et ne s'affecte à
personne (422 `EMPLACEMENT_DEFECTUEUX`), ne se modifie ni ne se désactive à la
main (409 : il suit sa boutique).

**Mise à jour de l'étape 5 « Achats justes » (migrations 141 à 143, lots 16-A,
16-B, 17-A)** :

- **141** — une commande n'est plus une dette. Chaque facture fournisseur créée
  automatiquement à la commande (même numéro que la commande) est annulée, ses
  écritures 601 / 401 contre-passées (jamais supprimées) ; celles réglées par un
  acompte ou une compensation sont d'abord libérées (l'acompte redevient
  disponible et se réimpute aux vraies factures dues du fournisseur, plus
  anciennes d'abord). **Lire ses NOTICE** : « 141 : N facture(s) automatique(s)
  … annulée(s), … F en tout ; … F d'acomptes ou de compensations libérés, dont
  … F réimputés » — le solde fournisseur baisse d'autant ; « 141 : factures
  automatiques payées avec de l'argent, laissées telles quelles : FF-… (commande
  CMD-…, total …, payé …) » — de l'argent est parti chez le fournisseur sur une
  facture qui n'était pas la sienne : la rapprocher à la main de la vraie
  facture ; « 141 : factures au numéro de commande sans commande rattachée »
  — à vérifier. Un fournisseur réglé par compensation peut finir avec une avance
  (solde fournisseur négatif) : elle se déduit seule de sa prochaine facture.
- **142** — six statuts de commande en sens unique (brouillon, envoyée, reçue
  en partie, reçue, soldée, annulée ; « Expédiée » disparaît). **Lire sa
  NOTICE** « 142 : statuts de commande repris : {…} » (chaque ancien statut →
  le nouveau, d'après ce qui a été reçu) et « commandes soldées par la reprise » :
  une commande marquée livrée ou annulée alors qu'un reste n'est jamais arrivé
  devient soldée, avec le motif « Reprise 142 : … » et une ligne au journal.
- **143** — une réception appartient à une commande (clé étrangère `RESTRICT`)
  et porte une clé de saisie. **Lire sa NOTICE** « 143 : réceptions sans
  commande … : REC-… (commande n° …) » : la contrainte est alors posée sans être
  validée, et ces réceptions sont à rattacher à la main.

Après la mise à jour, `node scripts/verifier-base.mjs` liste dans « points à
vérifier » les factures automatiques encore vivantes, les factures fournisseur
annulées dont les écritures ne s'annulent pas, les commandes dont le statut ne
suit pas les réceptions et les réceptions sans commande. Pour un script :
`PUT /api/commandes/:id/statut` prend `{ statut, motif? }` (409
`TRANSITION_COMMANDE_INTERDITE`) ; `POST /api/receptions` accepte `cle_saisie`
et `derniere_reception_id` (409 `RECEPTION_MODIFIEE`), refuse une commande ni
envoyée ni reçue en partie (409 `COMMANDE_NON_RECEVABLE`), une réception vide
(422 `RECEPTION_VIDE`) et un « Défectueux » (422 `EMPLACEMENT_DEFECTUEUX`) ;
`GET /api/comptabilite/tresorerie?jours=` (1 à 366, jour N compris) ne lit plus
les dépenses, et `POST /api/depenses` refuse une date future (422
`DATE_DEPENSE_FUTURE`).

## Prérequis VPS (une seule fois)

- node via nvm, `pm2` (+ `pm2 startup`), nginx, certbot, PostgreSQL ;
- l'utilisateur système doit pouvoir `CREATE ROLE` / `CREATE DATABASE` via le
  socket local ;
- pare-feu : n'ouvrir que 80, 443 et le port SSH ;
- `pm2 save` après tout ajout (fait par le provisioning).

## Facturation (manuel, suffisant < 20 clients)

Pas de module de facturation intégré à ce stade — process recommandé :
tableau de suivi (client, formule, échéance), relance à J+3, suspension à
J+10 (`suspend-client.sh`), réactivation dès paiement. Automatiser seulement
quand le parc dépasse ~20 clients.
