import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronDown, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Tooltip } from '@/components/ui/tooltip';
import { focusPageHeading } from '@/components/ui/focus-return';
import { useCompanyBrand } from '@/lib/brand';
import { BrandMark } from '@/components/BrandMark';
import { useMediaQuery } from './useMediaQuery';
import { useNavCategories, DASHBOARD_ITEM, type NavItem } from './navConfig';

/**
 * Rubriques repliées du rail (identifiants de `navConfig`). Clé propre au
 * navigateur, pas au compte : un repli n'est lu que là où son bouton existe.
 */
const RUBRIQUES_KEY = 'nav-rubriques-repliees';
/** L'entrée cliquée s'allume tout de suite, le temps que la page arrive (10 s au plus). */
const ATTENTE_MAX_MS = 10_000;
/** Écart entre l'entrée active ramenée dans le champ et le bord du rail (le fondu fait 24 px). */
const MARGE_ACTIVE = 32;
/** Molette ou doigt sur le rail il y a moins de 800 ms : on ne le reprend pas à l'utilisateur. */
const DEFILEMENT_MANUEL_MS = 800;

function isPathActive(pathname: string, path: string) {
  if (path === '/') return pathname === '/';
  return pathname === path || pathname.startsWith(path + '/');
}

/**
 * Longest matching path wins: on /caisse/audit both /caisse (prefix) and
 * /caisse/audit (exact) match — only the most specific item may be active,
 * otherwise two entries light up at once.
 */
function bestMatchingPath(pathname: string, paths: string[]): string | null {
  let best: string | null = null;
  for (const p of paths) {
    if (isPathActive(pathname, p) && (best === null || p.length > best.length)) {
      best = p;
    }
  }
  return best;
}

function lireRubriquesRepliees(): ReadonlySet<string> {
  try {
    const brut = localStorage.getItem(RUBRIQUES_KEY);
    const valeur: unknown = brut ? JSON.parse(brut) : [];
    return new Set(Array.isArray(valeur) ? valeur.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Repli des rubriques, gardé d'une visite à l'autre (rail du bureau seulement). */
function useRubriquesRepliees(actif: boolean) {
  const [repliees, setRepliees] = useState<ReadonlySet<string>>(() =>
    actif ? lireRubriquesRepliees() : new Set<string>()
  );
  useEffect(() => {
    if (!actif) return;
    try {
      localStorage.setItem(RUBRIQUES_KEY, JSON.stringify([...repliees]));
    } catch {
      /* stockage indisponible : le repli ne survivra pas au rechargement */
    }
  }, [actif, repliees]);
  const basculer = useCallback((id: string) => {
    setRepliees((prec) => {
      const suivant = new Set(prec);
      if (suivant.has(id)) suivant.delete(id);
      else suivant.add(id);
      return suivant;
    });
  }, []);
  return { repliees, basculer };
}

/**
 * Retour au clic : avec `v7_startTransition`, l'ancien écran reste affiché le
 * temps de télécharger la page (1 à 3 s en 3G) et rien ne disait que le clic
 * avait porté. L'entrée cliquée prend le style actif jusqu'au changement de
 * page, 10 s au plus ; `aria-current` reste à la page réellement affichée.
 */
function useEntreeEnAttente(chemin: string) {
  const [attente, setAttente] = useState<{ path: string; depuis: string } | null>(null);
  useEffect(() => {
    setAttente(null);
  }, [chemin]);
  useEffect(() => {
    if (!attente) return;
    const minuterie = window.setTimeout(() => setAttente(null), ATTENTE_MAX_MS);
    return () => window.clearTimeout(minuterie);
  }, [attente]);
  const marquer = useCallback((path: string) => setAttente({ path, depuis: chemin }), [chemin]);
  return { enAttente: attente && attente.depuis === chemin ? attente.path : null, marquer };
}

/**
 * Libellé coupé par `truncate` : mesuré avant tout survol (la bulle lit
 * `enabled` au rendu), puis de nouveau quand la graisse change (actif en 500)
 * et une fois la police chargée.
 */
function useLibelleTronque(ref: RefObject<HTMLElement>, mesurer: boolean, cle: unknown): boolean {
  const [tronque, setTronque] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!mesurer || !el) {
      setTronque(false);
      return;
    }
    let vivant = true;
    const verifier = () => {
      if (vivant) setTronque(el.scrollWidth > el.clientWidth + 1);
    };
    verifier();
    document.fonts?.ready.then(verifier).catch(() => undefined);
    window.addEventListener('resize', verifier);
    return () => {
      vivant = false;
      window.removeEventListener('resize', verifier);
    };
  }, [ref, mesurer, cle]);
  return tronque;
}

