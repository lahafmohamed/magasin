import pool from '../db/connection';
import { AuditService, champsChanges, magasinDeLocation } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';
import { calculateTotals, roundMoney } from './PricingService';
import { generateDocumentNumber } from './NumberingService';
import { acteurDe, exigerBoutiqueDeVente, resolveSalesLocationId } from './StockMagasinService';
import { lignesNettesDuDevis, resteALivrer } from './LivraisonDevis';
import { creditService } from './CreditService';
import { listSalesDocuments, salesDocumentStats, SalesDocumentConfig } from './SalesDocumentQuery';

export interface DevisLigneInput {
  produit_id?: number;
  description?: string;
  quantite: number;
  prix_unitaire: number;
  remise_pct?: number;
  remise_montant?: number;
}

export interface CreateDevisInput {
  tiers_id: number;
  client_id?: number;
  lignes: DevisLigneInput[];
  date_validite?: string;
  notes?: string;
  conditions?: string;
  location_id?: number;
  remise_globale?: number;
  remise_globale_pct?: number;
  cree_par?: number;
  req?: any;
}

/**
 * Lot 01-A : « Expiré » se calcule — un devis encore ouvert (brouillon ou
 * envoyé) dont la validité est dépassée. Rien n'est écrit : le lendemain de sa
 * date de validité, le devis est expiré sans qu'aucun traitement ne passe.
 */
const EXPIRE_SQL = "(d.statut IN ('brouillon', 'envoye') AND d.date_validite < CURRENT_DATE)";
/** Encore valable : jusqu'à sa date de validité incluse, ou sans date (anciens devis). */
const VALABLE_SQL = '(d.date_validite IS NULL OR d.date_validite >= CURRENT_DATE)';
/** Colonne `expire` des lectures (jamais NULL : un devis sans validité n'expire pas). */
const EXPIRE_COLONNE = `COALESCE(${EXPIRE_SQL}, false) AS expire`;

const DEVIS_QUERY_CONFIG: SalesDocumentConfig = {
  table: 'devis',
  alias: 'd',
  numeroColumn: 'numero_devis',
  dateColumn: 'date_devis',
  sortColumns: ['numero_devis', 'date_devis', 'total', 'statut', 'client_nom', 'date_validite'],
  extraSelect: EXPIRE_COLONNE,
};

/**
 * Lot 01-A : ce qu'un geste peut poser depuis chaque statut. Brouillon →
 * Envoyé → Confirmé → Facturé ; Refusé, Annulé et Facturé sont des fins.
 * « Facturé » (`converti`) ne se choisit pas : il est posé quand tout le livré
 * est facturé (`synchroniserStatutDevis`). Redemander le statut actuel ne
 * change rien. Les devis déjà dans un état devenu interdit ne sont pas
 * touchés : seules les nouvelles transitions sont refusées.
 */
const TRANSITIONS_DEVIS: Record<string, readonly string[]> = {
  brouillon: ['envoye', 'accepte', 'refuse', 'annule'],
  envoye: ['brouillon', 'accepte', 'refuse', 'annule'],
  accepte: ['brouillon', 'refuse', 'annule'],
  refuse: [],
  annule: [],
  converti: [],
};
const STATUTS_CHOISIS = ['brouillon', 'envoye', 'accepte', 'refuse', 'annule'];
const LIBELLE_STATUT: Record<string, string> = {
  brouillon: 'Brouillon',
  envoye: 'Envoyé',
  accepte: 'Confirmé',
  converti: 'Facturé',
  refuse: 'Refusé',
  annule: 'Annulé',
};
/** « Le devis … est confirmé : il ne se modifie plus. » */
const ETAT_FIGE: Record<string, string> = { accepte: 'confirmé', converti: 'facturé', refuse: 'refusé', annule: 'annulé' };

function messageTransitionInterdite(numero: string, avant: string, cible: string): string {
  if (avant === 'converti') return `Le devis ${numero} est facturé : son statut ne change plus.`;
  if (avant === 'refuse') {
    return `Le devis ${numero} a été refusé par le client : son statut ne change plus. Si le client revient, faites un nouveau devis.`;
  }
  if (avant === 'annule') {
    return `Le devis ${numero} est annulé : son statut ne change plus. Si le client revient, faites un nouveau devis.`;
  }
  return `Le devis ${numero} est « ${LIBELLE_STATUT[avant] ?? avant} » : il ne passe pas à « ${LIBELLE_STATUT[cible] ?? cible} ».`;
}

/** Résultat d'un changement de statut. */
export interface ResultatStatutDevis {
  statut: string;
  /**
   * Lot 01-A : la confirmation ne contrôle plus le crédit (il l'est à chaque
   * bon, 02-C) ; elle dit seulement qu'un bon serait refusé aujourd'hui.
   */
  avertissement?: string;
  /** Plafond dépassé : plafond, encours et son détail avec ce devis. */
  credit?: Record<string, number>;
}

/** Ligne de devis dont le prix du catalogue a changé depuis (lot 01-A). */
export interface PrixChange {
  ligne_id: number;
  produit_id: number;
  produit_nom: string;
  prix_devis: number;
  prix_catalogue: number;
}

type Requetable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * Le bon le plus avancé d'un devis, hors annulés et supprimés : facturé, puis
 * livré, puis à livrer.
 */
async function bonVivant(
  db: Requetable,
  devisId: number
): Promise<{ numero_bl: string; statut: string; numero_facture: string | null } | null> {
  const { rows } = await db.query(
    `SELECT bl.numero_bl, bl.statut, f.numero_facture
       FROM bons_livraison bl
       LEFT JOIN factures f ON f.id = bl.facture_id
      WHERE bl.devis_id = $1 AND bl.deleted_at IS NULL AND bl.statut <> 'annule'
      ORDER BY (bl.statut = 'facture') DESC, (bl.statut = 'livre') DESC, bl.id
      LIMIT 1`,
    [devisId]
  );
  return rows[0] ?? null;
}

