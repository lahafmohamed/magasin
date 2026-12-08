import { describe, expect, it } from 'vitest';
import {
  arrondiFranc,
  computeSalesTotals,
  getValidSalePrice,
  isBelowCost,
  lineTotal,
  netUnitPrice,
  repartirRemise,
  saleDisabledReason,
  montantLivre,
} from './salesPrice';

describe('getValidSalePrice', () => {
  it.each([
    [1500, 1500],
    ['2500.50', 2500.5],
  ])('accepte un prix positif: %s', (input, expected) => {
    expect(getValidSalePrice(input)).toBe(expected);
  });

  it.each([0, '0', -1, '', null, undefined, 'prix inconnu'])(
    'refuse un prix absent, nul ou invalide: %s',
    (input) => {
      expect(getValidSalePrice(input)).toBeNull();
    }
  );
});

describe('saleDisabledReason', () => {
  it('donne la raison quand le prix catalogue manque', () => {
    expect(saleDisabledReason({ prix_vente: '0.00' })).toBe('Prix de vente non renseigné : corrigez la fiche produit.');
    expect(saleDisabledReason({ prix_vente: '595000.00' })).toBeNull();
  });
});

describe('arrondiFranc (lot 03-B, copie du serveur)', () => {
  it('arrondit au franc, la moitié en s’éloignant de zéro', () => {
    expect(arrondiFranc(7003.5)).toBe(7004);
    expect(arrondiFranc(7003.49)).toBe(7003);
    expect(arrondiFranc(3 * 3500 * 0.667)).toBe(7004); // 7003,4999… dans les flottants
    expect(arrondiFranc(-0.5)).toBe(-1);
    expect(arrondiFranc(0)).toBe(0);
    expect(arrondiFranc(Number.NaN)).toBe(0);
  });
});

describe('lineTotal (lot 03-B)', () => {
  it('arrondit la ligne, jamais le prix : 3 × 3 500 à −33,3 % = 7 004', () => {
    expect(lineTotal({ quantite: 3, prix_unitaire: 3500, remise_pct: 33.3 })).toBe(7004);
  });

  it('remise en %, puis en montant, jamais sous 0', () => {
    expect(lineTotal({ quantite: 2, prix_unitaire: 1000, remise_pct: 10, remise_montant: 300 })).toBe(1500);
    expect(lineTotal({ quantite: 1, prix_unitaire: 500, remise_montant: 750 })).toBe(0);
  });

  it('ramène la remise au centième comme le schéma du serveur', () => {
    expect(lineTotal({ quantite: 1, prix_unitaire: 100000, remise_pct: 33.333 })).toBe(
      lineTotal({ quantite: 1, prix_unitaire: 100000, remise_pct: 33.33 })
    );
  });

  it('borne la remise à 0–100 % et ignore une saisie en cours', () => {
    expect(lineTotal({ quantite: 1, prix_unitaire: 1000, remise_pct: 150 })).toBe(0);
    expect(lineTotal({ quantite: 1, prix_unitaire: 1000, remise_pct: -10 })).toBe(1000);
    expect(lineTotal({ quantite: 1, prix_unitaire: Number.NaN, remise_pct: 10 })).toBe(0);
    expect(lineTotal({ quantite: 1, prix_unitaire: 1000, remise_pct: Number.NaN })).toBe(1000);
  });
});

describe('netUnitPrice', () => {
  it('total net de la ligne ÷ quantité', () => {
    expect(netUnitPrice({ quantite: 2, prix_unitaire: 1250, remise_pct: 15 })).toBe(1062.5);
    expect(netUnitPrice({ quantite: 3, prix_unitaire: 3500, remise_pct: 33.3 })).toBeCloseTo(2334.67, 2);
    expect(netUnitPrice({ quantite: 2, prix_unitaire: 1000 }, 1500)).toBe(750);
  });
});

