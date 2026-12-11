import { describe, expect, it } from 'vitest';
import { formatUserScope, getUserInitials } from './navEvents';
import type { EmplacementAffecte } from '@/types/auth';

const loc = (id: number, nom: string, overrides: Partial<EmplacementAffecte> = {}): EmplacementAffecte => ({
  id,
  code: `LOC-${id}`,
  nom,
  location_type: 'magasin',
  actif: true,
  est_defaut: false,
  ...overrides,
});

describe('getUserInitials', () => {
  it('prend la première lettre du premier et du dernier mot en majuscules françaises (NFC compris)', () => {
    expect(getUserInitials('Moussa Koné')).toBe('MK');
    expect(getUserInitials('Awa Traoré')).toBe('AT');
    expect(getUserInitials('Jean-Luc Kouassi Bamba')).toBe('JB');
    expect(getUserInitials('  éloi   diallo  ')).toBe('ÉD');
    // Accent décomposé (NFD) normalisé avant découpe.
    expect(getUserInitials('e\u0301loi diallo')).toBe('ÉD');
  });

  it('prend les deux premières lettres pour un seul mot', () => {
    expect(getUserInitials('admin')).toBe('AD');
    expect(getUserInitials('A')).toBe('A');
    expect(getUserInitials('   ')).toBe('');
  });
});

describe('formatUserScope', () => {
  it('affiche « tous les emplacements » quand tous_emplacements est vrai', () => {
    expect(formatUserScope({ role: 'manager', tous_emplacements: true })).toBe('Gérant · tous les emplacements');
  });

  it('affiche le rôle seul quand emplacements est absent, vide ou tous inactifs', () => {
    expect(formatUserScope({ role: 'caissier' })).toBe('Caissier');
    expect(formatUserScope({ role: 'caissier', emplacements: [] })).toBe('Caissier');
    expect(
      formatUserScope({
        role: 'caissier',
        emplacements: [loc(1, 'Ancienne boutique', { actif: false })],
      })
    ).toBe('Caissier');
  });

  it('met en avant l’emplacement par défaut (via est_defaut ou emplacement_defaut_id) et exclut inactifs et défectueux', () => {
    expect(
      formatUserScope({
        role: 'magasin_staff',
        emplacement_defaut_id: 2,
        emplacements: [
          loc(1, 'Hitek Cocody'),
          loc(2, 'Hitek Plateau'),
          loc(3, 'Ancien dépôt', { actif: false }),
          loc(4, 'Défectueux · Plateau', { location_type: 'defectueux' }),
        ],
      })
    ).toBe('Personnel magasin · Hitek Plateau et 1 autre');
  });

  it('accorde « autres » au pluriel à partir de deux emplacements supplémentaires', () => {
    expect(
      formatUserScope({
        role: 'depot_staff',
        emplacements: [
          loc(1, 'Dépôt Marcory', { est_defaut: true, location_type: 'depot' }),
          loc(2, 'Dépôt Yopougon', { location_type: 'depot' }),
          loc(3, 'Dépôt Treichville', { location_type: 'depot' }),
        ],
      })
    ).toBe('Personnel dépôt · Dépôt Marcory et 2 autres');
  });
});
