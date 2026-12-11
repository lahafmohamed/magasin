import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import UserManagement from '../UserManagement';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';

vi.mock('../../services/api', () => ({
  adminUserService: { getAll: vi.fn(), getRoles: vi.fn(), create: vi.fn(), update: vi.fn(), revokeAllSessions: vi.fn() },
  stockLocationService: { getAll: vi.fn() },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { adminUserService, stockLocationService } from '../../services/api';

const LOCATIONS = [
  { id: 1, nom: 'Boutique Audit', location_type: 'magasin' },
  { id: 2, nom: 'Boutique Yopougon', location_type: 'magasin' },
  { id: 3, nom: 'Dépôt Vridi', location_type: 'depot' },
];
const AWA = {
  id: 7,
  username: 'awa',
  email: null,
  nom_complet: 'Awa Koné',
  role: 'magasin_staff',
  role_id: 4,
  actif: true,
  locations: [
    { id: 2, nom: 'Boutique Yopougon', type: 'magasin', est_defaut: true },
    { id: 1, nom: 'Boutique Audit', type: 'magasin', est_defaut: false },
  ],
  location_defaut_id: 2,
  created_at: '2026-12-01',
};

const renderPage = () =>
  render(
    <MemoryRouter>
      <ConfirmProvider>
        <UserManagement />
      </ConfirmProvider>
    </MemoryRouter>
  );

describe('UserManagement — lot 13-C : affectations sur la fiche', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(adminUserService.getAll).mockResolvedValue({ data: [AWA], pagination: { page: 1, limit: 100, total: 1, pages: 1 } });
    vi.mocked(adminUserService.getRoles).mockResolvedValue([{ id: 4, nom: 'magasin_staff', description: '', is_system: true }]);
    vi.mocked(stockLocationService.getAll).mockResolvedValue(LOCATIONS);
    vi.mocked(adminUserService.update).mockResolvedValue({ success: true });
  });

  it('marque l’emplacement par défaut dans la liste', async () => {
    renderPage();
    expect((await screen.findAllByText(/Boutique Yopougon · par défaut/)).length).toBeGreaterThan(0);
  });

  it('garde le défaut tant qu’il est coché, le reporte sur un coché sinon, et l’envoie', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click((await screen.findAllByRole('button', { name: 'Modifier l’utilisateur Awa Koné' }))[0]);
    const dialog = await screen.findByRole('dialog');

    // Deux emplacements cochés : le choix du défaut est proposé, Yopougon choisi.
    expect(within(dialog).getByRole('combobox', { name: 'Emplacement par défaut' })).toHaveTextContent('Boutique Yopougon');

    // Décocher Yopougon : le défaut passe sur le seul coché restant, le choix disparaît.
    await user.click(within(dialog).getByRole('checkbox', { name: /Boutique Yopougon/ }));
    expect(within(dialog).queryByRole('combobox', { name: 'Emplacement par défaut' })).not.toBeInTheDocument();
    // Cocher le dépôt : le défaut reste Boutique Audit.
    await user.click(within(dialog).getByRole('checkbox', { name: /Dépôt Vridi/ }));
    expect(within(dialog).getByRole('combobox', { name: 'Emplacement par défaut' })).toHaveTextContent('Boutique Audit');

    await user.click(within(dialog).getByRole('button', { name: 'Enregistrer les modifications' }));
    await waitFor(() => expect(adminUserService.update).toHaveBeenCalled());
    expect(vi.mocked(adminUserService.update).mock.calls[0][1]).toMatchObject({
      location_ids: [1, 3],
      location_defaut_id: 1,
    });
  });
});
