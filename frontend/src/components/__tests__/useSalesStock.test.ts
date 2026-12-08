import { describe, expect, it } from 'vitest';
import { defaultLocationId, type SalesLocation } from '../useSalesStock';

const b = (id: number, extra: Partial<SalesLocation> = {}): SalesLocation => ({
  id,
  code: `M${id}`,
  nom: `Magasin ${id}`,
  est_principal: false,
  ...extra,
});

describe('defaultLocationId (lot 13-D1)', () => {
  it('garde l’emplacement courant s’il est encore proposé', () => {
    expect(defaultLocationId([b(1, { est_principal: true }), b(2, { est_defaut: true })], 1)).toBe(1);
  });

  it('prend la boutique par défaut du vendeur avant le magasin principal', () => {
    expect(defaultLocationId([b(1, { est_principal: true }), b(2, { est_defaut: true })], null)).toBe(2);
  });

  it('sinon le principal, sinon le premier, sinon rien', () => {
    expect(defaultLocationId([b(1), b(2, { est_principal: true })], 9)).toBe(2);
    expect(defaultLocationId([b(3), b(4)], undefined)).toBe(3);
    expect(defaultLocationId([], null)).toBeNull();
  });
});
