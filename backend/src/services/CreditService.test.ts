import { describe, it, expect, vi } from 'vitest';
import { CreditService } from './CreditService';

const service = new CreditService();

/**
 * Build a fake pg client whose first query returns the tiers row and second
 * returns the encours (lot 02-C : factures dues, bons livrés non facturés,
 * bons à livrer). Mirrors assertWithinCreditLimit's query order.
 */
function fakeClient(tiersRow: any | null, encours: number, bons: { livre?: number; aLivrer?: number } = {}) {
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: tiersRow ? [tiersRow] : [] })
    .mockResolvedValueOnce({
      rows: [{ factures_dues: String(encours), livre_non_facture: String(bons.livre ?? 0), a_livrer: String(bons.aLivrer ?? 0) }],
    });
  return { query } as any;
}

const client = (over: Record<string, unknown>) => ({
  code: 'CLI-1',
  raison_sociale: 'Acme',
  prenom: null,
  credit_max: '1000',
  credit_bloque: false,
  credit_bloque_motif: null,
  ...over,
});

describe('CreditService.assertWithinCreditLimit (lot 06-A)', () => {
  it('throws 404 when tiers not found', async () => {
    const db = fakeClient(null, 0);
    await expect(service.assertWithinCreditLimit(db, 1, 100)).rejects.toMatchObject({
      statusCode: 404,
      code: 'TIERS_NOT_FOUND',
    });
  });

  it('refuse le client comptoir, quel que soit son plafond', async () => {
    const db = fakeClient(client({ code: 'PASS', raison_sociale: 'Client comptoir', credit_max: null }), 0);
    await expect(service.assertWithinCreditLimit(db, 1, 5000)).rejects.toMatchObject({
      statusCode: 422,
      code: 'CLIENT_COMPTOIR_SANS_CREDIT',
      message: 'Le client comptoir n’achète pas à crédit : choisissez ou créez le client.',
    });
  });

  it('refuse un client bloqué même sans limite, avec le motif', async () => {
    const db = fakeClient(client({ credit_max: null, credit_bloque: true, credit_bloque_motif: 'Chèque rejeté' }), 0);
    await expect(service.assertWithinCreditLimit(db, 1, 100)).rejects.toMatchObject({
      statusCode: 422,
      code: 'CREDIT_BLOQUE',
      message: 'Le crédit de Acme est bloqué : Chèque rejeté. Le gérant peut le débloquer sur sa fiche.',
    });
  });

  it('refuse un plafond de 0 : pas de crédit accordé', async () => {
    const db = fakeClient(client({ credit_max: '0.00' }), 0);
    await expect(service.assertWithinCreditLimit(db, 1, 100)).rejects.toMatchObject({
      statusCode: 422,
      code: 'CREDIT_NON_ACCORDE',
      message: 'Pas de crédit accordé à Acme ; le gérant peut en ouvrir un.',
    });
  });

  it('accepte sans limite (NULL) sans lire l’encours', async () => {
    const db = fakeClient(client({ credit_max: null }), 999_999_999);
    await expect(service.assertWithinCreditLimit(db, 1, 500_000)).resolves.toBeUndefined();
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('ne contrôle rien quand rien n’est avancé à crédit', async () => {
    const db = fakeClient(client({ code: 'PASS', credit_max: '0' }), 0);
    await expect(service.assertWithinCreditLimit(db, 1, 0)).resolves.toBeUndefined();
  });

  it('allows when outstanding + amount stays within limit', async () => {
    const db = fakeClient(client({}), 400);
    await expect(service.assertWithinCreditLimit(db, 1, 600)).resolves.toBeUndefined();
  });

  it('rejects with 422 when outstanding + amount exceeds limit', async () => {
    const db = fakeClient(client({}), 400);
    await expect(service.assertWithinCreditLimit(db, 1, 601)).rejects.toMatchObject({
      statusCode: 422,
      code: 'CREDIT_LIMIT_EXCEEDED',
    });
  });

  it('rejects when a single amount alone exceeds the limit', async () => {
    const db = fakeClient(client({}), 0);
    await expect(service.assertWithinCreditLimit(db, 1, 1500)).rejects.toMatchObject({
      code: 'CREDIT_LIMIT_EXCEEDED',
    });
  });

  it('compte les bons non facturés dans l’encours (lot 02-C) et dit le détail en francs', async () => {
    const db = fakeClient(client({ credit_max: '1500000.00', raison_sociale: 'KONE', prenom: 'Aboubacar' }), 352220, {
      livre: 1395000,
    });
    const err: any = await service
      .assertWithinCreditLimit(db, 1, 697500, { document: 'ce bon' })
      .catch((e) => e);
    expect(err).toMatchObject({
      statusCode: 422,
      code: 'CREDIT_LIMIT_EXCEEDED',
      details: {
        plafond: 1500000,
        encours: 1747220,
        factures_dues: 352220,
        livre_non_facture: 1395000,
        a_livrer: 0,
        apres: 2444720,
      },
    });
    expect(err.message).toBe(
      'Plafond de crédit dépassé pour KONE Aboubacar : encours 1 747 220 FCFA, dont 1 395 000 FCFA livrés non facturés ; ' +
        'avec ce bon, 2 444 720 FCFA pour un plafond de 1 500 000 FCFA.'
    );
  });

  it('nomme les bons à livrer à part, et se tait sur les bons quand il n’y en a pas', async () => {
    const avecBons = fakeClient(client({}), 100, { livre: 300, aLivrer: 200 });
    await expect(service.assertWithinCreditLimit(avecBons, 1, 401, { document: 'cette facture' })).rejects.toThrow(
      /encours 600\sFCFA, dont 300\sFCFA livrés non facturés et 200\sFCFA à livrer ; avec cette facture, 1\s001\sFCFA pour un plafond de 1\s000\sFCFA\.$/
    );
    const sansBons = fakeClient(client({}), 400);
    await expect(service.assertWithinCreditLimit(sansBons, 1, 601)).rejects.toThrow(
      /: encours 400\sFCFA ; avec ce document, 1\s001\sFCFA pour un plafond de 1\s000\sFCFA\.$/
    );
  });

  it('ne compte pas deux fois le bon qu’on livre : il est exclu de l’encours', async () => {
    const db = fakeClient(client({}), 400, { aLivrer: 0 });
    await expect(service.assertWithinCreditLimit(db, 7, 600, { exclureBlId: 42 })).resolves.toBeUndefined();
    expect(db.query.mock.calls[1][1]).toEqual([7, 42]);
  });
});
