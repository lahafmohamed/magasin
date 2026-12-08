/**
 * Exports CSV pour Excel français (lot 12-F, D8 de la fiche 12).
 *
 * - Séparateur point-virgule : avec la virgule, Excel français ouvrait tout le
 *   fichier dans une seule colonne.
 * - Un nombre (`typeof value === 'number'`) s'écrit nu, avec une virgule
 *   décimale : Excel le lit comme un nombre, une perte de « -72000 » reste
 *   additionnable. Les appelants passent donc `Number(…)` pour un montant ou une
 *   quantité (une valeur NUMERIC arrive de l'API en texte). Références,
 *   codes-barres et téléphones restent du texte : ils gardent leurs chiffres.
 * - Protection contre les formules : Excel exécute une cellule dont le texte
 *   commence par = + - @ (ou une tabulation, un retour chariot), même entre
 *   guillemets ; on la préfixe d'une apostrophe pour qu'elle reste du texte.
 *   Un texte qui n'est qu'un nombre (`/^-?\d+([.,]\d+)?$/`) n'est jamais
 *   préfixé : « -6 » n'est pas une formule.
 */
const NOMBRE = /^-?\d+([.,]\d+)?$/;

function escapeCell(value: unknown): string {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value).replace('.', ',') : '""';
  }
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s) && !NOMBRE.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Build CSV text from a header row and data rows (every cell properly escaped).
 */
export function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(escapeCell).join(';')];
  for (const row of rows) {
    lines.push(row.map(escapeCell).join(';'));
  }
  return lines.join('\r\n');
}

/**
 * Trigger a browser download of CSV content. Prepends a UTF-8 BOM so Excel
 * renders accented characters correctly.
 */
export function downloadCsv(filename: string, headers: string[], rows: unknown[][]): void {
  const csv = '﻿' + toCsv(headers, rows);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
