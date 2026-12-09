import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import TiersDetail from './TiersDetail';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { acompteService, tiersService } from '../services/api';
import type { Tiers } from '../types';
import { formatDate } from '@/utils/format';

vi.mock('../services/api', () => ({
  tiersService: {
    getCompte: vi.fn(),
    getCompensations: vi.fn().mockResolvedValue([]),
    recomputeAllocation: vi.fn(),
    recordAcompteClient: vi.fn(),
    recordAcompteFournisseur: vi.fn(),
    createCompensation: vi.fn(),
    downloadRelevePdf: vi.fn(),
    update: vi.fn(),
    archiver: vi.fn(),
    reactiver: vi.fn(),
  },
  acompteService: { listForClient: vi.fn().mockResolvedValue([]), refund: vi.fn() },
  acompteFournisseurService: { listForFournisseur: vi.fn().mockResolvedValue([]), refund: vi.fn() },
  crmService: {
    getInteractions: vi.fn().mockResolvedValue([]),
    getTaches: vi.fn().mockResolvedValue([]),
    createInteraction: vi.fn(),
    deleteInteraction: vi.fn(),
    createTache: vi.fn(),
    updateTacheStatut: vi.fn(),
    deleteTache: vi.fn(),
  },
  caisseService: { getMagasins: vi.fn().mockResolvedValue([]) },
}));

vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ user: { role: 'manager' }, hasRole: (...roles: string[]) => roles.includes('manager') }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const COMPTE_MIXTE = {
  tiers: {
    id: 5,
    code: 'MIX-001',
    raison_sociale: 'CompuServices SARL',
    prenom: null,
    telephone: '+225 27 20 99 00 99',
    email: null,
    adresse: null,
    nif: null,
    rccm: null,
    est_client: true,
    est_fournisseur: true,
    credit_max: '2500000',
  },
  totaux: {
    client: { factures_dues: 2377780, acomptes_disponibles: 0, avoirs_disponibles: 0, solde_client: 2377780 },
    fournisseur: { total_facture_fourn: 969640, total_paye_fourn: 368463, total_acompte_fourn: 0, solde_fournisseur: 601177 },
    solde_net: 1776603,
  },
  mouvements: [
    { date: '2026-09-26', type: 'facture_client', reference: 'FAC-2026-00010', libelle: 'Facture', debit: 2267500, credit: 0, document_id: 10, role: 'Client' },
  ],
};

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ConfirmProvider>
        <Routes>
          <Route path="/tiers/:id" element={<TiersDetail />} />
        </Routes>
      </ConfirmProvider>
    </MemoryRouter>
  );
}

