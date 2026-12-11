import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const xlsx = vi.hoisted(() => ({
  utils: {
    json_to_sheet: vi.fn(() => ({})),
    book_new: vi.fn(() => ({})),
    book_append_sheet: vi.fn(),
  },
  write: vi.fn(() => new Uint8Array([1, 2, 3])),
}));
vi.mock('xlsx', () => xlsx);

import { toast } from 'sonner';
import { lignesExport, useExportExcel } from './useExportExcel';

const colonnes = [
  { key: 'nom', label: 'Nom' },
  { key: 'solde', label: 'Solde' },
];

describe('lignesExport', () => {
  it('neutralise une cellule qui commencerait une formule', () => {
    const lignes = lignesExport(
      [
        { nom: '=HYPERLINK("http://x")', solde: 1 },
        { nom: '+33 6', solde: 2 },
        { nom: '-1', solde: 3 },
        { nom: '@SUM(A1)', solde: 4 },
        { nom: '\tcaché', solde: 5 },
        { nom: 'Awa', solde: -12.3456 },
      ],
      colonnes
    );
    expect(lignes.map((l) => l.Nom)).toEqual([
      `'=HYPERLINK("http://x")`,
      `'+33 6`,
      `'-1`,
      `'@SUM(A1)`,
      `'\tcaché`,
      'Awa',
    ]);
    // Un nombre reste un nombre (négatif compris), arrondi à deux décimales.
    expect(lignes[5].Solde).toBe(-12.35);
  });

  it('écrit une cellule vide pour une valeur absente', () => {
    expect(lignesExport([{ nom: null, solde: undefined }], colonnes)).toEqual([{ Nom: '', Solde: '' }]);
  });
});

describe('useExportExcel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
  });

  it('refuse une liste vide sans charger xlsx', async () => {
    const { result } = renderHook(() => useExportExcel());
    await result.current.exportToExcel([], colonnes, 'contacts');
    expect(toast.error).toHaveBeenCalledWith('Rien à exporter : la liste est vide.');
    expect(xlsx.utils.json_to_sheet).not.toHaveBeenCalled();
  });

  it('charge xlsx au premier export et donne les lignes neutralisées', async () => {
    const clic = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { result } = renderHook(() => useExportExcel());
    await result.current.exportToExcel([{ nom: '=1+1', solde: 5 }], colonnes, 'contacts');
    expect(xlsx.utils.json_to_sheet).toHaveBeenCalledWith([{ Nom: `'=1+1`, Solde: 5 }]);
    expect(clic).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Fichier Excel téléchargé');
    clic.mockRestore();
  });
});
