#!/usr/bin/env bash
# Restaure la base d'un client en une commande, chiffres vérifiés (lot 28-B).
#
# Usage :
#   bash deploy/restore-client.sh <slug> [fichier.dump] [--saut N]
#
#   fichier.dump  défaut : la plus récente de ~/backups/<slug>/ ; une copie hors
#                 serveur se récupère d'abord par recuperer-sauvegarde.sh (28-A).
#   --saut N      saut de numérotation après restauration (défaut 1 000).
#
# Le client doit exister sur ce serveur (dossier, .env, pm2) : sur un serveur
# neuf, `provision-client.sh` d'abord, puis cette commande.
#
# Étapes : dump relu → API arrêtée → base actuelle mise de côté → base vidée et
# restaurée → migrations du code en place → numérotation avancée (aucun numéro
# déjà remis ne revient, saut écrit au journal) → contrôles chiffrés
# (scripts/verifier-base.mjs) → API redémarrée → santé. Un contrôle en échec
# laisse l'API arrêtée et sort en code 1.
set -Eeuo pipefail

SLUG="${1:-}"
if [ -z "$SLUG" ]; then echo "Usage: $0 <slug> [fichier.dump] [--saut N]"; exit 1; fi
shift
DUMP=""
SAUT=1000
while [ $# -gt 0 ]; do
  case "$1" in
    --saut) SAUT="${2:?--saut sans valeur}"; shift 2 ;;
    *) DUMP="$1"; shift ;;
  esac
done

APP="$HOME/clients/$SLUG/magasin"
[ -d "$APP/backend" ] || { echo "ERREUR: client « $SLUG » introuvable ($APP). Sur un serveur neuf : provision-client.sh d'abord."; exit 1; }
[ -f "$APP/backend/.env" ] || { echo "ERREUR: $APP/backend/.env manquant."; exit 1; }

if [ -z "$DUMP" ]; then
  DUMP="$(ls -1t "$HOME/backups/$SLUG"/*.dump 2>/dev/null | head -1 || true)"
fi
[ -n "$DUMP" ] && [ -f "$DUMP" ] || { echo "ERREUR: aucune sauvegarde (${DUMP:-~/backups/$SLUG/*.dump})."; exit 1; }

# Base du client, lue dans son .env (sous-shell : rien ne fuit ici).
DB_NAME="$(set -a; . "$APP/backend/.env"; echo "${DB_NAME:?}")"
DB_USER="$(set -a; . "$APP/backend/.env"; echo "${DB_USER:-postgres}")"
# Lot 28-I : la base restaurée appartient au propriétaire, pas à l'API.
# shellcheck source=lib-proprio.sh
. "$(cd "$(dirname "$0")" && pwd)/lib-proprio.sh"
PROPRIO_BASE="$DB_USER"
if proprio_existe "$SLUG"; then PROPRIO_BASE="${SLUG}_owner"; else avertir_sans_proprio "$SLUG"; fi

# Date de la sauvegarde : celle du nom (<base>_AAAAMMJJ_HHMMSS.dump), sinon du fichier.
NOM="$(basename "$DUMP")"
if [[ "$NOM" =~ _([0-9]{8})_([0-9]{2})([0-9]{2})([0-9]{2})\.dump$ ]]; then
  D="${BASH_REMATCH[1]}"
  DATE_SAUVEGARDE="${D:0:4}-${D:4:2}-${D:6:2} ${BASH_REMATCH[2]}:${BASH_REMATCH[3]}"
else
  DATE_SAUVEGARDE="$(date -r "$DUMP" '+%Y-%m-%d %H:%M' 2>/dev/null || echo inconnue)"
fi

echo "=== Restauration de « $SLUG » (base $DB_NAME) depuis $NOM, sauvegarde du $DATE_SAUVEGARDE ==="

echo "[1/8] Relecture de la sauvegarde ..."
pg_restore --list "$DUMP" > /dev/null || { echo "ERREUR: la sauvegarde ne se relit pas. Rien n'a été touché."; exit 1; }

echo "[2/8] Arrêt de l'API (aucune vente pendant la restauration) ..."
pm2 stop "${SLUG}-api" > /dev/null 2>&1 || echo "      (API déjà arrêtée)"

echo "[3/8] Base actuelle mise de côté ..."
mkdir -p "$HOME/backups/$SLUG"
COTE="$HOME/backups/$SLUG/avant-restauration_$(date +%Y%m%d_%H%M%S).dump"
if pg_dump -d "$DB_NAME" -F c -f "$COTE" 2>/dev/null; then
  echo "      $COTE"
else
  echo "      ATTENTION: base actuelle illisible ou absente — rien à mettre de côté."
  rm -f "$COTE"
fi

echo "[4/8] Restauration ..."
dropdb --if-exists --force "$DB_NAME"
createdb -O "$PROPRIO_BASE" "$DB_NAME"
pg_restore --no-owner --no-acl --role="$PROPRIO_BASE" -d "$DB_NAME" "$DUMP"

echo "[5/8] Migrations du code en place ..."
# shellcheck disable=SC2046
(cd "$APP/backend" && env $(env_proprio "$SLUG") node migrate.mjs)
if proprio_existe "$SLUG"; then
  bash "$APP/deploy/droits-base.sh" "$SLUG"
fi

echo "[6/8] Numérotation avancée de $SAUT ..."
(cd "$APP/backend" && node scripts/apres-restauration.mjs --saut "$SAUT" --sauvegarde "$DATE_SAUVEGARDE")

echo "[7/8] Contrôles chiffrés ..."
if ! (cd "$APP/backend" && node scripts/verifier-base.mjs); then
  echo "ERREUR: contrôles en échec — l'API reste ARRÊTÉE. Base d'avant : $COTE"
  exit 1
fi

echo "[8/8] Redémarrage ..."
pm2 restart "${SLUG}-api" --update-env > /dev/null
sleep 2
PORT="$(grep '^PORT=' "$APP/backend/.env" | cut -d= -f2)"
if ! curl -fsS "http://localhost:$PORT/api/health" > /dev/null; then
  echo "ERREUR: santé en échec — voir 'pm2 logs ${SLUG}-api'."
  exit 1
fi

echo "=== « $SLUG » restauré. Données jusqu'au $DATE_SAUVEGARDE : ressaisissez les ventes faites depuis. ==="
echo "    Les numéros reprennent $SAUT plus loin (saut écrit au journal d'audit)."
