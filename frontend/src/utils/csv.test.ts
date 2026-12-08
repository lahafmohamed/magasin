import { describe, expect, it } from 'vitest';
import { toCsv } from './csv';

/**
 * Lot 12-F (D8 de la fiche 12) : une perte exportée devenait du texte (« '-72000 »),
 * et la virgule de séparation ouvrait tout le fichier en une colonne dans Excel
 * français. Point-virgule entre les cellules, virgule décimale pour les nombres ;
 * la protection contre les formules reste entière pour le texte.
 */
describe('toCsv (lot 12-F)', () => {
  const ligne = (cellules: unknown[]) => toCsv(['a'], [cellules]).split('\r\n')[1];

  it('sépare les cellules par un point-virgule (Excel français)', () => {
    expect(toCsv(['Produit', 'Quantité'], [['Huile', 3]])).toBe('"Produit";"Quantité"\r\n"Huile";3');
  });

  it('un nombre reste un nombre : jamais préfixé, virgule décimale', () => {
    expect(ligne([-72000])).toBe('-72000');
    expect(ligne([-6])).toBe('-6');
    expect(ligne([12000.5])).toBe('12000,5');
    expect(ligne([-3181.82])).toBe('-3181,82');
    expect(ligne([0])).toBe('0');
  });

  it('un texte qui n’est qu’un nombre n’est pas préfixé', () => {
    expect(ligne(['-72000'])).toBe('"-72000"');
    expect(ligne(['-6,5'])).toBe('"-6,5"');
  });

  it('un code-barres ou une référence garde ses chiffres tels quels', () => {
    expect(ligne(['6001234500012'])).toBe('"6001234500012"');
    expect(ligne(['00123'])).toBe('"00123"');
  });

  it('une formule reste neutralisée', () => {
    expect(ligne(['=SUM(1)'])).toBe(`"'=SUM(1)"`);
    expect(ligne(['+33 6 12'])).toBe(`"'+33 6 12"`);
    expect(ligne(['-2+3'])).toBe(`"'-2+3"`);
    expect(ligne(['@cmd'])).toBe(`"'@cmd"`);
  });

  it('un texte avec point-virgule, guillemet ou retour à la ligne reste dans sa cellule', () => {
    expect(ligne(['Casse; rayon 3'])).toBe('"Casse; rayon 3"');
    expect(ligne(['Écran "24"'])).toBe('"Écran ""24"""');
    expect(ligne(['a\nb'])).toBe('"a\nb"');
  });

  it('une valeur absente ou un nombre impossible donne une cellule vide', () => {
    expect(ligne([null])).toBe('""');
    expect(ligne([undefined])).toBe('""');
    expect(ligne([Number.NaN])).toBe('""');
  });
});
