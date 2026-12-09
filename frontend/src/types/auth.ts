/** Lot 13-C : un emplacement où l'utilisateur travaille (`GET /auth/me`). */
export interface EmplacementAffecte {
  id: number;
  code: string;
  nom: string;
  location_type: 'depot' | 'magasin' | 'defectueux' | null;
  actif: boolean;
  est_defaut: boolean;
}

export interface User {
  id: number;
  username: string;
  email: string | null;
  nom_complet: string | null;
  role: 'admin' | 'manager' | 'caissier' | 'depot_staff' | 'magasin_staff' | 'viewer';
  actif: boolean;
  must_change_password: boolean;
  dernier_login: string | null;
  /**
   * Lot 13-C : rendus par `GET /auth/me` seulement — absents juste après la
   * connexion (la réponse de `/auth/login` ne les porte pas) jusqu'à la
   * relecture suivante. Un écran qui s'en sert garde donc un repli.
   */
  emplacements?: EmplacementAffecte[];
  /** L'emplacement par défaut de la fiche utilisateur ; `null` s'il n'en a pas. */
  emplacement_defaut_id?: number | null;
  /** Admin et gérant travaillent partout, sans affectation. */
  tous_emplacements?: boolean;
}

export interface AuthResponse {
  success: boolean;
  data: {
    user: User;
    token: string;
  };
}

export interface LoginInput {
  username: string;
  password: string;
}

export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  details?: { field: string; message: string }[];
}
