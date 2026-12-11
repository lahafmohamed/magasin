import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { NotificationBell } from './NotificationBell';

const mockState = vi.hoisted(() => ({
  role: 'manager' as string,
  permissions: new Set<string>(['demande:decide', 'demande:execute', 'demande:close']),
  canOpen: true,
  hook: {
    notifications: [] as Array<{
      id: number;
      numero: string;
      statut: string;
      type: 'awaiting_decision' | 'awaiting_execution' | 'awaiting_closure' | 'new_request';
      message: string;
      timestamp: string;
    }>,
    unreadCount: 0,
    pendingDecisionCount: 0,
    pendingExecutionCount: 0,
    pendingClosureCount: 0,
    lastUpdated: new Date('2026-12-09T10:00:00Z') as Date | null,
    isLoading: false,
    error: null as string | null,
    refresh: vi.fn(),
    dismissNotification: vi.fn(),
  },
}));

vi.mock('../hooks/usePermission', () => ({
  Permissions: {
    DEMANDE_DECIDE: 'demande:decide',
    DEMANDE_EXECUTE: 'demande:execute',
    DEMANDE_CLOSE: 'demande:close',
  },
  usePermission: () => ({
    userRole: mockState.role,
    hasPermission: (p: string) => mockState.permissions.has(p),
  }),
}));

vi.mock('../hooks/useRouteAccess', () => ({
  useRouteAccess: () => () => mockState.canOpen,
}));

vi.mock('../hooks/useDemandeNotifications', () => ({
  useDemandeNotifications: () => mockState.hook,
}));

function renderBell() {
  return render(
    <MemoryRouter>
      <NotificationBell />
    </MemoryRouter>
  );
}

describe('NotificationBell (« Demandes à traiter »)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.role = 'manager';
    mockState.permissions = new Set(['demande:decide', 'demande:execute', 'demande:close']);
    mockState.canOpen = true;
    mockState.hook = {
      notifications: [],
      unreadCount: 0,
      pendingDecisionCount: 0,
      pendingExecutionCount: 0,
      pendingClosureCount: 0,
      lastUpdated: new Date('2026-12-09T10:00:00Z'),
      isLoading: false,
      error: null,
      refresh: vi.fn(),
      dismissNotification: vi.fn(),
    };
  });

  it('se masque pour un rôle sans permission de demande', () => {
    mockState.role = 'caissier';
    mockState.permissions = new Set();
    const { container } = renderBell();
    expect(container).toBeEmptyDOMElement();
  });

  it('affiche un état de chargement (et jamais « Aucune demande ») avant la première réponse', () => {
    mockState.hook.lastUpdated = null;
    mockState.hook.isLoading = true;
    renderBell();
    fireEvent.click(screen.getByRole('button', { name: 'Demandes à traiter' }));
    expect(screen.getByText('Chargement des demandes…')).toBeInTheDocument();
    expect(screen.queryByText('Aucune demande à traiter')).not.toBeInTheDocument();
  });

  it('affiche l’état vide « Aucune demande à traiter » une fois chargé sans erreur', () => {
    renderBell();
    const trigger = screen.getByRole('button', { name: 'Demandes à traiter' });
    // Cible tactile 44 px sous lg (y compris tablette 640–1023 px).
    expect(trigger).toHaveClass('h-11', 'w-11', 'lg:h-10', 'lg:w-10');
    fireEvent.click(trigger);
    expect(screen.getByRole('heading', { name: 'Demandes à traiter' })).toBeInTheDocument();
    expect(screen.getByText('Aucune demande à traiter')).toBeInTheDocument();
  });

  it('distingue pastille neutre vs alerte décision, plafonne à « 9+ » et annonce les décisions au lecteur d’écran', () => {
    mockState.hook.unreadCount = 2;
    mockState.hook.pendingExecutionCount = 2;
    const { rerender } = renderBell();
    const trigger = screen.getByRole('button', { name: 'Demandes à traiter : 2 en attente' });
    const badge = trigger.querySelector('span[aria-hidden="true"]');
    expect(badge).toHaveTextContent('2');
    expect(badge).toHaveClass('bg-foreground', 'text-background');
    expect(badge).not.toHaveClass('bg-danger-600');

    mockState.hook.pendingDecisionCount = 1;
    mockState.hook.unreadCount = 12;
    rerender(
      <MemoryRouter>
        <NotificationBell />
      </MemoryRouter>
    );
    const updatedTrigger = screen.getByRole('button', {
      name: 'Demandes à traiter : 12 en attente, dont 1 à décider',
    });
    const updatedBadge = updatedTrigger.querySelector('span[aria-hidden="true"]');
    expect(updatedBadge).toHaveTextContent('9+');
    expect(updatedBadge).toHaveClass('bg-warning-600', 'text-warning-50');
  });

  it('affiche QueryErrorState avec Réessayer en cas d’erreur sur liste vide', () => {
    mockState.hook.error = 'Vérifiez votre connexion puis réessayez.';
    renderBell();
    fireEvent.click(screen.getByRole('button', { name: 'Demandes à traiter' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Impossible de charger les demandes à traiter');
    expect(screen.queryByText('Aucune demande à traiter')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
    expect(mockState.hook.refresh).toHaveBeenCalledTimes(1);
  });

  it('affiche un bandeau d’avertissement si l’actualisation échoue avec des demandes déjà affichées', () => {
    mockState.hook.error = 'Vérifiez votre connexion puis réessayez.';
    mockState.hook.unreadCount = 1;
    mockState.hook.pendingDecisionCount = 1;
    mockState.hook.notifications = [
      {
        id: 42,
        numero: 'DEM-2026-00042',
        statut: 'envoyee',
        type: 'awaiting_decision',
        message: 'La demande DEM-2026-00042 attend votre décision.',
        timestamp: '2026-12-09T10:15:00Z',
      },
    ];
    renderBell();
    fireEvent.click(screen.getByRole('button', { name: /Demandes à traiter/ }));
    expect(screen.getByText(/Actualisation impossible/)).toBeInTheDocument();
    expect(screen.getByText('DEM-2026-00042')).toBeInTheDocument();
  });
});
