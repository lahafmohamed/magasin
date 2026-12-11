import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Tresorerie from './Tresorerie';
import { comptabiliteService, type TresoreriePrevision } from '@/services/api';

vi.mock('@/services/api', () => ({
  comptabiliteService: { getTresorerie: vi.fn() },
}));

/**
 * Lot 21-A — la prévision dit vrai : retards au jour 0 et signalés, factures
 * et commandes fournisseur et paies dans « À payer », avances déduites, plus
 * aucune dépense « prévue ».
 */
const data: TresoreriePrevision = {
  horizon: 90,
  aujourd_hui: '2026-12-08',
  echeancier: [
    { debut: '8 déc.', fin: '14 déc.', date_debut: '2026-12-08', date_fin: '2026-12-14', encaissements: 130000, decaissements: 400000, solde: -270000 },
    { debut: '15 déc.', fin: '21 déc.', date_debut: '2026-12-15', date_fin: '2026-12-21', encaissements: 0, decaissements: 30000, solde: -30000 },
  ],
  encaissements: [
    {
      type: 'facture', document_id: 1, reference: 'FAC-2026-00204', tiers_nom: 'KONE Aboubacar',
      echeance: '2026-12-03', jour: 0, en_retard: true, montant_brut: 100000, deduit: 0, montant: 100000,
    },
    {
      type: 'facture', document_id: 2, reference: 'FAC-2026-00205', tiers_nom: 'TRAORE Mariama',
      echeance: '2026-12-10', jour: 2, en_retard: false, montant_brut: 50000, deduit: 20000, montant: 30000,
    },
  ],
  decaissements: [
    {
      type: 'facture_fournisseur', document_id: 5, reference: 'FF-2026-00005', tiers_nom: 'HP Distribution',
      echeance: '2026-12-11', jour: 3, en_retard: false, montant_brut: 400000, deduit: 0, montant: 400000,
    },
    {
      type: 'commande', document_id: 7, reference: 'CMD-2026-00007', tiers_nom: 'Grossiste Riz',
      echeance: '2026-12-18', jour: 10, en_retard: false, montant_brut: 30000, deduit: 0, montant: 30000,
    },
  ],
  total_encaissements: 130000,
  total_decaissements: 430000,
  retard_encaissements: 100000,
  retard_decaissements: 0,
  a_deduire_encaissements: 20000,
  a_deduire_decaissements: 0,
};

const text = () => (document.body.textContent ?? '').replace(/[\u00a0\u202f]/g, ' ');

describe('Trésorerie prévisionnelle (lot 21-A)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(comptabiliteService.getTresorerie).mockResolvedValue(data);
  });

  it('dit ce qui est en retard sous chaque total, et ne parle plus de dépenses', async () => {
    render(
      <MemoryRouter>
        <Tresorerie />
      </MemoryRouter>
    );
    expect(await screen.findByText('À encaisser', { selector: 'h2, h3, [class*="CardTitle"], div' })).toBeInTheDocument();
    expect(text()).toMatch(/dont 100 000 FCFA en retard/);
    expect(text()).not.toMatch(/[Dd]épense/);
    expect(comptabiliteService.getTresorerie).toHaveBeenCalledWith(90);
  });

  it('marque le retard en mots, déduit l’avance et nomme la nature de chaque sortie', async () => {
    render(
      <MemoryRouter>
        <Tresorerie />
      </MemoryRouter>
    );
    const retard = await screen.findByText(/en retard depuis le/);
    expect(retard.textContent).toMatch(/3 déc\. 2026/);
    expect(text()).toMatch(/Reste 50 000 FCFA, dont 20 000 FCFA déjà couverts par une avance/);
    const aPayer = screen.getByText('Factures et commandes fournisseur, paies validées ; une commande compte par sa facture dès qu’elle existe').closest('.rounded-lg') as HTMLElement;
    expect(within(aPayer).getByText('Facture fournisseur')).toBeInTheDocument();
    expect(within(aPayer).getByText('Commande')).toBeInTheDocument();
    expect(within(aPayer).getByText(/livraison prévue/)).toBeInTheDocument();
  });
});
