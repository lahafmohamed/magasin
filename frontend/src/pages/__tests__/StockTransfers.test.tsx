import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import StockTransfers from '../StockTransfers';
import { stockTransferService } from '../../services/api';

vi.mock('../../services/api', () => ({
  stockTransferService: {
    getAll: vi.fn(),
    getById: vi.fn(),
    create: vi.fn(),
    complete: vi.fn(),
    expedier: vi.fn(),
    recevoir: vi.fn(),
    cancel: vi.fn(),
  },
  stockLocationService: {
    getAll: vi.fn().mockResolvedValue([]),
    getProductsWithStock: vi.fn().mockResolvedValue([]),
  },
}));

const auth: { user: { id: number; role: string } } = { user: { id: 7, role: 'depot_staff' } };
vi.mock('../../lib/AuthContext', () => ({
  useAuth: () => auth,
  useOptionalAuth: () => auth,
}));

const confirmMock = vi.fn().mockResolvedValue(true);
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirmMock }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const row = (id: number, statut: string, extra: Record<string, unknown> = {}) => ({
  id,
  numero_transfer: `TRF-2026-0000${id}`,
  location_source_id: 1,
  location_destination_id: 2,
  source_nom: 'Dépôt Vridi',
  destination_nom: 'Hitek Plateau',
  date_transfer: '2026-10-23',
  statut,
  notes: null,
  created_at: '2026-10-23T10:00:00Z',
  ...extra,
});

const rows = [row(4, 'en_preparation'), row(3, 'livre'), row(5, 'annule')];

function page(rowsToReturn = rows, total = rowsToReturn.length) {
  return { data: rowsToReturn, pagination: { page: 1, limit: 20, total, totalPages: 1 } };
}

function renderPage(url = '/stock-transfers') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <StockTransfers />
    </MemoryRouter>
  );
}

