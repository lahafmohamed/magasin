#!/usr/bin/env bash
# Lot 28-I — l'application n'est plus propriétaire de sa base.
#
# Usage :
#   ./deploy/droits-base.sh <slug>
#       base <slug>_db, application <slug>_user, propriétaire <slug>_owner
#   ./deploy/droits-base.sh --base <base> --app <rôle API> --proprio <rôle propriétaire>
#       pour une base qui ne suit pas ces noms
#
# Crée le propriétaire (sans connexion) s'il manque, lui donne la base et
# chaque objet, ne laisse à l'API que lire et écrire les données (journal :
# lire et ajouter), puis contrôle le résultat dans le catalogue. Rejouable :
# provision-client.sh l'appelle sur un client neuf, update-client.sh après
# chaque migration, et il reprend un client provisionné avant 28-I.
#
# À lancer par l'utilisateur système de déploiement (psql par le socket, avec
# CREATEROLE), jamais avec le mot de passe de l'API. Sauvegarde conseillée
# avant la première reprise d'un client existant.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BASE_DB=""; APP_ROLE=""; PROPRIO=""

if [ "${1:-}" != "" ] && [ "${1#--}" = "$1" ]; then
  SLUG="$1"
  [[ "$SLUG" =~ ^[a-z0-9-]+$ ]] || { echo "ERREUR: slug invalide (a-z 0-9 - uniquement)"; exit 1; }
  BASE_DB="${SLUG}_db"; APP_ROLE="${SLUG}_user"; PROPRIO="${SLUG}_owner"
  shift
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE_DB="$2"; shift 2 ;;
    --app) APP_ROLE="$2"; shift 2 ;;
    --proprio) PROPRIO="$2"; shift 2 ;;
    *) echo "ERREUR: option inconnue $1"; exit 1 ;;
  esac
done
if [ -z "$BASE_DB" ] || [ -z "$APP_ROLE" ] || [ -z "$PROPRIO" ]; then
  grep '^#' "$0" | head -16; exit 1
fi
if [ "$APP_ROLE" = "$PROPRIO" ]; then
  echo "ERREUR: le rôle de l'API et le propriétaire doivent être deux rôles distincts."; exit 1
fi

echo "=== Droits de $BASE_DB : propriétaire $PROPRIO, API $APP_ROLE ==="
psql -d "$BASE_DB" -X -q -v ON_ERROR_STOP=1 \
  -v base="$BASE_DB" -v app="$APP_ROLE" -v proprio="$PROPRIO" \
  -f "$SCRIPT_DIR/droits-base.sql"
echo "=== Droits appliqués et vérifiés ==="
