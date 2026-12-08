import { businessError } from '../utils/errors';
import { formatMontantFcfa } from '../utils/money';
import { arrondiFranc, repartirRemise, roundMoney } from './PricingService';

/**
 * Lot 03-A : un bon de livraison livre des lignes de devis, au prix du devis,
 * remises comprises — et la facture recopie le bon.
 *
 * La vérité est le net de chaque ligne de devis : son total (remise de ligne
 * déduite) moins sa part de la remise sur le total, répartie comme sur une
 * facture (plus fort reste, `repartirRemise`). Σ nets = total du devis.
 *
 * Un bon qui livre q unités d'une ligne de devis de Q unités, après d unités
 * déjà sur d'autres bons non annulés, vaut `N(d + q) − N(d)` avec
 * `N(x) = arrondiFranc(net × x / Q)` : exact quel que soit le découpage
 * (3 + 3 + 4 = le devis au franc près), 0 pour une ligne livrée à 0, jamais
 * négatif. Le même calcul tourne à l'écran (`utils/salesPrice.ts`,
 * `montantLivre`).
 */

/** Ligne de devis telle qu'un bon de livraison la livre. */
export interface LigneDevisNette {
  id: number;
  produit_id: number | null;
  description: string | null;
  /** Quantité du devis (Q). */
  quantite: number;
  prix_unitaire: number;
  remise_pct: number;
  remise_montant: number;
  /** Total de la ligne, remise de ligne déduite. */
  total_ligne: number;
  /** Part de la remise sur le total portée par la ligne. */
  part_remise_globale: number;
  /** Ce que coûte la ligne entière au client : `total_ligne − part_remise_globale`. */
  net: number;
  /**
   * Unités déjà sur d'autres bons non annulés (d), lues dans `devis_livraison()`
   * (migration 131) : bons à livrer, livrés ou facturés, et lignes non rattachées
   * des anciens bons comptées par produit.
   */
  deja_livre: number;
}

/**
 * Lot 01-A : « Facturé » (`converti`) se pose tout seul quand chaque ligne du
 * devis est livrée et facturée (`devis_livraison()` sur les bons facturés) et
 * qu'aucun bon n'attend plus (à livrer, ou livré sans facture) ; le devis
 * revient à « Confirmé » quand ce n'est plus vrai — une facture annulée annule
 * ses bons, et « Livrer » doit réapparaître. Un devis « converti » par
 * l'ancienne conversion directe (`devis.facture_id`) n'est pas touché. À
 * appeler dans la transaction qui facture ou annule, après l'écriture.
 * Renvoie le nouveau statut, ou null si rien n'a changé.
 */
export async function synchroniserStatutDevis(
  db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  devisId: number
): Promise<'accepte' | 'converti' | null> {
  const { rows } = await db.query(
    `SELECT d.statut, d.facture_id,
            EXISTS (SELECT 1 FROM devis_livraison(d.id) x) AS a_des_lignes,
            NOT EXISTS (SELECT 1 FROM devis_livraison(d.id, NULL, ARRAY['facture']) x
                         WHERE x.livre < x.quantite) AS tout_facture,
            EXISTS (SELECT 1 FROM bons_livraison b
                     WHERE b.devis_id = d.id AND b.deleted_at IS NULL
                       AND b.statut IN ('brouillon', 'valide', 'livre')
                       AND b.facture_id IS NULL) AS bon_en_attente
       FROM devis d
      WHERE d.id = $1 AND d.deleted_at IS NULL`,
    [devisId]
  );
  const d = rows[0];
  if (!d) return null;
  const complet = d.a_des_lignes && d.tout_facture && !d.bon_en_attente;
  if (d.statut === 'accepte' && complet) {
    await db.query(
      `UPDATE devis SET statut = 'converti', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND statut = 'accepte'`,
      [devisId]
    );
    return 'converti';
  }
  if (d.statut === 'converti' && d.facture_id == null && !complet) {
    await db.query(
      `UPDATE devis SET statut = 'accepte', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND statut = 'converti'`,
      [devisId]
    );
    return 'accepte';
  }
  return null;
}

