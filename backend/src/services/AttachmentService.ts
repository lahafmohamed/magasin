import pool from '../db/connection';
import { AuditService } from './AuditService';
import { logger } from '../utils/logger';

// Records that may carry attachments. Guards against arbitrary entity_type.
export const ATTACHMENT_ENTITY_TYPES = [
  'facture', 'facture_fournisseur', 'commande', 'reception', 'tiers', 'employe', 'devis', 'avoir', 'depense',
] as const;
export type AttachmentEntityType = typeof ATTACHMENT_ENTITY_TYPES[number];

// Lot 24-A1 : qui lit et joint un fichier, par type de pièce — les rôles qui
// ouvrent la pièce à l'écran (groupes de `frontend/src/config/routeAccess.ts`).
// Le dépôt (quantités seulement, E2) ne touche qu'aux réceptions : les fichiers
// d'une commande restent au gérant (souvent un devis fournisseur, avec ses prix
// — le PDF de la commande lui est déjà refusé). Le lecteur n'a aucun type.
const MANAGERS = ['admin', 'manager'];
const SALES = ['admin', 'manager', 'magasin_staff', 'caissier'];
const SALES_DOCUMENTS = ['admin', 'manager', 'magasin_staff'];
const CASH = ['admin', 'manager', 'caissier', 'magasin_staff'];
const STOCK_OPERATIONS = ['admin', 'manager', 'depot_staff'];

const ROLES_PAR_PIECE: Record<AttachmentEntityType, readonly string[]> = {
  facture: SALES,
  devis: SALES_DOCUMENTS,
  depense: CASH,
  reception: STOCK_OPERATIONS,
  commande: MANAGERS,
  facture_fournisseur: MANAGERS,
  avoir: MANAGERS,
  tiers: MANAGERS,
  employe: MANAGERS,
};

/**
 * Roles allowed to read/write attachments for an entity type. A type outside
 * the list is the managers' (the upload then refuses it with a 400). Never
 * `'*'` since lot 24-A1 — the union stays for the controller's check.
 */
export function attachmentRolesFor(entityType: string): string[] | '*' {
  const connu = (ATTACHMENT_ENTITY_TYPES as readonly string[]).includes(entityType);
  return [...(connu ? ROLES_PAR_PIECE[entityType as AttachmentEntityType] : MANAGERS)];
}

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_MIME = new Set([
  'application/pdf',
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // xlsx
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // docx
  'application/msword', 'application/vnd.ms-excel',
  'text/plain', 'text/csv',
]);

export interface CreateAttachmentInput {
  entity_type: string;
  entity_id: number;
  filename: string;
  mime_type: string;
  contenu_base64: string; // raw base64 or data: URL
  cree_par?: number;
  req?: any;
}

/** Numéro imprimé de la pièce qui porte un fichier joint (lot 26-A2). */
const NUMERO_DE_PIECE: Record<AttachmentEntityType, { table: string; colonne: string }> = {
  facture: { table: 'factures', colonne: 'numero_facture' },
  facture_fournisseur: { table: 'factures_fournisseur', colonne: 'numero_facture_interne' },
  commande: { table: 'commandes_fournisseur', colonne: 'numero_commande' },
  reception: { table: 'receptions', colonne: 'numero_reception' },
  tiers: { table: 'tiers', colonne: 'code' },
  employe: { table: 'employes', colonne: 'matricule' },
  devis: { table: 'devis', colonne: 'numero_devis' },
  avoir: { table: 'factures_avoir', colonne: 'numero_avoir' },
  depense: { table: 'depenses', colonne: 'numero_depense' },
};

async function numeroDePiece(
  client: { query: (t: string, p?: unknown[]) => Promise<{ rows: any[] }> },
  entityType: string,
  entityId: number
): Promise<string | null> {
  const cible = NUMERO_DE_PIECE[entityType as AttachmentEntityType];
  if (!cible) return null;
  // Table et colonne viennent de la liste ci-dessus, jamais de la requête.
  const { rows } = await client.query(`SELECT ${cible.colonne} AS numero FROM ${cible.table} WHERE id = $1`, [entityId]);
  return rows[0]?.numero ?? null;
}

