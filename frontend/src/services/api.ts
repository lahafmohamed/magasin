import axios, { AxiosError, type AxiosResponse } from 'axios';
import { Produit, FactureComplete, StatsDashboard, Tiers } from '../types';
import type { PaymentMethod } from '../utils/paymentMethod';
import { isCredentialError, issueIncertaine } from '../utils/errors';
import { signalerEchecReseau, signalerReponse } from '../hooks/useNetworkStatus';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface Page<T> {
  data: T[];
  pagination: PaginationMeta;
}

/** Page de liste accompagnée d'agrégats calculés sur tout le jeu filtré (`summary`). */
export interface PageWithSummary<T, S = Record<string, unknown>> extends Page<T> {
  summary?: S;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/**
 * Normalize the API envelope without mutating arrays. Paginated endpoints keep
 * their rows and metadata in a stable `{ data, pagination }` contract, plus the
 * backend `summary` when there is one (totals over the whole filtered set, e.g.
 * Relances « Total à recouvrer » — dropping it showed « 0 FCFA » while clients
 * owed millions).
 */
export function normalizeApiResponseBody(body: unknown): unknown {
  if (!isRecord(body) || !('success' in body)) {
    return body;
  }

  if (!('data' in body)) {
    return body;
  }

  if (body.pagination && Array.isArray(body.data)) {
    return {
      data: body.data,
      pagination: body.pagination,
      ...('summary' in body && body.summary !== undefined ? { summary: body.summary } : {}),
    };
  }

  return body.data;
}

type CreateProduitPayload = Omit<Produit, 'id' | 'stock' | 'code_barre' | 'reference'> & {
  /** Facultative : vide, l'API donne une référence « P-00001 » (lot 10-E). */
  reference?: string;
  stock?: number;
  location_id?: number;
  initial_stock?: number;
  fournisseur_id?: number | null;
  // Optionnel côté serveur : une chaîne vide est enregistrée comme NULL
  // (la colonne est UNIQUE, deux '' entreraient en conflit).
  code_barre?: string | null;
};

/** Lot 10-B : effet d'une correction de coût, avant et après. */
export interface CorrectionCout {
  produit_id: number;
  reference: string;
  nom: string;
  apercu: boolean;
  quantite: number;
  cout_avant: number;
  cout_apres: number;
  valeur_avant: number;
  valeur_apres: number;
  ecart: number;
  sites: Array<{ location_id: number; nom: string; quantite: number; cout_avant: number; valeur_avant: number; valeur_apres: number }>;
}

type UpdateProduitPayload = Partial<Omit<Produit, 'id'>> & {
  fournisseur_id?: number | null;
};

declare module 'axios' {
  interface AxiosRequestConfig {
    /**
     * Garde l'enveloppe `{ success, data, message }` intacte : pour les appels
     * dont la phrase de confirmation du serveur (`message`) doit atteindre le
     * toast (encaissement).
     */
    keepEnvelope?: boolean;
  }
}

export const api = axios.create({
  baseURL: '/api',
  // Auth is carried by the httpOnly `auth_token` cookie — send it on every request.
  withCredentials: true,
});

/** Corps renvoyé par l'ancien service worker quand le réseau coupait. */
const OLD_SERVICE_WORKER_OFFLINE = 'Hors ligne';

/**
 * Lot 29-A : une réponse 2xx dont l'enveloppe dit `success: false` n'est pas
 * un succès. Le serveur n'en envoie jamais (ses refus ont un statut 4xx/5xx).
 * C'est ce que répondait l'ancien service worker à une coupure réseau
 * (`{ success: false, error: 'Hors ligne' }`, statut 200), et il reste actif
 * sur une page ouverte avant la mise à jour : sans ce rejet, chaque écran
 * affichait son message de succès (« Vente enregistrée ») sans rien écrire.
 *
 * Le corps de l'ancien service worker devient une erreur réseau (« Serveur
 * injoignable »). Tout autre refus garde sa réponse, donc son message.
 */
export function failedEnvelopeError(response: AxiosResponse): AxiosError | null {
  const body: unknown = response.data;
  if (!isRecord(body) || body.success !== false) return null;
  if (body.error === OLD_SERVICE_WORKER_OFFLINE) {
    return new AxiosError('Network Error', AxiosError.ERR_NETWORK, response.config, response.request);
  }
  return new AxiosError(
    'Request failed',
    AxiosError.ERR_BAD_RESPONSE,
    response.config,
    response.request,
    response
  );
}

// Response interceptor: refuse a failed envelope, then unwrap non-paginated
// data and preserve paginated pages.
api.interceptors.response.use(
  (response) => {
    const failed = failedEnvelopeError(response);
    if (failed) {
      // Lot 29-B : le corps de l'ancien service worker est une coupure.
      if (!failed.response) signalerEchecReseau();
      return Promise.reject(failed);
    }
    signalerReponse();
    if (response.config?.keepEnvelope) return response;
    return { ...response, data: normalizeApiResponseBody(response.data) };
  },
  (error) => {
    // Lot 29-B : aucune réponse = réseau coupé (bandeau, boutons d'écriture
    // grisés) ; toute réponse, même un refus, prouve que le serveur répond.
    if (issueIncertaine(error)) signalerEchecReseau();
    else if (error?.response) signalerReponse();
    // On token expiry / auth failure, clear the session and bounce to login —
    // mirrors authService so requests through this instance don't fail silently.
    // A wrong password (`/auth/login`, `/auth/change-password`) is not an
    // expired session: no reload, the page shows the reason.
    if (error.response?.status === 401 && !isCredentialError(error)) {
      try {
        localStorage.removeItem('auth_user');
      } catch {
        /* stockage indisponible */
      }
      if (!window.location.pathname.startsWith('/login')) {
        window.location.href = '/login';
      }
    }
    // Lot 27-B1 : un téléchargement refusé (relevé sans mouvement client, reçu
    // d'une déduction d'avoir…) porte son message JSON dans un Blob : relu ici,
    // l'écran dit la raison du serveur au lieu du message de repli.
    return lireCorpsBlob(error).then(() => Promise.reject(error));
  }
);

async function lireCorpsBlob(error: { response?: { data?: unknown } } | undefined): Promise<void> {
  const data = error?.response?.data;
  if (typeof Blob === 'undefined' || !(data instanceof Blob) || !/json/i.test(data.type)) return;
  try {
    const texte =
      typeof data.text === 'function'
        ? await data.text()
        : await new Promise<string>((resolve, reject) => {
            const lecteur = new FileReader();
            lecteur.onload = () => resolve(String(lecteur.result));
            lecteur.onerror = () => reject(lecteur.error);
            lecteur.readAsText(data);
          });
    error!.response!.data = JSON.parse(texte);
  } catch {
    /* corps illisible : le message de repli s'affiche */
  }
}

// ========== PRODUITS ==========
/** Ligne de `GET /produits/:id/stock-emplacements` (quantités seulement). */
export interface StockEmplacement {
  location_id: number;
  code: string;
  nom: string;
  location_type: string;
  quantite: number;
}

export const produitService = {
  getAll: async (
    search?: string,
    categorie?: string,
    lowStock?: boolean,
    page = 1,
    limit = 20,
    sort = 'nom',
    order = 'asc',
    locationId?: number
  ): Promise<any> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (categorie) params.append('categorie', categorie);
    if (lowStock) params.append('low_stock', 'true');
    if (locationId) params.append('location_id', locationId.toString());
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    params.append('sort', sort);
    params.append('order', order);
    const { data } = await api.get(`/produits?${params}`);
    return data;
  },

  /**
   * Lot 3 : un EAN-13 interne (plage 20…) pour chaque produit sans
   * code-barres ; un produit qui en a déjà un le garde (gérant, admin).
   */
  genererCodesBarres: async (
    produitIds: number[]
  ): Promise<{ produits: { produit_id: number; nom: string; code_barre: string; cree: boolean }[]; message: string }> => {
    const { data: body } = await api.post('/produits/codes-barres', { produit_ids: produitIds }, { keepEnvelope: true });
    return { produits: Array.isArray(body?.data) ? body.data : [], message: body?.message ?? '' };
  },

  getReorderSuggestions: async (): Promise<any[]> => {
    const { data } = await api.get('/produits/reorder-suggestions');
    return data?.data ?? data ?? [];
  },

  create: async (produit: CreateProduitPayload): Promise<{ id: number }> => {
    const { data } = await api.post('/produits', produit);
    return data;
  },

  /**
   * Lot 10-B : n'envoyer que les champs modifiés ; `version` = `updated_at` lu
   * à l'ouverture de la fiche (`If-Match`) — 409 si quelqu'un l'a changée depuis.
   */
  update: async (id: number, produit: UpdateProduitPayload, options: { version?: string | null } = {}): Promise<void> => {
    await api.put(
      `/produits/${id}`,
      produit,
      options.version ? { headers: { 'If-Match': `"${options.version}"` } } : undefined
    );
  },

  /** Lot 10-B : corriger le coût (gérant, admin). `apercu` rend l'effet sans rien écrire. */
  corrigerCout: async (
    id: number,
    payload: { cout: number; motif?: string; apercu?: boolean }
  ): Promise<CorrectionCout> => {
    const { data } = await api.post(`/produits/${id}/corriger-cout`, payload);
    return data;
  },

  delete: async (id: number): Promise<void> => {
    await api.delete(`/produits/${id}`);
  },

  /** Fiche produit complète — porte `fournisseur_id`, absent de la liste. */
  getById: async (id: number): Promise<Produit & { fournisseur_id?: number | string | null; [key: string]: unknown }> => {
    const { data } = await api.get(`/produits/${id}`);
    return data;
  },

  /**
   * Mouvement de stock motivé (`POST /produits/:id/mouvements`, admin et
   * manager — lot 12-D) : `ajustement` ou `perte`, `quantite` signée (≠ 0),
   * `motif_code` obligatoire (une perte : casse, vol, périmé, consommation,
   * don), `raison` en précision. Sans `location_id`, l'emplacement principal.
   * « Fixer à » (lot 12-A) : `fixer_a` + `stock_lu` à la place de `quantite` —
   * le serveur calcule l'écart, 409 `STOCK_MODIFIE` si le stock a bougé ;
   * pendant un inventaire, 409 `INVENTAIRE_EN_COURS` (`inventaire_id`).
   */
  addStockMovement: async (
    id: number,
    payload: {
      type_mouvement: 'ajustement' | 'perte';
      quantite?: number;
      fixer_a?: number;
      stock_lu?: number;
      location_id?: number;
      motif_code: 'casse' | 'vol' | 'perime' | 'erreur' | 'consommation' | 'don' | 'trouve';
      raison?: string;
    }
  ): Promise<unknown> => {
    const { data } = await api.post(`/produits/${id}/mouvements`, payload);
    return data;
  },

  getStockValuation: async (): Promise<any> => {
    const { data } = await api.get('/produits/stock-valuation');
    return data;
  },

  getStockByCategory: async (): Promise<any[]> => {
    const { data } = await api.get('/produits/stock-by-category');
    return data;
  },

  /** Lot 07-C : quantités du produit par emplacement actif (le plus fourni d'abord). */
  getStockEmplacements: async (id: number): Promise<StockEmplacement[]> => {
    const { data } = await api.get(`/produits/${id}/stock-emplacements`);
    return Array.isArray(data) ? data : data?.data ?? [];
  },

  getStockHistory: async (id: number, limit = 50): Promise<any[]> => {
    const { data } = await api.get(`/produits/${id}/mouvements?limit=${limit}`);
    return data;
  },

  getPurchaseInfo: async (id: number): Promise<any> => {
    const { data } = await api.get(`/produits/${id}/info-achat`);
    return data;
  },

  searchFuzzy: async (query: string, limit = 10, threshold = 0.1): Promise<any[]> => {
    const params = new URLSearchParams();
    params.append('q', query);
    params.append('limit', limit.toString());
    params.append('threshold', threshold.toString());
    const { data } = await api.get(`/produits/search/fuzzy?${params}`);
    return data;
  },
};

// ========== VENTES (Magasin-only product picker) ==========
// Used exclusively by Facture and Devis forms. Backend filters dépôt at SQL level
// and rejects non-magasin location_id with HTTP 422.
export const ventesService = {

  getLocations: async (): Promise<any> => {
    const { data } = await api.get('/produits/ventes/locations');
    return data;
  },

  searchFuzzy: async (query: string, limit = 10, locationId?: number): Promise<any[]> => {
    const params = new URLSearchParams();
    params.append('q', query);
    params.append('limit', limit.toString());
    if (locationId) params.append('location_id', locationId.toString());
    const { data } = await api.get(`/produits/search/fuzzy?${params}`);
    // Filter by location stock if locationId is provided
    if (locationId && Array.isArray(data)) {
      return data.filter((p: any) => (p.stock || 0) > 0);
    }
    return data;
  },
};

