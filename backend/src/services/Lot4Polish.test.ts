import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import bcrypt from 'bcrypt';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture, SupportedTestRole } from '../test/roleFixtures';
import { libelleModePaiement, NotificationService } from './NotificationService';
import { CreditNoteController } from '../controllers/CreditNoteController';
import {
  applyAcompteClientSchema,
  applyAcompteSchema,
  CLE_IDEMPOTENCE_MAX,
  createMouvementDiversSchema,
  createPaiementSchema,
  recordAcompteClientSchema,
  recordAcompteSchema,
  refundAcompteClientSchema,
  refundAcompteSchema,
  venteComptoirSchema,
} from '../validation/schemas';
import { PAYMENT_METHODS } from '../utils/paymentMethods';

/**
 * Lot 4 — finitions transverses :
 * - la réponse de `POST /auth/login` porte la connexion d'avant celle-ci
 *   (`dernier_login`), lue avant sa mise à jour : le profil n'affiche plus
 *   « Première connexion » juste après la connexion ;
 * - la notification « Paiement reçu » nomme le mode en mots (« espèces »),
 *   jamais le code de la base (« espece ») ;
 * - « Montant total » et le montant du mois des devis et des bons de livraison
 *   ne comptent plus les devis annulés ou refusés ni les bons annulés ;
 * - le coût d'achat figé d'une ligne (`prix_achat_unitaire`) ne sort plus de
 *   `GET /devis/:id` ni de `GET /avoirs/:id` hors gérant et admin ;
 * - une clé de saisie d'encaissement fait 74 caractères au plus : la vente
 *   comptoir la décline en `clé:N:mvt` dans des colonnes `varchar(80)`, et une
 *   clé plus longue répondait 500.
 */

// Coût témoin à six chiffres : aucun identifiant ni aucune référence (en
// lettres) ne peut le contenir.
const COUT_TEMOIN = 173317;
const PRIX_VENTE = 450000;
const ecritureDe = (n: number) => {
  const s = String(n);
  return new RegExp(`${s.slice(0, -3)}\\s?${s.slice(-3)}`);
};

/** Clés portant une valeur, à toute profondeur. */
function clesProfondes(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) {
    for (const x of v) clesProfondes(x, out);
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (x !== null && x !== undefined) out.add(k);
      clesProfondes(x, out);
    }
  }
  return out;
}

function expectSansCout(body: unknown, contexte: string): void {
  expect(clesProfondes(body).has('prix_achat_unitaire'), `${contexte} : clé prix_achat_unitaire`).toBe(false);
  expect(JSON.stringify(body), `${contexte} : coût témoin`).not.toMatch(ecritureDe(COUT_TEMOIN));
}

/** Faux client SSE (comme NotificationService.test.ts) : trames reçues, puis fermeture. */
function clientSse(role: string) {
  const frames: string[] = [];
  let fermer: (() => void) | undefined;
  const req = {
    on: (event: string, handler: () => void) => {
      if (event === 'close') fermer = handler;
    },
  } as any;
  const res = {
    writeHead: () => res,
    write: (chunk: string) => {
      frames.push(chunk);
      return true;
    },
  } as any;
  NotificationService.addClient(req, res, { id: 1, role });
  return {
    /** Messages des notifications reçues (hors trame `connected` et heartbeats). */
    messages: () =>
      frames
        .filter((f) => f.startsWith('event: notification'))
        .map((f) => JSON.parse(f.split('\ndata: ')[1]).message as string),
    fermer: () => fermer?.(),
  };
}

/** Réponse Express factice, pour appeler un contrôleur sans passer par sa route. */
function reponseFactice() {
  const sortie: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = {
    status(code: number) {
      sortie.status = code;
      return res;
    },
    json(body: unknown) {
      // Comme sur le réseau : dates en chaînes, clés `undefined` retirées.
      sortie.body = JSON.parse(JSON.stringify(body));
      return res;
    },
  };
  return { res, sortie };
}