export class AttachmentService {
  /** List attachment metadata (no contenu) for an entity. */
  async list(entityType: string, entityId: number): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT a.id, a.entity_type, a.entity_id, a.filename, a.mime_type, a.taille, a.cree_par, a.created_at,
              u.nom_complet AS cree_par_nom
       FROM attachments a
       LEFT JOIN utilisateurs u ON u.id = a.cree_par
       WHERE a.entity_type = $1 AND a.entity_id = $2
       ORDER BY a.created_at DESC`,
      [entityType, entityId]
    );
    return rows;
  }

  /** Fetch one attachment including its bytes (for download). */
  async getWithContent(id: number): Promise<{ entity_type: string; filename: string; mime_type: string; contenu: Buffer } | null> {
    const { rows } = await pool.query(
      'SELECT entity_type, filename, mime_type, contenu FROM attachments WHERE id = $1',
      [id]
    );
    return rows[0] || null;
  }

  async create(input: CreateAttachmentInput): Promise<any> {
    const { entity_type, entity_id, filename, mime_type, contenu_base64, cree_par, req } = input;

    if (!ATTACHMENT_ENTITY_TYPES.includes(entity_type as AttachmentEntityType)) {
      const err: any = new Error(`Type d'entité non supporté: ${entity_type}`); err.statusCode = 400; throw err;
    }
    if (!ALLOWED_MIME.has(mime_type)) {
      const err: any = new Error(`Type de fichier non autorisé: ${mime_type}`); err.statusCode = 400; throw err;
    }

    // Accept raw base64 or a data: URL; strip the prefix if present.
    const base64 = contenu_base64.includes(',') ? contenu_base64.split(',').pop()! : contenu_base64;
    let buffer: Buffer;
    try {
      buffer = Buffer.from(base64, 'base64');
    } catch {
      const err: any = new Error('Contenu base64 invalide'); err.statusCode = 400; throw err;
    }
    if (buffer.length === 0) { const err: any = new Error('Fichier vide'); err.statusCode = 400; throw err; }
    if (buffer.length > MAX_BYTES) {
      const err: any = new Error(`Fichier trop volumineux (max ${MAX_BYTES / 1024 / 1024} Mo)`); err.statusCode = 400; throw err;
    }

    const { rows } = await pool.query(
      `INSERT INTO attachments (entity_type, entity_id, filename, mime_type, taille, contenu, cree_par)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, entity_type, entity_id, filename, mime_type, taille, cree_par, created_at`,
      [entity_type, entity_id, filename.slice(0, 255), mime_type, buffer.length, buffer, cree_par || null]
    );

    await AuditService.noter({
      userId: cree_par || req?.user?.id, action: 'create', table: 'attachments',
      recordId: rows[0].id, req, apres: { entity_type, entity_id, filename, taille: buffer.length },
    });
    logger.info({ id: rows[0].id, entity_type, entity_id }, 'Attachment created');
    return rows[0];
  }

  /**
   * Lot 26-A2 (D5) : la suppression et sa trace dans une transaction — nom du
   * fichier, type, taille, auteur et pièce à laquelle il était joint (numéro
   * imprimé) ; jamais le contenu. Le fichier est effacé pour de bon : la trace
   * est tout ce qui en reste.
   */
  async delete(id: number, userId?: number, req?: any): Promise<boolean> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [a] } = await client.query(
        `DELETE FROM attachments WHERE id = $1
         RETURNING entity_type, entity_id, filename, mime_type, taille, cree_par, created_at`,
        [id]
      );
      if (!a) { const err: any = new Error('Pièce jointe introuvable'); err.statusCode = 404; throw err; }
      const numero = await numeroDePiece(client, a.entity_type, Number(a.entity_id));
      await AuditService.trace(client, {
        userId: userId ?? null,
        action: 'delete',
        table: 'attachments',
        recordId: id,
        documentNumero: numero,
        avant: {
          piece: a.entity_type,
          piece_id: Number(a.entity_id),
          fichier: a.filename,
          type: a.mime_type,
          taille: Number(a.taille),
          ajoute_par: a.cree_par,
          ajoute_le: a.created_at,
        },
        req,
      });
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

export const attachmentService = new AttachmentService();
