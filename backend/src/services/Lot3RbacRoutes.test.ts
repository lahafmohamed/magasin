import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { createRoleFixtures, removeRoleFixtures, RoleFixture, SupportedTestRole } from '../test/roleFixtures';

/**
 * Lot 24-A1 — le serveur refuse ce que l'écran cache (fiche 24, D1 à D3).
 *
 * Chaque lecture d'argent, ouverte jusqu'ici à tout compte connecté, prend les
 * rôles des écrans qui l'appellent (groupes de `frontend/src/config/routeAccess.ts`) :
 *  - le dépôt (quantités seulement, E2) et le lecteur ne lisent ni solde, ni
 *    facture, ni devis, ni bon, ni avoir, ni paiement, ni achat ;
 *  - le caissier et le vendeur n'imputent plus un acompte fournisseur et ne
 *    lisent que l'historique de caisse de leurs boutiques ;
 *  - le lecteur ne joint plus de fichier ; chaque type de pièce jointe a ses rôles.
 *
 * Chaque route est rejouée pour les six rôles : refusée (403) aux uns, ouverte
 * (ni 403 ni 500) aux autres — un test qui ne vérifierait que les refus
 * passerait aussi avec une API fermée à tous.
 */
type Role = SupportedTestRole;

const ROLES: readonly Role[] = ['admin', 'manager', 'magasin_staff', 'caissier', 'depot_staff', 'viewer'];
const SALES: readonly Role[] = ['admin', 'manager', 'magasin_staff', 'caissier'];
const SALES_DOCUMENTS: readonly Role[] = ['admin', 'manager', 'magasin_staff'];
const MANAGERS: readonly Role[] = ['admin', 'manager'];
const CASH: readonly Role[] = ['admin', 'manager', 'magasin_staff', 'caissier'];
const STOCK_OPERATIONS: readonly Role[] = ['admin', 'manager', 'depot_staff'];
/** Identifiant qu'aucune pièce ne porte : un rôle autorisé reçoit 404 (ou une liste vide). */
const ABSENT = 2000000000;
const CHAMPS_FOURNISSEUR_DEPOT = ['code', 'id', 'raison_sociale'];

