import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { estEchecChargementPage, rechargerUneFois, signalerSaisieEnCours } from './chargementPage';

const memoire = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe('chargementPage (lot 29-C)', () => {
  it('reconnaît une page qui n’a pas pu être téléchargée', () => {
    expect(estEchecChargementPage(new TypeError('Failed to fetch dynamically imported module: https://x/assets/Factures-abc.js'))).toBe(true);
    expect(estEchecChargementPage(new Error('Importing a module script failed.'))).toBe(true);
    expect(estEchecChargementPage(new TypeError('Cannot read properties of undefined'))).toBe(false);
  });

  it('recharge une fois, jamais en boucle (une minute d’écart)', () => {
    const stockage = memoire();
    const recharger = vi.fn();
    expect(rechargerUneFois(stockage, recharger, 1_000_000)).toBe(true);
    expect(rechargerUneFois(stockage, recharger, 1_030_000)).toBe(false);
    expect(rechargerUneFois(stockage, recharger, 1_070_000)).toBe(true);
    expect(recharger).toHaveBeenCalledTimes(2);
  });
});

function Casse({ message }: { message: string }): never {
  throw new TypeError(message);
}

describe('ErrorBoundary (lot 29-C)', () => {
  const onLine = Object.getOwnPropertyDescriptor(window.navigator, 'onLine');
  afterEach(() => {
    if (onLine) Object.defineProperty(window.navigator, 'onLine', onLine);
    signalerSaisieEnCours('test', false);
    vi.restoreAllMocks();
  });
  const enLigne = (valeur: boolean) => Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => valeur });

  it('hors ligne, page jamais ouverte : « pas encore sur cet appareil », jamais « prévenez votre administrateur »', () => {
    enLigne(false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ErrorBoundary><Casse message="Failed to fetch dynamically imported module: /assets/Factures.js" /></ErrorBoundary>);
    expect(screen.getByRole('alert')).toHaveTextContent('Cette page n’est pas encore sur cet appareil');
    expect(screen.queryByText(/prévenez votre administrateur/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Réessayer/ })).toBeInTheDocument();
  });

  it('en ligne avec une vente en cours : propose la nouvelle version au lieu de recharger seul', () => {
    enLigne(true);
    signalerSaisieEnCours('test', true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ErrorBoundary><Casse message="Failed to fetch dynamically imported module: /assets/Caisse.js" /></ErrorBoundary>);
    expect(screen.getByRole('alert')).toHaveTextContent('Terminez ou notez votre saisie en cours');
    expect(screen.getByRole('button', { name: 'Charger la nouvelle version' })).toBeInTheDocument();
    expect(screen.queryByText(/prévenez votre administrateur/)).not.toBeInTheDocument();
  });

  it('une vraie panne garde son message', () => {
    enLigne(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ErrorBoundary><Casse message="Cannot read properties of undefined (reading 'x')" /></ErrorBoundary>);
    expect(screen.getByRole('alert')).toHaveTextContent('prévenez votre administrateur');
  });
});
