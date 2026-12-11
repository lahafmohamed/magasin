#!/usr/bin/env bash
# Sauvegarde PostgreSQL d'un client : dump relu, rétention par paliers, copie
# chiffrée hors du serveur, alerte en cas d'échec (lot 28-A).
#
# Usage :
#   ./scripts/backup-db.sh <dossier_sortie> [--local]
#
#   dossier_sortie  ~/backups/<slug> en production ; son nom sert de nom de
#                   client dans le stockage distant (BACKUP_NOM pour forcer).
#   --local         dump local seulement, sans copie distante ni alerte
#                   (sauvegarde de sécurité avant une mise à jour).
#
# Base : DB_HOST DB_PORT DB_USER DB_NAME (+ PGPASSWORD), comme backend/.env.
#
# Réglages du serveur, communs à tous les clients, dans un fichier hors de
# tout dépôt : ${SAUVEGARDE_CONF:-~/.config/nolyx/sauvegarde.env} (modèle :
# deploy/sauvegarde.env.example). Aucune valeur réelle dans le dépôt.
#   BACKUP_REMOTE          destination rclone, ex. « stockage:nolyx-sauvegardes »
#   BACKUP_AGE_RECIPIENTS  clé(s) publique(s) age (age1…), séparées par des espaces ;
#                          la clé privée ne va JAMAIS sur le serveur
#   BACKUP_ALERT_URL       appelée en POST (texte) à chaque échec (ntfy, healthchecks /fail…)
#   BACKUP_OK_URL          appelée à chaque réussite (facultatif : surveillance « pas de nouvelles »)
#   BACKUP_GARDER_HORAIRES / _QUOTIDIENNES / _MENSUELLES  (défaut 48 / 30 / 12)
#
# Rangement (local et distant, mêmes noms) :
#   <dossier>/<base>_AAAAMMJJ_HHMMSS.dump            les 48 dernières
#   <dossier>/quotidien/…                            la première de chaque jour, 30 jours
#   <dossier>/mensuel/…                              la première de chaque mois, 12 mois
#   <BACKUP_REMOTE>/<client>/{horaire,quotidien,mensuel}/<nom>.dump.age
# La rétention se fait au nombre, jamais à l'âge : des semaines d'échecs ne
# vident pas le dossier. Le distant n'est jamais synchronisé (rclone sync
# effacerait le distant après la perte du disque local) : on y copie, puis on
# taille au nombre.
#
# État pour l'écran admin (GET /api/health/sauvegarde) :
#   <dossier>/derniere-sauvegarde.json, écrit en dernier à chaque passage.
#
# Code de sortie : 0 si tout est fait (dump relu, copie distante confirmée) ;
# 1 sinon. Une alerte qui échoue ne change pas le code de sortie.
#
# Restauration : deploy/recuperer-sauvegarde.sh puis deploy/test-restore.sh.
set -uo pipefail
umask 077

OUT_DIR="${1:-}"
MODE="${2:-}"
if [ -z "$OUT_DIR" ]; then
  echo "Usage: $0 <dossier_sortie> [--local]" >&2
  exit 1
fi

CONF="${SAUVEGARDE_CONF:-$HOME/.config/nolyx/sauvegarde.env}"
if [ -f "$CONF" ]; then
  # shellcheck disable=SC1090
  . "$CONF"
fi

DB_HOST="${DB_HOST:-localhost}"
DB_PORT="${DB_PORT:-5432}"
DB_USER="${DB_USER:-postgres}"
DB_NAME="${DB_NAME:?DB_NAME manquant}"
GARDER_HORAIRES="${BACKUP_GARDER_HORAIRES:-48}"
GARDER_QUOTIDIENNES="${BACKUP_GARDER_QUOTIDIENNES:-30}"
GARDER_MENSUELLES="${BACKUP_GARDER_MENSUELLES:-12}"
BACKUP_REMOTE="${BACKUP_REMOTE:-}"
BACKUP_AGE_RECIPIENTS="${BACKUP_AGE_RECIPIENTS:-}"
BACKUP_ALERT_URL="${BACKUP_ALERT_URL:-}"
BACKUP_OK_URL="${BACKUP_OK_URL:-}"