// ========== TIERS (unified) ==========
export const tiersService = {
  getAll: async (options: {
    search?: string;
    role?: 'client' | 'fournisseur' | 'mixte' | 'all';
    page?: number;
    limit?: number;
    sort?: string;
    order?: string;
    /** Lot 19-A : les contacts archivés au lieu des contacts actifs. */
    archives?: boolean;
  } = {}): Promise<any> => {
    const params = new URLSearchParams();
    if (options.search) params.append('search', options.search);
    if (options.role) params.append('role', options.role);
    if (options.archives) params.append('archives', 'true');
    params.append('page', (options.page || 1).toString());
    params.append('limit', (options.limit || 20).toString());
    if (options.sort) params.append('sort', options.sort);
    if (options.order) params.append('order', options.order);
    const { data } = await api.get(`/tiers?${params}`);
    return data;
  },

  search: async (q: string, role?: 'client' | 'fournisseur'): Promise<any[]> => {
    const params = new URLSearchParams({ q });
    if (role) params.append('role', role);
    const { data } = await api.get(`/tiers/search?${params}`);
    return Array.isArray(data) ? data : data?.data || [];
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/tiers/${id}`);
    return data;
  },

  getCompte: async (id: number, from?: string, to?: string): Promise<any> => {
    const params = new URLSearchParams();
    if (from) params.append('from', from);
    if (to) params.append('to', to);
    const { data } = await api.get(`/tiers/${id}/compte?${params}`);
    return data;
  },

  downloadRelevePdf: async (id: number, raisonSociale: string, from?: string, to?: string): Promise<void> => {
    const params = new URLSearchParams();
    if (from) params.append('from', from);
    if (to) params.append('to', to);
    const response = await api.get(`/tiers/${id}/releve-detaille/pdf?${params}`, { responseType: 'blob' });
    const url = window.URL.createObjectURL(response.data);
    const a = document.createElement('a');
    a.href = url;
    a.download = `releve-${raisonSociale.replace(/\s+/g, '_')}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  },

  create: async (payload: {
    raison_sociale: string;
    prenom?: string;
    telephone?: string;
    email?: string;
    adresse?: string;
    nif?: string;
    rccm?: string;
    est_client: boolean;
    est_fournisseur: boolean;
    /** Lot 06-A : `null` = sans limite, 0 = pas de crédit, > 0 = plafond. */
    credit_max?: number | null;
    delai_paiement?: string;
    delai_livraison?: number;
    notes?: string;
  }): Promise<any> => {
    const { data } = await api.post('/tiers', payload);
    return data;
  },

  update: async (id: number, payload: Record<string, any>): Promise<any> => {
    const { data } = await api.put(`/tiers/${id}`, payload);
    return data;
  },

  /**
   * Lot 19-A : un contact qui a des pièces ne se supprime pas, il s'archive —
   * il sort des listes et des recherches, sa fiche et « Crédit clients » le
   * gardent. Gérant et admin ; le Client comptoir ne s'archive pas.
   */
  archiver: async (id: number): Promise<{ success: boolean; data: Tiers }> => {
    const { data } = await api.post(`/tiers/${id}/archiver`);
    return data;
  },

  reactiver: async (id: number): Promise<{ success: boolean; data: Tiers }> => {
    const { data } = await api.post(`/tiers/${id}/reactiver`);
    return data;
  },

  /**
   * Client de passage « Client comptoir » (code `PASS`), lisible par tous les
   * rôles — présélectionné pour le caissier dans la nouvelle facture (D4).
   * `null` quand l'instance n'en a pas (le serveur répond 404).
   */
  getComptoir: async (): Promise<ComptoirClient | null> => {
    try {
      const { data } = await api.get('/tiers/comptoir');
      return data ?? null;
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 404) return null;
      throw err;
    }
  },

  /**
   * Création d'un CLIENT depuis un formulaire de vente (D4) — ouverte au
   * caissier et au personnel magasin, qui ne créent jamais de fournisseur ni de
   * plafond de crédit (le serveur refuse en 403, message en français, et force
   * `credit_max` à 0 pour ces rôles : pas de crédit, lot 06-A). Renvoie le contact créé (`id`,
   * `raison_sociale`, …).
   */
  createClient: async (payload: {
    raison_sociale: string;
    prenom?: string;
    telephone?: string;
    email?: string;
    adresse?: string;
    notes?: string;
  }): Promise<any> => {
    const { data } = await api.post('/tiers', { ...payload, est_client: true, est_fournisseur: false });
    return data;
  },

  recordAcompteClient: async (id: number, payload: {
    montant: number;
    methode_paiement: string;
    notes?: string;
    magasin_id?: number;
    reference_number?: string;
    idempotency_key?: string;
    session_caisse_id?: number;
  }): Promise<any> => {
    const { data } = await api.post(`/tiers/${id}/acomptes-client`, payload);
    return data;
  },

  recordAcompteFournisseur: async (id: number, payload: {
    montant: number;
    methode_paiement: string;
    notes?: string;
    magasin_id?: number;
    reference_number?: string;
    idempotency_key?: string;
    session_caisse_id?: number;
  }): Promise<any> => {
    const { data } = await api.post(`/tiers/${id}/acomptes-fournisseur`, payload);
    return data;
  },

  createCompensation: async (id: number, payload: {
    date_compensation: string;
    montant: number;
    notes?: string;
    /** Lot 04-J : les factures éteintes, des deux côtés (au moins une de chaque). */
    factures_client_ids: number[];
    factures_fournisseur_ids: number[];
  }): Promise<any> => {
    const { data } = await api.post(`/tiers/${id}/compensation`, payload);
    return data;
  },

  /** Lot 04-J : factures dues des deux côtés, pour choisir ce que la compensation éteint. */
  getFacturesCompensables: async (id: number): Promise<FacturesCompensables> => {
    const { data } = await api.get(`/tiers/${id}/compensation/factures`);
    return {
      client: Array.isArray(data?.client) ? data.client : [],
      fournisseur: Array.isArray(data?.fournisseur) ? data.fournisseur : [],
    };
  },

  /** Lot 04-J : défait une compensation d'un geste (motif obligatoire). */
  annulerCompensation: async (id: number, compensationId: number, motif: string): Promise<any> => {
    const { data } = await api.post(`/tiers/${id}/compensations/${compensationId}/annuler`, { motif });
    return data;
  },

  getCompensations: async (id: number): Promise<any[]> => {
    const { data } = await api.get(`/tiers/${id}/compensations`);
    return Array.isArray(data) ? data : data?.data || [];
  },

  /**
   * Revérifie l'affectation des paiements d'un client (admin). E1 : chaque
   * paiement reste sur sa facture ; seuls acomptes et avoirs sans facture
   * désignée vont aux plus anciennes. `message` : phrase du serveur
   * (« Paiements vérifiés : aucune facture ne change. »).
   */
  recomputeAllocation: async (id: number): Promise<{ message?: string; data?: unknown }> => {
    const { data: body } = await api.post(`/tiers/${id}/recompute-allocation`, undefined, { keepEnvelope: true });
    const message = isRecord(body) && typeof body.message === 'string' ? body.message : undefined;
    return { message, data: isRecord(body) ? body.data : undefined };
  },
};

/** `GET /tiers/comptoir`. */
export interface ComptoirClient {
  id: number;
  code: string;
  raison_sociale: string;
  prenom: string | null;
  telephone: string | null;
  email: string | null;
  est_client: boolean;
  est_fournisseur: boolean;
}

// ========== ACOMPTES ==========
export const acompteService = {

  apply: async (id: number, payload: { facture_id: number; montant: number; idempotency_key?: string }): Promise<any> => {
    const { data } = await api.post(`/acomptes/${id}/apply`, payload);
    return data;
  },
  refund: async (id: number, payload: {
    montant: number;
    methode_paiement: string;
    session_caisse_id?: number;
    notes?: string;
    idempotency_key?: string;
  }): Promise<any> => {
    const { data } = await api.post(`/acomptes/${id}/refund`, payload);
    return data;
  },
  listForClient: async (tiersId: number): Promise<any[]> => {
    const { data } = await api.get(`/tiers/${tiersId}/acomptes-client/disponibles`);
    return data ?? [];
  },
};

// ========== ACOMPTES FOURNISSEUR ==========
export const acompteFournisseurService = {

  apply: async (id: number, payload: { facture_id: number; montant: number; idempotency_key?: string }): Promise<any> => {
    const { data } = await api.post(`/acomptes/fournisseur/${id}/apply`, payload);
    return data;
  },
  refund: async (id: number, payload: {
    montant: number;
    methode_paiement: string;
    session_caisse_id?: number;
    notes?: string;
    idempotency_key?: string;
  }): Promise<any> => {
    const { data } = await api.post(`/acomptes/fournisseur/${id}/refund`, payload);
    return data;
  },
  listForFournisseur: async (tiersId: number): Promise<any[]> => {
    const { data } = await api.get(`/tiers/${tiersId}/acomptes-fournisseur/disponibles`);
    return data ?? [];
  },
};


// ========== FACTURES ==========
export const factureService = {
  /**
   * Lot 23-B : `filtres` borne la période (jours entiers, `AAAA-MM-JJ`) et les
   * boutiques ; la réponse porte `summary` (nombre, total, non soldées, reste
   * dû de la période), compté par le serveur quel que soit `statut`.
   */
  getAll: async (
    search?: string,
    statut?: string,
    page = 1,
    limit = 20,
    sort = 'date_facture',
    order = 'desc',
    filtres: { du?: string; au?: string; locationIds?: number[] } = {}
  ): Promise<any> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    params.append('sort', sort);
    params.append('order', order);
    if (filtres.du) params.append('du', filtres.du);
    if (filtres.au) params.append('au', filtres.au);
    if (filtres.locationIds && filtres.locationIds.length > 0) params.append('location_id', filtres.locationIds.join(','));
    const { data } = await api.get(`/factures?${params}`);
    return data;
  },

  getById: async (id: number): Promise<FactureComplete> => {
    const { data } = await api.get(`/factures/${id}`);
    return data;
  },

  /**
   * Lot 03-B : chaque ligne porte le prix saisi et sa remise (% puis montant) ;
   * la remise sur le total est répartie sur les lignes par le serveur. Tout
   * champ inconnu est refusé (400), une remise trop grande aussi (422).
   */
  create: async (facture: {
    tiers_id: number;
    client_id?: number;
    location_id?: number;
    lignes: {
      produit_id: number;
      quantite: number;
      prix_unitaire: number;
      remise_pct?: number;
      remise_montant?: number;
    }[];
    remise_globale?: number;
    remise_globale_pct?: number;
    notes?: string;
    /**
     * Une clé par saisie : un renvoi (coupure, double clic) avec la même clé et
     * le même contenu rend la facture déjà enregistrée (`idempotent: true`) ;
     * avec un autre contenu, 409 `CLE_FACTURE_CONFLIT` (`facture_id` dans le refus).
     */
    idempotency_key?: string;
  }): Promise<FactureCreeeResult> => {
    const { data } = await api.post('/factures', facture);
    return data;
  },

  /**
   * La facture enregistrée sous cette clé de saisie (404 `FACTURE_ABSENTE`
   * sinon) : « Nouvelle facture » la relit après une coupure.
   */
  getParCle: async (cle: string): Promise<FactureParCle> => {
    const { data } = await api.get(`/factures/par-cle/${encodeURIComponent(cle)}`);
    return data;
  },

  /**
   * Vente comptoir (lot 2) : facture + encaissement en une transaction. Rien
   * n'est enregistré si l'encaissement échoue (caisse fermée → 409
   * `CAISSE_FERMEE`). Sans `tiers_id`, le client comptoir.
   */
  createVenteComptoir: async (vente: {
    tiers_id?: number;
    location_id?: number;
    lignes: { produit_id: number; quantite: number; prix_unitaire: number }[];
    paiements: { methode_paiement: PaymentMethod; montant?: number; reference?: string }[];
    especes_recues?: number;
    idempotency_key?: string;
  }): Promise<VenteComptoirResult> => {
    const { data } = await api.post('/factures/comptoir', vente);
    return data;
  },

  /** Lot 07-A : la vente enregistrée sous cette clé (404 si aucune). */
  getVenteComptoir: async (cle: string): Promise<VenteComptoirResult> => {
    const { data } = await api.get(`/factures/comptoir/${encodeURIComponent(cle)}`);
    return data;
  },

  getStats: async (): Promise<StatsDashboard> => {
    const { data } = await api.get('/factures/stats');
    // Unwrap nested data if needed
    return data.data || data;
  },

  /**
   * Change le statut d'une facture (admin, manager). `annulee` n'est accepté
   * que pour une facture sans paiement — U-24 « Annuler la facture ».
   */
  /**
   * Change le statut manuel d'une facture. `annulee` contre-passe ses écritures
   * et remet ses articles en stock côté serveur ; `message` résume l'effet.
   */
  updateStatut: async (
    id: number,
    statut: 'payee' | 'partielle' | 'en_attente' | 'annulee'
  ): Promise<{ message?: string } | undefined> => {
    const { data } = await api.put(`/factures/${id}/statut`, { statut });
    return data;
  },

  /** Supprime une facture (admin, manager) ; `restaurerStock` remet les quantités en stock. */
  delete: async (id: number, restaurerStock = false): Promise<void> => {
    await api.delete(`/factures/${id}`, { data: { restaurer_stock: restaurerStock } });
  },

  exportAll: async (search?: string, statut?: string): Promise<any> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    const { data } = await api.get(`/factures/export?${params}`);
    return data;
  },

  getRevenueTrends: async (days = 30): Promise<any[]> => {
    const { data } = await api.get(`/factures/revenue-trends?days=${days}`);
    return data;
  },

  getTopProducts: async (limit = 5): Promise<any[]> => {
    const { data } = await api.get(`/factures/top-products?limit=${limit}`);
    return data;
  },

  getTopClients: async (limit = 5): Promise<any[]> => {
    const { data } = await api.get(`/factures/top-clients?limit=${limit}`);
    return data;
  },

  /** PDF de la facture généré par le serveur (`GET /factures/:id/pdf`), téléchargé. */
  downloadPdf: async (id: number, numero?: string): Promise<void> => {
    await downloadPdfBlob(`/factures/${id}/pdf`, pdfFilename('facture', numero ?? id));
  },
};

