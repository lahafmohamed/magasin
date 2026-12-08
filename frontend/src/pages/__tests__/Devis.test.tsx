import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Devis from '../Devis';

const auth = vi.hoisted(() => ({ user: { id: 2, role: 'manager' } as { id: number; role: string } }));

vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ user: auth.user }),
  useOptionalAuth: () => ({ user: auth.user }),
}));

const confirmMock = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => confirmMock,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/services/api', () => ({
  devisService: {
    getAll: vi.fn(),
    getStats: vi.fn(),
    exportAll: vi.fn(),
    getById: vi.fn(),
    updateStatut: vi.fn(),
    delete: vi.fn(),
  },
}));

import { devisService } from '@/services/api';
import { toast } from 'sonner';
import { localDateParam } from '@/utils/revenueSeries';

/** Texte d'un nœud, espaces insécables normalisés. */
const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/[\u00A0\u202F]/g, ' ').trim();

const expire = {
  id: 31,
  numero_devis: 'DEV-2026-00031',
  tiers_id: 12,
  client_nom: 'KONE',
  client_prenom: 'Awa',
  date_devis: '2025-12-01',
  date_validite: '2026-01-01',
  statut: 'envoye',
  expire: true,
  total: '11000',
  notes: null,
};

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/devis']}>
      <Devis />
    </MemoryRouter>
  );

describe('Devis — lot 01-A : « Expiré » se calcule et se prolonge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    vi.mocked(devisService.getAll).mockResolvedValue({ data: [expire], pagination: { total: 1, totalPages: 1 } });
    vi.mocked(devisService.getStats).mockResolvedValue({
      total: { count: 1, montant: 11000 },
      en_cours: { count: 0 },
      mois: { count: 0, montant: 0 },
    });
  });

  it('montre « Expiré » au lieu d’« Envoyé » et propose la puce « Expiré »', async () => {
    renderPage();
    const filtres = screen.getByRole('group', { name: 'Filtrer par statut' });
    expect(within(filtres).getByRole('button', { name: 'Expiré' })).toBeInTheDocument();
    await screen.findAllByText('DEV-2026-00031');
    const table = screen.getByRole('table');
    const ligne = within(table).getByText('DEV-2026-00031').closest('tr');
    expect(textOf(ligne)).toContain('Expiré');
    expect(textOf(ligne)).not.toContain('Envoyé');
  });

  it('« Confirmer » sur un devis expiré ouvre « Prolonger », relit les prix du devis et confirme avec la nouvelle date', async () => {
    vi.mocked(devisService.getById).mockResolvedValue({
      success: true,
      data: {
        ...expire,
        lignes: [
          { id: 1, produit_id: 3, produit_nom: 'Câble HDMI 2 m', quantite: 2, prix_unitaire: '3500', prix_catalogue: '4000', total_ligne: '7000' },
          { id: 2, produit_id: 4, produit_nom: 'Souris sans fil', quantite: 1, prix_unitaire: '4000', prix_catalogue: '4000', total_ligne: '4000' },
        ],
      },
    });
    vi.mocked(devisService.updateStatut).mockResolvedValue({ statut: 'accepte' });
    const user = userEvent.setup({ delay: null });
    renderPage();

    await user.click((await screen.findAllByRole('button', { name: 'Confirmer le devis DEV-2026-00031' }))[0]);
    expect(confirmMock).not.toHaveBeenCalled();
    const fenetre = await screen.findByRole('dialog', { name: 'Prolonger le devis DEV-2026-00031' });
    const prix = await within(fenetre).findByRole('list', { name: 'Prix du catalogue changés depuis le devis' });
    expect(textOf(prix)).toBe('Câble HDMI 2 mdevis 3 500 FCFA · catalogue 4 000 FCFA');
    expect(devisService.getById).toHaveBeenCalledWith(31);

    await user.click(within(fenetre).getByRole('button', { name: 'Prolonger et confirmer' }));
    await waitFor(() =>
      expect(devisService.updateStatut).toHaveBeenCalledWith(31, 'accepte', { prolongerJusquAu: localDateParam(-30) })
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Devis DEV-2026-00031 confirmé', {
        action: { label: 'Livrer', onClick: expect.any(Function) },
      })
    );
    // La liste est relue (le devis n'est plus expiré).
    await waitFor(() => expect(vi.mocked(devisService.getAll).mock.calls.length).toBeGreaterThan(1));
  });

  it('suppression groupée : un refus du serveur est dit avec sa raison', async () => {
    auth.user = { id: 1, role: 'admin' };
    const refuse = { ...expire, id: 32, numero_devis: 'DEV-2026-00032', statut: 'refuse', expire: false };
    vi.mocked(devisService.getAll).mockResolvedValue({ data: [refuse], pagination: { total: 1, totalPages: 1 } });
    vi.mocked(devisService.delete).mockRejectedValue({
      response: {
        status: 409,
        data: {
          success: false,
          code: 'DEVIS_AVEC_BL',
          error: 'Le devis DEV-2026-00032 a été livré (BL-2026-00040) : il ne se supprime pas.',
        },
      },
    });
    confirmMock.mockResolvedValue(true);
    const user = userEvent.setup({ delay: null });
    renderPage();

    await user.click((await screen.findAllByRole('checkbox', { name: 'Sélectionner le devis DEV-2026-00032' }))[0]);
    await user.click(screen.getByRole('button', { name: /Supprimer la sélection/ }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Le devis DEV-2026-00032 a été livré (BL-2026-00040) : il ne se supprime pas.')
    );
  });
});
