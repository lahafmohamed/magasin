import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import BonLivraisonDetail from '../BonLivraisonDetail';

const auth = vi.hoisted(() => ({ user: { id: 2, role: 'manager' } as { id: number; role: string } }));

vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ user: auth.user }),
  useOptionalAuth: () => ({ user: auth.user }),
}));

const confirmSpy = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => confirmSpy,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/services/api', () => ({
  bonLivraisonService: { getById: vi.fn(), updateStatut: vi.fn(), convertToFacture: vi.fn(), downloadPdf: vi.fn() },
  companySettingsService: { get: vi.fn() },
}));

import { bonLivraisonService } from '@/services/api';
import { toast } from 'sonner';
import { reinitialiserReseauPourTests } from '@/hooks/useNetworkStatus';
import { APRES_COUPURE } from '@/utils/apresCoupure';

const bon = (overrides: Record<string, unknown> = {}) => ({
  id: 6,
  numero_bl: 'BL-2026-00006',
  statut: 'valide',
  tiers_id: 15,
  client_nom: 'BAMBA',
  client_prenom: 'Souleymane',
  date_bl: '2026-10-23',
  date_livraison_prevue: '2026-10-25',
  location_nom: 'Hitek Plateau',
  total: '28000',
  notes: null,
  lignes: [
    {
      id: 1,
      produit_id: 3,
      produit_nom: 'Sac à dos laptop 15,6″',
      produit_reference: 'INF-SAC-001',
      quantite: 1,
      quantite_livree: 0,
      prix_unitaire: '28000',
      total_ligne: '28000',
    },
  ],
  ...overrides,
});

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/bons-livraison/6']}>
      <Routes>
        <Route path="/bons-livraison/:id" element={<BonLivraisonDetail />} />
      </Routes>
    </MemoryRouter>
  );

/** Texte d'un nœud, espaces insécables normalisés. */
const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/[\u00A0\u202F]/g, ' ').trim();

describe('BonLivraisonDetail — ligne d’en-tête (T2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(bon());
  });

  it('puts the planned delivery and the location on the header line and drops the « Informations » card', async () => {
    renderPage();

    const prevue = await screen.findByText('livraison prévue le 25 oct. 2026');
    const line = prevue.closest('p');
    expect(textOf(line)).toBe(
      'BAMBA Souleymane · 23 oct. 2026 · livraison prévue le 25 oct. 2026 · Emplacement : Hitek Plateau'
    );
    expect(within(line as HTMLElement).getByRole('link', { name: 'BAMBA Souleymane' })).toHaveAttribute(
      'href',
      '/tiers/15'
    );
    expect(screen.queryByRole('heading', { name: 'Informations' })).not.toBeInTheDocument();
    expect(screen.queryByText('Date du bon')).not.toBeInTheDocument();
  });

  it('keeps client and date only when no delivery date or location is set', async () => {
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(bon({ date_livraison_prevue: null, location_nom: null }));
    renderPage();
    const client = await screen.findByRole('link', { name: 'BAMBA Souleymane' });
    expect(textOf(client.closest('p'))).toBe('BAMBA Souleymane · 23 oct. 2026');
  });
});

describe('BonLivraisonDetail — lot 03-A : ce qui est livré, remises du devis comprises', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
  });

  it('une ligne livrée à 0 ne compte pas dans les unités qui sortent du stock', async () => {
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(
      bon({
        total: '14000',
        lignes: [
          { id: 1, produit_id: 3, produit_nom: 'Écran Dell 24', quantite: 4, quantite_livree: 4, prix_unitaire: '3500', total_ligne: '14000' },
          { id: 2, produit_id: 4, produit_nom: 'Clavier K120', quantite: 5, quantite_livree: 0, prix_unitaire: '3500', total_ligne: '0' },
        ],
      })
    );
    confirmSpy.mockResolvedValue(false);
    renderPage();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: 'Marquer comme livré' }));
    // Avant : « 9 unités sortiront » (le 0 comptait pour 5).
    expect(confirmSpy).toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.stringMatching(/^4 unités sortiront du stock de Hitek Plateau/) })
    );
  });

  it('montre la remise reprise du devis et le net de chaque ligne', async () => {
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(
      bon({
        total: '132525',
        lignes: [
          {
            id: 1,
            produit_id: 3,
            produit_nom: 'Riz parfumé 25 kg',
            quantite: 10,
            quantite_livree: 10,
            prix_unitaire: '15500',
            remise_pct: '10',
            remise_montant: '6975',
            total_ligne: '132525',
          },
        ],
      })
    );
    renderPage();
    const table = await screen.findByRole('table', { name: /Produits du bon de livraison/ });
    expect(within(table).getByRole('columnheader', { name: 'Net' })).toBeInTheDocument();
    const ligne = within(table).getByText('Riz parfumé 25 kg').closest('tr');
    expect(textOf(ligne)).toContain('−22 475 FCFA10 %');
    expect(textOf(ligne)).toContain('132 525 FCFA');
  });
});