// ========== PAIEMENTS ==========
/**
 * Résultat d'un encaissement (contrat backend D3, `201`) : le montant saisi est
 * enregistré tel quel ; les acomptes ne sont pris que sur demande explicite
 * (`appliquer_acomptes: true`). `message` est la phrase française du serveur
 * qui dit ce qui a été enregistré — à reprendre telle quelle dans le toast.
 *
 * Erreurs (à lire avec `getErrorCode(err)` / `getErrorMessage(err)`) :
 *  - 409 `CAISSE_FERMEE` — espèces sans caisse ouverte (« La caisse de ce
 *    magasin est fermée : ouvrez-la avant d’encaisser des espèces. ») ;
 *  - 409 `STALE_CASH_SESSION` — session de caisse ouverte depuis trop longtemps ;
 *  - 422 — montant supérieur au reste dû.
 */
/** Réponse de `POST /factures` (201, ou 200 pour une saisie déjà enregistrée). */
export interface FactureCreeeResult {
  id: number;
  numero_facture: string;
  total: number;
  /** Vrai quand la clé de saisie désignait une facture déjà enregistrée. */
  idempotent?: boolean;
}

/** Réponse de `GET /factures/par-cle/:cle`. */
export interface FactureParCle {
  id: number;
  numero_facture: string;
  total: number;
  statut: string;
  date_facture: string | null;
}

/** Réponse de `POST /factures/comptoir`. */
export interface VenteComptoirResult {
  /** Vrai quand la clé d'idempotence désignait une vente déjà enregistrée. */
  idempotent: boolean;
  facture_id: number;
  numero_facture: string;
  total: number;
  paiements: { paiement_id: number | null; methode_paiement: PaymentMethod; montant: number }[];
  especes_recues: number | null;
  monnaie_rendue: number;
  message: string;
  /** Lot 07-F : référence déjà servie dans les dernières 24 heures (jamais un refus). */
  avertissements?: string[];
}

export interface PaiementResult {
  /** Rejeu d'une même `idempotency_key` : rien n'a été encaissé deux fois. */
  idempotent?: boolean;
  facture_id: number;
  numero_facture: string;
  /** Montant saisi = `applique_depuis_acomptes` + `direct_montant`. */
  montant_recu: number;
  /** Pris sur les acomptes du client (0 sans `appliquer_acomptes`). */
  applique_depuis_acomptes: number;
  applications: { acompte_id: number; paiement_id: number; montant: number }[];
  direct_paiement_id: number | null;
  /** Encaissé dans `methode_paiement` (dans le tiroir quand c'est des espèces). */
  direct_montant: number;
  methode_paiement: PaymentMethod;
  session_caisse_id: number | null;
  mouvement_caisse_id: number | null;
  encaisse_en_caisse: boolean;
  /** État de la facture après le paiement. */
  reste_du: number;
  statut_facture: string;
  /** Acomptes du client encore disponibles. */
  acomptes_disponibles: number;
  /** Phrase de confirmation du serveur (« Paiement de 70 000 FCFA enregistré en espèces… »). */
  message: string;
  /** Lot 07-F : la même référence a déjà servi dans les dernières 24 heures (jamais un refus). */
  avertissement?: string | null;
}

export const paiementService = {
  create: async (factureId: number, paiement: {
    montant: number;
    methode_paiement: PaymentMethod;
    date_paiement?: string;
    reference?: string;
    notes?: string;
    /** Clé unique par ouverture du formulaire : un double envoi n'encaisse qu'une fois. */
    idempotency_key?: string;
    session_caisse_id?: number;
    /** D3 : utiliser d'abord les acomptes du client — jamais implicite (défaut `false`). */
    appliquer_acomptes?: boolean;
    /** @deprecated Sans effet depuis D3 : les acomptes ne sont plus appliqués d'office. */
    skip_acompte_application?: boolean;
  }): Promise<PaiementResult> => {
    // Enveloppe gardée : la phrase `message` du serveur est au niveau racine.
    const { data: body } = await api.post(`/factures/${factureId}/paiements`, paiement, {
      keepEnvelope: true,
    });
    const result = (body && typeof body === 'object' && 'data' in body ? body.data : body) ?? {};
    return { ...result, message: body?.message ?? result.message ?? '' } as PaiementResult;
  },

  /** Paiements actifs d'une facture, clé anti-doublon comprise (lot 29-B : relecture après coupure). */
  listForFacture: async (factureId: number): Promise<Array<{ id: number; montant: number | string; idempotency_key: string | null }>> => {
    const { data } = await api.get(`/factures/${factureId}/paiements`);
    return Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
  },

  getStats: async (): Promise<any> => {
    const { data } = await api.get('/paiements/stats');
    return data;
  },

  delete: async (id: number): Promise<void> => {
    await api.delete(`/paiements/${id}`);
  },

  /**
   * Lot 08-K : changer le mode d'un paiement (gérant, admin). Caisse ouverte :
   * contre-passation et nouveau mouvement ; journée close : correction dans la
   * caisse ouverte, l'écart corrigé de la journée close à côté du sien.
   */
  changerMode: async (
    id: number,
    payload: { methode_paiement: PaymentMethod; motif: string }
  ): Promise<{ ancien_mode: string; nouveau_mode: string; session_close: boolean; ecart_corrige: number | null; message: string }> => {
    const { data: body } = await api.post(`/paiements/${id}/changer-mode`, payload, { keepEnvelope: true });
    const result = (body && typeof body === 'object' && 'data' in body ? body.data : body) ?? {};
    return { ...result, message: body?.message ?? result.message ?? '' };
  },

  /** Reçu de paiement (quittance) remis au client. */
  downloadRecu: async (id: number): Promise<void> => {
    await downloadPdfBlob(`/paiements/${id}/recu`, `recu-paiement-${id}.pdf`);
  },
};


// ========== COMMANDES ==========
/** « facture-FAC-2026-00110.pdf » : préfixe du document + numéro, sans espace. */
function pdfFilename(prefix: string, numero: string | number): string {
  return `${prefix}-${String(numero).trim().replace(/\s+/g, '_')}.pdf`;
}

/** Télécharge un blob PDF renvoyé par l'API sous le nom de fichier donné. */
async function downloadPdfBlob(url: string, filename: string): Promise<void> {
  const response = await api.get(url, { responseType: 'blob' });
  const objectUrl = window.URL.createObjectURL(response.data);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(objectUrl);
}

export const commandeService = {
  getAll: async (
    search?: string,
    statut?: string,
    page = 1,
    limit = 20,
    sort = 'date',
    order: 'asc' | 'desc' = 'desc'
  ): Promise<Page<any>> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    params.append('sort', sort);
    params.append('order', order);
    const { data } = await api.get(`/commandes?${params}`);
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/commandes/${id}`);
    return data;
  },

  create: async (commande: {
    tiers_id: number;
    fournisseur_id?: number;
    lignes: { produit_id: number; quantite: number; prix_unitaire: number }[];
    notes?: string;
    date_livraison_prevue?: string;
  }): Promise<{ id: number; numero_commande: string }> => {
    const { data } = await api.post('/commandes', commande);
    return data;
  },

  update: async (id: number, commande: {
    tiers_id: number;
    fournisseur_id?: number;
    lignes: { produit_id: number; quantite: number; prix_unitaire: number }[];
    notes?: string;
    date_livraison_prevue?: string;
  }): Promise<void> => {
    await api.put(`/commandes/${id}`, commande);
  },

  /**
   * Lot 16-B : brouillon → envoyée ; brouillon ou envoyée sans rien de reçu →
   * annulée ; reçue en partie → soldée (« Solder le reste »). Tout autre
   * passage : 409 `TRANSITION_COMMANDE_INTERDITE`.
   */
  updateStatut: async (
    id: number,
    statut: 'envoyee' | 'annulee' | 'soldee',
    motif?: string
  ): Promise<{ statut: string; inchange: boolean }> => {
    const { data } = await api.put(`/commandes/${id}/statut`, { statut, ...(motif?.trim() ? { motif: motif.trim() } : {}) });
    return data;
  },

  getStats: async (): Promise<any> => {
    const { data } = await api.get('/commandes/stats');
    return data;
  },

  getMatch: async (id: number): Promise<any> => {
    const { data } = await api.get(`/commandes/${id}/match`);
    return data;
  },

  /** Bon de commande fournisseur (PDF) — le document envoyé au fournisseur. */
  downloadPdf: async (id: number, numeroCommande?: string): Promise<void> => {
    await downloadPdfBlob(
      `/commandes/${id}/pdf`,
      `bon-commande-${(numeroCommande || id).toString().replace(/\s+/g, '_')}.pdf`
    );
  },
};

// ========== ERP MODULES ==========

// ========== RECEPTIONS ==========
export const receptionService = {
  getAll: async (search?: string, page = 1, limit = 20): Promise<any> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    const { data } = await api.get(`/receptions?${params}`);
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/receptions/${id}`);
    return data;
  },

  create: async (reception: {
    commande_id: number;
    location_id?: number;
    /** `cout_unitaire` absent : le serveur reprend le prix de la ligne de commande (E2, dépôt). */
    lignes: { produit_id: number; quantite_commandee: number; quantite_recue: number; cout_unitaire?: number; notes?: string }[];
    notes?: string;
    /** Lot 17-A : clé créée à l'ouverture du formulaire ; un renvoi rend la même réception. */
    cle_saisie?: string;
    /** Lot 17-A : dernière réception connue de l'écran (null : aucune) ; 409 si une autre est arrivée. */
    derniere_reception_id?: number | null;
  }): Promise<{ id: number; numero_reception: string; deja_enregistree?: boolean }> => {
    const { data } = await api.post('/receptions', reception);
    return data;
  },

  getPending: async (): Promise<any[]> => {
    const { data } = await api.get('/receptions/pending');
    return data;
  },

  /**
   * Commande à réceptionner, avec par ligne `quantite_deja_recue` et
   * `quantite_restante` (U-20). Une quantité au-delà du reste est refusée en
   * 422 `OVER_RECEIPT` avec un message qui nomme le produit.
   */
  getOrderDetails: async (
    commandeId: number,
    locationId?: number | null
  ): Promise<any & { lignes: ReceptionOrderLine[] }> => {
    // Lot 17-B : stock et coût moyen de l'emplacement de destination par ligne.
    const query = locationId ? `?location_id=${locationId}` : '';
    const { data } = await api.get(`/receptions/order/${commandeId}${query}`);
    return data;
  },

  delete: async (id: number): Promise<void> => {
    await api.delete(`/receptions/${id}`);
  },
};

/** Ligne de commande vue depuis la réception. */
export interface ReceptionOrderLine {
  id: number;
  produit_id: number;
  produit_nom: string;
  produit_reference: string | null;
  code_barre: string | null;
  quantite: number | string;
  /** Absent pour le personnel dépôt (E2 : quantités seulement). */
  prix_unitaire?: number | string | null;
  /** Déjà reçu sur les réceptions précédentes de cette commande. */
  quantite_deja_recue: number;
  /** Reste à recevoir (= plafond de la saisie). */
  quantite_restante: number;
  /** Lot 17-B : stock à l'emplacement de destination. */
  stock_emplacement?: number;
  /** Lot 17-B : coût moyen à l'emplacement de destination (absent pour le dépôt). */
  cmp_emplacement?: number | string | null;
  [key: string]: unknown;
}

// ========== STOCK LOCATIONS ==========
export const stockLocationService = {
  /**
   * Lot 05-C/2 : les emplacements « Défectueux » (un par boutique, hors de la
   * vente) ne viennent que sur demande — l'inventaire, pour les voir et en
   * sortir les articles ; jamais dans un choix de vente, de transfert ou
   * d'affectation.
   */
  getAll: async (options?: { inclureDefectueux?: boolean }): Promise<any> => {
    const { data } = await api.get(
      '/stock-locations',
      options?.inclureDefectueux ? { params: { inclure_defectueux: true } } : undefined
    );
    return data;
  },

  create: async (location: {
    code: string;
    nom: string;
    adresse?: string;
    responsable_id?: number;
    est_principal?: boolean;
    /** Lot 08-G / 13-B : une boutique vend et reçoit sa caisse, un dépôt ne vend pas. */
    location_type: 'magasin' | 'depot';
  }): Promise<any> => {
    const { data } = await api.post('/stock-locations', location);
    return data;
  },

  getStockLevels: async (locationId: number): Promise<any> => {
    const { data } = await api.get(`/stock-locations/${locationId}/stock`);
    return data;
  },

  /** Lot 13-C : les comptes affectés à l'emplacement, en lecture (gérant, admin). */
  getEquipe: async (locationId: number): Promise<MembreEquipe[]> => {
    const { data } = await api.get(`/stock-locations/${locationId}/equipe`);
    return Array.isArray(data) ? data : [];
  },

  /**
   * Produits EN STOCK à un emplacement, filtrés par nom ou référence — pour un
   * sélecteur à la frappe (transfert : « Disponible à <source> : N »). Seules
   * les lignes de quantité > 0 sont renvoyées, triées par nom.
   */
  getProductsWithStock: async (
    locationId: number,
    search?: string,
    limit = 20
  ): Promise<ProductWithStock[]> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    params.append('limit', String(limit));
    const { data } = await api.get(`/stock-locations/${locationId}/products-with-stock?${params}`);
    return Array.isArray(data) ? data : [];
  },
};

