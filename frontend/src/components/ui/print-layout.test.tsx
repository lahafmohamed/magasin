import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const settings = vi.hoisted(() => ({
  current: {
    id: 1,
    nom: 'Boutique Plateau',
    adresse: 'Abidjan',
    telephone: null,
    email: null,
    site_web: null,
    nif: null,
    rc: null,
    ai: null,
    cb: null,
    devise: 'XOF',
    logo_url: null as string | null,
    taux_conversion: 1,
    modules_desactives: [],
    type_activite: 'general',
    ticket_message: null,
  },
}));
vi.mock('../../services/api', () => ({
  companySettingsService: { get: vi.fn(async () => settings.current) },
}));

import { DocumentPrint } from './print-layout';
import { PrintPreview } from './print-preview';
import { companySettingsService } from '../../services/api';

const NBSP = ' ';
const lignes = [{ produit_nom: 'Logitech B100', quantite: 2, prix_unitaire: 50000 }];

describe('DocumentPrint — logo (GV-07)', () => {
  beforeEach(() => {
    settings.current = { ...settings.current, logo_url: null };
  });

  it('sans logo enregistré : aucune image (plus de logo livré sur damier)', async () => {
    render(<DocumentPrint docType="facture" numero="FAC-2026-00022" lignes={lignes} />);
    await waitFor(() => expect(screen.getByText('Boutique Plateau')).toBeInTheDocument());
    expect(document.querySelector('img')).toBeNull();
  });

  it('le `/logo.png` livré par défaut n’est jamais imprimé', async () => {
    settings.current = { ...settings.current, logo_url: '/logo.png' };
    render(<DocumentPrint docType="devis" numero="DEV-2026-00007" lignes={lignes} />);
    await waitFor(() => expect(screen.getByText('Boutique Plateau')).toBeInTheDocument());
    expect(document.querySelector('img')).toBeNull();
  });

  it('le logo du client est imprimé, décoratif à côté du nom', async () => {
    settings.current = { ...settings.current, logo_url: '/uploads/logo-plateau.png' };
    render(<DocumentPrint docType="bl" numero="BL-2026-00006" lignes={lignes} />);
    await waitFor(() => expect(document.querySelector('img')).not.toBeNull());
    expect(document.querySelector('img')).toHaveAttribute('src', '/uploads/logo-plateau.png');
    expect(document.querySelector('img')).toHaveAttribute('alt', '');
  });
});

describe('DocumentPrint — facture en partie payée (GV-07)', () => {
  it('non payée : « Total à payer » = total', async () => {
    render(<DocumentPrint docType="facture" numero="FAC-2026-00022" lignes={lignes} montantPaye={0} />);
    await waitFor(() => expect(screen.getByText('Boutique Plateau')).toBeInTheDocument());
    expect(screen.getByText('Total à payer').nextElementSibling?.textContent).toBe(`100${NBSP}000${NBSP}FCFA`);
    expect(screen.queryByText('Reste à payer')).toBeNull();
  });

  it('en partie payée : total, déjà payé et « Reste à payer » = ce qui reste dû', async () => {
    render(<DocumentPrint docType="facture" numero="FAC-2026-00022" lignes={lignes} montantPaye="30000" />);
    await waitFor(() => expect(screen.getByText('Boutique Plateau')).toBeInTheDocument());
    expect(screen.queryByText('Total à payer')).toBeNull();
    expect(screen.getByText('Total de la facture').nextElementSibling?.textContent).toBe(`100${NBSP}000${NBSP}FCFA`);
    expect(screen.getByText('Déjà payé').nextElementSibling?.textContent).toBe(`30${NBSP}000${NBSP}FCFA`);
    expect(screen.getByText('Reste à payer').nextElementSibling?.textContent).toBe(`70${NBSP}000${NBSP}FCFA`);
  });

  it('le reste dû du serveur l’emporte (remise globale)', async () => {
    render(
      <DocumentPrint docType="facture" numero="FAC-2026-00022" lignes={lignes} montantPaye={30000} resteAPayer={65000} />
    );
    await waitFor(() => expect(screen.getByText('Reste à payer')).toBeInTheDocument());
    expect(screen.getByText('Reste à payer').nextElementSibling?.textContent).toBe(`65${NBSP}000${NBSP}FCFA`);
  });

  it('un avoir garde son libellé même si un montant payé est passé', async () => {
    render(<DocumentPrint docType="avoir" numero="AV-2026-00003" lignes={lignes} montantPaye={30000} />);
    await waitFor(() => expect(screen.getByText('Montant de l’avoir')).toBeInTheDocument());
    expect(screen.queryByText('Reste à payer')).toBeNull();
  });
});

