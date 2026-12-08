import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import InventairePhysiqueDetail from '../InventairePhysiqueDetail';
import { ConfirmProvider } from '../../components/ui/confirm-dialog';

/**
 * Scans en rafale à la douchette : chaque passage du lecteur part, dans
 * l'ordre, avec sa propre clé — même quand la réponse du précédent tarde.
 * Avant, un passage arrivé pendant l'envoi du précédent était ignoré ou collé
 * à lui dans le champ (« 20000000000152000000000015 » → code inconnu), et la
 * validation sortait du stock des articles bien présents.
 */

vi.mock('../../services/api', () => ({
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

vi.mock('../../lib/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 1, role: 'manager' }, hasRole: (...r: string[]) => r.includes('manager') }),
  useAuth: () => ({ user: { id: 1, role: 'manager' }, hasRole: (...r: string[]) => r.includes('manager') }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { inventaireService } from '../../services/api';
import { reinitialiserReseauPourTests, signalerReponse } from '../../hooks/useNetworkStatus';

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

/** Réponse du serveur tenue en suspens, rendue quand le test le décide. */
function differe<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Sans CSS, jsdom rend le tableau ET les cartes mobiles : on lit le tableau. */
const feuille = () => screen.getByRole('table', { name: /Feuille de comptage/ });

/** Les envois au serveur, dans l'ordre : [inventaire, corps]. */
const envois = () => mocked(inventaireService.compter).mock.calls as Array<[number, Record<string, unknown>]>;

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/inventaire-physique/7']}>
      <ConfirmProvider>
        <Routes>
          <Route path="/inventaire-physique/:id" element={<InventairePhysiqueDetail />} />
        </Routes>
      </ConfirmProvider>
    </MemoryRouter>
  );
}

describe('InventairePhysiqueDetail — scans en rafale', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    reinitialiserReseauPourTests(true);
    mocked(inventaireService.getById).mockResolvedValue(entete);
    mocked(inventaireService.getLignes).mockResolvedValue(page([clavier, souris]));
  });

  it('trois passages pendant que le premier attend sa réponse partent tous, un par un, chacun avec sa clé', async () => {
    const user = userEvent.setup();
    const reponses = [differe(), differe(), differe()];
    let appel = 0;
    mocked(inventaireService.compter).mockImplementation(() => reponses[appel++].promise);
    renderPage();
    const scan = await screen.findByLabelText('Scanner un article');

    await user.type(scan, '2000000000015{Enter}');
    // Le champ se vide dès Entrée, sans attendre la réponse.
    expect(scan).toHaveValue('');
    await user.type(scan, '2000000000015{Enter}');
    await user.type(scan, 'INF-CLA-002{Enter}');
    expect(scan).toHaveValue('');

    // Un seul envoi à la fois : les deux autres attendent dans la file.
    expect(inventaireService.compter).toHaveBeenCalledTimes(1);
    expect(screen.getByText('3 scans en cours…')).toHaveAttribute('role', 'status');

    await act(async () => reponses[0].resolve({ ...souris, quantite_comptee: 8, mon_comptage: 8 }));
    await waitFor(() => expect(inventaireService.compter).toHaveBeenCalledTimes(2));
    expect(screen.getByText('2 scans en cours…')).toBeInTheDocument();

    await act(async () => reponses[1].resolve({ ...souris, quantite_comptee: 9, mon_comptage: 9 }));
    await waitFor(() => expect(inventaireService.compter).toHaveBeenCalledTimes(3));

    await act(async () => reponses[2].resolve({ ...clavier, quantite_comptee: 1, mon_comptage: 1, ecart: -3 }));
    expect(await screen.findByText('Clavier AZERTY : 1 compté')).toHaveAttribute('role', 'status');
    expect(screen.queryByText(/en cours…/)).not.toBeInTheDocument();

    // Rien de perdu ni de collé : trois codes intacts, dans l'ordre, trois clés distinctes.
    expect(envois().map(([inventaire, corps]) => [inventaire, corps.code, corps.quantite, corps.mode])).toEqual([
      [7, '2000000000015', 1, 'ajouter'],
      [7, '2000000000015', 1, 'ajouter'],
      [7, 'INF-CLA-002', 1, 'ajouter'],
    ]);
    const cles = envois().map(([, corps]) => corps.cle_client);
    for (const cle of cles) expect(cle).toMatch(/^scan-/);
    expect(new Set(cles).size).toBe(3);

    // Chaque réponse met sa ligne à jour, sans relire toute la feuille.
    expect(within(feuille()).getByLabelText('Votre comptage de Souris USB')).toHaveValue('9');
    expect(within(feuille()).getByLabelText('Votre comptage de Clavier AZERTY')).toHaveValue('1');
    expect(inventaireService.getLignes).toHaveBeenCalledTimes(1);
  });

  it('un code inconnu au milieu de la rafale est nommé, reste affiché et n’arrête pas le scan suivant', async () => {
    const user = userEvent.setup();
    const premier = differe();
    mocked(inventaireService.compter)
      .mockImplementationOnce(() => premier.promise)
      .mockRejectedValueOnce({
        response: { status: 422, data: { success: false, error: 'Aucun produit ne porte le code « 999 ».' } },
      })
      .mockResolvedValueOnce({ ...clavier, quantite_comptee: 1, mon_comptage: 1 });
    renderPage();
    const scan = await screen.findByLabelText('Scanner un article');

    await user.type(scan, '2000000000015{Enter}');
    await user.type(scan, '999{Enter}');
    await user.type(scan, 'INF-CLA-002{Enter}');
    expect(inventaireService.compter).toHaveBeenCalledTimes(1);

    await act(async () => premier.resolve({ ...souris, quantite_comptee: 8, mon_comptage: 8 }));

    // Le refus du 2ᵉ n'a pas bloqué le 3ᵉ.
    expect(await screen.findByText('Clavier AZERTY : 1 compté')).toBeInTheDocument();
    expect(envois().map(([, corps]) => corps.code)).toEqual(['2000000000015', '999', 'INF-CLA-002']);

    // Le refus reste à l'écran après le succès suivant, avec son code : le champ ne le porte plus.
    const alerte = screen.getByRole('alert');
    expect(alerte).toHaveTextContent('1 scan non compté');
    expect(alerte).toHaveTextContent('999 : Aucun produit ne porte le code « 999 ».');

    // Seul l'opérateur l'efface, et le champ reste prêt pour la suite.
    await user.click(within(alerte).getByRole('button', { name: 'Effacer la liste' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(scan).toHaveValue('');
  });

  it('coupure en pleine rafale : la file s’arrête, puis repart dans l’ordre au retour du réseau, sans double comptage', async () => {
    const user = userEvent.setup();
    const premier = differe();
    mocked(inventaireService.compter)
      .mockImplementationOnce(() => premier.promise)
      .mockResolvedValueOnce({ ...souris, quantite_comptee: 8, mon_comptage: 8 })
      .mockResolvedValueOnce({ ...souris, quantite_comptee: 9, mon_comptage: 9 })
      .mockResolvedValueOnce({ ...clavier, quantite_comptee: 1, mon_comptage: 1 });
    renderPage();
    const scan = await screen.findByLabelText('Scanner un article');

    await user.type(scan, '2000000000015{Enter}');
    await user.type(scan, '2000000000015{Enter}');
    await user.type(scan, 'INF-CLA-002{Enter}');
    // L'intercepteur d'api.ts signale la coupure ; ici le service est simulé.
    await act(async () => {
      reinitialiserReseauPourTests(false);
      premier.reject({ code: 'ERR_NETWORK', message: 'Network Error' });
    });

    expect(
      await screen.findByText(/1 scan non confirmé après une coupure : renvoi au retour du réseau/)
    ).toBeInTheDocument();
    expect(screen.getByText('2 scans en attente du réseau')).toBeInTheDocument();
    expect(inventaireService.compter).toHaveBeenCalledTimes(1);

    // Hors ligne, un nouveau passage n'est pas gardé dans le champ : il est refusé et nommé.
    await user.type(scan, '2000000000022{Enter}');
    expect(scan).toHaveValue('');
    expect(screen.getByRole('alert')).toHaveTextContent('2000000000022');
    expect(inventaireService.compter).toHaveBeenCalledTimes(1);

    act(() => signalerReponse());
    expect(await screen.findByText('Clavier AZERTY : 1 compté')).toBeInTheDocument();

    const corps = envois().map(([, c]) => c);
    expect(corps.map((c) => c.code)).toEqual(['2000000000015', '2000000000015', '2000000000015', 'INF-CLA-002']);
    // Le scan resté sans réponse repart avec SA clé ; les deux suivants gardent les leurs.
    expect(corps[1].cle_client).toBe(corps[0].cle_client);
    expect(new Set(corps.map((c) => c.cle_client)).size).toBe(3);
    expect(screen.queryByText(/scan non confirmé|en attente du réseau|en cours…/)).not.toBeInTheDocument();
  });

  it('une réponse tardive ne vole pas le focus d’une case « Compté » en cours de saisie', async () => {
    const user = userEvent.setup();
    const premier = differe();
    mocked(inventaireService.compter).mockImplementationOnce(() => premier.promise);
    renderPage();
    const scan = await screen.findByLabelText('Scanner un article');

    await user.type(scan, '2000000000015{Enter}');
    const caseClavier = within(feuille()).getByLabelText('Votre comptage de Clavier AZERTY');
    await user.click(caseClavier);
    await user.keyboard('4');

    await act(async () => premier.resolve({ ...souris, quantite_comptee: 8, mon_comptage: 8 }));
    await screen.findByText('Souris USB : 8 comptés');

    // La saisie continue : pas de perte de focus, donc pas d'enregistrement d'un « 4 » à moitié tapé.
    expect(caseClavier).toHaveFocus();
    expect(caseClavier).toHaveValue('4');
    expect(inventaireService.compter).toHaveBeenCalledTimes(1);
  });

  it('la validation attend les scans encore en file, puis recalcule l’aperçu', async () => {
    const user = userEvent.setup();
    const premier = differe();
    mocked(inventaireService.compter).mockImplementationOnce(() => premier.promise);
    mocked(inventaireService.apercu).mockResolvedValue({
      id: 7,
      numero: 'INV-2026-00007',
      non_comptes: 'ignorer',
      lignes_ajustees: 1,
      unites_en_plus: 0,
      unites_en_moins: 2,
      valeur_ecart: -2000,
      valeur_manquants: -2000,
      valeur_surplus: 0,
      sortie_non_comptes: { lignes: 1, unites: 4, valeur: 20000 },
      plus_ancien_comptage: new Date().toISOString(),
      a_recompter: [],
    });
    mocked(inventaireService.valider).mockResolvedValue({
      id: 7, numero: 'INV-2026-00007', lignes_ajustees: 1, unites_en_plus: 0, unites_en_moins: 2, valeur_ecart: -2000,
    });
    renderPage();
    const scan = await screen.findByLabelText('Scanner un article');

    await user.type(scan, '2000000000015{Enter}');
    await user.click(screen.getByRole('button', { name: 'Valider l’inventaire' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText('1 scan n’est pas encore enregistré : attendez son envoi pour valider.')
    ).toBeInTheDocument();
    // Validé maintenant, l'inventaire clos refuserait ce scan : un article présent sortirait du stock.
    const valider = await within(dialog).findByRole('button', { name: 'Valider et ajuster le stock' });
    expect(valider).toBeDisabled();

    await act(async () => premier.resolve({ ...souris, quantite_comptee: 8, mon_comptage: 8 }));
    await waitFor(() => expect(valider).toBeEnabled());
    expect(within(dialog).queryByText(/pas encore enregistré/)).not.toBeInTheDocument();
    // L'aperçu calculé pendant l'envoi est relu, scan compris.
    expect(inventaireService.apercu).toHaveBeenCalledTimes(2);

    await user.click(valider);
    await waitFor(() => expect(inventaireService.valider).toHaveBeenCalledWith(7, 'ignorer'));
  });

  it('« Compter 1 » met le scan en file et rend la main au champ pour le passage suivant', async () => {
    const user = userEvent.setup();
    mocked(inventaireService.compter).mockResolvedValue({ ...souris, quantite_comptee: 8, mon_comptage: 8 });
    renderPage();
    const scan = await screen.findByLabelText('Scanner un article');

    await user.type(scan, '2000000000015');
    await user.click(screen.getByRole('button', { name: 'Compter 1' }));

    expect(scan).toHaveValue('');
    expect(scan).toHaveFocus();
    expect(await screen.findByText('Souris USB : 8 comptés')).toBeInTheDocument();
    expect(inventaireService.compter).toHaveBeenCalledTimes(1);
  });
});
