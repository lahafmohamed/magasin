import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import DevisDetail from '../DevisDetail';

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
  devisService: { getById: vi.fn(), updateStatut: vi.fn(), delete: vi.fn(), downloadPdf: vi.fn() },
  companySettingsService: { get: vi.fn() },
}));

import { devisService } from '@/services/api';
import { toast } from 'sonner';
import { localDateParam } from '@/utils/revenueSeries';
import { reinitialiserReseauPourTests } from '@/hooks/useNetworkStatus';

const devis = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  numero_devis: 'DEV-2026-00007',
  statut: 'envoye',
  tiers_id: 12,
  client_nom: 'GBAGBO',
  client_prenom: 'Christelle',
  date_devis: '2026-10-18',
  date_validite: '2026-11-17',
  location_nom: 'Hitek Plateau',
  total: '56000',
  notes: null,
  lignes: [
    {
      id: 1,
      produit_id: 3,
      produit_nom: 'Sac à dos laptop 15,6″',
      produit_reference: 'INF-SAC-001',
      quantite: 2,
      prix_unitaire: '28000',
      total_ligne: '56000',
    },
  ],
  ...overrides,
});

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/devis/7']}>
      <Routes>
        <Route path="/devis/:id" element={<DevisDetail />} />
      </Routes>
    </MemoryRouter>
  );

/** Texte d'un nœud, espaces insécables normalisés. */
const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/[\u00A0\u202F]/g, ' ').trim();

describe('DevisDetail — ligne d’en-tête (T2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    vi.mocked(devisService.getById).mockResolvedValue(devis());
  });

  it('puts the validity and the location on the header line, the client as a link, and drops the « Informations » card', async () => {
    renderPage();

    const validite = await screen.findByText('valable jusqu’au 17 nov. 2026');
    const line = validite.closest('p');
    // L'emplacement s'affiche sans libellé ; les lecteurs d'écran l'entendent nommé.
    expect(textOf(line)).toBe(
      'GBAGBO Christelle · 18 oct. 2026 · valable jusqu’au 17 nov. 2026 · Emplacement : Hitek Plateau'
    );
    expect(within(line as HTMLElement).getByRole('link', { name: 'GBAGBO Christelle' })).toHaveAttribute(
      'href',
      '/tiers/12'
    );
    // La carte répétait le client et la date de l'en-tête : chaque fait n'est plus dit qu'une fois.
    expect(screen.queryByRole('heading', { name: 'Informations' })).not.toBeInTheDocument();
    expect(screen.queryByText('Date du devis')).not.toBeInTheDocument();
  });

  it('leaves out the validity and the location when the quote has none', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis({ date_validite: null, location_nom: null }));
    renderPage();
    const client = await screen.findByRole('link', { name: 'GBAGBO Christelle' });
    expect(textOf(client.closest('p'))).toBe('GBAGBO Christelle · 18 oct. 2026');
  });

  it('names the client without a link for a role that cannot open the contact page', async () => {
    auth.user = { id: 5, role: 'caissier' };
    renderPage();
    const validite = await screen.findByText('valable jusqu’au 17 nov. 2026');
    expect(textOf(validite.closest('p'))).toMatch(/^GBAGBO Christelle · 18 oct\. 2026/);
    expect(screen.queryByRole('link', { name: 'GBAGBO Christelle' })).not.toBeInTheDocument();
  });
});

describe('DevisDetail — lot 03-A (01-D, étape 1) : le total est celui du devis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
  });

  it('−10 % sur la ligne puis −5 % sur le total : 132 525 affichés, comme le bon et la facture (avant : 139 500)', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(
      devis({
        statut: 'accepte',
        sous_total: '139500',
        remise_globale: '6975',
        total: '132525',
        lignes: [
          {
            id: 1,
            produit_id: 3,
            produit_nom: 'Riz parfumé 25 kg',
            produit_reference: 'ALI-RIZ-025',
            quantite: 10,
            prix_unitaire: '15500',
            remise_pct: '10',
            remise_montant: '0',
            total_ligne: '139500',
          },
        ],
      })
    );
    renderPage();

    const totaux = await screen.findByLabelText('Total du devis');
    expect(textOf(totaux)).toBe(
      'Sous-total155 000 FCFARemises−15 500 FCFARemise sur le total−6 975 FCFATotal132 525 FCFA'
    );
    const table = screen.getByRole('table', { name: /Produits du devis/ });
    expect(within(table).getByRole('columnheader', { name: 'Remise' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Net' })).toBeInTheDocument();
    const ligne = within(table).getByText('Riz parfumé 25 kg').closest('tr');
    expect(textOf(ligne)).toContain('−15 500 FCFA10 %');
    expect(textOf(ligne)).toContain('139 500 FCFA');
  });

  it('un devis sans remise garde le seul total', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis());
    renderPage();
    const totaux = await screen.findByLabelText('Total du devis');
    expect(textOf(totaux)).toBe('Total56 000 FCFA');
    expect(screen.queryByRole('columnheader', { name: 'Remise' })).toBeNull();
  });
});

