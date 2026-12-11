#!/usr/bin/env bash
# Met à jour une instance client vers le dernier commit du dépôt.
#
# Usage :
#   bash deploy/update-client.sh <slug>          # un client
#   bash deploy/update-client.sh --all           # tous les clients
#
# Étapes par client : sauvegarde DB → git pull --ff-only → build backend →
# migrations → build frontend → pm2 restart → health check.
#
# Lot 28-D1 : la première étape en échec arrête ce client (code 1) ; son API
# n'est pas redémarrée. Chaque client tourne dans un processus bash à part :
# appelée avec `||`, une fonction perd `set -e` (bash l'ignore dans la
# fonction et dans ses sous-shells), et une sauvegarde, une compilation ou
# une migration ratée était suivie d'un redémarrage et d'un « à jour ».
# `--all` continue avec les clients suivants et sort en code 1 en nommant
# ceux qui ont échoué.
#
# Migration avant le frontend : si la base refuse la nouvelle version, l'écran
# servi par nginx reste l'ancien, en face de l'API qui tourne encore l'ancien
# code (chargé en mémoire). Une migration ratée peut laisser les fichiers
# précédents appliqués (une transaction par fichier) : ne pas redémarrer l'API
# avant d'avoir corrigé (version testée et retour arrière : lot 28-D2).
set -Eeuo pipefail

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
DEPLOY_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib-proprio.sh
. "$DEPLOY_DIR/lib-proprio.sh"
# nvm.sh n'est pas écrit pour `set -u` : chargé sans lui.
if [ -s "$NVM_DIR/nvm.sh" ]; then set +u; . "$NVM_DIR/nvm.sh"; set -u; fi

update_one() {
  local SLUG="$1"
  local APP="$HOME/clients/$SLUG/magasin"
  [ -d "$APP" ] || { echo "ERREUR: client '$SLUG' introuvable."; return 1; }

  echo "=== Mise à jour '$SLUG' ==="

  # Sauvegarde avant migration — indispensable : sans elle, on s'arrête.
  # Locale seulement (--local, lot 28-A) : la copie hors serveur suit au passage
  # horaire suivant, et un stockage distant pas encore réglé ou en panne ne doit
  # pas bloquer une mise à jour. (Ancienne version du script : option ignorée.)
  (
    set -a; . "$APP/backend/.env"; set +a
    export PGPASSWORD="${DB_PASSWORD:-}"
    cd "$APP/backend"
    bash ./scripts/backup-db.sh "$HOME/backups/$SLUG" --local
  )

  # Refus si modifications locales : un hotfix appliqué sur le VPS ne doit
  # jamais être écrasé silencieusement. (npm ci ne touche pas package-lock,
  # donc un arbre sale signale un vrai changement, pas du bruit de build.)
  local DIRTY
  DIRTY="$(cd "$APP" && git status --porcelain)"
  if [ -n "$DIRTY" ]; then
    echo "ERREUR: modifications locales dans $APP — commit/stash avant mise à jour :"
    echo "$DIRTY"
    return 1
  fi
  (cd "$APP" && git pull --ff-only)

  (cd "$APP/backend" && npm ci && npm run build)
  # Lot 28-I : migrations sous le propriétaire, puis droits réaffirmés et
  # contrôlés (une table créée par la migration est ouverte à l'API par les
  # privilèges par défaut ; le contrôle le vérifie).
  if proprio_existe "$SLUG"; then
    # shellcheck disable=SC2046
    (cd "$APP/backend" && env $(env_proprio "$SLUG") node migrate.mjs)
    bash "$APP/deploy/droits-base.sh" "$SLUG"
  else
    avertir_sans_proprio "$SLUG"
    (cd "$APP/backend" && node migrate.mjs)
  fi
  # Lot 28-E : la base du client comparée au schéma attendu par cette version
  # (src/db/schema-empreinte.json). Pour l'instant un constat, pas un arrêt :
  # une base bâtie sur un instantané ancien peut porter des écarts connus.
  # Bloquer sur un écart fait partie de 28-D2.
  if [ -f "$APP/backend/scripts/schema-check.mjs" ]; then
    (cd "$APP/backend" && node scripts/schema-check.mjs comparer) \
      || echo "ATTENTION: le schéma de '$SLUG' diffère de la version attendue (écarts ci-dessus) — à examiner avant la prochaine mise à jour."
  fi
  (cd "$APP/frontend" && npm ci && npm run build)

  pm2 restart "${SLUG}-api" --update-env
  sleep 2

  local PORT
  PORT="$(grep '^PORT=' "$APP/backend/.env" | cut -d= -f2)"
  if curl -fsS "http://localhost:$PORT/api/health" > /dev/null; then
    echo "=== '$SLUG' à jour, health check OK ==="
  else
    echo "ATTENTION: health check '$SLUG' en échec — voir 'pm2 logs ${SLUG}-api'."
    return 1
  fi
}

# Processus d'un client (appelé par ce script lui-même) : `set -e` y vaut
# pour chaque étape, et la première erreur est nommée.
if [ "${1:-}" = "--un" ]; then
  SLUG_EN_COURS="${2:?slug manquant}"
  # Le piège se déclenche dans le sous-shell fautif puis dans chaque parent :
  # seul le premier, le plus précis, est affiché.
  ERREUR_DITE="$(mktemp)"
  trap 'rm -f "$ERREUR_DITE"' EXIT
  trap 'code=$?; if [ ! -s "$ERREUR_DITE" ]; then echo x > "$ERREUR_DITE"; echo "ERREUR: mise à jour de « $SLUG_EN_COURS » arrêtée à : $BASH_COMMAND (code $code). API non redémarrée." >&2; fi' ERR
  update_one "$SLUG_EN_COURS"
  exit 0
fi

if [ "${1:-}" = "--all" ]; then
  ECHECS=()
  for dir in "$HOME/clients"/*/magasin; do
    [ -d "$dir" ] || continue
    SLUG="$(basename "$(dirname "$dir")")"
    bash "$0" --un "$SLUG" || ECHECS+=("$SLUG")
  done
  if [ "${#ECHECS[@]}" -gt 0 ]; then
    echo "=== ${#ECHECS[@]} client(s) en échec : ${ECHECS[*]} ==="
    exit 1
  fi
  echo "=== Tous les clients sont à jour ==="
elif [ -n "${1:-}" ]; then
  bash "$0" --un "$1"
else
  echo "Usage: $0 <slug> | --all"; exit 1
fi
