import { describe, it, expect } from 'vitest';
import {
  PAQUET_ROULEAU_MAX,
  buildEtiquettesHtml,
  codeLisible,
  decouperEnPaquets,
  developperCopies,
  largeurModule,
  type PaquetEtiquettes,
} from './etiquettes';

const robe = { nom: 'Robe <wax> M', code: '2000000000015', prix: 15000 };
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe('planche d’étiquettes', () => {
  it('remplit une planche A4 3 × 8 en sautant les cases déjà prises', () => {
    const html = buildEtiquettesHtml(Array.from({ length: 20 }, () => robe), { format: 'a4-3x8', debut: 10 });
    expect(html).toContain('@page { size: A4; margin: 0; }');
    expect(html).toContain('grid-template-columns: repeat(3, 70mm)');
    // 9 cases vides + 20 étiquettes = 29 → 2 planches.
    expect(count(html, '<section class="page">')).toBe(2);
    expect(count(html, 'class="etiquette vide"')).toBe(9);
    expect(count(html, '<p class="nom">')).toBe(20);
  });

  it('borne la case de départ à la planche', () => {
    const html = buildEtiquettesHtml([robe], { format: 'a4-4x10', debut: 99 });
    expect(count(html, 'class="etiquette vide"')).toBe(39);
  });

  it('imprime une étiquette par page sur un rouleau, sans case de départ', () => {
    const html = buildEtiquettesHtml([robe, robe, robe], { format: 'rouleau-50x30', debut: 5 });
    expect(html).toContain('@page { size: 50mm 30mm; margin: 0; }');
    expect(count(html, '<section class="page">')).toBe(3);
    expect(html).not.toContain('etiquette vide');
  });

  it('échappe le nom, affiche le prix seulement s’il est demandé', () => {
    const avec = buildEtiquettesHtml([robe], { format: 'rouleau-50x30' });
    expect(avec).toContain('Robe &lt;wax&gt; M');
    expect(avec.split(String.fromCharCode(0xa0)).join(' ').split(String.fromCharCode(0x202f)).join(' ')).toContain('15 000 FCFA');
    const sans = buildEtiquettesHtml([{ ...robe, prix: null }], { format: 'rouleau-50x30' });
    expect(sans).not.toContain('class="prix"');
  });

  it('aperçu : une seule étiquette, sans mise en page', () => {
    const html = buildEtiquettesHtml([robe, robe], { format: 'a4-3x8', apercu: true });
    expect(html).not.toContain('@page');
    expect(count(html, '<p class="nom">')).toBe(1);
  });
});

describe('lisibilité', () => {
  it('un EAN-13 tient sur tous les formats', () => {
    expect(codeLisible('2000000000015', 'rouleau-40x25')).toBe(true);
    expect(largeurModule('2000000000015', 'a4-3x8')).toBeGreaterThan(0.5);
  });

  it('un long code alphanumérique ne tient pas sur une petite étiquette', () => {
    const long = 'REF-FOURNISSEUR-2026';
    expect(codeLisible(long, 'rouleau-40x25')).toBe(false);
    expect(codeLisible(long, 'a4-3x8')).toBe(true);
  });
});

describe('developperCopies', () => {
  it('répète chaque ligne selon ses copies, dans l’ordre', () => {
    const out = developperCopies([
      { id: 1, copies: 2 },
      { id: 2, copies: 0 },
      { id: 3, copies: 1 },
    ]);
    expect(out.map((l) => l.id)).toEqual([1, 1, 3]);
  });
});

describe('grandes impressions par paquets (lot 11-E)', () => {
  const tailles = (paquets: PaquetEtiquettes[]) => paquets.map((p) => p.a - p.de);
  const contigus = (paquets: PaquetEtiquettes[], total: number) => {
    paquets.forEach((p, i) => {
      expect(p.numero).toBe(i + 1);
      expect(p.de).toBe(i === 0 ? 0 : paquets[i - 1].a);
    });
    expect(paquets[paquets.length - 1].a).toBe(total);
  };

  it('coupe 1 531 étiquettes de rouleau en 6 paquets de 300 au plus', () => {
    const paquets = decouperEnPaquets(1531, 'rouleau-40x25');
    expect(paquets).toHaveLength(6);
    expect(tailles(paquets)).toEqual([300, 300, 300, 300, 300, 31]);
    contigus(paquets, 1531);
    expect(paquets.every((p) => p.debut === 1 && p.feuilles === p.a - p.de)).toBe(true);
  });

  it('garde un seul paquet jusqu’à 300 étiquettes de rouleau, deux à 301', () => {
    expect(decouperEnPaquets(PAQUET_ROULEAU_MAX, 'rouleau-50x30')).toHaveLength(1);
    expect(tailles(decouperEnPaquets(301, 'rouleau-50x30'))).toEqual([300, 1]);
  });

  it('ne fait aucun paquet quand il n’y a rien à imprimer', () => {
    expect(decouperEnPaquets(0, 'rouleau-50x30')).toEqual([]);
    expect(decouperEnPaquets(0, 'a4-3x8')).toEqual([]);
  });

  it('met 20 planches A4 au plus par paquet', () => {
    // 3 × 8 = 24 par planche → 480 par paquet.
    const paquets = decouperEnPaquets(1531, 'a4-3x8');
    expect(tailles(paquets)).toEqual([480, 480, 480, 91]);
    expect(paquets.map((p) => p.feuilles)).toEqual([20, 20, 20, 4]);
    contigus(paquets, 1531);
    expect(decouperEnPaquets(480, 'a4-3x8')).toHaveLength(1);
  });

  it('ne compte les cases déjà prises que dans le premier paquet', () => {
    // Planche 4 × 10 entamée à la case 11 : 10 cases prises.
    const paquets = decouperEnPaquets(1600, 'a4-4x10', 11);
    expect(tailles(paquets)).toEqual([790, 800, 10]);
    expect(paquets.map((p) => p.debut)).toEqual([11, 1, 1]);
    expect(paquets.map((p) => p.feuilles)).toEqual([20, 20, 1]);
    contigus(paquets, 1600);
  });

  it('rend chaque paquet comme une impression à part', () => {
    const etiquettes = Array.from({ length: 1531 }, () => robe);
    const paquets = decouperEnPaquets(etiquettes.length, 'rouleau-50x30');
    const pages = paquets.map((p) =>
      count(buildEtiquettesHtml(etiquettes.slice(p.de, p.a), { format: 'rouleau-50x30', debut: p.debut }), '<section class="page">')
    );
    expect(pages).toEqual([300, 300, 300, 300, 300, 31]);
  });
});