describe('Transferts de stock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 7, role: 'depot_staff' };
    confirmMock.mockResolvedValue(true);
    // Décomptes serveur (pagination `total` d'une page d'une ligne) : 6 en tout.
    const totals: Record<string, number> = { all: 6, en_preparation: 1, livre: 4, annule: 1 };
    vi.mocked(stockTransferService.getAll).mockImplementation(async (_search, statut, _page, limit) =>
      limit === 1 ? page([], totals[statut ?? 'all'] ?? 0) : page()
    );
  });

  it('shows the database statuses in words, never as raw codes (VB-TRF-00)', async () => {
    renderPage();
    await waitFor(() => expect(screen.getAllByText('TRF-2026-00004').length).toBeGreaterThan(0));
    expect(screen.getAllByText('En préparation').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Reçu').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Annulé').length).toBeGreaterThan(0);
    expect(screen.queryByText('en_preparation')).toBeNull();
    expect(screen.queryByText('livre')).toBeNull();
  });

  it('lot 13-E : le dépôt expédie un transfert en préparation, rien d’autre', async () => {
    renderPage();
    await waitFor(() => expect(screen.getAllByText('TRF-2026-00004').length).toBeGreaterThan(0));
    expect(screen.getAllByRole('button', { name: 'Expédier le transfert TRF-2026-00004' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Expédier le transfert TRF-2026-00003' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Expédier le transfert TRF-2026-00005' })).toBeNull();
    // « Expédier et réceptionner » d'un geste n'est pas au dépôt.
    expect(screen.queryByRole('button', { name: /Exécuter/ })).toBeNull();
  });

  it('expédie après une confirmation qui dit quand le stock bouge', async () => {
    vi.mocked(stockTransferService.expedier).mockResolvedValue(undefined);
    renderPage();
    const [button] = await screen.findAllByRole('button', { name: 'Expédier le transfert TRF-2026-00004' });
    fireEvent.click(button);
    await waitFor(() => expect(stockTransferService.expedier).toHaveBeenCalledWith(4));
    expect(stockTransferService.complete).not.toHaveBeenCalled();
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        confirmLabel: 'Expédier le transfert',
        description: 'Les quantités quittent Dépôt Vridi maintenant ; elles entreront à Hitek Plateau à la réception.',
      })
    );
  });

  it('lot 13-E : la boutique réceptionne ce qui est arrivé, le manquant part en perte', async () => {
    auth.user = { id: 3, role: 'caissier' };
    const enRoute = row(6, 'en_cours', { expedie_le: '2026-10-23T11:00:00Z', peut_recevoir: true });
    const autre = row(8, 'en_cours', { expedie_le: '2026-10-23T11:00:00Z', peut_recevoir: false });
    vi.mocked(stockTransferService.getAll).mockImplementation(async (_s, _statut, _p, limit) =>
      limit === 1 ? page([], 0) : page([enRoute, autre])
    );
    vi.mocked(stockTransferService.getById).mockResolvedValue({
      ...enRoute,
      lignes: [{ id: 1, produit_id: 9, produit_nom: 'Carton riz', reference: 'RIZ-25', quantite_demandee: 20, quantite_transferee: 20 }],
    });
    vi.mocked(stockTransferService.recevoir).mockResolvedValue({ manquants: [{ produit_id: 9, produit_nom: 'Carton riz', quantite: 1 }] });
    renderPage();
    const [button] = await screen.findAllByRole('button', { name: 'Réceptionner le transfert TRF-2026-00006' });
    // Pas de bouton pour un transfert qu'un autre site réceptionne.
    expect(screen.queryByRole('button', { name: 'Réceptionner le transfert TRF-2026-00008' })).toBeNull();
    fireEvent.click(button);
    const champ = await screen.findByLabelText('Carton riz');
    expect(champ).toHaveValue(20);
    fireEvent.change(champ, { target: { value: '21' } });
    fireEvent.click(screen.getByRole('button', { name: 'Réceptionner le transfert' }));
    expect(await screen.findByText('Au plus 20 : on ne reçoit pas plus que l’expédié')).toBeInTheDocument();
    expect(stockTransferService.recevoir).not.toHaveBeenCalled();
    fireEvent.change(champ, { target: { value: '19' } });
    expect(screen.getByText('1 article manquant sera enregistré en perte')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Réceptionner le transfert' }));
    await waitFor(() => expect(stockTransferService.recevoir).toHaveBeenCalledWith(6, [{ produit_id: 9, quantite_recue: 19 }]));
  });

  it('en route, le dépôt peut faire revenir la marchandise au départ', async () => {
    vi.mocked(stockTransferService.getById).mockResolvedValue({
      ...row(6, 'en_cours', { expedie_le: '2026-10-23T11:00:00Z', expedie_par_nom: 'Salif', peut_recevoir: false }),
      lignes: [{ id: 1, produit_id: 9, produit_nom: 'Carton riz', reference: 'RIZ-25', quantite_demandee: 5, quantite_transferee: 5 }],
    });
    vi.mocked(stockTransferService.cancel).mockResolvedValue({ statut: 'retourne' });
    renderPage('/stock-transfers?transfert=6');
    expect(await screen.findByText('Carton riz')).toBeInTheDocument();
    expect(screen.getByText(/par Salif/)).toBeInTheDocument();
    expect(screen.getByText('En route vers Hitek Plateau : son équipe le réceptionne')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Faire revenir au départ' }));
    await waitFor(() => expect(stockTransferService.cancel).toHaveBeenCalledWith(6));
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Faire revenir au départ', destructive: true }));
  });

  it('builds the status filter from the database values and filters on the server', async () => {
    // Le filtre vit dans l'adresse : `?statut=` pilote la requête serveur.
    renderPage('/stock-transfers?statut=en_preparation');
    await waitFor(() =>
      expect(stockTransferService.getAll).toHaveBeenCalledWith(undefined, 'en_preparation', 1, 20)
    );
    const filters = screen.getByRole('group', { name: 'Filtrer par statut' });
    expect(within(filters).getByRole('button', { name: /^En préparation/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(filters).getByRole('button', { name: /^Reçu/ })).toBeInTheDocument();
    expect(within(filters).getByRole('button', { name: /^Annulé/ })).toBeInTheDocument();
    // Lot 13-E : « En route » est un état qui dure (expédié, pas encore reçu).
    expect(within(filters).getByRole('button', { name: /^En route/ })).toBeInTheDocument();
  });

  it('reads the counts from the server into the status chips, not from the visible page', async () => {
    renderPage();
    await waitFor(() => expect(stockTransferService.getAll).toHaveBeenCalledWith(undefined, 'en_preparation', 1, 1));
    expect(stockTransferService.getAll).toHaveBeenCalledWith(undefined, 'livre', 1, 1);
    expect(stockTransferService.getAll).toHaveBeenCalledWith(undefined, 'annule', 1, 1);
    expect(stockTransferService.getAll).toHaveBeenCalledWith(undefined, undefined, 1, 1);
    const filters = screen.getByRole('group', { name: 'Filtrer par statut' });
    const chip = (name: RegExp) => within(filters).getByRole('button', { name });
    // 6 au total quand la page n'affiche que 3 lignes.
    await waitFor(() => expect(chip(/^Tous/)).toHaveTextContent(/^Tous\s*6$/));
    expect(chip(/^En préparation/)).toHaveTextContent(/^En préparation\s*1$/);
    expect(chip(/^Reçu/)).toHaveTextContent(/^Reçu\s*4$/);
    expect(chip(/^Annulé/)).toHaveTextContent(/^Annulé\s*1$/);
    // Les deux tuiles d'un chiffre ne répètent plus les puces.
    expect(screen.queryByText('Livrés')).toBeNull();
    expect(screen.queryByText('À exécuter')).toBeNull();
  });

  it('shows an error with a retry instead of « 0 transferts » when the list fails (VB-TRF-01)', async () => {
    vi.mocked(stockTransferService.getAll).mockRejectedValue(new Error('réseau'));
    renderPage();
    expect((await screen.findAllByText('Impossible de charger la liste')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Aucun transfert de stock')).toBeNull();
    expect(screen.getAllByRole('button', { name: /Réessayer/ }).length).toBeGreaterThan(0);
  });

  it('opens the detail from the URL with the actions of a transfer in preparation', async () => {
    auth.user = { id: 1, role: 'manager' };
    vi.mocked(stockTransferService.getById).mockResolvedValue({
      ...row(4, 'en_preparation'),
      lignes: [
        { id: 1, produit_id: 9, produit_nom: 'Souris USB', reference: 'SOU-01', quantite_demandee: 3, quantite_transferee: null },
      ],
    });
    renderPage('/stock-transfers?transfert=4');
    expect(await screen.findByText('Souris USB')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Expédier le transfert$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Expédier et réceptionner$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Annuler le transfert$/ })).toBeInTheDocument();
  });

  it('hides the write actions from a role the API refuses', async () => {
    auth.user = { id: 3, role: 'caissier' };
    renderPage();
    await waitFor(() => expect(screen.getAllByText('TRF-2026-00004').length).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: /Expédier/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Nouveau transfert' })).toBeNull();
  });
});
