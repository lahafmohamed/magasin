import { describe, expect, it } from 'vitest';
import { stockAilleursTexte } from './StockAilleurs';

const ligne = (location_id: number, nom: string, quantite: number) => ({
  location_id, nom, quantite, code: `L${location_id}`, location_type: 'magasin',
});

describe('stockAilleursTexte (lot 07-C)', () => {
  it('liste les autres emplacements, sans celui de la vente', () => {
    expect(stockAilleursTexte([ligne(2, 'Vridi', 12), ligne(1, 'Cocody', 1), ligne(3, 'Dépôt', 3)], 1)).toBe(
      '12 à Vridi, 3 à Dépôt'
    );
  });
  it('au plus trois, puis …', () => {
    const rows = [ligne(2, 'A', 9), ligne(3, 'B', 8), ligne(4, 'C', 7), ligne(5, 'D', 6)];
    expect(stockAilleursTexte(rows, 1)).toBe('9 à A, 8 à B, 7 à C, …');
  });
  it('vide quand rien n’est ailleurs', () => {
    expect(stockAilleursTexte([ligne(1, 'Cocody', 4)], 1)).toBe('');
  });
});