describe('TiersDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('states who owes whom in words, with neutral amounts (P32)', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue(COMPTE_MIXTE);
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1, name: 'CompuServices SARL' });

    // Tuile = label (dans sa rangée) → contenu de la carte, qui porte valeur et sens.
    const tile = (label: string) => screen.getByText(label).parentElement?.parentElement as HTMLElement;
    expect(tile('Solde client')).toHaveTextContent('Il vous doit');
    expect(tile('Solde fournisseur')).toHaveTextContent('Vous lui devez');
    expect(tile('Solde net')).toHaveTextContent('Il vous doit');
    // Aucune couleur de statut sur un solde : le sens est porté par les mots.
    const grid = screen.getByText('Solde client').closest('.grid') as HTMLElement;
    expect(grid.querySelector('[class*="text-success-"], [class*="text-danger-"], [class*="text-warning-"]')).toBeNull();
  });

  it('offers « Compenser » as the default primary action, not a categorical fill (P33)', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue(COMPTE_MIXTE);
    renderAt('/tiers/5');
    const compenser = await screen.findByRole('button', { name: 'Compenser' });
    expect(compenser.className).toContain('bg-primary');
    expect(compenser.className).not.toContain('chart-4');
  });

  it('links an invoice of the statement to its page', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue(COMPTE_MIXTE);
    renderAt('/tiers/5');
    const table = await screen.findByRole('table', { name: 'Relevé de compte' });
    expect(within(table).getByRole('link', { name: 'Ouvrir la facture FAC-2026-00010' })).toHaveAttribute('href', '/factures/10');
  });

  it('keeps the statement in one card: title, download and period on top, the table and its pagination below', async () => {
    // 30 mouvements : plus d'une page de 25, la pagination s'affiche.
    const mouvements = Array.from({ length: 30 }, (_, i) => ({
      date: `2026-09-${String((i % 28) + 1).padStart(2, '0')}`,
      type: 'facture_client',
      reference: `FAC-2026-${String(i + 1).padStart(5, '0')}`,
      libelle: 'Facture',
      debit: 10000,
      credit: 0,
      document_id: i + 1,
      role: 'Client',
    }));
    vi.mocked(tiersService.getCompte).mockResolvedValue({ ...COMPTE_MIXTE, mouvements });
    renderAt('/tiers/5');

    const table = await screen.findByRole('table', { name: 'Relevé de compte' });
    const section = screen.getByRole('region', { name: 'Relevé de compte' });
    // Une seule carte dans la section (deux boîtes empilées avant).
    const cards = Array.from(section.children);
    expect(cards).toHaveLength(1);
    const card = cards[0] as HTMLElement;

    expect(within(card).getByRole('button', { name: /Télécharger le relevé/ })).toBeInTheDocument();
    expect(within(card).getByLabelText('Du')).toBeInTheDocument();
    expect(within(card).getByLabelText('Au')).toBeInTheDocument();
    expect(card).toContainElement(table);
    // Le tableau, sous un trait, dans le corps de la carte ; la pagination dedans aussi.
    const body = table.closest('.p-0') as HTMLElement;
    expect(body.className).toContain('border-t');
    expect(within(card).getByRole('navigation', { name: 'Pagination' })).toBeInTheDocument();
    expect(within(card).getByText(/Page 1 sur 2/)).toBeInTheDocument();
  });

  it('says the contact does not exist instead of an empty page', async () => {
    vi.mocked(tiersService.getCompte).mockRejectedValue({ response: { status: 404, data: { error: 'Contact introuvable' } } });
    renderAt('/tiers/999');
    expect(await screen.findByText('Contact introuvable')).toBeInTheDocument();
    expect(screen.getByText('Ce contact n’existe pas ou a été supprimé')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Retour aux contacts' })).toHaveAttribute('href', '/tiers');
  });
});

