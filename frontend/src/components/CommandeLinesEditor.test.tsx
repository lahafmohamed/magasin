import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CommandeLinesEditor, type CommandeLigneDraft } from './CommandeProductPicker';

vi.mock('@/services/api', () => ({ produitService: { searchFuzzy: vi.fn(), getAll: vi.fn() } }));
vi.mock('sonner', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() } }));

const ligne: CommandeLigneDraft = {
  produit_id: 3,
  produit_nom: 'Câble HDMI 2 m',
  produit_reference: 'HDMI-2',
  quantite: 2,
  prix_unitaire: 1500,
  stock: 0,
  stock_min: 5,
};

describe('CommandeLinesEditor — quantité', () => {
  it('se saisit au clavier sans jamais laisser passer une quantité vide (NaN)', async () => {
    const user = userEvent.setup();
    const recu: CommandeLigneDraft[][] = [];
    function Banc() {
      const [lignes, setLignes] = useState([ligne]);
      return (
        <CommandeLinesEditor
          idPrefix="cmd"
          lignes={lignes}
          onChange={(next) => {
            recu.push(next);
            setLignes(next);
          }}
        />
      );
    }
    render(<Banc />);

    const qty = screen.getAllByRole('textbox', { name: 'Quantité — Câble HDMI 2 m' })[0];
    expect(qty).toHaveAttribute('inputmode', 'numeric');
    await user.clear(qty);
    await user.type(qty, '5');

    expect(recu.length).toBeGreaterThan(0);
    expect(recu.every((ls) => ls.every((l) => Number.isFinite(l.quantite) && l.quantite >= 1))).toBe(true);
    expect(recu[recu.length - 1][0].quantite).toBe(5);
  });
});
