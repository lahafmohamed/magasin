import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ClientAnalytics from '../ClientAnalytics';

vi.mock('../../services/api', () => ({
  factureService: { getTopClients: vi.fn() },
}));

const canOpen = vi.hoisted(() => vi.fn((_path: string) => true));
vi.mock('@/hooks/useRouteAccess', () => ({ useRouteAccess: () => canOpen }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { factureService } from '../../services/api';

const renderPage = () =>
  render(
    <MemoryRouter>
      <ClientAnalytics />
    </MemoryRouter>
  );

/** Forme réelle de `GET /factures/top-clients` : l'identifiant du contact est `tiers_id`. */
const LIGNES = [
  { tiers_id: 12, nom: 'TRAORÉ', prenom: 'Mariama', nombre_factures: '3', total_depenses: '150000' },
  { tiers_id: 15, nom: 'Boutique Kouassi', prenom: null, nombre_factures: 1, total_depenses: 90000 },
];

describe('ClientAnalytics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canOpen.mockImplementation(() => true);
  });

  it('chaque nom du classement mène à la fiche du contact', async () => {
    vi.mocked(factureService.getTopClients).mockResolvedValue(LIGNES);
    renderPage();

    const traore = await screen.findAllByRole('link', { name: 'TRAORÉ Mariama' });
    expect(traore.length).toBeGreaterThan(0);
    for (const lien of traore) expect(lien).toHaveAttribute('href', '/tiers/12');
    for (const lien of screen.getAllByRole('link', { name: 'Boutique Kouassi' })) {
      expect(lien).toHaveAttribute('href', '/tiers/15');
    }
    expect(factureService.getTopClients).toHaveBeenCalledWith(10);
  });

  it('lit encore l’ancien champ `id` quand `tiers_id` manque', async () => {
    vi.mocked(factureService.getTopClients).mockResolvedValue([
      { id: 9, nom: 'Ancien format', prenom: null, nombre_factures: 2, total_depenses: 40000 },
    ]);
    renderPage();

    const liens = await screen.findAllByRole('link', { name: 'Ancien format' });
    for (const lien of liens) expect(lien).toHaveAttribute('href', '/tiers/9');
  });

  it('sans accès aux contacts, le nom reste du texte', async () => {
    canOpen.mockImplementation((path: string) => path !== '/tiers');
    vi.mocked(factureService.getTopClients).mockResolvedValue(LIGNES);
    renderPage();

    expect((await screen.findAllByText('TRAORÉ Mariama')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: 'TRAORÉ Mariama' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Gérer les contacts' })).not.toBeInTheDocument();
  });
});