describe('Crédit du client (lot 06-A)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tiersService.update).mockResolvedValue({});
  });

  const compte = (tiers: Record<string, unknown>) => ({
    ...COMPTE_MIXTE,
    tiers: { ...COMPTE_MIXTE.tiers, est_fournisseur: false, ...tiers },
  });
  const tuileCredit = () => screen.getByText('Crédit', { selector: 'p, dt, span, div' }).parentElement?.parentElement as HTMLElement;

  it.each([
    [{ credit_max: '2500000' }, /2\s500\s000/, 'Plafond : une vente à crédit qui le dépasse est refusée'],
    [{ credit_max: null }, /Sans limite/, 'Les ventes à crédit ne sont jamais refusées pour leur montant'],
    [{ credit_max: '0.00' }, /Pas de crédit/, 'Les ventes à crédit sont refusées ; ouvrez-en un en modifiant le contact'],
    [{ code: 'PASS', raison_sociale: 'Client comptoir', credit_max: '0.00' }, /Jamais à crédit/, 'Le client comptoir paie toujours comptant'],
    [
      { credit_bloque: true, credit_bloque_motif: 'Chèque rejeté', credit_bloque_le: '2026-12-02T10:00:00' },
      /Bloqué/,
      /Chèque rejeté · depuis le 2 déc\. 2026/,
    ],
  ])('dit le crédit en mots (%o)', async (tiers, valeur, indication) => {
    vi.mocked(tiersService.getCompte).mockResolvedValue(compte(tiers));
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1 });
    expect(tuileCredit()).toHaveTextContent(valeur);
    expect(tuileCredit()).toHaveTextContent(indication);
  });

  it('bloque le crédit avec un motif obligatoire', async () => {
    const user = userEvent.setup();
    vi.mocked(tiersService.getCompte).mockResolvedValue(compte({}));
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1 });

    await user.click(screen.getByRole('button', { name: 'Plus d’actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Débloquer le crédit' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Bloquer le crédit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Bloquer le crédit de CompuServices SARL' });

    await user.click(within(dialog).getByRole('button', { name: 'Bloquer le crédit' }));
    expect(within(dialog).getByLabelText(/Motif/)).toHaveAccessibleDescription('Indiquez pourquoi le crédit est bloqué.');
    expect(tiersService.update).not.toHaveBeenCalled();

    await user.type(within(dialog).getByLabelText(/Motif/), '  Chèque rejeté  ');
    await user.click(within(dialog).getByRole('button', { name: 'Bloquer le crédit' }));
    await waitFor(() =>
      expect(tiersService.update).toHaveBeenCalledWith(5, { credit_bloque: true, credit_bloque_motif: 'Chèque rejeté' })
    );
    await waitFor(() => expect(tiersService.getCompte).toHaveBeenCalledTimes(2));
  });

  it('débloque après confirmation, en disant ce qui revient', async () => {
    const user = userEvent.setup();
    vi.mocked(tiersService.getCompte).mockResolvedValue(
      compte({ credit_bloque: true, credit_bloque_motif: 'Chèque rejeté', credit_bloque_le: '2026-12-02T10:00:00' })
    );
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1 });

    await user.click(screen.getByRole('button', { name: 'Plus d’actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Bloquer le crédit' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Débloquer le crédit' }));
    const confirmation = await screen.findByRole('dialog', { name: /Débloquer le crédit de/ });
    expect(confirmation).toHaveTextContent(/jusqu’à son plafond de 2\s500\s000\sFCFA/);
    await user.click(within(confirmation).getByRole('button', { name: 'Débloquer le crédit' }));
    await waitFor(() => expect(tiersService.update).toHaveBeenCalledWith(5, { credit_bloque: false }));
  });

  it('ne propose pas de bloquer le crédit du client comptoir', async () => {
    const user = userEvent.setup();
    vi.mocked(tiersService.getCompte).mockResolvedValue(compte({ code: 'PASS', raison_sociale: 'Client comptoir' }));
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1 });
    const plus = screen.queryByRole('button', { name: 'Plus d’actions' });
    if (plus) {
      await user.click(plus);
      expect(screen.queryByRole('menuitem', { name: 'Bloquer le crédit' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Archiver le contact' })).toBeNull();
    }
  });
});

describe('Archiver le contact depuis sa fiche (lot 19-A)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tiersService.archiver).mockResolvedValue({ success: true, data: {} as Tiers });
    vi.mocked(tiersService.reactiver).mockResolvedValue({ success: true, data: {} as Tiers });
  });

  it('archive après une confirmation qui dit ce qui reste', async () => {
    const user = userEvent.setup();
    vi.mocked(tiersService.getCompte).mockResolvedValue(COMPTE_MIXTE);
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1 });

    await user.click(screen.getByRole('button', { name: 'Plus d’actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Réactiver le contact' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Archiver le contact' }));
    const confirmation = await screen.findByRole('dialog', { name: /Archiver le contact/ });
    expect(confirmation).toHaveTextContent(/il reste dans «\sCrédit clients\s» tant qu’il doit/);
    await user.click(within(confirmation).getByRole('button', { name: 'Archiver le contact' }));
    await waitFor(() => expect(tiersService.archiver).toHaveBeenCalledWith(5));
    await waitFor(() => expect(tiersService.getCompte).toHaveBeenCalledTimes(2));
  });

  it('un contact archivé le dit sous son nom et se réactive', async () => {
    const user = userEvent.setup();
    vi.mocked(tiersService.getCompte).mockResolvedValue({
      ...COMPTE_MIXTE,
      tiers: { ...COMPTE_MIXTE.tiers, archive_le: '2026-12-01T09:30:00' },
    });
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1 });
    expect(screen.getByText(/^Archivé le 1 déc\. 2026$/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Plus d’actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Archiver le contact' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Réactiver le contact' }));
    await waitFor(() => expect(tiersService.reactiver).toHaveBeenCalledWith(5));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Un seul solde client (lot 04-A)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const compteClient = (client: Record<string, number>, extra: Record<string, unknown> = {}) => ({
    ...COMPTE_MIXTE,
    tiers: { ...COMPTE_MIXTE.tiers, est_fournisseur: false },
    totaux: { ...COMPTE_MIXTE.totaux, client: { ...COMPTE_MIXTE.totaux.client, ...client } },
    ...extra,
  });
  const tile = (label: string) => screen.getByText(label).parentElement?.parentElement as HTMLElement;

  it('détaille le solde : factures dues, moins les acomptes et avoirs à utiliser', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue(
      compteClient({ factures_dues: 95000, acomptes_disponibles: 10000, avoirs_disponibles: 0, solde_client: 85000 })
    );
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1 });
    const solde = tile('Solde client');
    expect(solde).toHaveTextContent(/85\s000/);
    expect(solde).toHaveTextContent(/Factures dues\s*95\s000/);
    expect(solde).toHaveTextContent(/Acomptes disponibles\s*−10\s000/);
    // Rien à déduire côté avoirs : la ligne n'apparaît pas ; l'ancien « Payé » non plus.
    expect(solde).not.toHaveTextContent('Avoirs disponibles');
    expect(solde).not.toHaveTextContent('Payé');
  });

  it('une imputation est une mention : ni débit ni crédit, son montant dans la ligne', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue(
      compteClient(
        {},
        {
          mouvements: [
            { date: '2026-11-02 00:00:00', type: 'acompte_client', reference: 'ACO-7', libelle: 'Acompte n° 7', debit: 0, credit: 200000, montant_mention: null, document_id: 7, role: 'Client' },
            { date: '2026-11-03 10:00:00', type: 'application_client', reference: 'ACO-7', libelle: 'Acompte n° 7 appliqué sur FAC-2026-00010', debit: 0, credit: 0, montant_mention: 200000, document_id: 10, facture_id: 10, role: 'Client' },
          ],
        }
      )
    );
    renderAt('/tiers/5');
    const table = await screen.findByRole('table', { name: 'Relevé de compte' });
    const ligne = within(table).getByText('Imputation').closest('tr') as HTMLElement;
    expect(ligne).toHaveTextContent('Acompte n° 7 appliqué sur FAC-2026-00010');
    expect(ligne).toHaveTextContent(/200\s000/);
    const cellules = within(ligne).getAllByRole('cell');
    // Débit et crédit vides : l'acompte a déjà été crédité à son arrivée.
    expect(cellules[cellules.length - 1]).toHaveTextContent(/^$/);
    expect(cellules[cellules.length - 2]).toHaveTextContent(/^$/);
    expect(within(table).getByText('Acompte reçu').closest('tr')).toHaveTextContent(/200\s000/);
  });

  it('avec une date de début, dit le solde de la veille et celui de la fin', async () => {
    const user = userEvent.setup();
    vi.mocked(tiersService.getCompte).mockResolvedValue(
      compteClient({ solde_client: 50000 }, { releve: { client: { solde_ouverture: 70000, solde_cloture: 50000 } } })
    );
    renderAt('/tiers/5');
    await screen.findByRole('heading', { level: 1 });
    // Sans période, le solde de fin redirait la tuile : rien.
    expect(screen.queryByText(/^Solde client au /)).toBeNull();

    await user.click(screen.getByLabelText('Du'));
    const [quinze] = await screen.findAllByRole('gridcell', { name: '15' });
    await user.click(quinze);
    const aujourdhui = new Date();
    const mois = String(aujourdhui.getMonth() + 1).padStart(2, '0');
    const debut = `${aujourdhui.getFullYear()}-${mois}-15`;
    await waitFor(() => expect(tiersService.getCompte).toHaveBeenLastCalledWith(5, debut, undefined));

    const ouverture = await screen.findByText(`Solde client au ${formatDate(`${aujourdhui.getFullYear()}-${mois}-14`)}`);
    expect(ouverture.parentElement).toHaveTextContent(/70\s000.*Il vous doit/);
    const cloture = screen.getByText(`Solde client au ${formatDate(aujourdhui)}`);
    expect(cloture.parentElement).toHaveTextContent(/50\s000.*Il vous doit/);
  });
});