/** Ligne de `GET /stock-locations/:id/equipe` (lot 13-C). */
export interface MembreEquipe {
  id: number;
  username: string;
  nom_complet: string | null;
  role: string | null;
  actif: boolean;
  est_defaut: boolean;
}

/** Ligne de `GET /stock-locations/:id/products-with-stock`. */
export interface ProductWithStock {
  /** Identifiant de la ligne de stock (pas du produit). */
  id: number;
  produit_id: number;
  produit_nom: string;
  reference: string;
  prix_vente: string | number;
  quantite: number;
  /** Quantité disponible à cet emplacement. */
  quantite_disponible: number;
}

// ========== STOCK TRANSFERS ==========
export const stockTransferService = {
  getAll: async (search?: string, statut?: string, page = 1, limit = 20): Promise<any> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    const { data } = await api.get(`/stock-transfers?${params}`);
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/stock-transfers/${id}`);
    return data;
  },

  create: async (transfer: {
    location_source_id: number;
    location_destination_id: number;
    lignes: { produit_id: number; quantite_demandee: number }[];
    notes?: string;
  }): Promise<any> => {
    const { data } = await api.post('/stock-transfers', transfer);
    return data;
  },

  /** Expédier et tout réceptionner d'un geste (gérant, admin). */
  complete: async (id: number): Promise<void> => {
    await api.post(`/stock-transfers/${id}/complete`);
  },

  /** Lot 13-E : la marchandise quitte le départ. */
  expedier: async (id: number): Promise<void> => {
    await api.post(`/stock-transfers/${id}/expedier`);
  },

  /** Lot 13-E : la quantité reçue entre, le manquant est enregistré en perte. */
  recevoir: async (
    id: number,
    lignes?: { produit_id: number; quantite_recue: number }[]
  ): Promise<{ manquants: { produit_id: number; produit_nom: string; quantite: number }[] }> => {
    const { data } = await api.post(`/stock-transfers/${id}/recevoir`, lignes ? { lignes } : {});
    return data;
  },

  /** En préparation : abandonné ; expédié : la marchandise revient au départ (lot 13-E). */
  cancel: async (id: number): Promise<{ statut: 'annule' | 'retourne' }> => {
    const { data } = await api.post(`/stock-transfers/${id}/cancel`);
    return data;
  },
};


// ========== FACTURES FOURNISSEUR ==========
/** Paiement fournisseur enregistré, ou rejoué (`idempotent`) : rien n'a été payé deux fois. */
export interface PaiementFournisseurResult {
  idempotent: boolean;
  id: number;
  facture_id: number;
  montant: number;
  methode_paiement: string;
  reference: string | null;
  /** État de la facture après le paiement. */
  montant_paye: number;
  reste_due: number;
  statut: string;
}

export const factureFournisseurService = {
  getAll: async (search?: string, statut?: string, fournisseur_id?: number, page = 1, limit = 20): Promise<any> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    if (fournisseur_id) params.append('fournisseur_id', fournisseur_id.toString());
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    const { data } = await api.get(`/factures-fournisseur?${params}`);
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/factures-fournisseur/${id}`);
    return data;
  },

  /** Totaux sur toutes les factures fournisseur (reste à payer, en retard…). */
  getStats: async (): Promise<Record<string, unknown>> => {
    const { data } = await api.get('/factures-fournisseur/stats');
    return data ?? {};
  },

  getMatchConfig: async (): Promise<any> => {
    const { data } = await api.get('/factures-fournisseur/match-config');
    return data?.data ?? data;
  },
  updateMatchConfig: async (payload: { qte_tolerance_pct?: number; prix_tolerance_pct?: number; bloquer?: boolean }): Promise<any> => {
    const { data } = await api.put('/factures-fournisseur/match-config', payload);
    return data?.data ?? data;
  },

  create: async (facture: {
    tiers_id: number;
    fournisseur_id?: number;
    reception_id?: number;
    commande_id?: number;
    numero_facture_fournisseur: string;
    date_facture: string;
    date_echeance?: string;
    condition_paiement?: string;
    lignes: { produit_id?: number | null; description?: string; quantite: number; prix_unitaire: number }[];
    notes?: string;
  }): Promise<any> => {
    const { data } = await api.post('/factures-fournisseur', facture);
    return data;
  },

  recordPayment: async (factureId: number, payment: {
    montant: number;
    methode_paiement: string;
    reference?: string;
    /** Clé unique par ouverture du formulaire : un renvoi ne paie pas deux fois. */
    idempotency_key?: string;
    /** Lot 18-B : la caisse d'où sort l'argent (obligatoire s'il y a plusieurs caisses). */
    magasin_id?: number;
  }): Promise<PaiementFournisseurResult> => {
    const { data } = await api.post(`/factures-fournisseur/${factureId}/paiement`, payment);
    return data;
  },
};

// Lot 22-A : `generalLedgerService` retiré avec l'écran Comptabilité.

// ========== EMPLOYES ==========
/**
 * Ligne `employes` (`EmployeService`). Les NUMERIC arrivent en chaînes ; les
 * dates en chaînes ISO. `username` (compte lié) n'est servi que par la liste et
 * le détail, pas par la création ni la modification (`RETURNING *`).
 */
export interface Employe {
  id: number;
  utilisateur_id: number | null;
  username?: string | null;
  matricule: string;
  nom_complet: string;
  poste: string | null;
  departement: string | null;
  date_embauche: string;
  date_naissance: string | null;
  telephone: string | null;
  email: string | null;
  adresse: string | null;
  salaire_base: string | null;
  commission_taux: string | null;
  actif: boolean;
  created_at: string;
  updated_at?: string;
}

/** `GET /employes/:id/commission-summary` : COUNT et SUM PostgreSQL, donc des chaînes. */
export interface EmployeCommissionResume {
  total_ventes: string;
  total_montant_ventes: string;
  total_commissions: string;
  commissions_en_attente: string;
  commissions_payees: string;
}

/** Une ligne `commissions_ventes` (+ numéro de sa facture), `GET /employes/:id/commissions`. */
export interface EmployeCommission {
  id: number;
  employe_id: number;
  facture_id: number;
  numero_facture: string | null;
  montant_vente: string;
  taux_commission: string;
  montant_commission: string;
  date_vente: string;
  statut: 'en_attente' | 'validee' | 'payee' | null;
  created_at: string;
}

export const employeService = {
  getAll: async (search?: string, departement?: string, actif?: boolean, page = 1, limit = 20, sort?: string, order?: string): Promise<Page<Employe>> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (departement) params.append('departement', departement);
    if (actif !== undefined) params.append('actif', actif.toString());
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    if (sort) params.append('sort', sort);
    if (order) params.append('order', order);
    const { data } = await api.get(`/employes?${params}`);
    return data;
  },

  create: async (employe: {
    matricule: string;
    nom_complet: string;
    poste?: string;
    departement?: string;
    date_embauche: string;
    date_naissance?: string;
    telephone?: string;
    email?: string;
    adresse?: string;
    salaire_base?: number;
    commission_taux?: number;
  }): Promise<Employe> => {
    const { data } = await api.post('/employes', employe);
    return data;
  },

  update: async (id: number, employe: Partial<{
    matricule: string;
    nom_complet: string;
    poste: string;
    departement: string;
    date_embauche: string;
    date_naissance: string;
    telephone: string;
    email: string;
    adresse: string;
    salaire_base: number;
    commission_taux: number;
    actif: boolean;
  }>): Promise<Employe> => {
    const { data } = await api.put(`/employes/${id}`, employe);
    return data;
  },

  /**
   * Détail des commissions d'un employé. Les lignes sont créées par le trigger
   * `trg_commission_vente` (migration 100) à chaque facture émise ; celles dont
   * la facture a été annulée ou supprimée sont exclues côté serveur.
   */
  getCommissions: async (employeId: number, dateDebut: string, dateFin: string): Promise<EmployeCommission[]> => {
    const { data } = await api.get(`/employes/${employeId}/commissions`, {
      params: { date_debut: dateDebut, date_fin: dateFin }
    });
    return data;
  },

  getCommissionSummary: async (employeId: number, dateDebut: string, dateFin: string): Promise<EmployeCommissionResume> => {
    const { data } = await api.get(`/employes/${employeId}/commission-summary`, {
      params: { date_debut: dateDebut, date_fin: dateFin }
    });
    return data;
  },
};


// ========== PAYROLL (PAIE) ==========
export type PayrollRunStatut = 'brouillon' | 'valide' | 'paye' | 'annule';

/** Ligne `payroll_runs` (`PayrollService`). NUMERIC en chaînes. */
export interface PayrollRun {
  id: number;
  numero: string;
  periode: string;
  date_debut: string;
  date_fin: string;
  statut: PayrollRunStatut;
  total_brut: string;
  total_commissions: string;
  total_primes: string;
  total_deductions: string;
  total_cnps: string;
  total_its: string;
  total_charges_patronales: string;
  total_net: string;
  notes: string | null;
  cree_par: number | null;
  valide_par: number | null;
  date_validation: string | null;
  date_paiement: string | null;
  created_at: string;
  updated_at: string;
  /** Liste seulement (`COUNT` PostgreSQL, donc une chaîne). */
  nb_bulletins?: string;
}

