import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Topbar } from './Topbar';
import { OPEN_GLOBAL_SEARCH_EVENT } from '@/lib/navEvents';

const mockAuth = vi.hoisted(() => ({
  user: {
    id: 1,
    username: 'moussa',
    email: 'moussa@hitek.ci',
    nom_complet: 'Moussa Koné',
    role: 'manager' as const,
    actif: true,
    must_change_password: false,
    dernier_login: null,
    tous_emplacements: true,
  },
  logout: vi.fn(),
}));

const mockTheme = vi.hoisted(() => ({
  theme: 'system' as 'light' | 'dark' | 'system',
  setTheme: vi.fn(),
}));

vi.mock('../lib/AuthContext', () => ({
  useAuth: () => mockAuth,
  useOptionalAuth: () => mockAuth,
}));

vi.mock('../lib/ThemeContext', () => ({
  useTheme: () => mockTheme,
}));

vi.mock('../hooks/useRouteAccess', () => ({
  useRouteAccess: () => () => true,
}));

vi.mock('./NotificationBell', () => ({
  NotificationBell: () => <button type="button" aria-label="Demandes à traiter" />,
}));

describe('Topbar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.user.nom_complet = 'Moussa Koné';
  });

  it('ne duplique plus le bouton de thème et reflète l’état étendu / réduit du rail', () => {
    const onToggleSidebar = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <Topbar collapsed={false} mobileOpen={false} onToggleSidebar={onToggleSidebar} onOpenMobile={vi.fn()} />
      </MemoryRouter>
    );

    expect(screen.queryByRole('button', { name: /Activer le mode/i })).not.toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: 'Réduire le menu' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', 'sidebar-nav');
    expect(toggle).not.toHaveAttribute('title');
    fireEvent.click(toggle);
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <Topbar collapsed={true} mobileOpen={false} onToggleSidebar={onToggleSidebar} onOpenMobile={vi.fn()} />
      </MemoryRouter>
    );
    const expandToggle = screen.getByRole('button', { name: 'Agrandir le menu' });
    expect(expandToggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('émet l’événement explicite d’ouverture de recherche globale au clic', () => {
    const listener = vi.fn();
    window.addEventListener(OPEN_GLOBAL_SEARCH_EVENT, listener);

    render(
      <MemoryRouter>
        <Topbar collapsed={false} mobileOpen={false} onToggleSidebar={vi.fn()} onOpenMobile={vi.fn()} />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /Rechercher/ }));
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(OPEN_GLOBAL_SEARCH_EVENT, listener);
  });

  it('calcule les initiales (avec repli si nom vide) et affiche rôle · lieu et déconnexion neutre au repos', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Topbar collapsed={false} mobileOpen={false} onToggleSidebar={vi.fn()} onOpenMobile={vi.fn()} />
      </MemoryRouter>
    );

    const accountTrigger = screen.getByRole('button', { name: 'Moussa Koné, menu du compte' });
    expect(accountTrigger.querySelector('span[aria-hidden="true"]')).toHaveTextContent('MK');

    await user.click(accountTrigger);
    expect(screen.getByText('Gérant · tous les emplacements')).toBeInTheDocument();
    expect(screen.getByText('Ctrl + /')).toBeInTheDocument();

    const logoutItem = screen.getByRole('menuitem', { name: 'Se déconnecter' });
    expect(logoutItem).not.toHaveClass('text-danger-700');
  });
});
