import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { SCANNER, useScanner } from './useScanner';

/**
 * Lot 07-D : la douchette est reconnue à son rythme (≥ 6 caractères à moins
 * de 50 ms d'écart, puis Entrée), jamais une frappe humaine rapide.
 */

const reglages = { ...SCANNER };
let horloge = 0;

/** Frappe une touche `ecart` ms après la précédente ; un caractère non neutralisé entre dans le champ. */
function touche(cible: HTMLElement, key: string, ecart: number, extra: KeyboardEventInit = {}): KeyboardEvent {
  horloge += ecart;
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
  cible.dispatchEvent(ev);
  if (!ev.defaultPrevented && key.length === 1 && cible instanceof HTMLInputElement) cible.value += key;
  return ev;
}

function rafale(cible: HTMLElement, texte: string, ecart: number): KeyboardEvent[] {
  return [...texte].map((c, i) => touche(cible, c, i === 0 ? 1000 : ecart));
}

describe('useScanner', () => {
  let input: HTMLInputElement;
  let bouton: HTMLButtonElement;

  beforeEach(() => {
    horloge = 0;
    SCANNER.maintenant = () => horloge;
    input = document.createElement('input');
    input.value = '1';
    bouton = document.createElement('button');
    document.body.append(input, bouton);
  });

  afterEach(() => {
    Object.assign(SCANNER, reglages);
    input.remove();
    bouton.remove();
  });

  it('une rafale dans un champ : le code part, l’Entrée est avalée et le champ retrouve sa valeur', () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    const surInput = vi.fn();
    input.addEventListener('input', surInput);

    rafale(input, '37000000', 12);
    expect(input.value).toBe('137000000');
    const entree = touche(input, 'Enter', 15);

    expect(onScan).toHaveBeenCalledWith('37000000');
    expect(entree.defaultPrevented).toBe(true);
    expect(input.value).toBe('1');
    expect(surInput).toHaveBeenCalled();
  });

  it('frappe humaine rapide (80 ms entre deux touches) : rien n’est pris pour un scan', () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    rafale(input, '12345678', 80);
    const entree = touche(input, 'Enter', 80);
    expect(onScan).not.toHaveBeenCalled();
    expect(entree.defaultPrevented).toBe(false);
    expect(input.value).toBe('112345678');
  });

  it('une seule pause humaine au milieu suffit à écarter la rafale', () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    rafale(input, '1234', 10);
    touche(input, '5', 120);
    for (const c of '678') touche(input, c, 10);
    touche(input, 'Enter', 10);
    // « 5678 » après la pause : 4 caractères seulement.
    expect(onScan).not.toHaveBeenCalled();
  });

  it('moins de 6 caractères, ou une Entrée trop tardive : pas de scan', () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    rafale(input, '12345', 10);
    touche(input, 'Enter', 10);
    rafale(input, '123456', 10);
    touche(input, 'Enter', 200);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('une touche maintenue (répétition) n’est pas une rafale', () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    touche(input, '0', 1000);
    for (let i = 0; i < 8; i += 1) touche(input, '0', 30, { repeat: true });
    touche(input, 'Enter', 30);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('hors d’un champ : les caractères après le premier sont neutralisés (pas de raccourci à une touche)', () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    const evs = rafale(bouton, 'GF1234', 8);
    expect(evs[0].defaultPrevented).toBe(false);
    expect(evs.slice(1).every((e) => e.defaultPrevented)).toBe(true);
    const entree = touche(bouton, 'Enter', 8);
    expect(entree.defaultPrevented).toBe(true);
    expect(onScan).toHaveBeenCalledWith('GF1234');
  });

  it('Maj (code en majuscules) ne coupe pas la rafale', () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    touche(input, 'Shift', 1000, { shiftKey: true });
    touche(input, 'P', 5, { shiftKey: true });
    for (const c of '-00001') touche(input, c, 5);
    touche(input, 'Enter', 5);
    expect(onScan).toHaveBeenCalledWith('P-00001');
  });

  it('une cible ignorée (le champ de scan) est laissée à son propre gestionnaire', () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan, { ignorer: (t) => t === input }));
    rafale(input, '37000000', 5);
    const entree = touche(input, 'Enter', 5);
    expect(onScan).not.toHaveBeenCalled();
    expect(entree.defaultPrevented).toBe(false);
  });

  it('les seuils se règlent', () => {
    SCANNER.ecartMaxMs = 100;
    SCANNER.longueurMin = 8;
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    rafale(input, '1234567', 80);
    touche(input, 'Enter', 80);
    expect(onScan).not.toHaveBeenCalled();
    rafale(input, '12345678', 80);
    touche(input, 'Enter', 80);
    expect(onScan).toHaveBeenCalledWith('12345678');
  });
});
