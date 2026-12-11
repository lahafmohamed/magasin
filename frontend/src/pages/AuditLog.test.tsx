import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import AuditLog from './AuditLog';
import { adminUserService, auditService, caisseService } from '../services/api';
import { actionLabel, formatValeur, lignesDetail, resumeChangement } from '@/utils/auditLabels';

vi.mock('../services/api', () => ({
  auditService: { getLogs: vi.fn() },
  adminUserService: { getAll: vi.fn() },
  caisseService: { getMagasins: vi.fn() },
}));
vi.mock('@/hooks/useRouteAccess', () => ({ useRouteAccess: () => (path: string) => path.startsWith('/factures') }));

const ROWS = [
  {
    id: 101,
    action: 'cancel',
    table_name: 'factures',
    record_id: 203,
    document_numero: 'FAC-2026-00203',
    montant: '120000.00',
    motif: 'Erreur de client',
    libelle: 'Quincaillerie Awa',
    magasin_nom: 'Yopougon',
    old_values: { statut: 'en_attente', total: 120000 },
    new_values: { statut: 'annulee' },
    created_at: '2026-11-27T13:51:00.000Z',
    user_id: 4,
    user_nom: 'awa',
    user_nom_complet: 'Awa Koné',
    source: 'ecran',
  },
  {
    id: 100,
    action: 'changer_prix',
    table_name: 'produits',
    record_id: 7,
    document_numero: 'CAB-HDMI',
    libelle: 'Câble HDMI 2 m',
    old_values: { prix_vente: '3500.00' },
    new_values: { prix_vente: '3000.00' },
    created_at: '2026-11-27T12:00:00.000Z',
    user_id: 1,
    user_nom: 'admin',
    user_nom_complet: 'Administrateur',
  },
  {
    id: 99,
    action: 'changer_role',
    table_name: 'utilisateurs',
    record_id: 12,
    document_numero: 'salif',
    old_values: { role: 'caissier' },
    new_values: { role: 'magasin_staff', mot_de_passe_remis: true, sessions_revoquees: 2 },
    created_at: '2026-11-27T11:00:00.000Z',
    user_id: 1,
    user_nom: 'admin',
  },
];

let lieu = '';
function Lieu() {
  lieu = useLocation().search;
  return null;
}
const rendre = (url = '/admin/audit') =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <AuditLog />
      <Lieu />
    </MemoryRouter>
  );

