import { useEffect, useRef } from 'react';

/**
 * Lot 07-D : détection de la douchette, où que soit le curseur.
 *
 * Une douchette « tape » le code très vite puis envoie Entrée. Quand le
 * curseur n'est pas dans le champ de scan (après un clic sur « + », dans la
 * case quantité, dans « Espèces reçues »), le code tombait dans ce champ et
 * l'Entrée déclenchait le bouton ou l'encaissement. Ce crochet reconnaît la
 * rafale, rend au champ la valeur qu'il avait avant elle, avale l'Entrée et
 * remet le code à la page.
 *
 * Seuils réglables (objet mutable, comme `APRES_COUPURE`) : une frappe humaine
 * très rapide reste au-dessus de 50 ms entre deux touches et n'envoie pas six
 * caractères d'affilée suivis d'Entrée à ce rythme.
 */
export const SCANNER = {
  /** Nombre minimal de caractères d'un code (EAN-8 compris). */
  longueurMin: 6,
  /** Écart maximal entre deux touches de la rafale, Entrée comprise. */
  ecartMaxMs: 50,
  /** Horloge (remplaçable dans les tests). */
  maintenant: (): number => performance.now(),
};

export interface UseScannerOptions {
  /**
   * Cibles que le crochet laisse tranquilles : le champ de scan lui-même, qui
   * sait déjà ajouter un article sur Entrée.
   */
  ignorer?: (target: Element) => boolean;
  /** Faux : aucune écoute (page démontée, module coupé). Défaut : vrai. */
  actif?: boolean;
}

type ChampTexte = HTMLInputElement | HTMLTextAreaElement;

const TYPES_TEXTE = new Set(['text', 'search', 'tel', 'url', 'email', 'password', 'number', '']);

function champTexte(target: EventTarget | null): ChampTexte | null {
  if (target instanceof HTMLTextAreaElement) return target;
  if (target instanceof HTMLInputElement && TYPES_TEXTE.has(target.type)) return target;
  return null;
}

function estEditable(target: EventTarget | null): boolean {
  return champTexte(target) !== null || (target instanceof HTMLElement && target.isContentEditable);
}

/**
 * Remet la valeur d'avant la rafale par le setter natif, puis un événement
 * `input` : React voit un vrai changement et passe par le `onChange` du
 * champ (`NumericField` garde son propre texte pendant la saisie).
 */
function restaurer(champ: ChampTexte, valeur: string) {
  if (champ.value === valeur) return;
  const proto = champ instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(champ, valeur);
  else champ.value = valeur;
  champ.dispatchEvent(new Event('input', { bubbles: true }));
}

interface Rafale {
  code: string;
  derniere: number;
  cible: EventTarget | null;
  champ: ChampTexte | null;
  avant: string;
}

/**
 * Écoute le clavier de toute la page (phase de capture, avant React et les
 * raccourcis) et appelle `onScan(code)` pour chaque rafale reconnue.
 *
 * - Les caractères ne sont jamais bloqués dans un champ (une frappe rapide
 *   dans un nom ne perd aucune lettre) : ils sont retirés après coup, quand
 *   l'Entrée confirme la rafale.
 * - Hors d'un champ, les caractères suivant le premier sont neutralisés
 *   (`preventDefault`) : un raccourci à une touche (« G puis F », « N ») ne
 *   part pas au milieu d'un code. Le premier caractère, lui, ne peut pas être
 *   reconnu à temps.
 * - Touche maintenue (`repeat`), modificateur ou composition : pas une rafale.
 */
export function useScanner(onScan: (code: string) => void, options: UseScannerOptions = {}): void {
  const { actif = true } = options;
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;
  const ignorerRef = useRef(options.ignorer);
  ignorerRef.current = options.ignorer;

  useEffect(() => {
    if (!actif) return;
    let rafale: Rafale | null = null;

    const handler = (e: KeyboardEvent) => {
      if (e.isComposing) {
        rafale = null;
        return;
      }
      // Maj seule (codes en majuscules) : ni caractère, ni rupture.
      if (e.key === 'Shift') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) {
        rafale = null;
        return;
      }
      const target = e.target;
      if (target instanceof Element && ignorerRef.current?.(target)) {
        rafale = null;
        return;
      }
      const now = SCANNER.maintenant();
      const enCours = rafale !== null && rafale.cible === target && now - rafale.derniere <= SCANNER.ecartMaxMs;

      if (e.key === 'Enter') {
        const r = rafale;
        rafale = null;
        if (!enCours || !r || r.code.length < SCANNER.longueurMin) return;
        e.preventDefault();
        e.stopPropagation();
        if (r.champ) restaurer(r.champ, r.avant);
        onScanRef.current(r.code);
        return;
      }

      if (e.key.length !== 1) {
        // Tab, flèches, effacement… : la rafale s'arrête là.
        rafale = null;
        return;
      }

      if (enCours && rafale) {
        rafale.code += e.key;
        rafale.derniere = now;
        if (!estEditable(target)) e.preventDefault();
        return;
      }
      const champ = champTexte(target);
      rafale = {
        code: e.key,
        derniere: now,
        cible: target,
        champ,
        avant: champ ? champ.value : '',
      };
    };

    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [actif]);
}

type FenetreAudio = Window & { webkitAudioContext?: typeof AudioContext };

/**
 * Bip court d'erreur (code inconnu, article refusé), sans dépendance : rien
 * quand le navigateur n'a pas l'API audio ou la refuse.
 */
export function bipErreur(): void {
  try {
    const Audio = window.AudioContext ?? (window as FenetreAudio).webkitAudioContext;
    if (!Audio) return;
    const ctx = new Audio();
    const oscillateur = ctx.createOscillator();
    const volume = ctx.createGain();
    oscillateur.type = 'square';
    oscillateur.frequency.value = 330;
    volume.gain.value = 0.05;
    oscillateur.connect(volume);
    volume.connect(ctx.destination);
    oscillateur.onended = () => {
      void ctx.close();
    };
    oscillateur.start();
    oscillateur.stop(ctx.currentTime + 0.18);
  } catch {
    /* audio refusé (politique d'autoplay) : le message écrit suffit */
  }
}
