import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import VenteComptoir from './VenteComptoir';

vi.mock('../services/api', () => ({
  factureService: { createVenteComptoir: vi.fn(), getVenteComptoir: vi.fn() },
  ventesService: { getLocations: vi.fn(), searchFuzzy: vi.fn() },
  stockLocationService: { getStockLevels: vi.fn() },
  produitService: { getStockEmplacements: vi.fn() },
  tiersService: { getComptoir: vi.fn(), getById: vi.fn(), search: vi.fn(), createClient: vi.fn() },
  caisseService: { getMagasins: vi.fn(), getSessionActive: vi.fn() },
}));

vi.mock('../utils/ticket', () => ({ printTicket: vi.fn() }));

vi.mock('../lib/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 7, role: 'caissier' }, hasRole: (...r: string[]) => r.includes('caissier') }),
  useAuth: () => ({ user: { id: 7, role: 'caissier' }, hasRole: (...r: string[]) => r.includes('caissier') }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import { caisseService, factureService, produitService, stockLocationService, tiersService, ventesService } from '../services/api';
import { printTicket } from '../utils/ticket';
import { toast } from 'sonner';
import { APRES_COUPURE } from '../utils/apresCoupure';
import { reinitialiserReseauPourTests } from '../hooks/useNetworkStatus';

const mocked = <T,>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;
const plain = (text: string | null | undefined) => (text ?? '').split(String.fromCharCode(0xa0)).join(' ').split(String.fromCharCode(0x202f)).join(' ');

const BARCODE = '3700000000011';
const tshirt = {
  id: 5,
  reference: 'TS-BL-M',
  nom: 'T-shirt bleu M',
  code_barre: BARCODE,
  prix_vente: '2500.00',
  prix_achat: '1200.00',
  stock: 10,
  stock_min: 1,
};
const comptoir = {
  id: 28,
  code: 'PASS',
  raison_sociale: 'Client comptoir',
  prenom: null,
  telephone: null,
  est_client: true,
  est_fournisseur: false,
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/vente-comptoir']}>
      <VenteComptoir />
    </MemoryRouter>
  );
}

async function scan(user: ReturnType<typeof userEvent.setup>, code: string) {
  const search = screen.getByRole('combobox', { name: 'Ajouter un article' });
  await user.click(search);
  await user.type(search, `${code}{Enter}`);
}

describe('VenteComptoir', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    APRES_COUPURE.delaiMs = 0;
    reinitialiserReseauPourTests(true);
    mocked(ventesService.getLocations).mockResolvedValue([{ id: 1, code: 'MAG-1', nom: 'Boutique Cocody', est_principal: true }]);
    mocked(stockLocationService.getStockLevels).mockResolvedValue([{ produit_id: 5, quantite_disponible: 10 }]);
    mocked(ventesService.searchFuzzy).mockImplementation(async (q: string) => (q === BARCODE ? [tshirt] : []));
    mocked(tiersService.getComptoir).mockResolvedValue(comptoir);
    mocked(caisseService.getMagasins).mockResolvedValue([{ id: 3, location_id: 1, nom: 'Boutique Cocody' }]);
    mocked(caisseService.getSessionActive).mockResolvedValue({ id: 99 });
    mocked(factureService.createVenteComptoir).mockResolvedValue({
      idempotent: false,
      facture_id: 120,
      numero_facture: 'FAC-2026-00120',
      total: 5000,
      paiements: [{ paiement_id: 1, methode_paiement: 'espece', montant: 5000 }],
      especes_recues: 10000,
      monnaie_rendue: 5000,
      message: 'Vente FAC-2026-00120 : 5 000 FCFA payés en espèces.',
    });
  });

  it('scanne deux fois le même article, encaisse en espèces et affiche la monnaie à rendre', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Client comptoir');

    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    await scan(user, BARCODE);
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Quantité — T-shirt bleu M' })).toHaveValue('2')
    );

    await user.type(screen.getByLabelText('Espèces reçues'), '10000');
    expect(plain(screen.getByText('Monnaie à rendre').parentElement?.textContent)).toContain('5 000');

    await user.click(screen.getByRole('button', { name: /Encaisser/ }));

    await waitFor(() => expect(factureService.createVenteComptoir).toHaveBeenCalledTimes(1));
    const payload = mocked(factureService.createVenteComptoir).mock.calls[0][0];
    expect(payload).toMatchObject({
      tiers_id: undefined,
      location_id: 1,
      lignes: [{ produit_id: 5, quantite: 2, prix_unitaire: 2500 }],
      paiements: [{ methode_paiement: 'espece' }],
      especes_recues: 10000,
    });
    expect(payload.idempotency_key).toMatch(/^comptoir-/);

    const dialog = await screen.findByRole('dialog', { name: 'Vente enregistrée' });
    expect(within(dialog).getByText('FAC-2026-00120')).toBeInTheDocument();
    expect(printTicket).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Imprimer le ticket' }));
    expect(printTicket).toHaveBeenCalledWith(120, { especesRecues: 10000, monnaieRendue: 5000 });

    await user.click(within(dialog).getByRole('button', { name: 'Nouvelle vente' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('Aucun article scanné')).toBeInTheDocument();
  });

  it('lot 03-B : un prix en centimes donne une ligne au franc, et les espèces envoyées sont un montant entier', async () => {
    mocked(ventesService.searchFuzzy).mockImplementation(async (q: string) =>
      q === BARCODE ? [{ ...tshirt, prix_vente: '3333.33' }] : []
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Client comptoir');
    await scan(user, BARCODE);
    const qty = await screen.findByRole('textbox', { name: 'Quantité — T-shirt bleu M' });
    await user.clear(qty);
    await user.type(qty, '3');

    // 3 × 3 333,33 = 9 999,99 : la ligne vaut 10 000, comme sur la facture enregistrée.
    const encaisser = screen.getByRole('button', { name: /Encaisser/ });
    expect(plain(encaisser.textContent)).toContain('10 000 FCFA');
    await user.click(encaisser);
    await waitFor(() => expect(factureService.createVenteComptoir).toHaveBeenCalledTimes(1));
    expect(mocked(factureService.createVenteComptoir).mock.calls[0][0]).toMatchObject({
      lignes: [{ produit_id: 5, quantite: 3, prix_unitaire: 3333.33 }],
      especes_recues: 10000,
    });
  });

  it('bloque les espèces quand la caisse du magasin est fermée, mais laisse payer par mobile money', async () => {
    mocked(caisseService.getSessionActive).mockResolvedValue(null);
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');

    expect(await screen.findByText(/est fermée : ouvrez-la pour encaisser des espèces/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeDisabled();

    await user.click(screen.getByRole('radio', { name: 'Wave' }));
    const encaisser = screen.getByRole('button', { name: /Encaisser/ });
    expect(encaisser).toBeEnabled();
    await user.click(encaisser);
    await waitFor(() => expect(factureService.createVenteComptoir).toHaveBeenCalled());
    expect(mocked(factureService.createVenteComptoir).mock.calls[0][0]).toMatchObject({
      paiements: [{ methode_paiement: 'wave' }],
      especes_recues: undefined,
    });
  });

  it('refuse des espèces reçues inférieures au total', async () => {
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    await user.type(screen.getByLabelText('Espèces reçues'), '1000');
    expect(screen.getByText('Il manque')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeDisabled();
  });

  it('lot 07-C : au-delà du stock du magasin, Encaisser est bloqué et l’écran dit où en trouver', async () => {
    mocked(stockLocationService.getStockLevels).mockResolvedValue([{ produit_id: 5, quantite_disponible: 1 }]);
    mocked(produitService.getStockEmplacements).mockResolvedValue([
      { location_id: 2, code: 'MAG-2', nom: 'Vridi', location_type: 'magasin', quantite: 12 },
      { location_id: 1, code: 'MAG-1', nom: 'Boutique Cocody', location_type: 'magasin', quantite: 1 },
    ]);
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeEnabled();

    await scan(user, BARCODE);
    expect(await screen.findByText(/Ailleurs : 12 à Vridi\./)).toBeInTheDocument();
    expect(screen.getByText(/1 disponible dans cet emplacement/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeDisabled();
    expect(screen.getByText(/réduisez-la ou retirez l’article pour encaisser/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Diminuer la quantité — T-shirt bleu M' }));
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeEnabled();
    expect(factureService.createVenteComptoir).not.toHaveBeenCalled();
  });

  it('imprime le ticket automatiquement quand le poste le demande', async () => {
    localStorage.setItem('vente-comptoir:impression-auto', '1');
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await waitFor(() => expect(printTicket).toHaveBeenCalledWith(120, { especesRecues: 2500, monnaieRendue: 5000 }));
  });

  it('dit pourquoi la vente a échoué sans rien vider', async () => {
    mocked(factureService.createVenteComptoir).mockRejectedValue({
      isAxiosError: true,
      response: { status: 422, data: { error: 'Stock insuffisant pour « T-shirt bleu M » : 0 disponible(s) à cet emplacement, 1 demandé(s).' } },
    });
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(screen.getByText('T-shirt bleu M')).toBeInTheDocument();
  });

  it('coupure réseau (29-A, 29-B) : la vente absente du serveur → « pas enregistrée », même clé au nouvel essai', async () => {
    mocked(factureService.createVenteComptoir).mockRejectedValueOnce({
      isAxiosError: true,
      code: 'ERR_NETWORK',
      message: 'Network Error',
    });
    mocked(factureService.getVenteComptoir).mockRejectedValueOnce({
      response: { status: 404, data: { error: 'Aucune vente enregistrée sous cette clé.', code: 'VENTE_ABSENTE' } },
    });
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');

    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Vente pas enregistrée/)));
    const cle = mocked(factureService.createVenteComptoir).mock.calls[0][0].idempotency_key;
    expect(factureService.getVenteComptoir).toHaveBeenCalledWith(cle);
    expect(screen.queryByRole('dialog', { name: 'Vente enregistrée' })).not.toBeInTheDocument();
    expect(screen.getByText('T-shirt bleu M')).toBeInTheDocument();

    // Le caissier réessaie : la même clé part, le serveur retrouve la vente s'il l'avait écrite.
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await screen.findByRole('dialog', { name: 'Vente enregistrée' });
    const [first, second] = mocked(factureService.createVenteComptoir).mock.calls.map((call) => call[0]);
    expect(second.idempotency_key).toBe(first.idempotency_key);
  });

  it('coupure réseau pendant que le serveur écrit (29-B) : la vente est retrouvée par sa clé et affichée', async () => {
    mocked(factureService.createVenteComptoir).mockRejectedValueOnce({ code: 'ERR_NETWORK', message: 'Network Error' });
    mocked(factureService.getVenteComptoir).mockResolvedValueOnce({
      idempotent: true,
      facture_id: 121,
      numero_facture: 'FAC-2026-00121',
      total: 2500,
      paiements: [{ paiement_id: 4, methode_paiement: 'espece', montant: 2500 }],
      especes_recues: 2500,
      monnaie_rendue: 0,
      message: 'Vente FAC-2026-00121 : 2 500 FCFA payés en espèces.',
    });
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');

    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Vente enregistrée' });
    expect(within(dialog).getByText('FAC-2026-00121')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('Vente bien enregistrée malgré la coupure.');
    expect(toast.error).not.toHaveBeenCalled();
    expect(factureService.createVenteComptoir).toHaveBeenCalledTimes(1);
  });

  it('hors ligne (29-B) : Encaisser grisé avec la raison, panier gardé', async () => {
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    act(() => reinitialiserReseauPourTests(false));
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeDisabled();
    expect(screen.getByText(/^Hors ligne : rien ne peut être enregistré/)).toBeInTheDocument();
    act(() => reinitialiserReseauPourTests(true));
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeEnabled();
    expect(screen.getByText('T-shirt bleu M')).toBeInTheDocument();
  });

  it('réponse sans facture (29-A) : pas de « Vente enregistrée »', async () => {
    mocked(factureService.createVenteComptoir).mockResolvedValueOnce({ success: false, error: 'Hors ligne' });
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');

    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Le serveur n’a pas confirmé la vente. Vérifiez la connexion puis réessayez.')
    );
    expect(screen.queryByRole('dialog', { name: 'Vente enregistrée' })).not.toBeInTheDocument();
    expect(screen.getByText('T-shirt bleu M')).toBeInTheDocument();
  });

  it('clé déjà utilisée pour un autre panier (07-A) : montre la vente enregistrée, sans changer de clé', async () => {
    mocked(factureService.createVenteComptoir).mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 409,
        data: { error: 'Vente FAC-2026-00118 déjà enregistrée pour 2 500 FCFA avec cette clé, pour un autre panier. Recommencez la vente.', code: 'VENTE_CLE_AUTRE_PANIER' },
      },
    });
    mocked(factureService.getVenteComptoir).mockResolvedValueOnce({
      idempotent: true,
      facture_id: 118,
      numero_facture: 'FAC-2026-00118',
      total: 2500,
      paiements: [{ paiement_id: 9, methode_paiement: 'espece', montant: 2500 }],
      especes_recues: 5000,
      monnaie_rendue: 2500,
      message: 'Vente FAC-2026-00118 déjà enregistrée : 2 500 FCFA.',
    });
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');

    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Vente enregistrée' });
    expect(within(dialog).getByText('FAC-2026-00118')).toBeInTheDocument();
    const cleEnvoyee = mocked(factureService.createVenteComptoir).mock.calls[0][0].idempotency_key;
    expect(mocked(factureService.getVenteComptoir)).toHaveBeenCalledWith(cleEnvoyee);
  });
});