const bonALivrer = (statut: string) => statut === 'brouillon' || statut === 'valide';

/** Lignes du devis dont le prix du catalogue n'est plus celui du devis. */
async function prixCatalogueChanges(db: Requetable, devisId: number): Promise<PrixChange[]> {
  const { rows } = await db.query(
    `SELECT dl.id AS ligne_id, dl.produit_id, p.nom AS produit_nom,
            dl.prix_unitaire::float AS prix_devis, p.prix_vente::float AS prix_catalogue
       FROM document_lignes dl
       JOIN produits p ON p.id = dl.produit_id
      WHERE dl.document_type = 'devis' AND dl.document_id = $1
        AND p.prix_vente IS DISTINCT FROM dl.prix_unitaire
      ORDER BY dl.id`,
    [devisId]
  );
  return rows.map((r) => ({
    ligne_id: Number(r.ligne_id),
    produit_id: Number(r.produit_id),
    produit_nom: r.produit_nom,
    prix_devis: Number(r.prix_devis),
    prix_catalogue: Number(r.prix_catalogue),
  }));
}

/**
 * Lot 2 : le client d'un devis existe, est client, n'est ni supprimé ni
 * archivé (lot 19-A). Avant, un identifiant inconnu partait dans l'INSERT et
 * la clé étrangère `devis_tiers_id_fkey` répondait un 400 au texte PostgreSQL.
 */
async function exigerClientDuDevis(db: Requetable, tiersId: number): Promise<void> {
  const { rows } = await db.query(
    `SELECT est_client, deleted_at, archive_le,
            TRIM(CONCAT_WS(' ', raison_sociale, prenom)) AS nom
       FROM tiers
      WHERE id = $1`,
    [tiersId]
  );
  const tiers = rows[0];
  if (!tiers || tiers.deleted_at) {
    throw businessError(404, 'Client introuvable : il a peut-être été supprimé. Choisissez un autre client.', 'CLIENT_INTROUVABLE');
  }
  const nom = tiers.nom || 'Ce contact';
  if (tiers.archive_le) {
    throw businessError(422, `${nom} est archivé : réactivez sa fiche avant de lui faire un devis.`, 'CLIENT_ARCHIVE');
  }
  if (tiers.est_client !== true) {
    throw businessError(
      422,
      `${nom} n’est pas enregistré comme client : cochez « Client » sur sa fiche ou choisissez un autre contact.`,
      'CONTACT_PAS_CLIENT'
    );
  }
}

/** Ligne de devis telle que le journal la garde (lot 2), comme une ligne de vente. */
interface LigneDevisTracee {
  produit_id: number | null;
  reference: string | null;
  quantite: number;
  prix_catalogue: number | null;
  prix_vendu: number;
  remise_pct?: number;
  remise_montant?: number;
  remise: number;
  total: number;
}

function ligneTracee(l: {
  produit_id?: number | null;
  reference?: string | null;
  prix_catalogue?: number | string | null;
  quantite: number | string;
  prix_unitaire: number | string;
  remise_pct?: number | string | null;
  remise_montant?: number | string | null;
  total: number | string;
}): LigneDevisTracee {
  const quantite = Number(l.quantite);
  const total = roundMoney(Number(l.total));
  const prixCatalogue = l.prix_catalogue == null ? null : Number(l.prix_catalogue);
  const pct = roundMoney(Number(l.remise_pct ?? 0));
  const montant = roundMoney(Number(l.remise_montant ?? 0));
  // Comme la vente (lot 26-A2) : la remise est ce que le client ne paie pas
  // par rapport au catalogue.
  const remise = prixCatalogue == null ? 0 : roundMoney(prixCatalogue * quantite - total);
  return {
    produit_id: l.produit_id == null ? null : Number(l.produit_id),
    reference: l.reference ?? null,
    quantite,
    prix_catalogue: prixCatalogue,
    prix_vendu: Number(l.prix_unitaire),
    ...(pct > 0 ? { remise_pct: pct } : {}),
    ...(montant > 0 ? { remise_montant: montant } : {}),
    remise: remise > 0 ? remise : 0,
    total,
  };
}

/** Lot 2 : champs d'un devis suivis par le journal, avant → après. */
const CHAMPS_DEVIS_TRACES = [
  'tiers_id',
  'date_validite',
  'notes',
  'conditions',
  'location_id',
  'remise_globale',
  'remise_globale_pct',
  'sous_total',
  'total',
  'lignes',
];

/** Lot 02-A : devis confirmés dont une ligne a encore un reste à mettre sur un bon. */
const FILTRE_A_LIVRER =
  "d.statut = 'accepte' AND EXISTS (SELECT 1 FROM devis_livraison(d.id) x WHERE x.livre < x.quantite)";

export type EtatLivraisonDevis = 'aucune' | 'a_livrer' | 'partielle' | 'complete';

/**
 * Lot 02-A : état de livraison d'un devis, dérivé de ses bons (jamais stocké).
 * `aucune` : aucun bon ; `a_livrer` : des bons, rien de sorti ; `partielle` :
 * une partie sortie ; `complete` : chaque ligne sortie en entier (bons livrés ou
 * facturés). `reste` : ce qui n'est encore sur aucun bon.
 */
