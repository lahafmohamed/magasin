import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/services/api', () => ({
  factureService: { getById: vi.fn() },
  companySettingsService: { get: vi.fn() },
}));

import { factureService, companySettingsService } from '@/services/api';
import { buildTicketHtml, loadTicketData, type TicketData } from './ticket';

const mocked = <T,>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;
const plain = (text: string) => text.split(String.fromCharCode(0xa0)).join(' ').split(String.fromCharCode(0x202f)).join(' ');

const base: TicketData = {
  entreprise: { nom: 'Boutique Awa', adresse: 'Cocody\nAbidjan', telephone: '07 00 00 00', nif: 'N123', rc: null },
  numero: 'FAC-2026-00120',
  date: '2026-11-09T10:30:00',
  caissier: 'Awa',
  client: null,
  lignes: [{ nom: 'T-shirt <bleu>', quantite: 2, prixUnitaire: 2500, total: 5000 }],
  sousTotal: 5000,
  remise: 0,
  total: 5000,
  paiements: [{ methode: 'espece', montant: 5000 }],
  especesRecues: 10000,
  monnaieRendue: 5000,
  message: 'Merci de votre visite',
};

describe('buildTicketHtml', () => {
  it('produit un ticket 80 mm échappé, avec total, règlement, monnaie et message', () => {
    const html = plain(buildTicketHtml(base));
    expect(html).toContain('@page { size: 80mm auto; margin: 0; }');
    expect(html).toContain('T-shirt &lt;bleu&gt;');
    expect(html).not.toContain('<bleu>');
    expect(html).toContain('Cocody<br />Abidjan');
    expect(html).toContain('5 000 FCFA');
    expect(html).toContain('Espèces');
    expect(html).toContain('Espèces reçues');
    expect(html).toContain('Monnaie rendue');
    expect(html).toContain('Merci de votre visite');
    expect(html).toContain('NIF N123');
    expect(html).not.toContain('Client</span>');
  });

  it('omet la monnaie quand la vente ne l’a pas connue (réimpression) et nomme un vrai client', () => {
    const html = buildTicketHtml({ ...base, especesRecues: null, monnaieRendue: null, client: 'Koffi Yao', message: null });
    expect(html).not.toContain('Monnaie rendue');
    expect(html).toContain('Koffi Yao');
    expect(html).not.toContain('class="message"');
  });
});

describe('loadTicketData', () => {
  beforeEach(() => {
    mocked(companySettingsService.get).mockResolvedValue({
      nom: 'Boutique Awa',
      logo_url: '/logo.png',
      ticket_message: 'Échange sous 7 jours',
    });
  });

  it('ne nomme pas le client comptoir et ignore le logo livré par défaut', async () => {
    mocked(factureService.getById).mockResolvedValue({
      numero_facture: 'FAC-1',
      date_facture: '2026-11-09T10:30:00',
      client_nom: 'Client comptoir',
      client_code: 'PASS',
      cree_par_nom: 'Awa',
      total: '4500.00',
      sous_total: '5000.00',
      lignes: [{ produit_nom: 'Jean', quantite: '1', prix_unitaire: '5000.00', total_ligne: '5000.00' }],
      paiements: [{ methode_paiement: 'wave', montant: '4500.00' }],
    });
    const data = await loadTicketData(1);
    expect(data.client).toBeNull();
    expect(data.entreprise.logoUrl).toBeNull();
    expect(data.remise).toBe(500);
    expect(data.paiements).toEqual([{ methode: 'wave', montant: 4500 }]);
    expect(data.message).toBe('Échange sous 7 jours');
    expect(data.caissier).toBe('Awa');
  });
});

