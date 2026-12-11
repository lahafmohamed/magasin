#!/usr/bin/env bash
# Réinitialise l'instance de démonstration (données réalistes Hitek).
# À lancer chaque nuit pour que la démo reste propre malgré les visiteurs.
#
# Prérequis : instance provisionnée avec
#   ./deploy/provision-client.sh demo demo.mondomaine.com <port> --demo
#   (connexion démo : demo / Demo2026!, jamais expirée)
#
# Cron (4h du matin, après les sauvegardes de 2h) :
#   0 4 * * * /chemin/deploy/reset-demo.sh >> ~/clients/demo/reset.log 2>&1
set -euo pipefail

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

DEMO_SLUG="${DEMO_SLUG:-demo}"
DEMO_BACKEND="${DEMO_BACKEND:-$HOME/clients/$DEMO_SLUG/magasin/backend}"
# shellcheck source=lib-proprio.sh
. "$(cd "$(dirname "$0")" && pwd)/lib-proprio.sh"
[ -d "$DEMO_BACKEND" ] || { echo "ERREUR: $DEMO_BACKEND introuvable (instance demo non provisionnée ?)"; exit 1; }

echo "=== Reset démo $(date -Is) ==="
# seed-hitek-demo.mjs vide les tables métier (WIPE) puis re-seed produits,
# tiers, devis, factures, paiements, achats... Comptes, réglages, sites et plan
# comptable sont conservés. Il refuse (code 2, rien de vidé) toute base dont
# company_settings.mode_demo n'est pas vrai (lot 28-G1) : une démo installée
# avant la migration 114 se marque une fois (deploy/README.md).
# Lot 28-I : vider des tables et couper la garde du journal le temps du vidage
# demandent le propriétaire ; l'API (rôle de .env) ne le peut plus.
if ! proprio_existe "$DEMO_SLUG"; then avertir_sans_proprio "$DEMO_SLUG"; fi
# shellcheck disable=SC2046
(cd "$DEMO_BACKEND" && env $(env_proprio "$DEMO_SLUG") node seed-hitek-demo.mjs)
echo "=== Démo réinitialisée ==="
