#!/usr/bin/env bash
# Récupère la dernière copie hors serveur d'un client et la déchiffre (lot 28-A).
# Sert quand le disque local est perdu, et pour prouver que la copie distante
# se restaure.
#
# Usage :
#   bash deploy/recuperer-sauvegarde.sh <slug> <fichier_cle_age> [dossier_sortie] [palier]
#
#   fichier_cle_age  clé PRIVÉE age (AGE-SECRET-KEY-…). Elle ne vit pas sur le
#                    serveur : l'apporter le temps de la restauration, puis
#                    l'effacer (shred -u).
#   dossier_sortie   défaut : ~/restauration/<slug>
#   palier           horaire (défaut), quotidien ou mensuel
#
# Lit BACKUP_REMOTE dans ${SAUVEGARDE_CONF:-~/.config/nolyx/sauvegarde.env}.
# Affiche le chemin du .dump obtenu ; à vérifier ensuite par :
#   bash deploy/test-restore.sh <slug> <fichier.dump>
set -euo pipefail
umask 077

SLUG="${1:-}"
CLE="${2:-}"
SORTIE="${3:-$HOME/restauration/${1:-}}"
PALIER="${4:-horaire}"
if [ -z "$SLUG" ] || [ -z "$CLE" ]; then
  echo "Usage: $0 <slug> <fichier_cle_age> [dossier_sortie] [horaire|quotidien|mensuel]" >&2
  exit 1
fi
[ -f "$CLE" ] || { echo "ERREUR: clé introuvable : $CLE" >&2; exit 1; }

CONF="${SAUVEGARDE_CONF:-$HOME/.config/nolyx/sauvegarde.env}"
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"
: "${BACKUP_REMOTE:?BACKUP_REMOTE n est pas réglé ($CONF)}"

DISTANT="${BACKUP_REMOTE%/}/$SLUG/$PALIER"
DERNIER="$(rclone lsf --files-only "$DISTANT" | grep -E '_[0-9]{8}_[0-9]{6}\.dump\.age$' | sort | tail -n 1)"
[ -n "$DERNIER" ] || { echo "ERREUR: aucune copie dans $DISTANT" >&2; exit 1; }

mkdir -p "$SORTIE"
echo "Téléchargement de $DISTANT/$DERNIER ..." >&2
rclone copyto "$DISTANT/$DERNIER" "$SORTIE/$DERNIER"
age -d -i "$CLE" -o "$SORTIE/${DERNIER%.age}" "$SORTIE/$DERNIER"
rm -f "$SORTIE/$DERNIER"
pg_restore --list "$SORTIE/${DERNIER%.age}" > /dev/null
echo "$SORTIE/${DERNIER%.age}"
