import { useEffect, useState, type ReactNode } from 'react';
import { sauvegardeService, type EtatSauvegarde } from '@/services/api';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { KeyValue, KeyValueList } from '@/components/ui/key-value';
import { formatDateTime } from '@/utils/format';

const INDISPONIBLE = 'Indisponible';

/**
 * Lot 28-A : la dernière sauvegarde et sa copie hors du serveur, pour l'admin.
 * Une erreur ou un état inconnu s'affiche « Indisponible », jamais comme une
 * sauvegarde réussie.
 */
export function SauvegardeStatus() {
  const [etat, setEtat] = useState<EtatSauvegarde | null>(null);
  const [indisponible, setIndisponible] = useState(false);

  useEffect(() => {
    let actif = true;
    sauvegardeService
      .getEtat()
      .then((e) => {
        if (actif) setEtat(e);
      })
      .catch(() => {
        if (actif) setIndisponible(true);
      });
    return () => {
      actif = false;
    };
  }, []);

  const chargement = !etat && !indisponible;
  const inconnu = indisponible || etat?.etat === 'inconnu';
  // Pendant le chargement, ni « Aucune » ni une date : un squelette.
  const date = (iso: string | null | undefined, vide: string): ReactNode => {
    if (chargement) {
      return (
        <>
          <span className="inline-block h-4 w-36 rounded bg-muted-foreground/10 align-middle" aria-hidden="true" />
          <span className="sr-only">Chargement</span>
        </>
      );
    }
    return inconnu ? INDISPONIBLE : iso ? formatDateTime(iso) : vide;
  };

  let alerte: string | null = null;
  if (inconnu && (indisponible || etat)) {
    alerte = 'L’état des sauvegardes est indisponible. Signalez-le à votre fournisseur du programme.';
  } else if (etat?.etat === 'echec') {
    alerte = `La dernière sauvegarde a échoué${etat.etape_en_echec ? ` (${etat.etape_en_echec})` : ''}${
      etat.derniere_tentative ? ` le ${formatDateTime(etat.derniere_tentative)}` : ''
    }. Signalez-le à votre fournisseur du programme.`;
  } else if (etat?.en_retard) {
    alerte = 'Aucune copie hors du serveur depuis plus de 2 heures. Signalez-le à votre fournisseur du programme.';
  }

  return (
    <Card aria-labelledby="sauvegardes-titre" aria-busy={chargement}>
      <CardHeader>
        <CardTitle id="sauvegardes-titre">Sauvegardes</CardTitle>
        <CardDescription>État de la sauvegarde horaire de vos données et de sa copie hors du serveur</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <KeyValueList>
          <KeyValue label="Dernière sauvegarde">{date(etat?.derniere_sauvegarde, 'Aucune')}</KeyValue>
          <KeyValue label="Copie hors du serveur">{date(etat?.derniere_copie_hors_serveur, 'Aucune')}</KeyValue>
        </KeyValueList>
        {alerte && (
          <p role="alert" className="text-sm text-danger-700">
            {alerte}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