/** Un bulletin du cycle (`payslips` + nom, matricule et poste de l'employé). */
export interface Payslip {
  id: number;
  payroll_run_id: number;
  employe_id: number;
  nom_complet: string;
  matricule: string;
  poste: string | null;
  salaire_base: string;
  commissions: string;
  primes: string;
  deductions: string;
  retenue_cnps: string;
  retenue_its: string;
  cotisations_patronales: string;
  salaire_brut: string;
  salaire_net: string;
  statut: 'en_attente' | 'paye';
  methode_paiement: string | null;
  date_paiement: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

/** Cycle avec ses bulletins : `GET /payroll/:id` et la réponse de chaque geste sur un cycle. */
export interface PayrollRunDetail extends PayrollRun {
  payslips: Payslip[];
}

/** Cotisation (CNPS…) : taux en FRACTION (0,063), NUMERIC en chaînes. */
export interface PayrollCotisation {
  id: number;
  code: string;
  libelle: string;
  taux_salarial: string;
  taux_patronal: string;
  plafond: string | null;
  actif: boolean;
  created_at?: string;
  updated_at?: string;
}

/** Tranche du barème ITS : bornes en FCFA, taux en fraction. */
export interface PayrollBareme {
  id: number;
  ordre: number;
  tranche_min: string;
  tranche_max: string | null;
  taux: string;
  actif: boolean;
}

export interface PayrollConfig {
  cotisations: PayrollCotisation[];
  baremes: PayrollBareme[];
}

export const payrollService = {
  getAll: async (page = 1, limit = 20): Promise<Page<PayrollRun>> => {
    const { data } = await api.get(`/payroll?page=${page}&limit=${limit}`);
    return data;
  },

  getById: async (id: number): Promise<PayrollRunDetail> => {
    const { data } = await api.get(`/payroll/${id}`);
    return data;
  },
  create: async (periode: string, notes?: string): Promise<PayrollRunDetail> => {
    const { data } = await api.post('/payroll', { periode, notes });
    return data;
  },

  validate: async (id: number): Promise<PayrollRunDetail> => {
    const { data } = await api.post(`/payroll/${id}/valider`);
    return data;
  },
  markPaid: async (id: number, methode_paiement?: string): Promise<PayrollRunDetail> => {
    const { data } = await api.post(`/payroll/${id}/payer`, { methode_paiement });
    return data;
  },
  cancel: async (id: number): Promise<PayrollRunDetail> => {
    const { data } = await api.post(`/payroll/${id}/annuler`);
    return data;
  },
  remove: async (id: number): Promise<void> => {
    await api.delete(`/payroll/${id}`);
  },
  getPayslipPdf: async (payslipId: number): Promise<Blob> => {
    const response = await api.get(`/payroll/payslips/${payslipId}/pdf`, { responseType: 'blob' });
    return response.data;
  },
  getConfig: async (): Promise<PayrollConfig> => {
    const { data } = await api.get('/payroll/config');
    return data?.data ?? data;
  },
  updateCotisation: async (id: number, payload: { taux_salarial?: number; taux_patronal?: number; plafond?: number | null; actif?: boolean }): Promise<PayrollCotisation> => {
    const { data } = await api.put(`/payroll/config/cotisations/${id}`, payload);
    return data?.data ?? data;
  },
  /**
   * Ajoute une cotisation (CNPS…) — U-11, admin. Taux en FRACTION de 0 à 1
   * (6,3 % → 0.063), code en majuscules (lettres, chiffres, « _ »). `201` avec
   * la ligne créée ; `409` si le code existe déjà.
   */
  createCotisation: async (payload: {
    code: string;
    libelle: string;
    taux_salarial: number;
    taux_patronal: number;
    plafond?: number | null;
    actif?: boolean;
  }): Promise<PayrollCotisation> => {
    const { data } = await api.post('/payroll/config/cotisations', payload);
    return data?.data ?? data;
  },
  replaceBaremes: async (baremes: { tranche_min: number; tranche_max: number | null; taux: number }[]): Promise<PayrollBareme[]> => {
    const { data } = await api.put('/payroll/config/baremes', { baremes });
    return data?.data ?? data;
  },
};


// ========== DEVIS ==========
/** Lot 01-A : prix du devis que le catalogue a changés depuis (409 `DEVIS_EXPIRE`, fiche du devis). */
export interface PrixChangeDevis {
  ligne_id?: number | null;
  produit_id: number | null;
  produit_nom: string | null;
  prix_devis: number;
  prix_catalogue: number;
}

/** Réponse de `PATCH /devis/:id/statut` (lot 01-A). */
export interface ResultatStatutDevis {
  statut: string;
  /** Confirmation : un bon de ce devis serait refusé aujourd'hui (crédit) — la confirmation passe quand même. */
  avertissement?: string;
  credit?: Record<string, number>;
}

/** Ligne de devis envoyée au serveur (lot 2 : avec ses remises). */
export interface DevisLignePayload {
  produit_id: number;
  quantite: number;
  prix_unitaire: number;
  /** Remise en %, appliquée d'abord. */
  remise_pct?: number;
  /** Remise en montant (FCFA), appliquée après le pourcentage. */
  remise_montant?: number;
}

export const devisService = {
  getAll: async (
    search?: string,
    statut?: string,
    page = 1,
    limit = 20,
    sort = 'date_devis',
    order = 'desc',
    options: { aLivrer?: boolean } = {}
  ): Promise<any> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    // Lot 02-A : seulement les devis confirmés qui ont encore un reste à livrer.
    if (options.aLivrer) params.append('a_livrer', 'true');
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    params.append('sort', sort);
    params.append('order', order);
    const { data } = await api.get(`/devis?${params}`);
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/devis/${id}`);
    return data;
  },

  /**
   * Lot 2 : chaque ligne porte sa remise (% puis montant) et le devis sa remise
   * sur le total ; le serveur recalcule et refuse une remise trop grande (422).
   */
  create: async (devis: {
    tiers_id: number;
    client_id?: number;
    location_id?: number;
    lignes: DevisLignePayload[];
    remise_globale?: number;
    remise_globale_pct?: number;
    notes?: string;
    /** Fin de validité « AAAA-MM-JJ » ; sans elle, le serveur met J+30. */
    date_validite?: string;
  }): Promise<any> => {
    const { data } = await api.post('/devis', devis);
    return data;
  },

  /**
   * Lot 01-A : un devis expiré ne se confirme qu'avec `prolongerJusquAu`
   * (AAAA-MM-JJ, aujourd'hui ou plus tard ; sinon 409 `DEVIS_EXPIRE`).
   * La réponse porte l'avertissement de crédit de la confirmation.
   */
  updateStatut: async (
    id: number,
    statut: string,
    options: { prolongerJusquAu?: string } = {}
  ): Promise<ResultatStatutDevis> => {
    const { data } = await api.patch(`/devis/${id}/statut`, {
      statut,
      ...(options.prolongerJusquAu ? { prolonger_jusqu_au: options.prolongerJusquAu } : {}),
    });
    // L'intercepteur a déjà déplié l'enveloppe : `data` est `{ statut, avertissement?, credit? }`.
    return (data ?? { statut }) as ResultatStatutDevis;
  },

  /**
   * Lot 2 : sans `remise_globale` ni `remise_globale_pct`, le serveur garde la
   * remise sur le total du devis ; l'une ou l'autre envoyée décrit toute la
   * remise (un montant seul remet le pourcentage à 0).
   */
  update: async (id: number, devis: {
    tiers_id?: number;
    client_id?: number;
    location_id?: number;
    lignes?: DevisLignePayload[];
    remise_globale?: number;
    remise_globale_pct?: number;
    notes?: string;
    date_validite?: string;
  }): Promise<any> => {
    const { data } = await api.put(`/devis/${id}`, devis);
    return data;
  },

  delete: async (id: number): Promise<void> => {
    await api.delete(`/devis/${id}`);
  },

  getStats: async (): Promise<any> => {
    const { data } = await api.get('/devis/stats');
    return data.data || data;
  },

  exportAll: async (search?: string, statut?: string): Promise<any[]> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    params.append('page', '1');
    params.append('limit', '10000');
    const { data } = await api.get(`/devis?${params}`);
    return data.data || data;
  },

  /** PDF du devis généré par le serveur (`GET /devis/:id/pdf`), téléchargé. */
  downloadPdf: async (id: number, numero?: string): Promise<void> => {
    await downloadPdfBlob(`/devis/${id}/pdf`, pdfFilename('devis', numero ?? id));
  },
};

// ========== BONS DE LIVRAISON ==========
export const bonLivraisonService = {
  getAll: async (search?: string, statut?: string, page = 1, limit = 20, sort = 'date_bl', order = 'desc'): Promise<any> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    params.append('sort', sort);
    params.append('order', order);
    const { data } = await api.get(`/bons-livraison?${params}`);
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/bons-livraison/${id}`);
    return data;
  },

  create: async (bon: {
    tiers_id: number;
    client_id?: number;
    devis_id: number;
    lignes: { produit_id: number; quantite_commandee: number; quantite_livree?: number; prix_unitaire: number; devis_ligne_id?: number }[];
    notes?: string;
  }): Promise<any> => {
    const { data } = await api.post('/bons-livraison', bon);
    return data;
  },

  updateStatut: async (id: number, statut: string): Promise<void> => {
    await api.patch(`/bons-livraison/${id}/statut`, { statut });
  },

  convertToFacture: async (id: number): Promise<any> => {
    const { data } = await api.post(`/bons-livraison/${id}/convert`);
    return data;
  },

  getStats: async (): Promise<any> => {
    const { data } = await api.get('/bons-livraison/stats');
    return data.data || data;
  },

  exportAll: async (search?: string, statut?: string): Promise<any[]> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    params.append('page', '1');
    params.append('limit', '10000');
    const { data } = await api.get(`/bons-livraison?${params}`);
    return data.data ?? data;
  },

  /** PDF du bon de livraison généré par le serveur (`GET /bons-livraison/:id/pdf`), téléchargé. */
  downloadPdf: async (id: number, numero?: string): Promise<void> => {
    await downloadPdfBlob(`/bons-livraison/${id}/pdf`, pdfFilename('bon-livraison', numero ?? id));
  },
};

// ========== AVOIRS (CREDIT NOTES) ==========
/** `POST /avoirs/:id/rembourser` — 201 (E3, partiel depuis le lot 05-B). */
export interface AvoirRefundResult {
  avoir_id: number;
  numero_avoir: string;
  montant: number | string;
  /** Lot 05-B : ce qui reste sur l'avoir après ce remboursement. */
  reste?: number | string;
  methode_paiement: PaymentMethod;
  /** Sortie de caisse créée (espèces), sinon `null`. */
  mouvement_caisse_id?: number | null;
  /** Phrase de confirmation du serveur, reprise telle quelle dans le toast. */
  message?: string;
}

/**
 * Création d'un avoir (`POST /avoirs/manual`, `/avoirs/from-retour`), lot
 * 05-B : il se déduit d'office de ce que doit encore sa facture d'origine.
 */
export interface AvoirCreeResult {
  avoir_id: number;
  numero_avoir: string;
  /** Déduit de la facture d'origine à la création. */
  montant_impute?: number | string;
  /** Ce qui reste sur l'avoir. */
  reste?: number | string;
  /** « Avoir … créé : 135 000 FCFA déduits de la facture … ». */
  message?: string;
}

/** Données d'une réponse gardée dans son enveloppe, avec la phrase du serveur. */
function dataAndMessage<T>(raw: unknown): T & { message?: string } {
  const data = (isRecord(raw) && isRecord(raw.data) ? raw.data : raw) ?? {};
  const message =
    (isRecord(raw) && typeof raw.message === 'string' ? raw.message : undefined) ??
    (isRecord(data) && typeof data.message === 'string' ? data.message : undefined);
  return { ...(data as T), message };
}

export const creditNoteService = {
  getAll: async (
    search?: string,
    statut?: string,
    page = 1,
    limit = 20,
    sort?: string,
    order?: 'asc' | 'desc',
    avoirType?: string
  ): Promise<Page<any>> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    if (avoirType) params.append('avoir_type', avoirType);
    if (sort) params.append('sort', sort);
    if (order) params.append('order', order);
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    const { data } = await api.get(`/avoirs?${params}`);
    return data;
  },

  getStats: async (): Promise<any> => {
    const { data } = await api.get('/avoirs/stats');
    // L'intercepteur a déjà déplié l'enveloppe : `data.data` valait undefined et
    // les tuiles affichaient « 0 avoir » au-dessus de trois avoirs validés (U-31).
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/avoirs/${id}`);
    return data;
  },

  /**
   * Change le statut d'un avoir (gérant, administrateur). `annule` est
   * définitif et défait ses déductions (les factures redeviennent dues) ;
   * refusé (409) pour un avoir remboursé, même en partie (`AVOIR_REMBOURSE`),
   * ou imputé avant le lot 05-B (`AVOIR_DEJA_UTILISE`).
   */
  updateStatut: async (id: number, statut: 'valide' | 'annule'): Promise<void> => {
    await api.patch(`/avoirs/${id}/statut`, { statut });
  },

  createManual: async (avoir: {
    tiers_id: number;
    client_id?: number;
    facture_origine_id: number;
    lignes: { produit_id?: number; description?: string; quantite: number; prix_unitaire: number }[];
    avoir_type?: 'retour' | 'echange' | 'remise_commerciale' | 'erreur';
    notes?: string;
    /** Retour d'origine : lie l'avoir au retour approuvé (U-08). */
    retour_id?: number;
    location_id?: number;
  }): Promise<AvoirCreeResult> => {
    const { data: raw } = await api.post('/avoirs/manual', avoir, { keepEnvelope: true });
    return dataAndMessage<AvoirCreeResult>(raw);
  },

  /**
   * Crée l'avoir d'un retour approuvé (`traite`) en une fois : client, facture
   * d'origine et lignes repris du retour (U-08, admin/manager). `201` →
   * `{ avoir_id, numero_avoir, montant_impute, reste }` et la phrase du serveur ;
   * le retour porte ensuite `avoir_id` et `numero_avoir` (liste et détail).
   */
  createFromRetour: async (retourId: number): Promise<AvoirCreeResult> => {
    const { data: raw } = await api.post('/avoirs/from-retour', { retour_id: retourId }, { keepEnvelope: true });
    return dataAndMessage<AvoirCreeResult>(raw);
  },
  /**
   * Déduit un avoir « valide » d'une facture du même client (lot 05-B) : le
   * `montant` choisi, au plus le reste de l'avoir et le reste dû de la
   * facture. `reste_lu` : le reste de l'avoir tel que l'écran l'a lu (409
   * `AVOIR_MODIFIE` s'il a changé). Facture soldée : 409 `FACTURE_SOLDEE`.
   */
  applyToFacture: async (
    id: number,
    factureId: number,
    options: { montant?: number; reste_lu?: number } = {}
  ): Promise<{ message?: string }> => {
    const { data: body } = await api.post(
      `/avoirs/${id}/apply-to-facture`,
      { facture_id: factureId, ...options },
      { keepEnvelope: true }
    );
    const message = isRecord(body) && typeof body.message === 'string' ? body.message : undefined;
    return { message };
  },

  /**
   * Rembourse un avoir « valide » au client (E3, gérant et administrateur), en
   * partie ou en entier (lot 05-B) : au plus ce que la vente a reçu moins ce
   * qui en a déjà été rendu (`remboursable` de la fiche, sinon 422). En
   * espèces, l'argent sort de la caisse ouverte du magasin de l'avoir :
   * `409 CAISSE_FERMEE` quand elle est fermée ; `409 AVOIR_MODIFIE` quand le
   * reste lu a changé.
   */
  refund: async (
    id: number,
    body: { methode_paiement: PaymentMethod; montant?: number; reste_lu: number; notes?: string; reference?: string }
  ): Promise<AvoirRefundResult> => {
    const { data: raw } = await api.post(`/avoirs/${id}/rembourser`, body, { keepEnvelope: true });
    return dataAndMessage<AvoirRefundResult>(raw);
  },

  /** PDF de l'avoir généré par le serveur (`GET /avoirs/:id/pdf`), téléchargé. */
  downloadPdf: async (id: number, numero?: string): Promise<void> => {
    await downloadPdfBlob(`/avoirs/${id}/pdf`, pdfFilename('avoir', numero ?? id));
  },
};

// ========== RETOURS CLIENTS ==========
export const retourService = {
  /** Retours paginés ; `statut` : `en_attente`, `traite` ou `annule`. */
  getAll: async (page = 1, limit = 20, statut?: string): Promise<Page<any>> => {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (statut) params.append('statut', statut);
    const { data } = await api.get(`/retours?${params}`);
    return data;
  },

  /**
   * Statistiques des retours : `montant_total_rembourse` ne compte que les
   * retours approuvés (`traite`) ; `montant_en_attente` les retours à décider.
   */
  getStats: async (): Promise<any & { montant_total_rembourse?: number | string; montant_en_attente?: number | string }> => {
    const { data } = await api.get('/retours/stats');
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/retours/${id}`);
    return data;
  },

  /**
   * Le backend attend `client_id` (createReturnSchema) — toutes les lignes
   * portent la facture d'origine, et le stock n'est réintégré qu'à l'approbation.
   * Lot 05-A/2 : `document_ligne_id` = la ligne vendue rendue. Lot 05-C :
   * `location_id` = la boutique où le client rapporte l'article (sans elle, le
   * serveur prend la boutique par défaut de l'utilisateur, puis celle de la vente).
   */
  create: async (retour: {
    client_id: number;
    lignes: { facture_id: number; document_ligne_id?: number; produit_id: number; quantite: number; raison: string }[];
    notes?: string;
    location_id?: number;
  }): Promise<{ id: number; numero_retour: string; total: number }> => {
    const { data } = await api.post('/retours', retour);
    return data;
  },

  updateStatut: async (id: number, statut: 'en_attente' | 'traite' | 'annule'): Promise<void> => {
    await api.put(`/retours/${id}/statut`, { statut });
  },
};

