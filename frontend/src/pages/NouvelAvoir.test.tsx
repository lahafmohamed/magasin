import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import NouvelAvoir from './NouvelAvoir';

const navigateMock = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));

vi.mock('../services/api', () => ({
  creditNoteService: { createManual: vi.fn() },
  factureService: { getAll: vi.fn(), getById: vi.fn() },
  retourService: { getById: vi.fn() },
  tiersService: { getById: vi.fn(), search: vi.fn(), createClient: vi.fn() },
}));

vi.mock('../lib/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 1, role: 'manager' }, hasRole: (...r: string[]) => r.includes('manager') }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { creditNoteService, factureService, retourService, tiersService } from '../services/api';
import { toast } from 'sonner';

const mocked = <T,>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;

const client = {
  id: 12,
  code: 'CLI-0012',
  raison_sociale: 'Hôtel Ivoire Lagune',
  prenom: null,
  telephone: '2720000000',
  email: null,
  est_client: true,
  est_fournisseur: false,
};

const facture = {
  id: 110,
  numero_facture: 'FAC-2026-00110',
  tiers_id: 12,
  client_nom: 'Hôtel Ivoire Lagune',
  client_prenom: null,
  date_facture: '2026-10-20',
  total: 669000,
  statut: 'payee',
};

const retour = {
  id: 2,
  numero_retour: 'RET-2026-00002',
  tiers_id: 12,
  statut: 'traite',
  avoir_id: null,
  numero_avoir: null,
  lignes: [
    {
      facture_id: 110,
      produit_id: 1,
      produit_nom: 'HP ProBook 450 G10',
      produit_reference: 'INF-LAP-001',
      quantite: 1,
      prix_unitaire: '595000.00',
    },
  ],
};

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <NouvelAvoir />
    </MemoryRouter>
  );
}

