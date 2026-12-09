import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Retours from '../pages/Retours';

vi.mock('../services/api', () => ({
  retourService: {
    getAll: vi.fn(),
    getStats: vi.fn(),
    getById: vi.fn(),
    create: vi.fn(),
    updateStatut: vi.fn(),
  },
  factureService: {
    getAll: vi.fn().mockResolvedValue({ data: [] }),
    getById: vi.fn(),
  },
  creditNoteService: {
    createFromRetour: vi.fn(),
  },
  ventesService: {
    getLocations: vi.fn(),
  },
}));

vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, role: 'manager' } }),
  useOptionalAuth: () => ({ user: { id: 2, role: 'manager' } }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const confirmMock = vi.fn();
vi.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => confirmMock,
}));

import { creditNoteService, factureService, retourService, ventesService } from '../services/api';
import { toast } from 'sonner';

const mockRetours = [
  {
    id: 1,
    numero_retour: 'RET-2026-00001',
    client_nom: 'Kouassi Informatique',
    total_remboursement: '125000',
    statut: 'en_attente',
    notes: null,
    created_at: '2026-08-17T10:00:00Z',
    cree_par_username: 'admin',
    avoir_id: null,
    numero_avoir: null,
  },
  {
    id: 2,
    numero_retour: 'RET-2026-00002',
    client_nom: 'Diallo Services',
    total_remboursement: '40000',
    statut: 'traite',
    notes: null,
    created_at: '2026-08-16T10:00:00Z',
    cree_par_username: 'admin',
    avoir_id: null,
    numero_avoir: null,
  },
  {
    id: 3,
    numero_retour: 'RET-2026-00003',
    client_nom: 'Hôtel Ivoire Lagune',
    total_remboursement: '10000',
    statut: 'traite',
    notes: null,
    created_at: '2026-08-15T10:00:00Z',
    cree_par_username: 'admin',
    avoir_id: 9,
    numero_avoir: 'AVOIR-2026-00009',
  },
];

/** Lot 05-C : les boutiques de `GET /produits/ventes/locations`. */
const PLATEAU = { id: 1, code: 'MAG-1', nom: 'Plateau', est_principal: true, est_defaut: false };
const VRIDI = { id: 2, code: 'MAG-2', nom: 'Vridi', est_principal: false, est_defaut: false };

const mockStats = {
  total_retours: '3',
  en_attente: '1',
  traites: '2',
  annules: '0',
  montant_total_rembourse: '50000',
  montant_en_attente: '125000',
};

const renderPage = (url = '/retours') =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/retours" element={<Retours />} />
        <Route path="/avoirs/:id" element={<p>Fiche avoir</p>} />
      </Routes>
    </MemoryRouter>
  );

/** Le tableau (ordinateur) ; les cartes (téléphone) sont rendues à côté et masquées par CSS. */
const table = () => within(screen.getByRole('table'));

