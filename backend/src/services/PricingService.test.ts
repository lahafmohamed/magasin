import { describe, expect, it } from 'vitest';
import {
  arrondiFranc,
  assertPositiveSalePrices,
  calculateTotals,
  computeLineTotals,
  lignesAvecRemiseRepartie,
  repartirRemise,
  roundMoney,
} from './PricingService';

describe('sales price policy', () => {
  it('calcule normalement des lignes à prix positif', () => {
    expect(
      calculateTotals([
        { quantite: 2, prix_unitaire: 1500 },
        { quantite: 1, prix_unitaire: 2000 },
      ])
    ).toMatchObject({
      sousTotal: 5000,
      total: 5000,
    });
  });

  it.each([0, -1, Number.NaN])(
    'refuse un prix de vente nul ou invalide: %s',
    (prix_unitaire) => {
      expect(() =>
        assertPositiveSalePrices([{ prix_unitaire }])
      ).toThrow(/supérieur à zéro/);
    }
  );

  it('indique la ligne fautive et expose un code métier', () => {
    try {
      assertPositiveSalePrices([
        { prix_unitaire: 1500 },
        { prix_unitaire: '0' },
      ]);
      throw new Error('La règle de prix aurait dû refuser la ligne');
    } catch (error) {
      expect(error).toMatchObject({
        statusCode: 422,
        code: 'ZERO_SALE_PRICE',
      });
      expect((error as Error).message).toContain('Ligne 2');
    }
  });
});

describe('computeLineTotals — cohérence en-tête / lignes', () => {
  it('arrondit chaque ligne avant de sommer', () => {
    // 0.005 par ligne : sommer d'abord donne 0.015 → 0.02 à l'insertion, alors
    // que chaque ligne stockée vaut 0.01, soit 0.03. C'est l'écart que
    // l'ancienne accumulation en flottant brut laissait passer.
    const { totalLignes, sousTotal } = computeLineTotals([
      { quantite: 1, prix_unitaire: 0.005 },
      { quantite: 1, prix_unitaire: 0.005 },
      { quantite: 1, prix_unitaire: 0.005 },
    ]);

    expect(totalLignes).toEqual([0.01, 0.01, 0.01]);
    expect(sousTotal).toBe(0.03);
    expect(sousTotal).toBe(roundMoney(totalLignes.reduce((a, b) => a + b, 0)));
  });

  it('garantit sousTotal === somme des lignes stockées', () => {
    const lignes = [
      { quantite: 3, prix_unitaire: 33.333 },
      { quantite: 7, prix_unitaire: 1.005 },
      { quantite: 11, prix_unitaire: 0.101 },
    ];
    const { totalLignes, sousTotal } = computeLineTotals(lignes);

    expect(sousTotal).toBe(roundMoney(totalLignes.reduce((a, b) => a + b, 0)));
    for (const total of totalLignes) {
      expect(total).toBe(roundMoney(total));
    }
  });

  it('accepte une ligne à prix nul — légitime côté achat', () => {
    // calculateTotals refuse ce cas (règle de vente) ; une ligne fournisseur
    // gratuite (remplacement sous garantie) doit rester possible.
    expect(computeLineTotals([{ quantite: 2, prix_unitaire: 0 }])).toEqual({
      totalLignes: [0],
      sousTotal: 0,
    });
    expect(() => calculateTotals([{ quantite: 2, prix_unitaire: 0 }])).toThrow(/supérieur à zéro/);
  });

  it('applique les remises de ligne avant arrondi', () => {
    const { totalLignes, sousTotal } = computeLineTotals([
      { quantite: 2, prix_unitaire: 1000, remise_pct: 10 },
      { quantite: 1, prix_unitaire: 500, remise_montant: 750 },
    ]);

    expect(totalLignes).toEqual([1800, 0]); // remise supérieure au total → plancher à 0
    expect(sousTotal).toBe(1800);
  });

  it('calculateTotals expose les mêmes totaux de ligne (au franc pour la vente)', () => {
    const lignes = [
      { quantite: 3, prix_unitaire: 33.333 },
      { quantite: 2, prix_unitaire: 12.005 },
    ];
    expect(calculateTotals(lignes).totalLignes).toEqual(computeLineTotals(lignes, { arrondi: 'franc' }).totalLignes);
    expect(calculateTotals(lignes).totalLignes).toEqual([100, 24]);
    // L'achat garde le centime.
    expect(calculateTotals(lignes, 0, 0, { arrondi: 'centime' }).totalLignes).toEqual(computeLineTotals(lignes).totalLignes);
  });
});