export function etatLivraison(
  lignes: Array<{ quantite: number | string; deja_livre?: number; livre?: number }>
): { etat: EtatLivraisonDevis; quantite: number; sur_bons: number; livre: number; reste: number } {
  let quantite = 0;
  let surBons = 0;
  let livre = 0;
  let reste = 0;
  let toutSorti = true;
  for (const l of lignes) {
    const q = Number(l.quantite) || 0;
    const d = Number(l.deja_livre ?? 0);
    const s = Number(l.livre ?? 0);
    quantite += q;
    surBons += d;
    livre += s;
    reste += Math.max(0, q - d);
    if (s < q) toutSorti = false;
  }
  let etat: EtatLivraisonDevis = 'aucune';
  if (surBons > 0) etat = toutSorti ? 'complete' : livre > 0 ? 'partielle' : 'a_livrer';
  return { etat, quantite, sur_bons: surBons, livre, reste };
}

export class DevisService {
  private normalizeStatutInput(statut: string): string {
    if (statut === 'confirme') return 'accepte';
    if (statut === 'confirmee') return 'accepte';
    return statut;
  }

  private isMagasinLocation(location: { code?: string | null; nom?: string | null }): boolean {
    const code = String(location.code || '').toUpperCase();
    const nom = String(location.nom || '').toUpperCase();

    if (code.startsWith('MAG') || nom.includes('MAGASIN')) return true;
    if (code.startsWith('DEPOT') || nom.includes('DEPOT') || nom.includes('DÉPÔT')) return false;

    return true;
  }

  private async resolveMagasinLocationId(
    client: any,
    requestedLocationId?: number | null,
    acteurId?: number | null
  ): Promise<number> {
    // Lot 13-D1 : l'acteur vend dans ses boutiques (sa boutique par défaut sans emplacement).
    const acteur = acteurId ? await acteurDe(acteurId, client) : null;
    return resolveSalesLocationId(requestedLocationId ?? null, client, acteur);
  }

  /**
   * Get paginated quotes with optional filters
   */
  async getAll(
    search?: string,
    statut?: string,
    client_id?: number,
    page: number = 1,
    limit: number = 20,
    sort: string = 'date_devis',
    order: string = 'DESC',
    aLivrer: boolean = false
  ): Promise<any> {
    // Lot 01-A : « expire » est une puce, pas un statut en base ; un brouillon
    // ou un envoyé expiré n'est plus listé sous son statut.
    const filtres: string[] = [];
    let statutEnBase = statut;
    if (statut === 'expire') {
      statutEnBase = undefined;
      filtres.push(EXPIRE_SQL);
    } else if (statut === 'brouillon' || statut === 'envoye') {
      filtres.push(VALABLE_SQL);
    }
    if (aLivrer) filtres.push(FILTRE_A_LIVRER);
    return listSalesDocuments(DEVIS_QUERY_CONFIG, {
      search,
      statut: statutEnBase,
      client_id,
      page,
      limit,
      sort,
      order,
      filtre: filtres.length > 0 ? filtres.join(' AND ') : undefined,
    });
  }

  /**
   * Aggregate KPIs for the quotes list header.
   */
  async getStats(): Promise<any> {
    return salesDocumentStats({
      table: 'devis',
      dateColumn: 'date_devis',
      // Lot 01-A : un devis expiré n'est plus « à confirmer ».
      highlightFilter: "statut IN ('brouillon', 'envoye') AND (date_validite IS NULL OR date_validite >= CURRENT_DATE)",
      highlightKey: 'en_cours',
    });
  }