describe('Lot 4 : finitions transverses', () => {
  const suffixe = Math.random().toString(36).replace(/[^a-z]/g, '').padEnd(6, 'x').slice(0, 6);
  const tokens = new Map<SupportedTestRole, string>();
  const as = (role: SupportedTestRole) => ({ Authorization: `Bearer ${tokens.get(role)}` });
  let fixtures: RoleFixture[] = [];
  let adminToken: string;
  const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });

  let clientId: number;
  const devisIds: number[] = [];
  const blIds: number[] = [];
  const avoirIds: number[] = [];
  const factureIds: number[] = [];
  const utilisateurIds: number[] = [];

  beforeAll(async () => {
    fixtures = await createRoleFixtures();
    for (const f of fixtures.filter((x) => x.role === 'manager' || x.role === 'magasin_staff')) {
      const login = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      expect(login.status, `connexion ${f.role}`).toBe(200);
      tokens.set(f.role, login.body.data.token);
    }
    const admin = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    expect(admin.status, 'connexion admin').toBe(200);
    adminToken = admin.body.data.token;
    clientId = await TestDB.createTestClient({ nom: `Client lot quatre ${suffixe}`, credit_max: null });
  });

  afterAll(async () => {
    try {
      if (factureIds.length) await TestDB.deleteInvoicesByIds(factureIds).catch(() => undefined);
      const docs: Array<[string, number[]]> = [['devis', devisIds], ['bl', blIds], ['avoir', avoirIds]];
      for (const [type, ids] of docs) {
        if (ids.length) {
          await pool.query('DELETE FROM document_lignes WHERE document_type = $1 AND document_id = ANY($2::int[])', [type, ids]);
        }
      }
      if (devisIds.length) await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
      if (blIds.length) await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [blIds]);
      if (avoirIds.length) await pool.query('DELETE FROM factures_avoir WHERE id = ANY($1::int[])', [avoirIds]);
      if (utilisateurIds.length) {
        await pool.query('DELETE FROM user_sessions WHERE utilisateur_id = ANY($1::int[])', [utilisateurIds]);
        await pool.query('DELETE FROM utilisateurs WHERE id = ANY($1::int[])', [utilisateurIds]);
      }
      await removeRoleFixtures(fixtures);
    } finally {
      await pool.end();
    }
  });

  // ------------------------------------------------------------------
  // « Dernière connexion »
  // ------------------------------------------------------------------
  describe('POST /auth/login : la connexion précédente', () => {
    const motDePasse = 'LotQuatre2026';
    let username: string;
    let userId: number;

    beforeAll(async () => {
      username = `lot4-profil-${suffixe}`;
      const hash = await bcrypt.hash(motDePasse, 12);
      const { rows } = await pool.query(
        `INSERT INTO utilisateurs (username, email, password_hash, nom_complet, role_id, actif, must_change_password)
         SELECT $1, $2, $3, 'Profil lot quatre', r.id, true, false FROM roles r WHERE r.nom = 'viewer'
         RETURNING id`,
        [username, `${username}@test.local`, hash]
      );
      userId = rows[0].id;
      utilisateurIds.push(userId);
    });

    const dernierLoginEnBase = async (): Promise<Date | null> =>
      (await pool.query('SELECT dernier_login FROM utilisateurs WHERE id = $1', [userId])).rows[0].dernier_login;

    it('première connexion : la réponse dit null, la base retient la connexion', async () => {
      expect(await dernierLoginEnBase()).toBeNull();
      const login = await request(app).post('/api/auth/login').send({ username, password: motDePasse });
      expect(login.status, JSON.stringify(login.body)).toBe(200);
      expect(login.body.data.user).toHaveProperty('dernier_login', null);
      expect(await dernierLoginEnBase()).not.toBeNull();
    });

    it('connexion suivante : la réponse porte la connexion d’avant, pas celle-ci', async () => {
      await pool.query(`UPDATE utilisateurs SET dernier_login = TIMESTAMP '2026-11-30 08:15:00' WHERE id = $1`, [userId]);
      const avant = await dernierLoginEnBase();
      expect(avant).toBeInstanceOf(Date);

      const login = await request(app).post('/api/auth/login').send({ username, password: motDePasse });
      expect(login.status, JSON.stringify(login.body)).toBe(200);
      // Même lecture que le contrôleur (pg, `timestamp without time zone`), même sérialisation.
      expect(login.body.data.user.dernier_login).toBe(avant!.toISOString());

      const apres = await dernierLoginEnBase();
      expect(apres!.getTime()).toBeGreaterThan(avant!.getTime());
    });
  });

  // ------------------------------------------------------------------
  // Notification « Paiement reçu »
  // ------------------------------------------------------------------
  describe('Notification « Paiement reçu » : le mode en mots', () => {
    const attendus: Record<string, string> = {
      espece: 'espèces',
      virement: 'virement',
      wave: 'Wave',
      orange_money: 'Orange Money',
      mtn_money: 'MTN Money',
      moov_money: 'Moov Money',
      mobile_money: 'Mobile Money',
      cheque: 'chèque',
      carte: 'carte',
    };

    it('chaque mode de la base a son libellé', () => {
      expect(Object.keys(attendus).sort()).toEqual([...PAYMENT_METHODS].sort());
      for (const [code, libelle] of Object.entries(attendus)) {
        expect(libelleModePaiement(code), code).toBe(libelle);
      }
    });

    it('le message nomme le mode, jamais le code', () => {
      const admin = clientSse('admin');
      try {
        for (const code of Object.keys(attendus)) {
          NotificationService.paymentReceived({ facture_numero: 'FAC-2026-00042', montant: 50000, methode: code });
        }
        const messages = admin.messages();
        expect(messages).toHaveLength(Object.keys(attendus).length);
        Object.entries(attendus).forEach(([code, libelle], i) => {
          expect(messages[i], code).toMatch(/^FAC-2026-00042 — 50\s000 FCFA \(/);
          expect(messages[i], code).toContain(`(${libelle})`);
        });
        expect(messages[0]).not.toContain('(espece)');
      } finally {
        admin.fermer();
      }
    });

    it('un code inconnu ne s’affiche pas tel quel', () => {
      expect(libelleModePaiement('avoir_special')).toBe('autre mode de paiement');
      expect(libelleModePaiement(undefined)).toBe('autre mode de paiement');
      expect(libelleModePaiement('__proto__')).toBe('autre mode de paiement');
      const admin = clientSse('admin');
      try {
        NotificationService.paymentReceived({ facture_numero: 'FAC-2026-00043', montant: 1000, methode: 'code_brut' });
        expect(admin.messages()[0]).toContain('(autre mode de paiement)');
        expect(admin.messages()[0]).not.toContain('code_brut');
      } finally {
        admin.fermer();
      }
    });
  });

  // ------------------------------------------------------------------
  // Totaux des listes de devis et de bons de livraison
  // ------------------------------------------------------------------
  describe('Montant total : sans les pièces annulées ou refusées', () => {
    const statsDe = async (chemin: string) => {
      const res = await request(app).get(chemin).set(as('manager'));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data as { total: { count: number; montant: number }; mois: { count: number; montant: number } };
    };

    async function devis(statut: string, total: number): Promise<number> {
      const { rows } = await pool.query(
        `INSERT INTO devis (numero_devis, tiers_id, date_devis, statut, sous_total, total)
         VALUES ($1, $2, CURRENT_DATE, $3, $4, $4) RETURNING id`,
        [`DEV-L4-${suffixe}-${devisIds.length}`.toUpperCase(), clientId, statut, total]
      );
      devisIds.push(rows[0].id);
      return rows[0].id;
    }

    async function bon(statut: string, total: number): Promise<number> {
      const { rows } = await pool.query(
        `INSERT INTO bons_livraison (numero_bl, tiers_id, date_bl, statut, sous_total, total)
         VALUES ($1, $2, CURRENT_DATE, $3, $4, $4) RETURNING id`,
        [`BL-L4-${suffixe}-${blIds.length}`.toUpperCase(), clientId, statut, total]
      );
      blIds.push(rows[0].id);
      return rows[0].id;
    }

    it('devis : ni annulé ni refusé dans les montants, tous dans les décomptes', async () => {
      const avant = await statsDe('/api/devis/stats');
      await devis('brouillon', 111000);
      await devis('accepte', 222000);
      await devis('annule', 400000);
      await devis('refuse', 800000);
      const apres = await statsDe('/api/devis/stats');

      expect(apres.total.count - avant.total.count).toBe(4);
      expect(apres.total.montant - avant.total.montant).toBe(333000);
      expect(apres.mois.count - avant.mois.count).toBe(4);
      expect(apres.mois.montant - avant.mois.montant).toBe(333000);
    });

    it('bons de livraison : un bon annulé ne compte pas dans les montants', async () => {
      const avant = await statsDe('/api/bons-livraison/stats');
      await bon('brouillon', 50000);
      await bon('livre', 70000);
      await bon('annule', 900000);
      const apres = await statsDe('/api/bons-livraison/stats');

      expect(apres.total.count - avant.total.count).toBe(3);
      expect(apres.total.montant - avant.total.montant).toBe(120000);
      expect(apres.mois.count - avant.mois.count).toBe(3);
      expect(apres.mois.montant - avant.mois.montant).toBe(120000);
    });
  });

  // ------------------------------------------------------------------
  // Coût d'achat des lignes de devis et d'avoir
  // ------------------------------------------------------------------
  describe('prix_achat_unitaire : au gérant et à l’admin seulement', () => {
    let devisId: number;
    let avoirId: number;

    beforeAll(async () => {
      const produitId = await TestDB.createTestProduct({ reference: `L4-COUT-${suffixe}`, prix_vente: PRIX_VENTE, stock: 0 });

      const { rows: [d] } = await pool.query(
        `INSERT INTO devis (numero_devis, tiers_id, date_devis, statut, sous_total, total)
         VALUES ($1, $2, CURRENT_DATE, 'brouillon', $3, $3) RETURNING id`,
        [`DEV-L4C-${suffixe}`.toUpperCase(), clientId, PRIX_VENTE]
      );
      devisId = d.id;
      devisIds.push(devisId);

      const { rows: [a] } = await pool.query(
        `INSERT INTO factures_avoir (numero_avoir, tiers_id, date_avoir, statut, avoir_type, sous_total, total)
         VALUES ($1, $2, CURRENT_DATE, 'brouillon', 'remise_commerciale', $3, $3) RETURNING id`,
        [`AV-L4C-${suffixe}`.toUpperCase(), clientId, PRIX_VENTE]
      );
      avoirId = a.id;
      avoirIds.push(avoirId);

      // Le coût témoin est posé à la main : ni le devis ni l'avoir ne l'écrivent
      // aujourd'hui, mais la colonne existe et `dl.*` la rend.
      for (const [type, id] of [['devis', devisId], ['avoir', avoirId]] as const) {
        await pool.query(
          `INSERT INTO document_lignes
             (document_type, document_id, produit_id, description, quantite, prix_unitaire, total_ligne, prix_achat_unitaire)
           VALUES ($1, $2, $3, 'Écran témoin', 1, $4, $4, $5)`,
          [type, id, produitId, PRIX_VENTE, COUT_TEMOIN]
        );
      }
    });

    it('GET /devis/:id : le vendeur lit le devis sans le coût', async () => {
      const res = await request(app).get(`/api/devis/${devisId}`).set(as('magasin_staff'));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.lignes).toHaveLength(1);
      expect(Number(res.body.data.lignes[0].prix_unitaire)).toBe(PRIX_VENTE);
      expectSansCout(res.body, 'devis, vendeur');
    });

    it('GET /devis/:id : le gérant garde le coût', async () => {
      const res = await request(app).get(`/api/devis/${devisId}`).set(as('manager'));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(Number(res.body.data.lignes[0].prix_achat_unitaire)).toBe(COUT_TEMOIN);
    });

    it('GET /avoirs/:id : le gérant garde le coût (route réelle)', async () => {
      const res = await request(app).get(`/api/avoirs/${avoirId}`).set(as('manager'));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(Number(res.body.data.lignes[0].prix_achat_unitaire)).toBe(COUT_TEMOIN);
    });

    it('avoir : le contrôleur masque le coût à tout autre rôle, même si la route s’ouvrait', async () => {
      // La route n'est ouverte qu'au gérant et à l'admin (lot 24-A1) : un 403
      // ne prouverait rien. Le contrôleur est donc appelé directement.
      for (const role of ['magasin_staff', 'caissier', 'viewer', 'depot_staff', undefined]) {
        const { res, sortie } = reponseFactice();
        await CreditNoteController.getById({ params: { id: String(avoirId) }, user: role ? { id: 1, role } : undefined } as any, res);
        expect(sortie.status, `${role}`).toBe(200);
        expect(sortie.body.data.lignes, `${role}`).toHaveLength(1);
        expectSansCout(sortie.body, `avoir, ${role ?? 'sans rôle'}`);
      }
      for (const role of ['admin', 'manager']) {
        const { res, sortie } = reponseFactice();
        await CreditNoteController.getById({ params: { id: String(avoirId) }, user: { id: 1, role } } as any, res);
        expect(Number(sortie.body.data.lignes[0].prix_achat_unitaire), role).toBe(COUT_TEMOIN);
      }
    });
  });

  // ------------------------------------------------------------------
  // Longueur des clés de saisie
  // ------------------------------------------------------------------
  describe('idempotency_key : 74 caractères au plus', () => {
    const cle = (n: number) => `l4-${suffixe}-`.padEnd(n, 'x');

    it('chaque schéma d’encaissement accepte 74 caractères et refuse 75, avec un message clair', () => {
      const schemas: Array<[string, { safeParse: (v: unknown) => any }, Record<string, unknown>]> = [
        ['paiement', createPaiementSchema, { facture_id: 1, montant: 1000, methode_paiement: 'espece' }],
        ['vente comptoir', venteComptoirSchema, {
          lignes: [{ produit_id: 1, quantite: 1, prix_unitaire: 1000 }],
          paiements: [{ methode_paiement: 'espece' }],
        }],
        ['application d’acompte', applyAcompteSchema, { facture_id: 1, montant: 1000 }],
        ['application d’acompte client', applyAcompteClientSchema, { facture_id: 1, montant: 1000 }],
        ['remboursement d’acompte', refundAcompteSchema, { montant: 1000, methode_paiement: 'espece' }],
        ['remboursement d’acompte client', refundAcompteClientSchema, { montant: 1000, methode_paiement: 'espece' }],
        ['acompte', recordAcompteSchema, { montant: 1000, methode_paiement: 'espece' }],
        ['acompte client', recordAcompteClientSchema, { montant: 1000, methode_paiement: 'espece' }],
        ['mouvement de caisse', createMouvementDiversSchema, {
          type: 'encaissement', categorie: 'apport', montant: 1000, methode_paiement: 'espece', libelle: 'Apport du matin',
        }],
      ];
      expect(CLE_IDEMPOTENCE_MAX).toBe(74);
      for (const [nom, schema, base] of schemas) {
        expect(schema.safeParse({ ...base, idempotency_key: cle(74) }).success, `${nom} : 74`).toBe(true);
        const refus = schema.safeParse({ ...base, idempotency_key: cle(75) });
        expect(refus.success, `${nom} : 75`).toBe(false);
        expect(refus.error.issues[0].path, nom).toEqual(['idempotency_key']);
        expect(refus.error.issues[0].message, nom).toBe('Clé de saisie trop longue : 74 caractères au plus.');
      }
    });

    it('une clé de 80 caractères : 400 en français, plus de 500 (paiement, vente comptoir)', async () => {
      const paiement = await request(app)
        .post('/api/paiements')
        .set(asAdmin())
        .send({ facture_id: 999999, montant: 1000, methode_paiement: 'espece', idempotency_key: cle(80) });
      expect(paiement.status, JSON.stringify(paiement.body)).toBe(400);
      expect(paiement.body.details).toContainEqual({
        field: 'idempotency_key',
        message: 'Clé de saisie trop longue : 74 caractères au plus.',
      });

      const vente = await request(app)
        .post('/api/factures/comptoir')
        .set(asAdmin())
        .send({
          lignes: [{ produit_id: 1, quantite: 1, prix_unitaire: 1000 }],
          paiements: [{ methode_paiement: 'espece' }],
          idempotency_key: cle(80),
        });
      expect(vente.status, JSON.stringify(vente.body)).toBe(400);
      expect(vente.body.details.map((d: { field: string }) => d.field)).toContain('idempotency_key');
    });

    it('vente comptoir en espèces avec une clé de 74 caractères : 201, `clé:1:mvt` tient dans varchar(80)', async () => {
      const { rows: [emplacement] } = await pool.query(
        `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
        [`L4-${suffixe}`.toUpperCase(), `Boutique lot quatre ${suffixe}`]
      );
      const { rows: [magasin] } = await pool.query('SELECT id FROM magasins WHERE location_id = $1', [emplacement.id]);
      const ouverture = await request(app).post('/api/caisse/ouvrir').set(asAdmin()).send({ magasin_id: magasin.id, fond_initial: 0 });
      expect(ouverture.status, JSON.stringify(ouverture.body)).toBe(201);

      const produitId = await TestDB.createTestProduct({ reference: `L4-VC-${suffixe}`, prix_vente: 2000, stock: 0 });
      await pool.query(
        'INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp) VALUES ($1, $2, 10, 800)',
        [produitId, emplacement.id]
      );

      const cle74 = cle(74);
      const vente = await request(app)
        .post('/api/factures/comptoir')
        .set(asAdmin())
        .send({
          tiers_id: clientId,
          location_id: emplacement.id,
          lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 2000 }],
          paiements: [{ methode_paiement: 'espece' }],
          idempotency_key: cle74,
        });
      expect(vente.status, JSON.stringify(vente.body)).toBe(201);
      factureIds.push(vente.body.data.facture_id);

      const { rows: paiements } = await pool.query(
        'SELECT idempotency_key FROM paiements WHERE facture_id = $1 AND deleted_at IS NULL',
        [vente.body.data.facture_id]
      );
      expect(paiements.map((p) => p.idempotency_key)).toEqual([`${cle74}:1`]);
      const { rows: mouvements } = await pool.query(
        'SELECT idempotency_key FROM mouvements_caisse WHERE idempotency_key = $1',
        [`${cle74}:1:mvt`]
      );
      expect(mouvements).toHaveLength(1);
      expect(mouvements[0].idempotency_key).toHaveLength(80);
    });
  });
});
