import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { SauvegardeStatus } from './SauvegardeStatus';

vi.mock('@/services/api', () => ({ sauvegardeService: { getEtat: vi.fn() } }));
import { sauvegardeService } from '@/services/api';

const mocked = vi.mocked(sauvegardeService.getEtat);
const ligne = (label: string) => screen.getByText(label).parentElement?.querySelector('dd')?.textContent ?? '';

describe('SauvegardeStatus (lot 28-A)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('dit la dernière sauvegarde et sa copie hors du serveur', async () => {
    mocked.mockResolvedValue({
      etat: 'ok',
      derniere_tentative: '2026-11-28T14:00:02.000Z',
      derniere_sauvegarde: '2026-11-28T14:00:05.000Z',
      derniere_copie_hors_serveur: '2026-11-28T14:00:09.000Z',
      etape_en_echec: null,
      en_retard: false,
    });
    render(<SauvegardeStatus />);
    await waitFor(() => expect(ligne('Dernière sauvegarde')).toMatch(/^28 nov\. 2026 à \d{2}:00$/));
    expect(ligne('Copie hors du serveur')).toMatch(/^28 nov\. 2026 à \d{2}:00$/);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('jamais copiée hors du serveur : « Aucune » et une alerte', async () => {
    mocked.mockResolvedValue({
      etat: 'echec',
      derniere_tentative: '2026-11-28T14:00:02.000Z',
      derniere_sauvegarde: '2026-11-28T14:00:05.000Z',
      derniere_copie_hors_serveur: null,
      etape_en_echec: 'copie hors serveur',
      en_retard: true,
    });
    render(<SauvegardeStatus />);
    expect(await screen.findByRole('alert')).toHaveTextContent('La dernière sauvegarde a échoué (copie hors serveur)');
    expect(ligne('Copie hors du serveur')).toBe('Aucune');
  });

  it('pendant le chargement : ni « Aucune » ni alerte', () => {
    mocked.mockReturnValue(new Promise(() => {}));
    render(<SauvegardeStatus />);
    expect(ligne('Dernière sauvegarde')).toBe('Chargement');
    expect(ligne('Copie hors du serveur')).toBe('Chargement');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('état inconnu ou erreur réseau : « Indisponible », jamais une date', async () => {
    mocked.mockRejectedValue(new Error('Network Error'));
    render(<SauvegardeStatus />);
    expect(await screen.findByRole('alert')).toHaveTextContent('indisponible');
    expect(ligne('Dernière sauvegarde')).toBe('Indisponible');
    expect(ligne('Copie hors du serveur')).toBe('Indisponible');
  });
});