describe('AuditLog — page Journal (lot 26-C2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auditService.getLogs).mockResolvedValue({ data: ROWS, total: 158 });
    vi.mocked(adminUserService.getAll).mockResolvedValue({
      data: [
        {
          id: 4,
          username: 'awa',
          nom_complet: 'Awa Koné',
          email: null,
          actif: true,
          created_at: '2026-01-05T08:00:00.000Z',
          role_id: 4,
          role: 'magasin_staff',
          locations: null,
          location_defaut_id: null,
        },
      ],
      pagination: { page: 1, limit: 200, total: 1, pages: 1 },
    });
    vi.mocked(caisseService.getMagasins).mockResolvedValue([{ id: 1, nom: 'Plateau' }, { id: 2, nom: 'Yopougon' }]);
  });

  it('lit chaque geste en français : geste, pièce, client, montant, personne, motif', async () => {
    rendre();
    expect(await screen.findByText('158 gestes, connexions à part')).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Gestes enregistrés' });
    expect(within(table).getByText('Annulation')).toBeInTheDocument();
    expect(within(table).getByText('FAC-2026-00203').className).toContain('font-mono');
    expect(within(table).getByText('Quincaillerie Awa')).toBeInTheDocument();
    expect(within(table).getByText('Motif : Erreur de client')).toBeInTheDocument();
    expect(within(table).getByText('Awa Koné')).toBeInTheDocument();
    expect(within(table).getByText('Yopougon')).toBeInTheDocument();
    // Le changement en une phrase, montants formatés.
    // (Testing Library ramène les espaces insécables à une espace.)
    expect(within(table).getByText('Prix de vente : 3 500 FCFA → 3 000 FCFA')).toBeInTheDocument();
    expect(within(table).getByText('Prix changé')).toBeInTheDocument();
    // Lien vers la facture (ce rôle peut l'ouvrir), pas vers le produit (pas de page).
    expect(within(table).getByRole('link', { name: 'FAC-2026-00203' })).toHaveAttribute('href', '/factures/203');
    expect(within(table).queryByRole('link', { name: 'CAB-HDMI' })).not.toBeInTheDocument();
  });

  it('cherche un numéro : la saisie part dans l’URL et vers l’API, une fois', async () => {
    const user = userEvent.setup();
    rendre();
    await screen.findByRole('table', { name: 'Gestes enregistrés' });
    await user.type(screen.getByLabelText('Chercher'), '203');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(lieu).toContain('q=203');
    expect(auditService.getLogs).toHaveBeenLastCalledWith(expect.objectContaining({ q: '203', page: 1 }));
  });

  it('les filtres viennent de l’URL : un lien partagé rouvre la même recherche', async () => {
    rendre('/admin/audit?q=c%C3%A2ble&qui=4&quoi=prix&boutique=2&du=2026-11-01&au=2026-11-30&page=2');
    await screen.findByRole('table', { name: 'Gestes enregistrés' });
    expect(auditService.getLogs).toHaveBeenCalledWith(
      expect.objectContaining({
        q: 'câble', user_id: 4, categorie: 'prix', magasin_id: 2, date_from: '2026-11-01', date_to: '2026-11-30', page: 2,
      })
    );
    expect(screen.getByLabelText('Chercher')).toHaveValue('câble');
    expect(screen.getByRole('button', { name: /Effacer les filtres/ })).toBeInTheDocument();
  });

  it('le détail nomme les champs et traduit rôle et oui/non', async () => {
    const user = userEvent.setup();
    rendre();
    const table = await screen.findByRole('table', { name: 'Gestes enregistrés' });
    await user.click(within(table).getByRole('button', { name: /rôle changé, salif/i }));
    const diff = await screen.findByRole('table', { name: 'Valeurs avant et après' });
    expect(within(diff).getByText('Rôle')).toBeInTheDocument();
    expect(within(diff).getByText('Caissier')).toBeInTheDocument();
    expect(within(diff).getByText('Personnel magasin')).toBeInTheDocument();
    expect(within(diff).getByText('Mot de passe remis')).toBeInTheDocument();
    expect(within(diff).getByText('Oui')).toBeInTheDocument();
    expect(within(diff).queryByText('mot_de_passe_remis')).not.toBeInTheDocument();
  }, 20_000);

  it('une erreur de chargement n’affiche pas un journal vide', async () => {
    vi.mocked(auditService.getLogs).mockRejectedValue(new Error('boom'));
    rendre();
    expect(await screen.findByText('Impossible de charger le journal d’audit')).toBeInTheDocument();
    expect(screen.queryByText('Aucun geste enregistré')).not.toBeInTheDocument();
  });
});

describe('auditLabels', () => {
  it('une vente garde prix catalogue, prix vendu et remise en mots', () => {
    const texte = formatValeur('lignes', [
      { produit_id: 3, reference: 'SOURIS', quantite: 2, prix_catalogue: 5000, prix_vendu: 4000, remise: 2000 },
    ]);
    expect(texte.replace(/\s/g, ' ')).toBe('2 × SOURIS à 4 000 FCFA (catalogue 5 000 FCFA, remise 2 000 FCFA)');
  });

  it('une modification ne montre que ce qui a changé ; le résumé exige un seul champ', () => {
    const e = { old_values: { nom: 'A', devise: 'FCFA' }, new_values: { nom: 'B', devise: 'FCFA' } };
    expect(lignesDetail(e).map((l) => l.label)).toEqual(['Nom']);
    expect(resumeChangement(e)).toBe('Nom : A → B');
    expect(resumeChangement({ old_values: { nom: 'A', prix_vente: 1 }, new_values: { nom: 'B', prix_vente: 2 } })).toBeNull();
  });

  it('un rôle changé se résume même avec « mot de passe remis » à côté', () => {
    expect(
      resumeChangement({
        old_values: { role: 'caissier' },
        new_values: { role: 'magasin_staff', mot_de_passe_remis: true, sessions_revoquees: 2 },
      })
    ).toBe('Rôle : Caissier → Personnel magasin');
  });

  it('archiver un contact se lit en mots, date comprise (lot 19-A)', () => {
    expect(actionLabel('archiver')).toBe('Archivage');
    expect(actionLabel('reactiver')).toBe('Réactivation');
    const archive = resumeChangement({ old_values: { archive_le: null }, new_values: { archive_le: '2026-12-01T09:30:00' } });
    expect(archive).toMatch(/^Archivé le : — → 1 déc\. 2026 à 09:30$/);
    // Rattrapage de la migration 135 : rôle et suppression nommés.
    expect(
      lignesDetail({
        old_values: { deleted_at: '2026-11-03T08:00:00', est_client: false },
        new_values: { deleted_at: null, est_client: true },
      }).map((l) => `${l.label} : ${l.before} → ${l.after}`)
    ).toEqual([expect.stringMatching(/^Supprimé le : 3 nov\. 2026 à 08:00 → —$/), 'Client : Non → Oui']);
  });
});
