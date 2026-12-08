import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import AvoirDetail from '../AvoirDetail';

const auth = vi.hoisted(() => ({ user: { id: 2, role: 'manager' } as { id: number; role: string } }));

vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ user: auth.user }),
  useOptionalAuth: () => ({ user: auth.user }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

// « Annuler l’avoir » passe par useConfirm() : la réponse est choisie par chaque test.
const confirmSpy = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => confirmSpy,
}));

vi.mock('../../services/api', () => ({
  creditNoteService: {
    getById: vi.fn(),
    applyToFacture: vi.fn(),
    refund: vi.fn(),
    updateStatut: vi.fn(),
    downloadPdf: vi.fn().mockResolvedValue(undefined),
  },
  factureService: { getAll: vi.fn() },
  caisseService: { getMagasins: vi.fn(), getSessionActive: vi.fn() },
  companySettingsService: { get: vi.fn().mockResolvedValue({}) },
}));

import { toast } from 'sonner';
import { caisseService, creditNoteService, factureService } from '../../services/api';
import { reinitialiserReseauPourTests } from '../../hooks/useNetworkStatus';
import { APRES_COUPURE } from '../../utils/apresCoupure';

const mocked = <T,>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;

/** Espaces insécables (U+00A0, U+202F) ramenées à une espace ordinaire. */
const sansInsecables = (t: string) => t.replace(/[\u00A0\u202F]/g, ' ');
/** Texte d'un nœud, espaces insécables normalisés. */
const textOf = (el: Element | null) => sansInsecables(el?.textContent ?? '');
/** Texte d'un nœud, espaces insécables normalisés et espaces répétées réduites. */
const lu = (el: Element | null) => textOf(el).replace(/\s+/g, ' ').trim();
/** Valeur d'un champ montant (`MoneyInput` sépare les milliers par une espace fine insécable). */
const valeur = (el: HTMLElement) => sansInsecables((el as HTMLInputElement).value).replace(/\s+/g, ' ').trim();
/** Lignes d'une liste de définitions : « libellé : valeur ». */
const paires = (zone: HTMLElement) => {
  const valeurs = within(zone).getAllByRole('definition');
  return within(zone).getAllByRole('term').map((dt, i) => `${lu(dt)} : ${lu(valeurs[i])}`);
};

/**
 * Avoir de retour de 40 000 sur une vente payée : rien n'a été déduit de sa
 * facture (elle était soldée), les 40 000 restent et se remboursent tous.
 */
const avoir = (overrides: Record<string, unknown> = {}) => ({
  id: 4,
  numero_avoir: 'AVOIR-2026-00004',
  tiers_id: 7,
  client_nom: 'Pharmacie de l’Indénié',
  client_prenom: null,
  date_avoir: '2026-10-22',
  statut: 'valide',
  total: '40000',
  location_id: 1,
  location_nom: 'Hitek Plateau',
  facture_origine_id: 86,
  facture_origine_numero: 'FAC-2026-00086',
  avoir_type: 'retour',
  lignes: [
    {
      id: 1,
      produit_id: 5,
      produit_nom: 'Logitech B100',
      produit_reference: 'INF-SOU-001',
      quantite: 4,
      prix_unitaire: '10000',
      total_ligne: '40000',
    },
  ],
  montant_impute: '0',
  montant_rembourse: '0',
  reste: 40000,
  remboursable: 40000,
  argent_recu_vente: 40000,
  deja_rembourse_vente: 0,
  imputations: [],
  remboursements: [],
  remboursement: null,
  ...overrides,
});

/**
 * Lot 05-B (D5) : un avoir de 45 000 sur une vente de 45 000 payée 25 500 —
 * 19 500 déduits d'office de sa facture, 25 500 restent, tous remboursables
 * (la vente a reçu 25 500).
 */
const avoirEntame = (overrides: Record<string, unknown> = {}) => ({
  id: 9,
  numero_avoir: 'AVOIR-2026-00009',
  tiers_id: 7,
  client_id: 7,
  client_nom: 'CompuServices SARL',
  client_prenom: null,
  date_avoir: '2026-12-06',
  total: '45000',
  statut: 'valide',
  notes: null,
  avoir_type: 'remise_commerciale',
  facture_origine_id: 209,
  facture_origine_numero: 'FAC-2026-00209',
  location_id: 1,
  montant_impute: '19500',
  montant_rembourse: '0',
  reste: 25500,
  remboursable: 25500,
  argent_recu_vente: 25500,
  deja_rembourse_vente: 0,
  lignes: [
    {
      id: 1,
      document_id: 9,
      produit_id: null,
      produit_nom: null,
      produit_reference: null,
      description: 'Remise commerciale',
      quantite: 1,
      prix_unitaire: 45000,
      total_ligne: 45000,
    },
  ],
  imputations: [
    {
      paiement_id: 77,
      facture_id: 209,
      numero_facture: 'FAC-2026-00209',
      montant: 19500,
      date: '2026-12-06T09:00:00',
      ancienne: false,
    },
  ],
  remboursements: [],
  ...overrides,
});

