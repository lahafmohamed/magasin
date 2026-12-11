import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import CompanySettings from './CompanySettings';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { companySettingsService, sauvegardeService } from '../services/api';
import { toast } from 'sonner';

vi.mock('../services/api', () => ({
  companySettingsService: {
    get: vi.fn(),
    update: vi.fn(),
  },
  sauvegardeService: {
    getEtat: vi.fn(async () => ({
      etat: 'inconnu',
      derniere_tentative: null,
      derniere_sauvegarde: null,
      derniere_copie_hors_serveur: null,
      etape_en_echec: null,
      en_retard: true,
    })),
  },
}));

// Rôle de l'utilisateur (admin par défaut) : seul l'administrateur voit les sauvegardes (28-A)
// et change le plafond des sorties de caisse (08-B).
const roleCourant = vi.hoisted(() => ({ role: 'admin' as string }));
vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({
    hasRole: (...roles: string[]) => roles.includes(roleCourant.role),
  }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const SETTINGS = {
  id: 1,
  nom: 'Hitek-CI',
  adresse: 'Abidjan',
  telephone: '+225 00 00 00',
  email: 'test@test.com',
  site_web: 'www.test.com',
  nif: '123456',
  rc: '789012',
  ai: '345678',
  cb: '901234',
  devise: 'FCFA',
  logo_url: 'data:image/png;base64,iVBORw0KGgo=',
  taux_conversion: 1,
  modules_desactives: [],
  type_activite: 'general' as const,
  ticket_message: null,
};

function renderPage() {
  return render(
    <ConfirmProvider>
      <CompanySettings />
    </ConfirmProvider>
  );
}

describe('CompanySettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(companySettingsService.get).mockResolvedValue({ ...SETTINGS });
    vi.mocked(companySettingsService.update).mockImplementation(async (s) => ({ ...SETTINGS, ...s }));
    roleCourant.role = 'admin';
  });

  it('sauvegardes (28-A) : la carte est montrée à l’admin, cachée au gérant', async () => {
    roleCourant.role = 'admin';
    const { unmount } = renderPage();
    expect(await screen.findByRole('heading', { name: 'Sauvegardes' })).toBeInTheDocument();
    await waitFor(() => expect(sauvegardeService.getEtat).toHaveBeenCalledTimes(1));
    unmount();

    vi.mocked(sauvegardeService.getEtat).mockClear();
    roleCourant.role = 'manager';
    renderPage();
    await waitFor(() => expect(screen.getByDisplayValue('Hitek-CI')).toBeInTheDocument());
    expect(screen.queryByRole('heading', { name: 'Sauvegardes' })).not.toBeInTheDocument();
    expect(sauvegardeService.getEtat).not.toHaveBeenCalled();
  });

  it('renders the company identity fields', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByDisplayValue('Hitek-CI')).toBeInTheDocument());
    expect(screen.getByDisplayValue('Abidjan')).toBeInTheDocument();
    expect(screen.getByDisplayValue('123456')).toBeInTheDocument();
    expect(screen.getByLabelText('RCCM')).toHaveValue('789012');
    expect(screen.getByLabelText('Adresse e-mail')).toHaveValue('test@test.com');
  });

  it('no longer offers a conversion rate that nothing uses, and explains the currency label', async () => {
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    expect(screen.queryByLabelText(/Taux de conversion/i)).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Devise' })).toHaveAccessibleDescription(
      'Libellé imprimé après les montants de vos documents et tickets de caisse'
    );
  });

  it('lot 4 : la devise se choisit parmi les écritures du franc CFA, plus de saisie libre', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    const devise = screen.getByRole('radiogroup', { name: 'Devise' });
    expect(within(devise).getAllByRole('radio').map((r) => r.textContent)).toEqual(['FCFA', 'F CFA', 'XOF']);
    expect(within(devise).getByRole('radio', { name: 'FCFA' })).toBeChecked();
    expect(screen.queryByRole('textbox', { name: /Devise/ })).not.toBeInTheDocument();

    await user.click(within(devise).getByRole('radio', { name: 'F CFA' }));
    expect(screen.getByText('Modifications non enregistrées')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Enregistrer les paramètres' }));
    await waitFor(() =>
      expect(companySettingsService.update).toHaveBeenCalledWith(expect.objectContaining({ devise: 'F CFA' }))
    );
  });

  it('lot 4 : « XOF » choisi, l’écran dit qu’il ne s’imprime que sur les PDF', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    expect(screen.queryByText(/Les PDF impriment/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'XOF' }));
    expect(screen.getByRole('radiogroup', { name: 'Devise' })).toHaveAccessibleDescription(
      /Les PDF impriment «\u00A0XOF\u00A0» ; l’écran, l’aperçu avant impression et le ticket de caisse affichent «\u00A0FCFA\u00A0»/
    );
  });

  it('lot 4 : une devise enregistrée hors de la liste reste affichée et choisie, sans changement en douce', async () => {
    const user = userEvent.setup();
    vi.mocked(companySettingsService.get).mockResolvedValue({ ...SETTINGS, devise: 'EUR' });
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');

    const devise = screen.getByRole('radiogroup', { name: 'Devise' });
    expect(within(devise).getByRole('radio', { name: 'EUR (actuelle)' })).toBeChecked();
    expect(devise).toHaveAccessibleDescription(/ne correspond pas à vos ventes, calculées en francs CFA/);
    expect(screen.getByText('Tous les paramètres sont enregistrés')).toBeInTheDocument();

    await user.click(within(devise).getByRole('radio', { name: 'FCFA' }));
    expect(screen.queryByText(/ne correspond pas à vos ventes/)).not.toBeInTheDocument();
    // L'ancienne valeur reste proposée tant qu'elle est enregistrée.
    expect(within(devise).getByRole('radio', { name: 'EUR (actuelle)' })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Enregistrer les paramètres' }));
    await waitFor(() =>
      expect(companySettingsService.update).toHaveBeenCalledWith(expect.objectContaining({ devise: 'FCFA' }))
    );
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'EUR (actuelle)' })).not.toBeInTheDocument());
  }, 20_000);

  it('lot 4 : sans devise enregistrée, l’enregistrement demande d’en choisir une', async () => {
    const user = userEvent.setup();
    vi.mocked(companySettingsService.get).mockResolvedValue({ ...SETTINGS, devise: '' });
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    const devise = screen.getByRole('radiogroup', { name: 'Devise' });
    expect(within(devise).queryAllByRole('radio', { checked: true })).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Enregistrer les paramètres' }));
    expect(await screen.findByText('Choisissez la devise imprimée sur vos documents.')).toBeInTheDocument();
    expect(companySettingsService.update).not.toHaveBeenCalled();
    await waitFor(() => expect(within(devise).getByRole('radio', { name: 'FCFA' })).toHaveFocus());
  });

  it('lot 4 : exemples d’identité sans lieu imposé, et aucun logo du programme par défaut', async () => {
    const { logo_url: _logo, ...sansLogo } = SETTINGS;
    vi.mocked(companySettingsService.get).mockResolvedValue(sansLogo as typeof SETTINGS);
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    const nom = screen.getByLabelText(/Nom de l’entreprise/);
    const adresse = screen.getByLabelText('Adresse');
    for (const champ of [nom, adresse]) {
      expect(champ.getAttribute('placeholder')).not.toMatch(/Plateau|Abidjan/);
    }
    expect(adresse).toHaveAttribute('placeholder', 'Ex. : Rue du Commerce, quartier, ville');
    // Plus de « /logo.png » prérempli quand la réponse n'a pas de logo.
    expect(screen.getByText('Aucun logo')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Aperçu du logo' })).not.toBeInTheDocument();
  });

  it('shows unsaved changes and saves from the always-visible bar', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    expect(screen.getByText('Tous les paramètres sont enregistrés')).toBeInTheDocument();

    await user.clear(screen.getByLabelText(/Nom de l’entreprise/));
    await user.type(screen.getByLabelText(/Nom de l’entreprise/), 'Hitek Plateau');
    expect(screen.getByText('Modifications non enregistrées')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Enregistrer les paramètres' }));
    await waitFor(() =>
      expect(companySettingsService.update).toHaveBeenCalledWith(expect.objectContaining({ nom: 'Hitek Plateau' }))
    );
    expect(toast.success).toHaveBeenCalledWith('Paramètres de l’entreprise enregistrés');
    expect(screen.getByText('Tous les paramètres sont enregistrés')).toBeInTheDocument();
  }, 20_000);

  it('choisit le profil métier, applique ses modules et enregistre le message du ticket', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');

    await user.click(screen.getByRole('radio', { name: /Habillement et mode/ }));
    await user.click(screen.getByRole('button', { name: 'Appliquer les modules du profil' }));
    expect(screen.getByRole('checkbox', { name: /^Devis/ })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Appliquer les modules du profil' })).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('Message du ticket de caisse'), 'Merci de votre visite');
    await user.click(screen.getByRole('button', { name: 'Enregistrer les paramètres' }));

    await waitFor(() => expect(companySettingsService.update).toHaveBeenCalled());
    expect(vi.mocked(companySettingsService.update).mock.calls[0][0]).toMatchObject({
      type_activite: 'habillement',
      modules_desactives: ['devis', 'bons-livraison', 'relances'],
      ticket_message: 'Merci de votre visite',
    });
  });

  it('refuses an empty company name without calling the server', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    await user.clear(screen.getByLabelText(/Nom de l’entreprise/));
    await user.click(screen.getByRole('button', { name: 'Enregistrer les paramètres' }));
    expect(await screen.findByText('Saisissez le nom de l’entreprise.')).toBeInTheDocument();
    expect(companySettingsService.update).not.toHaveBeenCalled();
  });

  it('asks before removing the logo, with a visible button (not a hover overlay)', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    expect(screen.getByRole('img', { name: 'Aperçu du logo' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retirer le logo' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Retirer le logo' }));

    await waitFor(() => expect(screen.queryByRole('img', { name: 'Aperçu du logo' })).not.toBeInTheDocument());
    expect(screen.getByText('Aucun logo')).toBeInTheDocument();
    expect(screen.getByText('Modifications non enregistrées')).toBeInTheDocument();
  }, 20_000);

  it('refuse un logo GIF, que les PDF n’impriment pas, en disant pourquoi', async () => {
    // `accept` filtrerait le GIF avant le gestionnaire : on le contourne, comme un sélecteur « Tous les fichiers ».
    const user = userEvent.setup({ applyAccept: false });
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    const input = document.getElementById('logo-upload') as HTMLInputElement;
    expect(input).toHaveAttribute('accept', 'image/png,image/jpeg');
    expect(screen.getByText('PNG ou JPEG, 1,5 Mo au maximum')).toBeInTheDocument();

    await user.upload(input, new File(['GIF89a'], 'logo.gif', { type: 'image/gif' }));
    expect(toast.error).toHaveBeenCalledWith(
      'Un logo GIF n’apparaît pas sur les documents PDF : choisissez une image PNG ou JPEG.'
    );
    expect(screen.getByRole('img', { name: 'Aperçu du logo' })).toHaveAttribute('src', SETTINGS.logo_url);
    expect(screen.getByText('Tous les paramètres sont enregistrés')).toBeInTheDocument();
  });

  it('prend un PNG, et refuse une image plus lourde que ce que le serveur accepte', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    const input = document.getElementById('logo-upload') as HTMLInputElement;

    await user.upload(input, new File([new Uint8Array(1_600_000)], 'lourd.png', { type: 'image/png' }));
    expect(toast.error).toHaveBeenCalledWith('L’image dépasse 1,5 Mo : choisissez un fichier plus léger.');
    expect(screen.getByText('Tous les paramètres sont enregistrés')).toBeInTheDocument();

    await user.upload(input, new File(['png'], 'logo.png', { type: 'image/png' }));
    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'Aperçu du logo' })).toHaveAttribute('src', 'data:image/png;base64,cG5n')
    );
    expect(screen.getByText('Modifications non enregistrées')).toBeInTheDocument();
  });

  it('signale un logo GIF déjà enregistré : il manque sur les PDF', async () => {
    vi.mocked(companySettingsService.get).mockResolvedValue({
      ...SETTINGS,
      logo_url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    });
    renderPage();
    await screen.findByDisplayValue('Hitek-CI');
    expect(
      screen.getByText('Ce logo GIF n’apparaît pas sur vos documents PDF : remplacez-le par une image PNG ou JPEG')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remplacer le logo' })).toHaveAccessibleDescription(
      /Ce logo GIF n’apparaît pas sur vos documents PDF/
    );
  });
});