describe('DevisDetail — lot 02-A : un devis confirmé se livre en une ou plusieurs fois', () => {
  const riz = {
    id: 1,
    produit_id: 3,
    produit_nom: 'Riz parfumé 25 kg',
    produit_reference: 'ALI-RIZ-025',
    quantite: 10,
    prix_unitaire: '15500',
    total_ligne: '155000',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
  });

  it('livré en partie : « Livrer » ouvre le bon sur ce devis, colonnes Livré et Reste', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(
      devis({
        statut: 'accepte',
        total: '155000',
        lignes: [{ ...riz, deja_livre: 8, livre: 6, reste: 2 }],
        livraison: { etat: 'partielle', quantite: 10, sur_bons: 8, livre: 6, reste: 2 },
      })
    );
    renderPage();

    const livrer = await screen.findByRole('link', { name: 'Livrer' });
    expect(livrer).toHaveAttribute('href', '/bons-livraison/nouveau?devis=7');
    expect(screen.getByText('Livré partiellement')).toBeInTheDocument();
    const table = screen.getByRole('table', { name: /Produits du devis/ });
    expect(within(table).getByRole('columnheader', { name: 'Livré' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Reste' })).toBeInTheDocument();
    const ligne = within(table).getByText('Riz parfumé 25 kg').closest('tr');
    // 6 sortis, 2 sur un bon pas encore livré, 2 à livrer.
    expect(textOf(ligne)).toContain('6+ 2 sur un bon à livrer2');
  });

  it('tout livré : plus de « Livrer »', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(
      devis({
        statut: 'accepte',
        total: '155000',
        lignes: [{ ...riz, deja_livre: 10, livre: 10, reste: 0 }],
        livraison: { etat: 'complete', quantite: 10, sur_bons: 10, livre: 10, reste: 0 },
      })
    );
    renderPage();
    await screen.findByRole('table', { name: /Produits du devis/ });
    expect(screen.queryByRole('link', { name: 'Livrer' })).toBeNull();
  });

  it('un ancien bon a livré plus que le devis : l’excédent est dit, pas un reste négatif', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(
      devis({
        statut: 'accepte',
        total: '31000',
        lignes: [{ ...riz, quantite: 2, total_ligne: '31000', deja_livre: 5, livre: 5, reste: -3 }],
        livraison: { etat: 'complete', quantite: 2, sur_bons: 5, livre: 5, reste: 0 },
      })
    );
    renderPage();
    const table = await screen.findByRole('table', { name: /Produits du devis/ });
    expect(within(table).getByText('3 livrés en trop')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Livrer' })).toBeNull();
  });

  it('confirmer ne crée plus de bon : le message mène à « Livrer »', async () => {
    vi.mocked(devisService.getById)
      .mockResolvedValueOnce(devis())
      .mockResolvedValue(
        devis({ statut: 'accepte', lignes: [{ ...riz, deja_livre: 0, livre: 0, reste: 10 }], livraison: { etat: 'aucune', quantite: 10, sur_bons: 0, livre: 0, reste: 10 } })
      );
    vi.mocked(devisService.updateStatut).mockResolvedValue({ statut: 'accepte' });
    confirmMock.mockResolvedValue(true);
    const user = userEvent.setup({ delay: null });
    renderPage();

    await user.click((await screen.findAllByRole('button', { name: 'Confirmer le devis' }))[0]);
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Confirmer le devis DEV-2026-00007 ?',
        description: expect.stringContaining('par « Livrer », en une ou plusieurs fois'),
        confirmLabel: 'Confirmer le devis',
      })
    );
    await waitFor(() => expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'accepte'));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Devis DEV-2026-00007 confirmé', {
        action: { label: 'Livrer', onClick: expect.any(Function) },
      })
    );
    // Après confirmation, la fiche propose de livrer.
    expect(await screen.findByRole('link', { name: 'Livrer' })).toHaveAttribute('href', '/bons-livraison/nouveau?devis=7');
  });
});