  /**
   * Get quote by ID with lines
   */
  async getById(id: number): Promise<any> {
    // La facture liée est résolue dans les deux sens : devis.facture_id est
    // souvent vide sur les données réelles (le lien passe par le BL —
    // bons_livraison.devis_id + bons_livraison.facture_id — ou par
    // factures.devis_id). `f.id as facture_id` est aliasé APRÈS d.* pour que
    // l'id résolu remplace la colonne (souvent NULL) du devis.
    const { rows: devisRows } = await pool.query(
      `SELECT d.*, ${EXPIRE_COLONNE},
              t.raison_sociale as client_nom, t.prenom as client_prenom, t.email, t.telephone, t.adresse, t.nif,
              sl.nom as location_nom, sl.code as location_code,
              bl.id as bl_id, bl.numero_bl as bl_numero,
              f.id as facture_id, f.numero_facture as facture_numero,
              av.id as avoir_id, av.numero_avoir
       FROM devis d
       LEFT JOIN tiers t ON d.tiers_id = t.id
       LEFT JOIN stock_locations sl ON d.location_id = sl.id
       LEFT JOIN LATERAL (
         SELECT id, numero_bl, facture_id
         FROM bons_livraison
         WHERE devis_id = d.id AND statut <> 'annule'
         ORDER BY id DESC
         LIMIT 1
       ) bl ON true
       LEFT JOIN LATERAL (
         SELECT fx.id, fx.numero_facture
         FROM factures fx
         WHERE (fx.id = COALESCE(d.facture_id, bl.facture_id) OR fx.devis_id = d.id)
           AND fx.deleted_at IS NULL
         ORDER BY (fx.id = d.facture_id) DESC NULLS LAST, fx.id DESC
         LIMIT 1
       ) f ON true
       LEFT JOIN LATERAL (
         SELECT fa.id, fa.numero_avoir
         FROM factures_avoir fa
         WHERE fa.facture_origine_id = f.id AND fa.statut <> 'annule'
         ORDER BY fa.id DESC
         LIMIT 1
       ) av ON true
       WHERE d.id = $1 AND d.deleted_at IS NULL`,
      [id]
    );

    if (devisRows.length === 0) return null;

    const { rows: lignesRows } = await pool.query(
      `SELECT dl.*,
              p.nom as produit_nom,
              p.reference as produit_reference,
              -- Lot 01-A : prix du catalogue, comparé au prix du devis à sa prolongation.
              p.prix_vente as prix_catalogue,
              CASE
                WHEN dl.produit_id IS NULL THEN false
                WHEN EXISTS (
                  SELECT 1 FROM stock_par_location spl
                  JOIN stock_locations sl ON sl.id = spl.location_id
                  WHERE spl.produit_id = dl.produit_id
                    AND sl.actif = true
                    AND sl.location_type = 'magasin'
                ) THEN false
                ELSE true
              END AS is_depot_only_history
       FROM document_lignes dl
       LEFT JOIN produits p ON dl.produit_id = p.id
       WHERE dl.document_type = 'devis' AND dl.document_id = $1
       ORDER BY dl.id`,
      [id]
    );

    // Lot 03-A : ce qu'un bon de livraison reprend de chaque ligne — son net
    // (remise sur le total répartie) et ce qui est déjà sur des bons non
    // annulés —, pour que l'écran « Nouveau bon de livraison » affiche le
    // montant que le serveur écrira.
    // Lot 02-A : `reste` (ce qui peut encore partir sur un bon) et `livre` (ce
    // qui est sorti : bons livrés ou facturés), par `devis_livraison()`.
    // Lot 2 : un ancien devis dont la remise sur le total dépasse ses lignes
    // (enregistrée sans recalcul avant le lot) s'ouvre encore — sans le net
    // par ligne — pour qu'on puisse corriger sa remise. Avant : 500.
    let lignesNettes: Awaited<ReturnType<typeof lignesNettesDuDevis>> = [];
    try {
      lignesNettes = await lignesNettesDuDevis(pool, id);
    } catch (err) {
      if ((err as { code?: string })?.code !== 'REMISE_TROP_GRANDE') throw err;
      logger.warn({ devisId: id }, 'Devis dont la remise sur le total dépasse les lignes : net par ligne non calculé');
    }
    const nettes = new Map(lignesNettes.map((l) => [l.id, l]));
    const { rows: sortis } = await pool.query(
      `SELECT devis_ligne_id, livre FROM devis_livraison($1::int, NULL, ARRAY['livre', 'facture'])`,
      [id]
    );
    const sortiPar = new Map(sortis.map((r: any) => [Number(r.devis_ligne_id), Number(r.livre)]));
    const lignes = lignesRows.map((ligne: any) => {
      const nette = nettes.get(Number(ligne.id));
      return nette
        ? {
            ...ligne,
            part_remise_globale: nette.part_remise_globale,
            net: nette.net,
            deja_livre: nette.deja_livre,
            livre: sortiPar.get(nette.id) ?? 0,
            reste: resteALivrer(nette),
          }
        : ligne;
    });
    return { ...devisRows[0], lignes, livraison: etatLivraison(lignes) };
  }

  /**
   * Create a new quote
   */
  async create(input: CreateDevisInput): Promise<{ id: number; numero_devis: string; total: number }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const tiers_id = input.tiers_id ?? input.client_id!;
      const { lignes, date_validite, notes, conditions, location_id, remise_globale, remise_globale_pct, cree_par, req } = input;
      const effectiveLocationId = await this.resolveMagasinLocationId(client, location_id, cree_par ?? req?.user?.id);

      if (!lignes || lignes.length === 0) {
        throw businessError(400, 'Le devis doit contenir au moins un produit.', 'DEVIS_VIDE');
      }
      // Lot 2 : un client qui existe, client, ni supprimé ni archivé (404/422).
      await exigerClientDuDevis(client, Number(tiers_id));

      // Lot 01-A : la validité ne précède pas le devis (daté du jour). Avant, un
      // devis « valable jusqu'au 1er janvier 2020 » s'enregistrait puis se
      // confirmait aux prix d'alors.
      if (date_validite) {
        const { rows: [v] } = await client.query(
          `SELECT $1::date < CURRENT_DATE AS avant, to_char(CURRENT_DATE, 'DD/MM/YYYY') AS jour`,
          [date_validite]
        );
        if (v.avant) {
          throw businessError(400, `La validité ne peut pas précéder la date du devis (${v.jour}).`, 'VALIDITE_AVANT_DEVIS');
        }
      }

      // Sales-rule: every product must have a magasin stock row.
      const offending: Array<{ index: number; produit_id: number; reason: string }> = [];
      for (let i = 0; i < lignes.length; i++) {
        const pid = lignes[i].produit_id;
        if (!pid) continue; // free-text line, not a product reference
        const { rows } = await client.query(
          `SELECT 1 FROM stock_par_location spl
           JOIN stock_locations sl ON sl.id = spl.location_id
           WHERE spl.produit_id = $1
             AND sl.actif = true
             AND sl.location_type = 'magasin'
           LIMIT 1`,
          [pid]
        );
        if (rows.length === 0) {
          offending.push({ index: i, produit_id: Number(pid), reason: 'depot_only_stock' });
        }
      }
      if (offending.length > 0) {
        // `offending_lines` suit le message dans la réponse (respondWithError).
        throw businessError(422, 'Article non disponible à la vente — stock dépôt.', 'SALES_DEPOT_LINE', {
          offending_lines: offending,
        });
      }

      // Generate quote number
      const numeroDevis = await generateDocumentNumber('devis', client);

      // Calculate totals
      const { sousTotal, remiseGlobale, remiseGlobalePct, total, totalLignes } = calculateTotals(
        lignes,
        remise_globale,
        remise_globale_pct
      );

      // Insert quote — sans validité : 30 jours, comptés sur la date de la base
      // (celle du devis), pas sur l'horloge UTC du serveur.
      const { rows: devisResult } = await client.query(
        'INSERT INTO devis (numero_devis, tiers_id, date_devis, date_validite, sous_total, remise_globale, remise_globale_pct, tva, total, total_ht, total_ttc, notes, conditions, location_id, statut, cree_par) VALUES ($1, $2, CURRENT_DATE, COALESCE($3::date, CURRENT_DATE + 30), $4, $5, $6, 0, $7, $7, $7, $8, $9, $10, $11, $12) RETURNING id',
        [numeroDevis, tiers_id, date_validite || null, sousTotal, remiseGlobale, remiseGlobalePct, total, notes || null, conditions || null, effectiveLocationId, 'brouillon', cree_par || null]
      );

