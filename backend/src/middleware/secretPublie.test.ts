import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SECRETS_PUBLIES_SHA256, secretPublie } from './auth';

/** Lot 28-J : un secret JWT publié est refusé au démarrage (par empreinte). */
describe('secretPublie (lot 28-J)', () => {
  it('reconnaît un secret par son empreinte, sans connaître sa valeur', () => {
    const secret = 'un-secret-de-test-assez-long-pour-etre-realiste-1234';
    const empreinte = createHash('sha256').update(secret).digest('hex');
    expect(secretPublie(secret, [empreinte])).toBe(true);
    expect(secretPublie(`${secret}x`, [empreinte])).toBe(false);
  });

  it('l’ancien secret de l’historique git est dans la liste ; le secret de test ne l’est pas', () => {
    expect(SECRETS_PUBLIES_SHA256).toContain('ac25d4bdfd8ddcbb56ac881c32a51bdf17902994ef844e43c092e10a91ccc166');
    expect(secretPublie(process.env.JWT_SECRET as string)).toBe(false);
  });
});