describe('lot 03-B — francs entiers', () => {
  it('arrondit au franc, la moitié en s’éloignant de zéro, sans bruit de flottant', () => {
    expect(arrondiFranc(7003.5)).toBe(7004);
    expect(arrondiFranc(22503.5)).toBe(22504);
    expect(arrondiFranc(2.5)).toBe(3);
    expect(arrondiFranc(0.49)).toBe(0);
    expect(arrondiFranc(-2.5)).toBe(-3);
    expect(Object.is(arrondiFranc(-0.2), 0)).toBe(true);
    // 3 × 3 500 × (1 − 33,3 %) = 7 003,5 exactement, pas 7 003,4999…
    expect(arrondiFranc(3 * 3500 - 3 * 3500 * (33.3 / 100))).toBe(7004);
  });

  it('33,3 % sur 3 × 3 500 : la LIGNE est arrondie (7 004), pas le prix (3 × 2 335 = 7 005)', () => {
    const t = calculateTotals([{ quantite: 3, prix_unitaire: 3500, remise_pct: 33.3 }]);
    expect(t).toMatchObject({ sousTotal: 7004, remiseGlobale: 0, total: 7004, totalLignes: [7004], partsRemiseGlobale: [0] });
  });

  it('remise ronde : 155 000 → 150 000, répartie au prorata, plus fort reste', () => {
    const lignes = [
      { quantite: 1, prix_unitaire: 100000 },
      { quantite: 1, prix_unitaire: 55000 },
    ];
    const t = calculateTotals(lignes, 5000);
    expect(t).toMatchObject({ sousTotal: 155000, remiseGlobale: 5000, total: 150000, partsRemiseGlobale: [3226, 1774] });
    const nettes = lignesAvecRemiseRepartie(lignes, t);
    expect(nettes.map((l) => [l.remise_montant, l.total_ligne])).toEqual([[3226, 96774], [1774, 53226]]);
    expect(nettes.reduce((a, l) => a + l.total_ligne, 0)).toBe(t.total);
  });

  it('remise globale en % : arrondie au franc, puis répartie exactement', () => {
    const t = calculateTotals([{ quantite: 1, prix_unitaire: 10001 }, { quantite: 2, prix_unitaire: 333 }], undefined, 10);
    expect(t.remiseGlobale).toBe(1067); // 10 % de 10 667 = 1 066,7
    expect(t.partsRemiseGlobale.reduce((a, b) => a + b, 0)).toBe(1067);
    expect(t.total).toBe(9600);
  });

  it('48 lignes : chaque ligne et chaque part en francs, Σ parts = remise, Σ lignes nettes = total', () => {
    const lignes = Array.from({ length: 48 }, (_, i) => ({
      quantite: 1 + (i % 3),
      prix_unitaire: Math.round((1000 + i * 33.33) * 100) / 100,
      remise_pct: (i % 7) * 4.5,
    }));
    const t = calculateTotals(lignes, undefined, 10);
    const nettes = lignesAvecRemiseRepartie(lignes, t);
    for (const l of nettes) {
      expect(Number.isInteger(l.total_ligne)).toBe(true);
      expect(Number.isInteger(l.remise_montant)).toBe(true);
      expect(l.total_ligne).toBeGreaterThanOrEqual(0);
    }
    expect(t.partsRemiseGlobale.reduce((a, b) => a + b, 0)).toBe(t.remiseGlobale);
    expect(nettes.reduce((a, l) => a + l.total_ligne, 0)).toBe(t.total);
  });

  it('répartition exacte sur de grands montants, aucune part au-dessus de sa ligne', () => {
    const bases = [987654321, 123456789, 1, 0, 555555555];
    const parts = repartirRemise(1000000007, bases);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(1000000007);
    parts.forEach((p, i) => expect(p).toBeLessThanOrEqual(bases[i]));
    expect(parts[3]).toBe(0);
    expect(repartirRemise(0, [10, 20])).toEqual([0, 0]);
    expect(repartirRemise(30, [10, 20])).toEqual([10, 20]);
  });

  it('refuse une remise plus grande que la ligne ou que le total (422), au lieu de la plafonner', () => {
    expect(() => calculateTotals([{ quantite: 2, prix_unitaire: 3500, remise_montant: 7001 }])).toThrow(
      expect.objectContaining({ statusCode: 422, code: 'REMISE_TROP_GRANDE' })
    );
    expect(() => calculateTotals([{ quantite: 1, prix_unitaire: 3500 }], 3501)).toThrow(
      expect.objectContaining({ statusCode: 422, code: 'REMISE_TROP_GRANDE' })
    );
    expect(() => calculateTotals([{ quantite: 1, prix_unitaire: 3500, remise_pct: 101 }])).toThrow(
      expect.objectContaining({ statusCode: 422, code: 'REMISE_INVALIDE' })
    );
    // Toute la ligne offerte reste possible (cadeau) : 0, pas un refus.
    expect(calculateTotals([{ quantite: 1, prix_unitaire: 3500, remise_pct: 100 }]).total).toBe(0);
  });
});
