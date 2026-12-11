import { useCallback } from 'react';
import { toast } from 'sonner';
import { getErrorMessage } from '../utils/errors';

export interface ExportColumn {
  key: string;
  label: string;
}

/**
 * Neutralize CSV/Excel formula injection: a cell whose text starts with = + - @
 * (or a leading tab/CR that shifts the first visible char) is executed as a
 * formula by Excel/Sheets. Prefix a single quote so it's rendered as literal
 * text. Applied to every string cell — user-entered names/notes reach exports.
 */
function sanitizeCell<T>(value: T): T | string {
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(value)) {
    return `'${value}`;
  }
  return value;
}

/** Lignes de la feuille : une par élément, une colonne par libellé, cellules neutralisées. */
export function lignesExport<T extends Record<string, any>>(
  data: T[],
  columns: ExportColumn[]
): Record<string, unknown>[] {
  return data.map(item => {
    const row: Record<string, unknown> = {};
    columns.forEach(col => {
      let value: unknown = item[col.key];
      if (typeof value === 'number') {
        value = Math.round(value * 100) / 100;
      }
      if (value instanceof Date) {
        value = value.toLocaleDateString('fr-FR');
      }
      if (value === null || value === undefined) {
        value = '';
      }
      row[col.label] = sanitizeCell(value);
    });
    return row;
  });
}

/**
 * Export Excel. `xlsx` (≈ 400 Ko) n'est chargé qu'au premier export : il ne pèse
 * plus sur le premier affichage de l'application.
 */
export function useExportExcel() {
  const exportToExcel = useCallback(async <T extends Record<string, any>>(
    data: T[],
    columns: ExportColumn[],
    filename: string
  ): Promise<void> => {
    if (!data || data.length === 0) {
      toast.error('Rien à exporter : la liste est vide.');
      return;
    }

    let XLSX: typeof import('xlsx');
    try {
      XLSX = await import('xlsx');
    } catch (error) {
      // Morceau introuvable (coupure réseau, nouvelle version déployée) : le message
      // du navigateur est en anglais, on dit ce qui s'est passé.
      console.error('Export error:', error);
      toast.error('Impossible de charger l’export Excel. Vérifiez la connexion, puis réessayez.');
      return;
    }

    try {
      const rows = lignesExport(data, columns);
      const worksheet = XLSX.utils.json_to_sheet(rows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Export');

      // Auto-fit column widths
      const colWidths = columns.map(col => ({
        wch: Math.max(col.label.length * 2, 12),
      }));
      worksheet['!cols'] = colWidths;

      const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${filename}-${new Date().toISOString().slice(0, 10)}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success('Fichier Excel téléchargé');
    } catch (error) {
      console.error('Export error:', error);
      toast.error(getErrorMessage(error, 'Impossible d’exporter en Excel. Réessayez.'));
    }
  }, []);

  return { exportToExcel };
}