      const devisId = devisResult[0].id;

      // Batch insert quote lines
      const produitIds: (number | null)[] = [];
      const descriptions: (string | null)[] = [];
      const quantities: number[] = [];
      const prices: number[] = [];
      const remisePcts: number[] = [];
      const remiseMontants: number[] = [];
      const totals: number[] = [];

      lignes.forEach((ligne, i) => {
        produitIds.push(ligne.produit_id || null);
        descriptions.push(ligne.description || null);
        quantities.push(ligne.quantite);
        prices.push(ligne.prix_unitaire);
        remisePcts.push(ligne.remise_pct || 0);
        remiseMontants.push(ligne.remise_montant || 0);

        // Use the discount-applied per-line total so the line totals sum to sous_total.
        totals.push(totalLignes[i]);
      });

      await client.query(
        `INSERT INTO document_lignes (document_type, document_id, produit_id, description, quantite, prix_unitaire, remise_pct, remise_montant, total_ligne)
         SELECT 'devis', $1, unnest($2::int[]), unnest($3::text[]), unnest($4::int[]), unnest($5::numeric[]), unnest($6::numeric[]), unnest($7::numeric[]), unnest($8::numeric[])`,
        [devisId, produitIds, descriptions, quantities, prices, remisePcts, remiseMontants, totals]
      );

      await client.query('COMMIT');

      // Audit log
      if (cree_par) {
        await AuditService.noter({
          userId: cree_par,
          action: 'create',
          table: 'devis',
          recordId: devisId,
          req,
          apres: { numero_devis: numeroDevis, tiers_id, total },
        });
      }

      logger.info({ devisId, numero_devis: numeroDevis }, 'Quote created successfully');
      return { id: devisId, numero_devis: numeroDevis, total };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating quote');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update quote.
   *
   * Lot 2 :
   * - les totaux sont recalculés dès que les lignes OU la remise sur le total
   *   changent — une remise seule se calcule sur les lignes enregistrées et se
   *   refuse au-delà (422 `REMISE_TROP_GRANDE`). Avant, `remise_globale` seule
   *   s'écrivait sans recalcul : le total restait faux et `GET /devis/:id`
   *   tombait en 500 dès qu'elle dépassait les lignes ;
   * - des lignes sans remise sur le total gardent celle du devis (l'écran de
   *   modification les effaçait) ; une remise envoyée décrit toute la remise :
   *   un montant seul remet le pourcentage à 0 ;
   * - un client changé doit exister, être client, ni supprimé ni archivé ;
   * - le geste est tracé dans sa transaction, avec son auteur (`acteurId`,
   *   passé par le contrôleur depuis `req.user.id`) et les seuls champs
   *   changés, avant → après.
   */
  async update(
    id: number,
    input: Partial<CreateDevisInput>,
    req?: any,
    acteurId: number | null = req?.user?.id ?? null
  ): Promise<{ id: number }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // Check if quote exists and is still editable — sous verrou : une
      // confirmation simultanée attend la fin de la modification (lot 01-A).
      const { rows: existingRows } = await client.query(
        `SELECT id, numero_devis, statut, location_id, tiers_id, notes, conditions,
                remise_globale, remise_globale_pct, sous_total, total,
                to_char(date_validite, 'YYYY-MM-DD') AS date_validite,
                to_char(date_devis, 'DD/MM/YYYY') AS date_devis_fr
           FROM devis
          WHERE id = $1 AND deleted_at IS NULL
          FOR UPDATE`,
        [id]
      );

      if (existingRows.length === 0) {
        throw businessError(404, 'Devis introuvable.');
      }
      const existant = existingRows[0];
      // Lot 13-D1 : un vendeur ne modifie que les devis de ses boutiques.
      await exigerBoutiqueDeVente(req?.user?.id, existant.location_id, client);

      // Lot 01-A : un devis annulé ne se modifie pas plus qu'un refusé.
      if (ETAT_FIGE[existant.statut]) {
        throw businessError(
          409,
          `Le devis ${existant.numero_devis} est ${ETAT_FIGE[existant.statut]} : il ne se modifie plus.`,
          'DEVIS_NON_MODIFIABLE'
        );
      }
      // Un ancien devis remis en brouillon alors qu'il avait un bon (avant les
      // transitions) ne se modifie pas : ses lignes perdraient leur bon.
      const bon = await bonVivant(client, id);
      if (bon) {
        throw businessError(
          409,
          `Le devis ${existant.numero_devis} a le bon de livraison ${bon.numero_bl} : il ne se modifie plus.`,
          'DEVIS_AVEC_BL'
        );
      }

      const upd_tiers_id = input.tiers_id ?? input.client_id;
      const { lignes, notes, conditions, location_id, remise_globale, remise_globale_pct } = input;
      // L'écran renvoie le client à chaque enregistrement : seul un changement
      // de client est contrôlé (un client archivé depuis ne bloque pas la
      // correction de son devis).
      if (upd_tiers_id !== undefined && Number(upd_tiers_id) !== Number(existant.tiers_id)) {
        await exigerClientDuDevis(client, Number(upd_tiers_id));
      }
      // Vide : la validité ne change pas. Sinon, elle ne précède pas le devis.
      const date_validite = input.date_validite || undefined;
      if (date_validite !== undefined) {
        const { rows: [v] } = await client.query('SELECT $1::date < date_devis AS avant FROM devis WHERE id = $2', [
          date_validite,
          id,
        ]);
        if (v.avant) {
          throw businessError(
            400,
            `La validité ne peut pas précéder la date du devis (${existant.date_devis_fr}).`,
            'VALIDITE_AVANT_DEVIS'
          );
        }
      }