mkdir -p "$OUT_DIR/quotidien" "$OUT_DIR/mensuel"
NOM_CLIENT="${BACKUP_NOM:-$(basename "$(cd "$OUT_DIR" && pwd)")}"
STAMP="$(date +%Y%m%d_%H%M%S)"
JOUR="${STAMP%%_*}"
MOIS="${JOUR:0:6}"
FICHIER="${DB_NAME}_${STAMP}.dump"
OUT_FILE="$OUT_DIR/$FICHIER"
PARTIEL="$OUT_FILE.partiel"     # ne correspond pas à *.dump tant qu'il n'est pas relu
STATUT="$OUT_DIR/derniere-sauvegarde.json"
MARQUE_LOCALE="$OUT_DIR/.derniere-reussie"
MARQUE_DISTANTE="$OUT_DIR/.derniere-hors-serveur"
TMP_DIR=""
TENTATIVE="$(date -Is)"

nettoyer() {
  rm -f "$PARTIEL"
  [ -n "$TMP_DIR" ] && rm -rf "$TMP_DIR"
}
trap nettoyer EXIT

json_texte() { # chaîne JSON (guillemets et barres échappés), ou null
  if [ -z "${1:-}" ]; then printf 'null'; else printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; fi
}

ecrire_statut() { # $1 = étape en échec ("" si réussite)
  local etape="$1" locale distante taille=0
  locale="$(cat "$MARQUE_LOCALE" 2>/dev/null || true)"
  distante="$(cat "$MARQUE_DISTANTE" 2>/dev/null || true)"
  [ -f "$OUT_FILE" ] && taille="$(wc -c < "$OUT_FILE" | tr -d ' ')"
  {
    printf '{\n'
    printf '  "client": %s,\n' "$(json_texte "$NOM_CLIENT")"
    printf '  "derniere_tentative": %s,\n' "$(json_texte "$TENTATIVE")"
    printf '  "succes": %s,\n' "$([ -z "$etape" ] && echo true || echo false)"
    printf '  "etape_en_echec": %s,\n' "$(json_texte "$etape")"
    printf '  "fichier": %s,\n' "$(json_texte "$([ -f "$OUT_FILE" ] && echo "$FICHIER")")"
    printf '  "taille_octets": %s,\n' "$taille"
    printf '  "derniere_reussie": %s,\n' "$(json_texte "$locale")"
    printf '  "derniere_hors_serveur": %s\n' "$(json_texte "$distante")"
    printf '}\n'
  } > "$STATUT.tmp" && mv -f "$STATUT.tmp" "$STATUT"
}

alerter() { # $1 = message ; ne fait jamais échouer le script
  [ -z "$BACKUP_ALERT_URL" ] && return 0
  curl -fsS -m 15 -H 'Content-Type: text/plain; charset=utf-8' \
    --data-binary "$1" "$BACKUP_ALERT_URL" > /dev/null 2>&1 \
    || echo "ATTENTION: l'alerte n'a pas pu être envoyée." >&2
  return 0
}

echec() { # $1 = étape, $2 = détail
  echo "ERREUR [$NOM_CLIENT] $1 : $2" >&2
  ecrire_statut "$1"
  if [ "$MODE" != "--local" ]; then
    alerter "Sauvegarde $NOM_CLIENT en échec ($1) sur $(hostname) à $TENTATIVE : $2"
  fi
  exit 1
}

garder_les_derniers() { # $1 = dossier, $2 = nombre à garder (au nom, donc à la date)
  local dossier="$1" garder="$2"
  ls -1 "$dossier"/"${DB_NAME}"_*.dump 2>/dev/null | sort | head -n "-$garder" | while IFS= read -r vieux; do
    rm -f "$vieux"
  done
}

# --- 1. Dump, relu avant d'exister ------------------------------------------
echo "Sauvegarde de $DB_NAME vers $OUT_FILE ..."
pg_dump -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -F c -f "$PARTIEL" \
  || echec "dump" "pg_dump a échoué"
pg_restore --list "$PARTIEL" > /dev/null 2>&1 \
  || echec "verification" "le fichier écrit ne se relit pas (pg_restore --list)"
mv -f "$PARTIEL" "$OUT_FILE"
date -Is > "$MARQUE_LOCALE"
echo "OK ($(du -h "$OUT_FILE" | cut -f1))"

# --- 2. Paliers locaux -------------------------------------------------------
# Local seulement : le distant décide de ses paliers d'après ce qu'il contient
# (étape 3), pas d'après ces liens — sinon un premier passage du jour en échec
# d'envoi, ou un passage --local, privait le distant de sa copie du jour.
if ! ls "$OUT_DIR/quotidien/${DB_NAME}_${JOUR}_"*.dump > /dev/null 2>&1; then
  ln "$OUT_FILE" "$OUT_DIR/quotidien/$FICHIER" 2>/dev/null || cp "$OUT_FILE" "$OUT_DIR/quotidien/$FICHIER"