describe('ticket — le papier dit le bon montant (lot 27-A)', () => {
  const remisee: TicketData = {
    ...base,
    lignes: [
      { nom: 'Écran', quantite: 2, prixUnitaire: 10000, total: 18000, remise: 2000, remisePct: 10 },
      { nom: 'Câble HDMI', quantite: 1, prixUnitaire: 2000, total: 2000 },
    ],
    sousTotal: 22000,
    remise: 2500,
    remisesLignes: 2000,
    remiseGlobale: 500,
    total: 19500,
    paiements: [{ methode: 'wave', montant: 10000, reference: 'WV-778' }],
    especesRecues: null,
    monnaieRendue: null,
    paye: 10000,
    resteDu: 9500,
  };

  it('une ligne remisée se lit quantité × prix au brut, puis la remise ; les totaux détaillent les remises', () => {
    const html = plain(buildTicketHtml(remisee));
    expect(html).toContain('<span>2 × 10 000 FCFA</span><span class="num">20 000 FCFA</span>');
    expect(html).toContain('<span>Remise 10 %</span><span class="num">−2 000 FCFA</span>');
    expect(html).toContain('<span>1 × 2 000 FCFA</span><span class="num">2 000 FCFA</span>');
    expect(html).toContain('<span>Sous-total</span><span class="num">22 000 FCFA</span>');
    expect(html).toContain('<span>Remises</span><span class="num">−2 000 FCFA</span>');
    expect(html).toContain('<span>Remise sur le total</span><span class="num">−500 FCFA</span>');
    expect(html).toContain('<strong>Total</strong><strong class="num">19 500 FCFA</strong>');
    // Le détail remplace la ligne « Remise » unique d'avant.
    expect(html).not.toContain('<span>Remise</span>');
  });

  it('payée en partie : la référence du paiement, déjà payé et reste dû', () => {
    const html = plain(buildTicketHtml(remisee));
    expect(html).toContain('· réf. WV-778</span><span class="num">10 000 FCFA</span>');
    expect(html).toContain('<span>Déjà payé</span><span class="num">10 000 FCFA</span>');
    expect(html).toContain('<strong>Reste dû</strong><strong class="num">9 500 FCFA</strong>');
  });

  it('annulée : bandeau en tête, plus de reste dû', () => {
    const html = plain(buildTicketHtml({ ...remisee, annulee: true }));
    expect(html).toContain('<p class="annulee">FACTURE ANNULÉE – NE PAS PAYER</p>');
    expect(html.indexOf('FACTURE ANNULÉE')).toBeLessThan(html.indexOf('Sous-total'));
    expect(html).not.toContain('Reste dû');
  });

  it('sans détail connu (ancien appel), la remise reste sur une ligne', () => {
    const html = plain(buildTicketHtml({ ...base, sousTotal: 5000, remise: 500, total: 4500 }));
    expect(html).toContain('<span>Remise</span><span class="num">−500 FCFA</span>');
    expect(html).not.toContain('Reste dû');
  });

  it('loadTicketData : remise de ligne reconstituée, remise sur le total, référence, payé, reste, annulée', async () => {
    mocked(companySettingsService.get).mockResolvedValue({ nom: 'Boutique Awa' });
    mocked(factureService.getById).mockResolvedValue({
      numero_facture: 'FAC-2',
      date_facture: '2026-11-09T10:30:00',
      client_nom: 'Koffi',
      statut: 'partiellement_payee',
      total: '19500.00',
      sous_total: '20000.00',
      remise_globale: '500.00',
      montant_paye: '10000.00',
      remaining_due: '9500.00',
      lignes: [
        { produit_nom: 'Écran', quantite: '2', prix_unitaire: '10000.00', remise_pct: '10.00', total_ligne: '18000.00' },
        { produit_nom: 'Câble HDMI', quantite: '1', prix_unitaire: '2000.00', remise_pct: '0.00', total_ligne: '2000.00' },
      ],
      paiements: [{ methode_paiement: 'wave', montant: '10000.00', reference: ' WV-778 ' }],
    });
    const data = await loadTicketData(2);
    expect(data.lignes[0]).toMatchObject({ total: 18000, remise: 2000, remisePct: 10 });
    expect(data.lignes[1]).toMatchObject({ total: 2000, remise: 0 });
    expect(data.lignes[1].remisePct).toBeUndefined();
    expect(data).toMatchObject({
      sousTotal: 22000,
      remise: 2500,
      remisesLignes: 2000,
      remiseGlobale: 500,
      total: 19500,
      paye: 10000,
      resteDu: 9500,
      annulee: false,
    });
    expect(data.paiements).toEqual([{ methode: 'wave', montant: 10000, reference: 'WV-778' }]);

    mocked(factureService.getById).mockResolvedValue({
      numero_facture: 'FAC-3',
      date_facture: '2026-11-09T10:30:00',
      statut: 'annulee',
      total: '9000.00',
      sous_total: '9000.00',
      remaining_due: '0.00',
      lignes: [{ produit_nom: 'Clé USB', quantite: '1', prix_unitaire: '9000.00', total_ligne: '9000.00' }],
      paiements: [],
    });
    expect((await loadTicketData(3)).annulee).toBe(true);
  });
});

describe('ticket — la devise des paramètres (lot 4)', () => {
  it('chaque montant porte la devise des paramètres, plus « FCFA » d’office', () => {
    const html = plain(buildTicketHtml({ ...base, devise: 'F CFA' }));
    expect(html).toContain('<span>2 × 2 500 F CFA</span><span class="num">5 000 F CFA</span>');
    expect(html).toContain('<strong>Total</strong><strong class="num">5 000 F CFA</strong>');
    expect(html).toContain('<span>Espèces reçues</span><span class="num">10 000 F CFA</span>');
    expect(html).toContain('<strong>Monnaie rendue</strong><strong class="num">5 000 F CFA</strong>');
    expect(html).not.toContain('FCFA');
  });

  it('sans devise, ou « XOF », le ticket écrit « FCFA » (brief §4)', () => {
    expect(plain(buildTicketHtml(base))).toContain('<strong>Total</strong><strong class="num">5 000 FCFA</strong>');
    expect(plain(buildTicketHtml({ ...base, devise: 'XOF' }))).not.toContain('XOF');
  });

  it('loadTicketData reprend la devise des paramètres de l’entreprise', async () => {
    mocked(companySettingsService.get).mockResolvedValue({ nom: 'Boutique Awa', devise: 'F CFA' });
    mocked(factureService.getById).mockResolvedValue({
      numero_facture: 'FAC-4',
      date_facture: '2026-11-09T10:30:00',
      total: '2500.00',
      sous_total: '2500.00',
      lignes: [{ produit_nom: 'Câble', quantite: '1', prix_unitaire: '2500.00', total_ligne: '2500.00' }],
      paiements: [{ methode_paiement: 'espece', montant: '2500.00' }],
    });
    const data = await loadTicketData(4);
    expect(data.devise).toBe('F CFA');
    expect(plain(buildTicketHtml(data))).toContain('<strong>Total</strong><strong class="num">2 500 F CFA</strong>');
  });
});
