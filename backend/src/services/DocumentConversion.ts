import { arrondiFranc, assertPositiveSalePrices, computeLineTotals } from './PricingService';
import { businessError } from '../utils/errors';
import { generateDocumentNumber } from './NumberingService';
import {
  calculateDueDate,
  formatDateForPg,
  fetchClientPaymentTerm,
  ensureRequiredAccountsForInvoice,
} from '../utils/dueDate';

/**
 * Conversion BL → facture dans la transaction de l'appelant.
 *
 * Chemin unique pour les deux conversions (devis→facture et BL→facture) :
 * on facture ce qui a été livré (livraison partielle possible), avec échéance
 * dérivée du délai de paiement du tiers, auteur, coût d'achat et description
 * reportés sur chaque ligne. Le total de la facture est la somme des lignes
 * converties — pas une copie du total du BL.
 *
 * Les fonctions SQL legacy (convert_bl_to_facture / convert_devis_to_facture)
 * ont été retirées par la migration 113 : schéma périmé (factures.client_id),
 * 'net_30' hardcodé, numérotation par MAX(numero) sujette aux races.
 *
 * Lot 03-A : la facture recopie le bon. Une ligne rattachée à sa ligne de
 * devis (`parent_ligne_id`) garde le montant calculé à la création du bon —
 * remises et part de la remise sur le total comprises — : le total du bon est
 * celui de la facture. Une ligne livrée à 0 n'est pas facturée ; un bon sans
 * rien de livré est refusé. Une ligne non rattachée (bon d'avant 03-A, ligne
 * hors devis) est recalculée comme avant : aucun ancien bon ne change de
 * montant en silence (`scripts/verifier-base.mjs` liste ceux qui ne tombent
 * pas juste).
 *
 * Lot 15-B : chaque ligne de facture reprend le coût figé par le bon à sa
 * livraison, pas le coût du jour de la facture.
 *
 * L'appelant valide l'état du document en amont et gère le relevé client /
 * les allocations en aval (comme FactureService.create).
 */
