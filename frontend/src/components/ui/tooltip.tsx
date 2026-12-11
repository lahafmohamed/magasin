import * as React from 'react';
import { createPortal } from 'react-dom';
import { useInRouterContext, useLocation } from 'react-router-dom';

/**
 * Infobulle faite main, comme `tabs` et `checkbox` : `@radix-ui/react-tooltip`
 * ajouterait une copie à la pile de couches que surveille `radix-couches.test.ts`.
 *
 * - Rendue dans `body` en `position: fixed` : un parent `overflow-y-auto` (le
 *   rail) ne la rogne pas. Bornée à la fenêtre. À droite, elle s'écarte du
 *   panneau marqué `data-infobulle-bord` (le rail) plutôt que du seul
 *   déclencheur : elle ne chevauche pas le bord du rail.
 * - Focus clavier : tout de suite. Survol : après 400 ms, ou tout de suite
 *   quand une autre bulle est ouverte ou vient de se fermer (balayage du rail).
 *   Jamais au toucher ni sur un écran qui ne survole pas.
 * - WCAG 1.4.13 : le pointeur peut passer sur la bulle (100 ms de grâce) et
 *   elle reste tant qu'on la survole ; Échap la ferme. Elle se ferme aussi au
 *   départ du focus, au clic, quand son déclencheur défile et au changement de
 *   page.
 * - `aria-hidden` : le déclencheur porte déjà son nom (`aria-label` ou texte).
 *   Ne pas lui laisser de `title`, sinon deux bulles se superposent.
 * - Aucune animation : le geste revient des dizaines de fois par jour.
 */

type TooltipSide = 'right' | 'top' | 'bottom';

export interface TooltipProps {
  /** Texte de la bulle. */
  label: string;
  /** Seconde ligne atténuée (la rubrique d'une entrée du rail réduit). */
  hint?: string;
  side?: TooltipSide;
  /** `false` : le déclencheur reste tel quel, sans bulle. */
  enabled?: boolean;
  /** Un seul élément qui accepte une `ref` (lien, bouton). */
  children: React.ReactElement;
}

type TriggerProps = {
  ref?: React.Ref<HTMLElement>;
  onPointerEnter?: React.PointerEventHandler<HTMLElement>;
  onPointerLeave?: React.PointerEventHandler<HTMLElement>;
  onPointerDown?: React.PointerEventHandler<HTMLElement>;
  onFocus?: React.FocusEventHandler<HTMLElement>;
  onBlur?: React.FocusEventHandler<HTMLElement>;
};

const DELAI_SURVOL_MS = 400;
/** Une bulle fermée il y a moins de 300 ms : la suivante s'ouvre sans attendre. */
const ENCHAINEMENT_MS = 300;
/** Le temps de passer du déclencheur à la bulle. */
const GRACE_MS = 100;
const ECART = 8;
/** Depuis le bord du rail : le pointeur a moins de chemin à faire pendant la grâce. */
const ECART_BORD = 4;
const MARGE_FENETRE = 8;

/** État commun à toutes les bulles : une seule ouverte à la fois. */
const partage: {
  fermerOuverte: (() => void) | null;
  fermeeLe: number;
  modalite: 'clavier' | 'pointeur';
  suivi: boolean;
} = { fermerOuverte: null, fermeeLe: 0, modalite: 'clavier', suivi: false };

/**
 * Dernière façon d'interagir avec la page. Le navigateur dit `:focus-visible`,
 * mais pas jsdom : sans ce relevé, une bulle ne s'ouvrirait jamais au clavier
 * dans les tests, ou s'ouvrirait à chaque clic de souris.
 */
function suivreModalite() {
  if (partage.suivi || typeof document === 'undefined') return;
  partage.suivi = true;
  document.addEventListener(
    'keydown',
    () => {
      partage.modalite = 'clavier';
    },
    true
  );
  document.addEventListener(
    'pointerdown',
    () => {
      partage.modalite = 'pointeur';
    },
    true
  );
}

function focusAuClavier(el: Element): boolean {
  try {
    if (el.matches(':focus-visible')) return true;
  } catch {
    /* navigateur sans `:focus-visible` : la modalité tranche */
  }
  return partage.modalite === 'clavier';
}

