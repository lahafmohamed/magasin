import { useAuth } from '../lib/AuthContext';

/**
 * Permission constants - mirror backend permissions
 */
export const Permissions = {
    // Stock
    STOCK_DEPOT_VIEW: 'stock:depot:view',
    STOCK_DEPOT_WRITE: 'stock:depot:write',
    STOCK_MAGASIN_VIEW: 'stock:magasin:view',
    STOCK_MAGASIN_WRITE: 'stock:magasin:write',

    // Demandes
    DEMANDE_CREATE: 'demande:create',
    DEMANDE_READ: 'demande:read',
    DEMANDE_UPDATE: 'demande:update',
    DEMANDE_SEND: 'demande:send',
    DEMANDE_DECIDE: 'demande:decide',
    DEMANDE_CANCEL: 'demande:cancel',
    DEMANDE_EXECUTE: 'demande:execute',
    DEMANDE_CLOSE: 'demande:close',

    // Transferts
    TRANSFERT_CREATE: 'transfert:create',
    TRANSFERT_CREATE_PROACTIVE: 'transfert:create:proactive',
    TRANSFERT_READ: 'transfert:read',
    /** « Expédier et réceptionner » d'un geste : gérant, admin (lot 13-E). */
    TRANSFERT_EXECUTE: 'transfert:execute',
    TRANSFERT_SHIP: 'transfert:ship',
    /** Réceptionner : le serveur dit pour quel transfert (`peut_recevoir`). */
    TRANSFERT_RECEIVE: 'transfert:receive',
    TRANSFERT_CANCEL: 'transfert:cancel',

    // Ventes
    FACTURE_CREATE: 'facture:create',
    DEVIS_CREATE: 'devis:create',
    DEVIS_UPDATE: 'devis:update',

    // Admin
    ADMIN_FULL: 'admin:full',
} as const;

export type Permission = typeof Permissions[keyof typeof Permissions];

/**
 * Role-based permission matrix (mirror of backend)
 */
const ROLE_PERMISSIONS: Record<string, Permission[]> = {
    admin: Object.values(Permissions),
    depot_staff: [
        Permissions.STOCK_DEPOT_VIEW,
        Permissions.STOCK_DEPOT_WRITE,
        Permissions.STOCK_MAGASIN_VIEW,
        Permissions.DEMANDE_READ,
        Permissions.DEMANDE_DECIDE,
        Permissions.DEMANDE_EXECUTE,
        Permissions.TRANSFERT_CREATE_PROACTIVE,
        Permissions.TRANSFERT_READ,
        Permissions.TRANSFERT_SHIP,
        Permissions.TRANSFERT_RECEIVE,
        // `POST /stock-transfers/:id/cancel` : admin, manager, depot_staff.
        Permissions.TRANSFERT_CANCEL,
    ],
    magasin_staff: [
        Permissions.STOCK_DEPOT_VIEW,
        Permissions.STOCK_MAGASIN_VIEW,
        Permissions.STOCK_MAGASIN_WRITE,
        Permissions.DEMANDE_CREATE,
        Permissions.DEMANDE_READ,
        Permissions.DEMANDE_UPDATE,
        Permissions.DEMANDE_SEND,
        Permissions.DEMANDE_CANCEL,
        Permissions.DEMANDE_CLOSE,
        Permissions.TRANSFERT_READ,
        Permissions.TRANSFERT_RECEIVE,
        Permissions.FACTURE_CREATE,
        Permissions.DEVIS_CREATE,
        Permissions.DEVIS_UPDATE,
    ],
    viewer: [
        Permissions.STOCK_DEPOT_VIEW,
        Permissions.STOCK_MAGASIN_VIEW,
        Permissions.DEMANDE_READ,
        Permissions.TRANSFERT_READ,
    ],
    // D2 (2026-10-23) : le gérant décide et exécute les demandes comme
    // l'administrateur, et peut aussi les modifier, envoyer, annuler et clôturer.
    manager: [
        Permissions.STOCK_DEPOT_VIEW,
        Permissions.STOCK_DEPOT_WRITE,
        Permissions.STOCK_MAGASIN_VIEW,
        Permissions.STOCK_MAGASIN_WRITE,
        Permissions.DEMANDE_CREATE,
        Permissions.DEMANDE_READ,
        Permissions.DEMANDE_UPDATE,
        Permissions.DEMANDE_SEND,
        Permissions.DEMANDE_DECIDE,
        Permissions.DEMANDE_CANCEL,
        Permissions.DEMANDE_EXECUTE,
        Permissions.DEMANDE_CLOSE,
        Permissions.TRANSFERT_CREATE,
        Permissions.TRANSFERT_CREATE_PROACTIVE,
        Permissions.TRANSFERT_READ,
        Permissions.TRANSFERT_EXECUTE,
        Permissions.TRANSFERT_SHIP,
        Permissions.TRANSFERT_RECEIVE,
        Permissions.TRANSFERT_CANCEL,
        Permissions.FACTURE_CREATE,
        Permissions.DEVIS_CREATE,
        Permissions.DEVIS_UPDATE,
    ],
    // Le caissier ne fait pas de demandes : l'API lui refuse le détail, l'envoi
    // et la modification (un brouillon créé ne pouvait jamais partir).
    // Ni devis (lot 24-A1) : `POST /devis` et la lecture des devis sont au
    // vendeur et aux responsables (`salesDocuments` de `routeAccess.ts`).
    caissier: [
        Permissions.STOCK_MAGASIN_VIEW,
        Permissions.STOCK_MAGASIN_WRITE,
        Permissions.TRANSFERT_READ,
        Permissions.TRANSFERT_RECEIVE,
        Permissions.FACTURE_CREATE,
    ],
};

/**
 * Hook for checking permissions based on user's role
 */
export function usePermission() {
    const { user } = useAuth();

    const userRole = user?.role || '';
    const userPermissions = ROLE_PERMISSIONS[userRole] || [];

    /**
     * Check if user has specific permission
     */
    const hasPermission = (permission: Permission): boolean => {
        return userPermissions.includes(permission);
    };

    return {
        hasPermission,
        userRole,
        userPermissions,
    };
}

export default usePermission;