// ========== CAISSE ==========
/** Totaux par mode de paiement d'une session de caisse. */
export interface CaisseParMethode {
  methode_paiement: PaymentMethod | string;
  total_encaissements: number | string;
  total_decaissements: number | string;
  nb: number | string;
  /**
   * Lot 07-F, paiements mobiles seulement : encaissements saisis sans référence
   * de transaction (introuvables sur le relevé de l'opérateur).
   */
  nb_sans_reference?: number | string;
  montant_sans_reference?: number | string;
  /**
   * Lot 23-C : l'argent reçu des clients dans ce mode (paiements, acomptes),
   * net des annulations de la session — l'« Encaissé » de l'accueil et des
   * rapports. Encaissé + autres entrées − sorties = entrées − sorties.
   */
  encaisse_clients?: number | string;
  /** Apports et autres entrées, nets de leurs annulations. */
  autres_entrees?: number | string;
  /** Sorties, nettes de leurs annulations (dépense supprimée). */
  sorties?: number | string;
}

/**
 * Ventilation espèces / hors espèces d'une session (U-03), sur
 * `GET /caisse/session-active` et `GET /caisse/cloture-preview/:id`.
 * Les NUMERIC peuvent arriver en chaîne : passer par `toNumber`.
 */
/**
 * Ligne de `GET /caisse/:sessionId/mouvements`. P-M4 : le serveur résout le
 * document d'origine et le client, y compris pour les anciennes lignes dont le
 * libellé porte un identifiant interne (« Paiement facture #113 »).
 */
export interface CaisseMouvement {
  id: number;
  date_mouvement: string;
  type: 'encaissement' | 'decaissement';
  categorie: string;
  montant: number | string;
  methode_paiement: string;
  libelle: string | null;
  /** Facture client réglée (paiement client), sinon `null`. */
  facture_id?: number | null;
  numero_facture?: string | null;
  /** Avoir remboursé (E3), sinon `null`. */
  avoir_id?: number | null;
  numero_avoir?: string | null;
  tiers_id?: number | null;
  /** Client ou fournisseur concerné, quand le mouvement en a un. */
  tiers_nom?: string | null;
  /** Lot 07-F : référence de la transaction (numéro Wave, Orange, chèque…). */
  reference_externe?: string | null;
}

export interface CaisseCashBreakdown {
  /** Fonds de caisse + espèces encaissées − espèces décaissées : ce que le tiroir doit contenir. */
  expected_cash?: number | string;
  especes_encaissees?: number | string;
  especes_decaissees?: number | string;
  /** Carte, chèque, virement, mobile money : jamais dans le tiroir. */
  hors_especes_encaissees?: number | string;
  hors_especes_decaissees?: number | string;
  par_methode?: CaisseParMethode[];
  /** Total tous modes confondus (historique, ne pas présenter comme le contenu du tiroir). */
  solde_theorique?: number | string;
}

/** Lot 08-B : réponse de `GET /caisse/ouverture/:magasin_id`. */
export interface CaisseOuverture {
  magasin_id: number;
  /** Fonds laissé à la dernière clôture ; `null` le premier jour. */
  fond_attendu: number | null;
  session_precedente: {
    id: number;
    date_cloture: string | null;
    fond_final_compte: number | null;
    fond_laisse: number | null;
    montant_remis: number | null;
    remis_a: string | null;
    cloture_par_nom: string | null;
  } | null;
}

/** Lot 04-J : réponse de `GET /tiers/:id/compensation/factures`. */
export interface FacturesCompensables {
  client: Array<{ id: number; numero: string; date: string; reste: number }>;
  fournisseur: Array<{ id: number; numero: string; numero_fournisseur: string | null; date: string; reste: number }>;
}

export const caisseService = {
  /** Magasins dont l'utilisateur peut tenir ou consulter la caisse. */
  getMagasins: async (): Promise<any[]> => {
    const { data } = await api.get('/caisse/magasins');
    return Array.isArray(data) ? data : [];
  },

  /**
   * Session ouverte d'un magasin, ou `null`. Porte (U-03) `expected_cash` —
   * les espèces que le tiroir doit contenir — et le détail par mode de
   * paiement ; `solde_theorique` reste le total tous modes confondus.
   */
  getSessionActive: async (magasinId: number): Promise<(CaisseCashBreakdown & Record<string, any>) | null> => {
    const { data } = await api.get('/caisse/session-active', { params: { magasin_id: magasinId } });
    return data ?? null;
  },

  getSessionDetail: async (sessionId: number): Promise<any> => {
    const { data } = await api.get(`/caisse/session/${sessionId}`);
    return data;
  },

  /** Mouvements d'une session, du plus ancien au plus récent. */
  getMouvements: async (sessionId: number): Promise<CaisseMouvement[]> => {
    const { data } = await api.get(`/caisse/${sessionId}/mouvements`);
    return Array.isArray(data) ? data : [];
  },

  /** Aperçu de clôture : espèces attendues, totaux par mode, mouvements hors caisse. */
  getCloturePreview: async (sessionId: number, fondFinalCompte?: number): Promise<CaisseCashBreakdown & Record<string, any>> => {
    const { data } = await api.get(`/caisse/cloture-preview/${sessionId}`, {
      params: fondFinalCompte !== undefined ? { fond_final_compte: fondFinalCompte } : undefined,
    });
    return data;
  },

  /**
   * Lot 08-B : ce que le tiroir doit contenir à l'ouverture — le fonds laissé à
   * la dernière clôture (`fond_attendu`, `null` le premier jour).
   */
  getOuverture: async (magasinId: number): Promise<CaisseOuverture> => {
    const { data } = await api.get(`/caisse/ouverture/${magasinId}`);
    return data;
  },

  ouvrir: async (payload: {
    magasin_id: number;
    fond_initial: number;
    commentaire_ouverture?: string;
    /** Lot 08-B : obligatoire quand le fonds compté diffère du fonds laissé la veille. */
    motif_ecart_ouverture?: string;
  }): Promise<any> => {
    const { data } = await api.post('/caisse/ouvrir', payload);
    return data;
  },

  cloturer: async (
    sessionId: number,
    payload: {
      fond_final_compte: number;
      commentaire_cloture?: string;
      /** Lot 08-B : laissé dans le tiroir pour demain (absent : tout le compté reste). */
      fond_laisse?: number;
      /** Lot 08-B : à qui le reste est remis (obligatoire quand il y a un reste). */
      remis_a?: string;
      /** Lot 08-C : dernier mouvement vu à l'écran (`null` : aucun) — 409 si un autre est passé depuis. */
      dernier_mouvement_id?: number | null;
      /** Lot 08-C : une clé par ouverture de la fenêtre — un renvoi rend la même clôture. */
      cle_cloture?: string;
    }
  ): Promise<any> => {
    const { data } = await api.post(`/caisse/cloturer/${sessionId}`, payload);
    return data;
  },

  /** Mouvement divers (apport, retrait banque, autre entrée/sortie) avec motif. */
  mouvementDivers: async (
    sessionId: number,
    payload: {
      type: 'encaissement' | 'decaissement';
      categorie: 'apport' | 'retrait_banque' | 'autre_entree' | 'autre_sortie';
      montant: number;
      methode_paiement: PaymentMethod;
      libelle: string;
      idempotency_key?: string;
    }
  ): Promise<any> => {
    const { data } = await api.post(`/caisse/${sessionId}/mouvement-divers`, payload);
    return data;
  },

  /** Sessions de caisse clôturées/ouvertes, paginées ({ data, pagination } après intercepteur). */
  getHistorique: async (params: {
    magasin_id?: number;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  } = {}): Promise<any> => {
    const q: Record<string, string> = {};
    if (params.magasin_id) q.magasin_id = String(params.magasin_id);
    if (params.from) q.from = params.from;
    if (params.to) q.to = params.to;
    if (params.page) q.page = String(params.page);
    if (params.limit) q.limit = String(params.limit);
    const res = await api.get('/caisse/historique', { params: q });
    return res.data;
  },

  getAudit: async (params: {
    orphans_only?: boolean;
    source_kind?: string;
    tiers_id?: number;
    date_from?: string;
    date_to?: string;
    limit?: number;
  } = {}): Promise<{ data: any[]; summary: any[]; orphans_total: number }> => {
    const q: Record<string, string> = {};
    if (params.orphans_only) q.orphans_only = 'true';
    if (params.source_kind) q.source_kind = params.source_kind;
    if (params.tiers_id) q.tiers_id = String(params.tiers_id);
    if (params.date_from) q.date_from = params.date_from;
    if (params.date_to) q.date_to = params.date_to;
    if (params.limit) q.limit = String(params.limit);
    // Enveloppe gardée : `summary` et `orphans_total` sont à la racine. Passe
    // par l'instance commune — une session expirée renvoie à la connexion.
    const { data: body } = await api.get('/caisse/audit', { params: q, keepEnvelope: true });
    return {
      data: Array.isArray(body?.data) ? body.data : [],
      summary: Array.isArray(body?.summary) ? body.summary : [],
      orphans_total: Number(body?.orphans_total) || 0,
    };
  },
};

// ========== DEMANDES DE REAPPROVISIONNEMENT (New RBC Workflow) ==========
export const demandeService = {
  getAll: async (filters?: {
    statut?: string;
    magasin_id?: number;
    depot_id?: number;
    date_from?: string;
    date_to?: string;
    page?: number;
    limit?: number;
  }): Promise<any> => {
    const params = new URLSearchParams();
    if (filters?.statut) params.append('statut', filters.statut);
    if (filters?.magasin_id) params.append('magasin_id', String(filters.magasin_id));
    if (filters?.depot_id) params.append('depot_id', String(filters.depot_id));
    if (filters?.date_from) params.append('date_from', filters.date_from);
    if (filters?.date_to) params.append('date_to', filters.date_to);
    params.append('page', String(filters?.page || 1));
    params.append('limit', String(filters?.limit || 20));
    const { data } = await api.get(`/demandes?${params}`);
    return data;
  },

  getById: async (id: number): Promise<any> => {
    const { data } = await api.get(`/demandes/${id}`);
    return data;
  },

  create: async (payload: {
    magasin_id: number;
    depot_id: number;
    lignes: { produit_id: number; quantite_demandee: number; notes?: string }[];
    motif?: string;
  }): Promise<any> => {
    const { data } = await api.post('/demandes', payload);
    return data;
  },

  update: async (id: number, payload: {
    lignes?: { produit_id: number; quantite_demandee: number; notes?: string }[];
    motif?: string;
  }): Promise<any> => {
    const { data } = await api.put(`/demandes/${id}`, payload);
    return data;
  },

  send: async (id: number): Promise<any> => {
    const { data } = await api.post(`/demandes/${id}/envoyer`);
    return data;
  },

  decide: async (id: number, payload: {
    decision: 'approuvee' | 'refusee';
    lignes_decision?: { ligne_id: number; quantite_approuvee: number }[];
    raison_refus?: string;
  }): Promise<any> => {
    const { data } = await api.post(`/demandes/${id}/decider`, payload);
    return data;
  },

  execute: async (id: number): Promise<any> => {
    const { data } = await api.post(`/demandes/${id}/executer`);
    return data;
  },

  close: async (id: number): Promise<any> => {
    const { data } = await api.post(`/demandes/${id}/cloturer`);
    return data;
  },

  cancel: async (id: number): Promise<any> => {
    const { data } = await api.post(`/demandes/${id}/annuler`);
    return data;
  },

  getDepotStock: async (depot_id: number, search?: string): Promise<any> => {
    const params = new URLSearchParams();
    params.append('depot_id', String(depot_id));
    if (search) params.append('search', search);
    const { data } = await api.get(`/demandes/stock/depot?${params}`);
    return data;
  },
};

// ========== ADMIN USER MANAGEMENT ==========
/** Emplacement affecté à un compte (lot 13-C), tel que `GET /admin/users` le rend. */
export interface AdminUserLocation {
  id: number;
  nom: string;
  type: string;
  est_defaut: boolean;
}

/** Compte de `GET /admin/users` (`AdminUserService.getAllUsers`). */
export interface AdminUser {
  id: number;
  username: string;
  email: string | null;
  nom_complet: string | null;
  actif: boolean;
  created_at: string;
  role_id: number;
  /** Nom du rôle (`roles.nom` ; `role_id` est NOT NULL avec sa clé étrangère). */
  role: string;
  /** `json_agg` : `null` quand le compte n'a aucun emplacement. */
  locations: AdminUserLocation[] | null;
  /** Lot 13-C : emplacement par défaut, parmi les emplacements cochés. */
  location_defaut_id: number | null;
}