/** Texte sans les espaces insécables des formateurs, pour comparer lisiblement. */
const net = (t: string | null | undefined) => (t ?? '').replace(/[\u00a0\u202f]/g, ' ');

describe('DocumentPrint — montants enregistrés (lot 27-A)', () => {
  const remisees = [
    { produit_nom: 'Portable', quantite: 2, prix_unitaire: 595000, remise_pct: 10, total_ligne: 1071000 },
    { produit_nom: 'Sacoche', quantite: 1, prix_unitaire: 110000, total_ligne: 110000 },
  ];

  it('devis : remise de ligne visible, remise sur le total gardée, total enregistré (plus 1 181 000)', async () => {
    render(<DocumentPrint docType="devis" numero="DEV-2026-00031" lignes={remisees} total={1176000} remiseGlobale={5000} />);
    await waitFor(() => expect(screen.getByText('Boutique Plateau')).toBeInTheDocument());
    const [portable, sacoche] = Array.from(document.querySelectorAll('tbody tr'));
    expect(net(portable.textContent)).toContain('−119 000 FCFA');
    expect(net(portable.textContent)).toContain('10 %');
    expect(net(portable.textContent)).toContain('1 071 000 FCFA');
    expect(net(sacoche.textContent)).toContain('—');
    expect(net(screen.getByText('Sous-total').nextElementSibling?.textContent)).toBe('1 300 000 FCFA');
    expect(net(screen.getByText('Remises').nextElementSibling?.textContent)).toBe('−119 000 FCFA');
    expect(net(screen.getByText('Remise sur le total').nextElementSibling?.textContent)).toBe('−5 000 FCFA');
    expect(net(screen.getByText('Total du devis').nextElementSibling?.textContent)).toBe('1 176 000 FCFA');
    expect(net(document.body.textContent)).not.toContain('1 181 000');
  });

  it('sans remise : ni colonne Remise ni sous-total', async () => {
    render(<DocumentPrint docType="devis" numero="DEV-2026-00032" lignes={lignes} total={100000} />);
    await waitFor(() => expect(screen.getByText('Boutique Plateau')).toBeInTheDocument());
    expect(screen.queryByText('Remise')).toBeNull();
    expect(screen.queryByText('Sous-total')).toBeNull();
    expect(net(screen.getByText('Total du devis').nextElementSibling?.textContent)).toBe('100 000 FCFA');
  });

  it('bon de livraison : une ligne livrée 0 vaut 0, le total est celui du bon', async () => {
    render(
      <DocumentPrint
        docType="bl"
        numero="BL-2026-00012"
        lignes={[
          { produit_nom: 'Souris', quantite: 2, quantite_livree: 2, prix_unitaire: 5000, total_ligne: 10000 },
          { produit_nom: 'Câble', quantite: 3, quantite_livree: 0, prix_unitaire: 6500, total_ligne: 0 },
        ]}
        total={10000}
      />
    );
    await waitFor(() => expect(screen.getByText('Boutique Plateau')).toBeInTheDocument());
    const cable = Array.from(document.querySelectorAll('tbody tr'))[1];
    expect(net(cable.textContent)).not.toContain('19 500');
    expect(net(screen.getByText('Total').nextElementSibling?.textContent)).toBe('10 000 FCFA');
  });

  it('facture annulée : bandeau en tête, ni déjà payé ni reste', async () => {
    render(
      <DocumentPrint
        docType="facture"
        numero="FAC-2026-00040"
        lignes={lignes}
        montantPaye={30000}
        resteAPayer={70000}
        total={100000}
        annule
      />
    );
    await waitFor(() => expect(screen.getByRole('note')).toBeInTheDocument());
    expect(screen.getByRole('note').textContent).toBe('Facture annulée – ne pas payer');
    expect(screen.queryByText('Reste à payer')).toBeNull();
    expect(screen.queryByText('Déjà payé')).toBeNull();
    expect(net(screen.getByText('Total').nextElementSibling?.textContent)).toBe('100 000 FCFA');
  });
});

/** Aperçu ouvert sur une facture, comme sur la fiche. */
function renderApercu(props: Partial<Parameters<typeof DocumentPrint>[0]> = {}, open = true) {
  return render(
    <PrintPreview open={open} onOpenChange={() => {}} format="A4" onFormatChange={() => {}}>
      <DocumentPrint docType="facture" numero="FAC-2026-00022" lignes={lignes} {...props} />
    </PrintPreview>
  );
}

const TITRE_ERREUR = 'Impossible de charger l’en-tête du document (nom, adresse et devise de l’entreprise)';

