#!/usr/bin/env bash
# Pose (ou remplace) la ligne cron des sauvegardes : toutes les heures, jour
# et nuit (lot 28-A). Idempotent : toute ancienne ligne qui appelle
# backup-all-clients.sh (dont l'ancienne « 0 2 * * * », une par nuit) est
# retirée avant d'ajouter la nouvelle ; les autres lignes ne bougent pas.
#
# Appelé par provision-client.sh. Sur un serveur déjà en service, à lancer une
# fois à la main depuis le dossier de déploiement :
#   bash deploy/cron-sauvegarde.sh
#
# Toutes les heures, 24 h sur 24 : aucun réglage de fuseau horaire à vérifier
# (cron suit l'heure du serveur, pas celle de la boutique).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$HOME/backups"
LIGNE="0 * * * * bash $SCRIPT_DIR/backup-all-clients.sh >> $HOME/backups/backup.log 2>&1"

ACTUEL="$(crontab -l 2>/dev/null || true)"
NOUVEAU="$(printf '%s\n' "$ACTUEL" | grep -vF 'backup-all-clients.sh' | sed '/^$/d' || true)"
printf '%s\n%s\n' "$NOUVEAU" "$LIGNE" | sed '/^$/d' | crontab -

if printf '%s\n' "$ACTUEL" | grep -qF 'backup-all-clients.sh'; then
  echo "Cron de sauvegarde remplacé : $LIGNE"
else
  echo "Cron de sauvegarde installé : $LIGNE"
fi
