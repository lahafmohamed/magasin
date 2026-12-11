# Recherche de fonctionnalités — vague 2 (2026-12-11)

ERP français « Nolyx/Hitek » pour commerçants d'Afrique de l'Ouest (Côte d'Ivoire d'abord) : boutiques informatique, alimentaire (boutique + demi-gros/gros), habillement, commerce général ; 1 à 5 points de vente ; XOF ; mobile money (Wave, Orange, MTN, Moov) ; pas les supermarchés ni les restaurants. Personne ne l'utilise encore : juger l'utilité pour ce commerçant, jamais d'après les données existantes.

## Lecture seule, déjà proposé (NE PAS reproposer)
- `C:/Users/Mohamed/Desktop/projet/mp-nuit-integration/docs/idees/2026-12-11-propositions.md` (12 idées de cette nuit + liste « déjà proposé » + pistes écartées)
- `C:/Users/Mohamed/Desktop/projet/magasinProgramme/docs/plan/propositions/features-gap.md` et `features-marche.md`
- `C:/Users/Mohamed/Desktop/projet/magasinProgramme/docs/plan/02-FEUILLE-DE-ROUTE.md` (265 lots) et `docs/plan/fiches/*.md`, `docs/plan/00-CADRAGE.md` (décisions), `docs/plan/faits/*.md`
- Code : `C:/Users/Mohamed/Desktop/projet/magasinProgramme` (backend/src, frontend/src, backend/src/db/ci-baseline.sql), `CLAUDE.md`.

## Règles
- **Ne modifie aucun fichier du dépôt ni des worktrees.** Écris uniquement ton fichier de sortie dans ce dossier : `C:/Users/Mohamed/AppData/Local/Temp/nolyx-agents/nuit-2026-12-11/idees2/<ton-angle>.md`.
- Avant de garder une idée, vérifie (grep) qu'elle n'est ni dans les fichiers ci-dessus ni déjà dans le code. Une idée qui recoupe un lot existant mais va plus loin : la garder en disant ce qui est nouveau.
- Pas de décision produit tranchée : une question au propriétaire par idée.
- Recherche web autorisée ; cite la source (URL) pour tout fait de marché, sinon « non vérifié ».

## Format de sortie (français)
5 à 10 idées. Pour chacune : **titre** ; problème concret du commerçant (scène vécue) ; métier(s) ; ce qui existe déjà dans le code (chemins réels) ; ce qu'il faudrait (base / API / écran) ; lots recoupés ou « aucun » ; effort S/M/L ; valeur 1–5 avec justification ; risque ; question au propriétaire ; sources. Puis une ligne « écartées » (idées vues mais déjà couvertes, avec renvoi). Rapport final ≤ 25 lignes : chemin du fichier, titres retenus, top 2.
