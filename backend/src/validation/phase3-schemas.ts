import { z } from 'zod';

// Reception schemas
export const receptionLigneSchema = z.object({
  produit_id: z.coerce.number().int().positive('Produit requis'),
  quantite_commandee: z.coerce.number().int().positive('Quantité commandée requise'),
  quantite_recue: z.coerce.number().int().nonnegative('Quantité reçue requise'),
  // Optional: omitted, the order's unit price is used (always, for a role
  // that does not see prices — E2).
  cout_unitaire: z.coerce.number().nonnegative('Le coût unitaire ne peut pas être négatif.').optional(),
  notes: z.string().max(500).optional().or(z.literal('')),
});

export const createReceptionSchema = z.object({
  commande_id: z.coerce.number().int().positive('Commande requise'),
  location_id: z.coerce.number().int().positive('Location requise').optional(),
  notes: z.string().max(2000).optional().or(z.literal('')),
  lignes: z.array(receptionLigneSchema).min(1, 'Au moins une ligne requise'),
  // Lot 17-A : clé de la saisie (créée à l'ouverture du formulaire) et
  // dernière réception connue de l'écran (null : aucune).
  cle_saisie: z
    .string({ error: 'Clé de saisie invalide.' })
    .trim()
    .min(8, 'Clé de saisie trop courte : 8 caractères au moins.')
    .max(80, 'Clé de saisie trop longue : 80 caractères au plus.')
    .optional(),
  derniere_reception_id: z
    .number({ error: 'Dernière réception connue : un numéro de réception, ou null.' })
    .int('Dernière réception connue : un numéro de réception, ou null.')
    .positive('Dernière réception connue : un numéro de réception, ou null.')
    .nullable()
    .optional(),
});

// Returns schemas
// Lot 05-A/2 : une ligne de retour désigne la ligne de facture rendue
// (`document_ligne_id`) ; sans elle, le produit, dont les lignes se rendent
// alors dans leur ordre.
export const returnLigneSchema = z
  .object({
    facture_id: z.coerce.number().int().positive('Facture requise'),
    produit_id: z.coerce.number().int().positive('Produit requis').optional(),
    document_ligne_id: z.coerce.number().int().positive('Ligne de facture invalide').optional(),
    quantite: z.coerce.number().int().positive('Quantité requise'),
    raison: z.string().min(1, 'Raison requise').max(500),
    // Lot 05-C/2 : l'état de l'article rendu (défaut : en bon état).
    etat: z
      .enum(['revendable', 'defectueux'], { error: 'État de l’article : « Bon état » ou « Défectueux ».' })
      .optional(),
  })
  .refine((l) => l.produit_id != null || l.document_ligne_id != null, {
    message: 'Produit requis',
    path: ['produit_id'],
  });

export const createReturnSchema = z.object({
  client_id: z.coerce.number().int().positive('Client requis'),
  lignes: z.array(returnLigneSchema).min(1, 'Au moins une ligne requise'),
  notes: z.string().max(2000).optional().or(z.literal('')),
  // Lot 05-C/1 : la boutique où le client rapporte l'article.
  location_id: z.coerce
    .number({ error: 'Boutique invalide' })
    .int('Boutique invalide')
    .positive('Boutique invalide')
    .optional(),
});