const facturesDuClient = {
  data: [
    { id: 210, numero_facture: 'FAC-2026-00210', tiers_id: 7, client_nom: 'CompuServices SARL', remaining_due: '10000', total: '10000', statut: 'en_attente', date_facture: '2026-12-01' },
    { id: 211, numero_facture: 'FAC-2026-00211', tiers_id: 8, client_nom: 'Autre client', remaining_due: '5000', total: '5000', statut: 'en_attente', date_facture: '2026-12-01' },
    { id: 212, numero_facture: 'FAC-2026-00212', tiers_id: 7, client_nom: 'CompuServices SARL', remaining_due: '0', total: '8000', statut: 'payee', date_facture: '2026-12-02' },
  ],
};

const renderPage = (path = '/avoirs/4') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/avoirs/:id" element={<AvoirDetail />} />
      </Routes>
    </MemoryRouter>
  );

const erreurServeur = (status: number, error: string, code: string) => ({
  isAxiosError: true,
  response: { status, data: { success: false, error, code } },
});

/** « Rembourser l’avoir » est rangé dans « Plus d’actions » : ouvre le menu et renvoie l'entrée, ou null. */
async function refundMenuItem(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Plus d’actions' }));
  await screen.findByRole('menuitem', { name: 'Télécharger le PDF' });
  return screen.queryByRole('menuitem', { name: 'Rembourser l’avoir' });
}

/** Ouvre la fenêtre de remboursement depuis « Plus d’actions ». */
async function openRefund() {
  const user = userEvent.setup();
  const item = await refundMenuItem(user);
  expect(item).not.toBeNull();
  await user.click(item!);
  return screen.findByRole('dialog');
}

/** Ouvre « Déduire d’une facture » sur l'avoir entamé et choisit la facture FAC-2026-00210. */
async function ouvrirDeduction(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Déduire d’une facture' }));
  const dialog = await screen.findByRole('dialog', { name: /Déduire l’avoir AVOIR-2026-00009/ });
  await user.type(within(dialog).getByRole('combobox', { name: 'Facture' }), 'FAC');
  await user.click(await within(dialog).findByRole('option', { name: /FAC-2026-00210/ }));
  return dialog;
}

describe('AvoirDetail — en-tête et informations (T2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    mocked(creditNoteService.getById).mockResolvedValue(avoir());
  });

  it('says client and date once, in the header, and keeps only the facts said nowhere else', async () => {
    renderPage();
    const client = await screen.findByRole('link', { name: 'Pharmacie de l’Indénié' });
    expect(client).toHaveAttribute('href', '/tiers/7');
    expect(textOf(client.closest('p')).trim()).toBe('Pharmacie de l’Indénié · 22 oct. 2026');

    // La facture d'origine n'est plus dite que dans le cycle du document, où elle reste un lien.
    expect(screen.getAllByText('FAC-2026-00086')).toHaveLength(1);
    expect(screen.getByRole('link', { name: /FAC-2026-00086/ })).toHaveAttribute('href', '/factures/86');
    expect(screen.queryByText('Facture d’origine')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Informations' })).not.toBeInTheDocument();
    expect(screen.queryByText('Date de l’avoir')).not.toBeInTheDocument();

    // Le motif, lui, n'est dit nulle part ailleurs.
    expect(textOf(screen.getByText('Type').closest('div'))).toBe('TypeRetour marchandise');
  });

  it('shows no details card when there is nothing beyond the header and the lifecycle', async () => {
    mocked(creditNoteService.getById).mockResolvedValue(avoir({ avoir_type: null }));
    renderPage();
    await screen.findByRole('heading', { level: 1, name: /AVOIR-2026-00004/ });
    // Ni motif, ni retour, ni imputation, ni remboursement : pas de carte vide.
    const terms = Array.from(document.querySelectorAll('dt')).map((dt) => textOf(dt));
    for (const label of ['Type', 'Retour client', 'Imputé sur', 'Remboursé au client']) {
      expect(terms).not.toContain(label);
    }
    expect(document.querySelector('dl.grid')).toBeNull();
    // Un avoir jamais utilisé n'a pas de carte « Utilisation ».
    expect(screen.queryByRole('list', { name: /Utilisation de l’avoir/ })).not.toBeInTheDocument();
  });
});

