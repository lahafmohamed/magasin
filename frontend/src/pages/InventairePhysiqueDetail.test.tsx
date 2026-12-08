import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import InventairePhysiqueDetail from './InventairePhysiqueDetail';
import { ConfirmProvider } from '../components/ui/confirm-dialog';

vi.mock('../services/api', () => ({
  inventaireService: {
    getById: vi.fn(),
    getLignes: vi.fn(),
    compter: vi.fn(),
    effacerComptage: vi.fn(),
    valider: vi.fn(),
    apercu: vi.fn(),
    annuler: vi.fn(),
  },
}));

let currentRole = 'manager';
vi.mock('../lib/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 1, role: currentRole }, hasRole: (...r: string[]) => r.includes(currentRole) }),
  useAuth: () => ({ user: { id: 1, role: currentRole }, hasRole: (...r: string[]) => r.includes(currentRole) }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { inventaireService } from '../services/api';
import { toast } from 'sonner';
import { reinitialiserReseauPourTests, signalerReponse } from '../hooks/useNetworkStatus';

const mocked = <T,>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;

const entete = {
  id: 7,
  numero: 'INV-2026-00007',
  location_id: 2,
  location_nom: 'Hitek Plateau',
  location_type: 'magasin',
  statut: 'en_cours',
  categorie: null,
  comptage_aveugle: true,
  notes: null,
  created_at: '2026-11-10T08:00:00.000Z',
  date_validation: null,
  cree_par_nom: 'Awa Koné',
  valide_par_nom: null,
  nb_lignes: 2,
  nb_comptees: 1,
  nb_ecarts: 1,
  unites_en_plus: 0,
  unites_en_moins: 3,
  valeur_ecart: -3000,
  voit_ecarts: true,
  voit_valeurs: true,
};

const souris = {
  id: 11, produit_id: 101, produit_nom: 'Souris USB', reference: 'INF-SOU-001', code_barre: '2000000000015',
  quantite_theorique: 10, quantite_comptee: 7, ecart: -3, cmp: 1000, valeur_ecart: -3000, compte_le: '2026-11-10T09:00:00.000Z',
};
const clavier = {
  id: 12, produit_id: 102, produit_nom: 'Clavier AZERTY', reference: 'INF-CLA-002', code_barre: null,
  quantite_theorique: 4, quantite_comptee: null, ecart: null, cmp: 5000, valeur_ecart: null, compte_le: null,
};

const page = (rows: unknown[]) => ({ data: rows, pagination: { page: 1, limit: 50, total: rows.length, totalPages: 1 } });

/** Sans CSS, jsdom rend le tableau ET les cartes mobiles : on lit le tableau. */
const feuille = () => screen.getByRole('table', { name: /Feuille de comptage/ });

function renderPage(role = 'manager', url = '/inventaire-physique/7') {
  currentRole = role;
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ConfirmProvider>
        <Routes>
          <Route path="/inventaire-physique/:id" element={<InventairePhysiqueDetail />} />
        </Routes>
      </ConfirmProvider>
    </MemoryRouter>
  );
}

describe('InventairePhysiqueDetail', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    reinitialiserReseauPourTests(true);
    mocked(inventaireService.getById).mockResolvedValue(entete);
    mocked(inventaireService.getLignes).mockResolvedValue(page([clavier, souris]));
  });

  it('montre au gérant la synthèse, le stock attendu et les écarts', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { level: 1, name: 'INV-2026-00007' })).toBeInTheDocument();
    expect(screen.getByText(/Hitek Plateau · ouvert le .+ par Awa Koné/)).toBeInTheDocument();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    expect(screen.getByText('1 à compter')).toBeInTheDocument();

    const table = await screen.findByRole('table', { name: /Feuille de comptage/ });
    expect(within(table).getByRole('columnheader', { name: 'Stock attendu' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Valeur de l’écart' })).toBeInTheDocument();
    const ligneSouris = within(table).getByText('Souris USB').closest('tr')!;
    expect(within(ligneSouris).getByText('−3')).toBeInTheDocument();
    expect(within(ligneSouris).getByLabelText('Votre comptage de Souris USB')).toHaveValue('7');

    expect(screen.getByRole('button', { name: 'Écarts' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Valider l’inventaire' })).toBeInTheDocument();
  });

  it('enregistre la quantité saisie dans la feuille quand on quitte le champ', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.compter).mockResolvedValue({ ...clavier, quantite_comptee: 4, ecart: 0, valeur_ecart: 0 });
    renderPage();

    const champ = within(await screen.findByRole('table', { name: /Feuille/ })).getByLabelText(
      'Votre comptage de Clavier AZERTY'
    );
    await user.click(champ);
    await user.keyboard('4');
    await user.tab();

    await waitFor(() =>
      expect(inventaireService.compter).toHaveBeenCalledWith(7, { produit_id: 102, quantite: 4, mode: 'fixer' })
    );
    // La synthèse est relue sans repasser par l'état de chargement.
    await waitFor(() => expect(inventaireService.getById).toHaveBeenCalledTimes(2));
    expect(feuille()).toBeInTheDocument();
  });

  it('refuse une quantité qui n’est pas un entier et efface un comptage vidé', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.effacerComptage).mockResolvedValue(undefined);
    renderPage();

    const champ = within(await screen.findByRole('table', { name: /Feuille/ })).getByLabelText(
      'Votre comptage de Souris USB'
    );
    await user.clear(champ);
    await user.type(champ, '2,5');
    await user.tab();
    expect(toast.error).toHaveBeenCalledWith('Saisissez une quantité entière, sans signe ni virgule.');
    expect(inventaireService.compter).not.toHaveBeenCalled();
    expect(champ).toHaveValue('7');

    await user.clear(champ);
    await user.tab();
    await waitFor(() => expect(inventaireService.effacerComptage).toHaveBeenCalledWith(7, 11));
  });

  it('lot 12-C : la case porte ma part, le gérant voit qui a compté quoi', async () => {
    mocked(inventaireService.getLignes).mockResolvedValue(
      page([
        {
          ...souris,
          quantite_comptee: 8,
          mon_comptage: 3,
          compteurs: [
            { utilisateur_id: 4, nom: 'Salif Traoré', quantite: 5 },
            { utilisateur_id: 1, nom: 'Awa Koné', quantite: 3 },
          ],
        },
        { ...clavier, quantite_comptee: 2, mon_comptage: 2, compteurs: [{ utilisateur_id: 1, nom: 'Awa Koné', quantite: 2 }] },
      ])
    );
    renderPage();
    const table = await screen.findByRole('table', { name: /Feuille/ });
    const champ = within(table).getByLabelText('Votre comptage de Souris USB');
    expect(champ).toHaveValue('3');
    expect(champ).toHaveAccessibleDescription('Total 8 · Salif Traoré 5 · Awa Koné 3');
    // Seule à avoir compté le clavier : la case suffit, pas de détail.
    expect(within(table).getByLabelText('Votre comptage de Clavier AZERTY')).not.toHaveAccessibleDescription();
  });

  it('lot 12-C : le vendeur voit le total sans le détail, et corrige sa part sans toucher celle des autres', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.getLignes).mockResolvedValue(
      page([{ ...souris, quantite_comptee: 8, mon_comptage: 5, ecart: undefined, valeur_ecart: undefined }])
    );
    mocked(inventaireService.compter).mockResolvedValue({ ...souris, quantite_comptee: 9, mon_comptage: 6 });
    renderPage('magasin_staff');
    const table = await screen.findByRole('table', { name: /Feuille/ });
    const champ = within(table).getByLabelText('Votre comptage de Souris USB');
    expect(champ).toHaveValue('5');
    expect(champ).toHaveAccessibleDescription('Total 8 avec les autres compteurs');

    await user.clear(champ);
    await user.type(champ, '6');
    await user.tab();
    await waitFor(() =>
      expect(inventaireService.compter).toHaveBeenCalledWith(7, { produit_id: 101, quantite: 6, mode: 'fixer' })
    );
    await waitFor(() => expect(champ).toHaveAccessibleDescription('Total 9 avec les autres compteurs'));
    expect(champ).toHaveValue('6');
  });

  it('lot 12-C : effacer ma part relit la feuille (le comptage des autres reste)', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.getLignes)
      .mockResolvedValueOnce(page([{ ...souris, quantite_comptee: 8, mon_comptage: 5 }]))
      .mockResolvedValue(page([{ ...souris, quantite_comptee: 3, mon_comptage: null }]));
    mocked(inventaireService.effacerComptage).mockResolvedValue(undefined);
    renderPage('magasin_staff');
    const champ = within(await screen.findByRole('table', { name: /Feuille/ })).getByLabelText(
      'Votre comptage de Souris USB'
    );
    await user.clear(champ);
    await user.tab();
    await waitFor(() => expect(champ).toHaveAccessibleDescription('Total 3 avec les autres compteurs'));
    expect(champ).toHaveValue('');
  });

  it('lot 12-C : un comptage qui répond pendant un changement de filtre ne bloque pas la feuille', async () => {
    const user = userEvent.setup();
    let repondreComptage: (v: unknown) => void = () => {};
    mocked(inventaireService.compter).mockReturnValue(new Promise((r) => (repondreComptage = r)));
    renderPage();
    const champ = within(await screen.findByRole('table', { name: /Feuille/ })).getByLabelText(
      'Votre comptage de Clavier AZERTY'
    );
    let repondreFeuille: (v: unknown) => void = () => {};
    mocked(inventaireService.getLignes).mockReturnValueOnce(new Promise((r) => (repondreFeuille = r)));
    await user.type(champ, '4');
    // Le clic sort du champ (le comptage part) puis change le filtre (la feuille se recharge).
    await user.click(screen.getByRole('button', { name: 'À compter' }));
    await waitFor(() => expect(inventaireService.compter).toHaveBeenCalled());
    await act(async () => {
      repondreComptage({ ...clavier, quantite_comptee: 4, mon_comptage: 4 });
    });
    await act(async () => {
      repondreFeuille(page([clavier]));
    });
    // La photo prise avant le comptage est relue ; le squelette s'éteint.
    expect(await screen.findByRole('table', { name: /Feuille/ })).toBeInTheDocument();
    await waitFor(() =>
      expect(mocked(inventaireService.getLignes).mock.calls.filter((c) => c[1]?.filtre === 'a_compter').length).toBe(2)
    );
  });

  it('lot 12-C : la feuille est relue toutes les 10 s et au retour sur l’onglet', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPage();
      await screen.findByRole('table', { name: /Feuille/ });
      const avant = mocked(inventaireService.getLignes).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await waitFor(() => expect(mocked(inventaireService.getLignes).mock.calls.length).toBe(avant + 1));
      // Rien n'a changé : l'en-tête n'est pas relu (une requête par tour).
      const entetes = mocked(inventaireService.getById).mock.calls.length;
      // Retour sur l'onglet juste après une relecture : pas de requête de plus.
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(mocked(inventaireService.getLignes).mock.calls.length).toBe(avant + 1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => expect(mocked(inventaireService.getLignes).mock.calls.length).toBe(avant + 2));
      expect(mocked(inventaireService.getById).mock.calls.length).toBe(entetes);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ajoute une unité à chaque scan et dit ce qui a été compté', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.compter).mockResolvedValue({ ...souris, quantite_comptee: 8, ajoutee_a_la_feuille: false });
    renderPage();

    const scan = await screen.findByLabelText('Scanner un article');
    await user.type(scan, '2000000000015{Enter}');

    await waitFor(() =>
      expect(inventaireService.compter).toHaveBeenCalledWith(7, {
        code: '2000000000015',
        quantite: 1,
        mode: 'ajouter',
        cle_client: expect.stringMatching(/^scan-/),
      })
    );
    expect(await screen.findByText('Souris USB : 8 comptés')).toHaveAttribute('role', 'status');
    expect(scan).toHaveValue('');
  });

  it('lot 29-B : un scan coupé attend le réseau puis repart avec SA clé, une seule fois', async () => {
    const user = userEvent.setup();
    // L'intercepteur d'api.ts signale la coupure ; ici le service est simulé.
    mocked(inventaireService.compter)
      .mockImplementationOnce(async () => {
        reinitialiserReseauPourTests(false);
        throw { code: 'ERR_NETWORK', message: 'Network Error' };
      })
      .mockResolvedValueOnce({ ...souris, quantite_comptee: 8, ajoutee_a_la_feuille: false });
    renderPage();

    const scan = await screen.findByLabelText('Scanner un article');
    await user.type(scan, '2000000000015{Enter}');
    expect(await screen.findByText(/1 scan non confirmé après une coupure : renvoi au retour du réseau/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compter 1' })).toBeDisabled();
    expect(inventaireService.compter).toHaveBeenCalledTimes(1);

    act(() => signalerReponse());
    expect(await screen.findByText('Souris USB : 8 comptés (scan confirmé après la coupure)')).toBeInTheDocument();
    expect(inventaireService.compter).toHaveBeenCalledTimes(2);
    const [premier, renvoi] = mocked(inventaireService.compter).mock.calls.map((c) => c[1]);
    expect(renvoi.cle_client).toBe(premier.cle_client);
    expect(screen.queryByText(/scan non confirmé/)).not.toBeInTheDocument();
  });

  it('affiche l’erreur du serveur quand le code scanné est inconnu', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.compter).mockRejectedValue({
      response: { status: 422, data: { success: false, error: 'Aucun produit ne porte le code « 999 ».' } },
    });
    renderPage();

    await user.type(await screen.findByLabelText('Scanner un article'), '999{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Aucun produit ne porte le code « 999 ».');
  });

  it('comptage à l’aveugle : le compteur ne voit ni stock attendu, ni écarts, ni validation', async () => {
    mocked(inventaireService.getById).mockResolvedValue({
      ...entete,
      nb_ecarts: undefined,
      unites_en_plus: undefined,
      unites_en_moins: undefined,
      valeur_ecart: undefined,
      voit_ecarts: false,
      voit_valeurs: false,
    });
    mocked(inventaireService.getLignes).mockResolvedValue(
      page([
        { id: 12, produit_id: 102, produit_nom: 'Clavier AZERTY', reference: 'INF-CLA-002', code_barre: null, quantite_comptee: null, compte_le: null },
      ])
    );
    renderPage('depot_staff');

    const table = await screen.findByRole('table', { name: /Feuille de comptage/ });
    expect(within(table).queryByRole('columnheader', { name: 'Stock attendu' })).not.toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Écart' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Écarts' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Valider l’inventaire' })).not.toBeInTheDocument();
    expect(screen.queryByText('Valeur de l’écart')).not.toBeInTheDocument();
    expect(screen.getByText(/comptage à l’aveugle : le stock attendu est masqué/)).toBeInTheDocument();
    expect(within(table).getByLabelText('Votre comptage de Clavier AZERTY')).toBeEnabled();
  });

  const apercuDe = (mode: 'ignorer' | 'zero', extra: Record<string, unknown> = {}) => ({
    id: 7,
    numero: 'INV-2026-00007',
    non_comptes: mode,
    lignes_ajustees: mode === 'zero' ? 21 : 1,
    unites_en_plus: 0,
    unites_en_moins: mode === 'zero' ? 1716 : 5,
    valeur_ecart: mode === 'zero' ? -25884584 : -517900,
    valeur_manquants: mode === 'zero' ? -25884584 : -517900,
    valeur_surplus: 0,
    sortie_non_comptes: { lignes: 20, unites: 1711, valeur: 25366684 },
    plus_ancien_comptage: new Date().toISOString(),
    a_recompter: [],
    ...extra,
  });

  it('lot 12-B : la fenêtre montre l’aperçu du choix coché, au chiffre près', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.apercu).mockImplementation(async (_id: number, mode: 'ignorer' | 'zero') => apercuDe(mode));
    mocked(inventaireService.valider).mockResolvedValue({
      id: 7, numero: 'INV-2026-00007', lignes_ajustees: 21, unites_en_plus: 0, unites_en_moins: 1716, valeur_ecart: -25884584,
    });
    renderPage();

    await user.click(await screen.findByRole('button', { name: 'Valider l’inventaire' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/1 produit compté sur 2/)).toBeInTheDocument();
    expect(within(dialog).getByRole('radio', { name: 'Garder leur stock' })).toBeChecked();
    await waitFor(() => expect(inventaireService.apercu).toHaveBeenCalledWith(7, 'ignorer'));
    // Écart net et manquants : −517 900 (la même valeur que l'API).
    expect(await within(dialog).findAllByText(/517\s900/)).toHaveLength(2);
    expect(within(dialog).getByRole('button', { name: 'Valider et ajuster le stock' })).toBeEnabled();

    // « Les sortir du stock » : l'aperçu de ce choix, et le bouton dit ce qui sort.
    await user.click(within(dialog).getByRole('radio', { name: 'Les sortir du stock' }));
    await waitFor(() => expect(inventaireService.apercu).toHaveBeenCalledWith(7, 'zero'));
    expect(within(dialog).getByText(/tenu pour absent : 1\s711 articles sortis du stock, valeur 25\s366\s684/)).toBeInTheDocument();
    const bouton = await within(dialog).findByRole('button', { name: /Valider et sortir 1\s711 articles \(25\s366\s684/ });
    await user.click(bouton);

    await waitFor(() => expect(inventaireService.valider).toHaveBeenCalledWith(7, 'zero'));
    expect(toast.success).toHaveBeenCalledWith('Inventaire INV-2026-00007 validé : 21 produits ajustés');
  });

  it('lot 12-B : comptage ancien signalé ; produits à recompter listés, validation bloquée', async () => {
    const user = userEvent.setup();
    const ilYa10Jours = new Date(Date.now() - 10 * 86_400_000).toISOString();
    mocked(inventaireService.apercu).mockResolvedValue(
      apercuDe('ignorer', {
        plus_ancien_comptage: ilYa10Jours,
        a_recompter: [
          { produit_id: 1, reference: 'CLV-001', nom: 'Clavier AZERTY' },
          { produit_id: 2, reference: 'SOU-002', nom: 'Souris optique' },
          { produit_id: 3, reference: 'ECR-003', nom: 'Écran 24 pouces' },
        ],
      })
    );
    renderPage();

    await user.click(await screen.findByRole('button', { name: 'Valider l’inventaire' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/plus ancien comptage date du .+ \(10 jours\)/)).toBeInTheDocument();
    expect(within(dialog).getByText(/3 produits à recompter/)).toBeInTheDocument();
    await user.click(within(dialog).getByText('Voir les produits à recompter'));
    expect(within(dialog).getByText('Écran 24 pouces')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Valider et ajuster le stock' })).toBeDisabled();
  });

  it('lot 12-B : un refus RECOMPTAGE_REQUIS à la validation affiche tous les produits', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.apercu).mockResolvedValue(apercuDe('ignorer'));
    mocked(inventaireService.valider).mockRejectedValue({
      response: {
        status: 409,
        data: {
          success: false,
          error: 'Le stock de 2 produits a changé depuis leur comptage : recomptez-les avant de valider.',
          code: 'RECOMPTAGE_REQUIS',
          a_recompter: [
            { produit_id: 1, reference: 'CLV-001', nom: 'Clavier AZERTY' },
            { produit_id: 2, reference: 'SOU-002', nom: 'Souris optique' },
          ],
        },
      },
    });
    renderPage();

    await user.click(await screen.findByRole('button', { name: 'Valider l’inventaire' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: 'Valider et ajuster le stock' }));
    const alerte = await within(dialog).findByRole('alert');
    expect(alerte).toHaveTextContent(/2 produits à recompter/);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('un inventaire validé se lit sans champ de saisie ni scan', async () => {
    mocked(inventaireService.getById).mockResolvedValue({
      ...entete,
      statut: 'valide',
      date_validation: '2026-11-10T17:00:00.000Z',
      valide_par_nom: 'Awa Koné',
    });
    renderPage();

    const table = await screen.findByRole('table', { name: /Feuille de comptage/ });
    expect(screen.queryByLabelText('Scanner un article')).not.toBeInTheDocument();
    expect(within(table).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(table).getByText('Non compté')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Valider l’inventaire' })).not.toBeInTheDocument();
    expect(screen.getByText(/validé le .+ par Awa Koné/)).toBeInTheDocument();
  });

  it('lot 12-F : l’en-tête d’un inventaire validé montre manquants et surplus séparés', async () => {
    mocked(inventaireService.getById).mockResolvedValue({
      ...entete,
      statut: 'valide',
      date_validation: '2026-11-10T17:00:00.000Z',
      valide_par_nom: 'Awa Koné',
      valeur_ecart: -466145.66,
      valeur_manquants: -480145.66,
      valeur_surplus: 14000,
    });
    renderPage();
    await screen.findByRole('table', { name: /Feuille de comptage/ });
    // Le net seul (« −466 146 ») cachait 480 146 de manquants et 14 000 de surplus.
    expect(screen.getByText(/^−480\s146\sFCFA manquants · \+14\s000\sFCFA en trop$/)).toBeInTheDocument();
  });

  it('lot 12-F : pas de détail quand il n’y a aucun écart en valeur', async () => {
    mocked(inventaireService.getById).mockResolvedValue({ ...entete, valeur_ecart: 0, valeur_manquants: 0, valeur_surplus: 0 });
    renderPage();
    await screen.findByRole('table', { name: /Feuille de comptage/ });
    expect(screen.queryByText(/manquants ·/)).not.toBeInTheDocument();
  });

  it('une feuille qui ne charge pas ne ressemble pas à une feuille vide', async () => {
    mocked(inventaireService.getLignes).mockRejectedValue(new Error('Network Error'));
    renderPage();

    expect(await screen.findByText('Impossible de charger la feuille de comptage')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeInTheDocument();
    expect(screen.queryByText('La feuille est vide')).not.toBeInTheDocument();
  });
});