describe('Lot 24-A1 — l’API refuse ce que l’écran cache', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let fixtures: RoleFixture[] = [];
  const tokens = {} as Record<Role, string>;
  const as = (role: Role) => ({ Authorization: `Bearer ${tokens[role]}` });
  const fixture = (role: Role) => fixtures.find((f) => f.role === role)!;

  let clientId = 0;
  let fournisseurId = 0;
  const sites = {
    A: { location: 0, caisse: 0, session: 0 },
    B: { location: 0, caisse: 0, session: 0 },
    /** Boutique où ni le caissier ni le vendeur ne travaillent. */
    C: { location: 0, caisse: 0, session: 0 },
  };
  const attachmentIds: number[] = [];

  beforeAll(async () => {
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const login = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      tokens[f.role] = login.body.data.token;
    }

    const { rows: [client] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, true, false) RETURNING id`,
      [`Client RBAC ${suffix}`]
    );
    clientId = Number(client.id);
    const { rows: [fournisseur] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
      [`Fournisseur RBAC ${suffix}`]
    );
    fournisseurId = Number(fournisseur.id);

    // Trois boutiques ; leur caisse naît avec elles (migration 115).
    for (const cle of ['A', 'B', 'C'] as const) {
      const { rows: [loc] } = await pool.query(
        `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
        [`RB${cle}-${suffix}`.slice(0, 20), `Boutique ${cle} RBAC ${suffix}`]
      );
      sites[cle].location = Number(loc.id);
      sites[cle].caisse = Number(
        (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [loc.id])).rows[0].id
      );
    }
    // Le caissier tient la boutique A ; le vendeur travaille à A (par défaut) et à B.
    await pool.query(
      `INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut)
       VALUES ($1, $2, true), ($3, $2, true), ($3, $4, false)`,
      [fixture('caissier').id, sites.A.location, fixture('magasin_staff').id, sites.B.location]
    );
    // Une session clôturée par caisse, A d'abord : celle de B est la plus récente.
    for (const cle of ['A', 'B'] as const) {
      const ouverte = await request(app)
        .post('/api/caisse/ouvrir')
        .set(as('admin'))
        .send({ magasin_id: sites[cle].caisse, fond_initial: 0 });
      expect(ouverte.status, JSON.stringify(ouverte.body)).toBe(201);
      sites[cle].session = Number(ouverte.body.data?.id ?? ouverte.body.data?.session?.id);
      const close = await request(app)
        .post(`/api/caisse/cloturer/${sites[cle].session}`)
        .set(as('admin'))
        .send({ fond_final_compte: 0 });
      expect(close.status, JSON.stringify(close.body)).toBeLessThan(300);
    }
  }, 60_000);

  afterAll(async () => {
    try {
      if (attachmentIds.length) {
        await pool.query('DELETE FROM attachments WHERE id = ANY($1::int[])', [attachmentIds]);
      }
      // Les suites suivantes comptent les magasins actifs : rien de ce test ne
      // doit leur rester (les sessions sont clôturées, les boutiques s'éteignent).
      await pool.query('UPDATE stock_locations SET actif = false WHERE id = ANY($1::int[])', [
        [sites.A.location, sites.B.location, sites.C.location].filter(Boolean),
      ]);
      await pool.query('DELETE FROM tiers WHERE id = ANY($1::int[])', [[clientId, fournisseurId].filter(Boolean)]);
      await removeRoleFixtures(fixtures);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  /** Rejoue une lecture pour les six rôles : 403 hors de `autorises`, ouverte pour eux. */
  async function rejouer(url: string, autorises: readonly Role[]): Promise<void> {
    for (const role of ROLES) {
      const res = await request(app).get(url).set(as(role));
      const detail = `${role} GET ${url} → ${res.status} ${JSON.stringify(res.body ?? '').slice(0, 200)}`;
      if (autorises.includes(role)) {
        expect(res.status, detail).not.toBe(403);
        expect(res.status, detail).toBeLessThan(500);
      } else {
        expect(res.status, detail).toBe(403);
        expect(res.body.error, detail).toBe('Permissions insuffisantes');
      }
    }
  }

  async function rejouerTout(routes: Array<[string, readonly Role[]]>): Promise<void> {
    for (const [url, autorises] of routes) await rejouer(url, autorises);
  }

  describe('lectures d’argent fermées au dépôt et au lecteur (fiche 24, D1 et D2)', () => {
    it('contacts : liste, compte, relevé et compensations au gérant ; recherche, fiche et client comptoir à la vente', async () => {
      await rejouerTout([
        ['/api/tiers?role=client&limit=1', MANAGERS],
        ['/api/tiers/search?q=RBAC', SALES],
        ['/api/tiers/comptoir', SALES],
        [`/api/tiers/${clientId}`, SALES],
        [`/api/tiers/${clientId}/compte`, MANAGERS],
        [`/api/tiers/${clientId}/releve-detaille`, MANAGERS],
        [`/api/tiers/${clientId}/releve-detaille/pdf`, MANAGERS],
        [`/api/tiers/${clientId}/compensations`, MANAGERS],
        [`/api/tiers/${clientId}/acomptes-client/disponibles`, SALES],
        [`/api/tiers/${fournisseurId}/acomptes-fournisseur/disponibles`, MANAGERS],
      ]);
    }, 60_000);

    it('suivi client (CRM) : au gérant et à l’administrateur', async () => {
      await rejouerTout([
        ['/api/crm/interactions', MANAGERS],
        [`/api/crm/interactions/${clientId}`, MANAGERS],
        [`/api/crm/taches?tiers_id=${clientId}`, MANAGERS],
        ['/api/crm/rappels', MANAGERS],
      ]);
    }, 60_000);

    it('factures : à ceux qui vendent ; chiffre d’affaires et meilleurs clients au gérant', async () => {
      await rejouerTout([
        ['/api/factures?limit=1', SALES],
        ['/api/factures/export', SALES],
        ['/api/factures/stats', SALES],
        ['/api/factures/revenue-trends?days=7', MANAGERS],
        ['/api/factures/top-products?limit=1', MANAGERS],
        ['/api/factures/top-clients?limit=1', MANAGERS],
        [`/api/factures/${ABSENT}`, SALES],
        [`/api/factures/${ABSENT}/pdf`, SALES],
        [`/api/factures/${ABSENT}/paiements`, SALES],
      ]);
    }, 60_000);

    it('devis et bons de livraison : au vendeur et aux responsables, plus au caissier', async () => {
      await rejouerTout([
        ['/api/devis?limit=1', SALES_DOCUMENTS],
        ['/api/devis/stats', SALES_DOCUMENTS],
        [`/api/devis/${ABSENT}`, SALES_DOCUMENTS],
        [`/api/devis/${ABSENT}/pdf`, SALES_DOCUMENTS],
        ['/api/bons-livraison?limit=1', SALES_DOCUMENTS],
        ['/api/bons-livraison/stats', SALES_DOCUMENTS],
        [`/api/bons-livraison/${ABSENT}`, SALES_DOCUMENTS],
        [`/api/bons-livraison/${ABSENT}/pdf`, SALES_DOCUMENTS],
      ]);
    }, 60_000);

    it('avoirs et paiements : au gérant ; le reçu d’un paiement à ceux qui vendent', async () => {
      await rejouerTout([
        ['/api/avoirs?limit=1', MANAGERS],
        ['/api/avoirs/stats', MANAGERS],
        [`/api/avoirs/${ABSENT}`, MANAGERS],
        [`/api/avoirs/${ABSENT}/pdf`, MANAGERS],
        ['/api/paiements?limit=1', MANAGERS],
        ['/api/paiements/stats', MANAGERS],
        [`/api/paiements/${ABSENT}/recu`, SALES],
      ]);
    }, 60_000);

    it('achats : factures et acomptes fournisseur au gérant ; l’acompte client à la vente', async () => {
      await rejouerTout([
        ['/api/factures-fournisseur?limit=1', MANAGERS],
        ['/api/factures-fournisseur/payable', MANAGERS],
        ['/api/factures-fournisseur/stats', MANAGERS],
        ['/api/factures-fournisseur/match-config', MANAGERS],
        [`/api/factures-fournisseur/${ABSENT}`, MANAGERS],
        [`/api/acomptes/fournisseur/${ABSENT}`, MANAGERS],
        [`/api/acomptes/fournisseur/${ABSENT}/applications`, MANAGERS],
        [`/api/acomptes/${ABSENT}`, SALES],
        [`/api/acomptes/${ABSENT}/applications`, SALES],
      ]);
    }, 60_000);
  });

  describe('fournisseurs de la fiche produit pour le dépôt', () => {
    it('le dépôt reçoit les fournisseurs actifs, sans solde, plafond ni coordonnée', async () => {
      const res = await request(app).get('/api/tiers?role=fournisseur&limit=200').set(as('depot_staff'));
      expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
      const ligne = res.body.data.find((t: { id: number }) => Number(t.id) === fournisseurId);
      expect(ligne).toMatchObject({ raison_sociale: `Fournisseur RBAC ${suffix}` });
      expect(res.body.data.some((t: { id: number }) => Number(t.id) === clientId)).toBe(false);
      for (const t of res.body.data) expect(Object.keys(t).sort()).toEqual(CHAMPS_FOURNISSEUR_DEPOT);
      expect(res.body.pagination).toMatchObject({ page: 1, limit: 200 });

      // Ni tri ni filtre sur les soldes ne rendent un montant.
      const triee = await request(app)
        .get('/api/tiers?role=fournisseur&statut_solde=debiteur&sort=solde_client_actuel&limit=5')
        .set(as('depot_staff'));
      expect(triee.status).toBe(200);
      for (const t of triee.body.data) expect(Object.keys(t).sort()).toEqual(CHAMPS_FOURNISSEUR_DEPOT);
    });

    it('le reste de la liste des contacts lui est refusé, comme aux rôles de vente et au lecteur', async () => {
      for (const url of ['/api/tiers', '/api/tiers?role=client', '/api/tiers?role=all']) {
        const res = await request(app).get(url).set(as('depot_staff'));
        expect(res.status, url).toBe(403);
      }
      for (const role of ['magasin_staff', 'caissier', 'viewer'] as const) {
        const res = await request(app).get('/api/tiers?role=fournisseur&limit=200').set(as(role));
        expect(res.status, role).toBe(403);
        expect(res.body.error).toBe('Permissions insuffisantes');
      }
    });

    it('le gérant garde la liste complète, soldes compris', async () => {
      const res = await request(app).get('/api/tiers?role=fournisseur&limit=200').set(as('manager'));
      expect(res.status).toBe(200);
      const ligne = res.body.data.find((t: { id: number }) => Number(t.id) === fournisseurId);
      expect(ligne).toHaveProperty('solde_fournisseur_live');
    });
  });

  it('caissier et vendeur n’imputent plus un acompte fournisseur (fiche 24, D3)', async () => {
    for (const role of ROLES) {
      const res = await request(app)
        .post(`/api/acomptes/fournisseur/${ABSENT}/apply`)
        .set(as(role))
        .send({ facture_id: ABSENT, montant: 1000 });
      const detail = `${role} → ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`;
      if (MANAGERS.includes(role)) {
        expect(res.status, detail).not.toBe(403);
      } else {
        expect(res.status, detail).toBe(403);
        expect(res.body.error, detail).toBe('Permissions insuffisantes');
      }
    }
  });

  describe('historique des caisses', () => {
    const ids = (body: { data: Array<{ id: number }> }) => body.data.map((s) => Number(s.id));

    it('dépôt et lecteur : refusés, boutique précisée ou non', async () => {
      for (const role of ['depot_staff', 'viewer'] as const) {
        for (const url of ['/api/caisse/historique', `/api/caisse/historique?magasin_id=${sites.A.caisse}`]) {
          const res = await request(app).get(url).set(as(role));
          expect(res.status, `${role} ${url}`).toBe(403);
        }
      }
    });

    it('le caissier ne lit que les caisses de sa boutique, jamais celles de toutes', async () => {
      const res = await request(app).get('/api/caisse/historique?limit=100').set(as('caissier'));
      expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
      expect(ids(res.body)).toEqual([sites.A.session]);
      expect(res.body.pagination).toMatchObject({ total: 1 });

      const sienne = await request(app).get(`/api/caisse/historique?magasin_id=${sites.A.caisse}`).set(as('caissier'));
      expect(ids(sienne.body)).toEqual([sites.A.session]);
      for (const cle of ['B', 'C'] as const) {
        const autre = await request(app).get(`/api/caisse/historique?magasin_id=${sites[cle].caisse}`).set(as('caissier'));
        expect(autre.status, cle).toBe(403);
      }
    });

    it('le vendeur de deux boutiques lit leurs deux caisses, paginées ensemble', async () => {
      const toutes = await request(app).get('/api/caisse/historique').set(as('magasin_staff'));
      expect(toutes.status, JSON.stringify(toutes.body).slice(0, 300)).toBe(200);
      expect(ids(toutes.body)).toEqual([sites.B.session, sites.A.session]);
      expect(toutes.body.pagination).toMatchObject({ page: 1, total: 2, totalPages: 1 });

      const page1 = await request(app).get('/api/caisse/historique?limit=1&page=1').set(as('magasin_staff'));
      expect(ids(page1.body)).toEqual([sites.B.session]);
      const page2 = await request(app).get('/api/caisse/historique?limit=1&page=2').set(as('magasin_staff'));
      expect(ids(page2.body)).toEqual([sites.A.session]);
      expect(page2.body.pagination).toEqual({ page: 2, limit: 1, total: 2, totalPages: 2 });

      // Une boutique où il ne travaille pas lui reste fermée.
      const autre = await request(app).get(`/api/caisse/historique?magasin_id=${sites.C.caisse}`).set(as('magasin_staff'));
      expect(autre.status).toBe(403);
    });

    it('le gérant lit toutes les caisses', async () => {
      const res = await request(app).get('/api/caisse/historique?limit=500').set(as('manager'));
      expect(res.status).toBe(200);
      expect(ids(res.body)).toEqual(expect.arrayContaining([sites.A.session, sites.B.session]));
    });
  });

  describe('pièces jointes', () => {
    const fichier = (entityType: string, entityId: number) => ({
      entity_type: entityType,
      entity_id: entityId,
      filename: 'bon-rbac.pdf',
      mime_type: 'application/pdf',
      contenu_base64: Buffer.from('%PDF-1.4 test RBAC').toString('base64'),
    });
    async function joindre(role: Role, entityType: string) {
      const res = await request(app).post('/api/attachments').set(as(role)).send(fichier(entityType, ABSENT));
      if (res.status === 201) attachmentIds.push(Number(res.body.data.id));
      return res;
    }
    /** Les rôles qui ouvrent chaque pièce à l'écran (miroir de `attachmentRolesFor`). */
    const ROLES_PAR_PIECE: Record<string, readonly Role[]> = {
      facture: SALES,
      devis: SALES_DOCUMENTS,
      depense: CASH,
      reception: STOCK_OPERATIONS,
      commande: MANAGERS,
      facture_fournisseur: MANAGERS,
      avoir: MANAGERS,
      tiers: MANAGERS,
      employe: MANAGERS,
    };

    it('le lecteur ne joint aucun fichier (fiche 24, D2) et n’en supprime aucun', async () => {
      for (const type of Object.keys(ROLES_PAR_PIECE)) {
        const res = await joindre('viewer', type);
        expect(res.status, type).toBe(403);
        expect(res.body.error).toBe('Permissions insuffisantes');
      }
      const jointe = await joindre('admin', 'facture');
      expect(jointe.status, JSON.stringify(jointe.body)).toBe(201);
      const suppression = await request(app).delete(`/api/attachments/${jointe.body.data.id}`).set(as('viewer'));
      expect(suppression.status).toBe(403);
    });

    it('chaque type de pièce a ses rôles, à la liste', async () => {
      for (const [type, autorises] of Object.entries(ROLES_PAR_PIECE)) {
        for (const role of ROLES) {
          const res = await request(app).get(`/api/attachments?entity_type=${type}&entity_id=${ABSENT}`).set(as(role));
          expect(res.status, `${role} lit les fichiers d’une pièce « ${type} »`).toBe(autorises.includes(role) ? 200 : 403);
        }
      }
    }, 60_000);

    it('le dépôt joint un fichier à une réception, jamais à une pièce d’argent', async () => {
      expect((await joindre('depot_staff', 'reception')).status).toBe(201);
      for (const type of ['facture', 'avoir', 'facture_fournisseur', 'employe', 'tiers', 'depense', 'commande', 'devis']) {
        const res = await joindre('depot_staff', type);
        expect(res.status, type).toBe(403);
      }
      expect((await joindre('caissier', 'facture')).status).toBe(201);
      expect((await joindre('caissier', 'reception')).status).toBe(403);
      expect((await joindre('magasin_staff', 'devis')).status).toBe(201);
      expect((await joindre('caissier', 'devis')).status).toBe(403);
    });

    it('le téléchargement suit le type de la pièce', async () => {
      const jointe = await joindre('admin', 'facture');
      expect(jointe.status).toBe(201);
      for (const role of ROLES) {
        const res = await request(app).get(`/api/attachments/${jointe.body.data.id}/download`).set(as(role));
        expect(res.status, role).toBe(SALES.includes(role) ? 200 : 403);
      }
    });
  });
});
