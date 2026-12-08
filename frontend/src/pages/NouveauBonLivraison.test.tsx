import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import NouveauBonLivraison from './NouveauBonLivraison';

const navigateMock = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));

vi.mock('../services/api', () => ({
  bonLivraisonService: { create: vi.fn() },
  devisService: { getAll: vi.fn(), getById: vi.fn() },
  produitService: { searchFuzzy: vi.fn() },
  tiersService: { getById: vi.fn(), search: vi.fn(), createClient: vi.fn() },
}));

vi.mock('../lib/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 3, role: 'magasin_staff' }, hasRole: (...r: string[]) => r.includes('magasin_staff') }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// Lot 02-A : un produit absent du devis s'ajoute après confirmation.
const confirmMock = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirmMock }));

import { bonLivraisonService, devisService, produitService, tiersService } from '../services/api';
import { toast } from 'sonner';

const mocked = <T,>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;

describe('NouveauBonLivraison', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocked(devisService.getAll).mockResolvedValue({
      data: [{ id: 11, numero_devis: 'DEV-2026-00011', client_nom: 'Cabinet Cygnus Consulting', total: 1190000, statut: 'accepte' }],
      pagination: { page: 1, limit: 10, total: 1, totalPages: 1 },
    });
    mocked(devisService.getById).mockResolvedValue({
      id: 11,
      numero_devis: 'DEV-2026-00011',
      tiers_id: 5,
      lignes: [
        { produit_id: 1, produit_nom: 'HP ProBook 450 G10', produit_reference: 'INF-LAP-001', quantite: 2, prix_unitaire: '595000.00' },
      ],
    });
    mocked(tiersService.getById).mockResolvedValue({
      id: 5,
      code: 'CLI-0005',
      raison_sociale: 'Cabinet Cygnus Consulting',
      prenom: null,
      telephone: null,
      email: null,
      est_client: true,
      est_fournisseur: false,
    });
    mocked(produitService.searchFuzzy).mockResolvedValue([]);
    mocked(bonLivraisonService.create).mockResolvedValue({ id: 44, numero_bl: 'BL-2026-00044', total: 1190000 });
  });

  it('le devis choisi fixe le client et reprend ses lignes ; création puis ouverture du bon', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <MemoryRouter>
        <NouveauBonLivraison />
      </MemoryRouter>
    );

    const devisInput = screen.getByRole('combobox', { name: /Devis d’origine/ });
    await user.type(devisInput, 'DEV-2026-00011');
    await screen.findByRole('option', { name: /DEV-2026-00011/ });
    // Entrée choisit l'unique résultat, sans soumettre le formulaire.
    await user.keyboard('{Enter}');

    const table = await screen.findByRole('table', { name: 'Lignes du bon de livraison' });
    expect(within(table).getByText('HP ProBook 450 G10')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Quantité livrée — HP ProBook 450 G10' })).toHaveValue('2');
    expect(screen.getAllByText('Cabinet Cygnus Consulting').length).toBeGreaterThan(0);
    expect(bonLivraisonService.create).not.toHaveBeenCalled();

    await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
    await waitFor(() =>
      expect(bonLivraisonService.create).toHaveBeenCalledWith({
        tiers_id: 5,
        devis_id: 11,
        lignes: [{ produit_id: 1, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 595000 }],
        notes: undefined,
      })
    );
    expect(toast.success).toHaveBeenCalledWith('Bon de livraison BL-2026-00044 créé');
    expect(navigateMock).toHaveBeenCalledWith('/bons-livraison/44', { replace: true, state: { justCreated: true } });
  });

  it('une quantité livrée supérieure à la commandée est refusée sous la ligne', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <MemoryRouter>
        <NouveauBonLivraison />
      </MemoryRouter>
    );
    await user.type(screen.getByRole('combobox', { name: /Devis d’origine/ }), 'DEV');
    await user.click(await screen.findByRole('option', { name: /DEV-2026-00011/ }));
    const livree = await screen.findByRole('textbox', { name: 'Quantité livrée — HP ProBook 450 G10' });
    await user.clear(livree);
    await user.type(livree, '3');
    await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
    expect(await screen.findByText('La quantité livrée dépasse la quantité commandée.')).toBeInTheDocument();
    expect(bonLivraisonService.create).not.toHaveBeenCalled();
  });

  describe('lot 03-A : le bon reprend la ligne du devis', () => {
    const devisRemise = {
      id: 11,
      numero_devis: 'DEV-2026-00011',
      tiers_id: 5,
      lignes: [
        {
          id: 101,
          produit_id: 1,
          produit_nom: 'Écran Dell 24',
          produit_reference: 'INF-ECR-001',
          quantite: 10,
          prix_unitaire: '3500.00',
          remise_pct: '33.30',
          total_ligne: '23345.00',
          net: 23345,
          deja_livre: 3,
        },
      ],
    };
    const sansEspaces = (t: string | null) => (t ?? '').replace(/[\u00A0\u202F]/g, ' ');

    async function choisirDevis() {
      const user = userEvent.setup({ delay: null });
      render(
        <MemoryRouter>
          <NouveauBonLivraison />
        </MemoryRouter>
      );
      await user.type(screen.getByRole('combobox', { name: /Devis d’origine/ }), 'DEV');
      await user.click(await screen.findByRole('option', { name: /DEV-2026-00011/ }));
      return user;
    }

    it('montant du serveur (remise du devis, déjà livré), prix figé, ligne du devis envoyée', async () => {
      mocked(devisService.getById).mockResolvedValue(devisRemise);
      const user = await choisirDevis();
      const livree = await screen.findByRole('textbox', { name: 'Quantité livrée — Écran Dell 24' });
      await user.clear(livree);
      await user.type(livree, '3');

      const table = screen.getByRole('table', { name: 'Lignes du bon de livraison' });
      // 3 sur 10 après 3 déjà livrés : N(6) − N(3) = 14 007 − 7 004, comme le serveur.
      expect(sansEspaces(within(table).getByText('remise du devis comprise').parentElement!.textContent)).toContain('7 003 FCFA');
      // Le prix est celui du devis : rien à saisir.
      expect(screen.queryByRole('textbox', { name: /Prix unitaire — Écran Dell 24/ })).toBeNull();

      await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
      await waitFor(() =>
        expect(bonLivraisonService.create).toHaveBeenCalledWith({
          tiers_id: 5,
          devis_id: 11,
          lignes: [{ produit_id: 1, quantite_commandee: 10, quantite_livree: 3, prix_unitaire: 3500, devis_ligne_id: 101 }],
          notes: undefined,
        })
      );
    });

    it('un bon tout à 0 est refusé avant l’envoi', async () => {
      mocked(devisService.getById).mockResolvedValue(devisRemise);
      const user = await choisirDevis();
      const livree = await screen.findByRole('textbox', { name: 'Quantité livrée — Écran Dell 24' });
      await user.clear(livree);
      await user.type(livree, '0');
      await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
      expect(await screen.findByText('Indiquez au moins une quantité livrée : un bon tout à 0 ne livre rien.')).toBeInTheDocument();
      expect(bonLivraisonService.create).not.toHaveBeenCalled();
      await waitFor(() => expect(livree).toHaveFocus());
    });
  });

  describe('lot 02-A : le bon livre le reste du devis', () => {
    // Riz : 10 sur le devis, 6 déjà sur un autre bon.
    const ligneRiz = {
      id: 201,
      produit_id: 7,
      produit_nom: 'Riz parfumé 25 kg',
      produit_reference: 'ALI-RIZ-025',
      quantite: 10,
      prix_unitaire: '15500.00',
      total_ligne: '155000.00',
      net: 155000,
      deja_livre: 6,
      livre: 6,
      reste: 4,
    };
    const devisPartiel = { id: 11, numero_devis: 'DEV-2026-00011', tiers_id: 5, lignes: [ligneRiz] };
    const huile = {
      id: 9,
      nom: 'Huile 5 L',
      reference: 'ALI-HUI-005',
      code_barre: null,
      prix_vente: '6500.00',
      prix_achat: '5000.00',
      stock: 12,
      stock_min: 0,
    };

    async function choisirDevis() {
      const user = userEvent.setup({ delay: null });
      render(
        <MemoryRouter>
          <NouveauBonLivraison />
        </MemoryRouter>
      );
      await user.type(screen.getByRole('combobox', { name: /Devis d’origine/ }), 'DEV');
      await user.click(await screen.findByRole('option', { name: /DEV-2026-00011/ }));
      return user;
    }

    it('ne cherche que les devis confirmés qui ont encore à livrer, et propose le reste', async () => {
      mocked(devisService.getById).mockResolvedValue(devisPartiel);
      await choisirDevis();
      expect(devisService.getAll).toHaveBeenCalledWith(
        expect.any(String),
        'accepte',
        1,
        10,
        'date_devis',
        'desc',
        { aLivrer: true }
      );
      expect(await screen.findByRole('textbox', { name: 'Quantité livrée — Riz parfumé 25 kg' })).toHaveValue('4');
      expect(screen.getByRole('textbox', { name: 'Quantité commandée — Riz parfumé 25 kg' })).toHaveValue('10');
      const table = screen.getByRole('table', { name: 'Lignes du bon de livraison' });
      expect(within(table).getByText('Déjà sur d’autres bons : 6 sur 10 · reste 4')).toBeInTheDocument();
    });

    it('plus que le reste : refusé sous la ligne avant l’envoi ; le reste passe', async () => {
      mocked(devisService.getById).mockResolvedValue(devisPartiel);
      const user = await choisirDevis();
      const livree = await screen.findByRole('textbox', { name: 'Quantité livrée — Riz parfumé 25 kg' });
      await user.clear(livree);
      await user.type(livree, '5');
      await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
      expect(await screen.findByText('Le devis n’en laisse que 4 à livrer.')).toBeInTheDocument();
      expect(bonLivraisonService.create).not.toHaveBeenCalled();
      await waitFor(() => expect(livree).toHaveFocus());

      await user.clear(livree);
      await user.type(livree, '4');
      await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
      await waitFor(() =>
        expect(bonLivraisonService.create).toHaveBeenCalledWith({
          tiers_id: 5,
          devis_id: 11,
          lignes: [{ produit_id: 7, quantite_commandee: 10, quantite_livree: 4, prix_unitaire: 15500, devis_ligne_id: 201 }],
          notes: undefined,
        })
      );
    });

    it('une quantité commandée au-delà du devis est refusée sous la ligne', async () => {
      mocked(devisService.getById).mockResolvedValue(devisPartiel);
      const user = await choisirDevis();
      const commandee = await screen.findByRole('textbox', { name: 'Quantité commandée — Riz parfumé 25 kg' });
      await user.clear(commandee);
      await user.type(commandee, '12');
      await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
      expect(await screen.findByText('Le devis n’en prévoit que 10.')).toBeInTheDocument();
      expect(bonLivraisonService.create).not.toHaveBeenCalled();
    });

    it('un devis tout livré ne propose rien et le dit', async () => {
      mocked(devisService.getById).mockResolvedValue({
        ...devisPartiel,
        lignes: [{ ...ligneRiz, deja_livre: 10, livre: 10, reste: 0 }],
      });
      await choisirDevis();
      expect(
        await screen.findByText('Tout ce devis est déjà sur des bons de livraison : il n’y a plus rien à livrer.')
      ).toBeInTheDocument();
      expect(screen.queryByRole('table', { name: 'Lignes du bon de livraison' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Reprendre les lignes du devis' })).toBeNull();
    });

    it('« Livrer » depuis la fiche (?devis=11) : le devis est choisi d’office, une seule lecture', async () => {
      mocked(devisService.getById).mockResolvedValue(devisPartiel);
      render(
        <MemoryRouter initialEntries={['/bons-livraison/nouveau?devis=11']}>
          <NouveauBonLivraison />
        </MemoryRouter>
      );
      expect(await screen.findByRole('textbox', { name: 'Quantité livrée — Riz parfumé 25 kg' })).toHaveValue('4');
      expect(devisService.getById).toHaveBeenCalledTimes(1);
      expect(devisService.getById).toHaveBeenCalledWith(11);
      expect(devisService.getAll).not.toHaveBeenCalled();
      // Le numéro s'affiche dans le sélecteur et dans le récapitulatif.
      expect(screen.getAllByText('DEV-2026-00011').length).toBeGreaterThan(0);
      expect(tiersService.getById).toHaveBeenCalledWith(5);
    });

    it('sans devis choisi, un produit n’est pas ajouté : la raison est dite', async () => {
      mocked(produitService.searchFuzzy).mockResolvedValue([huile]);
      const user = userEvent.setup({ delay: null });
      render(
        <MemoryRouter>
          <NouveauBonLivraison />
        </MemoryRouter>
      );
      await user.type(screen.getByRole('combobox', { name: 'Ajouter un produit' }), 'huile');
      await user.click(await screen.findByRole('option', { name: /Huile 5 L/ }));
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Choisissez d’abord le devis à livrer : ses produits sont repris.')
      );
      expect(screen.queryByRole('table', { name: 'Lignes du bon de livraison' })).toBeNull();
    });

    it('un produit absent du devis part « hors devis » après confirmation', async () => {
      mocked(devisService.getById).mockResolvedValue(devisPartiel);
      mocked(produitService.searchFuzzy).mockResolvedValue([huile]);
      confirmMock.mockResolvedValue(true);
      const user = await choisirDevis();
      await screen.findByRole('textbox', { name: 'Quantité livrée — Riz parfumé 25 kg' });

      await user.type(screen.getByRole('combobox', { name: 'Ajouter un produit' }), 'huile');
      await user.click(await screen.findByRole('option', { name: /Huile 5 L/ }));
      await waitFor(() =>
        expect(confirmMock).toHaveBeenCalledWith(
          expect.objectContaining({ title: 'Ajouter « Huile 5 L » hors devis ?', confirmLabel: 'Ajouter hors devis' })
        )
      );
      const table = screen.getByRole('table', { name: 'Lignes du bon de livraison' });
      expect(await within(table).findByText('Ajout hors devis')).toBeInTheDocument();

      await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
      await waitFor(() =>
        expect(bonLivraisonService.create).toHaveBeenCalledWith({
          tiers_id: 5,
          devis_id: 11,
          lignes: [
            { produit_id: 7, quantite_commandee: 10, quantite_livree: 4, prix_unitaire: 15500, devis_ligne_id: 201 },
            { produit_id: 9, quantite_commandee: 1, quantite_livree: 1, prix_unitaire: 6500, hors_devis: true },
          ],
          notes: undefined,
        })
      );
    });

    it('confirmation refusée : le produit hors devis n’est pas ajouté', async () => {
      mocked(devisService.getById).mockResolvedValue(devisPartiel);
      mocked(produitService.searchFuzzy).mockResolvedValue([huile]);
      confirmMock.mockResolvedValue(false);
      const user = await choisirDevis();
      await screen.findByRole('textbox', { name: 'Quantité livrée — Riz parfumé 25 kg' });
      await user.type(screen.getByRole('combobox', { name: 'Ajouter un produit' }), 'huile');
      await user.click(await screen.findByRole('option', { name: /Huile 5 L/ }));
      await waitFor(() => expect(confirmMock).toHaveBeenCalled());
      expect(screen.queryByText('Ajout hors devis')).toBeNull();
      expect(screen.queryByText('Huile 5 L', { selector: 'p' })).toBeNull();
    });

    it('un autre bon a pris le reste entre-temps : le refus du serveur s’affiche sous la ligne', async () => {
      mocked(devisService.getById).mockResolvedValue(devisPartiel);
      const message = 'Ligne 1 : le devis n’en laisse que 2 à livrer (8 sur 10 déjà sur d’autres bons).';
      mocked(bonLivraisonService.create).mockRejectedValue({
        response: { status: 409, data: { success: false, error: message, code: 'RESTE_DEPASSE', ligne: 1, reste: 2 } },
      });
      const user = await choisirDevis();
      const livree = await screen.findByRole('textbox', { name: 'Quantité livrée — Riz parfumé 25 kg' });
      await user.click(screen.getAllByRole('button', { name: 'Créer le bon de livraison' })[0]);
      expect(
        await screen.findByText('le devis n’en laisse que 2 à livrer (8 sur 10 déjà sur d’autres bons).')
      ).toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledWith(message);
      await waitFor(() => expect(livree).toHaveFocus());
      expect(navigateMock).not.toHaveBeenCalled();
    });
  });
});