/**
 * `GET /admin/users` : la pagination de ce contrôleur porte `pages`, pas
 * `totalPages` comme les autres listes (`AdminUserController.getUsers`).
 */
export interface AdminUserPage {
  data: AdminUser[];
  pagination: { page: number; limit: number; total: number; pages: number };
}

export interface AdminRole {
  id: number;
  nom: string;
  description: string | null;
  is_system: boolean | null;
}

/** Corps de `POST /admin/users` (`adminCreateUserSchema`). */
export interface AdminUserCreatePayload {
  username: string;
  password: string;
  role_id: number;
  email?: string;
  nom_complet?: string;
  location_ids?: number[];
  location_defaut_id?: number | null;
}

/** Corps de `PUT /admin/users/:id` (`adminUpdateUserSchema`) : sans `password`, il ne change pas. */
export interface AdminUserUpdatePayload {
  email?: string;
  nom_complet?: string;
  role_id?: number;
  actif?: boolean;
  password?: string;
  location_ids?: number[];
  location_defaut_id?: number | null;
}

/** Compte créé : la ligne `utilisateurs` sans `password_hash`. */
export interface AdminUserCree {
  id: number;
  username: string;
  email: string | null;
  nom_complet: string | null;
  actif: boolean;
  role_id: number;
  must_change_password: boolean;
  dernier_login: string | null;
  created_at: string;
  updated_at: string;
}

export const adminUserService = {
  getAll: async (page = 1, limit = 20): Promise<AdminUserPage> => {
    const params = new URLSearchParams();
    params.append('page', page.toString());
    params.append('limit', limit.toString());
    const { data } = await api.get(`/admin/users?${params}`);
    return data;
  },

  getRoles: async (): Promise<AdminRole[]> => {
    const { data } = await api.get('/admin/users/roles');
    return data?.data || data;
  },

  create: async (user: AdminUserCreatePayload): Promise<AdminUserCree> => {
    const { data } = await api.post('/admin/users', user);
    return data;
  },

  /** Le serveur ne renvoie pas le compte : seulement `{ success, message }`. */
  update: async (id: number, user: AdminUserUpdatePayload): Promise<{ success: boolean; message?: string }> => {
    const { data } = await api.put(`/admin/users/${id}`, user);
    return data;
  },

  /** Déconnecte immédiatement toutes les sessions actives de cet utilisateur. */
  revokeAllSessions: async (userId: number): Promise<void> => {
    await api.post(`/auth/revoke-all-sessions/${userId}`);
  },
};

// ========== REPORTS ==========
/** Lot 23-C : réponse de `GET /reports/chiffres` — une seule définition par chiffre. */
export interface ChiffresPeriode {
  date_debut: string;
  date_fin: string;
  location_id: number | null;
  vendu: number;
  nombre_ventes: number;
  panier_moyen: number | null;
  encaisse: { total: number; par_mode: Array<{ methode_paiement: string; montant: number; nombre: number }> };
  rembourse: { total: number; acomptes: number; avoirs: number };
  sorti: { depenses: number };
  vendu_a_credit: number;
  cout: number;
  marge: number;
  taux_marge: number | null;
}

export const reportService = {
  /**
   * Lot 23-C : vendu, encaissé par mode (argent reçu, à sa date), remboursé,
   * sorti, vendu à crédit et marge d'une période (jours entiers, bornes
   * comprises), toutes boutiques ou une seule.
   */
  getChiffres: async (params: { date_debut: string; date_fin: string; location_id?: number }): Promise<ChiffresPeriode> => {
    const { data } = await api.get('/reports/chiffres', { params });
    return data;
  },

  /**
   * Balance âgée des créances clients, paginée, avec `summary.montant_total`
   * (total dû sur tout le jeu filtré — Relances « Total à recouvrer »).
   */
  getReceivables: async (params: {
    page?: number;
    limit?: number;
    search?: string;
    bucket?: string;
    min_amount?: number;
    location_id?: number;
  } = {}): Promise<PageWithSummary<any, { montant_total?: number }>> => {
    const { data } = await api.get('/reports/receivables', { params });
    return data;
  },

  getAlerts: async (): Promise<any> => {
    const { data } = await api.get('/reports/alerts');
    return data;
  },

  getYoYComparison: async (months = 6): Promise<any> => {
    const { data } = await api.get(`/reports/yoy?months=${months}`);
    return data?.data || data;
  },

  getRevenueForecast: async (): Promise<any> => {
    const { data } = await api.get('/reports/forecast');
    return data?.data || data;
  },

  /** Indicateurs du mois en cours (chiffre d'affaires, marge, créances, stock). */
  getDashboard: async (): Promise<unknown> => {
    const { data } = await api.get('/reports/dashboard');
    return data ?? null;
  },

  /** Compte de résultat simplifié de la période. */
  getPnl: async (params: ReportPeriod): Promise<unknown> => {
    const { data } = await api.get('/reports/pnl', { params });
    return data ?? null;
  },

  getSalesByCategory: async (params: ReportPeriod): Promise<unknown[]> => {
    const { data } = await api.get('/reports/sales-by-category', { params });
    return Array.isArray(data) ? data : [];
  },

  /** Produits de la période classés par chiffre d'affaires. */
  getProductPerformance: async (params: ReportPeriod & { limit?: number }): Promise<unknown[]> => {
    const { data } = await api.get('/reports/products', { params });
    return Array.isArray(data) ? data : [];
  },

  getMargins: async (params: ReportPeriod): Promise<unknown> => {
    const { data } = await api.get('/reports/margins', { params });
    return data ?? null;
  },

  /** Lots 15-D et 12-F : pertes, corrections et écarts d'inventaire de la période, au coût figé. */
  getPertes: async (params: ReportPeriod & { location_id?: number }): Promise<PertesRapport | null> => {
    const { data } = await api.get('/reports/pertes', { params });
    return (data ?? null) as PertesRapport | null;
  },

  /**
   * Toutes les créances filtrées, pour l'export CSV — plafonnées côté serveur :
   * `truncated` dit que la liste a été coupée.
   */
  exportReceivables: async (params: {
    search?: string;
    bucket?: string;
    min_amount?: number;
    location_id?: number;
  } = {}): Promise<{ data: unknown[]; truncated: boolean }> => {
    const { data: body } = await api.get('/reports/receivables/export', { params, keepEnvelope: true });
    return { data: Array.isArray(body?.data) ? body.data : [], truncated: body?.truncated === true };
  },
};

/** Période d'un rapport : dates « AAAA-MM-JJ » incluses. */
export interface ReportPeriod {
  date_debut: string;
  date_fin: string;
}

/** Lots 15-D et 12-F : manquants (sorties, négatifs), surplus (entrées) et net d'un groupe de mouvements. */
export interface DemarqueChiffres {
  mouvements: number;
  manquants: number;
  surplus: number;
  net: number;
}

/** « Pertes et écarts » d'une période (`GET /reports/pertes`), un emplacement ou tous. */
export interface PertesRapport {
  totaux: DemarqueChiffres & { quantite_manquante: number; quantite_surplus: number; sans_valeur: number };
  par_motif: Array<DemarqueChiffres & { motif: string }>;
  par_emplacement: Array<DemarqueChiffres & { location_id: number | null; emplacement: string }>;
  par_mois: Array<{ mois: string; manquants: number; surplus: number; net: number }>;
  par_produit: Array<
    DemarqueChiffres & {
      produit_id: number;
      produit: string;
      reference: string | null;
      quantite_manquante: number;
      quantite_surplus: number;
    }
  >;
  par_auteur: Array<DemarqueChiffres & { utilisateur_id: number | null; auteur: string }>;
  plus_grosse_perte: { produit: string; emplacement: string; manquants: number } | null;
  lignes: Array<{
    id: number;
    date: string;
    produit_id: number;
    produit: string;
    reference: string | null;
    location_id: number | null;
    emplacement: string | null;
    type: string;
    motif: string;
    quantite: number;
    cout_unitaire: number | null;
    valeur: number | null;
    piece: string | null;
    raison: string | null;
    auteur: string | null;
    compteurs: string | null;
  }>;
}

// ========== DÉPENSES ==========
/** Ligne de `GET /depenses` (`DepenseServiceV2.getAll`) : `montant` y est converti en nombre. */
export interface Depense {
  id: number;
  numero_depense: string;
  location_id: number | null;
  session_caisse_id: number | null;
  categorie_id: number;
  tiers_id: number | null;
  montant: number;
  methode_paiement: string | null;
  date_depense: string;
  description: string;
  justificatif_url: string | null;
  cree_par: number | null;
  created_at: string;
  updated_at: string;
  magasin_id: number | null;
  mouvement_caisse_id: number | null;
  beneficiaire_libre: string | null;
  categorie_nom: string | null;
  magasin_nom: string | null;
  magasin_code: string | null;
  fournisseur_nom: string | null;
  createur_username: string | null;
}

/** `GET /depenses/:id` : `montant` reste la chaîne NUMERIC, plus la session et le mouvement de caisse. */
export interface DepenseDetail extends Omit<Depense, 'montant'> {
  montant: string;
  categorie_code: string | null;
  session_statut: string | null;
  session_date_ouverture: string | null;
  session_date_cloture: string | null;
  createur_nom: string | null;
  date_mouvement_caisse: string | null;
  solde_caisse_apres: string | null;
}

/** Dépense créée, ou retrouvée par sa clé de saisie (`idempotent`, lot 09-A). */
export interface DepenseCreee {
  id: number;
  numero_depense: string;
  mouvement_caisse_id?: number;
  idempotent?: boolean;
}

export interface CategorieDepense {
  id: number;
  code: string;
  nom: string;
  description: string | null;
  compte_comptable_id: number | null;
  actif: boolean | null;
  created_at: string;
}

export const depenseService = {
  /** Dépenses paginées ; un magasin non affecté à l'utilisateur répond 403. */
  getAll: async (params: {
    magasin_id?: number;
    categorie_id?: number;
    methode_paiement?: string;
    date_debut?: string;
    date_fin?: string;
    search?: string;
    page?: number;
    limit?: number;
  } = {}): Promise<Page<Depense>> => {
    const { data } = await api.get('/depenses', { params });
    if (Array.isArray(data)) {
      return { data, pagination: { page: 1, limit: data.length, total: data.length, totalPages: 1 } };
    }
    return data;
  },

  getById: async (id: number): Promise<DepenseDetail> => {
    const { data } = await api.get(`/depenses/${id}`);
    return data;
  },

  /** Catégories de dépense (liste vide sur une instance neuve non initialisée). */
  getCategories: async (): Promise<CategorieDepense[]> => {
    const { data } = await api.get('/depenses/categories/list');
    return Array.isArray(data) ? data : [];
  },

  create: async (payload: {
    magasin_id: number;
    categorie_id: number;
    montant: number;
    methode_paiement: PaymentMethod;
    description: string;
    date_depense?: string;
    beneficiaire_libre?: string;
    fournisseur_id?: number | null;
    justificatif_url?: string;
    /** Lot 09-A : une clé par formulaire ouvert, gardée après une erreur réseau. */
    cle_saisie?: string;
  }): Promise<DepenseCreee> => {
    const { data } = await api.post('/depenses', payload);
    return data;
  },

  update: async (id: number, payload: Partial<{
    categorie_id: number;
    montant: number;
    methode_paiement: PaymentMethod;
    description: string;
    date_depense: string;
    beneficiaire_libre: string;
    fournisseur_id: number | null;
    justificatif_url: string;
  }>): Promise<{ id: number }> => {
    const { data } = await api.put(`/depenses/${id}`, payload);
    return data;
  },

  delete: async (id: number): Promise<void> => {
    await api.delete(`/depenses/${id}`);
  },
};

// ========== COMPANY SETTINGS ==========
export interface CompanySettings {
  id: number;
  nom: string;
  adresse: string | null;
  telephone: string | null;
  email: string | null;
  site_web: string | null;
  nif: string | null;
  rc: string | null;
  ai: string | null;
  cb: string | null;
  devise: string;
  logo_url: string | null;
  taux_conversion: number;
  /** Modules masqués dans l'interface — liste d'exclusion (migration 098). */
  modules_desactives: string[];
  /** Métier du client (migration 109) : préréglage des modules, écran de vente. */
  type_activite: TypeActivite;
  /** Message imprimé en bas du ticket de caisse (migration 109), `null` = aucun. */
  ticket_message: string | null;
  /** Lot 08-B : plafond d'une sortie d'argent sans accord du gérant (migration 145, 25 000 F). */
  plafond_sortie_caisse?: number | string;
}

export type TypeActivite = 'general' | 'informatique' | 'habillement' | 'libre_service';

let cachedSettings: CompanySettings | null = null;
let settingsCacheTimestamp = 0;
let settingsInflight: Promise<CompanySettings> | null = null;
const SETTINGS_CACHE_TTL = 60_000;

/** Lot 28-A : `GET /health/sauvegarde` (admin). `inconnu` = aucun état lisible sur le serveur. */
export interface EtatSauvegarde {
  etat: 'ok' | 'echec' | 'inconnu';
  derniere_tentative: string | null;
  derniere_sauvegarde: string | null;
  derniere_copie_hors_serveur: string | null;
  etape_en_echec: string | null;
  en_retard: boolean;
}

export const sauvegardeService = {
  getEtat: async (): Promise<EtatSauvegarde> => {
    const { data } = await api.get('/health/sauvegarde');
    return data;
  },
};

