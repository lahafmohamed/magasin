import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { produitService, type CorrectionCout } from '@/services/api';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MoneyInput } from '@/components/ui/money-input';
import { RequiredMark } from '@/components/ui/required-mark';
import { FieldError, fieldErrorProps } from '@/components/ui/field-error';
import { Spinner } from '@/components/ui/loading';
import { getErrorMessage } from '@/utils/errors';
import { formatCurrency, formatNumber, formatSignedCurrency } from '@/utils/format';

/**
 * Lot 10-B : corriger le coût d'un produit dont le stock est déjà valorisé
 * (faute de saisie, prix oublié). Le nouveau coût s'applique au stock de tous
 * les emplacements ; l'aperçu dit la valeur avant et après, avant d'écrire.
 * Gérant et admin seulement (l'API refuse les autres).
 */
export function CorrigerCoutDialog({
  produit,
  onClose,
  onDone,
}: {
  produit: { id: number; nom: string; prix_achat: number };
  onClose: () => void;
  onDone: () => void;
}) {
  const [cout, setCout] = useState('');
  const [motif, setMotif] = useState('');
  const [errors, setErrors] = useState<{ cout?: string; motif?: string }>({});
  const [apercu, setApercu] = useState<CorrectionCout | null>(null);
  const [apercuErreur, setApercuErreur] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const valeur = Number(cout);
  const coutValide = cout.trim() !== '' && Number.isFinite(valeur) && valeur > 0;

  // Aperçu relu à chaque nouveau coût (rien n'est écrit).
  useEffect(() => {
    setApercu(null);
    setApercuErreur(null);
    if (!coutValide) return;
    let actif = true;
    const minuteur = window.setTimeout(() => {
      produitService
        .corrigerCout(produit.id, { cout: valeur, apercu: true })
        .then((r) => {
          if (actif) setApercu(r);
        })
        .catch((err) => {
          if (actif) setApercuErreur(getErrorMessage(err, 'Aperçu indisponible : la correction reste possible.'));
        });
    }, 350);
    return () => {
      actif = false;
      window.clearTimeout(minuteur);
    };
  }, [produit.id, valeur, coutValide]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const next: { cout?: string; motif?: string } = {};
    if (!coutValide) next.cout = 'Saisissez le nouveau coût (supérieur à 0).';
    if (motif.trim().length < 3) next.motif = 'Dites pourquoi le coût change (faute de saisie, prix oublié…).';
    setErrors(next);
    if (next.cout || next.motif) {
      document.getElementById(next.cout ? 'corriger-cout-montant' : 'corriger-cout-motif')?.focus();
      return;
    }
    setSubmitting(true);
    try {
      const r = await produitService.corrigerCout(produit.id, { cout: valeur, motif: motif.trim() });
      toast.success(
        `Coût de « ${produit.nom} » corrigé : stock valorisé ${formatCurrency(r.valeur_avant)} → ${formatCurrency(r.valeur_apres)}`
      );
      onDone();
    } catch (err) {
      toast.error(getErrorMessage(err, 'Le coût n’a pas été corrigé. Réessayez.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>Corriger le coût</DialogTitle>
            <DialogDescription>
              {produit.nom} — coût actuel {formatCurrency(produit.prix_achat)}. Le nouveau coût s’applique au stock de
              tous les emplacements et reste au journal avec votre motif.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            <Label htmlFor="corriger-cout-montant">
              Nouveau coût unitaire
              <RequiredMark />
            </Label>
            <MoneyInput
              id="corriger-cout-montant"
              value={cout}
              onChange={setCout}
              autoFocus
              {...fieldErrorProps('corriger-cout-montant', errors.cout)}
            />
            <FieldError id="corriger-cout-montant">{errors.cout}</FieldError>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="corriger-cout-motif">
              Motif
              <RequiredMark />
            </Label>
            <Input
              id="corriger-cout-motif"
              value={motif}
              onChange={(e) => setMotif(e.target.value)}
              placeholder="Ex. : faute de saisie, 1 000 et non 10 000"
              maxLength={500}
              {...fieldErrorProps('corriger-cout-motif', errors.motif)}
            />
            <FieldError id="corriger-cout-motif">{errors.motif}</FieldError>
          </div>

          <div role="status" className="min-h-10 text-sm">
            {apercu &&
              (apercu.quantite > 0 ? (
                <div className="space-y-1 rounded-md border bg-muted/40 px-3 py-2">
                  <p>
                    Valeur de {formatNumber(apercu.quantite)} pièce{apercu.quantite > 1 ? 's' : ''} :{' '}
                    <span className="tabular-nums">{formatCurrency(apercu.valeur_avant)}</span> →{' '}
                    <span className="font-medium tabular-nums">{formatCurrency(apercu.valeur_apres)}</span>{' '}
                    <span className="text-muted-foreground tabular-nums">({formatSignedCurrency(apercu.ecart)})</span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Coût moyen {formatCurrency(apercu.cout_avant)} → {formatCurrency(apercu.cout_apres)}
                  </p>
                </div>
              ) : (
                <p className="text-muted-foreground">Aucune pièce en stock : seul le coût change</p>
              ))}
            {apercuErreur && <p className="text-muted-foreground">{apercuErreur}</p>}
          </div>

          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
              Annuler
            </Button>
            <Button type="submit" disabled={submitting} className="gap-2">
              {submitting && <Spinner />}
              Corriger le coût
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
