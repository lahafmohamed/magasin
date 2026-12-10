import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Reporting from './Reporting';
import { reportService, stockLocationService } from '@/services/api';
import { downloadCsv } from '@/utils/csv';

const routeAccess = vi.hoisted(() => ({ ouvert: true }));
vi.mock('@/hooks/useRouteAccess', () => ({ useRouteAccess: () => () => routeAccess.ouvert }));

vi.mock('@/services/api', () => ({
  reportService: {
    getDashboard: vi.fn().mockResolvedValue({ valeur_stock: { valeur: '41250.02' } }),
    getPnl: vi.fn().mockResolvedValue({ chiffre_affaires: 0, cout_ventes: 0, marge_brute: 0, marge_pourcentage: 0 }),
    getSalesByCategory: vi.fn().mockResolvedValue([]),
    getProductPerformance: vi.fn().mockResolvedValue([]),
    getMargins: vi.fn().mockResolvedValue({}),
    getChiffres: vi.fn().mockResolvedValue({
      date_debut: '2026-12-01',
      date_fin: '2026-12-10',
      location_id: null,
      vendu: 0,
      nombre_ventes: 0,
      panier_moyen: null,
      encaisse: { total: 0, par_mode: [] },
      rembourse: { total: 0, acomptes: 0, avoirs: 0 },
      sorti: { depenses: 0 },
      vendu_a_credit: 0,
      cout: 0,
      marge: 0,
      taux_marge: null,
    }),
    getPertes: vi.fn(),
    getReceivables: vi.fn().mockResolvedValue({ data: [], pagination: { total: 0, totalPages: 1 }, summary: { montant_total: 0 } }),
    exportReceivables: vi.fn(),
  },
  stockLocationService: { getAll: vi.fn().mockResolvedValue([]) },
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/utils/csv', () => ({ downloadCsv: vi.fn() }));

/** La suite de la fiche 15 (D3) : casse −3, inventaire −1, deux articles retrouvés. */
const PERTES = {
  totaux: { mouvements: 3, manquants: -6363.64, surplus: 3181.82, net: -3181.82, quantite_manquante: 4, quantite_surplus: 2, sans_valeur: 0 },
  par_motif: [
    { motif: 'casse', mouvements: 1, manquants: -4772.73, surplus: 0, net: -4772.73 },
    { motif: 'inventaire', mouvements: 1, manquants: -1590.91, surplus: 0, net: -1590.91 },
    { motif: 'trouve', mouvements: 1, manquants: 0, surplus: 3181.82, net: 3181.82 },
  ],
  par_emplacement: [{ location_id: 1, emplacement: 'MAG-1', mouvements: 3, manquants: -6363.64, surplus: 3181.82, net: -3181.82 }],
  par_mois: [{ mois: '2026-12', manquants: -6363.64, surplus: 3181.82, net: -3181.82 }],
  par_produit: [
    { produit_id: 7, produit: 'Disque 1 To', reference: 'DD-1', quantite_manquante: 4, quantite_surplus: 2, mouvements: 3, manquants: -6363.64, surplus: 3181.82, net: -3181.82 },
  ],
  par_auteur: [{ utilisateur_id: 2, auteur: 'Awa Koné', mouvements: 3, manquants: -6363.64, surplus: 3181.82, net: -3181.82 }],
  plus_grosse_perte: { produit: 'Disque 1 To', emplacement: 'MAG-1', manquants: -6363.64 },
  lignes: [
    { id: 3, date: '2026-12-06T10:00:00', produit_id: 7, produit: 'Disque 1 To', reference: 'DD-1', location_id: 1, emplacement: 'MAG-1', type: 'ajustement', motif: 'trouve', quantite: 2, cout_unitaire: 1590.91, valeur: 3181.82, piece: null, raison: null, auteur: 'Awa Koné', compteurs: null },
    { id: 2, date: '2026-12-06T09:00:00', produit_id: 7, produit: 'Disque 1 To', reference: 'DD-1', location_id: 1, emplacement: 'MAG-1', type: 'ajustement', motif: 'inventaire', quantite: -1, cout_unitaire: 1590.91, valeur: -1590.91, piece: 'INV-2026-00001', raison: 'Inventaire INV-2026-00001', auteur: 'Awa Koné', compteurs: 'Salif, Awa Koné' },
    { id: 1, date: '2026-12-06T08:00:00', produit_id: 7, produit: 'Disque 1 To', reference: 'DD-1', location_id: 1, emplacement: 'MAG-1', type: 'perte', motif: 'casse', quantite: -3, cout_unitaire: 1590.91, valeur: -4772.73, piece: null, raison: null, auteur: 'Awa Koné', compteurs: null },
  ],
};

describe('Reporting', () => {
  const renderPage = () =>
    render(
      <MemoryRouter>
        <Reporting />
      </MemoryRouter>
    );

  it('lot 15-A : « Valeur du stock (au coût) », la valeur de la page, avec le lien vers elle', async () => {
    renderPage();
    await screen.findByText('Valeur du stock (au coût)');
    // La valeur servie par l'API (celle de la page), mise en forme en FCFA.
    expect(await screen.findByText(/^41 250(,02)?/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Voir la valorisation' })).toHaveAttribute('href', '/stock-valuation');
  });

  it('lot 15-A : pas de lien pour un rôle qui ne peut pas ouvrir la valorisation', async () => {
    routeAccess.ouvert = false;
    renderPage();
    await screen.findByText('Valeur du stock (au coût)');
    expect(screen.queryByRole('link', { name: 'Voir la valorisation' })).not.toBeInTheDocument();
    routeAccess.ouvert = true;
  });

  it('lot 04-A : créances nettes des acomptes et avoirs — « À déduire » avant le total, tuile en clients', async () => {
    const vide = { data: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 }, summary: { montant_total: 0 } };
    vi.mocked(reportService.getDashboard).mockResolvedValue({
      valeur_stock: { valeur: '0' },
      creances: { total: '84500', clients: 1, count: '2' },
    });
    vi.mocked(reportService.getReceivables).mockResolvedValue({
      data: [
        {
          client_id: 1,
          nom: 'Relance nette',
          prenom: null,
          factures_dues: '100000',
          a_deduire: '15500',
          total_du: '84500',
          moins_30_jours: '100000',
          entre_30_60_jours: '0',
          plus_60_jours: '0',
        },
      ],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      summary: { montant_total: 84500 },
    });
    try {
      renderPage();
      const table = await screen.findByRole('table', { name: 'Créances clients par ancienneté' });
      const entetes = within(table)
        .getAllByRole('columnheader')
        .map((th) => th.textContent);
      // Les tranches (factures dues par âge), ce qui s'en déduit, puis le total dû.
      expect(entetes).toEqual(['Client', 'Moins de 30 jours', '30 à 60 jours', 'Plus de 60 jours', 'À déduire', 'Total dû']);
      const cellules = within(within(table).getByText('Relance nette').closest('tr') as HTMLElement).getAllByRole('cell');
      expect(cellules[4]).toHaveTextContent(/15\s500/);
      expect(cellules[5]).toHaveTextContent(/84\s500/);
      expect(await screen.findByText('1 client, 2 factures impayées')).toBeInTheDocument();
    } finally {
      vi.mocked(reportService.getDashboard).mockResolvedValue({ valeur_stock: { valeur: '41250.02' } });
      vi.mocked(reportService.getReceivables).mockResolvedValue(vide);
    }
  });

  it('lot 05-D : chiffre d’affaires net des avoirs, avec ce qui le fait', async () => {
    vi.mocked(reportService.getPnl).mockResolvedValueOnce({
      chiffre_affaires: '336500.00',
      cout_ventes: '233450.00',
      marge_brute: '103050.00',
      marge_pourcentage: '30.62',
      ventes: '350500.00',
      avoirs: '14000.00',
      nombre_factures: '12',
    });
    renderPage();
    expect(await screen.findByText('Ventes de la période, avoirs de la période déduits')).toBeInTheDocument();
    const detail = await screen.findByText(
      (_, el) => el?.tagName === 'SPAN' && /^Ventes\s350\s500\sFCFA moins 14\s000\sFCFA d’avoirs$/.test(el.textContent ?? '')
    );
    expect(detail).toBeInTheDocument();
    expect(screen.getByText('Taux de marge').nextElementSibling).toHaveTextContent(/^30,6\s%$/);
  });

  it('lot 05-D : taux « — » quand le chiffre d’affaires net est nul ou négatif', async () => {
    vi.mocked(reportService.getPnl).mockResolvedValueOnce({
      chiffre_affaires: '-5000.00',
      cout_ventes: '0',
      marge_brute: '-5000.00',
      marge_pourcentage: null,
      ventes: '0',
      avoirs: '5000.00',
    });
    renderPage();
    await screen.findByText('Ventes de la période, avoirs de la période déduits');
    expect(screen.getByText('Taux de marge').nextElementSibling).toHaveTextContent(/^—$/);

    expect(screen.queryByText(/d’avoirs$/)).toBeInTheDocument();
  });

  it('lot 23-C : l’argent de la période, avec les définitions de l’accueil et de la caisse', async () => {
    vi.mocked(reportService.getChiffres).mockResolvedValueOnce({
      date_debut: '2026-12-01',
      date_fin: '2026-12-10',
      location_id: null,
      vendu: 10000,
      nombre_ventes: 1,
      panier_moyen: 10000,
      encaisse: {
        total: 8500,
        par_mode: [
          { methode_paiement: 'espece', montant: 3000, nombre: 1 },
          { methode_paiement: 'moov_money', montant: 2500, nombre: 1 },
          { methode_paiement: 'wave', montant: 2000, nombre: 1 },
          { methode_paiement: 'orange_money', montant: 1000, nombre: 1 },
        ],
      },
      rembourse: { total: 900, acomptes: 400, avoirs: 500 },
      sorti: { depenses: 700 },
      vendu_a_credit: 1900,
      cout: 4000,
      marge: 6000,
      taux_marge: 60,
    });
    renderPage();
    const titre = await screen.findByText('Argent de la période');
    const carte = titre.closest('.rounded-xl, .rounded-lg') ?? document.body;
    const texte = (carte.textContent ?? '').replace(/\s+/g, ' ');
    expect(texte).toMatch(/Encaissé ?8 500 FCFA/);
    expect(texte).toMatch(/Remboursé aux clients ?900 FCFA/);
    expect(texte).toMatch(/Acomptes 400 FCFA, avoirs 500 FCFA/);
    expect(texte).toMatch(/Dépenses payées ?700 FCFA/);
    expect(texte).toMatch(/Vendu à crédit ?1 900 FCFA/);
    const modes = within(screen.getByRole('list', { name: 'Encaissé par mode de paiement' })).getAllByRole('listitem');
    expect(modes.map((li) => (li.textContent ?? '').replace(/\s+/g, ' '))).toEqual([
      expect.stringMatching(/^Espèces ?1 encaissement ?3 000 FCFA$/),
      expect.stringMatching(/^Moov Money ?1 encaissement ?2 500 FCFA$/),
      expect.stringMatching(/^Wave ?1 encaissement ?2 000 FCFA$/),
      expect.stringMatching(/^Orange Money ?1 encaissement ?1 000 FCFA$/),
    ]);
  });

  it('lot 23-C : un échec de l’argent de la période ne cache pas le compte de résultat', async () => {
    vi.mocked(reportService.getChiffres).mockRejectedValueOnce(new Error('Network Error'));
    renderPage();
    expect(await screen.findByText('Impossible de charger l’argent de la période')).toBeInTheDocument();
    expect(screen.getByText('Compte de résultat')).toBeInTheDocument();
    expect(screen.queryByText('Impossible de charger les rapports de la période')).not.toBeInTheDocument();
  });

  it('puts the period in the tab row it scopes, with its meaning kept for screen readers', async () => {
    renderPage();
    const tabs = await screen.findByRole('tablist');

    const period = screen.getByRole('group', { name: 'Période du compte de résultat, des ventes, des marges et des pertes' });
    expect(within(period).getByLabelText('Du')).toBeInTheDocument();
    expect(within(period).getByLabelText('Au')).toBeInTheDocument();
    // Même rangée que les onglets, plus de carte posée au-dessus avec sa légende.
    expect(period.parentElement).toBe(tabs.parentElement);
    expect(screen.queryByText('Période du compte de résultat, des ventes, des marges et des pertes')).not.toBeInTheDocument();
  });

  it('lot 15-D : le compte de résultat dit les pertes et la marge qui reste après elles', async () => {
    vi.mocked(reportService.getPnl).mockResolvedValueOnce({
      chiffre_affaires: '100000.00',
      cout_ventes: '60000.00',
      marge_brute: '40000.00',
      marge_pourcentage: '40.00',
      ventes: '100000.00',
      avoirs: '0',
      pertes_ecarts: '-3181.82',
      marge_apres_pertes: '36818.18',
    });
    renderPage();
    const pertes = await screen.findByText('Pertes et écarts', { selector: 'dt' });
    // Au franc, comme tout montant à l'écran.
    expect(pertes.nextElementSibling).toHaveTextContent(/^−3\s182\sFCFA$/);
    expect(pertes.nextElementSibling?.querySelector('.text-danger-700')).not.toBeNull();
    expect(screen.getByText('Marge après pertes').nextElementSibling).toHaveTextContent(/36\s818/);
  });

  it('lot 15-D : sans perte sur la période, pas de « Marge après pertes » (ce serait la marge brute)', async () => {
    vi.mocked(reportService.getPnl).mockResolvedValueOnce({
      chiffre_affaires: '100000.00',
      cout_ventes: '60000.00',
      marge_brute: '40000.00',
      marge_pourcentage: '40.00',
      pertes_ecarts: '0',
      marge_apres_pertes: '40000.00',
    });
    renderPage();
    await screen.findByText('Pertes et écarts', { selector: 'dt' });
    expect(screen.queryByText('Marge après pertes')).not.toBeInTheDocument();
  });

  it('lots 15-D, 12-F : l’onglet « Pertes et écarts » — manquants et surplus séparés, motifs, export en nombres', async () => {
    const user = userEvent.setup();
    vi.mocked(reportService.getPertes).mockResolvedValue(PERTES);
    renderPage();
    await user.click(await screen.findByRole('tab', { name: 'Pertes et écarts' }));

    expect(reportService.getPertes).toHaveBeenCalledWith(
      expect.objectContaining({ date_debut: expect.any(String), date_fin: expect.any(String) })
    );
    expect(vi.mocked(reportService.getPertes).mock.calls[0][0]).not.toHaveProperty('location_id');
    expect(await screen.findByText('Manquants', { selector: 'p, span, div' })).toBeInTheDocument();
    expect(screen.getByText('4 unités')).toBeInTheDocument();
    expect(screen.getByText('2 unités')).toBeInTheDocument();
    expect(screen.getByText(/Plus grosse perte : Disque 1 To à MAG-1/)).toBeInTheDocument();

    const motifs = screen.getByRole('table', { name: 'Pertes et écarts par motif' });
    expect(within(motifs).getByText('Casse')).toBeInTheDocument();
    expect(within(motifs).getByText('Inventaire')).toBeInTheDocument();
    expect(within(motifs).getByText('Article retrouvé')).toBeInTheDocument();
    const derniers = screen.getByRole('table', { name: 'Derniers mouvements de pertes et écarts' });
    expect(within(derniers).getByText('Compté par Salif, Awa Koné')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Exporter en CSV/ }));
    const appels = vi.mocked(downloadCsv).mock.calls;
    const [, entetes, lignes] = appels[appels.length - 1] as [string, string[], unknown[][]];
    const casse = Object.fromEntries(entetes.map((h, i) => [h, lignes[2][i]]));
    // Des nombres : Excel français les additionne (D8 de la fiche 12).
    expect(casse).toMatchObject({ Motif: 'Casse', Quantité: -3, Valeur: -4772.73, 'Coût unitaire': 1590.91 });
  });

  // Lot 4 : une créance naît d'une vente — seules les boutiques vendent ; une
  // perte peut sortir du « Défectueux » d'une boutique — il se filtre aussi.
  it('lot 4 : créances filtrées par boutique seulement, pertes filtrables jusqu’au « Défectueux »', async () => {
    // jsdom n'a ni capture de pointeur ni défilement : la liste Radix en a besoin pour s'ouvrir.
    const proto = Element.prototype as unknown as Record<string, unknown>;
    proto.hasPointerCapture ??= () => false;
    proto.releasePointerCapture ??= () => undefined;
    proto.scrollIntoView ??= () => undefined;
    const user = userEvent.setup();
    vi.mocked(stockLocationService.getAll).mockResolvedValue([
      { id: 1, code: 'MAG-1', nom: 'Boutique centre', location_type: 'magasin', actif: true },
      { id: 2, code: 'DEP-1', nom: 'Dépôt central', location_type: 'depot', actif: true },
      { id: 3, code: 'DEF-1', nom: 'Défectueux · Boutique centre', location_type: 'defectueux', actif: true },
      { id: 4, code: 'MAG-2', nom: 'Boutique fermée', location_type: 'magasin', actif: false },
    ]);
    vi.mocked(reportService.getPertes).mockResolvedValue(PERTES);
    const options = () => screen.getAllByRole('option').map((o) => o.textContent);
    try {
      renderPage();
      await waitFor(() => expect(stockLocationService.getAll).toHaveBeenCalledWith({ inclureDefectueux: true }));

      const creances = await screen.findByRole('combobox', { name: 'Emplacement' });
      await waitFor(() => {
        fireEvent.pointerDown(creances, { button: 0, ctrlKey: false, pointerType: 'mouse' });
        expect(options()).toEqual(['Tous les emplacements', 'Boutique centre (MAG-1)']);
      });
      fireEvent.click(screen.getByRole('option', { name: 'Tous les emplacements' }));
      await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());

      await user.click(screen.getByRole('tab', { name: 'Pertes et écarts' }));
      fireEvent.pointerDown(await screen.findByRole('combobox', { name: 'Emplacement' }), {
        button: 0,
        ctrlKey: false,
        pointerType: 'mouse',
      });
      await waitFor(() =>
        expect(options()).toEqual([
          'Tous les emplacements',
          'Boutique centre',
          'Dépôt central',
          'Défectueux · Boutique centre',
        ])
      );
    } finally {
      vi.mocked(stockLocationService.getAll).mockResolvedValue([]);
    }
  });

  it('lot 12-F : une erreur des pertes reste dans son onglet, avec « Réessayer »', async () => {
    const user = userEvent.setup();
    vi.mocked(reportService.getPertes).mockRejectedValueOnce(new Error('Network Error'));
    renderPage();
    await user.click(await screen.findByRole('tab', { name: 'Pertes et écarts' }));
    expect(await screen.findByText('Impossible de charger les pertes et écarts')).toBeInTheDocument();
    vi.mocked(reportService.getPertes).mockResolvedValueOnce(PERTES);
    await user.click(screen.getByRole('button', { name: /Réessayer/ }));
    expect(await screen.findByRole('table', { name: 'Pertes et écarts par motif' })).toBeInTheDocument();
  });
});