describe('AvoirDetail — rembourser l’avoir (E3, partiel depuis le lot 05-B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    mocked(creditNoteService.getById).mockResolvedValue(avoir());
    mocked(caisseService.getMagasins).mockResolvedValue([{ id: 3, nom: 'Hitek Plateau', location_id: 1 }]);
    mocked(caisseService.getSessionActive).mockResolvedValue({ id: 9 });
  });

  it('offers the deduction as the action and the refund in « Plus d’actions » on a valid credit note', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole('button', { name: 'Déduire d’une facture' })).toBeInTheDocument();
    // L'en-tête ne porte pas le remboursement en bouton : il rejoint le PDF dans le menu.
    expect(screen.queryByRole('button', { name: /Rembourser l’avoir/ })).not.toBeInTheDocument();
    expect(await refundMenuItem(user)).toBeInTheDocument();
  });

  it('hides both actions once the credit note is used, and lists how it was refunded', async () => {
    mocked(creditNoteService.getById).mockResolvedValue(
      avoir({
        statut: 'utilise',
        montant_rembourse: '40000',
        reste: 0,
        remboursable: 0,
        deja_rembourse_vente: 40000,
        remboursements: [
          {
            date: '2026-10-24T08:15:00',
            montant: 40000,
            methode_paiement: 'espece',
            reference: null,
            rembourse_par_nom: 'Moussa Koné',
          },
        ],
      })
    );
    renderPage();
    const utilisation = await screen.findByRole('list', { name: 'Utilisation de l’avoir AVOIR-2026-00004' });
    const lignes = within(utilisation).getAllByRole('listitem');
    expect(lignes.map(lu)).toEqual([expect.stringMatching(/^Remboursé en espèces.*par Moussa Koné40 000 FCFA$/)]);
    expect(paires(screen.getByLabelText('Montant de l’avoir'))).toEqual([
      'Montant de l’avoir : 40 000 FCFA',
      'Remboursé au client : 40 000 FCFA',
      'Reste sur l’avoir : 0 FCFA',
    ]);
    expect(screen.queryByRole('button', { name: 'Déduire d’une facture' })).not.toBeInTheDocument();
    expect(await refundMenuItem(userEvent.setup())).toBeNull();
  });

  it('never offers the deduction nor the refund to a role the API refuses', async () => {
    auth.user = { id: 5, role: 'magasin_staff' };
    renderPage();
    await screen.findByRole('heading', { level: 1, name: /AVOIR-2026-00004/ });
    expect(screen.queryByRole('button', { name: 'Déduire d’une facture' })).not.toBeInTheDocument();
    expect(await refundMenuItem(userEvent.setup())).toBeNull();
  });

  it('refunds in cash from the open till, naming amount and method, and shows the server sentence', async () => {
    mocked(creditNoteService.refund).mockResolvedValue({
      avoir_id: 4,
      numero_avoir: 'AVOIR-2026-00004',
      montant: 40000,
      methode_paiement: 'espece',
      mouvement_caisse_id: 77,
      reste: 0,
      message: 'Avoir AVOIR-2026-00004 remboursé : 40 000 FCFA en espèces.',
    });
    renderPage();
    const dialog = await openRefund();
    expect(within(dialog).getByRole('radio', { name: 'Espèces' })).toHaveAttribute('aria-checked', 'true');
    expect(await within(dialog).findByText(/Les espèces sortent de la caisse ouverte de Hitek Plateau/)).toBeInTheDocument();
    // Tout le reste se rembourse : proposé en entier.
    expect(valeur(within(dialog).getByLabelText('Montant à rembourser'))).toBe('40 000');

    const submit = within(dialog).getByRole('button', { name: /Rembourser 40\s000\sFCFA en espèces/ });
    fireEvent.click(submit);

    await waitFor(() =>
      expect(creditNoteService.refund).toHaveBeenCalledWith(4, {
        methode_paiement: 'espece',
        montant: 40000,
        reste_lu: 40000,
        reference: undefined,
        notes: undefined,
      })
    );
    expect(toast.success).toHaveBeenCalledWith('Avoir AVOIR-2026-00004 remboursé : 40 000 FCFA en espèces.');
    await waitFor(() => expect(creditNoteService.getById).toHaveBeenCalledTimes(2));
  });

  it('warns that the till is closed for cash, links to it, and lets another method through', async () => {
    mocked(caisseService.getSessionActive).mockResolvedValue(null);
    mocked(creditNoteService.refund).mockResolvedValue({
      avoir_id: 4,
      numero_avoir: 'AVOIR-2026-00004',
      montant: 40000,
      methode_paiement: 'virement',
      mouvement_caisse_id: null,
    });
    renderPage();
    const dialog = await openRefund();

    expect(
      await within(dialog).findByText(/La caisse de Hitek Plateau est fermée : ouvrez-la pour rembourser en espèces/)
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Ouvrir la caisse' })).toHaveAttribute('href', '/caisse');

    fireEvent.click(within(dialog).getByRole('radio', { name: 'Virement' }));
    expect(within(dialog).queryByText(/est fermée/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /Rembourser 40\s000\sFCFA par virement/ }));

    await waitFor(() =>
      expect(creditNoteService.refund).toHaveBeenCalledWith(4, expect.objectContaining({ methode_paiement: 'virement' }))
    );
    // Sans phrase du serveur : le toast nomme quand même l'avoir, le montant et le mode.
    expect(mocked(toast.success).mock.calls[0][0]).toMatch(/AVOIR-2026-00004 remboursé : 40\s000\sFCFA par virement/);
  });

  it('turns a CAISSE_FERMEE refusal into the closed-till guidance, never a success', async () => {
    // Magasin non affecté à ce gérant : seule la réponse du serveur le nomme.
    mocked(caisseService.getMagasins).mockResolvedValue([]);
    mocked(creditNoteService.refund).mockRejectedValue({
      response: {
        status: 409,
        data: {
          success: false,
          error: 'La caisse de Hitek Cocody est fermée : ouvrez-la avant de rembourser des espèces.',
          code: 'CAISSE_FERMEE',
          magasin_id: 2,
          magasin_nom: 'Hitek Cocody',
        },
      },
    });
    renderPage();
    const dialog = await openRefund();
    fireEvent.click(within(dialog).getByRole('button', { name: /Rembourser 40\s000\sFCFA en espèces/ }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/La caisse de Hitek Cocody est fermée : ouvrez-la pour rembourser en espèces/);
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('proposes only the client’s invoices still due — never a paid one, as the old imputation did (E1)', async () => {
    mocked(factureService.getAll).mockResolvedValue({
      data: [
        { id: 109, numero_facture: 'FAC-2026-00109', tiers_id: 7, statut: 'payee', remaining_due: '0', total: '32000' },
        { id: 110, numero_facture: 'FAC-2026-00110', tiers_id: 8, statut: 'en_attente', remaining_due: '5000' },
        { id: 111, numero_facture: 'FAC-2026-00111', tiers_id: 7, statut: 'annulee', remaining_due: '0' },
        { id: 112, numero_facture: 'FAC-2026-00112', tiers_id: 7, statut: 'partielle', remaining_due: '12000', total: '30000' },
      ],
    });
    mocked(creditNoteService.applyToFacture).mockResolvedValue({
      message: 'Avoir AVOIR-2026-00004 déduit de la facture FAC-2026-00112 : 12 000 FCFA. Reste dû : 0 FCFA. L’avoir garde 28 000 FCFA.',
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Déduire d’une facture' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(/Seules les factures encore dues de Pharmacie de l’Indénié sont proposées/)
    ).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText('Facture'), { target: { value: 'FAC' } });
    const options = await within(dialog).findAllByRole('option');
    // Même client et encore due ; ni l'autre client, ni la facture payée, ni l'annulée.
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining('FAC-2026-00112')]);
    fireEvent.click(options[0]);
    // Proposé : ce que la facture doit (12 000), sous le reste de l'avoir (40 000).
    expect(valeur(within(dialog).getByLabelText('Montant à déduire'))).toBe('12 000');
    fireEvent.click(within(dialog).getByRole('button', { name: /Déduire 12\s000\sFCFA/ }));

    await waitFor(() =>
      expect(creditNoteService.applyToFacture).toHaveBeenCalledWith(4, 112, { montant: 12000, reste_lu: 40000 })
    );
    expect(toast.success).toHaveBeenCalledWith(
      'Avoir AVOIR-2026-00004 déduit de la facture FAC-2026-00112 : 12 000 FCFA. Reste dû : 0 FCFA. L’avoir garde 28 000 FCFA.'
    );
  });
});