describe('Relevé client en PDF (lot 27-B1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const FOURNISSEUR_SEUL = {
    ...COMPTE_MIXTE,
    tiers: { ...COMPTE_MIXTE.tiers, id: 8, raison_sociale: 'HP Distribution', est_client: false, est_fournisseur: true },
    totaux: {
      client: { factures_dues: 0, acomptes_disponibles: 0, avoirs_disponibles: 0, solde_client: 0 },
      fournisseur: COMPTE_MIXTE.totaux.fournisseur,
      solde_net: -601177,
    },
    mouvements: [
      { date: '2026-11-02', type: 'facture_fourn', reference: 'FF-0012', libelle: 'Facture fournisseur', debit: 0, credit: 969640, document_id: 12, role: 'Fournisseur' },
    ],
    releve: { client: { solde_ouverture: null, solde_cloture: 0 } },
  };

  it('un contact client et fournisseur : le bouton dit « relevé client »', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue(COMPTE_MIXTE);
    renderAt('/tiers/5');
    await screen.findByRole('table', { name: 'Relevé de compte' });
    expect(screen.getByRole('button', { name: 'Télécharger le relevé client (PDF)' })).toBeInTheDocument();
  });

  it('un client seul : « Télécharger le relevé (PDF) »', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue({ ...COMPTE_MIXTE, tiers: { ...COMPTE_MIXTE.tiers, est_fournisseur: false } });
    renderAt('/tiers/5');
    await screen.findByRole('table', { name: 'Relevé de compte' });
    expect(screen.getByRole('button', { name: 'Télécharger le relevé (PDF)' })).toBeInTheDocument();
  });

  it('un fournisseur sans mouvement client : pas de relevé client à télécharger', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue(FOURNISSEUR_SEUL);
    renderAt('/tiers/8');
    await screen.findByRole('table', { name: 'Relevé de compte' });
    expect(screen.queryByRole('button', { name: /Télécharger le relevé/ })).toBeNull();
  });

  it('un ancien débiteur sans la case « Client » garde son relevé client', async () => {
    vi.mocked(tiersService.getCompte).mockResolvedValue({
      ...FOURNISSEUR_SEUL,
      mouvements: [
        ...FOURNISSEUR_SEUL.mouvements,
        { date: '2026-10-02', type: 'facture_client', reference: 'FAC-2026-00004', libelle: 'Facture', debit: 35000, credit: 0, document_id: 4, role: 'Client' },
      ],
      releve: { client: { solde_ouverture: null, solde_cloture: 35000 } },
    });
    renderAt('/tiers/8');
    await screen.findByRole('table', { name: 'Relevé de compte' });
    expect(screen.getByRole('button', { name: 'Télécharger le relevé client (PDF)' })).toBeInTheDocument();
  });
});