      const updates: string[] = [];
      const params: any[] = [];

      if (upd_tiers_id !== undefined) {
        params.push(upd_tiers_id);
        updates.push(`tiers_id = $${params.length}`);
      }
      if (date_validite !== undefined) {
        params.push(date_validite);
        updates.push(`date_validite = $${params.length}`);
      }
      if (notes !== undefined) {
        params.push(notes);
        updates.push(`notes = $${params.length}`);
      }
      if (conditions !== undefined) {
        params.push(conditions);
        updates.push(`conditions = $${params.length}`);
      }
      if (location_id !== undefined) {
        const effectiveLocationId = await this.resolveMagasinLocationId(client, location_id, req?.user?.id);
        params.push(effectiveLocationId);
        updates.push(`location_id = $${params.length}`);
      }
      if (updates.length > 0) {
        params.push(id);
        await client.query(
          `UPDATE devis SET ${updates.join(', ')} WHERE id = $${params.length}`,
          params
        );
      }

      // Lignes enregistrées, pour le journal (avant) et pour une remise seule.
      const { rows: lignesAvant } = await client.query(
        `SELECT dl.id, dl.produit_id, dl.description, dl.quantite, dl.prix_unitaire,
                COALESCE(dl.remise_pct, 0) AS remise_pct, COALESCE(dl.remise_montant, 0) AS remise_montant,
                COALESCE(dl.total_ligne, 0) AS total_ligne, p.reference, p.prix_vente AS prix_catalogue
           FROM document_lignes dl
           LEFT JOIN produits p ON p.id = dl.produit_id
          WHERE dl.document_type = 'devis' AND dl.document_id = $1
          ORDER BY dl.id`,
        [id]
      );

      const nouvellesLignes = lignes && lignes.length > 0 ? lignes : null;
      const remiseFournie = remise_globale !== undefined || remise_globale_pct !== undefined;
      let lignesApres = lignesAvant.map((l: any) => ligneTracee({ ...l, total: l.total_ligne }));

      if (nouvellesLignes || remiseFournie) {
        // Une remise envoyée décrit toute la remise sur le total (le pourcentage
        // l'emporte sur le montant) ; sans elle, celle du devis est gardée.
        const pct = remiseFournie ? Number(remise_globale_pct ?? 0) : Number(existant.remise_globale_pct ?? 0);
        const montant = remiseFournie ? Number(remise_globale ?? 0) : Number(existant.remise_globale ?? 0);
        const base: DevisLigneInput[] =
          nouvellesLignes ??
          lignesAvant.map((l: any) => ({
            produit_id: l.produit_id ?? undefined,
            description: l.description ?? undefined,
            quantite: Number(l.quantite),
            prix_unitaire: Number(l.prix_unitaire),
            remise_pct: Number(l.remise_pct),
            remise_montant: Number(l.remise_montant),
          }));
        // Refuse (422) une remise de ligne ou une remise sur le total plus
        // grande que ce qu'elle réduit, avant toute écriture des lignes.
        const { sousTotal, remiseGlobale, remiseGlobalePct, total, totalLignes } = calculateTotals(base, montant, pct);

        if (nouvellesLignes) {
          await client.query("DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = $1", [id]);
          await client.query(
            `INSERT INTO document_lignes (document_type, document_id, produit_id, description, quantite, prix_unitaire, remise_pct, remise_montant, total_ligne)
             SELECT 'devis', $1, unnest($2::int[]), unnest($3::text[]), unnest($4::int[]), unnest($5::numeric[]), unnest($6::numeric[]), unnest($7::numeric[]), unnest($8::numeric[])`,
            [
              id,
              nouvellesLignes.map((l) => l.produit_id || null),
              nouvellesLignes.map((l) => l.description || null),
              nouvellesLignes.map((l) => l.quantite),
              nouvellesLignes.map((l) => l.prix_unitaire),
              nouvellesLignes.map((l) => l.remise_pct || 0),
              nouvellesLignes.map((l) => l.remise_montant || 0),
              totalLignes,
            ]
          );
          const { rows: produits } = await client.query(
            'SELECT id, reference, prix_vente FROM produits WHERE id = ANY($1::int[])',
            [nouvellesLignes.map((l) => l.produit_id).filter((p): p is number => p != null)]
          );
          const catalogue = new Map(produits.map((p: any) => [Number(p.id), p]));
          lignesApres = nouvellesLignes.map((l, i) => {
            const p = l.produit_id != null ? catalogue.get(Number(l.produit_id)) : undefined;
            return ligneTracee({
              ...l,
              reference: p?.reference ?? null,
              prix_catalogue: p?.prix_vente ?? null,
              total: totalLignes[i],
            });
          });
        } else {
          // Remise seule : les lignes restent, leur total suit le calcul (au
          // franc, lot 03-B) pour que Σ lignes = sous-total.
          await client.query(
            `UPDATE document_lignes dl
                SET total_ligne = v.total
               FROM unnest($1::int[], $2::numeric[]) AS v(id, total)
              WHERE dl.id = v.id AND dl.total_ligne IS DISTINCT FROM v.total`,
            [lignesAvant.map((l: any) => Number(l.id)), totalLignes]
          );
          lignesApres = lignesAvant.map((l: any, i: number) => ligneTracee({ ...l, total: totalLignes[i] }));
        }

        await client.query(
          'UPDATE devis SET sous_total = $1, remise_globale = $2, remise_globale_pct = $3, tva = 0, total = $4, total_ht = $4, total_ttc = $4 WHERE id = $5',
          [sousTotal, remiseGlobale, remiseGlobalePct, total, id]
        );
      }

