import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'sonner';
import TiersPage from './Tiers';
import { tiersService } from '../services/api';
import type { Tiers } from '../types';

vi.mock('../services/api', () => ({
  tiersService: {
    getAll: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    archiver: vi.fn(),
    reactiver: vi.fn(),
  },
}));

const auth = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({
    user: { role: auth.role },
    hasRole: (...roles: string[]) => roles.includes(auth.role),
  }),
}));

vi.mock('../hooks/useExportExcel', () => ({
  useExportExcel: () => ({ exportToExcel: vi.fn() }),
}));

const confirmMock = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => confirmMock,
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

type ListResponse = Awaited<ReturnType<typeof tiersService.getAll>>;

const CLIENT_ROW = {
  id: 7,
  code: 'CLI-002',
  raison_sociale: 'TRAORÉ',
  prenom: 'Mariama',
  telephone: '+225 05 22 02 02 02',
  email: null,
  adresse: null,
  nif: null,
  rccm: null,
  est_client: true,
  est_fournisseur: false,
  credit_max: '0',
  delai_paiement: null,
  delai_livraison: 7,
  notes: null,
  solde_client_actuel: '484225',
  acompte_client_disponible: 0,
  solde_fournisseur_actuel: '0',
  solde_client_live: '484225',
  solde_fournisseur_live: '0',
  solde_net: '484225',
  deleted_at: null,
  created_at: '2026-09-01',
  updated_at: '2026-09-01',
};

function renderPage() {
  return render(
    <MemoryRouter>
      <TiersPage />
    </MemoryRouter>
  );
}

function openCreateDialog() {
  // L'en-tête porte l'action principale ; l'état vide en propose une seconde.
  fireEvent.click(screen.getAllByRole('button', { name: 'Nouveau contact' })[0]);
}