describe('DevisDetail — lot 01-A : un devis expiré se confirme en le prolongeant', () => {
  const sac = {
    id: 1,
    produit_id: 3,
    produit_nom: 'Sac à dos laptop 15,6″',
    produit_reference: 'INF-SAC-001',
    quantite: 2,
    prix_unitaire: '28000',
    prix_catalogue: '30000',
    total_ligne: '56000',
  };
  const souris = {
    id: 2,
    produit_id: 4,
    produit_nom: 'Souris sans fil',
    quantite: 1,
    prix_unitaire: '6000',
    prix_catalogue: '6000',
    total_ligne: '6000',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
  });

  it('« Expiré » sur la fiche ; « Confirmer » ouvre « Prolonger » avec le seul prix changé, puis confirme avec la nouvelle date', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(
      devis({ expire: true, date_devis: '2025-12-01', date_validite: '2026-01-01', total: '62000', lignes: [sac, souris] })
    );
    vi.mocked(devisService.updateStatut).mockResolvedValue({ statut: 'accepte' });
    const user = userEvent.setup({ delay: null });
    renderPage();

    expect(await screen.findByText('Expiré')).toBeInTheDocument();
    await user.click((await screen.findAllByRole('button', { name: 'Confirmer le devis' }))[0]);
    expect(confirmMock).not.toHaveBeenCalled();

    const fenetre = await screen.findByRole('dialog', { name: 'Prolonger le devis DEV-2026-00007' });
    expect(textOf(fenetre)).toContain('Il était valable jusqu’au 1 janv. 2026 : choisissez une nouvelle date pour le confirmer');
    const prix = within(fenetre).getByRole('list', { name: 'Prix du catalogue changés depuis le devis' });
    expect(within(prix).getAllByRole('listitem')).toHaveLength(1);
    expect(textOf(prix)).toBe('Sac à dos laptop 15,6″devis 28 000 FCFA · catalogue 30 000 FCFA');
    expect(textOf(fenetre)).toContain('Le devis garde ses prix. Pour prendre ceux du catalogue, modifiez le devis avant de le confirmer.');
    expect(within(fenetre).getByRole('link', { name: 'modifiez le devis' })).toHaveAttribute('href', '/devis/7/edit');

    await user.click(within(fenetre).getByRole('button', { name: 'Prolonger et confirmer' }));
    await waitFor(() =>
      expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'accepte', { prolongerJusquAu: localDateParam(-30) })
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Devis DEV-2026-00007 confirmé', {
        action: { label: 'Livrer', onClick: expect.any(Function) },
      })
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Prolonger le devis/ })).toBeNull());
  });

  it('une date refusée par le serveur reste dans la fenêtre, sous le champ', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis({ expire: true, date_validite: '2026-01-01', lignes: [souris] }));
    vi.mocked(devisService.updateStatut).mockRejectedValue({
      response: {
        status: 400,
        data: { success: false, code: 'PROLONGATION_INVALIDE', error: 'La nouvelle validité doit être aujourd’hui ou plus tard.' },
      },
    });
    const user = userEvent.setup({ delay: null });
    renderPage();

    await user.click((await screen.findAllByRole('button', { name: 'Confirmer le devis' }))[0]);
    const fenetre = await screen.findByRole('dialog', { name: 'Prolonger le devis DEV-2026-00007' });
    expect(textOf(fenetre)).toContain('Les prix du catalogue n’ont pas changé depuis le devis');
    await user.click(within(fenetre).getByRole('button', { name: 'Prolonger et confirmer' }));
    expect(await within(fenetre).findByText('La nouvelle validité doit être aujourd’hui ou plus tard.')).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('un bon de ce devis serait refusé pour le crédit : la confirmation passe et le message le dit, sans « Livrer »', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis());
    const avertissement =
      'Un bon de livraison de ce devis serait refusé aujourd’hui. Pas de crédit accordé à GBAGBO Christelle ; le gérant peut en ouvrir un.';
    vi.mocked(devisService.updateStatut).mockResolvedValue({ statut: 'accepte', avertissement });
    confirmMock.mockResolvedValue(true);
    const user = userEvent.setup({ delay: null });
    renderPage();

    await user.click((await screen.findAllByRole('button', { name: 'Confirmer le devis' }))[0]);
    await waitFor(() => expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'accepte'));
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith('Devis DEV-2026-00007 confirmé', { description: avertissement, duration: 12000 })
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('expiré depuis l’ouverture de la fiche : le refus 409 ouvre « Prolonger » avec les prix qu’il porte', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis({ lignes: [sac] }));
    vi.mocked(devisService.updateStatut).mockRejectedValue({
      response: {
        status: 409,
        data: {
          success: false,
          code: 'DEVIS_EXPIRE',
          error: 'Le devis DEV-2026-00007 était valable jusqu’au 17/11/2026 : prolongez-le pour le confirmer.',
          date_validite: '2026-11-17',
          prix_changes: [{ ligne_id: 1, produit_id: 3, produit_nom: 'Sac à dos laptop 15,6″', prix_devis: 28000, prix_catalogue: 31000 }],
        },
      },
    });
    confirmMock.mockResolvedValue(true);
    const user = userEvent.setup({ delay: null });
    renderPage();

    await user.click((await screen.findAllByRole('button', { name: 'Confirmer le devis' }))[0]);
    const fenetre = await screen.findByRole('dialog', { name: 'Prolonger le devis DEV-2026-00007' });
    const prix = within(fenetre).getByRole('list', { name: 'Prix du catalogue changés depuis le devis' });
    expect(textOf(prix)).toBe('Sac à dos laptop 15,6″devis 28 000 FCFA · catalogue 31 000 FCFA');
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe('DevisDetail — lot 2 : toutes les transitions du devis, refus du serveur, hors ligne', () => {
  const riz = {
    id: 1,
    produit_id: 3,
    produit_nom: 'Riz parfumé 25 kg',
    quantite: 10,
    prix_unitaire: '15500',
    total_ligne: '155000',
  };
  const confirmeAvec = (livraison: Record<string, number | string>, lignes = [riz]) =>
    devis({ statut: 'accepte', total: '155000', lignes, livraison: { quantite: 10, ...livraison } });

  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    reinitialiserReseauPourTests(true);
    vi.mocked(devisService.updateStatut).mockImplementation(async (_id, statut) => ({ statut }));
  });

  afterEach(() => {
    // La page est encore montée : le retour du réseau la fait se redessiner.
    act(() => reinitialiserReseauPourTests(true));
  });

  /** Ouvre « Plus d’actions » et renvoie les libellés de ses entrées. */
  async function ouvrirMenu(user: ReturnType<typeof userEvent.setup>): Promise<string[]> {
    await user.click(await screen.findByRole('button', { name: 'Plus d’actions' }));
    await screen.findByRole('menuitem', { name: 'Télécharger le PDF' });
    return screen.getAllByRole('menuitem').map((item) => textOf(item));
  }

  it('brouillon : « Marquer comme envoyé », sans confirmation', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis({ statut: 'brouillon' }));
    const user = userEvent.setup({ delay: null });
    renderPage();

    const entrees = await ouvrirMenu(user);
    expect(entrees).toContain('Marquer comme envoyé');
    expect(entrees).not.toContain('Remettre en brouillon');
    await user.click(screen.getByRole('menuitem', { name: 'Marquer comme envoyé' }));
    await waitFor(() => expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'envoye'));
    expect(confirmMock).not.toHaveBeenCalled();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Devis DEV-2026-00007 marqué comme envoyé'));
  });

  it('brouillon expiré : pas de « Marquer comme envoyé » (il se prolonge d’abord)', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis({ statut: 'brouillon', expire: true }));
    renderPage();
    const entrees = await ouvrirMenu(userEvent.setup({ delay: null }));
    expect(entrees).not.toContain('Marquer comme envoyé');
  });

  it('envoyé : « Remettre en brouillon », sans confirmation', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis({ statut: 'envoye' }));
    const user = userEvent.setup({ delay: null });
    renderPage();
    await ouvrirMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Remettre en brouillon' }));
    await waitFor(() => expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'brouillon'));
    expect(confirmMock).not.toHaveBeenCalled();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Devis DEV-2026-00007 remis en brouillon'));
  });

  it('confirmé sans bon : remettre en brouillon, refuser ou annuler, chacun après confirmation', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(
      confirmeAvec({ etat: 'aucune', sur_bons: 0, livre: 0, reste: 10 }, [{ ...riz, deja_livre: 0, livre: 0, reste: 10 } as typeof riz])
    );
    confirmMock.mockResolvedValue(true);
    const user = userEvent.setup({ delay: null });
    renderPage();

    const entrees = await ouvrirMenu(user);
    expect(entrees).toEqual(
      expect.arrayContaining(['Remettre en brouillon', 'Marquer comme refusé par le client', 'Annuler le devis'])
    );
    expect(entrees).not.toContain('Modifier le devis');

    await user.click(screen.getByRole('menuitem', { name: 'Remettre en brouillon' }));
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Remettre le devis DEV-2026-00007 en brouillon ?',
        confirmLabel: 'Remettre en brouillon',
      })
    );
    await waitFor(() => expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'brouillon'));

    await ouvrirMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Annuler le devis' }));
    expect(confirmMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Annuler le devis DEV-2026-00007 ?',
        description: expect.stringContaining('Aucun stock n’est concerné.'),
        confirmLabel: 'Annuler le devis',
        destructive: true,
      })
    );
    await waitFor(() => expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'annule'));
  });

  it('confirmé avec un bon à livrer : pas de retour en brouillon ; l’annulation dit que ses bons suivent', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(confirmeAvec({ etat: 'a_livrer', sur_bons: 4, livre: 0, reste: 6 }));
    confirmMock.mockResolvedValue(true);
    const user = userEvent.setup({ delay: null });
    renderPage();

    const entrees = await ouvrirMenu(user);
    expect(entrees).not.toContain('Remettre en brouillon');
    await user.click(screen.getByRole('menuitem', { name: 'Marquer comme refusé par le client' }));
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining('Ses bons de livraison à livrer seront annulés avec lui'),
        confirmLabel: 'Marquer comme refusé',
      })
    );
    await waitFor(() => expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'refuse'));
  });

  it('confirmé et déjà livré en partie : pas de retour en brouillon ; l’annulation est refusée par le serveur, qui dit quoi faire', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(confirmeAvec({ etat: 'partielle', sur_bons: 6, livre: 6, reste: 4 }));
    const refus =
      'Impossible d’annuler ce devis : son bon de livraison BL-2026-00031 est déjà livré. Si la marchandise revient, annulez d’abord ce bon de livraison : ses articles seront remis en stock.';
    vi.mocked(devisService.updateStatut).mockRejectedValue({
      response: { status: 409, data: { success: false, code: 'DEVIS_BL_LIVRE', error: refus } },
    });
    confirmMock.mockResolvedValue(true);
    const user = userEvent.setup({ delay: null });
    renderPage();

    const entrees = await ouvrirMenu(user);
    expect(entrees).not.toContain('Remettre en brouillon');
    expect(entrees).toEqual(expect.arrayContaining(['Marquer comme refusé par le client', 'Annuler le devis']));

    const lecturesAvant = vi.mocked(devisService.getById).mock.calls.length;
    await user.click(screen.getByRole('menuitem', { name: 'Annuler le devis' }));
    // La confirmation n'annonce rien sur le stock : la marchandise est sortie.
    const demande = confirmMock.mock.calls[0][0] as { description: string };
    expect(demande.description).toBe('Le devis passera au statut Annulé et ne pourra plus être confirmé ni modifié.');
    await waitFor(() => expect(devisService.updateStatut).toHaveBeenCalledWith(7, 'annule'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(refus));
    await waitFor(() => expect(vi.mocked(devisService.getById).mock.calls.length).toBeGreaterThan(lecturesAvant));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('le bon a été livré entre-temps : le refus 409 du serveur s’affiche tel quel et la fiche est relue', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(confirmeAvec({ etat: 'a_livrer', sur_bons: 4, livre: 0, reste: 6 }));
    const refus =
      'Impossible d’annuler ce devis : son bon de livraison BL-2026-00031 est déjà livré. Si la marchandise revient, annulez d’abord ce bon de livraison : ses articles seront remis en stock.';
    vi.mocked(devisService.updateStatut).mockRejectedValue({
      response: { status: 409, data: { success: false, code: 'DEVIS_BL_LIVRE', error: refus } },
    });
    confirmMock.mockResolvedValue(true);
    const user = userEvent.setup({ delay: null });
    renderPage();

    await ouvrirMenu(user);
    const lecturesAvant = vi.mocked(devisService.getById).mock.calls.length;
    await user.click(screen.getByRole('menuitem', { name: 'Annuler le devis' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(refus));
    await waitFor(() => expect(vi.mocked(devisService.getById).mock.calls.length).toBeGreaterThan(lecturesAvant));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('hors ligne : gestes grisés, raison écrite, rien ne part', async () => {
    vi.mocked(devisService.getById).mockResolvedValue(devis({ statut: 'brouillon' }));
    reinitialiserReseauPourTests(false);
    const user = userEvent.setup({ delay: null });
    renderPage();

    expect(await screen.findByText('Hors ligne : rien ne peut être enregistré avant le retour du réseau.')).toBeInTheDocument();
    for (const bouton of screen.getAllByRole('button', { name: 'Confirmer le devis' })) expect(bouton).toBeDisabled();
    await ouvrirMenu(user);
    for (const nom of ['Marquer comme envoyé', 'Marquer comme refusé par le client', 'Annuler le devis']) {
      expect(screen.getByRole('menuitem', { name: nom })).toHaveAttribute('aria-disabled', 'true');
    }
    expect(devisService.updateStatut).not.toHaveBeenCalled();
  });
});
