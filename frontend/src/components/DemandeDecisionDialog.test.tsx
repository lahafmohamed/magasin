import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DemandeDecisionDialog } from './DemandeDecisionDialog';

vi.mock('@/services/api', () => ({
  demandeService: { getDepotStock: vi.fn() },
}));

import { demandeService } from '@/services/api';

const demande = {
  id: 7,
  numero: 'DEM-2026-00007',
  depot_id: 1,
  depot_nom: 'Dépôt Vridi',
  magasin_nom: 'Hitek Plateau',
  lignes: [
    {
      id: 70,
      produit_id: 101,
      produit_nom: 'Souris sans fil',
      reference: 'SOU-SF',
      quantite_demandee: 5,
      quantite_approuvee: null,
      notes: null,
    },
  ],
};

describe('DemandeDecisionDialog — quantité approuvée', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(demandeService.getDepotStock).mockResolvedValue([{ produit_id: 101, quantite_disponible: 12 }]);
  });

  it('se saisit au clavier, refuse plus que le demandé et envoie le nombre tapé', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<DemandeDecisionDialog demande={demande} onClose={vi.fn()} onSubmit={onSubmit} loading={false} />);

    const qty = await screen.findByRole('textbox', { name: /Quantité approuvée/ });
    await waitFor(() => expect(qty).toHaveValue('5'));
    expect(qty).toHaveAttribute('inputmode', 'numeric');

    // Au-delà du demandé : le message vient tout de suite, comme avec l'ancien champ.
    await user.clear(qty);
    await user.type(qty, '9');
    expect(await screen.findByText('Au plus 5 unités (quantité demandée).')).toBeInTheDocument();

    await user.clear(qty);
    await user.type(qty, '3');
    await user.click(screen.getByRole('button', { name: /Approuver 3 sur 5 unités/ }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'approuvee', lignes_decision: [{ ligne_id: 70, quantite_approuvee: 3 }] })
    );
  });
});
