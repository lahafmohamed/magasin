import { useState, type ReactNode } from 'react';
import { Printer } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  EtatParametresImpression,
  ParametresImpressionContext,
  useParametresImpression,
} from '@/components/ui/print-layout';

export type PrintFormat = 'A4' | 'A5';

const STORAGE_KEY = 'print_format';

/**
 * Format d'impression retenu entre deux aperçus (partagé par tous les documents).
 */
export function usePrintFormat(): [PrintFormat, (f: PrintFormat) => void] {
  // Stockage local protégé : il peut être indisponible (navigation privée,
  // données de site bloquées) — le format revient alors à A4 sans erreur.
  const [format, setFormat] = useState<PrintFormat>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      return saved === 'A5' ? 'A5' : 'A4';
    } catch {
      return 'A4';
    }
  });
  const update = (f: PrintFormat) => {
    setFormat(f);
    try {
      localStorage.setItem(STORAGE_KEY, f);
    } catch {
      /* préférence non mémorisée : sans conséquence */
    }
  };
  return [format, update];
}

interface PrintPreviewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  format: PrintFormat;
  onFormatChange: (format: PrintFormat) => void;
  /** Le document rendu (`DocumentPrint`), affiché sur la « feuille » blanche. */
  children: ReactNode;
}

/**
 * Aperçu avant impression des documents de vente.
 *
 * Remplace les quatre surcouches `fixed inset-0` recopiées dans AvoirDetail,
 * BonLivraisonDetail, DevisDetail et FactureDetail : celles-ci n'avaient ni
 * piège de focus, ni fermeture par Échap, ni `aria-modal`, et leur barre
 * d'outils `bg-white` (pourtant `print:hidden`, donc visible à l'écran
 * uniquement) devenait blanc sur blanc en thème sombre.
 *
 * La feuille reste blanche à dessein — c'est un WYSIWYG de la page imprimée —
 * mais l'habillage écran suit le thème.
 *
 * Les paramètres de l'entreprise (en-tête, devise) sont chargés à l'ouverture :
 * tant qu'ils ne le sont pas, la feuille laisse place au chargement ou à
 * l'erreur (avec « Réessayer ») et « Imprimer » reste grisé. Le document les
 * reçoit par `ParametresImpressionContext`.
 */
export function PrintPreview({
  open,
  onOpenChange,
  format,
  onFormatChange,
  children,
}: PrintPreviewProps) {
  const { parametres, recharger } = useParametresImpression(open);
  const pret = parametres.etat === 'pret';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* `print-layout` sort la feuille du flux en `position:absolute` : il faut
          donc neutraliser à l'impression le `fixed` ET le `translate` du
          dialogue, qui créeraient sinon un bloc conteneur pour cet absolu. */}
      {/* Pas de description : l'aperçu se décrit par son titre et la feuille.
          aria-describedby={undefined} évite l'avertissement Radix. */}
      <DialogContent aria-describedby={undefined} className="max-w-4xl grid-rows-[auto_1fr] overflow-hidden p-0 gap-0 print:static print:max-w-none print:transform-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:border-0 print:p-0 print:shadow-none">
        {/* `pr-12` : les 48 px du bouton « Fermer » (44 px à 4 px du bord sur
            téléphone, 36 px à 12 px au-delà) ; « Imprimer » ne le touche pas. */}
        <DialogHeader className="flex-row items-center justify-between gap-4 space-y-0 border-b p-4 pr-12 print:hidden">
          <DialogTitle className="text-lg font-semibold">Aperçu avant impression</DialogTitle>
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">Format :</span>
              <Select value={format} onValueChange={(v) => onFormatChange(v as PrintFormat)}>
                <SelectTrigger className="h-8 w-auto px-2 text-xs" aria-label="Format d’impression">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="A4">A4</SelectItem>
                  <SelectItem value="A5">Ticket A5</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {/* Grisé tant que l'en-tête n'est pas chargé : la raison s'affiche
                à la place de la feuille. */}
            <Button onClick={() => window.print()} disabled={!pret} className="gap-2">
              <Printer className="h-4 w-4" aria-hidden="true" />
              Imprimer
            </Button>
          </div>
        </DialogHeader>
        {/* min-h-0 : sans lui la piste 1fr se dimensionne sur son contenu et
            c'est la barre d'outils qui défilerait hors de vue. La feuille défile :
            région focusable et nommée pour la faire défiler au clavier (axe
            scrollable-region-focusable). */}
        {pret ? (
          <div
            tabIndex={0}
            role="region"
            aria-label="Document à imprimer"
            className="min-h-0 overflow-auto bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring print:overflow-visible"
          >
            <ParametresImpressionContext.Provider value={parametres.settings}>
              {children}
            </ParametresImpressionContext.Provider>
          </div>
        ) : (
          // Hors de la feuille blanche : chargement et erreur suivent le thème
          // (en sombre, leur texte clair disparaîtrait sur le blanc).
          <div className="min-h-0 overflow-auto print:hidden">
            <EtatParametresImpression parametres={parametres} onRetry={recharger} />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