describe('BonLivraisonDetail — annuler le bon (lot 1 ventes)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    reinitialiserReseauPourTests(true);
    APRES_COUPURE.delaiMs = 0;
    APRES_COUPURE.attenteReseauMs = 50;
    vi.mocked(bonLivraisonService.updateStatut).mockResolvedValue(undefined);
  });

  afterEach(() => {
    // La page est encore montée : le retour du réseau la fait se redessiner.
    act(() => reinitialiserReseauPourTests(true));
  });

  const livre = (overrides: Record<string, unknown> = {}) =>
    bon({
      statut: 'livre',
      lignes: [
        {
          id: 1,
          produit_id: 3,
          produit_nom: 'Sac à dos laptop 15,6″',
          quantite: 2,
          quantite_livree: 2,
          prix_unitaire: '14000',
          total_ligne: '28000',
        },
      ],
      ...overrides,
    });

  /** Ouvre « Plus d’actions » et renvoie l'entrée « Annuler le bon », ou null. */
  async function cancelMenuItem(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Plus d’actions' }));
    await screen.findByRole('menuitem', { name: 'Télécharger le PDF' });
    return screen.queryByRole('menuitem', { name: 'Annuler le bon' });
  }

  it('bon livré : la confirmation dit ce qui revient en stock, puis annule et relit le bon', async () => {
    vi.mocked(bonLivraisonService.getById)
      .mockResolvedValueOnce(livre())
      .mockResolvedValue(livre({ statut: 'annule' }));
    confirmSpy.mockResolvedValue(true);
    renderPage();
    const user = userEvent.setup({ delay: null });

    await user.click((await cancelMenuItem(user))!);

    expect(confirmSpy).toHaveBeenCalledWith({
      title: 'Annuler le bon de livraison BL-2026-00006 ?',
      description:
        '2 unités reviennent dans le stock de Hitek Plateau. L’annulation est définitive : le bon ne pourra plus être livré ni facturé.',
      confirmLabel: 'Annuler le bon',
      cancelLabel: 'Garder le bon',
      destructive: true,
    });
    await waitFor(() => expect(bonLivraisonService.updateStatut).toHaveBeenCalledWith(6, 'annule'));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Bon de livraison BL-2026-00006 annulé : 2 unités remises en stock')
    );
    // Le bon est relu : annulé, il ne propose plus ni facture ni annulation.
    await waitFor(() => expect(bonLivraisonService.getById).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Créer la facture' })).not.toBeInTheDocument());
    expect(await cancelMenuItem(user)).toBeNull();
  });

  it('bon à livrer issu d’un devis : le stock ne bouge pas, le devis retrouve ses quantités', async () => {
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(bon({ devis_id: 3, devis_numero: 'DEV-2026-00003' }));
    confirmSpy.mockResolvedValue(true);
    renderPage();
    const user = userEvent.setup({ delay: null });

    await user.click((await cancelMenuItem(user))!);

    expect(confirmSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        description:
          'La marchandise n’est pas sortie : le stock ne bouge pas. Le devis DEV-2026-00003 retrouve ces quantités à livrer. L’annulation est définitive : le bon ne pourra plus être livré ni facturé.',
      })
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Bon de livraison BL-2026-00006 annulé'));
  });

  it('garder le bon : rien ne part', async () => {
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(livre());
    confirmSpy.mockResolvedValue(false);
    renderPage();
    const user = userEvent.setup({ delay: null });
    await user.click((await cancelMenuItem(user))!);
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    expect(bonLivraisonService.updateStatut).not.toHaveBeenCalled();
  });

  it('refus du serveur (409) : sa phrase s’affiche, jamais un succès', async () => {
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(livre());
    confirmSpy.mockResolvedValue(true);
    vi.mocked(bonLivraisonService.updateStatut).mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 409,
        data: { success: false, error: 'Impossible de modifier le statut d’un bon de livraison facturé ou annulé.' },
      },
    });
    renderPage();
    const user = userEvent.setup({ delay: null });
    await user.click((await cancelMenuItem(user))!);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Impossible de modifier le statut d’un bon de livraison facturé ou annulé.')
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('pas proposé pour un bon facturé ni pour un bon annulé', async () => {
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(livre({ statut: 'facture', facture_id: 40 }));
    const vue = renderPage();
    expect(await cancelMenuItem(userEvent.setup({ delay: null }))).toBeNull();
    vue.unmount();

    vi.mocked(bonLivraisonService.getById).mockResolvedValue(livre({ statut: 'annule' }));
    renderPage();
    expect(await cancelMenuItem(userEvent.setup({ delay: null }))).toBeNull();
  });

  it('hors ligne : l’entrée est grisée et rien ne part', async () => {
    vi.mocked(bonLivraisonService.getById).mockResolvedValue(livre());
    confirmSpy.mockResolvedValue(true);
    reinitialiserReseauPourTests(false);
    renderPage();
    const item = await cancelMenuItem(userEvent.setup({ delay: null }));
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(bonLivraisonService.updateStatut).not.toHaveBeenCalled();
  });

  it('coupure pendant l’annulation : le bon est relu, annulé → succès sans second envoi', async () => {
    vi.mocked(bonLivraisonService.getById)
      .mockResolvedValueOnce(livre())
      .mockResolvedValue(livre({ statut: 'annule' }));
    confirmSpy.mockResolvedValue(true);
    vi.mocked(bonLivraisonService.updateStatut).mockRejectedValue({ code: 'ERR_NETWORK', message: 'Network Error' });
    renderPage();
    const user = userEvent.setup({ delay: null });
    await user.click((await cancelMenuItem(user))!);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Bon de livraison BL-2026-00006 bien annulé malgré la coupure')
    );
    expect(bonLivraisonService.updateStatut).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