fi
if ! ls "$OUT_DIR/mensuel/${DB_NAME}_${MOIS}"*.dump > /dev/null 2>&1; then
  ln "$OUT_FILE" "$OUT_DIR/mensuel/$FICHIER" 2>/dev/null || cp "$OUT_FILE" "$OUT_DIR/mensuel/$FICHIER"
fi
garder_les_derniers "$OUT_DIR" "$GARDER_HORAIRES"
garder_les_derniers "$OUT_DIR/quotidien" "$GARDER_QUOTIDIENNES"
garder_les_derniers "$OUT_DIR/mensuel" "$GARDER_MENSUELLES"

if [ "$MODE" = "--local" ]; then
  ecrire_statut ""
  echo "Copie locale seulement (--local)."
  exit 0
fi

# --- 3. Copie chiffrée hors du serveur --------------------------------------
[ -n "$BACKUP_REMOTE" ] || echec "copie hors serveur" "BACKUP_REMOTE n'est pas réglé ($CONF)"
[ -n "$BACKUP_AGE_RECIPIENTS" ] || echec "copie hors serveur" "BACKUP_AGE_RECIPIENTS n'est pas réglé ($CONF)"
command -v age > /dev/null || echec "chiffrement" "age n'est pas installé"
command -v rclone > /dev/null || echec "envoi" "rclone n'est pas installé"

# Dans le dossier des sauvegardes, pas dans /tmp (en mémoire sur certains
# systèmes, et la base porte les pièces jointes). Sous-dossier : ne correspond
# pas aux motifs de rétention.
TMP_DIR="$(mktemp -d "$OUT_DIR/.chiffrement.XXXXXX")"
CHIFFRE="$TMP_DIR/$FICHIER.age"
DESTINATAIRES=()
for cle in $BACKUP_AGE_RECIPIENTS; do DESTINATAIRES+=(-r "$cle"); done
age "${DESTINATAIRES[@]}" -o "$CHIFFRE" "$OUT_FILE" \
  || echec "chiffrement" "age a échoué"

DISTANT="${BACKUP_REMOTE%/}/$NOM_CLIENT"
envoyer() { # $1 = palier ; copie puis vérifie la taille de l'objet distant
  local cible="$DISTANT/$1/$FICHIER.age" attendu recu
  rclone copyto "$CHIFFRE" "$cible" || return 1
  attendu="$(wc -c < "$CHIFFRE" | tr -d ' ')"
  recu="$(rclone lsf --format s "$cible" 2>/dev/null | tr -d '[:space:]')"
  [ "$recu" = "$attendu" ]
}
deja_distant() { # $1 = palier, $2 = préfixe de date ; vrai si le distant a déjà une copie de cette période
  rclone lsf --files-only "$DISTANT/$1" 2>/dev/null | grep -q "^${DB_NAME}_$2"
}
envoyer horaire || echec "envoi" "copie vers $DISTANT/horaire non confirmée"
if ! deja_distant quotidien "${JOUR}_"; then
  envoyer quotidien || echec "envoi" "copie vers $DISTANT/quotidien non confirmée"
fi
if ! deja_distant mensuel "$MOIS"; then
  envoyer mensuel || echec "envoi" "copie vers $DISTANT/mensuel non confirmée"
fi
date -Is > "$MARQUE_DISTANTE"
echo "Copie hors serveur confirmée : $DISTANT"

# Rétention distante, au nombre (jamais rclone sync).
tailler_distant() { # $1 = palier, $2 = nombre à garder
  rclone lsf --files-only "$DISTANT/$1" 2>/dev/null | grep -E "^${DB_NAME}_[0-9]{8}_[0-9]{6}\.dump\.age$" \
    | sort | head -n "-$2" | while IFS= read -r vieux; do
      rclone deletefile "$DISTANT/$1/$vieux" || echo "ATTENTION: $DISTANT/$1/$vieux non supprimé." >&2
    done
}
tailler_distant horaire "$GARDER_HORAIRES"
tailler_distant quotidien "$GARDER_QUOTIDIENNES"
tailler_distant mensuel "$GARDER_MENSUELLES"

ecrire_statut ""
if [ -n "$BACKUP_OK_URL" ]; then
  curl -fsS -m 15 "$BACKUP_OK_URL" > /dev/null 2>&1 || echo "ATTENTION: le signal de réussite n'a pas pu être envoyé." >&2
fi
exit 0
