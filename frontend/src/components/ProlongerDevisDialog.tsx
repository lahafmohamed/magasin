import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { devisService, type PrixChangeDevis, type ResultatStatutDevis } from '@/services/api';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { Label } from '@/components/ui/label';
import { Money } from '@/components/ui/money';
import { RequiredMark } from '@/components/ui/required-mark';
import { FieldError, fieldErrorProps } from '@/components/ui/field-error';
import { Spinner } from '@/components/ui/loading';
import { useRouteAccess } from '@/hooks/useRouteAccess';
import { getErrorCode, getErrorMessage } from '@/utils/errors';
import { formatDate } from '@/utils/format';
import { localDateParam } from '@/utils/revenueSeries';
import { prixChangesDesLignes } from '@/utils/devisConfirmation';

const CHAMP = 'prolonger-devis-date';
const DATE_TROP_TOT = 'Choisissez une date à partir d’aujourd’hui.';

/**
 * Lot 01-A : un devis expiré (validité dépassée, encore brouillon ou envoyé)
 * ne se confirme qu'en le prolongeant. La fenêtre demande la nouvelle date de
 * validité (aujourd'hui ou plus tard), liste les articles dont le catalogue a
 * changé le prix depuis le devis — le devis garde les siens — puis prolonge et
 * confirme d'un seul appel (`prolonger_jusqu_au`).
 */
export function ProlongerDevisDialog({
  devis,
  prixChanges,
  onClose,
  onDone,
}: {
  devis: { id: number; numero: string; date_validite?: string | null };
  /** Déjà connus (fiche du devis, refus 409 `DEVIS_EXPIRE`) ; absents : relus sur le devis. */
  prixChanges?: PrixChangeDevis[];
  onClose: () => void;
  onDone: (resultat: ResultatStatutDevis) => void;
}) {
  const canOpen = useRouteAccess();
  const [date, setDate] = useState(() => localDateParam(-30));
  const [erreur, setErreur] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);
  const [changes, setChanges] = useState<PrixChangeDevis[] | null>(prixChanges ?? null);
  const [lectureImpossible, setLectureImpossible] = useState(false);

  // Depuis la liste, les lignes du devis ne sont pas chargées : on les relit.
  useEffect(() => {
    if (prixChanges) return;
    let actif = true;
    devisService
      .getById(devis.id)
      .then((reponse) => {
        const data = reponse && typeof reponse === 'object' && 'data' in reponse && reponse.data ? reponse.data : reponse;
        if (actif) setChanges(prixChangesDesLignes(Array.isArray(data?.lignes) ? data.lignes : []));
      })
      .catch(() => {
        if (actif) setLectureImpossible(true);
      });
    return () => {
      actif = false;
    };
  }, [devis.id, prixChanges]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!date || date < localDateParam(0)) {
      setErreur(DATE_TROP_TOT);
      document.getElementById(CHAMP)?.focus();
      return;
    }
    setErreur(undefined);
    setSubmitting(true);
    try {
      onDone(await devisService.updateStatut(devis.id, 'accepte', { prolongerJusquAu: date }));
    } catch (err) {
      if (getErrorCode(err) === 'PROLONGATION_INVALIDE') {
        setErreur(getErrorMessage(err, DATE_TROP_TOT));
        document.getElementById(CHAMP)?.focus();
      } else {
        toast.error(getErrorMessage(err, 'Le devis n’a pas été prolongé. Réessayez.'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const modifier = `/devis/${devis.id}/edit`;

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>Prolonger le devis {devis.numero}</DialogTitle>
            <DialogDescription>
              {devis.date_validite
                ? `Il était valable jusqu’au ${formatDate(devis.date_validite)} : choisissez une nouvelle date pour le confirmer`
                : 'Choisissez une nouvelle date de validité pour le confirmer'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            <Label htmlFor={CHAMP}>
              Valable jusqu’au
              <RequiredMark />
            </Label>
            <DatePicker
              id={CHAMP}
              value={date}
              onChange={setDate}
              min={localDateParam(0)}
              required
              {...fieldErrorProps(CHAMP, erreur)}
            />
            <FieldError id={CHAMP}>{erreur}</FieldError>
          </div>

          <div role="status" className="space-y-2 text-sm">
            {changes === null && !lectureImpossible && (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Spinner /> Lecture des prix du catalogue…
              </p>
            )}
            {lectureImpossible && (
              <p className="text-muted-foreground">Les prix du catalogue n’ont pas pu être relus : le devis garde ses prix.</p>
            )}
            {changes && changes.length === 0 && (
              <p className="text-muted-foreground">Les prix du catalogue n’ont pas changé depuis le devis</p>
            )}
            {changes && changes.length > 0 && (
              <>
                <p>
                  Le prix du catalogue a changé pour {changes.length} article{changes.length > 1 ? 's' : ''} :
                </p>
                <ul className="divide-y rounded-md border" aria-label="Prix du catalogue changés depuis le devis">
                  {changes.map((c) => (
                    <li
                      key={c.ligne_id ?? `${c.produit_id}-${c.prix_devis}`}
                      className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2"
                    >
                      <span className="break-words font-medium">{c.produit_nom ?? `Produit n° ${c.produit_id ?? '—'}`}</span>
                      <span className="text-muted-foreground">
                        devis <Money value={c.prix_devis} /> · catalogue{' '}
                        <Money value={c.prix_catalogue} className="text-foreground" />
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="text-muted-foreground">
                  Le devis garde ses prix. Pour prendre ceux du catalogue,{' '}
                  {canOpen(modifier) ? (
                    <Link
                      to={modifier}
                      className="rounded-sm text-primary underline decoration-primary/40 underline-offset-4 transition-colors hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      modifiez le devis
                    </Link>
                  ) : (
                    'modifiez le devis'
                  )}{' '}
                  avant de le confirmer.
                </p>
              </>
            )}
          </div>

          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
              Annuler
            </Button>
            <Button type="submit" disabled={submitting} className="gap-2">
              {submitting && <Spinner />}
              Prolonger et confirmer
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
