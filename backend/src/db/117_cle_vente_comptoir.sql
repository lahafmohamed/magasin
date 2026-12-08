-- 117 — Une vente comptoir ne s'enregistre qu'une fois (lot 07-A).
--
-- La clé d'idempotence n'était cherchée qu'AVANT la transaction (sur le
-- paiement `<clé>:1`). Quand Chrome renvoyait la vente pendant que le serveur
-- travaillait encore, le second envoi ne voyait rien, créait une seconde
-- facture (stock retiré deux fois), puis trouvait le paiement « déjà fait » et
-- validait cette seconde facture sans paiement : une dette inventée au client
-- comptoir, et l'écran disait « Vente enregistrée ».
--
-- La clé est maintenant écrite sur la facture, dans la transaction, sous un
-- verrou par clé ; l'index unique est le filet. L'empreinte du panier
-- distingue un vrai renvoi (même panier : la vente existante est rendue, avec
-- sa vraie monnaie) d'une clé réutilisée pour un autre panier (409).
-- Base neuve : colonnes et index aussi dans ci-baseline.sql.

ALTER TABLE factures
  ADD COLUMN IF NOT EXISTS cle_vente varchar(80),
  ADD COLUMN IF NOT EXISTS empreinte_vente varchar(64),
  ADD COLUMN IF NOT EXISTS especes_recues numeric(15,2),
  ADD COLUMN IF NOT EXISTS monnaie_rendue numeric(15,2);

CREATE UNIQUE INDEX IF NOT EXISTS uq_factures_cle_vente ON factures (cle_vente) WHERE cle_vente IS NOT NULL;