describe('Retours', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (retourService.getAll as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: mockRetours,
      pagination: { page: 1, limit: 20, total: 3, totalPages: 1 },
    });
    (retourService.getStats as ReturnType<typeof vi.fn>).mockResolvedValue(mockStats);
    (ventesService.getLocations as ReturnType<typeof vi.fn>).mockResolvedValue({ data: [PLATEAU] });
  });

  it('lists returns with their status and refund amount', async () => {
    renderPage();

    await waitFor(() => {
      expect(table().getByText('RET-2026-00001')).toBeInTheDocument();
    });
    expect(table().getByText('Kouassi Informatique')).toBeInTheDocument();
    // Montants en FCFA, séparateurs d'espace, zéro décimale.
    expect(table().getByText(/125\s*000\s*FCFA/)).toBeInTheDocument();
  });

  it('opens on the status carried by the dashboard link and asks the server for it', async () => {
    renderPage('/retours?statut=en_attente');

    await waitFor(() => expect(retourService.getAll).toHaveBeenCalledWith(1, 20, 'en_attente'));
    const filters = screen.getByRole('group', { name: 'Filtrer par statut' });
    expect(within(filters).getByRole('button', { name: 'En attente' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(within(filters).getByRole('button', { name: 'Tous' }));
    await waitFor(() => expect(retourService.getAll).toHaveBeenLastCalledWith(1, 20, undefined));
  });

  it('labels the money tile with what it really counts (CP-RET-02)', async () => {
    renderPage();

    await waitFor(() => {
      expect(screen.getByText('Valeur des retours approuvés')).toBeInTheDocument();
    });
    expect(screen.queryByText('Total remboursé')).not.toBeInTheDocument();
  });

  it('only offers approval for pending returns', async () => {
    renderPage();

    await waitFor(() => {
      expect(table().getByText('RET-2026-00001')).toBeInTheDocument();
    });

    // Un seul retour est « en_attente » → un seul bouton Approuver dans le tableau.
    expect(table().getAllByRole('button', { name: /^Approuver le retour/ })).toHaveLength(1);
  });

  it('restocks only after confirmation of the approval, without promising money', async () => {
    confirmMock.mockResolvedValue(false);
    renderPage();

    await waitFor(() => {
      expect(table().getByText('RET-2026-00001')).toBeInTheDocument();
    });

    fireEvent.click(table().getByRole('button', { name: 'Approuver le retour RET-2026-00001' }));

    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    const options = confirmMock.mock.calls[0][0];
    expect(options.description).toMatch(/remis en stock/);
    expect(options.description).not.toMatch(/seront dus au client/);
    // Confirmation refusée : aucun appel de mise à jour du statut.
    expect(retourService.updateStatut).not.toHaveBeenCalled();
  });

  it('offers « Créer l’avoir » only on an approved return without avoir (U-08)', async () => {
    renderPage();

    await waitFor(() => {
      expect(table().getByText('RET-2026-00002')).toBeInTheDocument();
    });
    const buttons = table().getAllByRole('button', { name: /^Créer l’avoir du retour/ });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName('Créer l’avoir du retour RET-2026-00002');
    // Le retour qui a déjà son avoir l'affiche, et ne s'annule plus d'ici.
    expect(table().getByRole('link', { name: 'AVOIR-2026-00009' })).toHaveAttribute('href', '/avoirs/9');
    expect(table().queryByRole('button', { name: 'Annuler le retour RET-2026-00003' })).not.toBeInTheDocument();
  });

  it('lot 05-A/1 : ne propose pas une facture annulée pour un retour', async () => {
    (factureService.getAll as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: [
        { id: 21, numero_facture: 'FAC-2026-00021', client_nom: 'KONE', total: 7000, statut: 'payee' },
        { id: 22, numero_facture: 'FAC-2026-00022', client_nom: 'KONE', total: 7000, statut: 'annulee' },
      ],
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Nouveau retour' }));
    fireEvent.change(await screen.findByPlaceholderText('Rechercher une facture (numéro ou client)…'), {
      target: { value: 'FAC' },
    });
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    expect(screen.getByRole('option')).toHaveTextContent('FAC-2026-00021');
    expect(screen.queryByText('FAC-2026-00022')).not.toBeInTheDocument();
  });

  it('creates the avoir from the return, then opens it', async () => {
    confirmMock.mockResolvedValue(true);
    // Lot 05-B : la phrase du serveur dit ce qui a été déduit de la facture.
    (creditNoteService.createFromRetour as ReturnType<typeof vi.fn>).mockResolvedValue({
      avoir_id: 12,
      numero_avoir: 'AVOIR-2026-00012',
      message: 'Avoir AVOIR-2026-00012 créé : 40 000 FCFA déduits de la facture FAC-2026-00110.',
    });
    renderPage();

    await waitFor(() => {
      expect(table().getByText('RET-2026-00002')).toBeInTheDocument();
    });
    fireEvent.click(table().getByRole('button', { name: 'Créer l’avoir du retour RET-2026-00002' }));

    await waitFor(() => expect(creditNoteService.createFromRetour).toHaveBeenCalledWith(2));
    expect(confirmMock.mock.calls[0][0].confirmLabel).toMatch(/^Créer l’avoir de 40\s000\sFCFA$/);
    expect(await screen.findByText('Fiche avoir')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith(
      'Avoir AVOIR-2026-00012 créé : 40 000 FCFA déduits de la facture FAC-2026-00110.'
    );
    expect(confirmMock.mock.calls[0][0].description).toMatch(/se déduit d’abord de ce que doit encore la facture/);
  });

  it('surfaces a load failure instead of showing an empty list', async () => {
    (retourService.getAll as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));
    renderPage();

    await waitFor(() => {
      expect(screen.getByText('Impossible de charger les retours')).toBeInTheDocument();
    });
    expect(screen.queryByText('Aucun retour enregistré')).not.toBeInTheDocument();
  });

  it('marks the tiles unavailable when the statistics fail', async () => {
    (retourService.getStats as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));
    renderPage();

    await waitFor(() => {
      expect(screen.getAllByText('Indisponible')).toHaveLength(4);
    });
  });
  // Lot 05-A/2 : une ligne de retour rend une ligne vendue. Un produit vendu
  // sur deux lignes à deux prix n'est plus fusionné ; chaque ligne dit ce qui
  // en a déjà été rendu ; une ligne sans produit ne se rend pas.
  describe('lot 05-A/2 : rendre une ligne vendue', () => {
    const ligne = (over: Record<string, unknown>) => ({
      facture_id: 31,
      produit_reference: 'SOU-01',
      prix_unitaire: 5000,
      quantite_rendue: 0,
      ...over,
    });

    const factureDeuxPrix = {
      id: 31,
      numero_facture: 'FAC-2026-00031',
      client_nom: 'KONE',
      tiers_id: 5,
      date_facture: '2026-12-01',
      statut: 'payee',
      total: 8000,
      lignes: [
        ligne({ id: 101, produit_id: 7, produit_nom: 'Souris', quantite: 1, total_ligne: 5000, montant_vendu: 5000 }),
        ligne({ id: 102, produit_id: 7, produit_nom: 'Souris', quantite: 1, prix_unitaire: 1000, total_ligne: 1000, montant_vendu: 1000 }),
        ligne({ id: 103, produit_id: null, produit_nom: 'Frais de port', produit_reference: null, quantite: 1, total_ligne: 2000 }),
      ],
    };

    const ouvrirFacture = async (facture: { id: number; numero_facture: string; total: number; lignes?: unknown[] }) => {
      (factureService.getAll as ReturnType<typeof vi.fn>).mockResolvedValue({
        data: [{ id: facture.id, numero_facture: facture.numero_facture, client_nom: 'KONE', total: facture.total, statut: 'payee' }],
      });
      (factureService.getById as ReturnType<typeof vi.fn>).mockResolvedValue(facture);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Nouveau retour' }));
      fireEvent.change(await screen.findByPlaceholderText('Rechercher une facture (numéro ou client)…'), {
        target: { value: 'FAC' },
      });
      fireEvent.click(await screen.findByRole('option'));
      await waitFor(() => expect(factureService.getById).toHaveBeenCalledWith(facture.id));
    };

    /** Le bandeau « N produit(s) à retourner · montant ». */
    const resume = () => screen.getByText(/produits? à retourner$/).parentElement as HTMLElement;

    it('montre chaque ligne vendue à part, avec son numéro, et ne propose pas une ligne sans produit', async () => {
      await ouvrirFacture(factureDeuxPrix);

      const cases = await screen.findAllByRole('checkbox');
      expect(cases).toHaveLength(2);
      expect(screen.getByRole('checkbox', { name: /Souris.*ligne 1.*facturé : 1 pour 5\s000\sFCFA/ })).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: /Souris.*ligne 2.*facturé : 1 pour 1\s000\sFCFA/ })).toBeInTheDocument();
      expect(screen.queryByText('Frais de port')).not.toBeInTheDocument();
    });

    it('envoie la ligne rendue et estime le retour au prix de cette ligne', async () => {
      (retourService.create as ReturnType<typeof vi.fn>).mockResolvedValue({ data: { numero_retour: 'RET-2026-00004' } });
      await ouvrirFacture(factureDeuxPrix);

      fireEvent.click(await screen.findByRole('checkbox', { name: /ligne 2/ }));
      await waitFor(() => expect(resume()).toHaveTextContent(/1 produit à retourner\s*1\s000\sFCFA/));
      fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le retour' }));

      await waitFor(() => expect(retourService.create).toHaveBeenCalledTimes(1));
      expect((retourService.create as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual({
        client_id: 5,
        // Lot 05-C/2 : le motif « Produit défectueux » propose l'état « Défectueux ».
        lignes: [
          { facture_id: 31, document_ligne_id: 102, produit_id: 7, quantite: 1, raison: 'Produit défectueux', etat: 'defectueux' },
        ],
        notes: undefined,
        location_id: 1,
      });
    });

    it('dit ce qui est déjà rendu, borne la quantité au reste et estime par arrondi cumulé', async () => {
      // Ancienne facture à remise globale : la ligne a coûté 9 333 FCFA pour 3,
      // une unité est déjà rendue (3 111 FCFA) ; les deux suivantes valent 6 222.
      await ouvrirFacture({
        id: 32,
        numero_facture: 'FAC-2026-00032',
        client_nom: 'KONE',
        tiers_id: 5,
        date_facture: '2026-01-10',
        statut: 'payee',
        total: 9333,
        lignes: [
          ligne({ id: 201, produit_id: 8, produit_nom: 'Écran', quantite: 3, prix_unitaire: 3334, total_ligne: 10002, montant_vendu: 9333, quantite_rendue: 1 }),
        ],
      } as never);

      const caseEcran = await screen.findByRole('checkbox', { name: /Écran/ });
      expect(caseEcran).toHaveAccessibleName(/facturé : 3 pour 9\s333\sFCFA après remise sur le total.*déjà rendu : 1/);
      fireEvent.click(caseEcran);
      const quantite = await screen.findByLabelText('Quantité retournée');
      expect(quantite).toHaveAttribute('max', '2');
      fireEvent.change(quantite, { target: { value: '2' } });
      await waitFor(() => expect(resume()).toHaveTextContent(/6\s222\sFCFA/));

      fireEvent.change(quantite, { target: { value: '3' } });
      fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le retour' }));
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('« Écran » : 2 au plus (facturé 3, déjà rendu 1).')
      );
      expect(retourService.create).not.toHaveBeenCalled();
    });

    it('ne laisse pas cocher une ligne déjà toute rendue, et dit pourquoi', async () => {
      await ouvrirFacture({
        ...factureDeuxPrix,
        lignes: [factureDeuxPrix.lignes[0], { ...factureDeuxPrix.lignes[1], quantite_rendue: 1 }],
      });

      const soldee = await screen.findByRole('checkbox', { name: /ligne 2/ });
      expect(soldee).toBeDisabled();
      expect(soldee).toHaveAccessibleName(/Tout est déjà rendu : plus rien à retourner sur cette ligne/);
      expect(screen.getByRole('checkbox', { name: /ligne 1/ })).toBeEnabled();
    });

    it('annonce une facture sans produit retournable', async () => {
      await ouvrirFacture({
        ...factureDeuxPrix,
        lignes: [factureDeuxPrix.lignes[2]],
      });

      expect(await screen.findByText('Cette facture ne comporte aucun produit retournable')).toBeInTheDocument();
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    });
  });

  // Lot 05-C : l'article rentre dans la boutique où le client le rapporte, et
  // un remboursement en espèces sort de son tiroir — la boutique se choisit
  // à la création du retour, proposée comme le serveur la choisirait.
  describe('lot 05-C : la boutique du retour', () => {
    const factureSouris = {
      id: 41,
      numero_facture: 'FAC-2026-00041',
      client_nom: 'KONE',
      tiers_id: 5,
      date_facture: '2026-12-01',
      statut: 'payee',
      total: 5000,
      location_id: 1,
      lignes: [
        {
          id: 401,
          facture_id: 41,
          produit_id: 7,
          produit_nom: 'Souris',
          produit_reference: 'SOU-01',
          quantite: 1,
          prix_unitaire: 5000,
          total_ligne: 5000,
          montant_vendu: 5000,
          quantite_rendue: 0,
        },
      ],
    };

    const ouvrirEtCocher = async (facture: typeof factureSouris) => {
      (factureService.getAll as ReturnType<typeof vi.fn>).mockResolvedValue({
        data: [{ id: facture.id, numero_facture: facture.numero_facture, client_nom: 'KONE', total: facture.total, statut: 'payee' }],
      });
      (factureService.getById as ReturnType<typeof vi.fn>).mockResolvedValue(facture);
      (retourService.create as ReturnType<typeof vi.fn>).mockResolvedValue({ data: { numero_retour: 'RET-2026-00005' } });
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Nouveau retour' }));
      fireEvent.change(await screen.findByPlaceholderText('Rechercher une facture (numéro ou client)…'), {
        target: { value: 'FAC' },
      });
      fireEvent.click(await screen.findByRole('option'));
      fireEvent.click(await screen.findByRole('checkbox', { name: /Souris/ }));
    };

    const enregistrer = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le retour' }));
      await waitFor(() => expect(retourService.create).toHaveBeenCalledTimes(1));
      return (retourService.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as { location_id?: number };
    };

    it('propose la boutique par défaut de l’utilisateur, dit où la facture a été vendue et envoie la boutique', async () => {
      (ventesService.getLocations as ReturnType<typeof vi.fn>).mockResolvedValue({
        data: [{ ...VRIDI, est_defaut: true }, PLATEAU],
      });
      await ouvrirEtCocher(factureSouris);

      expect(await screen.findByText(/, vendue à Plateau/)).toBeInTheDocument();
      const boutique = screen.getByRole('combobox', { name: 'Boutique du retour' });
      expect(boutique).toHaveTextContent('Vridi (MAG-2)');
      expect(boutique).toHaveAccessibleDescription(
        'L’article y rentre en stock à l’approbation ; un remboursement en espèces sort de son tiroir'
      );

      expect((await enregistrer()).location_id).toBe(2);
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          'Retour RET-2026-00005 enregistré à Vridi : le stock y sera réintégré à l’approbation.'
        )
      );
    });

    it('sans boutique par défaut, propose la boutique de la vente plutôt que la principale', async () => {
      (ventesService.getLocations as ReturnType<typeof vi.fn>).mockResolvedValue({ data: [PLATEAU, VRIDI] });
      await ouvrirEtCocher({ ...factureSouris, location_id: 2 });

      expect(await screen.findByRole('combobox', { name: 'Boutique du retour' })).toHaveTextContent('Vridi (MAG-2)');
      expect((await enregistrer()).location_id).toBe(2);
    });

    it('une seule boutique : rien à choisir, le retour y est enregistré', async () => {
      await ouvrirEtCocher(factureSouris);

      expect(screen.queryByRole('combobox', { name: 'Boutique du retour' })).not.toBeInTheDocument();
      expect(screen.queryByText(/vendue à/)).not.toBeInTheDocument();
      expect((await enregistrer()).location_id).toBe(1);
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          'Retour RET-2026-00005 enregistré : le stock sera réintégré à l’approbation.'
        )
      );
    });

    it('le détail dit où le retour a été rapporté, et où une ligne est rentrée quand c’est ailleurs', async () => {
      const ligneRetour = {
        id: 1,
        produit_nom: 'Souris',
        produit_reference: 'SOU-01',
        numero_facture: 'FAC-2026-00041',
        quantite: 1,
        prix_unitaire: 5000,
        total_ligne: 5000,
        raison: 'Produit défectueux',
      };
      (retourService.getById as ReturnType<typeof vi.fn>).mockResolvedValue({
        ...mockRetours[1],
        boutique_nom: 'Vridi',
        lignes: [{ ...ligneRetour, emplacement_nom: 'Plateau' }],
      });
      renderPage();
      fireEvent.click((await screen.findAllByRole('button', { name: 'Voir le retour RET-2026-00002' }))[0]);

      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText(/rapporté à Vridi/)).toBeInTheDocument();
      expect(await within(dialog).findByRole('columnheader', { name: 'Rentré à' })).toBeInTheDocument();
      expect(within(dialog).getByRole('cell', { name: 'Plateau' })).toBeInTheDocument();
    });

    it('une ligne rentrée dans la boutique du retour ne répète pas le lieu', async () => {
      (retourService.getById as ReturnType<typeof vi.fn>).mockResolvedValue({
        ...mockRetours[1],
        boutique_nom: 'Vridi',
        lignes: [
          {
            id: 1,
            produit_nom: 'Souris',
            produit_reference: 'SOU-01',
            numero_facture: 'FAC-2026-00041',
            quantite: 1,
            prix_unitaire: 5000,
            total_ligne: 5000,
            raison: 'Produit défectueux',
            emplacement_nom: 'Vridi',
          },
        ],
      });
      renderPage();
      fireEvent.click((await screen.findAllByRole('button', { name: 'Voir le retour RET-2026-00002' }))[0]);

      const dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByText('Produit défectueux')).toBeInTheDocument();
      expect(within(dialog).queryByRole('columnheader', { name: 'Rentré à' })).not.toBeInTheDocument();
    });
  });

  // Lot 05-C/2 : l'article rendu défectueux ne repart pas en rayon — chaque
  // ligne dit son état, le motif le propose, la fiche et l'approbation le
  // disent.
  describe('lot 05-C/2 : l’état de l’article rendu', () => {
    const factureCartons = {
      id: 51,
      numero_facture: 'FAC-2026-00051',
      client_nom: 'KONE',
      tiers_id: 5,
      date_facture: '2026-12-01',
      statut: 'payee',
      total: 15000,
      location_id: 1,
      lignes: [
        {
          id: 501,
          facture_id: 51,
          produit_id: 9,
          produit_nom: 'Carton de papier',
          produit_reference: 'PAP-01',
          quantite: 3,
          prix_unitaire: 5000,
          total_ligne: 15000,
          montant_vendu: 15000,
          quantite_rendue: 0,
        },
      ],
    };

    const ouvrir = async () => {
      (factureService.getAll as ReturnType<typeof vi.fn>).mockResolvedValue({
        data: [{ id: 51, numero_facture: 'FAC-2026-00051', client_nom: 'KONE', total: 15000, statut: 'payee' }],
      });
      (factureService.getById as ReturnType<typeof vi.fn>).mockResolvedValue(factureCartons);
      (retourService.create as ReturnType<typeof vi.fn>).mockResolvedValue({ data: { numero_retour: 'RET-2026-00006' } });
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Nouveau retour' }));
      fireEvent.change(await screen.findByPlaceholderText('Rechercher une facture (numéro ou client)…'), {
        target: { value: 'FAC' },
      });
      fireEvent.click(await screen.findByRole('option'));
      fireEvent.click(await screen.findByRole('checkbox', { name: /Carton de papier/ }));
    };

    it('le motif propose l’état, la ligne le dit et l’envoie ; un autre motif remet en rayon', async () => {
      await ouvrir();

      const etat = await screen.findByRole('radiogroup', { name: 'État de l’article Carton de papier' });
      expect(within(etat).getByRole('radio', { name: 'Défectueux' })).toHaveAttribute('aria-checked', 'true');
      expect(etat).toHaveAccessibleDescription('Rangé à l’approbation dans « Défectueux · Plateau », hors de la vente');

      fireEvent.click(within(etat).getByRole('radio', { name: 'Bon état' }));
      expect(etat).toHaveAccessibleDescription('Remis en rayon à l’approbation');
      fireEvent.click(within(etat).getByRole('radio', { name: 'Défectueux' }));
      fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le retour' }));
      await waitFor(() => expect(retourService.create).toHaveBeenCalledTimes(1));
      expect((retourService.create as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({
        lignes: [{ document_ligne_id: 501, quantite: 1, etat: 'defectueux' }],
      });
    });

    it('changer le motif pour « Le client a changé d’avis » repasse la ligne en bon état', async () => {
      // jsdom n'a ni capture de pointeur ni défilement : la liste Radix en a besoin pour s'ouvrir.
      const proto = Element.prototype as unknown as Record<string, unknown>;
      proto.hasPointerCapture ??= () => false;
      proto.releasePointerCapture ??= () => undefined;
      proto.scrollIntoView ??= () => undefined;
      await ouvrir();

      fireEvent.pointerDown(screen.getByRole('combobox', { name: 'Motif' }), { button: 0, ctrlKey: false, pointerType: 'mouse' });
      fireEvent.click(await screen.findByRole('option', { name: 'Le client a changé d’avis' }));
      const etat = screen.getByRole('radiogroup', { name: 'État de l’article Carton de papier' });
      expect(within(etat).getByRole('radio', { name: 'Bon état' })).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'Enregistrer le retour' }));
      await waitFor(() => expect(retourService.create).toHaveBeenCalledTimes(1));
      expect((retourService.create as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({
        lignes: [{ raison: 'Le client a changé d’avis', etat: 'revendable' }],
      });
    });

    it('la fiche montre l’état des lignes et l’approbation dit où va l’article défectueux', async () => {
      confirmMock.mockResolvedValue(false);
      (retourService.getById as ReturnType<typeof vi.fn>).mockResolvedValue({
        ...mockRetours[0],
        boutique_nom: 'Plateau',
        lignes: [
          {
            id: 1,
            produit_nom: 'Carton de papier',
            produit_reference: 'PAP-01',
            numero_facture: 'FAC-2026-00051',
            quantite: 2,
            prix_unitaire: 5000,
            total_ligne: 10000,
            raison: 'Le client a changé d’avis',
            etat: 'revendable',
          },
          {
            id: 2,
            produit_nom: 'Carton de papier',
            produit_reference: 'PAP-01',
            numero_facture: 'FAC-2026-00051',
            quantite: 1,
            prix_unitaire: 5000,
            total_ligne: 5000,
            raison: 'Produit défectueux',
            etat: 'defectueux',
          },
        ],
      });
      renderPage();
      fireEvent.click((await screen.findAllByRole('button', { name: 'Voir le retour RET-2026-00001' }))[0]);

      const dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByRole('columnheader', { name: 'État' })).toBeInTheDocument();
      expect(within(dialog).getByRole('cell', { name: 'Défectueux' })).toBeInTheDocument();
      expect(within(dialog).getByRole('cell', { name: 'Bon état' })).toBeInTheDocument();
      expect(within(dialog).queryByRole('columnheader', { name: 'Rentré à' })).not.toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Approuver et remettre en stock' }));
      await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
      expect(confirmMock.mock.calls[0][0].description).toBe(
        'Les produits en bon état du retour RET-2026-00001 seront remis en rayon ; l’article défectueux sera rangé dans « Défectueux · Plateau », hors de la vente. Pour créditer ou rembourser le client (125 000 FCFA), créez ensuite son avoir.'
      );
      expect(retourService.updateStatut).not.toHaveBeenCalled();
    });

    it('depuis la liste, un retour tout défectueux annonce que ses articles iront dans « Défectueux »', async () => {
      confirmMock.mockResolvedValue(false);
      (retourService.getAll as ReturnType<typeof vi.fn>).mockResolvedValue({
        data: [{ ...mockRetours[0], boutique_nom: 'Plateau', articles: 3, articles_defectueux: 3 }],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      });
      renderPage();

      fireEvent.click((await screen.findAllByRole('button', { name: /^Approuver/ }))[0]);
      await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
      expect(confirmMock.mock.calls[0][0].description).toMatch(
        /^Les articles du retour RET-2026-00001 seront rangés dans « Défectueux · Plateau », hors de la vente\./
      );
    });

    it('sans ligne défectueuse, la fiche n’a pas de colonne « État »', async () => {
      (retourService.getById as ReturnType<typeof vi.fn>).mockResolvedValue({
        ...mockRetours[1],
        boutique_nom: 'Plateau',
        lignes: [
          {
            id: 1,
            produit_nom: 'Souris',
            produit_reference: 'SOU-01',
            numero_facture: 'FAC-2026-00041',
            quantite: 1,
            prix_unitaire: 5000,
            total_ligne: 5000,
            raison: 'Le client a changé d’avis',
            etat: 'revendable',
            emplacement_nom: 'Plateau',
          },
        ],
      });
      renderPage();
      fireEvent.click((await screen.findAllByRole('button', { name: 'Voir le retour RET-2026-00002' }))[0]);

      const dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByText('Le client a changé d’avis')).toBeInTheDocument();
      expect(within(dialog).queryByRole('columnheader', { name: 'État' })).not.toBeInTheDocument();
    });

    // Lot 4 : sur téléphone, une carte par ligne du retour — montant, état,
    // lieu où la ligne est rentrée et motif restent lisibles sans défiler.
    it('lot 4 : le détail d’un retour donne une carte par ligne, avec montant, état, lieu et motif', async () => {
      (retourService.getById as ReturnType<typeof vi.fn>).mockResolvedValue({
        ...mockRetours[1],
        boutique_nom: 'Vridi',
        lignes: [
          {
            id: 1,
            produit_nom: 'Souris sans fil ergonomique',
            produit_reference: 'SOU-01',
            numero_facture: 'FAC-2026-00041',
            quantite: 2,
            prix_unitaire: 5000,
            total_ligne: 10000,
            raison: 'Le client a changé d’avis',
            etat: 'revendable',
            emplacement_nom: 'Plateau',
          },
          {
            id: 2,
            produit_nom: 'Clavier',
            produit_reference: null,
            numero_facture: 'FAC-2026-00041',
            quantite: 1,
            prix_unitaire: 30000,
            total_ligne: 30000,
            raison: null,
            etat: 'defectueux',
            emplacement_nom: 'Défectueux · Vridi',
          },
        ],
      });
      renderPage();
      fireEvent.click((await screen.findAllByRole('button', { name: 'Voir le retour RET-2026-00002' }))[0]);

      const dialog = await screen.findByRole('dialog');
      await within(dialog).findByRole('table', { name: 'Produits du retour RET-2026-00002' });
      const cards = within(dialog).getAllByRole('article');
      expect(cards).toHaveLength(2);
      const valeur = (card: HTMLElement, label: string) =>
        within(card).getByText(label, { selector: 'dt' }).nextElementSibling as HTMLElement;

      const [souris, clavier] = cards;
      expect(within(souris).getByRole('heading', { level: 3 })).toHaveTextContent('Souris sans fil ergonomique');
      expect(valeur(souris, 'Référence')).toHaveTextContent('SOU-01');
      expect(valeur(souris, 'Facture')).toHaveTextContent('FAC-2026-00041');
      expect(valeur(souris, 'Quantité')).toHaveTextContent(/^2$/);
      expect(valeur(souris, 'Montant')).toHaveTextContent(/^10\s000\s/);
      expect(valeur(souris, 'État')).toHaveTextContent('Bon état');
      expect(valeur(souris, 'Rentré à')).toHaveTextContent('Plateau');
      expect(within(souris).getByText(/^Motif : Le client a changé d’avis$/)).toBeInTheDocument();

      expect(valeur(clavier, 'Montant')).toHaveTextContent(/^30\s000\s/);
      expect(valeur(clavier, 'État')).toHaveTextContent('Défectueux');
      // Sans référence ni motif : pas de ligne vide.
      expect(within(clavier).queryByText('Référence', { selector: 'dt' })).not.toBeInTheDocument();
      expect(within(clavier).queryByText(/^Motif/)).not.toBeInTheDocument();
    });
  });
});
