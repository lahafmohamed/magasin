import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';
import { redactSensitive, sourceDe } from './AuditService';

/**
 * Lot 26-A2 (défauts D4, D5, D6 de la fiche 26) : stock, prix, droits et
 * remises laissent leur ligne au journal, avec l'avant et l'après, dans la
 * transaction du geste. Un geste refusé ne laisse rien.
 */
describe('Avant et après : stock, prix, droits, remises (lot 26-A2)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  let cookie: string;
  let adminId: number;
  let produitId: number;
  let reference: string;
  let tiersId: number;
  let fixtures: RoleFixture[] = [];
  const factures: number[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });

  const lignes = async (table: string, recordId: number, action: string) => {
    const { rows } = await pool.query(
      `SELECT * FROM audit_log WHERE table_name = $1 AND record_id = $2 AND action = $3 ORDER BY id`,
      [table, recordId, action]
    );
    return rows;
  };

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    cookie = (login.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('auth_token='))!.split(';')[0];
    produitId = await TestDB.createTestProduct({ reference: `TAA${suffix}`, nom: `Souris traces ${suffix}`, prix_vente: 5000, stock: 30 });
    reference = (await pool.query('SELECT reference FROM produits WHERE id = $1', [produitId])).rows[0].reference;
    tiersId = await TestDB.createTestClient({ nom: `Client remise ${suffix}` });
    fixtures = await createRoleFixtures();
  });

  afterAll(async () => {
    await TestDB.deleteInvoicesByIds(factures);
    const { rows } = await pool.query('SELECT id FROM factures WHERE tiers_id = $1', [tiersId]);
    await TestDB.deleteInvoicesByIds(rows.map((r) => r.id));
    await removeRoleFixtures(fixtures);
    await pool.end();
  });

  it('D5 prix : 5 000 → 4 500, l’ancien prix est gardé, la pièce est la référence', async () => {
    const res = await request(app).put(`/api/produits/${produitId}`).set(auth()).send({ prix_vente: 4500 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [l] = await lignes('produits', produitId, 'changer_prix');
    expect(l.user_id).toBe(adminId);
    expect(l.document_numero).toBe(reference);
    expect(Number(l.old_values.prix_vente)).toBe(5000);
    expect(Number(l.new_values.prix_vente)).toBe(4500);
    // Seul ce qui a changé : ni nom ni catégorie recopiés.
    expect(Object.keys(l.new_values)).toEqual(['prix_vente']);
    expect(l.source).toBe('api');

    // Un nom changé sans prix : « update », pas « changer_prix ».
    await request(app).put(`/api/produits/${produitId}`).set(auth()).send({ nom: `Souris sans fil ${suffix}` }).expect(200);
    const [nom] = await lignes('produits', produitId, 'update');
    expect(nom.old_values.nom).toBe(`Souris traces ${suffix}`);
    expect(nom.new_values.nom).toBe(`Souris sans fil ${suffix}`);
  });

  it('D5 stock : retrait pour casse — stock avant → après, motif, valeur, boutique', async () => {
    const res = await request(app).post(`/api/produits/${produitId}/mouvements`).set(auth()).send({
      type_mouvement: 'perte', quantite: -2, motif_code: 'casse', raison: 'Tombée du rayon',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [l] = await lignes('produits', produitId, 'perte');
    expect(l.old_values.stock).toBe(30);
    expect(l.new_values.stock).toBe(28);
    expect(l.new_values.quantite).toBe(-2);
    expect(l.new_values.motif_code).toBe('casse');
    expect(l.motif).toBe('Casse : Tombée du rayon');
    expect(Number(l.montant)).toBe(-2000); // 2 × CMP 1 000, la valeur du mouvement
    expect(l.document_numero).toBe(reference);
    const { rows: [loc] } = await pool.query(
      'SELECT m.id FROM magasins m JOIN stock_locations sl ON sl.id = m.location_id WHERE sl.id = $1',
      [l.old_values.location_id]
    );
    expect(l.magasin_id).toBe(loc ? loc.id : null);
  });

  it('un geste refusé ne laisse aucune ligne (la trace est dans la transaction)', async () => {
    const avant = (await pool.query('SELECT count(*)::int AS n FROM audit_log WHERE table_name = $1 AND record_id = $2', ['produits', produitId])).rows[0].n;
    const res = await request(app).post(`/api/produits/${produitId}/mouvements`).set(auth()).send({
      type_mouvement: 'perte', quantite: -500, motif_code: 'vol',
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const apres = (await pool.query('SELECT count(*)::int AS n FROM audit_log WHERE table_name = $1 AND record_id = $2', ['produits', produitId])).rows[0].n;
    expect(apres).toBe(avant);
  });

  it('D4 remise : chaque ligne garde prix catalogue, prix vendu et remise', async () => {
    const res = await request(app).post('/api/factures').set(auth()).send({
      tiers_id: tiersId,
      lignes: [{ produit_id: produitId, quantite: 2, prix_unitaire: 4000 }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    factures.push(res.body.data.id);
    const [l] = await lignes('factures', res.body.data.id, 'create');
    expect(l.document_numero).toBe(res.body.data.numero_facture);
    expect(Number(l.montant)).toBe(8000);
    expect(l.new_values.lignes).toEqual([
      expect.objectContaining({ produit_id: produitId, reference, quantite: 2, prix_catalogue: 4500, prix_vendu: 4000, remise: 1000, total: 8000 }),
    ]);
    expect(l.new_values.remise_lignes).toBe(1000);
  });

  it('D5 facture supprimée : l’avant complet, lignes comprises', async () => {
    const vente = await request(app).post('/api/factures').set(auth()).send({
      tiers_id: tiersId,
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 4500 }],
    });
    expect(vente.status, JSON.stringify(vente.body)).toBe(201);
    const id = vente.body.data.id;
    factures.push(id);
    const sup = await request(app).delete(`/api/factures/${id}`).set(auth()).send({ restaurer_stock: true });
    expect(sup.status, JSON.stringify(sup.body)).toBe(200);
    const [l] = await lignes('factures', id, 'delete');
    expect(l.document_numero).toBe(vente.body.data.numero_facture);
    expect(l.old_values.total).toBe(4500);
    expect(l.old_values.statut).toBe('en_attente');
    expect(l.old_values.lignes).toEqual([expect.objectContaining({ produit_id: produitId, quantite: 1, prix_vendu: 4500 })]);
    expect(l.new_values.stock_restaure).toBe(true);
  });

  it('D5 pièce jointe supprimée : nom du fichier et pièce, jamais le contenu', async () => {
    const vente = await request(app).post('/api/factures').set(auth()).send({
      tiers_id: tiersId,
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 4500 }],
    });
    factures.push(vente.body.data.id);
    const pj = await request(app).post('/api/attachments').set(auth()).send({
      entity_type: 'facture', entity_id: vente.body.data.id, filename: 'bon-signe.pdf', mime_type: 'application/pdf',
      contenu_base64: Buffer.from('%PDF-1.4 bon signé').toString('base64'),
    });
    expect(pj.status, JSON.stringify(pj.body)).toBe(201);
    await request(app).delete(`/api/attachments/${pj.body.data.id}`).set(auth()).expect(200);
    const [l] = await lignes('attachments', pj.body.data.id, 'delete');
    expect(l.document_numero).toBe(vente.body.data.numero_facture);
    expect(l.old_values).toMatchObject({ piece: 'facture', piece_id: vente.body.data.id, fichier: 'bon-signe.pdf', type: 'application/pdf' });
    expect(JSON.stringify(l.old_values)).not.toContain('PDF-1.4');
  });

  it('D5 + D6 droits : rôle par son nom, « mot de passe remis » lisible, sessions coupées', async () => {
    const cible = fixtures.find((f) => f.role === 'caissier')!;
    const session = await request(app).post('/api/auth/login').send({ username: cible.username, password: cible.password });
    expect(session.status).toBe(200);
    const { rows: [role] } = await pool.query("SELECT id FROM roles WHERE nom = 'magasin_staff'");

    const res = await request(app).put(`/api/admin/users/${cible.id}`).set(auth()).send({
      role_id: role.id, password: 'NouveauMotDePasse1',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [l] = await lignes('utilisateurs', cible.id, 'changer_role');
    expect(l.old_values.role).toBe('caissier');
    expect(l.new_values.role).toBe('magasin_staff');
    expect(l.new_values.mot_de_passe_remis).toBe(true);
    expect(l.new_values.sessions_revoquees).toBeGreaterThanOrEqual(1);
    expect(l.document_numero).toBe(cible.username);
    expect(JSON.stringify(l.new_values)).not.toContain('NouveauMotDePasse1');

    // Fiche inconnue : 404, rien d'écrit.
    const inconnu = await request(app).put('/api/admin/users/99999999').set(auth()).send({ actif: false });
    expect(inconnu.status).toBe(404);
  });

  it('droits : un compte créé porte son nom d’utilisateur comme numéro (il se cherche au Journal)', async () => {
    const username = `trace${suffix}`;
    const { rows: [role] } = await pool.query("SELECT id FROM roles WHERE nom = 'caissier'");
    const res = await request(app).post('/api/admin/users').set(auth()).send({
      username, password: 'MotDePasseSolide1!', nom_complet: 'Compte tracé', role_id: role.id,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    try {
      const [l] = await lignes('utilisateurs', res.body.data.id, 'create');
      expect(l.document_numero).toBe(username);
      expect(l.new_values.role).toBe('caissier');
      expect(JSON.stringify(l.new_values)).not.toContain('MotDePasseSolide1!');
    } finally {
      await pool.query('DELETE FROM user_location_roles WHERE utilisateur_id = $1', [res.body.data.id]);
      await pool.query('DELETE FROM user_sessions WHERE utilisateur_id = $1', [res.body.data.id]);
      await pool.query('DELETE FROM utilisateurs WHERE id = $1', [res.body.data.id]);
    }
  });

  it('droits : révoquer les sessions d’un compte laisse sa ligne', async () => {
    const cible = fixtures.find((f) => f.role === 'viewer')!;
    await request(app).post('/api/auth/login').send({ username: cible.username, password: cible.password }).expect(200);
    await request(app).post(`/api/auth/revoke-all-sessions/${cible.id}`).set(auth()).expect(200);
    const [l] = await lignes('utilisateurs', cible.id, 'revoquer_sessions');
    expect(l.user_id).toBe(adminId);
    expect(l.new_values.sessions_revoquees).toBeGreaterThanOrEqual(1);
  });

  it('droits : un mot de passe changé par son titulaire est tracé, sans le mot de passe', async () => {
    const cible = fixtures.find((f) => f.role === 'depot_staff')!;
    const login = await request(app).post('/api/auth/login').send({ username: cible.username, password: cible.password });
    const res = await request(app)
      .put('/api/auth/change-password')
      .set({ Authorization: `Bearer ${login.body.data.token}` })
      .send({ currentPassword: cible.password, newPassword: 'AutreMotDePasse9' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [l] = await lignes('utilisateurs', cible.id, 'changer_mot_de_passe');
    expect(l.user_id).toBe(cible.id);
    expect(l.new_values.mot_de_passe_change).toBe(true);
    expect(JSON.stringify(l.new_values)).not.toContain('AutreMotDePasse9');
  });

  it('source : « ecran » par le cookie de l’écran, « api » par un jeton', async () => {
    await request(app).put(`/api/produits/${produitId}`).set('Cookie', cookie).send({ stock_min: 7 }).expect(200);
    const rows = await lignes('produits', produitId, 'update');
    expect(rows[rows.length - 1].source).toBe('ecran');
    expect(rows[rows.length - 1].new_values).toEqual({ stock_min: 7 });
    expect(sourceDe({ headers: { authorization: 'Bearer x' } } as any)).toBe('api');
    expect(sourceDe(undefined)).toBe('ecran');
  });

  it('D6 : un oui/non n’est pas masqué, une valeur sensible l’est toujours', () => {
    expect(redactSensitive({ mot_de_passe_remis: true, password_changed: false })).toEqual({ mot_de_passe_remis: true, password_changed: false });
    expect(redactSensitive({ password: 'x', nested: { token: 'y' } })).toEqual({ password: '[REDACTED]', nested: { token: '[REDACTED]' } });
    // Lot 19-A : une date lue en base (objet Date) s'écrit en date, jamais en `{}`.
    expect(redactSensitive({ archive_le: new Date('2026-12-01T09:30:00Z'), credit_bloque_le: null })).toEqual({
      archive_le: '2026-12-01T09:30:00.000Z',
      credit_bloque_le: null,
    });
  });

  it('une seule écriture du journal : ni logAudit, ni middleware audit(), ni INSERT direct', () => {
    const racine = path.resolve(__dirname, '..');
    const fautifs: string[] = [];
    const parcourir = (dir: string) => {
      for (const nom of fs.readdirSync(dir)) {
        const complet = path.join(dir, nom);
        if (fs.statSync(complet).isDirectory()) { parcourir(complet); continue; }
        if (!nom.endsWith('.ts') || nom.endsWith('.test.ts')) continue;
        const texte = fs.readFileSync(complet, 'utf8');
        const relatif = path.relative(racine, complet).replace(/\\/g, '/');
        if (/INSERT INTO audit_log/.test(texte) && relatif !== 'services/AuditService.ts') fautifs.push(`${relatif} : INSERT direct`);
        if (/\blogAudit\b/.test(texte)) fautifs.push(`${relatif} : logAudit`);
        if (/middleware\/audit['"]/.test(texte)) fautifs.push(`${relatif} : middleware audit`);
      }
    };
    parcourir(racine);
    expect(fautifs).toEqual([]);
    expect(fs.existsSync(path.join(racine, 'middleware', 'audit.ts'))).toBe(false);
  });
});