describe('AvoirDetail — utiliser un avoir entamé (lot 05-B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    mocked(creditNoteService.getById).mockResolvedValue(avoirEntame());
    mocked(factureService.getAll).mockResolvedValue(facturesDuClient);
    mocked(caisseService.getMagasins).mockResolvedValue([{ id: 3, nom: 'Plateau', location_id: 1 }]);
    mocked(caisseService.getSessionActive).mockResolvedValue({ id: 5 });
  });

  it('montre ce qui a été déduit, ce qui reste et ce qu’on peut en faire', async () => {
    renderPage('/avoirs/9');

    const zoneTotaux = await screen.findByLabelText('Montant de l’avoir');
    expect(paires(zoneTotaux)).toEqual([
      'Montant de l’avoir : 45 000 FCFA',
      'Déduit des factures : 19 500 FCFA',
      'Reste sur l’avoir : 25 500 FCFA',
    ]);

    const utilisation = screen.getByRole('list', { name: 'Utilisation de l’avoir AVOIR-2026-00009' });
    const lignes = within(utilisation).getAllByRole('listitem');
    expect(lignes).toHaveLength(1);
    expect(lu(lignes[0])).toContain('Déduit de la facture FAC-2026-00209');
    expect(lu(lignes[0])).toContain('19 500 FCFA');
    expect(within(lignes[0]).getByRole('link', { name: 'FAC-2026-00209' })).toHaveAttribute('href', '/factures/209');
    expect(
      screen.getByText('Les 25 500 FCFA restants se déduisent d’une facture du client ou se remboursent.', {
        normalizer: sansInsecables,
      })
    ).toBeInTheDocument();
  });

  it('déduit le montant choisi de la facture choisie, avec le reste lu (D5)', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.applyToFacture).mockResolvedValue({
      message: 'Avoir AVOIR-2026-00009 déduit de la facture FAC-2026-00210 : 8 000 FCFA. Reste dû : 2 000 FCFA. L’avoir garde 17 500 FCFA.',
    });
    renderPage('/avoirs/9');

    const dialog = await ouvrirDeduction(user);
    // Seules les factures encore dues du client : ni l'autre client, ni la facture soldée.
    expect(factureService.getAll).toHaveBeenCalledWith('FAC', 'en_attente,partielle', 1, 20);

    const montant = within(dialog).getByLabelText('Montant à déduire');
    // Proposé : tout ce que la facture doit (10 000), sous le reste de l'avoir (25 500).
    expect(valeur(montant)).toBe('10 000');
    await user.clear(montant);
    await user.type(montant, '8000');
    await user.click(within(dialog).getByRole('button', { name: /Déduire 8\s000\sFCFA/ }));

    await waitFor(() =>
      expect(creditNoteService.applyToFacture).toHaveBeenCalledWith(9, 210, { montant: 8000, reste_lu: 25500 })
    );
    expect(toast.success).toHaveBeenCalledWith(
      'Avoir AVOIR-2026-00009 déduit de la facture FAC-2026-00210 : 8 000 FCFA. Reste dû : 2 000 FCFA. L’avoir garde 17 500 FCFA.'
    );
    // La fiche se relit.
    await waitFor(() => expect(creditNoteService.getById).toHaveBeenCalledTimes(2));
  });

  it('refuse sans envoi un montant au-delà de ce que doit la facture', async () => {
    const user = userEvent.setup();
    renderPage('/avoirs/9');

    const dialog = await ouvrirDeduction(user);
    const montant = within(dialog).getByLabelText('Montant à déduire');
    await user.clear(montant);
    await user.type(montant, '12000');
    await user.click(within(dialog).getByRole('button', { name: /Déduire 12\s000\sFCFA/ }));

    expect(
      await within(dialog).findByText('Saisissez un montant entre 1 et 10 000 FCFA.', { normalizer: sansInsecables })
    ).toBeInTheDocument();
    expect(montant).toHaveAttribute('aria-invalid', 'true');
    expect(creditNoteService.applyToFacture).not.toHaveBeenCalled();
  });

  it('un avoir changé entre-temps : le refus du serveur s’affiche et la fiche se relit', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.applyToFacture).mockRejectedValue(
      erreurServeur(
        409,
        'L’avoir AVOIR-2026-00009 a changé depuis votre lecture : il lui reste 5 500 FCFA. Relisez-le avant de le déduire.',
        'AVOIR_MODIFIE'
      )
    );
    renderPage('/avoirs/9');

    const dialog = await ouvrirDeduction(user);
    await user.click(within(dialog).getByRole('button', { name: /Déduire 10\s000\sFCFA/ }));

    const alerte = await within(dialog).findByRole('alert');
    expect(lu(alerte)).toBe(
      'L’avoir AVOIR-2026-00009 a changé depuis votre lecture : il lui reste 5 500 FCFA. Relisez-le avant de le déduire.'
    );
    await waitFor(() => expect(creditNoteService.getById).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('dialog', { name: /Déduire l’avoir/ })).toBeInTheDocument();
  });

  it('rembourse une partie, au mode choisi, avec le reste lu', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.refund).mockResolvedValue({
      avoir_id: 9,
      numero_avoir: 'AVOIR-2026-00009',
      montant: 20000,
      methode_paiement: 'virement',
      message: 'Avoir AVOIR-2026-00009 remboursé : 20 000 FCFA par virement. Il reste 5 500 FCFA sur l’avoir.',
    });
    renderPage('/avoirs/9');

    await user.click(await screen.findByRole('button', { name: 'Plus d’actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rembourser l’avoir' }));
    const dialog = await screen.findByRole('dialog', { name: /Rembourser l’avoir AVOIR-2026-00009/ });

    const montant = within(dialog).getByLabelText('Montant à rembourser');
    expect(valeur(montant)).toBe('25 500');
    await user.clear(montant);
    await user.type(montant, '20000');
    await user.click(within(dialog).getByRole('radio', { name: /Virement/ }));
    await user.click(within(dialog).getByRole('button', { name: /Rembourser 20\s000\sFCFA par virement/ }));

    await waitFor(() =>
      expect(creditNoteService.refund).toHaveBeenCalledWith(9, {
        methode_paiement: 'virement',
        montant: 20000,
        reste_lu: 25500,
        reference: undefined,
        notes: undefined,
      })
    );
    expect(toast.success).toHaveBeenCalledWith(
      'Avoir AVOIR-2026-00009 remboursé : 20 000 FCFA par virement. Il reste 5 500 FCFA sur l’avoir.'
    );
  });

  it('refuse sans envoi un remboursement au-delà de l’argent reçu pour la vente', async () => {
    const user = userEvent.setup();
    // 60 000 restent, la vente n'a reçu que 40 000.
    mocked(creditNoteService.getById).mockResolvedValue(
      avoirEntame({ total: '60000', montant_impute: '0', reste: 60000, remboursable: 40000, argent_recu_vente: 40000, imputations: [] })
    );
    renderPage('/avoirs/9');

    expect(
      await screen.findByText(
        'Les 60 000 FCFA restants se déduisent d’une facture du client ; 40 000 FCFA au plus se remboursent : la facture FAC-2026-00209 a reçu 40 000 FCFA.',
        { normalizer: sansInsecables }
      )
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Plus d’actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rembourser l’avoir' }));
    const dialog = await screen.findByRole('dialog', { name: /Rembourser l’avoir/ });
    const montant = within(dialog).getByLabelText('Montant à rembourser');
    expect(valeur(montant)).toBe('40 000');
    await user.clear(montant);
    await user.type(montant, '45000');
    await user.click(within(dialog).getByRole('button', { name: /Rembourser 45\s000\sFCFA/ }));

    expect(
      await within(dialog).findByText('Saisissez un montant entre 1 et 40 000 FCFA.', { normalizer: sansInsecables })
    ).toBeInTheDocument();
    expect(creditNoteService.refund).not.toHaveBeenCalled();
  });

  it('vente jamais payée : pas de « Rembourser », la raison est écrite (D1)', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.getById).mockResolvedValue(
      avoirEntame({
        total: '60000',
        montant_impute: '0',
        reste: 60000,
        remboursable: 0,
        argent_recu_vente: 0,
        facture_origine_id: 204,
        facture_origine_numero: 'FAC-2026-00204',
        imputations: [],
      })
    );
    renderPage('/avoirs/9');

    expect(
      await screen.findByText(
        'Les 60 000 FCFA restants se déduisent d’une facture du client : la facture FAC-2026-00204 n’a reçu aucun paiement, l’avoir ne se rembourse pas.',
        { normalizer: sansInsecables }
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Déduire d’une facture' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Plus d’actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Télécharger le PDF' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Rembourser l’avoir' })).not.toBeInTheDocument();
  });

  it('avoir sans facture d’origine : il se déduit, ne se rembourse pas, et le dit', async () => {
    mocked(creditNoteService.getById).mockResolvedValue(
      avoirEntame({
        total: '15000',
        montant_impute: '0',
        reste: 15000,
        remboursable: 0,
        argent_recu_vente: 0,
        facture_origine_id: null,
        facture_origine_numero: null,
        imputations: [],
      })
    );
    renderPage('/avoirs/9');

    expect(
      await screen.findByText(
        'Les 15 000 FCFA restants se déduisent d’une facture du client : sans facture d’origine, l’avoir ne se rembourse pas.',
        { normalizer: sansInsecables }
      )
    ).toBeInTheDocument();
    expect(await refundMenuItem(userEvent.setup())).toBeNull();
  });

  it('avoir tout utilisé : ni déduire ni rembourser, chaque usage listé', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.getById).mockResolvedValue(
      avoirEntame({
        statut: 'utilise',
        montant_rembourse: '25500',
        reste: 0,
        remboursable: 0,
        deja_rembourse_vente: 25500,
        remboursements: [
          {
            date: '2026-12-06T10:00:00',
            montant: 25500,
            methode_paiement: 'espece',
            reference: null,
            mouvement_caisse_id: 12,
            rembourse_par_nom: 'Awa Koné',
          },
        ],
      })
    );
    renderPage('/avoirs/9');

    const utilisation = await screen.findByRole('list', { name: 'Utilisation de l’avoir AVOIR-2026-00009' });
    const lignes = within(utilisation).getAllByRole('listitem');
    expect(lignes.map(lu)).toEqual([
      expect.stringContaining('Déduit de la facture FAC-2026-00209'),
      expect.stringMatching(/^Remboursé en espèces.*par Awa Koné25 500 FCFA$/),
    ]);
    expect(paires(screen.getByLabelText('Montant de l’avoir'))).toContain('Reste sur l’avoir : 0 FCFA');
    expect(screen.queryByRole('button', { name: 'Déduire d’une facture' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Plus d’actions' }));
    await screen.findByRole('menuitem', { name: 'Télécharger le PDF' });
    expect(screen.queryByRole('menuitem', { name: 'Rembourser l’avoir' })).not.toBeInTheDocument();
  });
});

