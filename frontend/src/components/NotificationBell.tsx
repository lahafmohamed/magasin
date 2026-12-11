import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bell, CircleAlert, Truck, Package, Clock, RefreshCw, X, type LucideIcon } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { DocumentCode } from '@/components/ui/document-code';
import { LoadingState, Spinner } from '@/components/ui/loading';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { QueryErrorState } from '@/components/ui/query-state';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useDemandeNotifications } from '../hooks/useDemandeNotifications';
import { usePermission, Permissions } from '../hooks/usePermission';
import { useRouteAccess } from '../hooks/useRouteAccess';

const TYPE_CONFIG: Record<string, { icon: LucideIcon; label: string; color: string }> = {
  awaiting_decision: { icon: CircleAlert, label: 'Décision requise', color: 'text-warning-700' },
  // Seule la décision attend le lecteur : les autres étapes restent neutres
  // (le vert « succès » sur « Clôture requise » disait le contraire).
  awaiting_execution: { icon: Truck, label: 'Exécution requise', color: 'text-muted-foreground' },
  awaiting_closure: { icon: Package, label: 'Clôture requise', color: 'text-muted-foreground' },
  new_request: { icon: Clock, label: 'Nouvelle demande', color: 'text-muted-foreground' },
};

function formatNotificationDate(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('fr-FR', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Cloche des demandes de réapprovisionnement.
 *
 * Un `Popover` et non un menu : un menu Radix bloque la touche Tab, ce qui
 * rendait « Actualiser », « Ignorer » et « Voir toutes les demandes »
 * injoignables au clavier. Masquée pour les rôles qui n'ont aucune demande à
 * traiter (le caissier ne décide, n'exécute ni ne clôture : sa cloche restait
 * vide pour toujours).
 */
export function NotificationBell() {
  const { hasPermission, userRole } = usePermission();
  const canOpen = useRouteAccess();
  const concerned =
    userRole === 'admin' ||
    hasPermission(Permissions.DEMANDE_DECIDE) ||
    hasPermission(Permissions.DEMANDE_EXECUTE) ||
    hasPermission(Permissions.DEMANDE_CLOSE);

  if (!concerned || !canOpen('/demandes')) return null;
  return <NotificationBellPanel />;
}

function NotificationBellPanel() {
  const [open, setOpen] = useState(false);
  const navigating = useRef(false);
  const {
    notifications,
    unreadCount,
    pendingDecisionCount,
    pendingExecutionCount,
    pendingClosureCount,
    lastUpdated,
    isLoading,
    error,
    refresh,
    dismissNotification,
  } = useDemandeNotifications(); // SSE pilote le rafraîchissement ; sondage lent en filet

  const followLink = () => {
    navigating.current = true;
    setOpen(false);
  };

  const handleRefresh = () => {
    if (!isLoading) refresh();
  };

  const pendingSummary = [
    pendingDecisionCount > 0 && { key: 'decision', count: pendingDecisionCount, label: 'à décider', urgent: true },
    pendingExecutionCount > 0 && { key: 'execution', count: pendingExecutionCount, label: 'à exécuter', urgent: false },
    pendingClosureCount > 0 && { key: 'closure', count: pendingClosureCount, label: 'à clôturer', urgent: false },
  ].filter(Boolean) as Array<{ key: string; count: number; label: string; urgent: boolean }>;

  const triggerLabel =
    unreadCount > 0
      ? pendingDecisionCount > 0
        ? `Demandes à traiter : ${unreadCount} en attente, dont ${pendingDecisionCount} à décider`
        : `Demandes à traiter : ${unreadCount} en attente`
      : 'Demandes à traiter';

  const showLoading = notifications.length === 0 && (isLoading || lastUpdated === null);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip label={triggerLabel} side="bottom" enabled={!open}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="relative h-11 w-11 shrink-0 p-0 lg:h-10 lg:w-10"
            aria-label={triggerLabel}
          >
            <Bell className="h-4 w-4" aria-hidden="true" />
            {unreadCount > 0 && (
              <span
                aria-hidden="true"
                className={cn(
                  'absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-3xs font-medium leading-4 tabular-nums ring-2 ring-background lg:right-0.5 lg:top-0.5',
                  pendingDecisionCount > 0
                    ? 'bg-warning-600 text-warning-50'
                    : 'bg-foreground text-background'
                )}
              >
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        align="end"
        collisionPadding={8}
        className="w-[min(22rem,calc(100vw-1rem))] p-0"
        aria-labelledby="demandes-a-traiter-titre"
        onCloseAutoFocus={(event) => {
          // Après un clic sur une demande, le Layout place le focus sur le titre
          // de la page ouverte : ne pas le renvoyer sur la cloche.
          if (navigating.current) {
            event.preventDefault();
            navigating.current = false;
          }
        }}
      >
        <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
          <h2 id="demandes-a-traiter-titre" className="text-sm font-medium">
            Demandes à traiter
          </h2>
          <Button
            variant="ghost"
            size="icon-touch"
            onClick={handleRefresh}
            aria-disabled={isLoading || undefined}
            className={cn(isLoading && 'opacity-60')}
            aria-label="Actualiser les demandes à traiter"
          >
            {isLoading ? <Spinner className="h-4 w-4" /> : <RefreshCw className="h-4 w-4" aria-hidden="true" />}
          </Button>
        </div>

        {pendingSummary.length > 0 && (
          <div className="flex divide-x bg-muted/50 px-2 py-2 text-center text-xs">
            {pendingSummary.map((entry) => (
              <p key={entry.key} className="flex-1 px-2">
                <span
                  className={cn(
                    'block font-medium tabular-nums',
                    entry.urgent ? 'text-warning-700' : 'text-foreground'
                  )}
                >
                  {entry.count}
                </span>
                <span className="text-muted-foreground">{entry.label}</span>
              </p>
            ))}
          </div>
        )}

        <div role="status" aria-live="polite">
          {error && notifications.length > 0 && (
            <div className="flex items-center justify-between gap-2 border-b bg-warning-50 px-3 py-1.5 text-xs text-warning-800">
              <span>Actualisation impossible — {error}</span>
              <button
                type="button"
                onClick={handleRefresh}
                aria-disabled={isLoading || undefined}
                className={cn(
                  'inline-flex min-h-11 shrink-0 items-center rounded-sm px-2 font-medium underline underline-offset-4 hover:text-warning-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:px-1',
                  isLoading && 'opacity-50'
                )}
              >
                Réessayer
              </button>
            </div>
          )}
        </div>

        <div className="max-h-[300px] overflow-y-auto">
          {error && notifications.length === 0 ? (
            <QueryErrorState
              compact
              title="Impossible de charger les demandes à traiter"
              error={error}
              onRetry={handleRefresh}
            />
          ) : showLoading ? (
            <LoadingState message="Chargement des demandes…" className="py-8" />
          ) : notifications.length === 0 ? (
            <div className="px-3 py-8 text-center text-muted-foreground">
              <Bell className="mx-auto mb-2 h-8 w-8 opacity-50" aria-hidden="true" />
              <p className="text-sm font-medium text-foreground">Aucune demande à traiter</p>
              <p className="mt-1 text-xs">Les demandes qui attendent votre action apparaîtront ici</p>
            </div>
          ) : (
            <ul className="divide-y">
              {notifications.map((notification, index) => {
                const config = TYPE_CONFIG[notification.type] ?? {
                  icon: Bell,
                  label: 'Demande',
                  color: 'text-muted-foreground',
                };
                const Icon = config.icon;
                return (
                  <li key={`${notification.id}-${index}`} className="relative flex items-start gap-3 px-3 py-2.5 hover:bg-accent">
                    <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', config.color)} aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <Link
                        to={`/demandes/${notification.id}`}
                        onClick={followLink}
                        className="block truncate rounded-sm text-sm after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        title={notification.numero}
                      >
                        <DocumentCode>{notification.numero}</DocumentCode>
                        <span className="sr-only"> — {config.label}</span>
                      </Link>
                      <p className="line-clamp-2 text-xs text-muted-foreground">{notification.message}</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {config.label} · {formatNotificationDate(notification.timestamp)}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-touch"
                      className="relative z-10 shrink-0"
                      aria-label={`Ignorer la demande ${notification.numero}`}
                      onClick={() => dismissNotification(notification.id)}
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="border-t p-2">
          <Link
            to="/demandes"
            onClick={followLink}
            className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'h-9 w-full')}
          >
            Voir toutes les demandes
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export default NotificationBell;