function entreeActive(nav: HTMLElement): HTMLElement | null {
  return nav.querySelector<HTMLElement>('[aria-current="page"]');
}

/** Haut et bas de `item` dans le contenu défilant de `nav`. */
function positionDans(nav: HTMLElement, item: HTMLElement) {
  const top = item.getBoundingClientRect().top - nav.getBoundingClientRect().top - nav.clientTop + nav.scrollTop;
  return { top, bas: top + item.offsetHeight };
}

function centrer(nav: HTMLElement, item: HTMLElement) {
  const { top, bas } = positionDans(nav, item);
  const max = nav.scrollHeight - nav.clientHeight;
  nav.scrollTop = Math.max(0, Math.min(max, top - (nav.clientHeight - (bas - top)) / 2));
}

/** Au plus près, et seulement si l'entrée sort du champ. */
function rapprocher(nav: HTMLElement, item: HTMLElement) {
  const { top, bas } = positionDans(nav, item);
  if (top < nav.scrollTop) nav.scrollTop = Math.max(0, top - MARGE_ACTIVE);
  else if (bas > nav.scrollTop + nav.clientHeight) {
    nav.scrollTop = Math.min(nav.scrollHeight - nav.clientHeight, bas + MARGE_ACTIVE - nav.clientHeight);
  }
}

/**
 * Défilement du rail : l'entrée active toujours dans le champ, et un fondu sur
 * le bord où des entrées restent cachées.
 *
 * - Au premier affichage, l'entrée active est centrée. Un rail encore caché
 *   (`display: none` sous 1024 px) attend d'être visible pour l'être.
 * - Ensuite, au changement de page, au repli/dépli du rail et quand la liste
 *   change (modules chargés après coup), elle est ramenée au plus près — jamais
 *   pendant que l'utilisateur fait défiler le rail lui-même, ni au repli d'une
 *   rubrique.
 * - `scrollTop` calculé à la main : `scrollIntoView` peut faire défiler la page
 *   sous un rail `fixed`.
 */
function useDefilementDuRail(
  navRef: RefObject<HTMLElement>,
  contenuRef: RefObject<HTMLElement>,
  { chemin, collapsed, signature }: { chemin: string; collapsed: boolean; signature: string }
) {
  const [bords, setBords] = useState({ haut: false, bas: false });
  const aCentrer = useRef(true);
  const defileLe = useRef(0);

  // Le centrage ne vaut que pour le premier affichage visible, entrée active ou
  // non : arrivé sur une page hors menu (`/profil`), le clic suivant ne doit
  // pas recentrer un rail que l'utilisateur a fait défiler.
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav || nav.clientHeight === 0) return;
    const premier = aCentrer.current;
    aCentrer.current = false;
    const item = entreeActive(nav);
    if (!item) return;
    if (premier) centrer(nav, item);
    else if (Date.now() - defileLe.current > DEFILEMENT_MANUEL_MS) rapprocher(nav, item);
  }, [navRef, chemin, collapsed, signature]);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const verifier = () => {
      if (aCentrer.current && nav.clientHeight > 0) {
        aCentrer.current = false;
        const item = entreeActive(nav);
        if (item) centrer(nav, item);
      }
      const haut = nav.scrollTop > 1;
      const bas = nav.scrollTop + nav.clientHeight < nav.scrollHeight - 1;
      setBords((prec) => (prec.haut === haut && prec.bas === bas ? prec : { haut, bas }));
    };
    const noterDefilement = () => {
      defileLe.current = Date.now();
    };
    verifier();
    nav.addEventListener('scroll', verifier, { passive: true });
    nav.addEventListener('wheel', noterDefilement, { passive: true });
    nav.addEventListener('touchmove', noterDefilement, { passive: true });
    const observateur = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(verifier);
    observateur?.observe(nav);
    if (contenuRef.current) observateur?.observe(contenuRef.current);
    return () => {
      nav.removeEventListener('scroll', verifier);
      nav.removeEventListener('wheel', noterDefilement);
      nav.removeEventListener('touchmove', noterDefilement);
      observateur?.disconnect();
    };
  }, [navRef, contenuRef]);

  if (bords.haut && bords.bas) return 'scroll-fade-y';
  if (bords.haut) return 'scroll-fade-top';
  if (bords.bas) return 'scroll-fade-bottom';
  return undefined;
}