describe('AvoirDetail — annuler l’avoir (lot 1 ventes)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 2, role: 'manager' };
    reinitialiserReseauPourTests(true);
    APRES_COUPURE.delaiMs = 0;
    APRES_COUPURE.attenteReseauMs = 50;
    mocked(creditNoteService.updateStatut).mockResolvedValue(undefined);
  });

  afterEach(() => {
    // La page est encore montée : le retour du réseau la fait se redessiner.
    act(() => reinitialiserReseauPourTests(true));
  });

  /** Ouvre « Plus d’actions » et renvoie l'entrée « Annuler l’avoir », ou null. */
  async function cancelMenuItem(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Plus d’actions' }));
    await screen.findByRole('menuitem', { name: 'Télécharger le PDF' });
    return screen.queryByRole('menuitem', { name: 'Annuler l’avoir' });
  }

  it('avoir validé jamais utilisé : confirmation qui dit la perte du crédit, puis PATCH annule et fiche relue', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.getById)
      .mockResolvedValueOnce(avoir())
      .mockResolvedValue(avoir({ statut: 'annule' }));
    confirmSpy.mockResolvedValue(true);
    renderPage();

    const item = await cancelMenuItem(user);
    expect(item).not.toBeNull();
    await user.click(item!);

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const options = confirmSpy.mock.calls[0][0];
    expect(options).toMatchObject({
      title: 'Annuler l’avoir AVOIR-2026-00004 ?',
      confirmLabel: 'Annuler l’avoir',
      cancelLabel: 'Garder l’avoir',
      destructive: true,
    });
    expect(sansInsecables(options.description)).toBe(
      'Pharmacie de l’Indénié ne pourra plus utiliser les 40 000 FCFA de cet avoir. L’annulation est définitive.'
    );
    await waitFor(() => expect(creditNoteService.updateStatut).toHaveBeenCalledWith(4, 'annule'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Avoir AVOIR-2026-00004 annulé'));
    // La fiche est relue : l'avoir annulé n'offre plus ni déduction ni annulation.
    await waitFor(() => expect(creditNoteService.getById).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Déduire d’une facture' })).not.toBeInTheDocument());
    expect(await cancelMenuItem(user)).toBeNull();
  });

  it('avoir entamé : la confirmation dit quelle facture redevient due, le succès aussi', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.getById).mockResolvedValue(avoirEntame());
    confirmSpy.mockResolvedValue(true);
    renderPage('/avoirs/9');

    await user.click((await cancelMenuItem(user))!);
    const description = sansInsecables(confirmSpy.mock.calls[0][0].description);
    expect(description).toBe(
      'Ses déductions sont défaites : la facture FAC-2026-00209 (19 500 FCFA) redevient due. CompuServices SARL ne pourra plus utiliser cet avoir. L’annulation est définitive.'
    );
    await waitFor(() => expect(creditNoteService.updateStatut).toHaveBeenCalledWith(9, 'annule'));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(sansInsecables(mocked(toast.success).mock.calls[0][0])).toBe(
      'Avoir AVOIR-2026-00009 annulé : la facture FAC-2026-00209 (19 500 FCFA) redevient due'
    );
  });

  it('garder l’avoir : rien ne part', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.getById).mockResolvedValue(avoir());
    confirmSpy.mockResolvedValue(false);
    renderPage();
    await user.click((await cancelMenuItem(user))!);
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    expect(creditNoteService.updateStatut).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('refus du serveur : sa phrase s’affiche, jamais un succès', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.getById).mockResolvedValue(avoirEntame());
    confirmSpy.mockResolvedValue(true);
    mocked(creditNoteService.updateStatut).mockRejectedValue(
      erreurServeur(409, 'L’avoir AVOIR-2026-00009 a déjà été utilisé : son statut ne change plus.', 'AVOIR_DEJA_UTILISE')
    );
    renderPage('/avoirs/9');
    await user.click((await cancelMenuItem(user))!);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('L’avoir AVOIR-2026-00009 a déjà été utilisé : son statut ne change plus.')
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('pas proposé pour un avoir remboursé, imputé avant le lot 05-B, annulé, ni à un rôle que l’API refuse', async () => {
    mocked(creditNoteService.getById).mockResolvedValue(
      avoirEntame({ montant_rembourse: '5000', reste: 20500, remboursable: 20500 })
    );
    const vue = renderPage('/avoirs/9');
    expect(await cancelMenuItem(userEvent.setup())).toBeNull();
    vue.unmount();

    // Imputé par un acompte né de l'avoir (avant le lot 05-B) : 409 AVOIR_DEJA_UTILISE certain.
    mocked(creditNoteService.getById).mockResolvedValue(
      avoirEntame({
        imputations: [
          {
            paiement_id: 78,
            facture_id: 209,
            numero_facture: 'FAC-2026-00209',
            montant: 19500,
            date: '2026-11-02T09:00:00',
            ancienne: true,
          },
        ],
      })
    );
    const vueAncienne = renderPage('/avoirs/9');
    expect(await cancelMenuItem(userEvent.setup())).toBeNull();
    vueAncienne.unmount();

    mocked(creditNoteService.getById).mockResolvedValue(avoir({ statut: 'annule' }));
    const vue2 = renderPage();
    expect(await cancelMenuItem(userEvent.setup())).toBeNull();
    vue2.unmount();

    auth.user = { id: 5, role: 'magasin_staff' };
    mocked(creditNoteService.getById).mockResolvedValue(avoir());
    renderPage();
    expect(await cancelMenuItem(userEvent.setup())).toBeNull();
  });

  it('hors ligne : l’entrée est grisée et rien ne part', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.getById).mockResolvedValue(avoir());
    confirmSpy.mockResolvedValue(true);
    reinitialiserReseauPourTests(false);
    renderPage();
    const item = await cancelMenuItem(user);
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(creditNoteService.updateStatut).not.toHaveBeenCalled();
  });

  it('coupure pendant l’annulation : l’avoir est relu, annulé → succès sans second envoi', async () => {
    const user = userEvent.setup();
    mocked(creditNoteService.getById)
      .mockResolvedValueOnce(avoir())
      .mockResolvedValue(avoir({ statut: 'annule' }));
    confirmSpy.mockResolvedValue(true);
    mocked(creditNoteService.updateStatut).mockRejectedValue({ code: 'ERR_NETWORK', message: 'Network Error' });
    renderPage();
    await user.click((await cancelMenuItem(user))!);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Avoir AVOIR-2026-00004 bien annulé malgré la coupure')
    );
    expect(creditNoteService.updateStatut).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