/** Ce qui peut encore partir sur un bon (négatif : devis déjà surlivré). */
export function resteALivrer(ligne: Pick<LigneDevisNette, 'quantite' | 'deja_livre'>): number {
  return ligne.quantite - ligne.deja_livre;
}

/** Ligne de bon demandée (écran ou API). */
export interface LigneBlDemandee {
  produit_id?: number | null;
  description?: string | null;
  quantite_commandee: number;
  quantite_livree?: number | null;
  prix_unitaire: number;
  /** Ligne du devis livrée ; à défaut, une ligne du même produit qui a encore un reste. */
  devis_ligne_id?: number | null;
  /**
   * Lot 02-A : article absent du devis, livré quand même (case « ajout hors
   * devis »). Sans elle, un article absent du devis est refusé ; elle ne vaut
   * jamais pour un article du devis (on ne livre pas plus que le devis).
   */
  hors_devis?: boolean | null;
}

/** Ligne de bon prête à écrire dans `document_lignes`. */
export interface LigneBlCalculee {
  produit_id: number | null;
  description: string | null;
  quantite: number;
  quantite_livree: number;
  prix_unitaire: number;
  remise_pct: number;
  remise_montant: number;
  total_ligne: number;
  parent_ligne_id: number | null;
}

/**
 * Montant d'une livraison de `quantite` unités d'une ligne de devis dont le
 * net vaut `net` pour `quantiteDevis` unités, après `dejaLivre` unités.
 */
export function montantLivre(net: number, quantiteDevis: number, dejaLivre: number, quantite: number): number {
  if (!(quantite > 0) || !(quantiteDevis > 0)) return 0;
  const cumul = (x: number) => arrondiFranc((net * x) / quantiteDevis);
  const deja = Math.max(0, dejaLivre || 0);
  return cumul(deja + quantite) - cumul(deja);
}

/**
 * Lignes nettes d'un devis, avec ce qui est déjà sur ses bons (hors bons
 * annulés ou supprimés, hors `exclureBlId` — le bon qu'on modifie), selon
 * `devis_livraison()` (migration 131, seule définition du « livré cumulé »).
 * L'appelant tient le devis verrouillé (`FOR UPDATE`) : deux bons simultanés
 * ne lisent pas le même « déjà livré », le second voit le premier.
 */
export async function lignesNettesDuDevis(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  devisId: number,
  options: { exclureBlId?: number | null } = {}
): Promise<LigneDevisNette[]> {
  const { rows: devisRows } = await client.query('SELECT remise_globale FROM devis WHERE id = $1', [devisId]);
  const { rows } = await client.query(
    `SELECT dl.id, dl.produit_id, dl.description, dl.quantite, dl.prix_unitaire,
            COALESCE(dl.remise_pct, 0) AS remise_pct,
            COALESCE(dl.remise_montant, 0) AS remise_montant,
            COALESCE(dl.total_ligne, 0) AS total_ligne,
            COALESCE(liv.livre, 0) AS deja_livre
       FROM document_lignes dl
       LEFT JOIN devis_livraison($1::int, $2::int) liv ON liv.devis_ligne_id = dl.id
      WHERE dl.document_type = 'devis' AND dl.document_id = $1
      ORDER BY dl.id`,
    [devisId, options.exclureBlId ?? null]
  );
  const totaux = rows.map((r) => Number(r.total_ligne));
  const parts = repartirRemise(Number(devisRows[0]?.remise_globale ?? 0), totaux);
  return rows.map((r, index) => ({
    id: Number(r.id),
    produit_id: r.produit_id == null ? null : Number(r.produit_id),
    description: r.description ?? null,
    quantite: Number(r.quantite),
    prix_unitaire: Number(r.prix_unitaire),
    remise_pct: Number(r.remise_pct),
    remise_montant: Number(r.remise_montant),
    total_ligne: totaux[index],
    part_remise_globale: parts[index],
    net: roundMoney(totaux[index] - parts[index]),
    deja_livre: Number(r.deja_livre),
  }));
}