describe('repartirRemise (copie du serveur)', () => {
  it('répartit au prorata, au franc, sans perdre un franc', () => {
    expect(repartirRemise(5000, [100000, 55000])).toEqual([3226, 1774]);
    const parts = repartirRemise(1067, [3500, 3500, 3667]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(1067);
    expect(parts.every((p) => Number.isInteger(p))).toBe(true);
  });

  it('ne répartit rien quand la remise dépasse les lignes (le serveur la refuse)', () => {
    expect(repartirRemise(200, [100, 50])).toEqual([0, 0]);
    expect(repartirRemise(0, [100])).toEqual([0]);
  });
});

describe('computeSalesTotals', () => {
  it('total, remises, coût et marge comme le serveur (sans TVA)', () => {
    const totals = computeSalesTotals([
      { quantite: 2, prix_unitaire: 595000, prix_revient: 450000 },
      { quantite: 1, prix_unitaire: 215000, remise_pct: 10, prix_revient: 165000 },
    ]);
    expect(totals.gross).toBe(1405000);
    expect(totals.total).toBe(1383500);
    expect(totals.discount).toBe(21500);
    expect(totals.cost).toBe(1065000);
    expect(totals.margin).toBe(318500);
    expect(totals.marginPct).toBeCloseTo(23.02, 2);
    expect(totals.units).toBe(3);
    expect(totals.lines).toBe(2);
  });

  it('document vide : marge en pourcentage inconnue, jamais « 0 % »', () => {
    const totals = computeSalesTotals([]);
    expect(totals.total).toBe(0);
    expect(totals.marginPct).toBeNull();
  });

  it('une quantité en cours de saisie (NaN) compte pour 0', () => {
    expect(computeSalesTotals([{ quantite: Number.NaN, prix_unitaire: 1000 }]).total).toBe(0);
  });

  it('lot 03-B : le total affiché est en francs entiers, comme le serveur', () => {
    const totals = computeSalesTotals([{ quantite: 3, prix_unitaire: 3500, remise_pct: 33.3, prix_revient: 2000 }]);
    expect(totals.gross).toBe(10500);
    expect(totals.total).toBe(7004);
    expect(totals.discount).toBe(3496);
    expect(totals.margin).toBe(1004);
  });

  it('lot 03-B : remise ronde sur le total (155 000 → 150 000), portée par les lignes', () => {
    const totals = computeSalesTotals(
      [
        { quantite: 1, prix_unitaire: 100000 },
        { quantite: 1, prix_unitaire: 55000 },
      ],
      { montant: 5000 }
    );
    expect(totals.subtotal).toBe(155000);
    expect(totals.globalDiscount).toBe(5000);
    expect(totals.total).toBe(150000);
    expect(totals.discount).toBe(5000);
    expect(totals.lineDiscount).toBe(0);
    expect(totals.netLineTotals).toEqual([96774, 53226]);
    expect(totals.globalDiscountTooLarge).toBe(false);
  });

  it('lot 03-B : remise en % sur le total, au franc', () => {
    const totals = computeSalesTotals([{ quantite: 1, prix_unitaire: 10667 }], { pct: 10 });
    expect(totals.globalDiscount).toBe(1067);
    expect(totals.total).toBe(9600);
  });

  it('lot 03-B : 48 lignes à prix en centimes, remise par ligne et sur le total : tout tombe juste', () => {
    const lines = Array.from({ length: 48 }, (_, i) => ({
      quantite: (i % 5) + 1,
      prix_unitaire: 1234.57 + i * 101.33,
      remise_pct: i % 3 === 0 ? 7.5 : 0,
    }));
    const totals = computeSalesTotals(lines, { pct: 10 });
    expect(totals.lineTotals.every((t) => Number.isInteger(t))).toBe(true);
    expect(totals.netLineTotals.every((t) => Number.isInteger(t))).toBe(true);
    expect(Number.isInteger(totals.total)).toBe(true);
    expect(totals.netLineTotals.reduce((a, b) => a + b, 0)).toBe(totals.total);
    expect(totals.subtotal - totals.globalDiscount).toBe(totals.total);
  });

  it('lot 03-B : une remise sur le total plus grande que les lignes est signalée', () => {
    const totals = computeSalesTotals([{ quantite: 1, prix_unitaire: 3500 }], { montant: 3501 });
    expect(totals.globalDiscountTooLarge).toBe(true);
    expect(totals.total).toBe(0);
  });
});

describe('isBelowCost', () => {
  it('compare le prix net au prix de revient connu', () => {
    expect(isBelowCost({ quantite: 1, prix_unitaire: 400000, prix_revient: 450000 })).toBe(true);
    expect(isBelowCost({ quantite: 1, prix_unitaire: 500000, remise_pct: 20, prix_revient: 450000 })).toBe(true);
    expect(isBelowCost({ quantite: 1, prix_unitaire: 500000, prix_revient: 450000 })).toBe(false);
    expect(isBelowCost({ quantite: 1, prix_unitaire: 100, prix_revient: 0 })).toBe(false);
  });

  it('tient compte de la part de remise sur le total portée par la ligne', () => {
    const line = { quantite: 2, prix_unitaire: 500000, prix_revient: 450000 };
    expect(isBelowCost(line)).toBe(false);
    expect(isBelowCost(line, 880000)).toBe(true);
  });
});

describe('montantLivre (lot 03-A, copie du serveur)', () => {
  it('découpe le net d’une ligne de devis au franc près, quel que soit le découpage', () => {
    // 10 × 3 500 à −33,3 % = 23 345 : livrés 3, 3, puis 4.
    expect(montantLivre(23345, 10, 0, 3)).toBe(7004);
    expect(montantLivre(23345, 10, 3, 3)).toBe(7003);
    expect(montantLivre(23345, 10, 6, 4)).toBe(9338);
    expect(montantLivre(23345, 10, 0, 10)).toBe(23345);
  });

  it('vaut 0 pour une ligne livrée à 0 et suit la remise sur le total', () => {
    expect(montantLivre(23345, 10, 4, 0)).toBe(0);
    // 5 × 9 500 avec sa part de 1 900 de remise sur le total : net 45 600, livré 2 puis 3.
    expect(montantLivre(45600, 5, 0, 2)).toBe(18240);
    expect(montantLivre(45600, 5, 2, 3)).toBe(27360);
  });
});
