import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { caisseMagasinService } from './CaisseMagasinService';
import { userLocationIds } from '../middleware/permissions';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';

/**
 * Lot 13-C : une seule affectation, un seul écran.
 *
 * B2 (fiche 13) : « Affectations » écrivait `utilisateur_locations`, la fiche
 * utilisateur `user_location_roles`, la caisse lisait l'union — un vendeur
 * « passé » de MAG-1 à MAG-2 gardait MAG-1 ; le défaut n'était jamais écrit.
 * Désormais : la fiche utilisateur seule, une table, un défaut au plus.
 */
describe('Une seule affectation (lot 13-C)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let adminToken: string;
  const tokens: Record<string, string> = {};
  let fixtures: RoleFixture[] = [];
  const sites: Record<'A' | 'B' | 'D', number> = { A: 0, B: 0, D: 0 };
  const caisses: Record<'A' | 'B', number> = { A: 0, B: 0 };
  const crees: number[] = [];
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const fixture = (role: string) => fixtures.find((f) => f.role === role)!;

  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    for (const [cle, type] of [['A', 'magasin'], ['B', 'magasin'], ['D', 'depot']] as const) {
      const { rows } = await pool.query(
        `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, $3, true) RETURNING id`,
        [`AF${cle}-${suffix}`.slice(0, 20), `Site ${cle} affectation ${suffix}`, type]
      );
      sites[cle] = rows[0].id;
    }
    for (const cle of ['A', 'B'] as const) {
      caisses[cle] = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [sites[cle]])).rows[0].id;
    }
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      tokens[f.role] = (await request(app).post('/api/auth/login').send({ username: f.username, password: f.password })).body.data.token;
    }
  });

  afterAll(async () => {
    try {
      const ids = [...crees, ...fixtures.map((f) => f.id)];
      await pool.query('DELETE FROM user_location_roles WHERE utilisateur_id = ANY($1::int[])', [ids]);
      for (const id of crees) {
        await pool.query('DELETE FROM user_sessions WHERE utilisateur_id = $1', [id]);
        await pool.query('DELETE FROM utilisateurs WHERE id = $1', [id]);
      }
      await removeRoleFixtures(fixtures);
      const lieux = Object.values(sites).filter(Boolean);
      await pool.query('DELETE FROM magasins WHERE location_id = ANY($1::int[])', [lieux]);
      await pool.query('DELETE FROM stock_locations WHERE id = ANY($1::int[])', [lieux]);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  const affectations = async (userId: number) =>
    (
      await pool.query(
        'SELECT location_id, est_defaut FROM user_location_roles WHERE utilisateur_id = $1 ORDER BY location_id',
        [userId]
      )
    ).rows.map((r) => [Number(r.location_id), r.est_defaut]);
  const majFiche = (userId: number, body: Record<string, unknown>) =>
    request(app).put(`/api/admin/users/${userId}`).set(auth(adminToken)).send(body);

  it('la fiche utilisateur crée les affectations et le défaut choisi', async () => {
    const res = await request(app)
      .post('/api/admin/users')
      .set(auth(adminToken))
      .send({
        username: `aff-${suffix}`,
        password: 'Affectation-Forte-2026!',
        role_id: (await pool.query("SELECT id FROM roles WHERE nom = 'magasin_staff'")).rows[0].id,
        location_ids: [sites.A, sites.B],
        location_defaut_id: sites.B,
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    crees.push(res.body.data.id);
    expect(await affectations(res.body.data.id)).toEqual([
      [sites.A, false],
      [sites.B, true],
    ]);

    const liste = await request(app).get('/api/admin/users?limit=100').set(auth(adminToken));
    const ligne = liste.body.data.find((u: { id: number }) => u.id === res.body.data.id);
    expect(ligne.location_defaut_id).toBe(sites.B);
    expect(ligne.locations[0]).toMatchObject({ id: sites.B, est_defaut: true });
  });

  it('un défaut hors des emplacements cochés, ou un emplacement inconnu : 422, rien n’est écrit', async () => {
    const vendeur = fixture('magasin_staff');
    expect((await majFiche(vendeur.id, { location_ids: [sites.A] })).status).toBe(200);
    const avant = await affectations(vendeur.id);

    const horsListe = await majFiche(vendeur.id, { location_ids: [sites.A], location_defaut_id: sites.B });
    expect(horsListe.status).toBe(422);
    expect(horsListe.body.code).toBe('DEFAUT_HORS_AFFECTATIONS');
    expect(horsListe.body.error).toMatch(/doit faire partie des emplacements cochés/);

    const seulDefaut = await majFiche(vendeur.id, { location_defaut_id: sites.B });
    expect(seulDefaut.status).toBe(422);

    const inconnu = await majFiche(vendeur.id, { location_ids: [sites.A, 999999] });
    expect(inconnu.status).toBe(422);
    expect(inconnu.body.code).toBe('EMPLACEMENT_INCONNU');

    expect(await affectations(vendeur.id)).toEqual(avant);
  });

  it('B2 rejoué : le vendeur passé de MAG-A à MAG-B ne garde pas MAG-A (caisse, droits)', async () => {
    const vendeur = fixture('magasin_staff');
    expect((await majFiche(vendeur.id, { location_ids: [sites.A] })).status).toBe(200);
    expect((await majFiche(vendeur.id, { location_ids: [sites.B] })).status).toBe(200);
    // Le défaut MAG-A n'est plus coché : le premier coché le remplace.
    expect(await affectations(vendeur.id)).toEqual([[sites.B, true]]);

    const caissesVues = await request(app).get('/api/caisse/magasins').set(auth(tokens.magasin_staff));
    expect(caissesVues.status).toBe(200);
    const ids = caissesVues.body.data.map((m: { id: number }) => m.id);
    expect(ids).toContain(caisses.B);
    expect(ids).not.toContain(caisses.A);
    expect(await caisseMagasinService.getUserMagasinRole(vendeur.id, caisses.A)).toBe('none');
    expect(await caisseMagasinService.getUserMagasinRole(vendeur.id, caisses.B)).toBe('magasin_staff');
  });

  it('le défaut est gardé tant qu’il reste coché, et se change seul sur la fiche', async () => {
    const vendeur = fixture('magasin_staff');
    expect((await majFiche(vendeur.id, { location_ids: [sites.A, sites.B] })).status).toBe(200);
    expect(await affectations(vendeur.id)).toEqual([
      [sites.A, false],
      [sites.B, true],
    ]);
    expect((await majFiche(vendeur.id, { location_defaut_id: sites.A })).status).toBe(200);
    expect(await affectations(vendeur.id)).toEqual([
      [sites.A, true],
      [sites.B, false],
    ]);
    // Un nom changé sans toucher aux emplacements ne les modifie pas.
    expect((await majFiche(vendeur.id, { nom_complet: 'Awa Yopougon' })).status).toBe(200);
    expect(await affectations(vendeur.id)).toEqual([
      [sites.A, true],
      [sites.B, false],
    ]);
  });

  it('un seul défaut par utilisateur, garanti par la base', async () => {
    const vendeur = fixture('magasin_staff');
    await expect(
      pool.query('UPDATE user_location_roles SET est_defaut = true WHERE utilisateur_id = $1', [vendeur.id])
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('/auth/me dit où l’on travaille ; l’admin travaille partout', async () => {
    const me = await request(app).get('/api/auth/me').set(auth(tokens.magasin_staff));
    expect(me.status).toBe(200);
    expect(me.body.data.tous_emplacements).toBe(false);
    expect(me.body.data.emplacement_defaut_id).toBe(sites.A);
    expect(me.body.data.emplacements.map((e: { id: number }) => e.id).sort()).toEqual([sites.A, sites.B].sort());

    const admin = await request(app).get('/api/auth/me').set(auth(adminToken));
    expect(admin.body.data.tous_emplacements).toBe(true);
    const tous = await userLocationIds({ id: admin.body.data.id, role: 'admin' });
    expect(tous).toEqual(expect.arrayContaining([sites.A, sites.B, sites.D]));
  });

  it('un compte dépôt affecté à une boutique n’y tient pas la caisse', async () => {
    const depot = fixture('depot_staff');
    expect((await majFiche(depot.id, { location_ids: [sites.D, sites.B], location_defaut_id: sites.D })).status).toBe(200);
    expect(await caisseMagasinService.getUserMagasinRole(depot.id, caisses.B)).toBe('none');
    expect(await userLocationIds({ id: depot.id, role: 'depot_staff' }, { type: 'depot' })).toEqual([sites.D]);
  });

  it('l’équipe d’un emplacement se lit côté emplacement (gérant, admin) ; l’ancien écran a disparu', async () => {
    const equipe = await request(app).get(`/api/stock-locations/${sites.B}/equipe`).set(auth(tokens.manager));
    expect(equipe.status).toBe(200);
    const noms = equipe.body.data.map((u: { username: string }) => u.username);
    expect(noms).toContain(fixture('magasin_staff').username);
    expect(noms).toContain(fixture('depot_staff').username);
    expect(equipe.body.data.find((u: { username: string }) => u.username === fixture('depot_staff').username).est_defaut).toBe(false);

    expect((await request(app).get(`/api/stock-locations/${sites.B}/equipe`).set(auth(tokens.magasin_staff))).status).toBe(403);
    expect((await request(app).get('/api/stock-locations/999999/equipe').set(auth(adminToken))).status).toBe(404);
    expect((await request(app).get('/api/user-location-assignments/users').set(auth(adminToken))).status).toBe(404);
    const table = await pool.query("SELECT to_regclass('public.utilisateur_locations') AS t");
    expect(table.rows[0].t).toBeNull();
  });
});