/** Écran qui survole (souris, pavé). Sans `matchMedia` (jsdom), on suppose que oui. */
function peutSurvoler(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(hover: hover)').matches;
}

function borner(valeur: number, min: number, max: number): number {
  return Math.max(min, Math.min(valeur, max));
}

/** Monté le temps qu'une bulle est ouverte, et seulement sous un routeur. */
function FermerAuChangementDeRoute({ onChange }: { onChange: () => void }) {
  const { pathname } = useLocation();
  const initial = React.useRef(pathname);
  React.useEffect(() => {
    if (pathname !== initial.current) onChange();
  }, [pathname, onChange]);
  return null;
}

export function Tooltip({ label, hint, side = 'right', enabled = true, children }: TooltipProps) {
  const sousRouteur = useInRouterContext();
  const declencheurRef = React.useRef<HTMLElement | null>(null);
  const bulleRef = React.useRef<HTMLDivElement>(null);
  // Position du déclencheur quand la bulle a été placée : s'il bouge, elle se ferme.
  const ancre = React.useRef<{ top: number; left: number } | null>(null);
  const minuterieOuverture = React.useRef<number>();
  const minuterieFermeture = React.useRef<number>();
  const [survol, setSurvol] = React.useState(false);
  const [focus, setFocus] = React.useState(false);
  const [coords, setCoords] = React.useState<{ top: number; left: number } | null>(null);
  const ouverte = enabled && (survol || focus);

  React.useEffect(() => suivreModalite(), []);

  const annulerMinuteries = React.useCallback(() => {
    window.clearTimeout(minuterieOuverture.current);
    window.clearTimeout(minuterieFermeture.current);
  }, []);

  const fermer = React.useCallback(() => {
    annulerMinuteries();
    setSurvol(false);
    setFocus(false);
  }, [annulerMinuteries]);

  const fermerApresGrace = React.useCallback(() => {
    annulerMinuteries();
    minuterieFermeture.current = window.setTimeout(() => setSurvol(false), GRACE_MS);
  }, [annulerMinuteries]);

  const garderOuverte = React.useCallback(() => window.clearTimeout(minuterieFermeture.current), []);

  React.useEffect(() => annulerMinuteries, [annulerMinuteries]);

  // Désactivée (rail ré-agrandi) : rien ne doit rester armé pour plus tard.
  React.useEffect(() => {
    if (!enabled) fermer();
  }, [enabled, fermer]);

  React.useEffect(() => {
    if (!ouverte) return;
    if (partage.fermerOuverte && partage.fermerOuverte !== fermer) partage.fermerOuverte();
    partage.fermerOuverte = fermer;
    return () => {
      if (partage.fermerOuverte === fermer) partage.fermerOuverte = null;
      partage.fermeeLe = Date.now();
    };
  }, [ouverte, fermer]);

  const placer = React.useCallback(() => {
    const declencheur = declencheurRef.current;
    const bulle = bulleRef.current;
    if (!declencheur || !bulle) return;
    const r = declencheur.getBoundingClientRect();
    ancre.current = { top: r.top, left: r.left };
    const largeur = bulle.offsetWidth;
    const hauteur = bulle.offsetHeight;
    const fenetreL = document.documentElement.clientWidth || window.innerWidth;
    const fenetreH = document.documentElement.clientHeight || window.innerHeight;
    let top: number;
    let left: number;
    if (side === 'right') {
      const bord = declencheur.closest('[data-infobulle-bord]')?.getBoundingClientRect();
      left = bord ? Math.max(r.right, bord.right) + ECART_BORD : r.right + ECART;
      top = r.top + (r.height - hauteur) / 2;
    } else {
      left = r.left + (r.width - largeur) / 2;
      const dessus = r.top - ECART - hauteur;
      const dessous = r.bottom + ECART;
      if (side === 'top') top = dessus >= MARGE_FENETRE ? dessus : dessous;
      else top = dessous + hauteur <= fenetreH - MARGE_FENETRE ? dessous : dessus;
    }
    const suivant = {
      top: Math.round(borner(top, MARGE_FENETRE, fenetreH - hauteur - MARGE_FENETRE)),
      left: Math.round(borner(left, MARGE_FENETRE, fenetreL - largeur - MARGE_FENETRE)),
    };
    setCoords((prec) => (prec && prec.top === suivant.top && prec.left === suivant.left ? prec : suivant));
  }, [side]);

  // Placée avant d'être peinte : pas d'éclair en haut à gauche.
  React.useLayoutEffect(() => {
    if (ouverte) placer();
    else setCoords(null);
  }, [ouverte, placer, label, hint]);

  React.useEffect(() => {
    if (!ouverte) return;
    const surTouche = (event: KeyboardEvent) => {
      if (event.key === 'Escape') fermer();
    };
    // Le défilement que provoque la prise de focus arrive après l'ouverture :
    // seul un déclencheur qui a vraiment bougé ferme la bulle.
    const surDefilement = () => {
      const declencheur = declencheurRef.current;
      const a = ancre.current;
      if (!declencheur || !a) return;
      const r = declencheur.getBoundingClientRect();
      if (Math.abs(r.top - a.top) > 1 || Math.abs(r.left - a.left) > 1) fermer();
    };
    document.addEventListener('keydown', surTouche);
    window.addEventListener('scroll', surDefilement, { capture: true, passive: true });
    window.addEventListener('resize', placer);
    return () => {
      document.removeEventListener('keydown', surTouche);
      window.removeEventListener('scroll', surDefilement, { capture: true });
      window.removeEventListener('resize', placer);
    };
  }, [ouverte, fermer, placer]);

  const enfant = children as React.ReactElement<TriggerProps> & { ref?: React.Ref<HTMLElement> };
  const refEnfant = enfant.ref;
  const refDeclencheur = React.useCallback(
    (node: HTMLElement | null) => {
      declencheurRef.current = node;
      if (typeof refEnfant === 'function') refEnfant(node);
      else if (refEnfant) (refEnfant as React.MutableRefObject<HTMLElement | null>).current = node;
    },
    [refEnfant]
  );

  const declencheur = React.cloneElement(enfant, {
    ref: refDeclencheur,
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
      enfant.props.onPointerEnter?.(event);
      if (!enabled || event.pointerType === 'touch' || !peutSurvoler()) return;
      window.clearTimeout(minuterieFermeture.current);
      if (survol) return;
      window.clearTimeout(minuterieOuverture.current);
      const enchaine = partage.fermerOuverte !== null || Date.now() - partage.fermeeLe < ENCHAINEMENT_MS;
      if (enchaine) setSurvol(true);
      else minuterieOuverture.current = window.setTimeout(() => setSurvol(true), DELAI_SURVOL_MS);
    },
    onPointerLeave: (event: React.PointerEvent<HTMLElement>) => {
      enfant.props.onPointerLeave?.(event);
      fermerApresGrace();
    },
    // Un clic (ou un appui) agit : la bulle s'efface et ne revient qu'au survol suivant.
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
      enfant.props.onPointerDown?.(event);
      fermer();
    },
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      enfant.props.onFocus?.(event);
      if (enabled && focusAuClavier(event.currentTarget)) setFocus(true);
    },
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      enfant.props.onBlur?.(event);
      setFocus(false);
    },
  });

  return (
    <>
      {declencheur}
      {ouverte &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={bulleRef}
            aria-hidden="true"
            data-infobulle=""
            onPointerEnter={garderOuverte}
            onPointerLeave={fermerApresGrace}
            style={{ top: coords?.top ?? 0, left: coords?.left ?? 0, visibility: coords ? undefined : 'hidden' }}
            className="pointer-events-auto fixed z-tooltip whitespace-nowrap rounded-md bg-foreground px-2.5 py-1.5 text-xs font-medium text-background shadow-sm"
          >
            <span className="block">{label}</span>
            {hint && <span className="block text-2xs font-normal text-background/75">{hint}</span>}
          </div>,
          document.body
        )}
      {ouverte && sousRouteur && <FermerAuChangementDeRoute onChange={fermer} />}
    </>
  );
}