describe('Rembourser un acompte (lot 2)', () => {
  const CLIENT_SEUL = { ...COMPTE_MIXTE, tiers: { ...COMPTE_MIXTE.tiers, est_fournisseur: false } };
  const acompte = (id: number, methode: string) => ({
    id,
    date_acompte: '2026-11-02',
    methode_paiement: methode,
    montant: '10000',
    montant_restant: '10000',
    statut: 'disponible',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tiersService.getCompte).mockResolvedValue(CLIENT_SEUL);
  });

  afterEach(() => {
    vi.mocked(acompteService.listForClient).mockResolvedValue([]);
  });

  it('ne demande plus de numéro de session de caisse : un virement part sans caisse', async () => {
    const user = userEvent.setup();
    vi.mocked(acompteService.listForClient).mockResolvedValue([acompte(7, 'virement')]);
    vi.mocked(acompteService.refund).mockResolvedValue({ acompte_id: 7 });
    renderAt('/tiers/5');

    await user.click(await screen.findByRole('button', { name: 'Rembourser l’acompte n° 7' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(/Session de caisse/)).toBeNull();
    expect(within(dialog).queryByRole('spinbutton')).toBeNull();
    expect(dialog).toHaveAccessibleDescription('L’argent est rendu au client par le mode choisi, sans passer par la caisse');

    await user.click(within(dialog).getByRole('button', { name: 'Rembourser l’acompte' }));
    await waitFor(() => expect(acompteService.refund).toHaveBeenCalledTimes(1));
    const [id, payload] = vi.mocked(acompteService.refund).mock.calls[0];
    expect(id).toBe(7);
    expect(payload).toEqual({ montant: 10000, methode_paiement: 'virement', notes: undefined });
    expect(payload).not.toHaveProperty('session_caisse_id');
  });

  it('en espèces, dit que l’argent sort de la caisse ouverte du magasin de l’acompte', async () => {
    const user = userEvent.setup();
    vi.mocked(acompteService.listForClient).mockResolvedValue([acompte(8, 'espece')]);
    renderAt('/tiers/5');

    await user.click(await screen.findByRole('button', { name: 'Rembourser l’acompte n° 8' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleDescription(
      'L’argent sort de la caisse ouverte du magasin de l’acompte et est rendu au client'
    );
    expect(within(dialog).queryByLabelText(/Session de caisse/)).toBeNull();
  });
});
