import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import type { PoolClient } from 'pg';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';

/**
 * Nuit 2026-12-11 (W5) : les traces d'argent et de stock écrites après coup
 * (`AuditService.noter`) passent dans la transaction de leur geste
 * (`AuditService.trace`). Pour chaque geste déplacé :
 *  - succès : une ligne au journal, avec le numéro imprimé et le montant ;
 *  - échec provoqué APRÈS la trace (le COMMIT casse) : aucune ligne.
 * L'échec n'est provoqué qu'une fois la trace vue passer sur le client de la
 * transaction : avec l'ancienne trace après coup, elle ne passait jamais par
 * lui et le test d'échec tombe.
 */
describe('Traces d’argent et de stock dans leur transaction (W5)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  let adminId: number;
  let locationId: number;
  let magasinId: number;
  let sessionId: number;
  let tiersId: number;
  let fournisseurId: number;
  let produitId: number;
  let factureId: number;
  let numeroFacture: string;
  let categorieId: number;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  const marqueur = async () => Number((await pool.query('SELECT COALESCE(MAX(id), 0) AS m FROM audit_log')).rows[0].m);
  const lignesDepuis = async (depuis: number, table: string, action: string, recordId?: number) =>
    (
      await pool.query(
        `SELECT * FROM audit_log WHERE id > $1 AND table_name = $2 AND action = $3
           AND ($4::int IS NULL OR record_id = $4) ORDER BY id`,
        [depuis, table, action, recordId ?? null]
      )
    ).rows;

  /**
   * Joue le geste en cassant le COMMIT de la transaction qui vient d'écrire
   * la trace (table, action) — et seulement elle. Rend la réponse et si la
   * trace a bien été vue sur le client de la transaction.
   */
  async function avecEchecApresTrace(
    table: string,
    action: string,
    geste: () => Promise<request.Response>
  ): Promise<{ res: request.Response; vue: boolean }> {
    const connecter = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    let vue = false;
    const espion = vi.spyOn(pool, 'connect').mockImplementation(((...args: unknown[]) => {
      // pool.query passe par connect(callback) : laissé tel quel.
      if (typeof args[0] === 'function') return connecter(...args);
      return (connecter() as Promise<PoolClient>).then((client) => {
        const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        const release = client.release.bind(client);
        let traceIci = false;
        (client as unknown as { query: unknown }).query = (...a: unknown[]) => {
          const sql = typeof a[0] === 'string' ? a[0] : (a[0] as { text?: string })?.text;
          const params = a[1] as unknown[] | undefined;
          if (sql && /INSERT INTO audit_log/.test(sql) && params?.[1] === action && params?.[2] === table) {
            traceIci = true;
            vue = true;
          }
          if (traceIci && sql === 'COMMIT') return Promise.reject(new Error('Échec provoqué après la trace'));
          return query(...a);
        };
        (client as unknown as { release: unknown }).release = (err?: Error | boolean) => {
          delete (client as unknown as { query?: unknown }).query;
          delete (client as unknown as { release?: unknown }).release;
          return release(err);
        };
        return client;
      });
    }) as never);
    try {
      const res = await geste();
      return { res, vue };
    } finally {
      espion.mockRestore();
    }
  }

  /** Échec provoqué : rien au journal. Puis le même geste réussi : une ligne. */
  async function verifierGeste(opts: {
    table: string;
    action: string;
    geste: () => Promise<request.Response>;
    statutOk?: number;
  }): Promise<{ res: request.Response; ligne: any }> {
    const avantEchec = await marqueur();
    const { res: echec, vue } = await avecEchecApresTrace(opts.table, opts.action, opts.geste);
    expect(vue, 'la trace passe par le client de la transaction').toBe(true);
    expect(echec.status, JSON.stringify(echec.body)).toBeGreaterThanOrEqual(500);
    expect(await lignesDepuis(avantEchec, opts.table, opts.action)).toHaveLength(0);

    const avant = await marqueur();
    const res = await opts.geste();
    expect(res.status, JSON.stringify(res.body)).toBe(opts.statutOk ?? 201);
    const lignes = await lignesDepuis(avant, opts.table, opts.action);
    expect(lignes).toHaveLength(1);
    expect(lignes[0].user_id).toBe(adminId);
    return { res, ligne: lignes[0] };
  }

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`TDT-${suffix}`.slice(0, 20), `Boutique W5 ${suffix}`]
    );
    locationId = rows[0].id;
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [locationId])).rows[0].id;
    tiersId = await TestDB.createTestClient({ nom: `Client W5 ${suffix}` });
    fournisseurId = (
      await pool.query(
        `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
        [`Fournisseur W5 ${suffix}`]
      )
    ).rows[0].id;
    produitId = await TestDB.createTestProduct({ reference: `TDT${suffix}`, nom: `Clavier W5 ${suffix}`, prix_vente: 5000, stock: 50 });
    categorieId = (await pool.query('SELECT id FROM categories_depenses WHERE actif ORDER BY id LIMIT 1')).rows[0].id;
  });

  afterAll(async () => {
    try {
      // Aucune session laissée ouverte, aucun inventaire en cours.
      await pool.query(
        `UPDATE sessions_caisse SET statut = 'cloturee', date_cloture = CURRENT_TIMESTAMP, fond_final_compte = 0
          WHERE magasin_id = $1 AND statut = 'ouverte'`,
        [magasinId]
      );
      await pool.query(`UPDATE inventaires SET statut = 'annule' WHERE location_id = $1 AND statut = 'en_cours'`, [locationId]);
    } finally {
      await pool.end();
    }
  });

  it('ouverture de caisse : trace avec le fonds et la boutique', async () => {
    const { res, ligne } = await verifierGeste({
      table: 'sessions_caisse',
      action: 'create',
      geste: () => request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 100000 }),
    });
    sessionId = res.body.data.id;
    expect(ligne.record_id).toBe(sessionId);
    expect(Number(ligne.montant)).toBe(100000);
    expect(ligne.magasin_id).toBe(magasinId);
  });

  it('dépense : création, modification, suppression ; un renvoi de la saisie ne trace pas deux fois', async () => {
    const cle = `w5-dep-${suffix}`;
    const creer = () =>
      request(app).post('/api/depenses').set(auth()).send({
        magasin_id: magasinId, categorie_id: categorieId, montant: 3000, methode_paiement: 'espece',
        description: `Transport W5 ${suffix}`, cle_saisie: cle,
      });
    const { res, ligne } = await verifierGeste({ table: 'depenses', action: 'create', geste: creer });
    const id = res.body.data.id;
    expect(ligne.record_id).toBe(id);
    expect(ligne.document_numero).toBe(res.body.data.numero_depense);
    expect(Number(ligne.montant)).toBe(3000);
    expect(ligne.magasin_id).toBe(magasinId);

    const renvoi = await creer();
    expect(renvoi.status).toBeLessThan(300);
    expect(renvoi.body.data.id).toBe(id);
    expect(await lignesDepuis(0, 'depenses', 'create', id)).toHaveLength(1);

    const { ligne: modif } = await verifierGeste({
      table: 'depenses',
      action: 'update',
      statutOk: 200,
      geste: () => request(app).put(`/api/depenses/${id}`).set(auth()).send({ description: `Taxi W5 ${suffix}` }),
    });
    expect(modif.document_numero).toBe(res.body.data.numero_depense);
    expect(modif.old_values).toEqual({ description: `Transport W5 ${suffix}` });
    expect(modif.new_values).toEqual({ description: `Taxi W5 ${suffix}` });

    const { ligne: sup } = await verifierGeste({
      table: 'depenses',
      action: 'delete',
      statutOk: 200,
      geste: () => request(app).delete(`/api/depenses/${id}`).set(auth()),
    });
    expect(sup.document_numero).toBe(res.body.data.numero_depense);
    expect(Number(sup.montant)).toBe(3000);
  });

  it('paiement client : création (renvoi sans seconde trace), modification, suppression', async () => {
    const vente = await request(app).post('/api/factures').set(auth()).send({
      tiers_id: tiersId,
      lignes: [{ produit_id: produitId, quantite: 2, prix_unitaire: 5000 }],
    });
    expect(vente.status, JSON.stringify(vente.body)).toBe(201);
    factureId = vente.body.data.id;
    numeroFacture = vente.body.data.numero_facture;

    const cle = `w5-pai-${suffix}`;
    const payer = () =>
      request(app).post('/api/paiements').set(auth()).send({
        facture_id: factureId, montant: 4000, methode_paiement: 'espece', session_caisse_id: sessionId, idempotency_key: cle,
      });
    const { res, ligne } = await verifierGeste({ table: 'paiements', action: 'create', geste: payer });
    const paiementId = res.body.data.direct_paiement_id;
    expect(ligne.record_id).toBe(paiementId);
    expect(ligne.document_numero).toBe(numeroFacture);
    expect(Number(ligne.montant)).toBe(4000);
    expect(ligne.magasin_id).toBe(magasinId);

    const renvoi = await payer();
    expect(renvoi.status).toBe(200);
    expect(await lignesDepuis(0, 'paiements', 'create', paiementId)).toHaveLength(1);

    const { ligne: modif } = await verifierGeste({
      table: 'paiements',
      action: 'update',
      statutOk: 200,
      geste: () => request(app).put(`/api/paiements/${paiementId}`).set(auth()).send({ notes: `Note W5 ${suffix}` }),
    });
    expect(modif.document_numero).toBe(numeroFacture);
    expect(modif.new_values).toEqual({ notes: `Note W5 ${suffix}` });

    const { ligne: sup } = await verifierGeste({
      table: 'paiements',
      action: 'delete',
      statutOk: 200,
      geste: () => request(app).delete(`/api/paiements/${paiementId}`).set(auth()),
    });
    expect(sup.document_numero).toBe(numeroFacture);
    expect(Number(sup.montant)).toBe(4000);
  });

  it('retour : création et approbation, puis avoir du retour et avoir manuel', async () => {
    const { rows: [ligneVendue] } = await pool.query(
      `SELECT id FROM document_lignes WHERE document_type = 'facture' AND document_id = $1 ORDER BY id LIMIT 1`,
      [factureId]
    );
    const { res, ligne } = await verifierGeste({
      table: 'retours',
      action: 'create',
      geste: () =>
        request(app).post('/api/retours').set(auth()).send({
          client_id: tiersId,
          lignes: [{ facture_id: factureId, document_ligne_id: ligneVendue.id, quantite: 1, raison: 'Test W5' }],
        }),
    });
    const retourId = res.body.data.id;
    expect(ligne.record_id).toBe(retourId);
    expect(ligne.document_numero).toBe(res.body.data.numero_retour);
    expect(Number(ligne.montant)).toBe(5000);

    const { ligne: approuve } = await verifierGeste({
      table: 'retours',
      action: 'update',
      statutOk: 200,
      geste: () => request(app).put(`/api/retours/${retourId}/statut`).set(auth()).send({ statut: 'traite' }),
    });
    expect(approuve.document_numero).toBe(res.body.data.numero_retour);
    expect(approuve.old_values).toEqual({ statut: 'en_attente' });
    expect(approuve.new_values).toEqual({ statut: 'traite' });

    const { res: avoirRetour, ligne: lAvoir } = await verifierGeste({
      table: 'factures_avoir',
      action: 'create_from_retour',
      geste: () => request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: retourId }),
    });
    expect(lAvoir.record_id).toBe(avoirRetour.body.data.avoir_id);
    expect(lAvoir.document_numero).toBe(avoirRetour.body.data.numero_avoir);
    expect(Number(lAvoir.montant)).toBe(5000);

    // Avoir manuel pour le reste : la facture est soldée, aucune créance laissée.
    const { res: manuel, ligne: lManuel } = await verifierGeste({
      table: 'factures_avoir',
      action: 'create',
      geste: () =>
        request(app).post('/api/avoirs/manual').set(auth()).send({
          tiers_id: tiersId,
          facture_origine_id: factureId,
          lignes: [{ description: 'Geste commercial W5', quantite: 1, prix_unitaire: 5000 }],
        }),
    });
    expect(lManuel.record_id).toBe(manuel.body.data.avoir_id);
    expect(lManuel.document_numero).toBe(manuel.body.data.numero_avoir);
    expect(Number(lManuel.montant)).toBe(5000);
  });

  it('réception : création (renvoi sans seconde trace) et suppression', async () => {
    const cmd = await request(app).post('/api/commandes').set(auth()).send({
      tiers_id: fournisseurId,
      lignes: [{ produit_id: produitId, quantite: 4, prix_unitaire: 1200 }],
    });
    expect(cmd.status, JSON.stringify(cmd.body)).toBe(201);
    const envoi = await request(app).put(`/api/commandes/${cmd.body.id}/statut`).set(auth()).send({ statut: 'envoyee' });
    expect(envoi.status, JSON.stringify(envoi.body)).toBe(200);

    const cle = `w5-rec-${suffix}`;
    const recevoir = () =>
      request(app).post('/api/receptions').set(auth()).send({
        commande_id: cmd.body.id,
        location_id: locationId,
        cle_saisie: cle,
        lignes: [{ produit_id: produitId, quantite_commandee: 4, quantite_recue: 4, cout_unitaire: 1200 }],
      });
    const { res, ligne } = await verifierGeste({ table: 'receptions', action: 'create', geste: recevoir });
    const receptionId = res.body.data.id;
    expect(ligne.record_id).toBe(receptionId);
    expect(ligne.document_numero).toBe(res.body.data.numero_reception);
    expect(Number(ligne.montant)).toBe(4800);
    expect(ligne.magasin_id).toBe(magasinId);

    const renvoi = await recevoir();
    expect(renvoi.status).toBe(200);
    expect(await lignesDepuis(0, 'receptions', 'create', receptionId)).toHaveLength(1);

    const { ligne: sup } = await verifierGeste({
      table: 'receptions',
      action: 'delete',
      statutOk: 200,
      geste: () => request(app).delete(`/api/receptions/${receptionId}`).set(auth()),
    });
    expect(sup.document_numero).toBe(res.body.data.numero_reception);
    expect(Number(sup.montant)).toBe(4800);
 
    // Rien de reçu après la suppression : la commande est annulée, elle ne
    // reste pas ouverte dans « à payer » ni « reste à recevoir ».
    const annule = await request(app).put(`/api/commandes/${cmd.body.id}/statut`).set(auth()).send({ statut: 'annulee' });
    expect(annule.status, JSON.stringify(annule.body)).toBe(200);
  });

  it('facture fournisseur et son paiement (renvoi de la clé sans seconde trace)', async () => {
    const { res, ligne } = await verifierGeste({
      table: 'factures_fournisseur',
      action: 'create',
      geste: () =>
        request(app).post('/api/factures-fournisseur').set(auth()).send({
          tiers_id: fournisseurId,
          numero_facture_fournisseur: `FW5-${suffix}`,
          date_facture: new Date().toISOString().slice(0, 10),
          lignes: [{ description: 'Câbles W5', quantite: 2, prix_unitaire: 1500 }],
        }),
    });
    const ffId = res.body.data.id;
    expect(ligne.record_id).toBe(ffId);
    expect(ligne.document_numero).toBe(res.body.data.numero_facture_interne);
    expect(Number(ligne.montant)).toBe(3000);

    const cle = `w5-pff-${suffix}`;
    const payer = () =>
      request(app).post(`/api/factures-fournisseur/${ffId}/paiement`).set(auth()).send({
        montant: 3000, methode_paiement: 'espece', magasin_id: magasinId, idempotency_key: cle,
      });
    const avantPaiement = await marqueur();
    const { ligne: lPaiement } = await verifierGeste({
      table: 'paiements_fournisseur', action: 'create', geste: payer, statutOk: 200,
    });
    expect(lPaiement.document_numero).toBe(res.body.data.numero_facture_interne);
    expect(Number(lPaiement.montant)).toBe(3000);
    expect(lPaiement.magasin_id).toBe(magasinId);

    const renvoi = await payer();
    expect(renvoi.status).toBeLessThan(300);
    expect(await lignesDepuis(avantPaiement, 'paiements_fournisseur', 'create', ffId)).toHaveLength(1);
  });

  it('inventaire : ouverture tracée dans sa transaction', async () => {
    const { res, ligne } = await verifierGeste({
      table: 'inventaires',
      action: 'create',
      geste: () => request(app).post('/api/inventaires').set(auth()).send({ location_id: locationId }),
    });
    expect(ligne.record_id).toBe(res.body.data.id);
    expect(ligne.document_numero).toBe(res.body.data.numero);
    expect(ligne.magasin_id).toBe(magasinId);
    // Annulation (reste écrite après coup, sans transaction) : l'inventaire ne reste pas ouvert.
    expect((await request(app).post(`/api/inventaires/${res.body.data.id}/annuler`).set(auth())).status).toBe(200);
  });

  it('clôture de caisse : trace dans la transaction ; un renvoi de la même clé ne trace pas deux fois', async () => {
    const cle = `w5-clo-${suffix}`;
    const cloturer = () =>
      request(app).post(`/api/caisse/cloturer/${sessionId}`).set(auth()).send({
        fond_final_compte: 100000, commentaire_cloture: 'Clôture W5', cle_cloture: cle,
      });
    const { ligne } = await verifierGeste({ table: 'sessions_caisse', action: 'update', geste: cloturer, statutOk: 200 });
    expect(ligne.record_id).toBe(sessionId);
    expect(Number(ligne.montant)).toBe(100000);
    expect(ligne.magasin_id).toBe(magasinId);
    expect(ligne.new_values.statut).toBe('cloturee');

    const renvoi = await cloturer();
    expect(renvoi.status).toBe(200);
    expect(await lignesDepuis(0, 'sessions_caisse', 'update', sessionId)).toHaveLength(1);
  });

  it('plus aucune trace après coup dans les gestes d’argent et de stock (liste figée)', () => {
    const racine = path.resolve(__dirname, '..');
    const appelants = new Set<string>();
    const parcourir = (dir: string) => {
      for (const nom of fs.readdirSync(dir)) {
        const complet = path.join(dir, nom);
        if (fs.statSync(complet).isDirectory()) { parcourir(complet); continue; }
        if (!nom.endsWith('.ts') || nom.endsWith('.test.ts')) continue;
        if (/AuditService\.noter\(/.test(fs.readFileSync(complet, 'utf8'))) {
          appelants.add(path.relative(racine, complet).replace(/\\/g, '/'));
        }
      }
    };
    parcourir(racine);
    // Gestes qui n'ont pas encore leur trace dans leur transaction (connexion,
    // paie, demandes, devis, employés…). Cette liste ne fait que rétrécir.
    const autorises = new Set([
      'controllers/AuthController.ts',
      'controllers/TiersController.ts',
      'services/AttachmentService.ts',
      'services/BonLivraisonService.ts',
      'services/CodeBarreService.ts',
      'services/CompanySettingsService.ts',
      'services/DemandeService.ts',
      'services/DevisService.ts',
      'services/EmployeService.ts',
      'services/InventaireService.ts', // annuler : une requête sur le pool, sans transaction
      'services/PayrollService.ts',
      'services/StockLocationService.ts',
    ]);
    expect([...appelants].filter((f) => !autorises.has(f))).toEqual([]);

    const sansNoter = [
      'DepenseServiceV2.ts', 'PaiementService.ts', 'ReceptionService.ts', 'ReturnService.ts',
      'FactureFournisseurService.ts', 'CreditNoteService.ts', 'CaisseMagasinService.ts',
    ];
    for (const f of sansNoter) {
      expect(fs.readFileSync(path.join(racine, 'services', f), 'utf8'), f).not.toMatch(/AuditService\.noter\(/);
    }
    const inventaire = fs.readFileSync(path.join(racine, 'services', 'InventaireService.ts'), 'utf8');
    expect(inventaire.match(/AuditService\.noter\(/g)).toHaveLength(1);
  });
});
