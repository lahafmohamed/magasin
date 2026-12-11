import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Commandes from '../Commandes';
import { commandeService } from '../../services/api';

vi.mock('../../services/api', () => ({
  commandeService: {
    getAll: vi.fn(),
    getStats: vi.fn(),
    updateStatut: vi.fn(),
    downloadPdf: vi.fn(),
    create: vi.fn(),
  },
  produitService: { searchFuzzy: vi.fn().mockResolvedValue([]), getAll: vi.fn(), create: vi.fn() },
  tiersService: { search: vi.fn().mockResolvedValue([]) },
}));

const auth = { user: { id: 1, role: 'manager' } };
vi.mock('../../lib/AuthContext', () => ({
  useAuth: () => auth,
  useOptionalAuth: () => auth,
}));

vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn().mockResolvedValue(true) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

// Lot 16-B : brouillon, envoyée, reçue en partie (en retard), reçue.
const rows = [
  { id: 5, numero_commande: 'CMD-2026-00005', tiers_id: 3, fournisseur_nom: 'CompuServices SARL', date_commande: '2026-01-02', date_livraison_prevue: '2026-01-10', sous_total: '15098932', statut: 'brouillon', quantite_commandee: 20, quantite_recue: 0, reste_a_recevoir: 0 },
  { id: 6, numero_commande: 'CMD-2026-00006', tiers_id: 2, fournisseur_nom: 'HP Côte d’Ivoire SA', date_commande: '2026-10-19', date_livraison_prevue: '2099-10-26', sous_total: '1034090', statut: 'envoyee', quantite_commandee: 10, quantite_recue: 0, reste_a_recevoir: 10 },
  { id: 7, numero_commande: 'CMD-2026-00007', tiers_id: 2, fournisseur_nom: 'HP Côte d’Ivoire SA', date_commande: '2026-10-20', date_livraison_prevue: '2026-10-25', sous_total: '500000', statut: 'recue_partiel', quantite_commandee: 10, quantite_recue: 4, reste_a_recevoir: 6 },
  { id: 4, numero_commande: 'CMD-2026-00004', tiers_id: 4, fournisseur_nom: 'AccessoiresPro', date_commande: '2026-10-11', date_livraison_prevue: '2026-10-18', sous_total: '2132200', statut: 'recue', quantite_commandee: 8, quantite_recue: 8, reste_a_recevoir: 0 },
];

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/commandes']}>
      <Commandes />
    </MemoryRouter>
  );
}

describe('Commandes fournisseur', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user.role = 'manager';
    vi.mocked(commandeService.getAll).mockResolvedValue({
      data: rows,
      pagination: { page: 1, limit: 20, total: 4, totalPages: 1 },
    });
    vi.mocked(commandeService.getStats).mockResolvedValue({
      brouillon: '1',
      envoyee: '4',
      recue_partiel: '2',
      recue: '9',
      soldee: '1',
      annulee: '0',
    });
  });

  it('counts each status in its chip from the server statistics, never from the visible page', async () => {
    renderPage();
    const filters = await screen.findByRole('group', { name: 'Filtrer par statut' });
    const chip = (name: RegExp) => within(filters).getByRole('button', { name });
    // 1 + 4 + 2 + 9 + 1 + 0 : les six statuts de la base, alors que la page n'a que 4 lignes.
    await waitFor(() => expect(chip(/^Toutes/)).toHaveTextContent(/^Toutes\s*17$/));
    expect(chip(/^Brouillon/)).toHaveTextContent(/^Brouillon\s*1$/);
    expect(chip(/^Envoyée/)).toHaveTextContent(/^Envoyée\s*4$/);
    expect(chip(/^Reçue en partie/)).toHaveTextContent(/^Reçue en partie\s*2$/);
    expect(chip(/^Reçue\s*\d+$/)).toHaveTextContent(/^Reçue\s*9$/);
    expect(chip(/^Soldée/)).toHaveTextContent(/^Soldée\s*1$/);
    expect(chip(/^Annulée/)).toHaveTextContent(/^Annulée\s*0$/);
    expect(within(filters).queryByRole('button', { name: /Expédiée|Validée|En attente/ })).toBeNull();
    // Plus de rangée de tuiles qui répétait ces puces.
    expect(screen.queryByText('À valider')).toBeNull();
    expect(screen.queryByText('À réceptionner')).toBeNull();
    expect(screen.queryByText('Reçues')).toBeNull();
  });

  it('offers one labelled next step per status, and none once received', async () => {
    renderPage();
    await waitFor(() => expect(screen.getAllByText('CMD-2026-00005').length).toBeGreaterThan(0));
    expect(screen.getAllByRole('button', { name: 'Marquer comme envoyée la commande CMD-2026-00005' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Réceptionner la commande CMD-2026-00006' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Réceptionner la commande CMD-2026-00007' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /comme envoyée la commande CMD-2026-00004/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Réceptionner la commande CMD-2026-00004/ })).toBeNull();
    // Retard en mots, pas seulement en couleur : seule une commande attendue
    // (envoyée ou reçue en partie) l'est ; un brouillon daté du passé ne l'est pas.
    expect(screen.getAllByText('En retard').length).toBeGreaterThan(0);
    const table = screen.getByRole('table');
    const ligne5 = within(table).getAllByRole('row').find((r) => r.textContent?.includes('CMD-2026-00005'))!;
    expect(within(ligne5).queryByText('En retard')).toBeNull();
    // Lot 16-B : le reste à recevoir, « — » quand rien n'est attendu.
    const ligne7 = within(table).getAllByRole('row').find((r) => r.textContent?.includes('CMD-2026-00007'))!;
    expect(ligne7.textContent).toMatch(/6\s*sur 10/);
  });

  it('opens the creation workspace from the URL, with a keyboard product search', async () => {
    render(
      <MemoryRouter initialEntries={['/commandes?nouvelle=1']}>
        <Commandes />
      </MemoryRouter>
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'Nouvelle commande fournisseur' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Ajouter un produit' })).toBeInTheDocument();
    expect(screen.getByText('Aucun produit dans la commande')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Créer la commande/ }).length).toBeGreaterThan(0);
  });

  it('keeps purchase-order creation and status changes to managers (E2)', async () => {
    auth.user.role = 'depot_staff';
    render(
      <MemoryRouter initialEntries={['/commandes?nouvelle=1']}>
        <Commandes />
      </MemoryRouter>
    );
    // Même par un lien direct, pas d'espace de création pour le dépôt.
    await waitFor(() => expect(screen.getAllByText('CMD-2026-00005').length).toBeGreaterThan(0));
    expect(screen.queryByRole('heading', { level: 1, name: 'Nouvelle commande fournisseur' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Nouvelle commande/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /comme envoyée/ })).toBeNull();
  });

  it('shows the error state with a retry instead of an empty list', async () => {
    vi.mocked(commandeService.getAll).mockRejectedValue(new Error('réseau'));
    renderPage();
    expect((await screen.findAllByText('Impossible de charger la liste')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Aucune commande fournisseur')).toBeNull();
  });
});
