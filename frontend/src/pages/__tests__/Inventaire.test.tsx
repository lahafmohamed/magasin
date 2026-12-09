import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Inventaire from '../Inventaire';

const auth = vi.hoisted(() => ({ role: 'admin', emplacementDefautId: null as number | null }));

vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'test', role: auth.role, emplacement_defaut_id: auth.emplacementDefautId },
  }),
  useOptionalAuth: () => ({
    user: { id: 1, username: 'test', role: auth.role, emplacement_defaut_id: auth.emplacementDefautId },
  }),
}));

vi.mock('../../services/api', () => ({
  produitService: {
    addStockMovement: vi.fn(),
    getById: vi.fn(),
    getAll: vi.fn(),
    getStockByCategory: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    getStockHistory: vi.fn(),
    getPurchaseInfo: vi.fn(),
    corrigerCout: vi.fn(),
  },
  stockLocationService: { getAll: vi.fn(), getStockLevels: vi.fn() },
  caisseService: { getMagasins: vi.fn() },
  tiersService: { getAll: vi.fn() },
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

vi.mock('@/utils/csv', () => ({ downloadCsv: vi.fn() }));
import { downloadCsv } from '@/utils/csv';
import { toast } from 'sonner';

const confirmMock = vi.fn();
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirmMock }));

import { caisseService, produitService, stockLocationService, tiersService } from '../../services/api';

const LOCATIONS = [
  { id: 1, code: 'DEP-VRD', nom: 'Dépôt Vridi', actif: true, est_principal: true, location_type: 'depot' },
  { id: 2, code: 'MAG-PLT', nom: 'Hitek Plateau', actif: true, est_principal: false, location_type: 'magasin' },
];

const PRODUITS = [
  {
    id: 10,
    reference: 'CLV-001',
    nom: 'Clavier USB',
    code_barre: null,
    description: null,
    categorie: 'Périphériques',
    prix_achat: '5000.00',
    prix_vente: '8000.00',
    stock: 4,
    stock_min: 5,
  },
];

const renderPage = (url = '/inventaire') =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Inventaire />
    </MemoryRouter>
  );