describe('Contact form validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.role = 'admin';
    vi.mocked(tiersService.getAll).mockResolvedValue({
      data: [],
      pagination: { total: 0, totalPages: 0 },
    } as ListResponse);
  });

  it('shows a French inline error and focuses the first empty required field', async () => {
    renderPage();
    await screen.findByText('Aucun contact pour le moment');
    openCreateDialog();

    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Les champs marqués d’un * sont obligatoires');

    fireEvent.click(screen.getByRole('button', { name: 'Créer le contact' }));

    const error = await screen.findByText('Saisissez le nom ou la raison sociale du contact.');
    const nameInput = screen.getByLabelText(/Nom ou raison sociale/);

    expect(error).toHaveAttribute('role', 'alert');
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(nameInput).toHaveAccessibleDescription('Saisissez le nom ou la raison sociale du contact.');
    await waitFor(() => expect(nameInput).toHaveFocus());
    expect(tiersService.create).not.toHaveBeenCalled();
  });

  it('validates e-mail and contact type without native browser messages', async () => {
    renderPage();
    await screen.findByText('Aucun contact pour le moment');
    openCreateDialog();

    fireEvent.change(screen.getByLabelText(/Nom ou raison sociale/), {
      target: { value: 'Client Démonstration' },
    });
    fireEvent.change(screen.getByLabelText('Adresse e-mail'), {
      target: { value: 'email-invalide' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Créer le contact' }));

    expect(await screen.findByText('Saisissez une adresse e-mail valide (ex. : nom@entreprise.ci).')).toBeInTheDocument();
    expect(screen.getByText('Cochez au moins un type : client ou fournisseur.')).toBeInTheDocument();
    expect(tiersService.create).not.toHaveBeenCalled();
  });
});

describe('Crédit du contact (CP-TIERS-01, lot 06-A)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.role = 'admin';
    vi.mocked(tiersService.getAll).mockResolvedValue({
      data: [],
      pagination: { total: 0, totalPages: 0 },
    } as ListResponse);
    vi.mocked(tiersService.create).mockResolvedValue({ id: 99 });
    vi.mocked(tiersService.update).mockResolvedValue({ id: 7 });
  });

  const choix = (name: string) => screen.getByRole('radio', { name });

  it('un client neuf n’a pas de crédit : « Pas de crédit » choisi et expliqué, 0 envoyé', async () => {
    renderPage();
    await screen.findByText('Aucun contact pour le moment');
    openCreateDialog();

    expect(screen.getByRole('radiogroup', { name: 'Crédit' })).toHaveAccessibleDescription(
      'Le client paie comptant : une facture impayée ou un bon de livraison à son nom est refusé'
    );
    expect(choix('Pas de crédit')).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByLabelText(/Plafond de crédit/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Nom ou raison sociale/), { target: { value: 'Client Démonstration' } });
    fireEvent.click(screen.getByRole('button', { name: 'Créer le contact' }));
    await waitFor(() =>
      expect(tiersService.create).toHaveBeenCalledWith(expect.objectContaining({ credit_max: 0 }))
    );
    expect(vi.mocked(tiersService.create).mock.calls[0][0]).not.toHaveProperty('credit_mode');
  });

  it('un plafond se saisit, entre 1 et le maximum du serveur', async () => {
    renderPage();
    await screen.findByText('Aucun contact pour le moment');
    openCreateDialog();
    fireEvent.change(screen.getByLabelText(/Nom ou raison sociale/), { target: { value: 'Client Démonstration' } });
    fireEvent.click(choix('Plafond'));

    const field = screen.getByLabelText(/Plafond de crédit \(FCFA\)/);
    expect(field).toHaveAccessibleDescription(
      /^Une vente à crédit qui ferait dépasser ce montant est refusée\. Maximum : 15\s000\s000\sFCFA\.$/
    );

    fireEvent.click(screen.getByRole('button', { name: 'Créer le contact' }));
    expect(await screen.findByText(/^Saisissez un plafond entre 1 FCFA et 15\s000\s000\sFCFA\.$/)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: '20000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Créer le contact' }));
    expect(await screen.findByText(/^Saisissez un plafond entre 1 FCFA et 15\s000\s000\sFCFA\.$/)).toBeInTheDocument();
    expect(tiersService.create).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: '500000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Créer le contact' }));
    await waitFor(() =>
      expect(tiersService.create).toHaveBeenCalledWith(expect.objectContaining({ credit_max: 500000 }))
    );
  });

  it('« Sans limite » part en null, jamais en 0', async () => {
    renderPage();
    await screen.findByText('Aucun contact pour le moment');
    openCreateDialog();
    fireEvent.change(screen.getByLabelText(/Nom ou raison sociale/), { target: { value: 'École Numérique' } });
    fireEvent.click(choix('Sans limite'));
    expect(screen.getByRole('radiogroup', { name: 'Crédit' })).toHaveAccessibleDescription(
      'Les ventes à crédit ne sont jamais refusées pour leur montant'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Créer le contact' }));
    await waitFor(() =>
      expect(tiersService.create).toHaveBeenCalledWith(expect.objectContaining({ credit_max: null }))
    );
  });

  it('hides the credit choice for a supplier-only contact and sends 0', async () => {
    renderPage();
    await screen.findByText('Aucun contact pour le moment');
    openCreateDialog();

    fireEvent.change(screen.getByLabelText(/Nom ou raison sociale/), { target: { value: 'Grossiste Plateau' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Fournisseur' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Client' }));
    expect(screen.queryByRole('radiogroup', { name: 'Crédit' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Créer le contact' }));
    await waitFor(() =>
      expect(tiersService.create).toHaveBeenCalledWith(
        expect.objectContaining({ raison_sociale: 'Grossiste Plateau', est_client: false, est_fournisseur: true, credit_max: 0 })
      )
    );
  });

  it('modifier le téléphone d’un client « sans limite » garde son crédit (null, pas 0)', async () => {
    vi.mocked(tiersService.getAll).mockResolvedValue({
      data: [{ ...CLIENT_ROW, credit_max: null }],
      pagination: { total: 1, totalPages: 1 },
    } as ListResponse);
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Modifier le contact TRAORÉ Mariama' }))[0]);

    expect(choix('Sans limite')).toHaveAttribute('aria-checked', 'true');
    fireEvent.change(screen.getByLabelText('Téléphone'), { target: { value: '+225 07 00 00 00 00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer les modifications' }));
    await waitFor(() =>
      expect(tiersService.update).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ telephone: '+225 07 00 00 00 00', credit_max: null })
      )
    );
  });

  it('un plafond enregistré revient tel quel', async () => {
    vi.mocked(tiersService.getAll).mockResolvedValue({
      data: [{ ...CLIENT_ROW, credit_max: '300000.00' }],
      pagination: { total: 1, totalPages: 1 },
    } as ListResponse);
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Modifier le contact TRAORÉ Mariama' }))[0]);

    expect(choix('Plafond')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer les modifications' }));
    await waitFor(() =>
      expect(tiersService.update).toHaveBeenCalledWith(7, expect.objectContaining({ credit_max: 300000 }))
    );
  });

  it('le client comptoir n’a pas de choix de crédit, garde son nom et reste client (lot 19-A)', async () => {
    vi.mocked(tiersService.getAll).mockResolvedValue({
      data: [{ ...CLIENT_ROW, code: 'PASS', raison_sociale: 'Client comptoir', prenom: null, credit_max: '0.00' }],
      pagination: { total: 1, totalPages: 1 },
    } as ListResponse);
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Modifier le contact Client comptoir' }))[0]);

    expect(screen.queryByRole('radiogroup', { name: 'Crédit' })).not.toBeInTheDocument();
    expect(
      screen.getByText('Le client comptoir sert aux ventes de passage : il garde son nom, reste client et paie toujours comptant')
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/Nom ou raison sociale/)).toBeDisabled();
    expect(screen.getByLabelText('Prénom ou personne à contacter')).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Client' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Fournisseur' })).toBeDisabled();

    // Le téléphone se modifie ; le reste repart tel quel.
    fireEvent.change(screen.getByLabelText('Téléphone'), { target: { value: '+225 07 00 00 00 00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer les modifications' }));
    await waitFor(() =>
      expect(tiersService.update).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          raison_sociale: 'Client comptoir',
          est_client: true,
          est_fournisseur: false,
          credit_max: 0,
          telephone: '+225 07 00 00 00 00',
        })
      )
    );
  });
});

