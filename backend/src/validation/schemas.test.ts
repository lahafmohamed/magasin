import { describe, it, expect } from 'vitest';
import {
  createFactureSchema,
  factureLigneSchema,
  updateFactureStatutSchema,
  createProduitSchema,
  updateProduitSchema,
  createPaiementSchema,
  adjustStockSchema,
  stockMovementSchema,
} from '../validation/schemas';

// ============================================
// Facture Validation Tests
// ============================================

describe('Zod Validation Schemas', () => {
  describe('factureLigneSchema', () => {
    it('should validate valid line item', () => {
      const result = factureLigneSchema.safeParse({
        produit_id: 1,
        quantite: 5,
        prix_unitaire: 5000,
      });
      expect(result.success).toBe(true);
    });

    it('should reject missing produit_id', () => {
      const result = factureLigneSchema.safeParse({
        quantite: 5,
        prix_unitaire: 5000,
      });
      expect(result.success).toBe(false);
    });

    it('should reject negative quantity', () => {
      const result = factureLigneSchema.safeParse({
        produit_id: 1,
        quantite: -5,
        prix_unitaire: 5000,
      });
      expect(result.success).toBe(false);
    });

    it('should reject zero quantity', () => {
      const result = factureLigneSchema.safeParse({
        produit_id: 1,
        quantite: 0,
        prix_unitaire: 5000,
      });
      expect(result.success).toBe(false);
    });

    it('should reject negative price', () => {
      const result = factureLigneSchema.safeParse({
        produit_id: 1,
        quantite: 5,
        prix_unitaire: -1000,
      });
      expect(result.success).toBe(false);
    });

    it('should reject zero price', () => {
      const result = factureLigneSchema.safeParse({
        produit_id: 1,
        quantite: 1,
        prix_unitaire: 0,
      });
      expect(result.success).toBe(false);
    });

    it('should coerce string numbers to integers', () => {
      const result = factureLigneSchema.safeParse({
        produit_id: '1',
        quantite: '5',
        prix_unitaire: '5000',
      });
      expect(result.success).toBe(true);
    });
  });

  describe('createFactureSchema', () => {
    it('should validate valid invoice', () => {
      const result = createFactureSchema.safeParse({
        client_id: 1,
        lignes: [
          { produit_id: 1, quantite: 2, prix_unitaire: 5000 },
          { produit_id: 2, quantite: 1, prix_unitaire: 10000 },
        ],
        notes: 'Test notes',
      });
      expect(result.success).toBe(true);
    });

    it('should reject missing client_id', () => {
      const result = createFactureSchema.safeParse({
        lignes: [{ produit_id: 1, quantite: 1, prix_unitaire: 5000 }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject empty lines array', () => {
      const result = createFactureSchema.safeParse({
        client_id: 1,
        lignes: [],
      });
      expect(result.success).toBe(false);
    });

    it('should reject negative client_id', () => {
      const result = createFactureSchema.safeParse({
        client_id: -1,
        lignes: [{ produit_id: 1, quantite: 1, prix_unitaire: 5000 }],
      });
      expect(result.success).toBe(false);
    });

    it('should accept invoice without notes', () => {
      const result = createFactureSchema.safeParse({
        client_id: 1,
        lignes: [{ produit_id: 1, quantite: 1, prix_unitaire: 5000 }],
      });
      expect(result.success).toBe(true);
    });
  });

  describe('updateFactureStatutSchema', () => {
    it('should accept valid status: payee', () => {
      const result = updateFactureStatutSchema.safeParse({ statut: 'payee' });
      expect(result.success).toBe(true);
    });

    it('should accept valid status: en_attente', () => {
      const result = updateFactureStatutSchema.safeParse({ statut: 'en_attente' });
      expect(result.success).toBe(true);
    });

    it('should accept valid status: partielle', () => {
      const result = updateFactureStatutSchema.safeParse({ statut: 'partielle' });
      expect(result.success).toBe(true);
    });

    it('should accept valid status: annulee', () => {
      const result = updateFactureStatutSchema.safeParse({ statut: 'annulee' });
      expect(result.success).toBe(true);
    });

    it('should reject invalid status', () => {
      const result = updateFactureStatutSchema.safeParse({ statut: 'invalid' });
      expect(result.success).toBe(false);
    });

    it('should reject missing statut', () => {
      const result = updateFactureStatutSchema.safeParse({});
      expect(result.success).toBe(false);
    });
  });

  // ============================================
  // Produit Validation Tests
  // ============================================

  describe('createProduitSchema', () => {
    it('should validate valid product', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-001',
        nom: 'Test Product',
        description: 'A test product',
        categorie: 'Electronics',
        prix_achat: 1000,
        prix_vente: 2000,
        stock: 50,
        stock_min: 5,
      });
      expect(result.success).toBe(true);
    });

    it('accepts an empty reference (lot 10-E: the API assigns P-00001…)', () => {
      const result = createProduitSchema.safeParse({
        reference: '',
        nom: 'Test Product',
        prix_achat: 1000,
        prix_vente: 2000,
      });
      expect(result.success).toBe(true);
    });

    it('accepts a null category and trims the name (lot 10-E)', () => {
      const result = createProduitSchema.safeParse({ nom: '  Riz  ', categorie: null, prix_achat: 1, prix_vente: 2 });
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.nom).toBe('Riz');
    });

    it('rejects a price beyond the NUMERIC(15,2) cap with a French message (lot 10-E)', () => {
      const result = createProduitSchema.safeParse({ nom: 'Cher', prix_achat: 1, prix_vente: 1e14 });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0].message).toContain('999 999 999 999 FCFA');
    });

    it('should reject empty name', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-001',
        nom: '',
        prix_achat: 1000,
        prix_vente: 2000,
      });
      expect(result.success).toBe(false);
    });

    it('should reject negative purchase price', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-001',
        nom: 'Test Product',
        prix_achat: -100,
        prix_vente: 2000,
      });
      expect(result.success).toBe(false);
    });

    it('should reject negative sale price', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-001',
        nom: 'Test Product',
        prix_achat: 1000,
        prix_vente: -2000,
      });
      expect(result.success).toBe(false);
    });

    it('should reject negative stock', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-001',
        nom: 'Test Product',
        prix_achat: 1000,
        prix_vente: 2000,
        stock: -5,
      });
      expect(result.success).toBe(false);
    });

    it('should default stock to 0 and stock_min to 5', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-001',
        nom: 'Test Product',
        prix_achat: 1000,
        prix_vente: 2000,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.stock).toBe(0);
        expect(result.data.stock_min).toBe(5);
      }
    });

    it('should coerce string numbers', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-001',
        nom: 'Test Product',
        prix_achat: '1000',
        prix_vente: '2000',
        stock: '50',
      });
      expect(result.success).toBe(true);
    });

    it('should validate one-shot create with location and initial stock', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-DEPOT-001',
        nom: 'Produit Depot',
        prix_achat: 1000,
        prix_vente: 2000,
        location_id: 1,
        initial_stock: 25,
      });
      expect(result.success).toBe(true);
    });

    it('should reject location without initial stock', () => {
      const result = createProduitSchema.safeParse({
        reference: 'PROD-DEPOT-002',
        nom: 'Produit Depot Invalide',
        prix_achat: 1000,
        prix_vente: 2000,
        location_id: 1,
      });
      expect(result.success).toBe(false);
    });
  });

  describe('updateProduitSchema', () => {
    it('should validate partial update', () => {
      const result = updateProduitSchema.safeParse({
        nom: 'Updated Name',
      });
      expect(result.success).toBe(true);
    });

    it('should validate multiple field update', () => {
      const result = updateProduitSchema.safeParse({
        nom: 'Updated Name',
        prix_vente: 3000,
        stock: 25,
      });
      expect(result.success).toBe(true);
    });

    it('should accept empty object (all fields optional)', () => {
      const result = updateProduitSchema.safeParse({});
      expect(result.success).toBe(true);
    });
  });

  describe('adjustStockSchema', () => {
    it('should accept positive adjustment', () => {
      const result = adjustStockSchema.safeParse({ quantite: 10, motif_code: 'trouve' });
      expect(result.success).toBe(true);
    });

    it('should accept negative adjustment', () => {
      const result = adjustStockSchema.safeParse({ quantite: -5, motif_code: 'casse' });
      expect(result.success).toBe(true);
    });

    it('should reject zero adjustment', () => {
      const result = adjustStockSchema.safeParse({ quantite: 0, motif_code: 'erreur' });
      expect(result.success).toBe(false);
    });

    it('should coerce string numbers', () => {
      const result = adjustStockSchema.safeParse({ quantite: '10', motif_code: 'erreur' });
      expect(result.success).toBe(true);
    });

    it('should accept location-aware adjustment', () => {
      const result = adjustStockSchema.safeParse({ quantite: 10, location_id: 2, motif_code: 'erreur' });
      expect(result.success).toBe(true);
    });

    it('lot 12-D : refuse un ajustement sans motif, ou au motif de sens contraire', () => {
      expect(adjustStockSchema.safeParse({ quantite: 10 }).success).toBe(false);
      expect(adjustStockSchema.safeParse({ quantite: 10, motif_code: 'casse' }).success).toBe(false);
      expect(adjustStockSchema.safeParse({ quantite: -1, motif_code: 'trouve' }).success).toBe(false);
      expect(adjustStockSchema.safeParse({ quantite: -1, motif_code: 'inventaire' }).success).toBe(false);
    });
  });

  describe('stockMovementSchema', () => {
    it('should validate valid movement', () => {
      const result = stockMovementSchema.safeParse({
        type_mouvement: 'perte',
        quantite: -5,
        motif_code: 'perime',
        raison: 'Date dépassée',
      });
      expect(result.success).toBe(true);
    });

    it('lot 12-D : seuls « ajustement » et « perte » se saisissent', () => {
      expect(stockMovementSchema.safeParse({ type_mouvement: 'ajustement', quantite: 10, motif_code: 'trouve' }).success).toBe(true);
      expect(stockMovementSchema.safeParse({ type_mouvement: 'perte', quantite: -10, motif_code: 'don' }).success).toBe(true);
      for (const type of ['vente', 'retour', 'commande', 'autre', 'transfert', 'reevaluation']) {
        expect(stockMovementSchema.safeParse({ type_mouvement: type, quantite: -1, motif_code: 'erreur' }).success, type).toBe(false);
      }
    });

    it('lot 12-D : une perte retire, avec un motif de sortie', () => {
      expect(stockMovementSchema.safeParse({ type_mouvement: 'perte', quantite: 2, motif_code: 'vol' }).success).toBe(false);
      expect(stockMovementSchema.safeParse({ type_mouvement: 'perte', quantite: -2, motif_code: 'erreur' }).success).toBe(false);
    });

    it('should reject invalid movement type', () => {
      const result = stockMovementSchema.safeParse({
        type_mouvement: 'invalid_type',
        quantite: 10,
        motif_code: 'erreur',
      });
      expect(result.success).toBe(false);
    });

    it('should reject zero quantity', () => {
      const result = stockMovementSchema.safeParse({
        type_mouvement: 'ajustement',
        quantite: 0,
        motif_code: 'erreur',
      });
      expect(result.success).toBe(false);
    });
  });


  // ============================================
  // Paiement Validation Tests
  // ============================================

  describe('createPaiementSchema', () => {
    it('should validate valid payment', () => {
      const result = createPaiementSchema.safeParse({
        facture_id: 1,
        montant: 50000,
        methode_paiement: 'espece',
        reference: 'PAY-001',
        notes: 'Cash payment',
      });
      expect(result.success).toBe(true);
    });

    it('should accept all payment methods', () => {
      const methods = ['espece', 'carte', 'cheque', 'virement'];
      methods.forEach((method) => {
        const result = createPaiementSchema.safeParse({
          facture_id: 1,
          montant: 10000,
          methode_paiement: method,
        });
        expect(result.success).toBe(true);
      });
    });

    it('should reject invalid payment method', () => {
      const result = createPaiementSchema.safeParse({
        facture_id: 1,
        montant: 10000,
        methode_paiement: 'crypto',
      });
      expect(result.success).toBe(false);
    });

    it('should reject negative amount', () => {
      const result = createPaiementSchema.safeParse({
        facture_id: 1,
        montant: -5000,
        methode_paiement: 'espece',
      });
      expect(result.success).toBe(false);
    });

    it('should reject zero amount', () => {
      const result = createPaiementSchema.safeParse({
        facture_id: 1,
        montant: 0,
        methode_paiement: 'espece',
      });
      expect(result.success).toBe(false);
    });

    it('should accept payment without optional fields', () => {
      const result = createPaiementSchema.safeParse({
        facture_id: 1,
        montant: 10000,
        methode_paiement: 'espece',
      });
      expect(result.success).toBe(true);
    });
  });
});