describe('NouvelAvoir', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocked(factureService.getById).mockResolvedValue(facture);
    mocked(tiersService.getById).mockResolvedValue(client);
    mocked(retourService.getById).mockResolvedValue(retour);
    mocked(creditNoteService.createManual).mockResolvedValue({ avoir_id: 7, numero_avoir: 'AVOIR-2026-00007' });
  });

  it('?retour_id= : facture, client, produits et motif « Retour marchandise » repris du retour', async () => {
    const user = userEvent.setup({ delay: null });
    renderAt('/avoirs/nouveau?retour_id=2');

    // La ligne vide initiale est remplacée par celle du retour une fois chargé.
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Description — ligne 1' })).toHaveValue(
        'HP ProBook 450 G10 (INF-LAP-001)'
      )
    );
    expect(screen.getByText(/Avoir du retour/)).toHaveTextContent('RET-2026-00002');
    expect(screen.getAllByText('FAC-2026-00110').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Hôtel Ivoire Lagune').length).toBeGreaterThan(0);
    expect(screen.getByRole('radio', { name: 'Retour marchandise' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('textbox', { name: 'Prix unitaire — HP ProBook 450 G10 (INF-LAP-001)' })).toHaveValue(
      `595${' '}000`
    );

    await user.click(screen.getAllByRole('button', { name: 'Créer l’avoir' })[0]);
    await waitFor(() => expect(creditNoteService.createManual).toHaveBeenCalledTimes(1));
    expect(creditNoteService.createManual).toHaveBeenCalledWith({
      tiers_id: 12,
      facture_origine_id: 110,
      lignes: [{ produit_id: 1, description: 'HP ProBook 450 G10 (INF-LAP-001)', quantite: 1, prix_unitaire: 595000 }],
      notes: undefined,
      avoir_type: 'retour',
      retour_id: 2,
    });
    expect(toast.success).toHaveBeenCalledWith('Avoir AVOIR-2026-00007 créé');
    expect(navigateMock).toHaveBeenCalledWith('/avoirs/7', { replace: true, state: { justCreated: true } });
  });

  it('?retour_id= d’un retour qui a déjà son avoir : le dit et renvoie vers cet avoir', async () => {
    mocked(retourService.getById).mockResolvedValue({ ...retour, avoir_id: 2, numero_avoir: 'AVOIR-2026-00002' });
    renderAt('/avoirs/nouveau?retour_id=2');
    expect(await screen.findByRole('link', { name: 'voir l’avoir AVOIR-2026-00002' })).toHaveAttribute(
      'href',
      '/avoirs/2'
    );
  });

  it('?retour_id= d’un retour non approuvé : avertit avant toute saisie', async () => {
    mocked(retourService.getById).mockResolvedValue({ ...retour, statut: 'en_attente' });
    renderAt('/avoirs/nouveau?retour_id=2');
    expect(await screen.findByText(/n’est pas encore approuvé/)).toBeInTheDocument();
  });

  it('?facture_id= : facture d’origine et client préremplis', async () => {
    renderAt('/avoirs/nouveau?facture_id=110');
    expect(await screen.findByRole('button', { name: 'Changer de facture' })).toBeInTheDocument();
    expect(screen.getAllByText('FAC-2026-00110').length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getAllByText('Hôtel Ivoire Lagune').length).toBeGreaterThan(0));
    expect(tiersService.getById).toHaveBeenCalledWith(12);
  });

  it('lot 05-A/1 : sans retour, le motif est « Remise commerciale » et « Retour marchandise » n’est pas proposé', async () => {
    renderAt('/avoirs/nouveau');
    expect(await screen.findByRole('radio', { name: 'Remise commerciale' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('radio', { name: 'Retour marchandise' })).not.toBeInTheDocument();
  });

  it('lot 05-A/1 : dit ce qui reste à créditer et refuse un avoir qui le dépasse, sans envoi', async () => {
    mocked(factureService.getById).mockResolvedValue({ ...facture, total: 6000, montant_credite: 4000, reste_creditable: 2000 });
    const user = userEvent.setup({ delay: null });
    renderAt('/avoirs/nouveau?facture_id=110');
    const reste = await screen.findByText(/Reste à créditer sur cette facture/);
    expect(reste.textContent?.replace(/\s/g, ' ')).toBe('Reste à créditer sur cette facture : 2 000 FCFA (déjà crédité : 4 000 FCFA)');

    await user.type(screen.getByRole('textbox', { name: 'Description — ligne 1' }), 'Geste commercial');
    const prix = screen.getByRole('textbox', { name: 'Prix unitaire — Geste commercial' });
    await user.type(prix, '3000');
    await user.click(screen.getAllByRole('button', { name: 'Créer l’avoir' })[0]);
    const erreur = await screen.findByText(/réduisez l’avoir/);
    expect(erreur.textContent?.replace(/\s/g, ' ')).toBe(
      'Il ne reste que 2 000 FCFA à créditer sur la facture FAC-2026-00110 : réduisez l’avoir.'
    );
    expect(creditNoteService.createManual).not.toHaveBeenCalled();

    await user.clear(prix);
    await user.type(prix, '2000');
    await user.click(screen.getAllByRole('button', { name: 'Créer l’avoir' })[0]);
    await waitFor(() => expect(creditNoteService.createManual).toHaveBeenCalledTimes(1));
    expect(creditNoteService.createManual).toHaveBeenCalledWith(
      expect.objectContaining({ facture_origine_id: 110, avoir_type: 'remise_commerciale', retour_id: undefined })
    );
  });

  it('lot 05-A/1 : une facture déjà entièrement créditée est signalée avant la saisie', async () => {
    mocked(factureService.getById).mockResolvedValue({ ...facture, total: 6000, montant_credite: 6000, reste_creditable: 0 });
    renderAt('/avoirs/nouveau?facture_id=110');
    expect(await screen.findByText(/est déjà entièrement créditée : un nouvel avoir y serait refusé/)).toBeInTheDocument();
  });

  it('lot 05-A/1 : un refus du serveur (plafond) s’affiche et le reste à créditer est relu', async () => {
    mocked(factureService.getById).mockResolvedValue({ ...facture, total: 6000, montant_credite: 0, reste_creditable: 6000 });
    mocked(creditNoteService.createManual).mockRejectedValue({
      response: {
        status: 422,
        data: {
          success: false,
          code: 'CREDIT_DEPASSE_FACTURE',
          error: 'La facture FAC-2026-00110 ne peut plus être créditée que de 1 000 FCFA (6 000 FCFA, dont 5 000 FCFA déjà crédités) : cet avoir en vaut 3 000 FCFA.',
        },
      },
    });
    const user = userEvent.setup({ delay: null });
    renderAt('/avoirs/nouveau?facture_id=110');
    await screen.findByText(/Reste à créditer sur cette facture/);
    expect(factureService.getById).toHaveBeenCalledTimes(1);

    await user.type(screen.getByRole('textbox', { name: 'Description — ligne 1' }), 'Geste commercial');
    await user.type(screen.getByRole('textbox', { name: 'Prix unitaire — Geste commercial' }), '3000');
    mocked(factureService.getById).mockResolvedValue({ ...facture, total: 6000, montant_credite: 5000, reste_creditable: 1000 });
    await user.click(screen.getAllByRole('button', { name: 'Créer l’avoir' })[0]);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'La facture FAC-2026-00110 ne peut plus être créditée que de 1 000 FCFA (6 000 FCFA, dont 5 000 FCFA déjà crédités) : cet avoir en vaut 3 000 FCFA.'
      )
    );
    await waitFor(() => expect(factureService.getById).toHaveBeenCalledTimes(2));
    expect((await screen.findByText(/Reste à créditer sur cette facture/)).textContent?.replace(/\s/g, ' ')).toContain('1 000 FCFA');
  });

  it('valide au clic : facture d’origine et lignes obligatoires, aucun envoi', async () => {
    const user = userEvent.setup({ delay: null });
    renderAt('/avoirs/nouveau');
    await user.click(screen.getAllByRole('button', { name: 'Créer l’avoir' })[0]);
    expect(await screen.findByText('Choisissez la facture d’origine.')).toBeInTheDocument();
    expect(screen.getByText('Décrivez la ligne : produit ou motif.')).toBeInTheDocument();
    expect(screen.getByText('Saisissez un prix supérieur à 0.')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: /Facture d’origine/ })).toHaveFocus()
    );
    expect(creditNoteService.createManual).not.toHaveBeenCalled();
  });
});
