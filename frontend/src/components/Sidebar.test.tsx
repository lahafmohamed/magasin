import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Sidebar } from './Sidebar';

const mockState = vi.hoisted(() => ({
  role: 'admin' as 'admin' | 'manager' | 'caissier' | 'depot_staff' | 'magasin_staff' | 'viewer',
  isDesktop: false,
}));

vi.mock('../lib/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, role: mockState.role, nom_complet: 'Moussa Koné', username: 'moussa' },
    hasRole: (...r: string[]) => r.includes(mockState.role),
  }),
  useOptionalAuth: () => ({
    user: { id: 1, role: mockState.role, nom_complet: 'Moussa Koné', username: 'moussa' },
    hasRole: (...r: string[]) => r.includes(mockState.role),
  }),
}));

vi.mock('../lib/ModulesContext', () => ({
  useModules: () => ({ estCheminActif: () => true }),
}));

vi.mock('./useMediaQuery', () => ({
  useMediaQuery: () => mockState.isDesktop,
}));

function renderSidebar(
  initialPath = '/factures',
  props: { collapsed?: boolean; mobileOpen?: boolean; onCloseMobile?: () => void } = {}
) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Sidebar
        collapsed={props.collapsed ?? false}
        mobileOpen={props.mobileOpen ?? false}
        onCloseMobile={props.onCloseMobile ?? vi.fn()}
      />
    </MemoryRouter>
  );
}

describe('Sidebar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockState.role = 'admin';
    mockState.isDesktop = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('applique la grammaire active (fond + barre 2 px + graisse 500) à la seule route la plus précise', () => {
    renderSidebar('/caisse/audit');
    const activeLinks = screen
      .getAllByRole('link')
      .filter((el) => el.getAttribute('aria-current') === 'page');
    expect(activeLinks).toHaveLength(1);
    expect(activeLinks[0]).toHaveTextContent('Audit caisse');
    expect(activeLinks[0]).toHaveClass('bg-primary-50', 'font-medium', 'text-foreground');
  });

  it('permet de replier une rubrique inactive, persiste le choix et garde la rubrique active ouverte', () => {
    renderSidebar('/factures');
    const ventesBtn = screen.getByRole('button', { name: 'Ventes' });
    expect(ventesBtn).toHaveAttribute('aria-expanded', 'true');
    expect(ventesBtn).toHaveAttribute('aria-disabled', 'true');

    const caisseBtn = screen.getByRole('button', { name: 'Caisse' });
    expect(caisseBtn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(caisseBtn);
    expect(caisseBtn).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('nav-caisse-entrees')).toHaveAttribute('hidden');
    expect(JSON.parse(localStorage.getItem('nav-rubriques-repliees') || '[]')).toContain('caisse');
  });

  it('masque l’en-tête et ignore le repli enregistré pour un rôle à rubrique unique (dépôt)', () => {
    localStorage.setItem('nav-rubriques-repliees', JSON.stringify(['stock']));
    mockState.role = 'depot_staff';
    renderSidebar('/inventaire');
    expect(screen.queryByRole('button', { name: 'Stock' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Inventaire' })).toBeVisible();
  });

  it('affiche l’infobulle du rail réduit au focus clavier avec la rubrique et la ferme à Échap', () => {
    renderSidebar('/factures', { collapsed: true });
    const devisLink = screen.getByRole('link', { name: 'Devis' });
    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(devisLink);

    const tooltip = document.querySelector('[data-infobulle]');
    expect(tooltip).toBeInTheDocument();
    expect(tooltip).toHaveTextContent('Devis');
    expect(tooltip).toHaveTextContent('Ventes');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector('[data-infobulle]')).not.toBeInTheDocument();
  });

  it('affiche l’infobulle du rail réduit au survol après 400 ms à froid', () => {
    vi.useFakeTimers();
    // Laisse expirer la fenêtre d'enchaînement (300 ms) du test précédent.
    vi.advanceTimersByTime(500);
    renderSidebar('/factures', { collapsed: true });
    const devisLink = screen.getByRole('link', { name: 'Devis' });

    fireEvent.pointerEnter(devisLink, { pointerType: 'mouse' });
    expect(document.querySelector('[data-infobulle]')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(410);
    });
    expect(document.querySelector('[data-infobulle]')).toHaveTextContent('Devis');
  });

  it('ferme le tiroir mobile dès que la fenêtre passe en mode bureau (correctif B1)', () => {
    const onCloseMobile = vi.fn();
    mockState.isDesktop = false;
    const { rerender } = render(
      <MemoryRouter initialEntries={['/factures']}>
        <Sidebar collapsed={false} mobileOpen={true} onCloseMobile={onCloseMobile} />
      </MemoryRouter>
    );
    expect(onCloseMobile).not.toHaveBeenCalled();

    mockState.isDesktop = true;
    rerender(
      <MemoryRouter initialEntries={['/factures']}>
        <Sidebar collapsed={false} mobileOpen={true} onCloseMobile={onCloseMobile} />
      </MemoryRouter>
    );
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
  });
});
