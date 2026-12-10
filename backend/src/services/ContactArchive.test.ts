import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { spawnSync } from 'child_process';
import path from 'node:path';
import app from '../server';
import pool from '../db/connection';
import { FactureService } from './FactureService';
import { costedStockIn } from './StockCostingService';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';

const factureService = new FactureService();
const VERIFIER = path.join(__dirname, '../../scripts/verifier-base.mjs');
const MIGRATE = path.join(__dirname, '../../migrate.mjs');

/**
 * Lot 19-A — une dette ne disparaît pas avec son contact (fiche 19).
 *
 * Avant le lot : supprimer un client qui doit le faisait disparaître de
 * « Crédit clients » (Relances) alors que l'accueil comptait encore sa dette ;
 * le Client comptoir se supprimait, se renommait et recevait un plafond ; un
 * contact pouvait n'avoir aucun rôle ; une note CRM sur un contact inconnu
 * partait en 500.
 */
describe('Contacts : une dette ne disparaît pas avec son contact (lot 19-A)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let adminId: number;
  let locationId: number;
  let produitId: number;
  let passId: number;
  const factureIds: number[] = [];
  const tiersIds: number[] = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function contact(nom: string, roles: { client?: boolean; fournisseur?: boolean } = { client: true }) {
    const id = await TestDB.createTestClient({ nom: `${nom} ${suffix}` });
    if (roles.client === false || roles.fournisseur) {
      await pool.query('UPDATE tiers SET est_client = $2, est_fournisseur = $3 WHERE id = $1', [
        id,
        roles.client !== false,
        Boolean(roles.fournisseur),
      ]);
    }
    tiersIds.push(id);
    return id;
  }

  async function facture(tiersId: number, prix: number) {
    const f = await factureService.create({
      tiers_id: tiersId,
      location_id: locationId,
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: prix }],
    });
    factureIds.push(f.id);
    return f;
  }

  const codeDe = async (id: number) =>
    (await pool.query('SELECT code FROM tiers WHERE id = $1', [id])).rows[0].code as string;

  const ligne = async (id: number) =>
    (
      await pool.query(
        `SELECT raison_sociale, telephone, deleted_at, archive_le, est_client, est_fournisseur,
                credit_max::float AS credit_max, credit_bloque
           FROM tiers WHERE id = $1`,
        [id]
      )
    ).rows[0];

  const journal = async (id: number, actions: string[]) =>
    (
      await pool.query(
        `SELECT action, user_id, document_numero, motif, source, old_values, new_values
           FROM audit_log WHERE table_name = 'tiers' AND record_id = $1 AND action = ANY($2::text[])
          ORDER BY id`,
        [id, actions]
      )
    ).rows;

  /** Les trois chiffres de la dette client : Relances, accueil, verifier-base.mjs. */
  async function dettes() {
    const relances = await request(app).get('/api/reports/receivables').set(auth());
    const accueil = await request(app).get('/api/reports/dashboard').set(auth());
    const verif = spawnSync(process.execPath, [VERIFIER, '--json'], { env: process.env, encoding: 'utf8' });
    expect(relances.status).toBe(200);
    expect(accueil.status).toBe(200);
    expect(verif.status, verif.stderr).toBe(0);
    return {
      relances: Number(relances.body.summary.montant_total),
      accueil: Number(accueil.body.data.creances.total),
      verifier: Number(JSON.parse(verif.stdout).dettes_clients),
    };
  }

  const relancesDe = async (nom: string) =>
    (await request(app).get('/api/reports/receivables').query({ search: `${nom} ${suffix}` }).set(auth())).body
      .data as Array<{ client_id: number; total_du: string | number }>;

  const idsListe = (res: request.Response) => (res.body.data as Array<{ id: number }>).map((t) => t.id);

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`T19A-${suffix}`.slice(0, 20), `Test 19-A ${suffix}`]
    );
    locationId = loc.id;
    produitId = await TestDB.createTestProduct({ reference: `TEST-REF-19A-${suffix}`, prix_vente: 7000, stock: 0 });
    await costedStockIn(pool, { produitId, locationId, quantite: 40, unitCost: 3000 });
    passId = (await pool.query(`SELECT id FROM tiers WHERE code = 'PASS'`)).rows[0].id;
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  afterAll(async () => {
    try {
      await pool.query('DELETE FROM paiements WHERE facture_id = ANY($1::int[])', [factureIds]);
      await TestDB.deleteInvoicesByIds(factureIds);
    } catch {
      // nettoyage au mieux : la base de test est rebâtie à chaque lancement
    }
  });

  it('D1 : un client qui doit ne se supprime pas ; archivé, il sort des listes et reste dans « Crédit clients »', async () => {
    const debiteur = await contact('Débiteur 19A');
    const code = await codeDe(debiteur);
    const f = await facture(debiteur, 7000);

    const suppression = await request(app).delete(`/api/tiers/${debiteur}`).set(auth());
    expect(suppression.status).toBe(409);
    expect(suppression.body.code).toBe('CONTACT_AVEC_PIECES');
    expect(suppression.body.error).toBe(
      `« Débiteur 19A ${suffix} Test » a des pièces (1 facture, 1 ligne de compte client, un solde client non nul) : il ne se supprime pas. ` +
        'Archivez-le : il sort des listes et des recherches, et reste dans « Crédit clients » tant qu’il doit.'
    );
    expect(suppression.body.pieces).toEqual(
      expect.arrayContaining([{ piece: 'factures', cote: 'client', nombre: 1 }])
    );
    expect((await ligne(debiteur)).deleted_at).toBeNull();

    const archive = await request(app).post(`/api/tiers/${debiteur}/archiver`).set(auth());
    expect(archive.status, JSON.stringify(archive.body)).toBe(200);
    expect(archive.body.data.archive_le).not.toBeNull();

    // Absent des listes et des recherches de contacts…
    const liste = await request(app).get('/api/tiers').query({ search: `Débiteur 19A ${suffix}` }).set(auth());
    expect(idsListe(liste)).not.toContain(debiteur);
    const recherche = await request(app).get('/api/tiers/search').query({ q: `Débiteur 19A ${suffix}` }).set(auth());
    expect(idsListe(recherche)).not.toContain(debiteur);
    const archives = await request(app)
      .get('/api/tiers')
      .query({ search: `Débiteur 19A ${suffix}`, archives: 'true' })
      .set(auth());
    expect(idsListe(archives)).toEqual([debiteur]);

    // … sa fiche s'ouvre, il reste aux Relances et paie comme avant.
    const fiche = await request(app).get(`/api/tiers/${debiteur}`).set(auth());
    expect(fiche.status).toBe(200);
    expect(fiche.body.data.archive_le).not.toBeNull();
    expect((await relancesDe('Débiteur 19A')).map((r) => [r.client_id, Number(r.total_du)])).toEqual([[debiteur, 7000]]);
    const paiement = await request(app)
      .post('/api/paiements')
      .set(auth())
      .send({ facture_id: f.id, montant: 2000, methode_paiement: 'virement' });
    expect(paiement.status, JSON.stringify(paiement.body)).toBe(201);
    expect((await relancesDe('Débiteur 19A')).map((r) => Number(r.total_du))).toEqual([5000]);

    // Refaire le geste ne change rien et n'écrit rien.
    expect((await request(app).post(`/api/tiers/${debiteur}/archiver`).set(auth())).status).toBe(200);

    const reactive = await request(app).post(`/api/tiers/${debiteur}/reactiver`).set(auth());
    expect(reactive.status).toBe(200);
    expect(reactive.body.data.archive_le).toBeNull();
    const deNouveau = await request(app).get('/api/tiers').query({ search: `Débiteur 19A ${suffix}` }).set(auth());
    expect(idsListe(deNouveau)).toEqual([debiteur]);

    const traces = await journal(debiteur, ['archiver', 'reactiver']);
    expect(traces.map((t) => [t.action, t.user_id, t.document_numero, t.source])).toEqual([
      ['archiver', adminId, code, 'api'],
      ['reactiver', adminId, code, 'api'],
    ]);
    expect(traces[0].old_values).toEqual({ archive_le: null });
    // La date de l'archivage, en date (et pas l'objet vide qu'écrivait redactSensitive).
    expect(traces[0].new_values.archive_le).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(traces[1].old_values).toEqual({ archive_le: traces[0].new_values.archive_le });
    expect(traces[1].new_values).toEqual({ archive_le: null });

    // Le filtre « Suppressions et archivages » du journal montre l'archivage et la réactivation.
    const filtre = await request(app).get('/api/admin/audit').query({ categorie: 'suppression', q: code }).set(auth());
    expect(filtre.status, JSON.stringify(filtre.body)).toBe(200);
    expect(filtre.body.data.map((l: any) => l.action)).toEqual(['reactiver', 'archiver']);
  });

  it('D1 : Relances, accueil et verifier-base.mjs comptent la même dette client', { timeout: 60_000 }, async () => {
    const avant = await dettes();

    // Archivé par l'écran.
    const archive = await contact('Archivé 19A');
    await facture(archive, 3000);
    expect((await request(app).post(`/api/tiers/${archive}/archiver`).set(auth())).status).toBe(200);
    // Supprimé avant le lot (la suppression passait sans contrôle).
    const supprime = await contact('Supprimé 19A');
    await facture(supprime, 4000);
    await pool.query('UPDATE tiers SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [supprime]);
    // Plus client avant le lot (le rôle se retirait sans contrôle).
    const exClient = await contact('Ex-client 19A');
    await facture(exClient, 5000);
    await pool.query('UPDATE tiers SET est_client = false, est_fournisseur = true WHERE id = $1', [exClient]);

    const apres = await dettes();
    expect(apres.relances - avant.relances).toBe(12000);
    expect(apres.accueil - avant.accueil).toBe(12000);
    expect(apres.verifier - avant.verifier).toBe(12000);
    expect((await relancesDe('Supprimé 19A')).map((r) => r.client_id)).toEqual([supprime]);
    expect((await relancesDe('Ex-client 19A')).map((r) => r.client_id)).toEqual([exClient]);
  });

  it('D1 : un client qui a des pièces client garde son rôle ; un contact sans pièce se supprime', async () => {
    const debiteur = await contact('Rôle 19A');
    await facture(debiteur, 2000);
    const retrait = await request(app)
      .put(`/api/tiers/${debiteur}`)
      .set(auth())
      .send({ est_client: false, est_fournisseur: true });
    expect(retrait.status).toBe(409);
    expect(retrait.body.code).toBe('CLIENT_AVEC_PIECES');
    expect(retrait.body.error).toBe(
      `« Rôle 19A ${suffix} Test » a des pièces client (1 facture, 1 ligne de compte client, un solde client non nul) : il reste client. ` +
        'Archivez-le s’il ne doit plus apparaître dans les listes.'
    );
    expect(await ligne(debiteur)).toMatchObject({ est_client: true, est_fournisseur: false });

    const vierge = await contact('Vierge 19A');
    const devientFournisseur = await request(app)
      .put(`/api/tiers/${vierge}`)
      .set(auth())
      .send({ est_client: false, est_fournisseur: true });
    expect(devientFournisseur.status, JSON.stringify(devientFournisseur.body)).toBe(200);
    expect(await ligne(vierge)).toMatchObject({ est_client: false, est_fournisseur: true });

    // D14 : un contact a au moins un rôle.
    const sansRole = await contact('Sans rôle 19A');
    const vide = await request(app).put(`/api/tiers/${sansRole}`).set(auth()).send({ est_client: false });
    expect(vide.status).toBe(422);
    expect(vide.body.error).toBe('Cochez au moins un rôle : client ou fournisseur.');
    expect(await ligne(sansRole)).toMatchObject({ est_client: true });

    const suppression = await request(app).delete(`/api/tiers/${sansRole}`).set(auth());
    expect(suppression.status, JSON.stringify(suppression.body)).toBe(200);
    expect((await ligne(sansRole)).deleted_at).not.toBeNull();
  });

  it('D2 : le Client comptoir ne se supprime, ne s’archive ni ne se renomme, et n’a pas de crédit', async () => {
    const avant = await ligne(passId);
    try {
      const refus = async (res: request.Response, suite: string) => {
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.code).toBe('CLIENT_COMPTOIR_PROTEGE');
        expect(res.body.error).toBe(`Le Client comptoir sert aux ventes de passage : ${suite}`);
      };
      const put = (body: Record<string, unknown>) => request(app).put(`/api/tiers/${passId}`).set(auth()).send(body);

      await refus(await request(app).delete(`/api/tiers/${passId}`).set(auth()), 'il ne se supprime pas et ne s’archive pas.');
      await refus(await request(app).post(`/api/tiers/${passId}/archiver`).set(auth()), 'il ne se supprime pas et ne s’archive pas.');
      await refus(await put({ raison_sociale: 'Jean Kouassi' }), 'il garde son nom. Pour nommer un client, créez un contact.');
      await refus(await put({ prenom: 'Jean' }), 'il garde son nom. Pour nommer un client, créez un contact.');
      await refus(await put({ est_client: false }), 'il reste client, et seulement client.');
      await refus(await put({ est_fournisseur: true }), 'il reste client, et seulement client.');
      await refus(await put({ credit_max: 500000 }), 'il paie toujours comptant, sans plafond de crédit.');
      await refus(await put({ credit_max: null }), 'il paie toujours comptant, sans plafond de crédit.');
      await refus(
        await put({ credit_bloque: true, credit_bloque_motif: 'Essai' }),
        'il n’a pas de crédit, il n’y a rien à bloquer.'
      );
      await refus(
        await request(app).patch(`/api/tiers/${passId}/promouvoir`).set(auth()).send({ role: 'fournisseur' }),
        'il reste client, et seulement client.'
      );

      // Le formulaire renvoie les valeurs inchangées : elles passent.
      const fiche = await put({
        raison_sociale: avant.raison_sociale,
        est_client: true,
        est_fournisseur: false,
        credit_max: 0,
        telephone: '0700190019',
      });
      expect(fiche.status, JSON.stringify(fiche.body)).toBe(200);
      expect((await request(app).patch(`/api/tiers/${passId}/promouvoir`).set(auth()).send({ role: 'client' })).status).toBe(200);

      expect(await ligne(passId)).toMatchObject({
        raison_sociale: avant.raison_sociale,
        telephone: '0700190019',
        deleted_at: null,
        archive_le: null,
        est_client: true,
        est_fournisseur: false,
        credit_max: 0,
      });
    } finally {
      await pool.query('UPDATE tiers SET telephone = $2 WHERE id = $1', [passId, avant.telephone]);
    }
  });

  it('D13 : rendre un contact client est tracé, une seule fois', async () => {
    const fournisseur = await contact('Fournisseur 19A', { client: false, fournisseur: true });
    const promu = await request(app).patch(`/api/tiers/${fournisseur}/promouvoir`).set(auth()).send({ role: 'client' });
    expect(promu.status, JSON.stringify(promu.body)).toBe(200);
    expect(promu.body.data).toMatchObject({ est_client: true, est_fournisseur: true });
    expect((await request(app).patch(`/api/tiers/${fournisseur}/promouvoir`).set(auth()).send({ role: 'client' })).status).toBe(200);
    const traces = await journal(fournisseur, ['update']);
    expect(traces.map((t) => [t.user_id, t.old_values, t.new_values])).toEqual([
      [adminId, { est_client: false }, { est_client: true }],
    ]);
  });

  it('D14 : une note ou une tâche sur un contact inconnu ou supprimé répond 404', async () => {
    const supprime = await contact('Note 19A');
    expect((await request(app).delete(`/api/tiers/${supprime}`).set(auth())).status).toBe(200);
    for (const tiersId of [2_000_000_000, supprime]) {
      const note = await request(app)
        .post('/api/crm/interactions')
        .set(auth())
        .send({ tiers_id: tiersId, type: 'appel', sujet: 'Relance 19-A' });
      expect(note.status, JSON.stringify(note.body)).toBe(404);
      expect(note.body.error).toBe('Contact introuvable');
      const tache = await request(app).post('/api/crm/taches').set(auth()).send({ tiers_id: tiersId, titre: 'Rappeler' });
      expect(tache.status, JSON.stringify(tache.body)).toBe(404);
      expect(tache.body.error).toBe('Contact introuvable');
    }
    const vivant = await contact('Note vivante 19A');
    const note = await request(app)
      .post('/api/crm/interactions')
      .set(auth())
      .send({ tiers_id: vivant, type: 'appel', sujet: 'Relance 19-A' });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
  });

  it('tiers_pieces() couvre chaque clé étrangère vers tiers', async () => {
    const { rows: cles } = await pool.query(
      `SELECT cl.relname || '.' || a.attname AS cle
         FROM pg_constraint con
         JOIN pg_class cl ON cl.oid = con.conrelid
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
        WHERE con.contype = 'f' AND con.confrelid = 'public.tiers'::regclass
        ORDER BY 1`
    );
    const { rows: [def] } = await pool.query(
      `SELECT pg_get_functiondef('public.tiers_pieces(integer)'::regprocedure) AS texte`
    );
    const lues = [...String(def.texte).matchAll(/FROM public\.(\w+) WHERE (\w+) = p_tiers_id/g)]
      .map(([, table, colonne]) => `${table}.${colonne}`)
      .sort();
    expect(lues).toEqual(cles.map((c) => c.cle));
    expect(lues).toHaveLength(17);
  });

  it('Migration 135 : rétablit le Client comptoir, archive les contacts supprimés qui ont des pièces, liste les doublons', { timeout: 180_000 }, async () => {
    const passAvant = await ligne(passId);
    const supprime = await contact('Ancien 19A');
    await facture(supprime, 6000);
    const supprimeCode = await codeDe(supprime);
    const vide = await contact('Vide 19A');
    const doublon = await TestDB.createTestClient({ nom: '  Client   divers ' });
    tiersIds.push(doublon);
    const doublonCode = await codeDe(doublon);
    try {
      await pool.query(`UPDATE tiers SET deleted_at = '2026-01-15 10:00:00' WHERE id = $1`, [supprime]);
      await pool.query('UPDATE tiers SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [vide]);
      await pool.query('UPDATE tiers SET deleted_at = CURRENT_TIMESTAMP, credit_max = 500000 WHERE id = $1', [passId]);

      const avant = spawnSync(process.execPath, [VERIFIER], { env: process.env, encoding: 'utf8' });
      expect(avant.stdout).toMatch(/\d+ contact\(s\) supprimé\(s\) qui ont encore des pièces \(lot 19-A\) : .+ ; rejouer la migration 135 les archive/);
      expect(avant.stdout).toContain('Client comptoir (code PASS) supprimé, avec un crédit (lot 19-A)');
      expect(avant.stdout).toMatch(new RegExp(`autre\\(s\\) client\\(s\\) de passage fait\\(s\\) à la main.*${doublonCode}`));

      await pool.query(`DELETE FROM schema_migrations WHERE filename = '135_contact_archive.sql'`);
      const migration = spawnSync(process.execPath, [MIGRATE], {
        cwd: path.join(__dirname, '../..'),
        env: process.env,
        encoding: 'utf8',
      });
      expect(migration.status, migration.stdout + migration.stderr).toBe(0);
      expect(migration.stdout).toContain(
        'NOTICE : 135 : Client comptoir (PASS) rétabli (il était supprimé, il avait un plafond) : vivant, client, sans crédit'
      );
      const archives = migration.stdout.match(
        /NOTICE : 135 : (\d+) contact\(s\) supprimé\(s\) qui ont des pièces passent archivés \(absents des listes et des recherches, gardés aux Relances tant qu'ils doivent\) : (.+)/
      );
      expect(archives, migration.stdout).not.toBeNull();
      const codesArchives = archives![2].split(', ');
      expect(codesArchives).toContain(supprimeCode);
      expect(codesArchives).not.toContain(await codeDe(vide));
      expect(migration.stdout).toMatch(
        new RegExp(`NOTICE : 135 : autre\\(s\\) client\\(s\\) de passage créé\\(s\\) à la main, à côté du Client comptoir \\(PASS\\) : .*${doublonCode} .* — rien n'est changé \\(fusion : lot 19-F\\)`)
      );

      expect(await ligne(passId)).toMatchObject({ deleted_at: null, est_client: true, credit_max: 0 });
      const ancien = await ligne(supprime);
      expect(ancien.deleted_at).toBeNull();
      expect(new Date(ancien.archive_le).toISOString()).toBe(new Date('2026-01-15T10:00:00').toISOString());
      expect((await ligne(vide)).deleted_at).not.toBeNull();
      expect((await ligne(doublon)).deleted_at).toBeNull();

      const [trace] = await journal(supprime, ['archiver']);
      expect(trace).toMatchObject({ user_id: null, document_numero: supprimeCode, source: 'systeme' });
      const [tracePass] = (await journal(passId, ['update'])).slice(-1);
      expect(tracePass).toMatchObject({ user_id: null, document_numero: 'PASS', source: 'systeme' });
      expect(tracePass.motif).toMatch(/^Lot 19-A/);
      expect(tracePass.new_values).toEqual({ deleted_at: null, est_client: true, credit_max: 0 });

      // Archivé par le rattrapage : sa fiche s'ouvre, il reste aux Relances.
      expect((await request(app).get(`/api/tiers/${supprime}`).set(auth())).status).toBe(200);
      expect((await relancesDe('Ancien 19A')).map((r) => [r.client_id, Number(r.total_du)])).toEqual([[supprime, 6000]]);

      const apres = spawnSync(process.execPath, [VERIFIER], { env: process.env, encoding: 'utf8' });
      expect(apres.stdout).not.toMatch(/contact\(s\) supprimé\(s\) qui ont encore des pièces/);
      expect(apres.stdout).not.toContain('Client comptoir (code PASS)');

      // Rejouée, elle ne trouve plus rien à rattraper.
      await pool.query(`DELETE FROM schema_migrations WHERE filename = '135_contact_archive.sql'`);
      const rejeu = spawnSync(process.execPath, [MIGRATE], {
        cwd: path.join(__dirname, '../..'),
        env: process.env,
        encoding: 'utf8',
      });
      expect(rejeu.status, rejeu.stdout + rejeu.stderr).toBe(0);
      expect(rejeu.stdout).not.toContain('rétabli');
      expect(rejeu.stdout).not.toContain('passent archivés');
    } finally {
      await pool.query(
        'UPDATE tiers SET deleted_at = NULL, archive_le = NULL, est_client = true, est_fournisseur = $2, credit_max = 0 WHERE id = $1',
        [passId, passAvant.est_fournisseur]
      );
      await pool.query('UPDATE tiers SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [doublon]);
    }
  });
});