export const companySettingsService = {
  get: async (force = false): Promise<CompanySettings> => {
    const now = Date.now();
    if (!force && cachedSettings && (now - settingsCacheTimestamp) < SETTINGS_CACHE_TTL) {
      return cachedSettings;
    }
    // Plusieurs lecteurs au démarrage (cadre, page Paramètres) : une seule requête.
    if (!force && settingsInflight) return settingsInflight;
    const request = api
      .get('/company-settings')
      .then(({ data }) => {
        cachedSettings = data;
        settingsCacheTimestamp = Date.now();
        return data as CompanySettings;
      })
      .finally(() => {
        if (settingsInflight === request) settingsInflight = null;
      });
    settingsInflight = request;
    return request;
  },

  update: async (settings: Partial<CompanySettings>): Promise<CompanySettings> => {
    const { data } = await api.put('/company-settings', settings);
    cachedSettings = data;
    settingsCacheTimestamp = Date.now();
    return data;
  },
};

// ========== CRM ==========
export const crmService = {
  getInteractions: async (tiersId: number): Promise<any[]> => {
    const { data } = await api.get(`/crm/interactions/${tiersId}`);
    return data?.data || data || [];
  },

  /** Interactions tous tiers confondus, filtrables par type (ex. « relance »). */
  listInteractions: async (params: {
    type?: string;
    tiers_id?: number;
    page?: number;
    limit?: number;
  } = {}): Promise<any[]> => {
    const query = new URLSearchParams();
    if (params.type) query.append('type', params.type);
    if (params.tiers_id) query.append('tiers_id', String(params.tiers_id));
    query.append('page', String(params.page ?? 1));
    query.append('limit', String(params.limit ?? 200));
    const { data } = await api.get(`/crm/interactions?${query}`);
    return data?.data || data || [];
  },

  createInteraction: async (interaction: {
    tiers_id: number;
    type: string;
    sujet: string;
    description?: string;
    date_rappel?: string;
    priorite?: string;
  }): Promise<any> => {
    const { data } = await api.post('/crm/interactions', interaction);
    return data?.data || data;
  },

  deleteInteraction: async (id: number): Promise<void> => {
    await api.delete(`/crm/interactions/${id}`);
  },

  getTaches: async (tiersId: number): Promise<any[]> => {
    const { data } = await api.get(`/crm/taches?tiers_id=${tiersId}`);
    return data?.data || data || [];
  },

  createTache: async (tache: {
    tiers_id?: number;
    titre: string;
    description?: string;
    priorite?: string;
    date_echeance?: string;
  }): Promise<any> => {
    const { data } = await api.post('/crm/taches', tache);
    return data?.data || data;
  },

  updateTacheStatut: async (id: number, statut: string): Promise<void> => {
    await api.patch(`/crm/taches/${id}/statut`, { statut });
  },

  deleteTache: async (id: number): Promise<void> => {
    await api.delete(`/crm/taches/${id}`);
  },
};

// ========== AUDIT LOG ==========
export const auditService = {
  getLogs: async (filters: {
    table?: string;
    record_id?: number;
    action?: string;
    date_from?: string;
    date_to?: string;
    user_id?: number;
    /** Lot 26-C2 : numéro de pièce, produit, client, personne, motif. */
    q?: string;
    categorie?: string;
    magasin_id?: number;
    connexions?: boolean;
    page?: number;
    limit?: number;
  } = {}): Promise<{ data: unknown[]; total: number }> => {
    const params = new URLSearchParams();
    if (filters.table) params.append('table', filters.table);
    if (filters.record_id) params.append('record_id', filters.record_id.toString());
    if (filters.action) params.append('action', filters.action);
    if (filters.date_from) params.append('date_from', filters.date_from);
    if (filters.date_to) params.append('date_to', filters.date_to);
    if (filters.user_id) params.append('user_id', filters.user_id.toString());
    if (filters.q?.trim()) params.append('q', filters.q.trim());
    if (filters.categorie) params.append('categorie', filters.categorie);
    if (filters.magasin_id) params.append('magasin_id', filters.magasin_id.toString());
    if (filters.connexions) params.append('connexions', 'true');
    params.append('page', (filters.page || 1).toString());
    params.append('limit', (filters.limit || 50).toString());
    // Enveloppe gardée : `total` est à la racine, hors de `pagination` — sans
    // elle le journal s'affichait toujours vide.
    const { data: body } = await api.get(`/admin/audit?${params}`, { keepEnvelope: true });
    const data = Array.isArray(body?.data) ? body.data : [];
    const total = Number(body?.total ?? body?.pagination?.total ?? data.length) || 0;
    return { data, total };
  },
};

// ========== COMPTABILITÉ ==========
/** Lot 21-A : une pièce de la prévision (`LignePrevision` de `ComptabiliteService`). */
export interface LignePrevision {
  type: 'facture' | 'facture_fournisseur' | 'commande' | 'paie';
  document_id: number;
  reference: string;
  tiers_nom: string | null;
  echeance: string | null;
  jour: number;
  en_retard: boolean;
  montant_brut: number;
  deduit: number;
  montant: number;
}

/** Semaine de 7 jours de l'échéancier (la dernière peut être plus courte). */
export interface SemainePrevision {
  debut: string;
  fin: string;
  date_debut: string;
  date_fin: string;
  encaissements: number;
  decaissements: number;
  solde: number;
}

/** `GET /comptabilite/tresorerie?jours=` (montants en nombres, arrondis par le serveur). */
export interface TresoreriePrevision {
  horizon: number;
  aujourd_hui: string;
  echeancier: SemainePrevision[];
  encaissements: LignePrevision[];
  decaissements: LignePrevision[];
  total_encaissements: number;
  total_decaissements: number;
  retard_encaissements: number;
  retard_decaissements: number;
  a_deduire_encaissements: number;
  a_deduire_decaissements: number;
}

export const comptabiliteService = {
  getTresorerie: async (jours: number = 90): Promise<TresoreriePrevision> => {
    const { data } = await api.get(`/comptabilite/tresorerie?jours=${jours}`);
    return data?.data || data;
  },
};

// ========== ATTACHMENTS ==========
/** Pièce jointe, sans son contenu (`AttachmentService`). */
export interface Attachment {
  id: number;
  entity_type: string;
  entity_id: number;
  filename: string;
  mime_type: string;
  taille: number;
  cree_par: number | null;
  created_at: string;
  /** Liste seulement. */
  cree_par_nom?: string | null;
}

export const attachmentService = {
  list: async (entity_type: string, entity_id: number): Promise<Attachment[]> => {
    const { data } = await api.get('/attachments', { params: { entity_type, entity_id } });
    return data?.data ?? data ?? [];
  },

  upload: async (entity_type: string, entity_id: number, file: File): Promise<Attachment> => {
    const contenu_base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const { data } = await api.post('/attachments', {
      entity_type, entity_id, filename: file.name, mime_type: file.type, contenu_base64,
    });
    return data?.data ?? data;
  },

  download: async (id: number, filename: string): Promise<void> => {
    const response = await api.get(`/attachments/${id}/download`, { responseType: 'blob' });
    const url = window.URL.createObjectURL(response.data);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  },

  remove: async (id: number): Promise<void> => {
    await api.delete(`/attachments/${id}`);
  },
};

// ── Inventaire physique (/api/inventaires, migration 111) ───────────────────

export type InventaireStatut = 'en_cours' | 'valide' | 'annule';
export type InventaireFiltreLignes = 'tous' | 'a_compter' | 'comptes' | 'ecarts';

/**
 * En-tête d'un inventaire. Les champs d'écart manquent pour un compteur
 * pendant un comptage à l'aveugle ; `valeur_ecart` n'est servi qu'au gérant et
 * à l'administrateur.
 */
export interface Inventaire {
  id: number;
  numero: string;
  location_id: number;
  location_nom: string;
  location_type: 'magasin' | 'depot';
  statut: InventaireStatut;
  categorie: string | null;
  comptage_aveugle: boolean;
  notes: string | null;
  created_at: string;
  date_validation: string | null;
  cree_par_nom: string | null;
  valide_par_nom: string | null;
  nb_lignes: number;
  nb_comptees: number;
  nb_ecarts?: number;
  unites_en_plus?: number;
  unites_en_moins?: number;
  valeur_ecart?: number;
  /** Lot 12-F : manquants (≤ 0) et surplus (≥ 0) séparés ; validé : la valeur des mouvements écrits. */
  valeur_manquants?: number;
  valeur_surplus?: number;
  /** Détail seulement : ce que le rôle courant a le droit de voir. */
  voit_ecarts?: boolean;
  voit_valeurs?: boolean;
}

export interface InventaireLigne {
  id: number;
  produit_id: number;
  produit_nom: string;
  reference: string;
  code_barre: string | null;
  categorie?: string | null;
  quantite_comptee: number | null;
  quantite_theorique?: number;
  ecart?: number | null;
  cmp?: number;
  valeur_ecart?: number | null;
  ecart_applique?: number | null;
  compte_le: string | null;
  compte_par_nom?: string | null;
  /** Réponse d'un comptage : le produit n'était pas sur la feuille. */
  ajoutee_a_la_feuille?: boolean;
  /** Lot 12-C : la part de l'utilisateur connecté (sa dernière saisie + ses scans après), `null` s'il n'a rien compté. */
  mon_comptage?: number | null;
  /** Lot 12-C : détail par compteur, envoyé au gérant et à l'admin seulement. */
  compteurs?: InventaireCompteur[] | null;
  /** Lot 12-C : réponse à un renvoi (même `cle_client`) — rien n'a été recompté. */
  deja_compte?: boolean;
}

export interface InventaireCompteur {
  utilisateur_id: number | null;
  nom: string;
  quantite: number;
}

export interface InventaireValidation {
  id: number;
  numero: string;
  lignes_ajustees: number;
  unites_en_plus: number;
  unites_en_moins: number;
  valeur_ecart: number;
  /** Lot 12-B : valeur des unités manquantes (≤ 0) et des surplus (≥ 0), au coût de la feuille. */
  valeur_manquants: number;
  valeur_surplus: number;
  /** Ce que « Les sortir du stock » sortirait (calculé dans les deux modes). */
  sortie_non_comptes: { lignes: number; unites: number; valeur: number };
  /** Date du comptage le plus ancien encore retenu (ISO), `null` si rien n'est compté. */
  plus_ancien_comptage: string | null;
}

/** Lot 12-B : la validation calculée sans être écrite, et les produits à recompter. */
export interface InventaireApercu extends InventaireValidation {
  non_comptes: 'ignorer' | 'zero';
  a_recompter: Array<{ produit_id: number; reference: string; nom: string }>;
}

export const inventaireService = {
  getAll: async (
    search?: string,
    statut?: string,
    page = 1,
    limit = 20,
    locationId?: number
  ): Promise<Page<Inventaire>> => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (statut) params.append('statut', statut);
    if (locationId) params.append('location_id', String(locationId));
    params.append('page', String(page));
    params.append('limit', String(limit));
    const { data } = await api.get(`/inventaires?${params}`);
    return data;
  },

  getById: async (id: number): Promise<Inventaire> => {
    const { data } = await api.get(`/inventaires/${id}`);
    return data;
  },

  getLignes: async (
    id: number,
    options: { search?: string; filtre?: InventaireFiltreLignes; page?: number; limit?: number } = {}
  ): Promise<Page<InventaireLigne>> => {
    const params = new URLSearchParams();
    if (options.search) params.append('search', options.search);
    if (options.filtre && options.filtre !== 'tous') params.append('filtre', options.filtre);
    params.append('page', String(options.page ?? 1));
    params.append('limit', String(options.limit ?? 50));
    const { data } = await api.get(`/inventaires/${id}/lignes?${params}`);
    return data;
  },

  create: async (payload: {
    location_id: number;
    categorie?: string;
    comptage_aveugle?: boolean;
    notes?: string;
  }): Promise<{ id: number; numero: string; nb_lignes: number }> => {
    const { data } = await api.post('/inventaires', payload);
    return data;
  },

  /** `fixer` remplace la quantité comptée ; `ajouter` l'incrémente (un passage du lecteur = +1). */
  compter: async (
    id: number,
    payload: {
      produit_id?: number;
      code?: string;
      quantite: number;
      mode: 'fixer' | 'ajouter';
      /** Lots 29-B / 12-C : clé du geste ; renvoyée, elle ne compte pas deux fois. */
      cle_client?: string;
    }
  ): Promise<InventaireLigne> => {
    const { data } = await api.post(`/inventaires/${id}/comptages`, payload);
    return data;
  },

  effacerComptage: async (id: number, ligneId: number): Promise<void> => {
    await api.delete(`/inventaires/${id}/lignes/${ligneId}/comptage`);
  },

  /** Lot 12-B : le résultat exact de la validation, sans rien écrire (gérant, admin). */
  apercu: async (id: number, nonComptes: 'ignorer' | 'zero' = 'ignorer'): Promise<InventaireApercu> => {
    const { data } = await api.get(`/inventaires/${id}/apercu`, { params: { non_comptes: nonComptes } });
    return data;
  },

  valider: async (id: number, nonComptes: 'ignorer' | 'zero' = 'ignorer'): Promise<InventaireValidation> => {
    const { data } = await api.post(`/inventaires/${id}/valider`, { non_comptes: nonComptes });
    return data;
  },

  annuler: async (id: number): Promise<void> => {
    await api.post(`/inventaires/${id}/annuler`);
  },
};