/** Même article : même produit, ou même libellé pour une ligne sans produit. */
function memeArticle(source: LigneDevisNette, demandee: LigneBlDemandee): boolean {
  if (demandee.produit_id != null) return source.produit_id === Number(demandee.produit_id);
  const libelle = (demandee.description ?? '').trim().toLowerCase();
  return source.produit_id == null && libelle !== '' && (source.description ?? '').trim().toLowerCase() === libelle;
}

/**
 * Calcule les lignes d'un bon depuis son devis. Une ligne demandée est rattachée
 * à sa ligne de devis (`devis_ligne_id`, sinon une ligne du même article qui a
 * encore un reste) : prix du devis exigé, remises reprises, montant
 * `montantLivre`. Un bon dont toutes les quantités livrées sont à 0 est refusé.
 *
 * Lot 02-A, on ne livre jamais plus que le devis (409) : livré > commandé
 * (`LIVRE_SUPERIEUR_COMMANDE`), commandé > quantité du devis
 * (`COMMANDE_SUPERIEURE_DEVIS`), livré > reste de la ligne (`RESTE_DEPASSE`).
 * Un article absent du devis est refusé (422 `PRODUIT_HORS_DEVIS`) sauf
 * `hors_devis` : il part alors au prix saisi, sans remise.
 */
export function lignesDuBon(demandees: LigneBlDemandee[], devis: LigneDevisNette[]): LigneBlCalculee[] {
  const parId = new Map(devis.map((l) => [l.id, l]));
  const prises = new Set<number>();
  const sources: Array<LigneDevisNette | null> = demandees.map(() => null);

  // 1. Rattachements explicites d'abord : l'ordre des lignes ne change rien.
  demandees.forEach((d, index) => {
    if (d.devis_ligne_id == null) return;
    const source = parId.get(Number(d.devis_ligne_id));
    if (!source || (d.produit_id != null && source.produit_id != null && Number(d.produit_id) !== source.produit_id)) {
      throw businessError(422, `Ligne ${index + 1} : cette ligne n’appartient pas au devis.`, 'LIGNE_HORS_DEVIS');
    }
    if (prises.has(source.id)) {
      throw businessError(422, `Ligne ${index + 1} : cette ligne du devis est déjà sur le bon.`, 'LIGNE_EN_DOUBLE');
    }
    prises.add(source.id);
    sources[index] = source;
  });
  // 2. Puis par article, pour les appels d'API sans `devis_ligne_id` : une
  // ligne du devis qui a encore un reste d'abord.
  demandees.forEach((d, index) => {
    if (d.devis_ligne_id != null) return;
    const candidates = devis.filter((l) => !prises.has(l.id) && memeArticle(l, d));
    if (candidates.length === 0) {
      if (devis.some((l) => memeArticle(l, d))) {
        throw businessError(422, `Ligne ${index + 1} : cet article du devis est déjà sur le bon.`, 'LIGNE_EN_DOUBLE');
      }
      if (!d.hors_devis) {
        throw businessError(
          422,
          `Ligne ${index + 1} : cet article n’est pas sur le devis. Cochez « Ajout hors devis » pour le livrer quand même.`,
          'PRODUIT_HORS_DEVIS',
          { ligne: index + 1 }
        );
      }
      return;
    }
    const source = candidates.find((l) => resteALivrer(l) > 0) ?? candidates[0];
    prises.add(source.id);
    sources[index] = source;
  });

  const lignes = demandees.map((d, index): LigneBlCalculee => {
    const commandee = Number(d.quantite_commandee);
    const livree = Number(d.quantite_livree ?? d.quantite_commandee);
    const prix = Number(d.prix_unitaire);
    if (livree > commandee) {
      throw businessError(
        409,
        `Ligne ${index + 1} : ${livree} livrés pour ${commandee} commandés. On ne livre pas plus que la commande.`,
        'LIVRE_SUPERIEUR_COMMANDE',
        { ligne: index + 1, livree, commandee }
      );
    }
    const source = sources[index];
    if (!source) {
      return {
        produit_id: d.produit_id == null ? null : Number(d.produit_id),
        description: d.description || null,
        quantite: Number(d.quantite_commandee),
        quantite_livree: livree,
        prix_unitaire: prix,
        remise_pct: 0,
        remise_montant: 0,
        total_ligne: livree > 0 ? arrondiFranc(livree * prix) : 0,
        parent_ligne_id: null,
      };
    }
    if (roundMoney(prix) !== roundMoney(source.prix_unitaire)) {
      throw businessError(
        422,
        `Ligne ${index + 1} : le prix (${formatMontantFcfa(prix)}) diffère de celui du devis (${formatMontantFcfa(source.prix_unitaire)}). Un bon de livraison reprend le prix du devis.`,
        'PRIX_HORS_DEVIS'
      );
    }
    if (commandee > source.quantite) {
      throw businessError(
        409,
        `Ligne ${index + 1} : ${commandee} commandés pour ${source.quantite} sur le devis. Un bon ne commande pas plus que le devis.`,
        'COMMANDE_SUPERIEURE_DEVIS',
        { ligne: index + 1, commandee, quantite_devis: source.quantite }
      );
    }
    const reste = Math.max(0, resteALivrer(source));
    if (livree > reste) {
      throw businessError(
        409,
        reste > 0
          ? `Ligne ${index + 1} : le devis n’en laisse que ${reste} à livrer (${source.deja_livre} sur ${source.quantite} déjà sur d’autres bons).`
          : `Ligne ${index + 1} : tout est déjà sur d’autres bons (${source.deja_livre} sur ${source.quantite}). Rien de plus à livrer.`,
        'RESTE_DEPASSE',
        { ligne: index + 1, livree, reste, deja_livre: source.deja_livre, quantite_devis: source.quantite }
      );
    }
    const total = montantLivre(source.net, source.quantite, source.deja_livre, livree);
    // Remise affichée : ce que la ligne perd après son pourcentage (remise de
    // ligne en montant et part de la remise sur le total, au prorata).
    const apresPct = livree > 0 ? arrondiFranc(livree * prix * (1 - source.remise_pct / 100)) : 0;
    return {
      produit_id: source.produit_id ?? (d.produit_id == null ? null : Number(d.produit_id)),
      description: d.description || source.description || null,
      quantite: commandee,
      quantite_livree: livree,
      prix_unitaire: source.prix_unitaire,
      remise_pct: source.remise_pct,
      remise_montant: Math.max(0, apresPct - total),
      total_ligne: total,
      parent_ligne_id: source.id,
    };
  });

  if (!lignes.some((l) => l.quantite_livree > 0)) {
    throw businessError(
      422,
      'Rien à livrer : toutes les quantités livrées sont à 0. Indiquez au moins une quantité livrée.',
      'BL_VIDE'
    );
  }
  return lignes;
}