export async function convertBlToFactureInTx(
  client: any,
  blId: number,
  userId: number
): Promise<{ facture_id: number; numero_facture: string }> {
  const { rows: blRows } = await client.query(
    `SELECT id, numero_bl, statut, tiers_id, devis_id, sous_total, tva, total, notes, location_id, facture_id
     FROM bons_livraison
     WHERE id = $1
     FOR UPDATE`,
    [blId]
  );

  if (blRows.length === 0) {
    throw new Error('Bon de livraison non trouvé');
  }

  const bl = blRows[0];
  if (bl.statut === 'annule') {
    throw businessError(409, `Le bon de livraison ${bl.numero_bl} est annulé : il ne se facture plus.`, 'BL_ANNULE');
  }
  if (bl.facture_id) {
    const { rows: existingRows } = await client.query(
      'SELECT numero_facture FROM factures WHERE id = $1',
      [bl.facture_id]
    );
    return {
      facture_id: bl.facture_id,
      numero_facture: existingRows[0]?.numero_facture || '',
    };
  }

  const numeroFacture = await generateDocumentNumber('facture', client);
  const delaiPaiement = await fetchClientPaymentTerm(client, bl.tiers_id);
  const dateEcheance = formatDateForPg(calculateDueDate(delaiPaiement));
  await ensureRequiredAccountsForInvoice(client);

  // Lot 15-B : le coût est celui que le bon a figé à sa livraison ; un ancien
  // bon livré sans coût (avant 15-B, listé par `scripts/verifier-base.mjs`)
  // prend le coût du jour : le coût moyen de son site, sinon le prix d'achat
  // de la fiche (même repli que la vente directe, lot 10-B).
  const { rows: lignesRows } = await client.query(
    `SELECT dl.id, dl.produit_id, dl.description, dl.quantite, dl.quantite_livree,
            dl.prix_unitaire, dl.remise_pct, dl.remise_montant, dl.total_ligne, dl.parent_ligne_id,
            COALESCE(NULLIF(dl.prix_achat_unitaire, 0), NULLIF(spl.cmp, 0), p.prix_achat, 0) AS prix_achat_unitaire
     FROM document_lignes dl
     LEFT JOIN produits p ON p.id = dl.produit_id
     LEFT JOIN stock_par_location spl ON spl.produit_id = dl.produit_id AND spl.location_id = $2
     WHERE dl.document_type = 'bl' AND dl.document_id = $1
     ORDER BY dl.id`,
    [blId, bl.location_id ?? null]
  );
  assertPositiveSalePrices(lignesRows);

  // Lot 03-A : seules les quantités livrées se facturent (`??` : un 0 reste 0).
  const delivered = lignesRows
    .map((l: any) => ({ ...l, quantite: Number(l.quantite_livree ?? l.quantite ?? 0) }))
    .filter((l: any) => l.quantite > 0);
  if (delivered.length === 0) {
    throw businessError(422, `Rien à facturer : aucune quantité n’a été livrée sur le bon ${bl.numero_bl}.`, 'BL_VIDE');
  }
  // Lot 03-B : la facture se compte en francs entiers, ligne par ligne (un bon
  // ancien à prix en centimes donne une facture au franc, jamais une facture
  // refusée par le contrôle des centimes de la migration 130).
  const { totalLignes: recalcules } = computeLineTotals(
    delivered.map((l: any) => ({
      quantite: l.quantite,
      prix_unitaire: Number(l.prix_unitaire),
      remise_pct: Number(l.remise_pct || 0),
      remise_montant: Number(l.remise_montant || 0),
    })),
    { arrondi: 'franc' }
  );
  const totalLignes = delivered.map((l: any, index: number) =>
    l.parent_ligne_id != null ? arrondiFranc(Number(l.total_ligne ?? 0)) : recalcules[index]
  );
  const sousTotal = totalLignes.reduce((somme: number, t: number) => somme + t, 0);

  const { rows: factureRows } = await client.query(
    `INSERT INTO factures (
      numero_facture,
      tiers_id,
      bl_id,
      devis_id,
      date_facture,
      sous_total,
      tva,
      total,
      montant_paye,
      remaining_due,
      statut,
      notes,
      location_id,
      date_echeance,
      delai_paiement,
      cree_par
    ) VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
    RETURNING id`,
    [
      numeroFacture,
      bl.tiers_id,
      blId,
      bl.devis_id || null,
      sousTotal,
      bl.tva,
      sousTotal,
      0,
      sousTotal,
      'en_attente',
      bl.notes || null,
      bl.location_id || null,
      dateEcheance,
      delaiPaiement,
      userId || null,
    ]
  );

  const factureId = factureRows[0].id;

  // Les lignes de la facture en une requête, dans l'ordre des lignes du bon.
  await client.query(
    `INSERT INTO document_lignes (
      document_type,
      document_id,
      produit_id,
      description,
      quantite,
      prix_unitaire,
      remise_pct,
      remise_montant,
      total_ligne,
      parent_ligne_id,
      prix_achat_unitaire
    )
    SELECT 'facture', $1, v.produit_id, v.description, v.quantite, v.prix_unitaire,
           v.remise_pct, v.remise_montant, v.total_ligne, v.parent_ligne_id, v.prix_achat_unitaire
      FROM unnest($2::int[], $3::text[], $4::int[], $5::numeric[], $6::numeric[], $7::numeric[],
                  $8::numeric[], $9::int[], $10::numeric[])
           WITH ORDINALITY AS v(produit_id, description, quantite, prix_unitaire, remise_pct, remise_montant,
                                total_ligne, parent_ligne_id, prix_achat_unitaire, rang)
     ORDER BY v.rang`,
    [
      factureId,
      delivered.map((l: any) => l.produit_id ?? null),
      delivered.map((l: any) => l.description || null),
      delivered.map((l: any) => l.quantite),
      delivered.map((l: any) => l.prix_unitaire),
      // Lot 03-B : la remise du bon suit sur la facture (prix, remise, net).
      delivered.map((l: any) => Number(l.remise_pct || 0)),
      delivered.map((l: any) => Number(l.remise_montant || 0)),
      totalLignes,
      delivered.map((l: any) => l.id),
      delivered.map((l: any) => l.prix_achat_unitaire),
    ]
  );

  await client.query(
    "UPDATE bons_livraison SET statut = 'facture', facture_id = $1 WHERE id = $2",
    [factureId, blId]
  );

  return { facture_id: factureId, numero_facture: numeroFacture };
}
