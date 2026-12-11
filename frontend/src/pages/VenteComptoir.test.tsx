import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import VenteComptoir from './VenteComptoir';
import { ConfirmProvider } from '../components/ui/confirm-dialog';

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
import { SCANNER } from '../hooks/useScanner';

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
      <ConfirmProvider>
        <VenteComptoir />
      </ConfirmProvider>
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

    const dialog = await screen.findByRole('region', { name: 'Vente enregistrée' });
    expect(within(dialog).getByText('FAC-2026-00120')).toBeInTheDocument();
    expect(printTicket).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Imprimer le ticket' }));
    expect(printTicket).toHaveBeenCalledWith(120, { especesRecues: 10000, monnaieRendue: 5000 });

    await user.click(within(dialog).getByRole('button', { name: 'Nouvelle vente' }));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Vente enregistrée' })).not.toBeInTheDocument()
    );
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

  it('lot 07-F : caisse fermée, rien ne s’encaisse — espèces comme Wave', async () => {
    mocked(caisseService.getSessionActive).mockResolvedValue(null);
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');

    expect(await screen.findByText(/est fermée : ouvrez-la pour encaisser en espèces/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeDisabled();

    await user.click(screen.getByRole('radio', { name: 'Wave' }));
    expect(await screen.findByText(/est fermée : ouvrez-la pour encaisser par Wave/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeDisabled();
    expect(factureService.createVenteComptoir).not.toHaveBeenCalled();
  });

  it('lot 07-F : Moov Money se choisit, l’ancien « Mobile Money » sans opérateur ne se propose plus', async () => {
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    expect(screen.getByRole('radio', { name: 'Moov Money' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Mobile Money' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Moov Money' }));
    expect(screen.getByLabelText(/Référence/)).toBeInTheDocument();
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
    expect(screen.queryByRole('region', { name: 'Vente enregistrée' })).not.toBeInTheDocument();
    expect(screen.getByText('T-shirt bleu M')).toBeInTheDocument();

    // Le caissier réessaie : la même clé part, le serveur retrouve la vente s'il l'avait écrite.
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await screen.findByRole('region', { name: 'Vente enregistrée' });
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
    const dialog = await screen.findByRole('region', { name: 'Vente enregistrée' });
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
    expect(screen.queryByRole('region', { name: 'Vente enregistrée' })).not.toBeInTheDocument();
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
    const dialog = await screen.findByRole('region', { name: 'Vente enregistrée' });
    expect(within(dialog).getByText('FAC-2026-00118')).toBeInTheDocument();
    const cleEnvoyee = mocked(factureService.createVenteComptoir).mock.calls[0][0].idempotency_key;
    expect(mocked(factureService.getVenteComptoir)).toHaveBeenCalledWith(cleEnvoyee);
  });
  it('lot 4 : boutons −, + et « Retirer » en cible tactile de 44 px (36 px au-delà de 640 px)', async () => {
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    for (const name of [
      'Diminuer la quantité — T-shirt bleu M',
      'Augmenter la quantité — T-shirt bleu M',
      'Retirer T-shirt bleu M de la vente',
    ]) {
      const bouton = screen.getByRole('button', { name });
      expect(bouton).toHaveClass('h-11', 'w-11', 'sm:h-9', 'sm:w-9');
      // Une classe h-9 de la page l'emporterait sur la cible de 44 px.
      expect(bouton.className.split(/\s+/)).not.toContain('h-9');
    }
  });

  it('lot 4 : paiement mobile, la référence facultative part avec le paiement et s’efface en repassant aux espèces', async () => {
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    // Espèces : pas de référence à saisir.
    expect(screen.queryByLabelText(/^Référence/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Wave' }));
    const reference = screen.getByLabelText(/^Référence/);
    expect(reference).toHaveAccessibleDescription('Numéro de la transaction Wave, imprimé sur le ticket');
    expect(reference).toHaveAttribute('maxLength', '100');
    await user.type(reference, '  WV-778  ');

    // L'opérateur se corrige : la référence reste.
    await user.click(screen.getByRole('radio', { name: 'Orange Money' }));
    expect(screen.getByLabelText(/^Référence/)).toHaveValue('  WV-778  ');
    // Retour aux espèces puis à Wave : plus rien.
    await user.click(screen.getByRole('radio', { name: 'Espèces' }));
    expect(screen.queryByLabelText(/^Référence/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Wave' }));
    expect(screen.getByLabelText(/^Référence/)).toHaveValue('');

    await user.type(screen.getByLabelText(/^Référence/), ' WV-779 ');
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await waitFor(() => expect(factureService.createVenteComptoir).toHaveBeenCalledTimes(1));
    expect(mocked(factureService.createVenteComptoir).mock.calls[0][0]).toMatchObject({
      paiements: [{ methode_paiement: 'wave', reference: 'WV-779' }],
      especes_recues: undefined,
    });
  });

  it('lot 4 : sans référence saisie, le paiement mobile n’en envoie pas (schéma strict)', async () => {
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    await user.click(screen.getByRole('radio', { name: 'MTN Money' }));
    await user.type(screen.getByLabelText(/^Référence/), '   ');
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await waitFor(() => expect(factureService.createVenteComptoir).toHaveBeenCalledTimes(1));
    expect(mocked(factureService.createVenteComptoir).mock.calls[0][0].paiements).toEqual([
      { methode_paiement: 'mtn_money' },
    ]);
  });

  it('lot 4 : réponse idempotente, la monnaie se lit sur les espèces enregistrées par le serveur', async () => {
    mocked(factureService.createVenteComptoir).mockResolvedValueOnce({
      idempotent: true,
      facture_id: 122,
      numero_facture: 'FAC-2026-00122',
      total: 2500,
      paiements: [{ paiement_id: 7, methode_paiement: 'espece', montant: 2500 }],
      especes_recues: 10000,
      monnaie_rendue: 7500,
      message: 'Vente FAC-2026-00122 déjà enregistrée : 2 500 FCFA. Monnaie à rendre : 7 500 FCFA.',
    });
    const user = userEvent.setup();
    renderPage();
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
    // Après une coupure, le caissier a retapé un autre montant reçu.
    await user.type(screen.getByLabelText('Espèces reçues'), '20000');
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));

    const dialog = await screen.findByRole('region', { name: 'Vente enregistrée' });
    expect(plain(dialog.textContent)).toContain('7 500 FCFA');
    expect(plain(dialog.textContent)).toContain('sur 10 000 FCFA reçus');
    expect(plain(dialog.textContent)).not.toContain('20 000');
    await user.click(within(dialog).getByRole('button', { name: 'Imprimer le ticket' }));
    expect(printTicket).toHaveBeenCalledWith(122, { especesRecues: 10000, monnaieRendue: 7500 });
    // Lot 07-D : panneau au lieu d'une fenêtre ; ses boutons gardent la cible tactile de 44 px.
    expect(within(dialog).getByRole('button', { name: 'Nouvelle vente' })).toHaveClass('h-11', 'sm:h-9');
  });
});

/**
 * Lot 07-D (défaut D4) : le scan arrive toujours au panier, où que soit le
 * curseur. userEvent tape sans pause : ses frappes ont le rythme d'une
 * douchette. L'écart toléré est élargi ici pour qu'une machine chargée ne
 * fasse pas échouer la reconnaissance (le rythme lui-même est testé dans
 * useScanner.test.ts).
 */
describe('VenteComptoir — lot 07-D, le scan arrive toujours au panier', () => {
  const CABLE = '3700000000028';
  const cable = { id: 9, reference: 'CBL-HDMI', nom: 'Câble HDMI 2 m', code_barre: CABLE, prix_vente: '3500.00', stock: 20 };
  const ecartParDefaut = SCANNER.ecartMaxMs;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    SCANNER.ecartMaxMs = 1000;
    APRES_COUPURE.delaiMs = 0;
    reinitialiserReseauPourTests(true);
    mocked(ventesService.getLocations).mockResolvedValue([{ id: 1, code: 'MAG-1', nom: 'Boutique Cocody', est_principal: true }]);
    mocked(stockLocationService.getStockLevels).mockResolvedValue([
      { produit_id: 5, quantite_disponible: 10 },
      { produit_id: 9, quantite_disponible: 20 },
    ]);
    mocked(ventesService.searchFuzzy).mockImplementation(async (q: string) =>
      q === BARCODE ? [tshirt] : q === CABLE ? [cable] : []
    );
    mocked(tiersService.getComptoir).mockResolvedValue(comptoir);
    mocked(caisseService.getMagasins).mockResolvedValue([{ id: 3, location_id: 1, nom: 'Boutique Cocody' }]);
    mocked(caisseService.getSessionActive).mockResolvedValue({ id: 99 });
    mocked(factureService.createVenteComptoir).mockResolvedValue({
      idempotent: false,
      facture_id: 120,
      numero_facture: 'FAC-2026-00120',
      total: 2500,
      paiements: [{ paiement_id: 1, methode_paiement: 'espece', montant: 2500 }],
      especes_recues: 2500,
      monnaie_rendue: 0,
      message: 'Vente FAC-2026-00120 : 2 500 FCFA payés en espèces.',
    });
  });

  afterEach(() => {
    SCANNER.ecartMaxMs = ecartParDefaut;
    vi.unstubAllGlobals();
  });

  const quantite = (nom: string) => screen.getByRole('textbox', { name: `Quantité — ${nom}` });
  const avis = () => document.getElementById('comptoir-avis');

  async function pageAvecTshirt(user: ReturnType<typeof userEvent.setup>) {
    renderPage();
    await screen.findByText('Client comptoir');
    await scan(user, BARCODE);
    await screen.findByText('T-shirt bleu M');
  }

  it('D4 · après un clic sur « + » : le câble scanné entre, le T-shirt ne prend pas une pièce de plus', async () => {
    const user = userEvent.setup();
    await pageAvecTshirt(user);
    const plus = screen.getByRole('button', { name: 'Augmenter la quantité — T-shirt bleu M' });
    await user.click(plus);
    expect(quantite('T-shirt bleu M')).toHaveValue('2');
    // Le curseur revient au champ de scan…
    const champScan = screen.getByRole('combobox', { name: 'Ajouter un article' });
    await waitFor(() => expect(champScan).toHaveFocus());
    // …et même s'il était resté sur « + », l'Entrée du scan ne le déclenche pas.
    plus.focus();
    await user.keyboard(`${CABLE}{Enter}`);

    expect(await screen.findByText('Câble HDMI 2 m')).toBeInTheDocument();
    expect(quantite('T-shirt bleu M')).toHaveValue('2');
    expect(quantite('Câble HDMI 2 m')).toHaveValue('1');
  });

  it('D4 · dans la case quantité : le câble entre et la quantité reste celle d’avant le scan', async () => {
    const user = userEvent.setup();
    await pageAvecTshirt(user);
    await user.click(quantite('T-shirt bleu M'));
    await user.keyboard(`${CABLE}{Enter}`);

    expect(await screen.findByText('Câble HDMI 2 m')).toBeInTheDocument();
    await waitFor(() => expect(quantite('T-shirt bleu M')).toHaveValue('1'));
    const encaisser = screen.getByRole('button', { name: /Encaisser/ });
    expect(plain(encaisser.textContent)).toContain('6 000 FCFA');
  });

  it('D4 · dans « Espèces reçues » : rien n’est encaissé, le champ est vidé et le câble entre', async () => {
    const user = userEvent.setup();
    await pageAvecTshirt(user);
    const recu = screen.getByLabelText('Espèces reçues');
    await user.click(recu);
    await user.keyboard('37000000{Enter}');
    // EAN-8 inconnu : rien n'entre, la vente ne part pas, le champ retrouve sa valeur.
    await waitFor(() => expect(avis()).toHaveTextContent('Aucun article pour « 37000000 » dans ce magasin'));
    expect(recu).toHaveValue('');
    expect(factureService.createVenteComptoir).not.toHaveBeenCalled();

    await user.click(recu);
    await user.keyboard(`${CABLE}{Enter}`);
    expect(await screen.findByText('Câble HDMI 2 m')).toBeInTheDocument();
    expect(recu).toHaveValue('');
    expect(factureService.createVenteComptoir).not.toHaveBeenCalled();
  });

  it('D4 · pendant « Vente enregistrée » : l’article scanné ouvre la vente suivante, avec une nouvelle clé', async () => {
    const user = userEvent.setup();
    await pageAvecTshirt(user);
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    const panneau = await screen.findByRole('region', { name: 'Vente enregistrée' });
    expect(within(panneau).getByText('FAC-2026-00120')).toBeInTheDocument();
    // Le curseur est déjà dans le champ de scan : on scanne sans rien toucher.
    const champScan = screen.getByRole('combobox', { name: 'Ajouter un article' });
    await waitFor(() => expect(champScan).toHaveFocus());
    await user.keyboard(`${CABLE}{Enter}`);

    expect(await screen.findByText('Câble HDMI 2 m')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Vente enregistrée' })).not.toBeInTheDocument();
    expect(screen.queryByText('T-shirt bleu M')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    await waitFor(() => expect(factureService.createVenteComptoir).toHaveBeenCalledTimes(2));
    const [premiere, seconde] = mocked(factureService.createVenteComptoir).mock.calls.map((c) => c[0]);
    expect(seconde.lignes).toEqual([{ produit_id: 9, quantite: 1, prix_unitaire: 3500 }]);
    expect(seconde.idempotency_key).not.toBe(premiere.idempotency_key);
  });

  it('pendant le panneau, un scan tombé sur un bouton ouvre aussi la vente suivante', async () => {
    const user = userEvent.setup();
    await pageAvecTshirt(user);
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    const panneau = await screen.findByRole('region', { name: 'Vente enregistrée' });
    within(panneau).getByRole('button', { name: 'Imprimer le ticket' }).focus();
    await user.keyboard(`${CABLE}{Enter}`);
    expect(await screen.findByText('Câble HDMI 2 m')).toBeInTheDocument();
    expect(printTicket).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Vente enregistrée' })).not.toBeInTheDocument();
  });

  it('code inconnu dans le champ de scan : message visible, bip, puis le scan suivant entre', async () => {
    const start = vi.fn();
    class FauxAudio {
      currentTime = 0;
      destination = {};
      createOscillator() {
        return { type: '', frequency: { value: 0 }, connect: vi.fn(), start, stop: vi.fn(), onended: null };
      }
      createGain() {
        return { gain: { value: 0 }, connect: vi.fn() };
      }
      close() {
        return Promise.resolve();
      }
    }
    vi.stubGlobal('AudioContext', FauxAudio);
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Client comptoir');
    const champScan = screen.getByRole('combobox', { name: 'Ajouter un article' });
    await user.click(champScan);
    await user.keyboard('99999999{Enter}');
    await waitFor(() =>
      expect(avis()).toHaveTextContent('Aucun article pour « 99999999 » dans ce magasin : rien n’a été ajouté.')
    );
    expect(start).toHaveBeenCalledTimes(1);
    // Le texte inconnu est sélectionné : le scan suivant le remplace.
    await user.keyboard(`${BARCODE}{Enter}`);
    expect(await screen.findByText('T-shirt bleu M')).toBeInTheDocument();
    expect(avis()).toHaveTextContent('');
  });

  it('code inconnu sans API audio : le message suffit, rien ne casse', async () => {
    vi.stubGlobal('AudioContext', undefined);
    const user = userEvent.setup();
    await pageAvecTshirt(user);
    screen.getByRole('button', { name: 'Augmenter la quantité — T-shirt bleu M' }).focus();
    await user.keyboard('12345678{Enter}');
    await waitFor(() => expect(avis()).toHaveTextContent('Aucun article pour « 12345678 »'));
    expect(quantite('T-shirt bleu M')).toHaveValue('1');
  });

  it('quantité tapée au-delà du stock : ramenée au stock du magasin, avec un message en français', async () => {
    SCANNER.ecartMaxMs = ecartParDefaut;
    const user = userEvent.setup({ delay: 60 });
    await pageAvecTshirt(user);
    const champ = quantite('T-shirt bleu M');
    await user.clear(champ);
    await user.type(champ, '50');
    expect(champ).toHaveValue('10');
    expect(avis()).toHaveTextContent('Quantité de T-shirt bleu M ramenée à 10 : c’est le stock de ce magasin.');
    expect(screen.getByRole('button', { name: /Encaisser/ })).toBeEnabled();
  });

  it('espèces reçues plus de 10 fois le total : confirmation qui dit la monnaie, annulable', async () => {
    const user = userEvent.setup();
    await pageAvecTshirt(user);
    await user.type(screen.getByLabelText('Espèces reçues'), '30000');
    await user.click(screen.getByRole('button', { name: /Encaisser/ }));

    const fenetre = await screen.findByRole('dialog', { name: 'Montant reçu inhabituel' });
    await user.click(within(fenetre).getByRole('button', { name: 'Corriger le montant reçu' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(factureService.createVenteComptoir).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /Encaisser/ }));
    const encore = await screen.findByRole('dialog', { name: 'Montant reçu inhabituel' });
    await user.click(within(encore).getByRole('button', { name: /^Encaisser et rendre 27\s500\sFCFA$/ }));
    await waitFor(() => expect(factureService.createVenteComptoir).toHaveBeenCalledTimes(1));
    expect(mocked(factureService.createVenteComptoir).mock.calls[0][0]).toMatchObject({ especes_recues: 30000 });
  });

  it('un scan pendant l’encaissement n’entre pas dans le panier envoyé : il est refusé à voix haute', async () => {
    let terminer: (v: unknown) => void = () => undefined;
    mocked(factureService.createVenteComptoir).mockImplementationOnce(
      () => new Promise((resolve) => {
        terminer = resolve;
      })
    );
    const user = userEvent.setup();
    await pageAvecTshirt(user);
    const encaisser = screen.getByRole('button', { name: /Encaisser/ });
    await user.click(encaisser);
    encaisser.focus();
    await user.keyboard(`${CABLE}{Enter}`);
    await waitFor(() => expect(avis()).toHaveTextContent(/non ajouté : encaissement en cours/));
    expect(screen.queryByText('Câble HDMI 2 m')).not.toBeInTheDocument();
    expect(mocked(factureService.createVenteComptoir).mock.calls[0][0].lignes).toHaveLength(1);
    await act(async () => {
      terminer({
        idempotent: false,
        facture_id: 120,
        numero_facture: 'FAC-2026-00120',
        total: 2500,
        paiements: [],
        especes_recues: 2500,
        monnaie_rendue: 0,
        message: 'ok',
      });
    });
    await screen.findByRole('region', { name: 'Vente enregistrée' });
  });
});