/** Écrit les lignes d'un bon (après suppression des anciennes, pour une modification). */
export async function insererLignesDuBon(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  blId: number,
  lignes: LigneBlCalculee[]
): Promise<void> {
  await client.query(
    `INSERT INTO document_lignes
       (document_type, document_id, produit_id, description, quantite, quantite_livree,
        prix_unitaire, remise_pct, remise_montant, total_ligne, parent_ligne_id)
     SELECT 'bl', $1, unnest($2::int[]), unnest($3::text[]), unnest($4::int[]), unnest($5::int[]),
            unnest($6::numeric[]), unnest($7::numeric[]), unnest($8::numeric[]), unnest($9::numeric[]), unnest($10::int[])`,
    [
      blId,
      lignes.map((l) => l.produit_id),
      lignes.map((l) => l.description),
      lignes.map((l) => l.quantite),
      lignes.map((l) => l.quantite_livree),
      lignes.map((l) => l.prix_unitaire),
      lignes.map((l) => l.remise_pct),
      lignes.map((l) => l.remise_montant),
      lignes.map((l) => l.total_ligne),
      lignes.map((l) => l.parent_ligne_id),
    ]
  );
}

/** Total d'un bon : la somme de ses lignes (la remise sur le total y est déjà). */
export function totalDuBon(lignes: LigneBlCalculee[]): number {
  return lignes.reduce((somme, l) => somme + l.total_ligne, 0);
}
