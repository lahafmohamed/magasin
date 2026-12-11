# Travail de nuit 2026-12-11 — règles communes à tous les agents

Dépôt principal : `C:/Users/Mohamed/Desktop/projet/magasinProgramme` (branche `main`, HEAD `a4a8af3`).
ERP français (Express/TS/PostgreSQL brut + React/Vite). Lire `CLAUDE.md` (racine) et, pour le front, `frontend/CLAUDE.md` : ce sont les règles du projet.

## Interdits absolus
- **Ne jamais toucher au checkout principal** : pas d'édition, pas de `git add`, `stash`, `checkout`, `reset` dedans. Le propriétaire y a ~100 fichiers non commités (refonte de navigation, docs).
- Ne modifier **aucun fichier listé** dans `FICHIERS-INTERDITS.txt` (même dossier), même dans ton worktree : ils sont modifiés dans le checkout principal, un merge serait en conflit. Cela inclut `CLAUDE.md`, `AUDIT.md`, `docs/plan/**`, `frontend/CLAUDE.md`, `Sidebar/Topbar/Layout/GlobalSearch/NotificationBell`, `ui/dialog|sheet|dropdown-menu|loading`, `index.css`, `tailwind.config.js` et ~20 pages (AvoirDetail, Commandes, Retours, Inventaire…). Si ton travail exige d'y toucher : ne le fais pas, note-le dans ton rapport.
- Pas de `git push`, pas de merge dans `main`, pas de déploiement, pas de connexion au VPS, pas de base autre que ta base de test.
- **Pas de migration SQL** sauf si ton brief le dit explicitement.
- Pas de décision produit inventée : si une fiche de `docs/plan/fiches/` dit « décider avant » / question ouverte au propriétaire, ne l'implémente pas.

## Mise en place du worktree
Tu travailles dans le worktree git qu'on t'a donné (ou crée-le : `git -C <dépôt> worktree add ../mp-nuit-<sujet> -b nuit/2026-12-11-<sujet> a4a8af3`).
- `node_modules` absent : crée des jonctions Windows vers ceux du dépôt principal, ex. en PowerShell
  `cmd /c mklink /J backend\node_modules C:\Users\Mohamed\Desktop\projet\magasinProgramme\backend\node_modules` (idem `frontend`). Ne lance jamais `npm install` dans le dépôt principal.
- Copie `backend/.env` du dépôt principal dans ton worktree (fichier ignoré par git, ne jamais le commiter).

## Tests
- Backend : `cd backend && NODE_ENV=test DB_NAME=<ta base> npx vitest run` — **ta base seulement** (`nuit_<N>_test`, déjà créée, reconstruite à chaque run). Ne lance jamais deux vitest sur la même base. Fichier ciblé possible : `npx vitest run src/…/X.test.ts`.
- Backend aussi : `npx tsc --noEmit`, `npm run lint`.
- Frontend : `npx tsc -b`, `npm run lint`, `npx vitest run`, `npm run build`.
- Un test qui ne passait déjà pas avant toi : le signaler, pas le maquiller.

## Livraison
- Commits sur ta branche `nuit/2026-12-11-<sujet>`, messages en français, style conventionnel (`feat(…)`, `fix(…)`, `perf(…)`, `refactor(…)`), terminés par
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- Chaînes visibles par l'utilisateur en français. Respecter les conventions (Zod, `getErrorMessage`, `PageShell`, `QueryState`, `<Money>`, transactions, `AuditService.trace`…).
- Rapport final (≤ 40 lignes) : branche + SHA, ce qui a changé, sortie exacte des tests (nombre passés/échoués), ce que tu n'as pas fait et pourquoi, **notes à reporter dans CLAUDE.md/fiches** (texte prêt à coller — tu ne les édites pas).
