import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useEffect } from 'react';
import ModuleGuard from './ModuleGuard';

const modules = vi.hoisted(() => ({
  chargement: false,
  actif: true,
}));
vi.mock('@/lib/ModulesContext', () => ({
  useModules: () => ({
    chargement: modules.chargement,
    estCheminActif: () => modules.actif,
  }),
}));

const canOpen = vi.hoisted(() => vi.fn((_path: string) => true));
vi.mock('@/hooks/useRouteAccess', () => ({ useRouteAccess: () => canOpen }));

/** Page témoin : son effet est ce qui lancerait ses requêtes. */
const montee = vi.fn();
function PageDuModule() {
  useEffect(() => {
    montee();
  }, []);
  return <p>Contenu du module</p>;
}

function rendre() {
  return render(
    <MemoryRouter initialEntries={['/devis']}>
      <ModuleGuard>
        <PageDuModule />
      </ModuleGuard>
    </MemoryRouter>
  );
}

describe('ModuleGuard', () => {
  beforeEach(() => {
    modules.chargement = false;
    modules.actif = true;
    montee.mockReset();
    canOpen.mockReset();
    canOpen.mockReturnValue(true);
  });

  it('pendant le chargement des modules : un chargement discret, ni la page ni le refus', () => {
    modules.chargement = true;
    modules.actif = false;
    rendre();

    expect(screen.getByRole('status')).toHaveTextContent('Chargement…');
    expect(screen.queryByText('Contenu du module')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Module désactivé' })).not.toBeInTheDocument();
    // La page n'est pas montée : ses requêtes ne partent pas.
    expect(montee).not.toHaveBeenCalled();
  });

  it('module actif une fois chargé : la page s’affiche', () => {
    rendre();

    expect(screen.getByText('Contenu du module')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(montee).toHaveBeenCalledTimes(1);
  });

  it('module désactivé une fois chargé : le refus, sans jamais avoir monté la page', () => {
    modules.chargement = true;
    modules.actif = false;
    const { rerender } = rendre();

    modules.chargement = false;
    rerender(
      <MemoryRouter initialEntries={['/devis']}>
        <ModuleGuard>
          <PageDuModule />
        </ModuleGuard>
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Module désactivé' })).toBeInTheDocument();
    expect(screen.queryByText('Contenu du module')).not.toBeInTheDocument();
    expect(montee).not.toHaveBeenCalled();
  });

  it('chargement puis module actif : la page n’est montée qu’une fois', () => {
    modules.chargement = true;
    const { rerender } = rendre();
    expect(montee).not.toHaveBeenCalled();

    modules.chargement = false;
    rerender(
      <MemoryRouter initialEntries={['/devis']}>
        <ModuleGuard>
          <PageDuModule />
        </ModuleGuard>
      </MemoryRouter>
    );

    expect(screen.getByText('Contenu du module')).toBeInTheDocument();
    expect(montee).toHaveBeenCalledTimes(1);
  });

  it('le refus ne propose les paramètres qu’à qui peut les ouvrir', () => {
    modules.actif = false;
    canOpen.mockImplementation((path: string) => path !== '/settings');
    rendre();

    expect(screen.getByText(/désactivée par votre administrateur/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Ouvrir les paramètres de l’entreprise' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Retour au tableau de bord' })).toHaveAttribute('href', '/');
  });

  it('le refus mène aux paramètres quand on peut les ouvrir', () => {
    modules.actif = false;
    rendre();

    expect(screen.getByRole('link', { name: 'Ouvrir les paramètres de l’entreprise' })).toHaveAttribute('href', '/settings');
  });
});
