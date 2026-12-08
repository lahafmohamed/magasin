import { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw, WifiOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PageShell } from '@/components/ui/page-shell';
import { estEchecChargementPage, horsLigne, rechargerUneFois, saisieEnCours } from '@/utils/chargementPage';

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}

type Cause = 'page-non-chargee' | 'autre';

interface State {
  hasError: boolean;
  cause: Cause;
}

/**
 * Filet de sécurité d'affichage. Le message technique de l'erreur (en anglais,
 * « Cannot read properties of undefined… ») part dans la console, jamais à
 * l'écran : l'utilisateur lit ce qui s'est passé et quoi faire.
 *
 * Lot 29-C : une page qui n'a pas pu être téléchargée n'est pas une panne.
 * Hors ligne, elle n'est « pas encore sur ce téléphone » ; en ligne, c'est
 * qu'une nouvelle version est arrivée — on recharge une fois, seul, sauf
 * pendant une saisie en cours (on le propose alors).
 */
export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, cause: 'autre' };
  }

  static getDerivedStateFromError(error: unknown): State {
    return { hasError: true, cause: estEchecChargementPage(error) ? 'page-non-chargee' : 'autre' };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('ErrorBoundary caught:', error, errorInfo);
    if (estEchecChargementPage(error) && !horsLigne() && !saisieEnCours()) {
      rechargerUneFois();
    }
  }

  private recharger = () => {
    this.setState({ hasError: false, cause: 'autre' });
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    if (this.props.fallback) return this.props.fallback;

    if (this.state.cause === 'page-non-chargee') {
      const hors = horsLigne();
      return (
        <PageShell title={hors ? 'Page indisponible hors ligne' : 'Nouvelle version disponible'} width="narrow">
          <div role="alert" className="flex items-start gap-3 rounded-lg border p-4">
            {hors ? (
              <WifiOff className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <RefreshCw className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <p className="text-sm">
              {hors
                ? 'Cette page n’est pas encore sur cet appareil. Reconnectez-vous à Internet, puis réessayez.'
                : saisieEnCours()
                  ? 'nolyxERP a été mis à jour. Terminez ou notez votre saisie en cours, puis chargez la nouvelle version.'
                  : 'nolyxERP a été mis à jour. Chargez la nouvelle version pour continuer.'}
            </p>
          </div>
          <Button type="button" className="gap-2" onClick={this.recharger}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {hors ? 'Réessayer' : 'Charger la nouvelle version'}
          </Button>
        </PageShell>
      );
    }

    return (
      <PageShell title="Cette page a rencontré un problème" width="narrow">
        <div
          role="alert"
          className="flex items-start gap-3 rounded-lg border border-danger-200 bg-danger-50 p-4 text-danger-800"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <p className="text-sm">Rechargez la page. Si le problème revient, prévenez votre administrateur.</p>
        </div>
        <Button type="button" className="gap-2" onClick={this.recharger}>
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          Recharger la page
        </Button>
      </PageShell>
    );
  }
}
