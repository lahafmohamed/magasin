#!/usr/bin/env node
// Mesure du JavaScript chargé au premier affichage, lue dans dist/ après `npm run build`.
//
//   node scripts/mesure-bundle.mjs            (dist/ par défaut)
//   node scripts/mesure-bundle.mjs chemin/dist
//
// « Avant toute route » = le script d'entrée de dist/index.html + ses modulepreload
// + tout ce qu'ils importent en statique. Une route ajoute le morceau de sa page
// (React.lazy) et ses imports statiques — ce que Vite précharge avec elle.
// Tailles : brut et gzip (niveau 6, celui de nginx par défaut ou presque).
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = resolve(process.argv[2] ?? 'dist');
const assets = join(dist, 'assets');
if (!existsSync(join(dist, 'index.html'))) {
  console.error(`dist introuvable : ${dist} (lancer npm run build d'abord)`);
  process.exit(1);
}

const html = readFileSync(join(dist, 'index.html'), 'utf8');
const depuisHtml = [...html.matchAll(/<(?:script|link)[^>]+(?:src|href)="\/assets\/([^"]+\.js)"/g)].map((m) => m[1]);

const cache = new Map();
function lire(fichier) {
  if (!cache.has(fichier)) {
    const contenu = readFileSync(join(assets, fichier));
    cache.set(fichier, { brut: contenu.length, gzip: gzipSync(contenu, { level: 6 }).length, texte: contenu.toString('utf8') });
  }
  return cache.get(fichier);
}

// Imports statiques d'un morceau : `import … from"./x.js"` et `import"./x.js"` (sortie minifiée de Rollup).
function importsStatiques(fichier) {
  const { texte } = lire(fichier);
  const trouves = new Set();
  // `import{a as b}from"./x.js"` (sans espace), `import*as X from"./x.js"`, `import"./x.js"`,
  // `export{a}from"./x.js"`.
  for (const m of texte.matchAll(/\b(?:import|export)\s*(?:[\w$*{][^'"();]*?from\s*)?["']\.\/([^"']+\.js)["']/g)) trouves.add(m[1]);
  return [...trouves];
}

function fermeture(depart, deja = new Set()) {
  const vus = new Set();
  const pile = [...depart];
  while (pile.length) {
    const f = pile.pop();
    if (vus.has(f) || deja.has(f)) continue;
    vus.add(f);
    pile.push(...importsStatiques(f));
  }
  return vus;
}

const ko = (n) => `${(n / 1024).toFixed(1)} Ko`;
function total(ensemble) {
  let brut = 0, gzip = 0;
  for (const f of ensemble) { brut += lire(f).brut; gzip += lire(f).gzip; }
  return { brut, gzip };
}
function afficher(titre, ensemble, detail = true) {
  const t = total(ensemble);
  console.log(`\n${titre} : ${t.brut} octets bruts (${ko(t.brut)}), ${t.gzip} octets gzip (${ko(t.gzip)})`);
  if (detail) {
    for (const f of [...ensemble].sort((a, b) => lire(b).brut - lire(a).brut)) {
      console.log(`  ${f.padEnd(48)} ${String(lire(f).brut).padStart(9)}  gzip ${String(lire(f).gzip).padStart(8)}`);
    }
  }
  return t;
}

const tous = readdirSync(assets).filter((f) => f.endsWith('.js'));
function morceauDePage(nom) {
  const f = tous.find((x) => x.startsWith(`${nom}-`) && /^[\w-]+\.js$/.test(x.slice(nom.length + 1)));
  if (!f) throw new Error(`morceau de page introuvable : ${nom}`);
  return f;
}

const initial = fermeture(depuisHtml);
afficher('Avant toute route (entrée + modulepreload)', initial);

// Présence d'une bibliothèque, par une signature de son code (le nom du fichier
// ne suffit pas : avant découpage, tout était dans « vendor »).
const signatures = [['xlsx', 'json_to_sheet'], ['recharts', 'recharts'], ['react-day-picker', 'rdp-']];
function bibliotheques(titre, ensemble) {
  console.log(`  bibliothèques chargées (${titre}) :`);
  for (const [lib, sig] of signatures) {
    const dans = [...ensemble].filter((f) => lire(f).texte.includes(sig)).map((f) => basename(f));
    console.log(`    ${lib.padEnd(17)} ${dans.length ? `OUI (${dans.join(', ')})` : 'non'}`);
  }
}
bibliotheques('avant toute route', initial);

const routes = [['Connexion', 'Login'], ['Vente comptoir', 'VenteComptoir']];
for (const [titre, nom] of routes) {
  const propre = fermeture([morceauDePage(nom)], initial);
  afficher(`  + ${titre} (morceaux en plus)`, propre);
  const visite = new Set([...initial, ...propre]);
  afficher(`Première visite « ${titre} » (total)`, visite, false);
  bibliotheques(titre, visite);
}
