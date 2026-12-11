import {
  ChevronDown,
  KeyRound,
  Keyboard,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Sun,
  User,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useAuth } from '../lib/AuthContext';
import { useTheme } from '../lib/ThemeContext';
import { formatUserScope, getUserInitials, ouvrirRechercheGlobale } from '@/lib/navEvents';
import { NotificationBell } from './NotificationBell';
import { useRouteAccess } from '../hooks/useRouteAccess';
import { openShortcutsHelp } from '../hooks/useKeyboardShortcuts';
import { SEARCH_SHORTCUT_ARIA, SEARCH_SHORTCUT_LABEL } from '../lib/platform';

// Cibles tactiles : 44 px sous `lg` (téléphone, tablette du dépôt), 40 px au bureau.
const iconButtonClass = 'h-11 w-11 shrink-0 p-0 lg:h-10 lg:w-10';

export function Topbar({
  collapsed,
  mobileOpen,
  onToggleSidebar,
  onOpenMobile,
}: {
  collapsed: boolean;
  mobileOpen: boolean;
  onToggleSidebar: () => void;
  onOpenMobile: () => void;
}) {
  const { user, logout } = useAuth();
  const { theme, setTheme } = useTheme();
  const canOpen = useRouteAccess();
  const displayName = user ? user.nom_complet?.trim() || user.username : '';
  const initials = getUserInitials(displayName);
  const toggleLabel = collapsed ? 'Agrandir le menu' : 'Réduire le menu';
  const menuItemTouch = 'min-h-11 sm:min-h-0';

  return (
    <header className="flex h-14 items-center gap-1 border-b bg-background px-2 sm:gap-2 sm:px-4">
      {/* Mobile : ouvrir le tiroir */}
      <Button
        variant="ghost"
        size="sm"
        className={cn(iconButtonClass, 'lg:hidden')}
        onClick={onOpenMobile}
        aria-label="Ouvrir le menu"
        aria-haspopup="dialog"
        aria-expanded={mobileOpen}
      >
        <Menu className="h-5 w-5" aria-hidden="true" />
      </Button>

      {/* Bureau : réduire / agrandir le rail */}
      <Tooltip label={toggleLabel} side="bottom">
        <Button
          variant="ghost"
          size="sm"
          className={cn(iconButtonClass, 'hidden lg:inline-flex')}
          onClick={onToggleSidebar}
          aria-label={toggleLabel}
          aria-expanded={!collapsed}
          aria-controls="sidebar-nav"
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          ) : (
            <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
      </Tooltip>

      {/* Déclencheur de la recherche globale */}
      <button
        type="button"
        onClick={ouvrirRechercheGlobale}
        aria-haspopup="dialog"
        aria-keyshortcuts={SEARCH_SHORTCUT_ARIA}
        className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-md border border-transparent bg-muted px-3 text-sm text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:max-w-xs lg:h-10"
      >
        <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="truncate">Rechercher…</span>
        <kbd className="ml-auto hidden h-5 select-none items-center rounded border bg-background px-1.5 font-sans text-2xs font-medium text-muted-foreground sm:inline-flex">
          {SEARCH_SHORTCUT_LABEL}
        </kbd>
      </button>

      <div className="hidden flex-1 sm:block" />

      {user && (
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
          <NotificationBell />

          {/* Menu utilisateur : profil, mot de passe, thème, déconnexion. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-11 gap-2 px-1.5 lg:h-10 lg:px-2"
              >
                <span
                  aria-hidden="true"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground"
                >
                  {initials}
                </span>
                <span
                  className="sr-only lg:not-sr-only lg:max-w-[10rem] lg:truncate lg:text-sm"
                  title={displayName}
                >
                  {displayName}
                </span>
                <span className="sr-only">, menu du compte</span>
                <ChevronDown className="hidden h-3.5 w-3.5 text-muted-foreground sm:inline" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>

            <DropdownMenuContent align="end" collisionPadding={8} className="w-64">
              <DropdownMenuLabel className="font-normal">
                <p className="truncate text-sm font-medium" title={displayName}>
                  {displayName}
                </p>
                {user.email && (
                  <p className="truncate text-xs text-muted-foreground" title={user.email}>
                    {user.email}
                  </p>
                )}
                <p className="mt-1 text-xs text-muted-foreground text-pretty">
                  {formatUserScope(user)}
                </p>
              </DropdownMenuLabel>

              <DropdownMenuSeparator />

              <DropdownMenuItem asChild className={menuItemTouch}>
                <Link to="/profil" className="cursor-pointer gap-2">
                  <User className="h-4 w-4" aria-hidden="true" />
                  Mon profil
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild className={menuItemTouch}>
                <Link to="/profil#mot-de-passe" className="cursor-pointer gap-2">
                  <KeyRound className="h-4 w-4" aria-hidden="true" />
                  Changer mon mot de passe
                </Link>
              </DropdownMenuItem>
              {canOpen('/settings') && (
                <DropdownMenuItem asChild className={menuItemTouch}>
                  <Link to="/settings" className="cursor-pointer gap-2">
                    <Settings className="h-4 w-4" aria-hidden="true" />
                    Paramètres de l’entreprise
                  </Link>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => openShortcutsHelp()} className={cn('gap-2', menuItemTouch)}>
                <Keyboard className="h-4 w-4" aria-hidden="true" />
                Raccourcis clavier
                <kbd className="ml-auto hidden h-5 select-none items-center rounded border bg-background px-1.5 font-sans text-2xs font-medium text-muted-foreground sm:inline-flex">
                  Ctrl + /
                </kbd>
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">Thème</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={theme}
                onValueChange={(value) => setTheme(value as 'light' | 'dark' | 'system')}
              >
                <DropdownMenuRadioItem value="light" className={cn('gap-2', menuItemTouch)}>
                  <Sun className="h-4 w-4" aria-hidden="true" />
                  Clair
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="dark" className={cn('gap-2', menuItemTouch)}>
                  <Moon className="h-4 w-4" aria-hidden="true" />
                  Sombre
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="system" className={cn('gap-2', menuItemTouch)}>
                  <Monitor className="h-4 w-4" aria-hidden="true" />
                  Thème de l’appareil
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>

              <DropdownMenuSeparator />

              <DropdownMenuItem
                variant="destructive"
                onSelect={() => {
                  void logout();
                }}
                className={cn('gap-2', menuItemTouch)}
              >
                <LogOut className="h-4 w-4" aria-hidden="true" />
                Se déconnecter
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </header>
  );
}
