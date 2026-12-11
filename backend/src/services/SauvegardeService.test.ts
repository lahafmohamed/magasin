import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import { createRoleFixtures, removeRoleFixtures, type RoleFixture } from '../test/roleFixtures';
import { lireEtatSauvegarde } from './SauvegardeService';

const dossier = mkdtempSync(path.join(tmpdir(), 'sauvegarde-'));
const ecrire = (nom: string, contenu: unknown) => {
  const fichier = path.join(dossier, nom);
  writeFileSync(fichier, typeof contenu === 'string' ? contenu : JSON.stringify(contenu));
  return fichier;
};
const MAINTENANT = new Date('2026-11-28T14:30:00Z');

describe('lireEtatSauvegarde (lot 28-A)', () => {
  it('passage réussi, copie hors serveur récente : ok, pas en retard', async () => {
    const fichier = ecrire('ok.json', {
      client: 'acme',
      derniere_tentative: '2026-11-28T14:00:02+00:00',
      succes: true,
      etape_en_echec: null,
      derniere_reussie: '2026-11-28T14:00:05+00:00',
      derniere_hors_serveur: '2026-11-28T14:00:09+00:00',
    });
    await expect(lireEtatSauvegarde(fichier, MAINTENANT)).resolves.toEqual({
      etat: 'ok',
      derniere_tentative: '2026-11-28T14:00:02.000Z',
      derniere_sauvegarde: '2026-11-28T14:00:05.000Z',
      derniere_copie_hors_serveur: '2026-11-28T14:00:09.000Z',
      etape_en_echec: null,
      en_retard: false,
    });
  });

  it('envoi en échec : la copie hors serveur date d’avant, l’étape est dite', async () => {
    const fichier = ecrire('echec.json', {
      derniere_tentative: '2026-11-28T14:00:02+00:00',
      succes: false,
      etape_en_echec: 'envoi',
      derniere_reussie: '2026-11-28T14:00:05+00:00',
      derniere_hors_serveur: '2026-11-28T09:00:09+00:00',
    });
    const etat = await lireEtatSauvegarde(fichier, MAINTENANT);
    expect(etat).toMatchObject({ etat: 'echec', etape_en_echec: 'envoi', en_retard: true });
  });

  it('jamais copiée hors du serveur : en retard même si le dump local est récent', async () => {
    const fichier = ecrire('local.json', {
      succes: false,
      etape_en_echec: 'copie hors serveur',
      derniere_reussie: '2026-11-28T14:00:05+00:00',
      derniere_hors_serveur: null,
    });
    await expect(lireEtatSauvegarde(fichier, MAINTENANT)).resolves.toMatchObject({
      derniere_copie_hors_serveur: null,
      en_retard: true,
    });
  });

  it('sans fichier, fichier absent ou illisible : inconnu, jamais « ok »', async () => {
    for (const fichier of [undefined, path.join(dossier, 'absent.json'), ecrire('casse.json', '{ pas du json')]) {
      await expect(lireEtatSauvegarde(fichier, MAINTENANT)).resolves.toMatchObject({ etat: 'inconnu', en_retard: true });
    }
  });
});

describe('GET /api/health/sauvegarde', () => {
  let fixtures: RoleFixture[] = [];
  const tokens = new Map<string, string>();

  beforeAll(async () => {
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const res = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      tokens.set(f.role, res.body.data.token);
    }
  });
  afterAll(async () => {
    await removeRoleFixtures(fixtures);
  });

  it('refuse un appel sans session', async () => {
    const res = await request(app).get('/api/health/sauvegarde');
    expect(res.status).toBe(401);
  });

  it('admin : lit l’état (inconnu sans BACKUP_STATUS_FILE)', async () => {
    const previous = process.env.BACKUP_STATUS_FILE;
    delete process.env.BACKUP_STATUS_FILE;
    try {
      const res = await request(app).get('/api/health/sauvegarde').set('Authorization', `Bearer ${tokens.get('admin')}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ etat: 'inconnu', en_retard: true });
    } finally {
      if (previous !== undefined) process.env.BACKUP_STATUS_FILE = previous;
    }
  });

  it('tout autre rôle, gérant compris : refusé', async () => {
    for (const role of ['manager', 'caissier', 'magasin_staff', 'depot_staff', 'viewer']) {
      const res = await request(app).get('/api/health/sauvegarde').set('Authorization', `Bearer ${tokens.get(role)}`);
      expect(res.status, role).toBe(403);
    }
  });
});
