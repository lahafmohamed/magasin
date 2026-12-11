import { useNetworkStatus } from '@/hooks/useNetworkStatus';

/**
 * Lot 29-B : bandeau sous la barre du haut tant que le serveur ne répond pas.
 * Les écrans qui écrivent grisent leur bouton et gardent la saisie ; ce
 * bandeau dit pourquoi, une seule fois pour toute l'application.
 *
 * Il colle avec la barre (bloc collant du `Layout`) ; `data-hors-ligne` agrandit
 * la réserve du haut (`index.css`) pour qu'un champ atteint au clavier ne
 * s'arrête pas dessous.
 */
export function BandeauHorsLigne() {
  const { online } = useNetworkStatus();
  return (
    <div role="status" aria-live="polite">
      {!online && (
        <p
          data-hors-ligne=""
          className="border-b border-warning-300 bg-warning-50 px-3 py-1.5 text-center text-sm font-medium text-warning-900"
        >
          Hors ligne : votre saisie est gardée, les enregistrements reprendront au retour du réseau
        </p>
      )}
    </div>
  );
}
