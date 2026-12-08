import { describe, expect, it } from 'vitest';

/**
 * Une fenêtre (Dialog), un calendrier (Popover), une liste (Select) et un menu
 * (DropdownMenu) Radix se superposent grâce à une même pile de couches :
 * `react-dismissable-layer` rend la couche du dessus cliquable quand une
 * fenêtre coupe les clics du reste de la page, `react-focus-scope` tient le
 * focus. Deux copies font deux piles : le calendrier d'une fenêtre ne recevait
 * plus aucun clic (« Nouvelle dépense », acomptes, « Prolonger le devis »…).
 * Les versions des primitives doivent tirer la même copie de chacune.
 */
const lock = Object.values(
  import.meta.glob('../../package-lock.json', { query: '?raw', import: 'default', eager: true })
)[0] as string;
const paquets = Object.keys((JSON.parse(lock) as { packages: Record<string, unknown> }).packages);

describe('Radix : une seule pile de couches', () => {
  it.each(['@radix-ui/react-dismissable-layer', '@radix-ui/react-focus-scope'])(
    '%s n’existe qu’en une copie',
    (nom) => {
      expect(paquets.filter((p) => p.endsWith(`node_modules/${nom}`))).toEqual([`node_modules/${nom}`]);
    }
  );
});
