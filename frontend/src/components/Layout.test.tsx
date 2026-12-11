import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Layout from './Layout';
import { reinitialiserReseauPourTests, signalerEchecReseau } from '../hooks/useNetworkStatus';

const mockAuth = vi.hoisted(() => ({
  user: {
    id: 1,
    username: 'moussa',
    email: 'moussa@hitek.ci',
    nom_complet: 'Moussa Koné',
    role: 'admin' as const,
    actif: true,
    must_change_password: false,
    dernier_login: null,
    tous_emplacements: true,
  },
  logout: vi.fn(),
  hasRole: () => true,
}));

vi.mock('../lib/AuthContext', () => ({
  useAuth: () => mockAuth,
  useOptionalAuth: () => mockAuth,
}));

vi.mock('../lib/ModulesContext', () => ({
  useModules: () => ({ estCheminActif: () => true }),
}));

vi.mock('../lib/ThemeContext', () => ({
  useTheme: () => ({ theme: 'light', resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('./NotificationBell', () => ({
  NotificationBell: () => <button type="button" aria-label="Demandes à traiter" />,
}));

describe('Layout', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    act(() => reinitialiserReseauPourTests(true));
  });

  it('regroupe la barre du haut et le bandeau hors ligne dans un bloc collant z-header', () => {
    render(
      <MemoryRouter initialEntries={['/factures']}>
        <Layout>
          <h1>Factures</h1>
        </Layout>
      </MemoryRouter>
    );

    act(() => signalerEchecReseau());
    const header = screen.getByRole('banner');
    const stickyBlock = header.parentElement;
    expect(stickyBlock).toHaveClass('sticky', 'top-0', 'z-header');

    const offlineNote = document.querySelector('[data-hors-ligne]');
    expect(offlineNote).toBeInTheDocument();
    expect(stickyBlock?.contains(offlineNote!)).toBe(true);
  });

  it('retire l’animation page-enter de <main> et bascule le rail entre w-64/lg:pl-64 et w-16/lg:pl-16', () => {
    render(
      <MemoryRouter initialEntries={['/factures']}>
        <Layout>
          <h1>Factures</h1>
        </Layout>
      </MemoryRouter>
    );

    const main = document.getElementById('contenu-principal')!;
    expect(main).toHaveAttribute('tabindex', '-1');
    expect(main).not.toHaveClass('page-enter');

    const contentCol = main.parentElement!;
    expect(contentCol).toHaveClass('lg:pl-64');
    expect(document.getElementById('sidebar-nav')).toHaveClass('w-64');

    fireEvent.click(screen.getByRole('button', { name: 'Réduire le menu' }));
    expect(contentCol).toHaveClass('lg:pl-16');
    expect(document.getElementById('sidebar-nav')).toHaveClass('w-16');
    expect(localStorage.getItem('sidebar-collapsed')).toBe('1');
  });
});