describe('Contact list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tiersService.getAll).mockResolvedValue({
      data: [CLIENT_ROW],
      pagination: { total: 1, totalPages: 1 },
    } as ListResponse);
  });

  it('states the balance direction in words instead of colour', async () => {
    auth.role = 'admin';
    renderPage();
    const table = await screen.findByRole('table', { name: 'Liste des contacts' });
    expect(table).toHaveTextContent('Il vous doit');
    expect(screen.getAllByRole('link', { name: 'TRAORÉ' })[0]).toHaveAttribute('href', '/tiers/7');
  });

  it('archive au lieu de supprimer : gérant et admin, jamais le client comptoir (lot 19-A)', async () => {
    vi.mocked(tiersService.getAll).mockResolvedValue({
      data: [CLIENT_ROW, { ...CLIENT_ROW, id: 1, code: 'PASS', raison_sociale: 'Client comptoir', prenom: null }],
      pagination: { total: 2, totalPages: 1 },
    } as ListResponse);
    auth.role = 'caissier';
    const caissier = renderPage();
    await screen.findByRole('table', { name: 'Liste des contacts' });
    expect(screen.queryAllByRole('button', { name: /Plus d’actions pour/ })).toHaveLength(0);
    caissier.unmount();

    for (const role of ['manager', 'admin']) {
      auth.role = role;
      const page = renderPage();
      await screen.findByRole('table', { name: 'Liste des contacts' });
      expect(screen.getAllByRole('button', { name: 'Plus d’actions pour TRAORÉ Mariama' }).length).toBeGreaterThan(0);
      expect(screen.queryAllByRole('button', { name: 'Plus d’actions pour Client comptoir' })).toHaveLength(0);
      page.unmount();
    }
  });
});

