import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { BandeauHorsLigne } from './BandeauHorsLigne';
import { reinitialiserReseauPourTests, signalerEchecReseau, signalerReponse } from '../hooks/useNetworkStatus';

describe('lot 29-B : bandeau « Hors ligne »', () => {
  afterEach(() => reinitialiserReseauPourTests(true));

  it('apparaît à la coupure, disparaît à la première réponse du serveur', () => {
    render(<BandeauHorsLigne />);
    expect(screen.queryByText(/Hors ligne/)).not.toBeInTheDocument();
    act(() => signalerEchecReseau());
    expect(screen.getByRole('status')).toHaveTextContent(
      'Hors ligne : votre saisie est gardée, les enregistrements reprendront au retour du réseau'
    );
    act(() => signalerReponse());
    expect(screen.queryByText(/Hors ligne/)).not.toBeInTheDocument();
  });
});