      // Lot 2 : la trace du geste, dans sa transaction (avant : jamais écrite,
      // l'auteur était lu dans `cree_par`, que le schéma de la requête retire).
      const { rows: [apres] } = await client.query(
        `SELECT tiers_id, notes, conditions, location_id, remise_globale, remise_globale_pct, sous_total, total,
                to_char(date_validite, 'YYYY-MM-DD') AS date_validite
           FROM devis WHERE id = $1`,
        [id]
      );
      const changes = champsChanges(
        { ...existant, lignes: lignesAvant.map((l: any) => ligneTracee({ ...l, total: l.total_ligne })) },
        { ...apres, lignes: lignesApres },
        CHAMPS_DEVIS_TRACES
      );
      if (changes) {
        await AuditService.trace(client, {
          userId: acteurId,
          action: 'update',
          table: 'devis',
          recordId: id,
          documentNumero: existant.numero_devis,
          montant: Number(apres.total),
          magasinId: await magasinDeLocation(client, apres.location_id),
          req,
          avant: changes.avant,
          apres: changes.apres,
        });
      }

      await client.query('COMMIT');

      logger.info({ devisId: id }, 'Quote updated successfully');
      return { id };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error updating quote');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update quote status — lot 01-A : table de transitions (`TRANSITIONS_DEVIS`).
   *
   * - « Brouillon » depuis « Confirmé » : refusé dès qu'un bon vivant existe
   *   (409 `DEVIS_AVEC_BL`) — avant, le devis se modifiait et son ancien bon
   *   restait à l'ancienne quantité.
   * - « Refusé » ou « Annulé » : refusés dès que la marchandise est partie
   *   (409 `DEVIS_BL_LIVRE`, `DEVIS_BL_FACTURE`) ; les bons à livrer sont annulés
   *   avec le devis.
   * - Expiré (calculé) : ni envoyé ni confirmé sans `prolonger_jusqu_au`
   *   (409 `DEVIS_EXPIRE`, avec les prix du catalogue qui ont changé).
   * - Confirmer ne contrôle plus le crédit : `avertissement` dit seulement
   *   qu'un bon serait refusé aujourd'hui (lu après COMMIT, sans verrou, une
   *   erreur de lecture ne fait jamais échouer la confirmation).
   */
  async updateStatut(
    id: number,
    statut: string,
    req?: any,
    options: { prolongerJusquAu?: string | null } = {}
  ): Promise<ResultatStatutDevis> {
    const cible = this.normalizeStatutInput(statut);
    if (cible === 'converti') {
      throw businessError(400, 'Le statut « Facturé » est posé tout seul, quand tout ce qui a été livré est facturé.');
    }
    if (!STATUTS_CHOISIS.includes(cible)) {
      throw businessError(400, 'Statut de devis inconnu.');
    }
    const prolonger = options.prolongerJusquAu || null;

    const client = await pool.connect();
    let devis: any;
    let avant: string;

    try {
      await client.query('BEGIN');

      const { rows: devisRows } = await client.query(
        `SELECT d.id, d.numero_devis, d.statut, d.location_id, d.tiers_id, d.total,
                to_char(d.date_validite, 'YYYY-MM-DD') AS date_validite,
                to_char(d.date_validite, 'DD/MM/YYYY') AS validite_fr,
                ${EXPIRE_COLONNE}
           FROM devis d
          WHERE d.id = $1 AND d.deleted_at IS NULL
          FOR UPDATE`,
        [id]
      );

      if (devisRows.length === 0) {
        throw businessError(404, 'Devis introuvable.');
      }

      devis = devisRows[0];
      avant = devis.statut;
      const numero: string = devis.numero_devis;
      // Lot 13-D1 : confirmer, refuser ou annuler un devis se fait dans sa boutique.
      await exigerBoutiqueDeVente(req?.user?.id, devis.location_id, client);

      const ouvert = avant === 'brouillon' || avant === 'envoye';
      // Redemander le statut actuel ne change rien (sauf pour prolonger un devis ouvert).
      if (cible === avant && !(prolonger && ouvert)) {
        await client.query('COMMIT');
        return { statut: avant };
      }

      if (cible !== avant && !(TRANSITIONS_DEVIS[avant] ?? []).includes(cible)) {
        throw businessError(409, messageTransitionInterdite(numero, avant, cible), 'TRANSITION_DEVIS_INTERDITE');
      }

      if (prolonger) {
        if (!ouvert || !['brouillon', 'envoye', 'accepte'].includes(cible)) {
          throw businessError(
            400,
            'Seul un devis encore ouvert (brouillon ou envoyé) se prolonge, pour être gardé, envoyé ou confirmé.',
            'PROLONGATION_IMPOSSIBLE'
          );
        }
        const { rows: [p] } = await client.query('SELECT $1::date < CURRENT_DATE AS passee', [prolonger]);
        if (p.passee) {
          throw businessError(400, 'La nouvelle validité doit être aujourd’hui ou plus tard.', 'PROLONGATION_INVALIDE');
        }
      }

      // Un devis expiré ne s'envoie ni ne se confirme aux prix d'alors : on le
      // prolonge, en voyant les prix du catalogue qui ont changé depuis.
      if (devis.expire && (cible === 'envoye' || cible === 'accepte') && !prolonger) {
        const prixChanges = await prixCatalogueChanges(client, id);
        const n = prixChanges.length;
        throw businessError(
          409,
          `Le devis ${numero} était valable jusqu’au ${devis.validite_fr} : prolongez-le pour le ${cible === 'accepte' ? 'confirmer' : 'envoyer'}.` +
            (n > 0 ? ` Le prix du catalogue a changé pour ${n} article${n > 1 ? 's' : ''}.` : ''),
          'DEVIS_EXPIRE',
          { date_validite: devis.date_validite, prix_changes: prixChanges }
        );
      }

      if (cible === 'brouillon' && avant === 'accepte') {
        const bon = await bonVivant(client, id);
        if (bon) {
          throw businessError(
            409,
            bonALivrer(bon.statut)
              ? `Le devis ${numero} a déjà un bon de livraison à livrer (${bon.numero_bl}) : annulez ce bon avant de remettre le devis en brouillon.`
              : `Le devis ${numero} a déjà été livré (${bon.numero_bl}) : il ne redevient plus un brouillon.`,
            'DEVIS_AVEC_BL'
          );
        }
      }

      // A delivered (or invoiced) BL took goods out of the stock: cancelling —
      // or refusing — the devis must not silently void it.
      if (cible === 'annule' || cible === 'refuse') {
        const geste = cible === 'annule' ? 'd’annuler ce devis' : 'de marquer ce devis comme refusé';
        const bon = await bonVivant(client, id);
        if (bon?.statut === 'facture') {
          throw businessError(
            409,
            `Impossible ${geste} : son bon de livraison ${bon.numero_bl} est déjà facturé${bon.numero_facture ? ` (${bon.numero_facture})` : ''}. Pour reprendre la marchandise, enregistrez un retour client.`,
            'DEVIS_BL_FACTURE'
          );
        }
        if (bon?.statut === 'livre') {
          throw businessError(
            409,
            `Impossible ${geste} : son bon de livraison ${bon.numero_bl} est déjà livré. Si la marchandise revient, annulez d’abord ce bon de livraison : ses articles seront remis en stock.`,
            'DEVIS_BL_LIVRE'
          );
        }
      }

      await client.query(
        `UPDATE devis
            SET statut = $1,
                date_validite = COALESCE($2::date, date_validite),
                updated_at = CURRENT_TIMESTAMP
          WHERE id = $3`,
        [cible, prolonger, id]
      );

      // Lot 02-A : confirmer un devis ne crée plus de bon de livraison (question
      // 21 du suivi) : on livre par « Livrer », autant de bons que de livraisons,
      // jamais plus que le devis. Le plafond de crédit est vérifié à chaque bon.

      // Only BLs that moved no stock follow the devis.
      if (cible === 'annule' || cible === 'refuse') {
        await client.query(
          `UPDATE bons_livraison
           SET statut = 'annule', updated_at = CURRENT_TIMESTAMP
           WHERE devis_id = $1
             AND deleted_at IS NULL
             AND statut IN ('brouillon', 'valide')`,
          [id]
        );
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const resultat: ResultatStatutDevis = { statut: cible };
    if (cible === 'accepte') {
      try {
        const refus = await creditService.evaluer(pool, Number(devis.tiers_id), Number(devis.total), {
          document: 'ce devis',
          verrouiller: false,
        });
        if (refus && refus.status === 422) {
          resultat.avertissement = `Un bon de livraison de ce devis serait refusé aujourd’hui. ${refus.message}`;
          if (refus.details) resultat.credit = refus.details;
        }
      } catch (err) {
        logger.warn({ err, devisId: id }, 'Avertissement de crédit du devis indisponible');
      }
    }

    // Audit log
    if (req?.user?.id) {
      await AuditService.noter({
        userId: req.user.id,
        action: 'update_statut',
        table: 'devis',
        recordId: id,
        documentNumero: devis.numero_devis,
        req,
        avant: { statut: avant },
        apres: { statut: cible, ...(prolonger ? { date_validite: prolonger } : {}) },
      });
    }

    logger.info({ devisId: id, statut: cible }, 'Quote statut updated');
    return resultat;
  }

  /**
   * Delete quote (soft delete) — lot 01-A : seulement un devis sans bon
   * vivant ni facture (avant : un devis livré se supprimait et son bon se
   * facturait encore). 404 si le devis n'existe pas ou est déjà supprimé.
   */
  async delete(id: number, req?: any): Promise<void> {
    const client = await pool.connect();
    let numero: string;

    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT d.id, d.numero_devis, d.statut,
                EXISTS (SELECT 1 FROM factures f
                         WHERE (f.id = d.facture_id OR f.devis_id = d.id)
                           AND f.deleted_at IS NULL AND f.statut <> 'annulee') AS facture
           FROM devis d
          WHERE d.id = $1 AND d.deleted_at IS NULL
          FOR UPDATE OF d`,
        [id]
      );
      if (rows.length === 0) {
        throw businessError(404, 'Devis introuvable.');
      }
      numero = rows[0].numero_devis;
      if (rows[0].statut === 'converti' || rows[0].facture) {
        throw businessError(409, `Le devis ${numero} est facturé : il ne se supprime pas.`, 'DEVIS_FACTURE');
      }
      const bon = await bonVivant(client, id);
      if (bon) {
        throw businessError(
          409,
          bonALivrer(bon.statut)
            ? `Le devis ${numero} a un bon de livraison à livrer (${bon.numero_bl}) : il ne se supprime pas. Annulez d’abord le devis.`
            : `Le devis ${numero} a été livré (${bon.numero_bl}) : il ne se supprime pas.`,
          'DEVIS_AVEC_BL'
        );
      }

      await client.query('UPDATE devis SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    // Audit log
    if (req?.user?.id) {
      await AuditService.noter({
        userId: req.user.id,
        action: 'delete',
        table: 'devis',
        recordId: id,
        documentNumero: numero,
        req,
      });
    }

    logger.info({ devisId: id }, 'Quote soft-deleted');
  }
}

export default new DevisService();