function SideItem({
  item,
  rubrique,
  active,
  pending,
  allumee,
  collapsed,
  touch,
  onClick,
}: {
  item: NavItem;
  /** Rubrique de l'entrée : seconde ligne de la bulle du rail réduit. */
  rubrique?: string;
  /** Page affichée (`aria-current`). */
  active: boolean;
  /** Cliquée, page en chargement (`data-pending`). */
  pending: boolean;
  /** Style « page courante » : l'entrée cliquée pendant l'attente, sinon l'active. */
  allumee: boolean;
  collapsed: boolean;
  /** Tiroir mobile : lignes de 44 px. */
  touch?: boolean;
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const Icon = item.icon;
  const libelleRef = useRef<HTMLSpanElement>(null);
  const tronque = useLibelleTronque(libelleRef, !collapsed, allumee);
  return (
    // Réduit, le nom passe par `aria-label` et la bulle le montre ; étendu, la
    // bulle ne sert qu'à un libellé coupé. Plus de `title` : deux bulles.
    <Tooltip
      label={item.label}
      hint={collapsed ? rubrique : undefined}
      side="right"
      enabled={collapsed || tronque}
    >
      <Link
        to={item.path}
        onClick={onClick}
        aria-label={collapsed ? item.label : undefined}
        aria-current={active ? 'page' : undefined}
        data-pending={pending ? '' : undefined}
        className={cn(
          'group flex items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          touch ? 'h-11' : 'h-8',
          // Page courante : fond, texte plein, graisse 500 et barre de 2 px en
          // tête — la grammaire de la sélection des menus. La teinte seule
          // tombait à 1,66:1 contre les entrées voisines.
          allumee
            ? 'bg-primary-50 font-medium text-foreground shadow-[inset_2px_0_0_0_hsl(var(--primary))]'
            : 'font-normal text-muted-foreground hover:bg-accent hover:text-foreground',
          collapsed && 'justify-center px-0'
        )}
      >
        <Icon
          className={cn('h-4 w-4 shrink-0', allumee ? 'text-foreground' : 'text-muted-foreground group-hover:text-foreground')}
          aria-hidden="true"
        />
        {!collapsed && (
          <span ref={libelleRef} className="truncate">
            {item.label}
          </span>
        )}
      </Link>
    </Tooltip>
  );
}

function NavList({
  collapsed,
  touch = false,
  onNavigate,
}: {
  collapsed: boolean;
  touch?: boolean;
  onNavigate?: () => void;
}) {
  const location = useLocation();
  const categories = useNavCategories();
  const allPaths = [DASHBOARD_ITEM.path, ...categories.flatMap((cat) => cat.items.map((it) => it.path))];
  const activePath = bestMatchingPath(location.pathname, allPaths);
  const rubriqueActive = categories.find((cat) => cat.items.some((it) => it.path === activePath))?.id;
  const idPrefix = touch ? 'nav-mobile' : 'nav';
  // Une seule rubrique (dépôt, lecteur) : pas d'intitulé au-dessus de tout le menu.
  const rubriqueUnique = categories.length === 1;
  // Repli : rail étendu du bureau seulement. Ni le rail réduit ni le tiroir
  // n'en tiennent compte, et un rôle à rubrique unique non plus (le repli
  // d'un autre compte sur ce poste ne lui viderait pas le menu).
  const pliable = !collapsed && !touch && !rubriqueUnique;
  const { repliees, basculer } = useRubriquesRepliees(!touch);
  const { enAttente, marquer } = useEntreeEnAttente(location.pathname);
  // Une seule entrée allumée à la fois : pendant l'attente, celle qu'on a
  // cliquée ; `aria-current` reste à la page encore affichée.
  const cheminAllume = enAttente ?? activePath;

  const navRef = useRef<HTMLElement>(null);
  const contenuRef = useRef<HTMLDivElement>(null);
  const fondu = useDefilementDuRail(navRef, contenuRef, {
    chemin: location.pathname,
    collapsed,
    signature: allPaths.join('|'),
  });

  const surClic = (event: MouseEvent<HTMLAnchorElement>, path: string) => {
    onNavigate?.();
    const modifie = event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey;
    if (event.defaultPrevented || modifie || path === location.pathname) return;
    marquer(path);
  };

  const entree = (item: NavItem, rubrique?: string) => (
    <SideItem
      item={item}
      rubrique={rubrique}
      active={activePath === item.path}
      pending={enAttente === item.path}
      allumee={cheminAllume === item.path}
      collapsed={collapsed}
      touch={touch}
      onClick={(event) => surClic(event, item.path)}
    />
  );

  return (
    <nav
      ref={navRef}
      aria-label="Navigation principale"
      className={cn(
        'flex-1 overflow-y-auto px-2 py-3',
        collapsed ? 'nav-scroll-collapsed' : 'nav-scroll',
        fondu
      )}
    >
      <div ref={contenuRef} className="space-y-4">
        {entree(DASHBOARD_ITEM)}
        {categories.map((cat) => {
          const labelId = `${idPrefix}-${cat.id}`;
          const listId = `${labelId}-entrees`;
          // La rubrique de la page courante reste ouverte : son bouton ne la
          // replie pas (`aria-disabled`, chevron estompé) ; elle reprend l'état
          // choisi quand on la quitte.
          const forcee = cat.id === rubriqueActive;
          const repliee = pliable && !forcee && repliees.has(cat.id);
          return (
            <div key={cat.id} className="space-y-1">
              {rubriqueUnique ? null : collapsed ? (
                <>
                  <div className="mx-2 my-2 border-t" aria-hidden="true" />
                  <span id={labelId} className="sr-only">
                    {cat.label}
                  </span>
                </>
              ) : pliable ? (
                // Casse de phrase, 12 px, rythme 24/8 comme l'intitulé simple ;
                // chevron de 14 px, sans transition de hauteur ni de rotation.
                <button
                  id={labelId}
                  type="button"
                  aria-expanded={!repliee}
                  aria-controls={listId}
                  aria-disabled={forcee || undefined}
                  onClick={forcee ? undefined : () => basculer(cat.id)}
                  className={cn(
                    'flex w-full items-center gap-1 rounded-md px-2.5 pb-1 pt-2 text-start text-xs font-medium text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    forcee ? 'cursor-default' : 'hover:text-foreground'
                  )}
                >
                  <span className="truncate">{cat.label}</span>
                  <ChevronDown
                    className={cn('ms-auto h-3.5 w-3.5 shrink-0', repliee && '-rotate-90', forcee && 'opacity-40')}
                    aria-hidden="true"
                  />
                </button>
              ) : (
                // Casse de phrase, 12 px : 24 px au-dessus (avec l'écart entre
                // groupes), 8 px au-dessous — l'intitulé appartient à sa liste.
                <p id={labelId} className="px-2.5 pb-1 pt-2 text-xs font-medium text-muted-foreground">
                  {cat.label}
                </p>
              )}
              {/* Lignes de 32 px espacées de 2 px au bureau (44 px au tactile). La
                  liste reste montée quand elle est repliée : `aria-controls`
                  désigne toujours un élément. */}
              <ul
                id={listId}
                hidden={repliee}
                aria-labelledby={rubriqueUnique ? undefined : labelId}
                aria-label={rubriqueUnique ? cat.label : undefined}
                className={touch ? 'space-y-1' : 'space-y-0.5'}
              >
                {cat.items.map((it) => (
                  <li key={it.path}>{entree(it, cat.label)}</li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </nav>
  );
}

function Brand({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const brand = useCompanyBrand();
  const nomRef = useRef<HTMLSpanElement>(null);
  const tronque = useLibelleTronque(nomRef, !collapsed, brand.name);
  return (
    <Tooltip
      label={brand.name}
      hint={collapsed ? 'Tableau de bord' : undefined}
      side="right"
      enabled={collapsed || tronque}
    >
      <Link
        to="/"
        onClick={onNavigate}
        // Même nom dans les deux états du rail ; le nom visible en tête (WCAG 2.5.3).
        aria-label={`${brand.name} — tableau de bord`}
        className="flex min-w-0 items-center gap-2 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <BrandMark />
        {/* 500 : le monogramme porte déjà l'ancrage visuel. */}
        {!collapsed && (
          <span ref={nomRef} className="truncate text-sm font-medium">
            {brand.name}
          </span>
        )}
      </Link>
    </Tooltip>
  );
}

export function Sidebar({
  collapsed,
  mobileOpen,
  onCloseMobile,
}: {
  collapsed: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}) {
  return (
    <>
      {/* Rail desktop — fixe, repliable. Un <div> et non un <aside> : la
          navigation est le <nav> qu'il contient, pas un contenu annexe.
          `w-64` (et `lg:pl-64` dans le Layout) : « Paramètres de l’entreprise »
          mesure 176 px en 500 ; en `w-60` il ne lui restait que 166 px une
          fois la barre de défilement fine (11 px) réservée. */}
      <div
        id="sidebar-nav"
        data-infobulle-bord=""
        className={cn(
          'fixed inset-y-0 left-0 z-sidebar hidden flex-col border-r bg-background lg:flex',
          collapsed ? 'w-16' : 'w-64'
        )}
      >
        <div className={cn('flex h-14 shrink-0 items-center border-b', collapsed ? 'justify-center px-2' : 'px-3')}>
          <Brand collapsed={collapsed} />
        </div>
        <NavList collapsed={collapsed} />
      </div>

      <MobileDrawer open={mobileOpen} onClose={onCloseMobile} />
    </>
  );
}

/**
 * Tiroir de navigation mobile, sur `ui/sheet` (Radix Dialog) : piège de focus,
 * Échap, verrou du défilement, et retour du focus au bouton « Ouvrir le menu »
 * (`SheetContent` s'en charge).
 *
 * Exception au retour du focus : quand le tiroir se ferme parce qu'on a choisi
 * une page, le `Layout` place le focus sur le titre de la nouvelle page ;
 * rendre le focus au bouton « menu » l'en déloger.
 *
 * Fenêtre élargie au-delà de 1024 px tiroir ouvert (tablette tournée, fenêtre
 * du comptoir agrandie) : le tiroir disparaissait (`lg:hidden`) mais restait
 * modal, et la page ne recevait plus aucun clic. Il se ferme désormais par le
 * même chemin qu'une navigation : le bouton « menu » est caché à cette
 * largeur, le focus va au titre de la page.
 */
function MobileDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigating = useRef(false);
  const fermerRef = useRef(onClose);
  useLayoutEffect(() => {
    fermerRef.current = onClose;
  });
  const onNavigate = useCallback(() => {
    navigating.current = true;
    fermerRef.current();
  }, []);
  const keepFocusOnNewPage = useCallback((event: Event) => {
    if (navigating.current) {
      event.preventDefault();
      navigating.current = false;
      // Le Layout renonce tant que le focus est dans le tiroir qui s'efface.
      focusPageHeading();
    }
  }, []);

  // Une fermeture manquée ne doit pas fausser la suivante (Échap rendrait le
  // focus au titre au lieu du bouton « menu »).
  useEffect(() => {
    if (open) navigating.current = false;
  }, [open]);

  const bureau = useMediaQuery('(min-width: 1024px)', false);
  useEffect(() => {
    if (open && bureau) onNavigate();
  }, [open, bureau, onNavigate]);

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side="left"
        showClose={false}
        overlayClassName="lg:hidden"
        aria-describedby={undefined}
        onCloseAutoFocus={keepFocusOnNewPage}
        data-infobulle-bord=""
        className="w-72 max-w-[80vw] bg-background outline-none data-[state=closed]:duration-200 data-[state=open]:duration-200 lg:hidden"
      >
        <SheetTitle className="sr-only">Menu de navigation</SheetTitle>
        <div className="flex h-14 shrink-0 items-center justify-between border-b px-3">
          <Brand collapsed={false} onNavigate={onNavigate} />
          <SheetClose
            aria-label="Fermer le menu"
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </SheetClose>
        </div>
        <NavList collapsed={false} touch onNavigate={onNavigate} />
      </SheetContent>
    </Sheet>
  );
}