describe('Inventaire', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.role = 'admin';
    auth.emplacementDefautId = null;
    vi.mocked(stockLocationService.getAll).mockResolvedValue(LOCATIONS);
    vi.mocked(produitService.getAll).mockResolvedValue({
      data: PRODUITS,
      pagination: { total: 1, totalPages: 1 },
    });
    vi.mocked(produitService.getStockByCategory).mockResolvedValue([{ categorie: 'Périphériques' }]);
    vi.mocked(caisseService.getMagasins).mockResolvedValue([{ id: 7, location_id: 2, nom: 'Hitek Plateau' }]);
    vi.mocked(stockLocationService.getStockLevels).mockResolvedValue([{ produit_id: 10, quantite: 4 }]);
    vi.mocked(produitService.addStockMovement).mockResolvedValue({ stock: 2 });
  });

  it('shows stock, low-stock words and the cost column to a manager', async () => {
    auth.role = 'manager';
    renderPage();

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: /Nouveau produit/ })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Marge' })).toBeInTheDocument();
    // Stock 4 ≤ stock minimum 5 : le mot, pas seulement la couleur.
    expect(screen.getAllByText('Stock bas').length).toBeGreaterThan(0);
    // Responsable : vue « Tous les emplacements » par défaut.
    expect(vi.mocked(produitService.getAll).mock.calls[0][7]).toBeUndefined();
  });

  it('hides write controls and costs from shop staff and opens on their own shop', async () => {
    auth.role = 'magasin_staff';
    renderPage();

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: /Nouveau produit/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Sélectionner Clavier USB')).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Marge' })).not.toBeInTheDocument();
    // Emplacement par défaut = le magasin de la caisse (location 2).
    const calls = vi.mocked(produitService.getAll).mock.calls;
    expect(calls[calls.length - 1]?.[7]).toBe(2);
  });

  it('previews the adjustment, blocks a withdrawal beyond stock and requires a motif', async () => {
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getAllByLabelText('Sélectionner Clavier USB').length).toBeGreaterThan(0));
    await user.click(screen.getAllByLabelText('Sélectionner Clavier USB')[0]);
    await user.click(screen.getByRole('button', { name: 'Ajuster le stock' }));

    const dialog = await screen.findByRole('dialog');
    // Stock lu à l'emplacement choisi (le principal : la liste montre tous les emplacements).
    await waitFor(() => expect(stockLocationService.getStockLevels).toHaveBeenCalledWith(1));

    await user.click(within(dialog).getByRole('radio', { name: /Retirer/ }));
    await user.type(within(dialog).getByLabelText(/Quantité à retirer/), '10');
    expect(await within(dialog).findByText('Seulement 4 en stock')).toBeInTheDocument();

    // Lot 12-D : le motif se choisit dans une liste, il est obligatoire.
    await user.click(within(dialog).getByRole('button', { name: 'Ajuster le stock' }));
    expect(await within(dialog).findByText('Choisissez le motif de l’ajustement.')).toBeInTheDocument();
    expect(produitService.addStockMovement).not.toHaveBeenCalled();
    // Un retrait ne propose pas « Article retrouvé ».
    expect(within(dialog).queryByRole('radio', { name: 'Article retrouvé' })).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('radio', { name: 'Casse' }));
    await user.click(within(dialog).getByRole('button', { name: 'Ajuster le stock' }));
    expect(await within(dialog).findByText(/rendrait le stock de « Clavier USB » négatif/)).toBeInTheDocument();
    expect(produitService.addStockMovement).not.toHaveBeenCalled();

    // Aperçu 4 → 2, puis une perte tracée avec son motif et sa précision.
    await user.clear(within(dialog).getByLabelText(/Quantité à retirer/));
    await user.type(within(dialog).getByLabelText(/Quantité à retirer/), '2');
    expect(within(dialog).getByText('Clavier USB').closest('li')).toHaveTextContent(/4.*2/);
    await user.type(within(dialog).getByLabelText(/Précision/), 'Casse en rayon');
    await user.click(within(dialog).getByRole('button', { name: 'Ajuster le stock' }));

    await waitFor(() =>
      expect(produitService.addStockMovement).toHaveBeenCalledWith(10, {
        type_mouvement: 'perte',
        quantite: -2,
        location_id: 1,
        motif_code: 'casse',
        raison: 'Casse en rayon',
      })
    );
    // Parcours complet au clavier (une trentaine de frappes) : sous la charge de
    // la suite entière il dépasse le délai par défaut de 5 s.
  }, 20_000);

  it('lot 15-A : l’export donne le coût moyen et la valeur au coût du site filtré', async () => {
    const user = userEvent.setup();
    vi.mocked(produitService.getAll).mockResolvedValue({
      data: [{ ...PRODUITS[0], stock: 22, prix_achat: '4000.00', cout_moyen: 1590.91, valeur_stock: 35000.02 }],
      pagination: { total: 1, totalPages: 1 },
    });
    renderPage('/inventaire?location_id=1');
    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));

    await user.click(screen.getByRole('button', { name: /Exporter en CSV/ }));
    await waitFor(() => expect(downloadCsv).toHaveBeenCalled());
    const [, headers, lines] = vi.mocked(downloadCsv).mock.calls[0] as [string, string[], unknown[][]];
    expect(headers).toContain('Coût moyen');
    expect(headers).toContain('Valeur au coût');
    expect(headers).not.toContain('Prix d’achat');
    const ligne = Object.fromEntries(headers.map((h, i) => [h, lines[0][i]]));
    // Le coût du site (1 590,91), pas le prix d'achat du dernier site modifié (4 000).
    // Lot 12-F : des nombres, pour qu'Excel les additionne (virgule décimale à l'écriture).
    expect(ligne['Coût moyen']).toBe(1590.91);
    expect(ligne['Valeur au coût']).toBe(35000.02);
    expect(ligne['Stock']).toBe(22);
  });

  it('lot 12-A : « Fixer à » envoie le stock voulu et le stock lu ; stock changé → relu au serveur', async () => {
    const user = userEvent.setup();
    vi.mocked(produitService.addStockMovement).mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          success: false,
          error: 'Le stock de « Clavier USB » à Dépôt Vridi est passé de 4 à 3 depuis l’ouverture de la fenêtre : vérifiez ce nouveau stock, puis recommencez.',
          code: 'STOCK_MODIFIE',
          stock_actuel: 3,
        },
      },
    });
    // La liste est filtrée sur le dépôt : le stock affiché vient de la liste.
    renderPage('/inventaire?location_id=1');

    await waitFor(() => expect(screen.getAllByLabelText('Sélectionner Clavier USB').length).toBeGreaterThan(0));
    await user.click(screen.getAllByLabelText('Sélectionner Clavier USB')[0]);
    await user.click(screen.getByRole('button', { name: 'Ajuster le stock' }));
    const dialog = await screen.findByRole('dialog');
    expect(stockLocationService.getStockLevels).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('radio', { name: /Fixer à/ }));
    await user.type(within(dialog).getByLabelText(/Nouveau stock/), '2');
    await user.click(within(dialog).getByRole('radio', { name: 'Erreur de saisie' }));
    await user.type(within(dialog).getByLabelText(/Précision/), 'Recomptage');
    // Une vente est passée : le serveur a 3.
    vi.mocked(stockLocationService.getStockLevels).mockResolvedValue([{ produit_id: 10, quantite: 3 }]);
    await user.click(within(dialog).getByRole('button', { name: 'Ajuster le stock' }));

    await waitFor(() =>
      expect(produitService.addStockMovement).toHaveBeenCalledWith(10, {
        type_mouvement: 'ajustement',
        fixer_a: 2,
        stock_lu: 4,
        location_id: 1,
        motif_code: 'erreur',
        raison: 'Recomptage',
      })
    );
    expect(await within(dialog).findByText(/est passé de 4 à 3/)).toBeInTheDocument();
    // Le stock est relu au serveur : l'aperçu repart du vrai chiffre.
    await waitFor(() => expect(stockLocationService.getStockLevels).toHaveBeenCalledWith(1));
    await waitFor(() => expect(within(dialog).getByText('Clavier USB').closest('li')).toHaveTextContent(/3.*2/));
  }, 20_000);

  it('lot 12-A : inventaire en cours → le refus nomme l’inventaire et y mène', async () => {
    const user = userEvent.setup();
    vi.mocked(produitService.addStockMovement).mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          success: false,
          error: 'Inventaire INV-2026-00003 en cours à Dépôt Vridi : corrigez le comptage de « Clavier USB » dans l’inventaire, l’écart sera appliqué à sa validation.',
          code: 'INVENTAIRE_EN_COURS',
          inventaire_id: 3,
          inventaire_numero: 'INV-2026-00003',
        },
      },
    });
    renderPage();

    await waitFor(() => expect(screen.getAllByLabelText('Sélectionner Clavier USB').length).toBeGreaterThan(0));
    await user.click(screen.getAllByLabelText('Sélectionner Clavier USB')[0]);
    await user.click(screen.getByRole('button', { name: 'Ajuster le stock' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(stockLocationService.getStockLevels).toHaveBeenCalledWith(1));

    await user.click(within(dialog).getByRole('radio', { name: /Retirer/ }));
    await user.type(within(dialog).getByLabelText(/Quantité à retirer/), '1');
    await user.click(within(dialog).getByRole('radio', { name: 'Casse' }));
    await user.click(within(dialog).getByRole('button', { name: 'Ajuster le stock' }));

    const alerte = await within(dialog).findByRole('alert');
    expect(alerte).toHaveTextContent(/Inventaire INV-2026-00003 en cours/);
    expect(within(alerte).getByRole('link', { name: 'Ouvrir l’inventaire INV-2026-00003' })).toHaveAttribute(
      'href',
      '/inventaire-physique/3'
    );
  }, 20_000);

  it('opens filtered on the location and low stock carried by a dashboard link', async () => {
    auth.role = 'manager';
    renderPage('/inventaire?low_stock=true&location_id=1');

    await waitFor(() => {
      const calls = vi.mocked(produitService.getAll).mock.calls;
      const last = calls[calls.length - 1];
      expect(last?.[2]).toBe(true); // stock bas
      expect(last?.[7]).toBe(1); // Dépôt Vridi
    });
    expect(screen.getByRole('button', { name: /Stock bas/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows the error state instead of an empty catalogue when loading fails', async () => {
    vi.mocked(produitService.getAll).mockRejectedValue(new Error('réseau'));
    renderPage();

    expect(await screen.findByText('Impossible de charger les produits')).toBeInTheDocument();
    expect(screen.queryByText('Aucun produit dans le catalogue')).not.toBeInTheDocument();
  });

  it('shows the depot quantities only: no sale price, no purchase info (E2)', async () => {
    auth.role = 'depot_staff';
    renderPage();

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    expect(screen.queryByRole('columnheader', { name: /Prix de vente/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Prix de vente')).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Marge' })).not.toBeInTheDocument();
    expect((document.body.textContent ?? '').replace(/[\u00A0\u202F]/g, ' ')).not.toMatch(/FCFA|8 000/);
    // La référence n'ouvre plus « Informations d’achat » (prix d'achat, meilleur client).
    expect(screen.queryByRole('button', { name: /informations d’achat/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Produits et niveaux de stock/)).toBeInTheDocument();
    // Créer un produit, c'est fixer son prix : réservé aux responsables (E2).
    expect(screen.queryByRole('button', { name: /Nouveau produit/ })).not.toBeInTheDocument();
    // Il garde ses actions de stock.
    expect(screen.getAllByRole('button', { name: 'Actions pour Clavier USB' }).length).toBeGreaterThan(0);
  });

  it('lot 12-D : le dépôt compte dans un inventaire, il n’ajuste plus le stock', async () => {
    const user = userEvent.setup();
    auth.role = 'depot_staff';
    renderPage();

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: 'Ajuster le stock' })).not.toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Actions pour Clavier USB' })[0]);
    await screen.findByRole('menuitem', { name: /Modifier le produit/ });
    expect(screen.queryByRole('menuitem', { name: /Ajuster le stock/ })).not.toBeInTheDocument();
  });

  it('keeps sale prices for shop staff and purchase info for a manager', async () => {
    auth.role = 'manager';
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    expect(screen.getByRole('columnheader', { name: /Prix de vente/ })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /informations d’achat/i }).length).toBeGreaterThan(0);
  });

  // Lot 4 : « Derniers achats » (cinq colonnes) devient une carte par achat sur
  // téléphone — document, fournisseur, quantité et prix lisibles sans défiler.
  it('lot 4 : les derniers achats en tableau et, sur téléphone, une carte par achat', async () => {
    const user = userEvent.setup();
    auth.role = 'manager';
    vi.mocked(produitService.getPurchaseInfo).mockResolvedValue({
      default_supplier: null,
      prix_achat: 5000,
      price_stats: { total_achats: 2, prix_min: 4800, prix_max: 5000, prix_moyen: 4900 },
      recent_purchase: null,
      purchase_history: [
        { fournisseur: 'Bureau Pro', numero: 'REC-2026-00012', date: '2026-11-20', prix_unitaire: 5000, quantite: '12', source: 'reception' },
        { fournisseur: null, numero: null, date: '2026-10-02', prix_unitaire: 4800, quantite: 3, source: 'facture' },
      ],
      top_buyer: null,
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole('button', { name: /informations d’achat/i })[0]);

    const dialog = await screen.findByRole('dialog');
    const table = await within(dialog).findByRole('table', { name: 'Derniers achats' });
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
      'Date',
      'Fournisseur',
      'Document',
      'Quantité',
      'Prix unitaire',
    ]);

    const cards = within(dialog).getAllByRole('article');
    expect(cards).toHaveLength(2);
    const valeur = (card: HTMLElement, label: string) =>
      within(card).getByText(label, { selector: 'dt' }).nextElementSibling as HTMLElement;
    expect(within(cards[0]).getByRole('heading', { level: 3 })).toHaveTextContent('REC-2026-00012');
    expect(valeur(cards[0], 'Document')).toHaveTextContent('Réception');
    expect(valeur(cards[0], 'Fournisseur')).toHaveTextContent('Bureau Pro');
    expect(valeur(cards[0], 'Quantité')).toHaveTextContent(/^12$/);
    expect(valeur(cards[0], 'Prix unitaire')).toHaveTextContent(/^5\s000\s/);
    // Sans numéro : la nature de la pièce sert de titre, pas de ligne « Document » vide.
    expect(within(cards[1]).getByRole('heading', { level: 3 })).toHaveTextContent('Facture fournisseur');
    expect(within(cards[1]).queryByText('Document', { selector: 'dt' })).not.toBeInTheDocument();
    expect(valeur(cards[1], 'Fournisseur')).toHaveTextContent('—');
  });

  it('never shows nor sends prices in the depot product form', async () => {
    const user = userEvent.setup();
    auth.role = 'depot_staff';
    vi.mocked(produitService.update).mockResolvedValue(undefined);
    vi.mocked(produitService.getById).mockResolvedValue({
      ...PRODUITS[0],
      prix_achat: 5000,
      prix_vente: 8000,
      fournisseur_id: null,
    } as unknown as Awaited<ReturnType<typeof produitService.getById>>);
    vi.mocked(tiersService.getAll).mockResolvedValue([]);
    renderPage();

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole('button', { name: 'Actions pour Clavier USB' })[0]);
    await user.click(await screen.findByRole('menuitem', { name: /Modifier le produit/ }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(/Prix de vente/)).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Prix d’achat/)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/Les prix sont fixés par un gérant/)).toBeInTheDocument();

    await user.type(within(dialog).getByLabelText(/Description/), 'Rangé en réserve');
    await user.click(within(dialog).getByRole('button', { name: /Enregistrer/ }));
    await waitFor(() => expect(produitService.update).toHaveBeenCalled());
    const payload = vi.mocked(produitService.update).mock.calls[0][1] as Record<string, unknown>;
    // L'API peut masquer les prix au dépôt : renvoyer 0 effacerait le vrai prix.
    expect(payload).not.toHaveProperty('prix_vente');
    expect(payload).not.toHaveProperty('prix_achat');
  });

  const ouvrirFiche = async (user: ReturnType<typeof userEvent.setup>) => {
    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole('button', { name: 'Actions pour Clavier USB' })[0]);
    await user.click(await screen.findByRole('menuitem', { name: /Modifier le produit/ }));
    return screen.findByRole('dialog');
  };

  it('lot 10-B : la fiche n’envoie que ce qui a changé, avec la date lue à l’ouverture', async () => {
    const user = userEvent.setup();
    auth.role = 'manager';
    vi.mocked(produitService.getAll).mockResolvedValue({
      data: [{ ...PRODUITS[0], prix_achat: '127688.89', updated_at: '2026-12-05T10:00:00.123Z', cout_modifiable: false }],
      pagination: { total: 1, totalPages: 1 },
    });
    vi.mocked(produitService.getById).mockResolvedValue({ ...PRODUITS[0], fournisseur_id: null } as never);
    vi.mocked(produitService.update).mockResolvedValue(undefined);
    vi.mocked(tiersService.getAll).mockResolvedValue([]);
    renderPage();
    const dialog = await ouvrirFiche(user);

    // Stock valorisé : le coût se lit, il ne se saisit plus.
    expect(within(dialog).queryByLabelText(/Prix d’achat/)).not.toBeInTheDocument();
    expect(within(dialog).getByText('Coût moyen')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Corriger le coût' })).toBeInTheDocument();

    await user.type(within(dialog).getByLabelText(/Description/), 'Touches silencieuses');
    await user.click(within(dialog).getByRole('button', { name: /Enregistrer/ }));
    await waitFor(() => expect(produitService.update).toHaveBeenCalled());
    const [id, payload, options] = vi.mocked(produitService.update).mock.calls[0];
    expect(id).toBe(10);
    expect(payload).toEqual({ description: 'Touches silencieuses' });
    expect(options).toEqual({ version: '2026-12-05T10:00:00.123Z' });
  });

  it('lot 10-B : prix de vente sous le coût signalé ; coût à renseigner dans la liste', async () => {
    const user = userEvent.setup();
    auth.role = 'manager';
    vi.mocked(produitService.getAll).mockResolvedValue({
      data: [{ ...PRODUITS[0], prix_achat: '0', cout_modifiable: true, cout_a_renseigner: true }],
      pagination: { total: 1, totalPages: 1 },
    });
    vi.mocked(produitService.getById).mockResolvedValue({ ...PRODUITS[0], fournisseur_id: null } as never);
    vi.mocked(tiersService.getAll).mockResolvedValue([]);
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Coût à renseigner').length).toBeGreaterThan(0));
    const dialog = await ouvrirFiche(user);
    expect(within(dialog).getByText(/Du stock est sans coût/)).toBeInTheDocument();

    const achat = within(dialog).getByLabelText(/Prix d’achat/);
    await user.clear(achat);
    await user.type(achat, '9000');
    expect(within(dialog).getByText(/Sous le coût \(9\s000\sFCFA\) : chaque vente perd de l’argent/)).toBeInTheDocument();
  });

  it('lot 10-B : « Corriger le coût » montre l’effet puis corrige avec un motif', async () => {
    const user = userEvent.setup();
    auth.role = 'manager';
    vi.mocked(produitService.getAll).mockResolvedValue({
      data: [{ ...PRODUITS[0], prix_achat: '10000', updated_at: '2026-12-05T10:00:00.000Z', cout_modifiable: false }],
      pagination: { total: 1, totalPages: 1 },
    });
    vi.mocked(produitService.getById).mockResolvedValue({ ...PRODUITS[0], fournisseur_id: null } as never);
    vi.mocked(tiersService.getAll).mockResolvedValue([]);
    const effet = {
      produit_id: 10, reference: 'CLV-001', nom: 'Clavier USB', quantite: 20, cout_avant: 10000, cout_apres: 1000,
      valeur_avant: 200000, valeur_apres: 20000, ecart: -180000, sites: [],
    };
    vi.mocked(produitService.corrigerCout).mockImplementation(async (_id, p) => ({ ...effet, apercu: Boolean(p.apercu) }));
    renderPage();
    const fiche = await ouvrirFiche(user);
    await user.click(within(fiche).getByRole('button', { name: 'Corriger le coût' }));

    const dialog = await screen.findByRole('dialog', { name: 'Corriger le coût' });
    await user.type(within(dialog).getByLabelText(/Nouveau coût unitaire/), '1000');
    expect(await within(dialog).findByText(/Valeur de 20 pièces/)).toBeInTheDocument();
    expect(within(dialog).getByText(/180\s000\sFCFA/)).toBeInTheDocument();
    expect(produitService.corrigerCout).toHaveBeenCalledWith(10, { cout: 1000, apercu: true });

    // Sans motif : rien n'est écrit.
    await user.click(within(dialog).getByRole('button', { name: 'Corriger le coût' }));
    expect(within(dialog).getByText(/Dites pourquoi le coût change/)).toBeInTheDocument();
    expect(produitService.corrigerCout).not.toHaveBeenCalledWith(10, expect.objectContaining({ motif: expect.anything() }));

    await user.type(within(dialog).getByLabelText(/Motif/), 'Faute de saisie');
    await user.click(within(dialog).getByRole('button', { name: 'Corriger le coût' }));
    await waitFor(() =>
      expect(produitService.corrigerCout).toHaveBeenCalledWith(10, { cout: 1000, motif: 'Faute de saisie' })
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Corriger le coût' })).not.toBeInTheDocument());
  });

  it('lot 15-C : l’historique donne la valeur et l’auteur ; une réévaluation n’affiche pas de quantité', async () => {
    const user = userEvent.setup();
    vi.mocked(produitService.getStockHistory).mockResolvedValue([
      {
        id: 2, type_mouvement: 'reevaluation', quantite: 0, stock_avant: 5, stock_apres: 5,
        raison: 'Coût corrigé à 1 600 F', location_id: 2, date_mouvement: '2026-12-05T10:00:00Z',
        valeur: 1500, utilisateur_nom: 'Awa Koné',
      },
      {
        id: 1, type_mouvement: 'vente', quantite: -3, stock_avant: 8, stock_apres: 5,
        raison: null, location_id: 2, date_mouvement: '2026-12-04T10:00:00Z', valeur: -3750, utilisateur_nom: 'Salif',
      },
    ]);
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole('button', { name: 'Actions pour Clavier USB' })[0]);
    await user.click(await screen.findByRole('menuitem', { name: /Historique du stock/ }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Réévaluation du coût')).toBeInTheDocument();
    expect(within(dialog).getByText(/Awa Koné/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Valeur : \+1 500/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Valeur : −3 750/)).toBeInTheDocument();
    // La réévaluation ne change pas la quantité : ni « 0 » ni « Stock : 5 → 5 ».
    expect(within(dialog).queryByText('Stock : 5 → 5')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Stock : 8 → 5')).toBeInTheDocument();
  });

  it.each(['magasin_staff', 'caissier', 'viewer', 'depot_staff'])(
    'lot 3 : %s lit l’historique sans valeur ni motif chiffré de réévaluation',
    async (role) => {
      auth.role = role;
      const user = userEvent.setup();
      // Même si une valeur ou un motif chiffré arrivait, l'écran ne les montre pas.
      vi.mocked(produitService.getStockHistory).mockResolvedValue([
        {
          id: 2, type_mouvement: 'reevaluation', quantite: 0, stock_avant: 5, stock_apres: 5,
          raison: 'Coût corrigé à 1 600 F : facture 9 999', location_id: 2, date_mouvement: '2026-12-05T10:00:00Z',
          valeur: 1500, utilisateur_nom: 'Awa Koné',
        },
        {
          id: 1, type_mouvement: 'vente', quantite: -3, stock_avant: 8, stock_apres: 5,
          raison: 'Vente au comptoir', location_id: 2, date_mouvement: '2026-12-04T10:00:00Z', valeur: -3750,
          utilisateur_nom: 'Salif',
        },
      ]);
      renderPage();
      await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
      await user.click(screen.getAllByRole('button', { name: 'Actions pour Clavier USB' })[0]);
      await user.click(await screen.findByRole('menuitem', { name: /Historique du stock/ }));
      const dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByText('Réévaluation du coût')).toBeInTheDocument();
      expect(within(dialog).queryByText(/Valeur :/)).not.toBeInTheDocument();
      // Espace ordinaire ou insécable (formateurs FR) entre les milliers.
      expect(within(dialog).queryByText(/1\s?600|9\s?999|1\s?500|3\s?750/)).not.toBeInTheDocument();
      // Le reste de l'historique ne bouge pas : quantités, auteur, motif d'une vente.
      expect(within(dialog).getByText('Stock : 8 → 5')).toBeInTheDocument();
      expect(within(dialog).getByText(/Motif : Vente au comptoir/)).toBeInTheDocument();
      expect(within(dialog).getByText(/Awa Koné/)).toBeInTheDocument();
    }
  );

  it('says « Non stocké ici » for a product never stocked at the chosen location', async () => {
    auth.role = 'depot_staff';
    vi.mocked(produitService.getAll).mockResolvedValue({
      data: [
        { ...PRODUITS[0], stock: 0, stocke_ici: false },
        { ...PRODUITS[0], id: 11, reference: 'SOU-001', nom: 'Souris sans fil', stock: 0, stocke_ici: true },
      ],
      pagination: { total: 2, totalPages: 1 },
    });
    renderPage('/inventaire?location_id=1');

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    const row = (name: string) => screen.getAllByText(name)[0].closest('tr') as HTMLElement;
    expect(within(row('Clavier USB')).getByText('Non stocké ici')).toBeInTheDocument();
    expect(within(row('Clavier USB')).queryByText('Rupture')).not.toBeInTheDocument();
    // Stocké ici et à zéro : c'est bien une rupture.
    expect(within(row('Souris sans fil')).getByText('Rupture')).toBeInTheDocument();
  });

  // Lot 05-C/2 : le « Défectueux » de chaque boutique se filtre à l'Inventaire.
  const DEFECTUEUX = {
    id: 5,
    code: 'DEF-MAG-PLT',
    nom: 'Défectueux · Hitek Plateau',
    actif: true,
    est_principal: false,
    location_type: 'defectueux',
    boutique_id: 2,
  };
  /** Les arguments du dernier `produitService.getAll` ([2] = « Stock bas », [7] = emplacement). */
  const dernierAppel = () => {
    const calls = vi.mocked(produitService.getAll).mock.calls;
    return calls[calls.length - 1];
  };

  it('lot 05-C/2 : filtré sur un Défectueux, la quantité seule — ni « Stock bas » ni sa puce', async () => {
    auth.role = 'manager';
    vi.mocked(stockLocationService.getAll).mockResolvedValue([...LOCATIONS, DEFECTUEUX]);
    renderPage('/inventaire?location_id=5');

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    // Stock 4 sous le minimum de 5 : dans une boutique, ce serait « Stock bas ».
    const ligne = screen.getAllByText('Clavier USB')[0].closest('tr') as HTMLElement;
    expect(within(ligne).getByText('4')).toBeInTheDocument();
    expect(within(ligne).queryByText('Stock bas')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Stock bas/ })).not.toBeInTheDocument();
    expect(dernierAppel()?.[2]).toBe(false);
    expect(dernierAppel()?.[7]).toBe(5);
  });

  it('lot 05-C/2 : un lien « Stock bas » vers un Défectueux ne filtre rien', async () => {
    auth.role = 'manager';
    vi.mocked(stockLocationService.getAll).mockResolvedValue([...LOCATIONS, DEFECTUEUX]);
    renderPage('/inventaire?location_id=5&low_stock=true');

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    await waitFor(() => expect(dernierAppel()?.[2]).toBe(false));
    expect(screen.queryByRole('button', { name: /Effacer les filtres/ })).not.toBeInTheDocument();
  });

  it('lot 05-C/2 : un Défectueux vide dit d’où viennent ses articles', async () => {
    auth.role = 'manager';
    vi.mocked(stockLocationService.getAll).mockResolvedValue([...LOCATIONS, DEFECTUEUX]);
    vi.mocked(produitService.getAll).mockResolvedValue({ data: [], pagination: { total: 0, totalPages: 0 } });
    renderPage('/inventaire?location_id=5');

    expect(await screen.findByText('Aucun article dans « Défectueux · Hitek Plateau »')).toBeInTheDocument();
    expect(screen.getByText('Un article rendu défectueux y entre à l’approbation de son retour')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Voir les retours' })).toBeInTheDocument();
  });

  it('lot 05-C/2 : depuis un Défectueux, un produit neuf range son stock initial dans la boutique', async () => {
    const user = userEvent.setup();
    auth.role = 'manager';
    vi.mocked(stockLocationService.getAll).mockResolvedValue([...LOCATIONS, DEFECTUEUX]);
    vi.mocked(tiersService.getAll).mockResolvedValue([]);
    renderPage('/inventaire?location_id=5');

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    await user.click(screen.getByRole('button', { name: /Nouveau produit/ }));
    const dialog = await screen.findByRole('dialog');
    const emplacement = within(dialog).getByLabelText(/Emplacement du stock initial/);
    expect(emplacement).toHaveTextContent('Hitek Plateau');
    expect(emplacement).not.toHaveTextContent('Défectueux');
  });

  // Lot 2 : l'emplacement par défaut de la fiche (`GET /auth/me`, lot 13-C).
  const DEPOT_YOPOUGON = {
    id: 3,
    code: 'DEP-YOP',
    nom: 'Dépôt Yopougon',
    actif: true,
    est_principal: false,
    location_type: 'depot',
  };

  it('lot 2 : le dépôt s’ouvre sur l’emplacement par défaut de sa fiche, pas sur le premier dépôt', async () => {
    auth.role = 'depot_staff';
    auth.emplacementDefautId = 3;
    vi.mocked(stockLocationService.getAll).mockResolvedValue([...LOCATIONS, DEPOT_YOPOUGON]);
    renderPage();

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    expect(dernierAppel()?.[7]).toBe(3);
    // Aucun appel n'est parti sur le premier dépôt trouvé.
    expect(vi.mocked(produitService.getAll).mock.calls.some((c) => c[7] === 1)).toBe(false);
  });

  it('lot 2 : un emplacement par défaut absent de la liste (inactif) laisse la caisse décider', async () => {
    auth.role = 'magasin_staff';
    auth.emplacementDefautId = 99;
    renderPage();

    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));
    expect(dernierAppel()?.[7]).toBe(2);
  });

  it('lot 2 : le gérant voit tous les emplacements, son emplacement par défaut sert à l’ajustement', async () => {
    const user = userEvent.setup();
    auth.role = 'manager';
    auth.emplacementDefautId = 2;
    renderPage();

    await waitFor(() => expect(screen.getAllByLabelText('Sélectionner Clavier USB').length).toBeGreaterThan(0));
    // Les liens « tous emplacements confondus » du tableau de bord mènent ici.
    expect(vi.mocked(produitService.getAll).mock.calls.every((c) => c[7] === undefined)).toBe(true);

    await user.click(screen.getAllByLabelText('Sélectionner Clavier USB')[0]);
    await user.click(screen.getByRole('button', { name: 'Ajuster le stock' }));
    await screen.findByRole('dialog');
    await waitFor(() => expect(stockLocationService.getStockLevels).toHaveBeenCalledWith(2));
    expect(stockLocationService.getStockLevels).not.toHaveBeenCalledWith(1);
  }, 20_000);

  /** Une page d'export : `n` produits numérotés à partir de `debut`. */
  const pageExport = (debut: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ...PRODUITS[0],
      id: 1000 + debut + i,
      reference: `REF-${debut + i}`,
      nom: `Produit ${debut + i}`,
    }));

  it('lot 2 : l’export lit toutes les pages (100 par page), pas seulement la première', async () => {
    const user = userEvent.setup();
    vi.mocked(produitService.getAll).mockImplementation(async (...args: unknown[]) => {
      const [, , , page, limit] = args as [unknown, unknown, unknown, number, number];
      if (limit !== 100) return { data: PRODUITS, pagination: { total: 1, totalPages: 1 } };
      return {
        data: page === 1 ? pageExport(0, 100) : page === 2 ? pageExport(100, 30) : [],
        pagination: { total: 130, totalPages: 2, page, limit: 100 },
      };
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));

    await user.click(screen.getByRole('button', { name: /Exporter en CSV/ }));
    await waitFor(() => expect(downloadCsv).toHaveBeenCalled());
    const [, , lines] = vi.mocked(downloadCsv).mock.calls[0] as [string, string[], unknown[][]];
    expect(lines).toHaveLength(130);
    const pagesLues = vi.mocked(produitService.getAll).mock.calls.filter((c) => c[4] === 100).map((c) => c[3]);
    expect(pagesLues).toEqual([1, 2]);
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/130 produits/));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('lot 2 : au-delà du plafond, l’export le dit — lignes exportées sur le total', async () => {
    const user = userEvent.setup();
    vi.mocked(produitService.getAll).mockImplementation(async (...args: unknown[]) => {
      const [, , , page, limit] = args as [unknown, unknown, unknown, number, number];
      if (limit !== 100) return { data: PRODUITS, pagination: { total: 1, totalPages: 1 } };
      return {
        data: pageExport((page - 1) * 100, 100),
        pagination: { total: 6000, totalPages: 60, page, limit: 100 },
      };
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Clavier USB').length).toBeGreaterThan(0));

    await user.click(screen.getByRole('button', { name: /Exporter en CSV/ }));
    await waitFor(() => expect(downloadCsv).toHaveBeenCalled(), { timeout: 10_000 });
    const [, , lines] = vi.mocked(downloadCsv).mock.calls[0] as [string, string[], unknown[][]];
    expect(lines).toHaveLength(5000);
    expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/5\s000 produits sur 6\s000/));
    expect(toast.success).not.toHaveBeenCalled();
  }, 20_000);
});
