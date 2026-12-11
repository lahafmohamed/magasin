import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Employes from './Employes';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { employeService } from '../services/api';

vi.mock('../services/api', () => ({
  employeService: {
    getAll: vi.fn(),
    getCommissionSummary: vi.fn(),
    getCommissions: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const employe = (over: Record<string, unknown>) => ({
  id: 11,
  utilisateur_id: 3,
  username: 'a.yao',
  matricule: 'HTK-0011',
  nom_complet: 'Adjoua Yao',
  poste: 'Caissière principale',
  departement: 'Caisse',
  date_embauche: '2024-02-01',
  date_naissance: null,
  telephone: null,
  email: null,
  adresse: null,
  salaire_base: '180000',
  commission_taux: '0',
  actif: true,
  created_at: '2024-02-01T08:00:00.000Z',
  ...over,
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <ConfirmProvider>
        <Employes />
      </ConfirmProvider>
    </MemoryRouter>
  );

describe('Employes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(employeService.getAll).mockResolvedValue({
      data: [employe({}), employe({ id: 18, matricule: 'HTK-0018', nom_complet: 'Yacouba Touré', poste: null, departement: 'Logistique' })],
      pagination: { page: 1, limit: 20, total: 2, totalPages: 1 },
    });
  });

  it('writes the job title under the name, next to the department, without a « Poste » column', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Liste des employés' });

    expect(within(table).queryByRole('columnheader', { name: 'Poste' })).not.toBeInTheDocument();
    const nameCell = within(table).getByRole('button', { name: 'Adjoua Yao' }).closest('td') as HTMLElement;
    const poste = within(nameCell).getByText('Caissière principale');
    expect(poste.className).toContain('text-xs');
    expect(poste.className).toContain('text-muted-foreground');
    // Sans poste : rien sous le nom, pas de « — ».
    const sansPoste = within(table).getByRole('button', { name: 'Yacouba Touré' }).closest('td') as HTMLElement;
    expect(sansPoste).toHaveTextContent(/^Yacouba Touré$/);
  });

  it('shows the job title under the name on the phone card too', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Liste des employés' });

    const card = screen.getByRole('button', { name: 'Voir la fiche de Adjoua Yao, Caissière principale' }).closest('article') as HTMLElement;
    expect(within(card).getByText('Caissière principale')).toBeInTheDocument();
    expect(within(card).queryByText('Poste')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Voir la fiche de Yacouba Touré' })).toBeInTheDocument();
  });

  // Lot 4 : le tableau des commissions (cinq colonnes) devient une carte par
  // vente sur téléphone — montant de la vente, taux et commission lisibles.
  it('lists the commissions as a table and as one phone card per sale', async () => {
    vi.mocked(employeService.getCommissionSummary).mockResolvedValue({
      // COUNT PostgreSQL : des chaînes, comme le serveur les rend.
      total_ventes: '2',
      total_montant_ventes: '350000',
      total_commissions: '7000',
      commissions_en_attente: '1',
      commissions_payees: '1',
    });
    vi.mocked(employeService.getCommissions).mockResolvedValue([
      {
        id: 1,
        employe_id: 11,
        facture_id: 40,
        numero_facture: 'FAC-2026-00040',
        date_vente: '2026-03-02',
        montant_vente: '250000',
        taux_commission: '2',
        montant_commission: '5000',
        statut: 'payee',
        created_at: '2026-03-02T10:00:00.000Z',
      },
      {
        id: 2,
        employe_id: 11,
        facture_id: 41,
        numero_facture: null,
        date_vente: '2026-03-05',
        montant_vente: '100000',
        taux_commission: '2',
        montant_commission: '2000',
        statut: 'en_attente',
        created_at: '2026-03-05T10:00:00.000Z',
      },
    ]);
    renderPage();
    const list = await screen.findByRole('table', { name: 'Liste des employés' });
    fireEvent.click(within(list).getByRole('button', { name: 'Adjoua Yao' }));

    const dialog = await screen.findByRole('dialog');
    const table = await within(dialog).findByRole('table', { name: 'Commissions de l’année' });
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
      'Date',
      'Facture',
      'Vente',
      'Taux',
      'Commission',
    ]);

    // Les cartes défilent dans une région nommée, à hauteur bornée comme le tableau.
    const region = within(dialog).getByRole('region', { name: 'Commissions de l’année' });
    expect(region.className).toContain('max-h-96');
    const cards = within(region).getAllByRole('article');
    expect(cards).toHaveLength(2);
    const first = cards[0];
    expect(within(first).getByRole('heading', { level: 3 })).toHaveTextContent('FAC-2026-00040');
    const valeur = (card: HTMLElement, label: string) =>
      within(card).getByText(label, { selector: 'dt' }).nextElementSibling as HTMLElement;
    expect(valeur(first, 'Vente')).toHaveTextContent(/^250\s000\s/);
    expect(valeur(first, 'Taux')).toHaveTextContent(/^2\s%$/);
    expect(valeur(first, 'Commission')).toHaveTextContent(/^5\s000\s/);
    // Une vente sans numéro de facture garde un titre lisible.
    expect(within(cards[1]).getByRole('heading', { level: 3 })).toHaveTextContent('Facture sans numéro');
    expect(valeur(cards[1], 'Commission')).toHaveTextContent(/^2\s000\s/);
  });
});