describe('Archiver un contact (lot 19-A)', () => {
  const ARCHIVE_ROW = { ...CLIENT_ROW, archive_le: '2026-12-01T09:30:00' };

  beforeEach(() => {
    vi.clearAllMocks();
    auth.role = 'manager';
    confirmMock.mockResolvedValue(true);
    vi.mocked(tiersService.getAll).mockImplementation(
      async (options) =>
        (options?.archives
          ? { data: [ARCHIVE_ROW], pagination: { total: 1, totalPages: 1 } }
          : { data: [CLIENT_ROW], pagination: { total: 1, totalPages: 1 } }) as ListResponse
    );
    vi.mocked(tiersService.archiver).mockResolvedValue({ success: true, data: {} as Tiers });
    vi.mocked(tiersService.reactiver).mockResolvedValue({ success: true, data: {} as Tiers });
  });

  it('« Archiver le contact » dit ce qui reste, puis archive sans supprimer', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('table', { name: 'Liste des contacts' });

    await user.click(screen.getAllByRole('button', { name: 'Plus d’actions pour TRAORÉ Mariama' })[0]);
    expect(screen.queryByRole('menuitem', { name: /Supprimer/ })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Archiver le contact' }));

    await waitFor(() => expect(tiersService.archiver).toHaveBeenCalledWith(7));
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Archiver le contact «\u00A0TRAORÉ Mariama\u00A0» ?',
        confirmLabel: 'Archiver le contact',
        description: expect.stringMatching(/Sa fiche, ses pièces et ses paiements restent, et il reste dans «\sCrédit clients\s» tant qu’il doit/),
      })
    );
    expect(confirmMock.mock.calls[0][0]).not.toHaveProperty('destructive');
    expect(toast.success).toHaveBeenCalledWith('Contact archivé : il n’apparaît plus dans les listes ni les recherches');
    await waitFor(() => expect(tiersService.getAll).toHaveBeenCalledTimes(2));
  });

  it('n’archive rien quand la confirmation est refusée', async () => {
    const user = userEvent.setup();
    confirmMock.mockResolvedValue(false);
    renderPage();
    await screen.findByRole('table', { name: 'Liste des contacts' });
    await user.click(screen.getAllByRole('button', { name: 'Plus d’actions pour TRAORÉ Mariama' })[0]);
    await user.click(await screen.findByRole('menuitem', { name: 'Archiver le contact' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(tiersService.archiver).not.toHaveBeenCalled();
  });

  it('la puce « Archivés » liste les contacts archivés, datés, et les réactive', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('table', { name: 'Liste des contacts' });

    const puce = screen.getByRole('button', { name: 'Archivés' });
    expect(puce).toHaveAttribute('aria-pressed', 'false');
    await user.click(puce);
    expect(puce).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() =>
      expect(tiersService.getAll).toHaveBeenLastCalledWith(expect.objectContaining({ archives: true, page: 1 }))
    );
    expect((await screen.findAllByText(/^Archivé le 1 déc\. 2026$/)).length).toBeGreaterThan(0);

    await user.click(screen.getAllByRole('button', { name: 'Plus d’actions pour TRAORÉ Mariama' })[0]);
    expect(screen.queryByRole('menuitem', { name: 'Archiver le contact' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Réactiver le contact' }));
    await waitFor(() => expect(tiersService.reactiver).toHaveBeenCalledWith(7));
    expect(confirmMock).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('«\u00A0TRAORÉ Mariama\u00A0» revient dans les listes et les recherches');
  });

  it('dit quand aucun contact n’est archivé et ramène aux contacts', async () => {
    const user = userEvent.setup();
    vi.mocked(tiersService.getAll).mockImplementation(
      async (options) =>
        (options?.archives
          ? { data: [], pagination: { total: 0, totalPages: 0 } }
          : { data: [CLIENT_ROW], pagination: { total: 1, totalPages: 1 } }) as ListResponse
    );
    renderPage();
    await screen.findByRole('table', { name: 'Liste des contacts' });
    await user.click(screen.getByRole('button', { name: 'Archivés' }));

    // Le titre de l'état vide, et la même phrase pour le lecteur d'écran.
    expect(await screen.findByText('Aucun contact archivé', { selector: 'p:not([role])' })).toBeInTheDocument();
    expect(screen.getByText('Aucun contact archivé', { selector: 'p[role="status"]' })).toBeInTheDocument();
    expect(screen.getByText('Un contact archivé sort des listes et des recherches : il se retrouve ici')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Afficher tous les contacts' })[0]);
    await waitFor(() =>
      expect(tiersService.getAll).toHaveBeenLastCalledWith(expect.objectContaining({ archives: false }))
    );
  });
});
