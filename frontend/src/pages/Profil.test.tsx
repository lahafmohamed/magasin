import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Profil from './Profil';
import { formatDateTime } from '../utils/format';
import type { User } from '../types/auth';

const auth = vi.hoisted(() => ({ user: null as User | null, logout: vi.fn() }));
vi.mock('../lib/AuthContext', () => ({
  useAuth: () => auth,
}));
vi.mock('../services/authService', () => ({
  authService: { changePassword: vi.fn() },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const utilisateur = (dernier_login: string | null): User => ({
  id: 12,
  username: 'awa',
  email: 'awa@boutique.ci',
  nom_complet: 'Awa Koné',
  role: 'caissier',
  actif: true,
  must_change_password: false,
  dernier_login,
});

function rendre() {
  return render(
    <MemoryRouter initialEntries={['/profil']}>
      <Profil />
    </MemoryRouter>
  );
}

/** La valeur affichée à côté d'un libellé de la carte « Informations du compte ». */
function valeurDe(libelle: string): string {
  const terme = screen.getByText(libelle);
  return terme.nextElementSibling?.textContent ?? terme.parentElement?.textContent ?? '';
}

describe('Profil — dernière connexion', () => {
  beforeEach(() => {
    auth.user = null;
  });

  // Lot 4 : `POST /auth/login` porte désormais la connexion précédente. Avant,
  // la réponse ne l'avait pas : juste après s'être connecté, chacun lisait
  // « Première connexion ».
  it('affiche la connexion précédente rendue par la connexion', () => {
    const precedente = '2026-11-30T08:15:00.000Z';
    auth.user = utilisateur(precedente);
    rendre();

    expect(valeurDe('Dernière connexion')).toContain(formatDateTime(precedente));
    expect(screen.queryByText('Première connexion')).not.toBeInTheDocument();
  });

  it('dit « Première connexion » quand il n’y en a pas eu avant', () => {
    auth.user = utilisateur(null);
    rendre();

    expect(valeurDe('Dernière connexion')).toContain('Première connexion');
  });

  it('montre l’identité du compte', () => {
    auth.user = utilisateur(null);
    rendre();

    expect(screen.getByRole('heading', { level: 1, name: 'Mon profil' })).toBeInTheDocument();
    expect(valeurDe('Identifiant')).toContain('awa');
    expect(valeurDe('Nom complet')).toContain('Awa Koné');
  });
});
