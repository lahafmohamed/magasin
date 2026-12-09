import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import NouveauDevis from './NouveauDevis';

const navigateMock = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));

vi.mock('../services/api', () => ({
  devisService: { create: vi.fn(), update: vi.fn(), getById: vi.fn() },
  ventesService: { getLocations: vi.fn(), searchFuzzy: vi.fn() },
  stockLocationService: { getStockLevels: vi.fn() },
  tiersService: { getById: vi.fn(), search: vi.fn(), createClient: vi.fn(), getComptoir: vi.fn() },
}));

vi.mock('../lib/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 3, role: 'magasin_staff' }, hasRole: (...r: string[]) => r.includes('magasin_staff') }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { devisService, stockLocationService, tiersService, ventesService } from '../services/api';
import { toast } from 'sonner';

const mocked = <T,>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;

const client = {
  id: 5,
  code: 'CLI-0005',
  raison_sociale: 'BAMBA',
  prenom: 'Souleymane',
  telephone: null,
  email: null,
  est_client: true,
  est_fournisseur: false,
};

/** Valeur d'un champ, espaces insécables (groupes de milliers) normalisés. */
const valeur = (el: HTMLElement) => (el as HTMLInputElement).value.replace(/[\u00A0\u202F]/g, ' ');

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/devis/nouveau" element={<NouveauDevis />} />
        <Route path="/devis/:id/edit" element={<NouveauDevis />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('NouveauDevis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocked(ventesService.getLocations).mockResolvedValue([{ id: 1, code: 'MAG-PLT', nom: 'Hitek Plateau', est_principal: true }]);
    mocked(stockLocationService.getStockLevels).mockResolvedValue([{ produit_id: 1, quantite_disponible: 13 }]);
    mocked(tiersService.getById).mockResolvedValue(client);
    mocked(devisService.getById).mockResolvedValue({
      id: 7,
      numero_devis: 'DEV-2026-00007',
      tiers_id: 5,
      location_id: 1,
      date_validite: '2026-11-21T00:00:00.000Z',
      notes: 'Livraison au siège',
      lignes: [{ produit_id: 1, produit_nom: 'HP ProBook 450 G10', produit_reference: 'INF-LAP-001', quantite: 3, prix_unitaire: '580000.00' }],
    });
    mocked(devisService.update).mockResolvedValue({});
  });

  it('modification : charge le devis, envoie la date de validité sous le nom lu par le serveur', async () => {
    const user = userEvent.setup({ delay: null });
    renderAt('/devis/7/edit');

    expect(await screen.findByRole('heading', { level: 1, name: 'Modifier le devis DEV-2026-00007' })).toBeInTheDocument();
    expect(await screen.findByRole('textbox', { name: 'Quantité — HP ProBook 450 G10' })).toHaveValue('3');
    expect(screen.getByText('INF-LAP-001')).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Enregistrer le devis' })[0]);
    await waitFor(() => expect(devisService.update).toHaveBeenCalledTimes(1));
    // Lot 2 : la remise sur le total part toujours (0 ici) — sans elle, le
    // serveur garderait l'ancienne ; une remise ramenée à 0 doit l'effacer.
    expect(devisService.update).toHaveBeenCalledWith(7, {
      tiers_id: 5,
      location_id: 1,
      lignes: [{ produit_id: 1, quantite: 3, prix_unitaire: 580000 }],
      date_validite: '2026-11-21',
      notes: 'Livraison au siège',
      remise_globale: 0,
      remise_globale_pct: 0,
    });
    expect(toast.success).toHaveBeenCalledWith('Devis DEV-2026-00007 enregistré');
    expect(navigateMock).toHaveBeenCalledWith('/devis/7', { replace: true });
  });

  it('lot 2 — modification : les remises du devis sont chargées, affichées et renvoyées (avant : effacées)', async () => {
    mocked(devisService.getById).mockResolvedValue({
      id: 7,
      numero_devis: 'DEV-2026-00007',
      tiers_id: 5,
      location_id: 1,
      date_validite: '2026-11-21',
      notes: '',
      remise_globale: '6000.00',
      remise_globale_pct: '0.00',
      lignes: [
        {
          produit_id: 1,
          produit_nom: 'HP ProBook 450 G10',
          produit_reference: 'INF-LAP-001',
          quantite: 2,
          prix_unitaire: '28000.00',
          remise_pct: '10.00',
          remise_montant: '1000.00',
        },
      ],
    });
    const user = userEvent.setup({ delay: null });
    renderAt('/devis/7/edit');

    expect(await screen.findByRole('textbox', { name: 'Remise en % — HP ProBook 450 G10' })).toHaveValue('10');
    expect(valeur(screen.getByRole('textbox', { name: 'Remise en FCFA — HP ProBook 450 G10' }))).toBe('1 000');
    expect(valeur(screen.getByRole('textbox', { name: 'Remise sur le total' }))).toBe('6 000');
    // 2 × 28 000 = 56 000 ; −10 % −1 000 = 49 400 ; −6 000 sur le total = 43 400.
    const totaux = screen.getAllByLabelText('Total du devis')[0];
    expect(totaux.textContent?.replace(/[\u00A0\u202F]/g, ' ')).toBe(
      'Sous-total56 000 FCFARemises−6 600 FCFARemise sur le total−6 000 FCFATotal43 400 FCFA'
    );

    await user.click(screen.getAllByRole('button', { name: 'Enregistrer le devis' })[0]);
    await waitFor(() => expect(devisService.update).toHaveBeenCalledTimes(1));
    expect(devisService.update).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        lignes: [{ produit_id: 1, quantite: 2, prix_unitaire: 28000, remise_pct: 10, remise_montant: 1000 }],
        remise_globale: 6000,
        remise_globale_pct: 0,
      })
    );
  });

  it('lot 2 — une remise en francs plus grande que la ligne est signalée sous la ligne, rien n’est envoyé', async () => {
    mocked(devisService.getById).mockResolvedValue({
      id: 7,
      numero_devis: 'DEV-2026-00007',
      tiers_id: 5,
      location_id: 1,
      notes: '',
      lignes: [
        { produit_id: 1, produit_nom: 'Souris', quantite: 2, prix_unitaire: '5000', remise_pct: '0', remise_montant: '8000' },
      ],
    });
    const user = userEvent.setup({ delay: null });
    renderAt('/devis/7/edit');

    const quantite = await screen.findByRole('textbox', { name: 'Quantité — Souris' });
    await user.clear(quantite);
    await user.type(quantite, '1');
    await user.click(screen.getAllByRole('button', { name: 'Enregistrer le devis' })[0]);
    expect(await screen.findByText('La remise dépasse le montant de la ligne.')).toBeInTheDocument();
    expect(devisService.update).not.toHaveBeenCalled();
  });

  it('lot 2 — un devis remisé en % garde son % ; saisir un montant le remplace', async () => {
    mocked(devisService.getById).mockResolvedValue({
      id: 7,
      numero_devis: 'DEV-2026-00007',
      tiers_id: 5,
      location_id: 1,
      notes: '',
      remise_globale: '8400.00',
      remise_globale_pct: '10.00',
      lignes: [{ produit_id: 1, produit_nom: 'Souris', quantite: 3, prix_unitaire: '28000' }],
    });
    const user = userEvent.setup({ delay: null });
    renderAt('/devis/7/edit');

    const champ = await screen.findByRole('textbox', { name: 'Remise sur le total' });
    expect(valeur(champ)).toBe('8 400');
    expect(screen.getByText('10 % du total : saisissez un montant pour la fixer en francs')).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Enregistrer le devis' })[0]);
    await waitFor(() => expect(devisService.update).toHaveBeenCalledTimes(1));
    // Le % part avec le montant qu'il donne : le serveur le recalcule sur les lignes.
    expect(devisService.update).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({ remise_globale: 8400, remise_globale_pct: 10 })
    );
  });

  it('lot 2 — saisir un montant de remise sur un devis remisé en % remet le % à 0', async () => {
    mocked(devisService.getById).mockResolvedValue({
      id: 7,
      numero_devis: 'DEV-2026-00007',
      tiers_id: 5,
      location_id: 1,
      notes: '',
      remise_globale: '8400.00',
      remise_globale_pct: '10.00',
      lignes: [{ produit_id: 1, produit_nom: 'Souris', quantite: 3, prix_unitaire: '28000' }],
    });
    const user = userEvent.setup({ delay: null });
    renderAt('/devis/7/edit');

    const champ = await screen.findByRole('textbox', { name: 'Remise sur le total' });
    await user.clear(champ);
    await user.type(champ, '5000');
    expect(screen.getByText('En francs, répartie sur les lignes')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Enregistrer le devis' })[0]);
    await waitFor(() => expect(devisService.update).toHaveBeenCalledTimes(1));
    expect(devisService.update).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({ remise_globale: 5000, remise_globale_pct: 0 })
    );
  });

  it('modification : un chargement en échec affiche l’erreur et « Réessayer », jamais un devis vide', async () => {
    mocked(devisService.getById).mockRejectedValueOnce({ response: { status: 500, data: { error: 'Erreur serveur' } } });
    renderAt('/devis/7/edit');
    expect(await screen.findByText('Impossible de charger le devis')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enregistrer le devis' })).not.toBeInTheDocument();
  });

  it('création : un devis sans client ni produit n’est pas envoyé', async () => {
    const user = userEvent.setup({ delay: null });
    renderAt('/devis/nouveau');
    // Un seul magasin : rien à choisir, le récapitulatif le nomme une fois chargé.
    await screen.findByText('Hitek Plateau');
    await user.click(screen.getAllByRole('button', { name: 'Créer le devis' })[0]);
    expect(await screen.findByText('Choisissez le client.')).toBeInTheDocument();
    expect(screen.getByText('Ajoutez au moins un produit.')).toBeInTheDocument();
    expect(devisService.create).not.toHaveBeenCalled();
  });
});
