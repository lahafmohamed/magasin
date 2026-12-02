# Déploiement multi-clients (modèle SaaS single-tenant)

Outillage pour vendre le programme en abonnement : **une instance par client**
(DB + backend pm2 + frontend statique + vhost nginx) sur un même VPS.
Modèle déjà éprouvé avec les instances `hitek` et `pbd`.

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

## Mettre à jour les clients (nouvelle version du logiciel)

```bash
./deploy/update-client.sh acme    # un client
./deploy/update-client.sh --all   # tout le parc
```

Par client : sauvegarde DB → `git pull --ff-only` → build backend/frontend →
`node migrate.mjs` → `pm2 restart` → health check. Le frontend étant servi
depuis `dist/` par nginx, seul l'API redémarre (~2 s de coupure).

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