describe('Impression — rien ne s’imprime sans les paramètres de l’entreprise (lot 4)', () => {
  const initiaux = { ...settings.current };
  afterEach(() => {
    settings.current = { ...initiaux };
  });

  it('pendant le chargement : « Imprimer » grisé, ni en-tête vide ni « FCFA » par défaut', async () => {
    vi.mocked(companySettingsService.get).mockImplementationOnce(() => new Promise(() => {}));
    renderApercu();
    expect(await screen.findByRole('status')).toHaveTextContent('Chargement des paramètres de l’entreprise…');
    expect(screen.getByRole('button', { name: 'Imprimer' })).toBeDisabled();
    expect(screen.queryByRole('region', { name: 'Document à imprimer' })).toBeNull();
    expect(screen.queryByText(/FCFA/)).toBeNull();
  });

  it('en échec : la raison et « Réessayer », « Imprimer » grisé ; le réessai charge le document', async () => {
    const user = userEvent.setup();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    vi.mocked(companySettingsService.get).mockRejectedValueOnce({
      isAxiosError: true,
      code: 'ERR_NETWORK',
      message: 'Network Error',
    });
    renderApercu();

    expect(await screen.findByText(TITRE_ERREUR)).toBeInTheDocument();
    const imprimer = screen.getByRole('button', { name: 'Imprimer' });
    expect(imprimer).toBeDisabled();
    expect(screen.queryByRole('region', { name: 'Document à imprimer' })).toBeNull();
    expect(screen.queryByText(/FCFA/)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Réessayer' }));
    const feuille = await screen.findByRole('region', { name: 'Document à imprimer' });
    expect(within(feuille).getByText('Boutique Plateau')).toBeInTheDocument();
    expect(imprimer).toBeEnabled();
    await user.click(imprimer);
    expect(print).toHaveBeenCalledTimes(1);
    print.mockRestore();
  });

  it('une réponse vide est un échec, pas un en-tête vide', async () => {
    vi.mocked(companySettingsService.get).mockResolvedValueOnce(undefined as never);
    renderApercu();
    expect(await screen.findByText(TITRE_ERREUR)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Imprimer' })).toBeDisabled();
  });

  it('fermé, l’aperçu ne charge rien (les fiches le gardent monté)', () => {
    vi.mocked(companySettingsService.get).mockClear();
    renderApercu({}, false);
    expect(companySettingsService.get).not.toHaveBeenCalled();
  });

  it('les montants portent la devise des paramètres, plus « FCFA » d’office', async () => {
    settings.current = { ...settings.current, devise: 'F CFA' };
    renderApercu({ total: 100000 });
    const feuille = await screen.findByRole('region', { name: 'Document à imprimer' });
    expect(net(within(feuille).getByText('Total à payer').nextElementSibling?.textContent)).toBe('100 000 F CFA');
    expect(net(feuille.textContent)).not.toContain('FCFA');
  });

  it('document seul (sans aperçu) : en échec, la raison et « Réessayer » à la place d’un en-tête vide', async () => {
    const user = userEvent.setup();
    vi.mocked(companySettingsService.get).mockRejectedValueOnce(new Error('boom'));
    render(<DocumentPrint docType="devis" numero="DEV-2026-00007" lignes={lignes} />);
    expect(await screen.findByText(TITRE_ERREUR)).toBeInTheDocument();
    expect(screen.queryByText(/FCFA/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Réessayer' }));
    expect(await screen.findByText('Boutique Plateau')).toBeInTheDocument();
  });

  it('imprime le vendeur tel que la pièce le donne : plus de filtre sur « Administrator »', async () => {
    const { unmount } = renderApercu({ vendeur: 'Administrator' });
    const feuille = await screen.findByRole('region', { name: 'Document à imprimer' });
    expect(within(feuille).getByText('Vendeur').nextElementSibling).toHaveTextContent('Administrator');
    unmount();

    renderApercu({ vendeur: '  ' });
    await screen.findByRole('region', { name: 'Document à imprimer' });
    expect(screen.queryByText('Vendeur')).toBeNull();
  });

  it('« Fermer » : cible de 44 px sur téléphone, 36 px au-delà, sans déborder sur « Imprimer »', async () => {
    renderApercu();
    const fermer = await screen.findByRole('button', { name: 'Fermer' });
    expect(fermer).toHaveClass('h-11', 'w-11', 'right-1', 'top-1', 'sm:h-9', 'sm:w-9', 'sm:right-3', 'sm:top-3');
    const classes = fermer.className.split(/\s+/);
    expect(classes).not.toContain('h-9');
    expect(classes).not.toContain('w-9');
  });
});
