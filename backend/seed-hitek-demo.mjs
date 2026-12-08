#!/usr/bin/env node
/**
 * seed-demo.mjs — seed de démonstration nolyxERP (schéma unifié).
 * WIPE tolérant (to_regclass) + données réalistes d'une boutique d'Abidjan.
 * Les statuts de paiement et la valeur du stock viennent des triggers,
 * jamais d'UPDATE manuels.
 */
import pg from 'pg';
import 'dotenv/config';
const { Pool } = pg;
const pool = new Pool({
  host: process.env.DB_HOST||'localhost',
  port: parseInt(process.env.DB_PORT||'5432'),
  user: process.env.DB_USER||'postgres',
  password: process.env.DB_PASSWORD||'',
  database: process.env.DB_NAME||'magasin_db',
});
// Lot 28-I : DB_OWNER_ROLE = rôle propriétaire de la base (sans connexion).
// L'utilisateur de déploiement, membre de ce rôle, s'y connecte par le socket
// et agit en son nom : l'API (rôle de backend/.env) ne crée ni ne supprime rien.
// Le seed vide des tables (TRUNCATE) et coupe un trigger le temps du vidage :
// droits du propriétaire seulement, l'API ne les a plus.
if(process.env.DB_OWNER_ROLE)pool.on('connect',c=>c.query(`SET ROLE ${c.escapeIdentifier(process.env.DB_OWNER_ROLE)}`));

// Tout ce qu'un visiteur ou le seed peut écrire est vidé chaque nuit :
// ventes, achats, stock, argent (caisse, dépenses, écritures comptables),
// contacts, personnel, pièces jointes, journal. Une table absente est ignorée
// (bases plus anciennes). Les écritures comptables en font partie : sans elles
// dans la liste, elles s'accumulaient d'une nuit à l'autre en pointant vers des
// factures recréées sous les mêmes identifiants.
const WIPE = [
  // ventes
  'factures','document_lignes','devis','devis_lignes','bons_livraison','bon_livraison_lignes',
  'paiements','acomptes_clients','acompte_applications','factures_avoir','facture_avoir_lignes',
  'retours','retour_lignes','commissions_ventes','compte_client_lignes','compensations',
  // achats
  'commandes_fournisseur','commande_lignes','receptions','reception_lignes',
  'factures_fournisseur','facture_fournisseur_lignes','paiements_fournisseur',
  'acomptes_fournisseur','acompte_applications_fournisseur','compte_fournisseur_lignes',
  // stock
  'produits','stock_par_location','mouvements_stock','stock_valeur_ouverture','stock_transfers','stock_transfer_lignes',
  'demandes_reapprovisionnement','demandes_reapprovisionnement_lignes',
  'demandes_reapprovisionnement_history','inventaires','inventaire_lignes',
  // argent
  'sessions_caisse','mouvements_caisse','depenses','ecritures_comptables',
  // contacts, personnel, divers
  'tiers','crm_interactions','crm_taches','employes','shifts_employes','payroll_runs','payslips',
  'attachments','audit_log',
  // anciennes bases
  'allocation_audit','facture_lignes','internal_stock_request_lignes','internal_stock_requests',
];

// Jamais vidées : comptes et droits, réglages (dont la marque démo), sites,
// plan comptable et périodes, données de référence de ci-ref-data.sql. Le
// TRUNCATE … CASCADE pourrait les atteindre par une clé étrangère : leur
// nombre de lignes est vérifié après le vidage, tout écart annule tout.
const KEEP = [
  'utilisateurs','roles','sessions','user_sessions','user_location_roles',
  'company_settings','stock_locations','magasins','plan_comptable','periodes_comptables',
  'categories_depenses','payroll_cotisations','payroll_bareme_its','three_way_match_config',
  'schema_migrations',
];

const PRODUITS = [
  ['INF-LAP-001','HP ProBook 450 G10','i5-1335U 16Go 512Go SSD','Ordinateurs portables',450000,595000,8,3],
  ['INF-LAP-002','Dell Latitude 5440','i7-1365U 16Go 512Go SSD','Ordinateurs portables',620000,795000,5,2],
  ['INF-LAP-003','Lenovo ThinkPad E14','Ryzen5 16Go 512Go SSD','Ordinateurs portables',520000,669000,6,2],
  ['INF-LAP-004','ASUS VivoBook 15','i3-1215U 8Go 256Go SSD','Ordinateurs portables',280000,365000,12,4],
  ['INF-LAP-005','MacBook Air M3','M3 8Go 256Go SSD','Ordinateurs portables',720000,945000,3,1],
  ['INF-LAP-006','Acer Aspire 5','i5-1235U 8Go 512Go SSD','Ordinateurs portables',330000,429000,10,3],
  ['INF-DSK-001','HP EliteDesk 800 G9','i7-12700T 32Go DDR5 1To','Ordinateurs de bureau',580000,740000,4,2],
  ['INF-DSK-002','Dell OptiPlex 3000','i5-12500T 16Go 512Go','Ordinateurs de bureau',390000,499000,6,2],
  ['INF-DSK-003','Lenovo ThinkCentre M70q','i3-12100T 8Go 256Go','Ordinateurs de bureau',310000,399000,5,2],
  ['INF-MON-001','Dell P2422H 24 FHD','IPS 1920x1080 60Hz','Écrans',95000,135000,12,4],
  ['INF-MON-002','LG UltraGear 27 QHD','IPS 2560x1440 165Hz','Écrans',180000,245000,6,2],
  ['INF-MON-003','Samsung 32 UHD 4K','VA 3840x2160 HDR400','Écrans',220000,295000,4,2],
  ['INF-MON-004','Acer V227Q 21.5','IPS 1920x1080 75Hz','Écrans',68000,89000,18,5],
  ['INF-RAM-001','Corsair 16Go DDR4','2x8Go 3200MHz','Composants',28000,42000,15,5],
  ['INF-RAM-002','Kingston Fury 32Go DDR5','2x16Go 5600MHz','Composants',72000,98000,10,3],
  ['INF-RAM-003','Crucial 8Go DDR4','SODIMM 3200MHz','Composants',14000,20000,25,8],
  ['INF-STO-001','Samsung 980 Pro 1To','PCIe4.0 NVMe','Stockage',65000,89000,18,5],
  ['INF-STO-002','WD Green 480Go SSD','SATA III 545Mo/s','Stockage',22000,32000,30,8],
  ['INF-STO-003','Seagate 2To HDD','3.5 SATA 7200RPM','Stockage',28000,38000,20,6],
  ['INF-STO-004','WD Elements 1To USB','Disque externe','Stockage',35000,48000,25,8],
  ['INF-STO-005','SanDisk 64Go USB','Cle USB 3.0','Stockage',4500,7500,80,20],
  ['INF-PRT-001','HP LaserJet M404dn','Laser mono 38ppm','Imprimantes et scanners',165000,215000,6,2],
  ['INF-PRT-002','Epson EcoTank L3250','Jet encre WiFi','Imprimantes et scanners',130000,175000,8,3],
  ['INF-PRT-003','Brother HL-L2350DW','Laser WiFi 32ppm','Imprimantes et scanners',110000,145000,5,2],
  ['INF-NET-001','TP-Link Archer AX55','WiFi6 AX3000','Réseau',55000,79000,12,4],
  ['INF-NET-002','TP-Link Switch 8P','Gigabit metal','Réseau',18000,28000,18,5],
  ['INF-NET-003','Ubiquiti UniFi AP','WiFi AC1750','Réseau',95000,129000,6,2],
  ['INF-KBD-001','Logitech MX Keys','Clavier sans fil AZERTY','Périphériques',55000,79000,20,5],
  ['INF-KBD-002','Logitech K120','Clavier filaire USB','Périphériques',6000,9500,50,15],
  ['INF-MSE-001','Logitech MX Master 3S','Souris sans fil','Périphériques',48000,69000,25,8],
  ['INF-MSE-002','Logitech B100','Souris filaire','Périphériques',3000,5000,80,20],
  ['INF-WEB-001','Logitech C920','Webcam 1080p','Périphériques',38000,55000,12,4],
  ['INF-CBL-001','HDMI 2.1 2m','4K120Hz nylon','Accessoires',3500,6500,100,25],
  ['INF-CBL-002','USB-C 1m PD','100W data 10Gbps','Accessoires',4000,7500,80,20],
  ['INF-UPS-001','APC Back-UPS 600VA','600VA/360W','Accessoires',55000,75000,10,3],
  ['INF-SAC-001','Sac laptop 15.6','Impermeable trolley','Accessoires',18000,28000,20,5],
  // Catalogue élargi : ce qu'une boutique d'informatique d'Abidjan vend tous les jours
  // (consommables, onduleurs, réseau, licences), quelques articles sous leur minimum.
  ['INF-LAP-007','Lenovo IdeaPad 3 15','Celeron N4500 4Go 256Go SSD','Ordinateurs portables',165000,215000,14,4],
  ['INF-LAP-008','HP 250 G9','i3-1215U 8Go 256Go SSD','Ordinateurs portables',255000,329000,15,5],
  ['INF-LAP-009','Dell Vostro 3520','i5-1235U 8Go 512Go SSD','Ordinateurs portables',345000,445000,9,3],
  ['INF-LAP-010','HP EliteBook 840 G8 reconditionné','i5-1145G7 16Go 256Go SSD, garantie 6 mois','Ordinateurs portables',210000,285000,11,3],
  ['INF-LAP-011','ASUS TUF Gaming F15','i5-12500H RTX 3050 16Go 512Go SSD','Ordinateurs portables',560000,725000,1,2],
  ['INF-DSK-004','HP ProDesk 400 G7 reconditionné','i5-10500 8Go 256Go SSD, garantie 6 mois','Ordinateurs de bureau',145000,199000,12,4],
  ['INF-DSK-005','PC assemblé bureautique','Ryzen 3 4100 8Go 240Go SSD, boîtier + alimentation','Ordinateurs de bureau',175000,235000,8,3],
  ['INF-DSK-006','HP All-in-One 24','i5-1335U 8Go 512Go SSD, écran 23,8 FHD','Ordinateurs de bureau',430000,549000,6,2],
  ['INF-MON-005','HP V22v 21,5 FHD','VA 1920x1080 75Hz HDMI + VGA','Écrans',58000,79000,20,6],
  ['INF-MON-006','Samsung T350 24 FHD','IPS 1920x1080 75Hz','Écrans',82000,109000,14,4],
  ['INF-CPU-001','Intel Core i5-12400F','6 coeurs LGA1700','Composants',95000,128000,7,2],
  ['INF-GPU-001','MSI GeForce GTX 1650 4Go','GDDR6 HDMI + DisplayPort','Composants',115000,155000,1,2],
  ['INF-ALM-001','Alimentation PC 550W','80+ Bronze ATX','Composants',28000,39500,12,4],
  ['INF-BAT-001','Batterie laptop HP HT03XL','11,55V 41Wh compatible','Composants',18000,29000,16,5],
  ['INF-CHG-001','Chargeur laptop universel 90W','8 embouts','Composants',7500,13500,40,10],
  ['INF-STO-006','Kingston A400 240Go SSD','SATA III 2,5 pouces','Stockage',15000,22500,35,10],
  ['INF-STO-007','Toshiba Canvio Basics 2To','Disque externe USB 3.0','Stockage',48000,65000,14,4],
  ['INF-STO-008','SanDisk Ultra microSD 128Go','Classe 10 avec adaptateur','Stockage',8500,13500,45,12],
  ['INF-PRT-004','Canon PIXMA G3411','Jet encre à réservoirs WiFi','Imprimantes et scanners',105000,139000,9,3],
  ['INF-PRT-005','HP LaserJet MFP M135w','Laser mono multifonction WiFi','Imprimantes et scanners',118000,155000,8,3],
  ['INF-PRT-006','Epson TM-T20III','Imprimante ticket 80 mm USB + Ethernet','Imprimantes et scanners',98000,135000,7,2],
  ['INF-PRT-007','Xprinter XP-365B','Imprimante étiquettes thermique USB','Imprimantes et scanners',52000,72000,2,2],
  ['INF-SCN-001','Canon CanoScan LiDE 300','Scanner à plat A4 USB','Imprimantes et scanners',48000,65000,6,2],
  ['INF-CON-001','Toner HP 85A (CE285A)','Origine, 1 600 pages','Consommables',32000,45000,30,10],
  ['INF-CON-002','Toner 85A compatible','Pour LaserJet P1102 / M1132','Consommables',6500,12000,60,15],
  ['INF-CON-003','Toner Canon 728 compatible','Pour MF4410 / MF4730','Consommables',7000,12500,40,12],
  ['INF-CON-004','Encre Epson 103 noir','Bouteille 65 ml EcoTank','Consommables',4800,7500,70,20],
  ['INF-CON-005','Encre Epson 103 lot de 4','Noir, cyan, magenta, jaune','Consommables',18500,27000,25,8],
  ['INF-CON-006','Encre Canon GI-490 noir','Bouteille 135 ml','Consommables',5200,8000,50,15],
  ['INF-CON-007','Rame papier A4 80 g','500 feuilles','Consommables',2600,3500,150,40],
  ['INF-CON-008','Rouleaux thermiques 80x80','Carton de 50 rouleaux','Consommables',17500,25000,18,5],
  ['INF-NET-004','Routeur 4G Huawei B311','LTE 150 Mbps, carte SIM tous opérateurs','Réseau',32000,45000,16,5],
  ['INF-NET-005','MikroTik hAP ac2','Routeur double bande 5 ports Gigabit','Réseau',48000,67000,8,3],
  ['INF-NET-006','Câble réseau Cat6 UTP 305 m','Bobine cuivre','Réseau',42000,58000,10,3],
  ['INF-NET-007','D-Link Switch 24 ports Gigabit','Rackable 19 pouces','Réseau',78000,105000,5,2],
  ['INF-NET-008','TP-Link TL-WN725N','Clé WiFi USB 150 Mbps','Réseau',4500,7500,45,12],
  ['INF-NET-009','Connecteurs RJ45 Cat6','Boîte de 100','Réseau',5500,9000,25,8],
  ['INF-UPS-002','APC Easy UPS 1000VA','1000VA/600W AVR','Onduleurs et énergie',98000,132000,8,3],
  ['INF-UPS-003','Mercury Elite 650VA','Onduleur 650VA/360W','Onduleurs et énergie',32000,45000,22,6],
  ['INF-UPS-004','Régulateur de tension 1000VA','Stabilisateur automatique','Onduleurs et énergie',18000,27000,18,5],
  ['INF-UPS-005','Multiprise parafoudre 6 prises','Cordon 3 m','Onduleurs et énergie',5500,9500,50,15],
  ['INF-LOG-001','Windows 11 Pro','Licence OEM 64 bits','Logiciels',65000,89000,20,5],
  ['INF-LOG-002','Microsoft Office 2021','Famille et Petite Entreprise, 1 PC','Logiciels',125000,165000,12,4],
  ['INF-LOG-003','Kaspersky Standard','1 poste, 1 an','Logiciels',9500,15000,40,10],
  ['INF-LOG-004','Kaspersky Small Office Security','5 postes + 1 serveur, 1 an','Logiciels',62000,85000,8,3],
  ['INF-PRJ-001','Epson EB-E01','Vidéoprojecteur XGA 3 300 lumens','Projection',265000,345000,5,2],
  ['INF-PRJ-002','Écran de projection trépied','180 x 180 cm','Projection',42000,59000,6,2],
  ['INF-TAB-001','Samsung Galaxy Tab A9','8,7 pouces 64Go 4G','Tablettes',92000,125000,10,3],
  ['INF-TAB-002','Lenovo Tab M10','10,1 pouces 64Go 4G','Tablettes',85000,115000,9,3],
  ['INF-KBD-003','Logitech MK270','Clavier + souris sans fil AZERTY','Périphériques',14000,21000,30,8],
  ['INF-CSQ-001','Logitech H340','Casque micro USB','Périphériques',19500,28500,18,5],
  ['INF-HP-001','Genius SP-HF180','Enceintes USB 6W','Périphériques',9000,14500,15,5],
  ['INF-CBL-003','Câble VGA 1,5 m','Mâle-mâle blindé','Accessoires',1500,3000,60,15],
  ['INF-CBL-004','Adaptateur HDMI vers VGA','Avec sortie audio','Accessoires',3000,5500,45,12],
  ['INF-HUB-001','Hub USB-C 7-en-1','HDMI 4K, USB 3.0, lecteur SD, PD 100W','Accessoires',14500,22500,20,6],
  ['INF-SOU-001','Tapis de souris','Antidérapant 25 x 21 cm','Accessoires',800,1500,120,30],
];

// Lot 06-A : le crédit se donne. `credit` = plafond en FCFA, 0 = pas de crédit
// (comptant), null = sans limite (choix du gérant). Encours de la démo :
// TRAORE 237 000, TechAvenir 1 650 000, École 2 920 000, CompuServices 714 000.
const TIERS = [
  {code:'CLI-001',rs:'KONE Aboubacar',prenom:'Aboubacar',client:true,fourn:false,tel:'+22507010101',email:'aboubacar.kone@gmail.com',adr:'Cocody Riviera 2 Abidjan',credit:500000},
  {code:'CLI-002',rs:'TRAORE Mariama',prenom:'Mariama',client:true,fourn:false,tel:'+22505220202',email:'mariama.traore@outlook.com',adr:'Yopougon Selmer Abidjan',credit:300000},
  {code:'CLI-003',rs:'COULIBALY Jean-Pierre',prenom:'Jean-Pierre',client:true,fourn:false,tel:'+22507330303',email:'jp.coulibaly@yahoo.fr',adr:'Marcory Zone 4 Abidjan',credit:0},
  {code:'CLI-004',rs:'SARL TechAvenir CI',prenom:null,client:true,fourn:false,tel:'+22527230000',email:'compta@techavenir.ci',adr:'Plateau Immeuble Alpha 2000',credit:5000000},
  {code:'CLI-005',rs:'Cabinet Cygnus Consulting',prenom:null,client:true,fourn:false,tel:'+22521445566',email:'achat@cygnus.ci',adr:'Zone 4C Marcory Abidjan',credit:3000000},
  {code:'CLI-006',rs:'Ecole Numerique Bouake',prenom:null,client:true,fourn:false,tel:'+22531890066',email:'direction@ecolenumerique.ci',adr:'Koko Bouake',credit:null},
  {code:'FRN-001',rs:'HP Cote Ivoire SA',prenom:null,client:false,fourn:true,tel:'+22520301010',email:'commercial@hp-ci.com',adr:'Zone Industrielle Vridi Abidjan',credit:0},
  {code:'FRN-002',rs:'Dell Distribution WAFR',prenom:null,client:false,fourn:true,tel:'+22520302020',email:'orders@dell-wafr.com',adr:'Treichville Port Abidjan',credit:0},
  {code:'FRN-003',rs:'AccessoiresPro Distrib',prenom:null,client:false,fourn:true,tel:'+22520303030',email:'ventes@accpro.ci',adr:'Adjame Commerce Abidjan',credit:0},
  {code:'MIX-001',rs:'CompuServices SARL',prenom:null,client:true,fourn:true,tel:'+22527990099',email:'contact@compuserv.ci',adr:'Plateau Bd Republique Abidjan',credit:1000000},
  // Clientèle élargie : particuliers (comptant, sauf exception) et entreprises à crédit, Abidjan et intérieur.
  {code:'CLI-007',rs:'KOUASSI Adjoua Marie-Laure',prenom:'Adjoua',client:true,fourn:false,tel:'+225 07 08 45 12 30',email:'adjoua.kouassi@gmail.com',adr:'Cocody Angré 8e Tranche, Abidjan',credit:0},
  {code:'CLI-008',rs:'YAO Kouadio Serge',prenom:'Serge',client:true,fourn:false,tel:'+225 05 54 21 87 09',email:'serge.yao@yahoo.fr',adr:'Yopougon Niangon Sud, Abidjan',credit:0},
  {code:'CLI-009',rs:'N\'GUESSAN Affoué Estelle',prenom:'Estelle',client:true,fourn:false,tel:'+225 01 02 33 64 18',email:'estelle.nguessan@gmail.com',adr:'Abobo Dokui, Abidjan',credit:0},
  {code:'CLI-010',rs:'BAMBA Souleymane',prenom:'Souleymane',client:true,fourn:false,tel:'+225 07 47 90 15 62',email:'bamba.souley@gmail.com',adr:'Adjamé 220 Logements, Abidjan',credit:0},
  {code:'CLI-011',rs:'OUATTARA Fatoumata',prenom:'Fatoumata',client:true,fourn:false,tel:'+225 05 06 72 38 41',email:'fatou.ouattara@outlook.com',adr:'Treichville Avenue 16, Abidjan',credit:200000},
  {code:'CLI-012',rs:'KOFFI Yves-Roland',prenom:'Yves-Roland',client:true,fourn:false,tel:'+225 07 59 03 26 77',email:'yr.koffi@gmail.com',adr:'Bingerville Cité Feh Kessé',credit:0},
  {code:'CLI-013',rs:'DIABATE Issouf',prenom:'Issouf',client:true,fourn:false,tel:'+225 01 41 85 20 93',email:'issouf.diabate@gmail.com',adr:'Koumassi Remblais, Abidjan',credit:0},
  {code:'CLI-014',rs:'AKA Brou Christelle',prenom:'Christelle',client:true,fourn:false,tel:'+225 07 88 14 67 05',email:'christelle.aka@yahoo.fr',adr:'Grand-Bassam Quartier France',credit:150000},
  {code:'CLI-015',rs:'TOURE Mamadou Lamine',prenom:'Mamadou',client:true,fourn:false,tel:'+225 05 75 32 90 48',email:'ml.toure@gmail.com',adr:'Port-Bouët Vridi Cité, Abidjan',credit:0},
  {code:'CLI-016',rs:'GNAGNE Esmel Patrick',prenom:'Patrick',client:true,fourn:false,tel:'+225 07 09 56 81 24',email:'patrick.gnagne@gmail.com',adr:'Dabou quartier Commerce',credit:0},
  {code:'CLI-017',rs:'SORO Tiémoko',prenom:'Tiémoko',client:true,fourn:false,tel:'+225 05 44 17 62 39',email:'tiemoko.soro@gmail.com',adr:'Korhogo quartier Soba',credit:0},
  {code:'CLI-018',rs:'KONAN Ahou Sandrine',prenom:'Sandrine',client:true,fourn:false,tel:'+225 01 53 28 74 16',email:'sandrine.konan@gmail.com',adr:'Yamoussoukro quartier Habitat',credit:0},
  {code:'CLI-019',rs:'Pharmacie des Lagunes',prenom:null,client:true,fourn:false,tel:'+225 27 21 26 40 15',email:'gerance@pharmaciedeslagunes.ci',adr:'Marcory Résidentiel, Abidjan',credit:1000000},
  {code:'CLI-020',rs:'Cabinet Yao & Associés',prenom:null,client:true,fourn:false,tel:'+225 27 20 32 18 44',email:'secretariat@yao-associes.ci',adr:'Plateau rue du Commerce, Abidjan',credit:2000000},
  {code:'CLI-021',rs:'Imprimerie Ivoire Print',prenom:null,client:true,fourn:false,tel:'+225 27 20 37 55 02',email:'commandes@ivoireprint.ci',adr:'Adjamé Liberté, Abidjan',credit:1500000},
  {code:'CLI-022',rs:'Cyber Espace Le Connecté',prenom:null,client:true,fourn:false,tel:'+225 07 67 40 23 58',email:'leconnecte.yop@gmail.com',adr:'Yopougon Siporex, Abidjan',credit:300000},
  {code:'CLI-023',rs:'Groupe Scolaire Les Étoiles de Cocody',prenom:null,client:true,fourn:false,tel:'+225 27 22 41 09 73',email:'economat@etoilesdecocody.ci',adr:'Cocody II Plateaux Vallons, Abidjan',credit:4000000},
  {code:'CLI-024',rs:'Transit Lagune SARL',prenom:null,client:true,fourn:false,tel:'+225 27 21 24 66 31',email:'achats@transitlagune.ci',adr:'Treichville zone portuaire, Abidjan',credit:3000000},
  {code:'CLI-025',rs:'ONG Akwaba Solidarité',prenom:null,client:true,fourn:false,tel:'+225 07 58 91 30 12',email:'logistique@akwaba-solidarite.org',adr:'Cocody Riviera Palmeraie, Abidjan',credit:1000000},
  {code:'CLI-026',rs:'Clinique Sainte-Marie de Yopougon',prenom:null,client:true,fourn:false,tel:'+225 27 23 45 80 20',email:'informatique@cliniquesaintemarie.ci',adr:'Yopougon Toits Rouges, Abidjan',credit:5000000},
  {code:'CLI-027',rs:'Hôtel Le Palmier',prenom:null,client:true,fourn:false,tel:'+225 27 34 71 22 90',email:'direction@hotel-lepalmier.ci',adr:'San-Pédro quartier Balmer',credit:2000000},
  {code:'CLI-028',rs:'Coopérative Agricole de Soubré',prenom:null,client:true,fourn:false,tel:'+225 07 49 62 05 87',email:'bureau@coop-soubre.ci',adr:'Soubré route de Méagui',credit:2500000},
  {code:'CLI-029',rs:'Quincaillerie Générale du Nord',prenom:null,client:true,fourn:false,tel:'+225 27 31 63 14 08',email:'qgn.bouake@gmail.com',adr:'Bouaké quartier Commerce',credit:800000},
  {code:'CLI-030',rs:'Assurances La Lagunaire',prenom:null,client:true,fourn:false,tel:'+225 27 20 21 77 60',email:'moyens.generaux@lalagunaire.ci',adr:'Plateau avenue Noguès, Abidjan',credit:6000000},
  {code:'CLI-031',rs:'Éburnie Construction BTP',prenom:null,client:true,fourn:false,tel:'+225 27 22 47 35 19',email:'compta@eburnie-construction.ci',adr:'Cocody Riviera 3, Abidjan',credit:4000000},
  {code:'CLI-032',rs:'Agence Immobilière Les Cocotiers',prenom:null,client:true,fourn:false,tel:'+225 07 77 20 48 63',email:'contact@lescocotiers-immo.ci',adr:'Marcory Zone 4, Abidjan',credit:1500000},
  {code:'CLI-033',rs:'Institut de Formation IvoireTech',prenom:null,client:true,fourn:false,tel:'+225 27 30 64 52 11',email:'scolarite@ivoiretech-formation.ci',adr:'Yamoussoukro quartier Millionnaire',credit:2000000},
  {code:'CLI-034',rs:'Supermarché Bon Prix Abobo',prenom:null,client:true,fourn:false,tel:'+225 05 96 13 70 45',email:'bonprix.abobo@gmail.com',adr:'Abobo Gare, Abidjan',credit:1000000},
  {code:'FRN-004',rs:'Ivoire Bureautique Distribution',prenom:null,client:false,fourn:true,tel:'+225 27 20 22 90 31',email:'ventes@ivoire-bureautique.ci',adr:'Plateau boulevard Carde, Abidjan',credit:0},
  {code:'FRN-005',rs:'Lagune Réseaux & Télécom',prenom:null,client:false,fourn:true,tel:'+225 27 21 35 08 76',email:'commercial@lagune-reseaux.ci',adr:'Marcory Zone 4, Abidjan',credit:0},
  {code:'FRN-006',rs:'Consommables Express CI',prenom:null,client:false,fourn:true,tel:'+225 07 08 30 55 91',email:'commandes@consommables-express.ci',adr:'Adjamé Liberté, Abidjan',credit:0},
  {code:'FRN-007',rs:'Sahel Tech Import',prenom:null,client:false,fourn:true,tel:'+225 27 21 25 43 17',email:'import@saheltech.ci',adr:'Treichville boulevard de Marseille, Abidjan',credit:0},
  {code:'FRN-008',rs:'Golfe Informatique Grossiste',prenom:null,client:false,fourn:true,tel:'+225 27 21 36 71 54',email:'grossiste@golfe-informatique.ci',adr:'Koumassi zone industrielle, Abidjan',credit:0},
];

const d = (off=0)=>{const x=new Date();x.setDate(x.getDate()+off);return x.toISOString().slice(0,10);};
const Y=new Date().getFullYear();
// Numéros tirés des séquences de l'application (NumberingService,
// ReceptionService) : la première vraie vente ne reprend pas un numéro du
// seed (FAC-…-00001 émis deux fois sur une base neuve).
let db;
const numero=async(seq,prefixe)=>{
  const{rows}=await db.query('SELECT nextval($1::regclass) AS n',[seq]);
  return `${prefixe}-${Y}-`+String(rows[0].n).padStart(5,'0');
};
const nFac=()=>numero('facture_numero_seq','FAC');
const nDev=()=>numero('devis_seq','DEV');
const nCF=()=>numero('commande_numero_seq','CMD');
const nRec=()=>numero('reception_numero_seq','REC');
const nFF=()=>numero('facture_fournisseur_numero_seq','FF');

/**
 * Lot 28-G1 : seule une base marquée « démo » peut être vidée. La marque est
 * company_settings.mode_demo (migration 114), posée par
 * `provision-client.sh --demo`. Colonne absente, ligne absente, faux ou NULL :
 * refus, rien n'est touché. Vérifié dans la transaction du vidage, ligne
 * verrouillée : personne ne peut retirer la marque entre le contrôle et le
 * TRUNCATE.
 */
class BaseNonDemo extends Error {}
async function verifierBaseDemo(db,dbName){
  const{rows:col}=await db.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='company_settings' AND column_name='mode_demo'"
  );
  if(!col.length)throw new BaseNonDemo('la base "'+dbName+'" n\'a pas la marque démo (colonne company_settings.mode_demo absente : migration 114 non appliquée)');
  const{rows}=await db.query('SELECT mode_demo FROM company_settings WHERE id=1 FOR UPDATE');
  if(rows[0]?.mode_demo!==true)throw new BaseNonDemo('la base "'+dbName+'" n\'est pas marquée démo (company_settings.mode_demo '+(rows.length?'= '+rows[0].mode_demo:'sans ligne')+')');
}

async function main(){
  db=await pool.connect();
  try{
    const {rows:[{db:dbName,usr}]}=await db.query('SELECT current_database() AS db,current_user AS usr');
    console.log('\n DB: '+dbName+' @ '+usr);
    await db.query('BEGIN');
    await verifierBaseDemo(db,dbName);
    console.log('\n[1] Vidage...');
    const existe=async tbl=>(await db.query('SELECT to_regclass($1) AS r',['public.'+tbl])).rows[0].r!==null;
    const compter=async tbl=>Number((await db.query('SELECT count(*) AS n FROM public."'+tbl+'"')).rows[0].n);
    const ex=[];for(const tbl of WIPE)if(await existe(tbl))ex.push(tbl);
    const gardees={};for(const tbl of KEEP)if(await existe(tbl))gardees[tbl]=await compter(tbl);
    // Lot 26-B : le journal d'audit refuse TRUNCATE (migration 119). La démo
    // est le seul endroit qui le vide : ce trigger-là, par son nom, est coupé
    // dans cette transaction et remis avant le COMMIT (une erreur annule les
    // deux, le journal n'est jamais laissé sans garde).
    const{rows:garde}=await db.query("SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('public.audit_log') AND tgname='trg_audit_log_ajout_seul_vidage'");
    if(garde.length)await db.query('ALTER TABLE public.audit_log DISABLE TRIGGER trg_audit_log_ajout_seul_vidage');
    if(ex.length)await db.query('TRUNCATE TABLE '+ex.map(t=>'public."'+t+'"').join(',')+' RESTART IDENTITY CASCADE');
    if(garde.length)await db.query('ALTER TABLE public.audit_log ENABLE TRIGGER trg_audit_log_ajout_seul_vidage');
    for(const[tbl,n]of Object.entries(gardees)){
      const apres=await compter(tbl);
      if(apres!==n)throw new Error('le vidage a atteint '+tbl+' ('+n+' → '+apres+' lignes) : annulé, rien n\'est changé');
    }
    const{rows:autres}=await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND NOT (tablename = ANY($1)) ORDER BY 1",[[...WIPE,...KEEP]]);
    if(autres.length)console.log('    ATTENTION : tables ni vidées ni gardées (à classer dans WIPE ou KEEP) : '+autres.map(r=>r.tablename).join(', '));
    console.log('    '+ex.length+' tables videes, '+Object.keys(gardees).length+' gardees intactes');

    const {rows:[{id:locId}]}=await db.query('SELECT id FROM stock_locations WHERE est_principal=TRUE AND actif=TRUE LIMIT 1');
    const {rows:magRows}=await db.query('SELECT id FROM magasins ORDER BY id LIMIT 1');
    const magId=magRows[0]?.id??null; // table legacy vide sur instance neuve — colonne nullable
    console.log('    location_id='+locId+' magasin_id='+magId);

    console.log('\n[2] Client comptoir...');
    // Le vidage de `tiers` l'emporte : sans lui, la vente comptoir n'a plus
    // de client par défaut. Mêmes valeurs que ci-ref-data.sql (migration 104).
    await db.query(`INSERT INTO tiers (code, raison_sociale, est_client, est_fournisseur, credit_max, delai_paiement, notes)
      VALUES ('PASS', 'Client comptoir', true, false, 0.00, 'immediat', 'Client de passage pour les ventes au comptoir.')
      ON CONFLICT (code) DO NOTHING`);

    console.log('\n[3] Produits...');
    const p={};
    for(const[ref,nom,desc,cat,pa,pv,stk,smin]of PRODUITS){
      const{rows}=await db.query('INSERT INTO produits(reference,nom,description,categorie,prix_achat,prix_vente,stock_min)VALUES($1,$2,$3,$4,$5,$6,$7)RETURNING id',[ref,nom,desc,cat,pa,pv,smin]); // stock : par la ligne d'emplacement (10-A, 122)
      p[ref]=rows[0].id;
      await db.query('INSERT INTO stock_par_location(produit_id,location_id,quantite,cmp)VALUES($1,$2,$3,$4)',[p[ref],locId,stk,pa]);
    }
    // Lot 15-C : ce stock de départ n'a pas de mouvement ; sa valeur est
    // l'ouverture du contrôle « ouverture + mouvements = valeur du stock ».
    const{rows:[ouv]}=await db.query("SELECT to_regclass('public.stock_valeur_ouverture') IS NOT NULL AS ok");
    if(ouv.ok)await db.query(`INSERT INTO stock_valeur_ouverture(produit_id,location_id,quantite,valeur)
      SELECT produit_id,location_id,quantite,COALESCE(valeur_stock,0) FROM stock_par_location
      ON CONFLICT(produit_id,location_id)DO UPDATE SET quantite=EXCLUDED.quantite,valeur=EXCLUDED.valeur,created_at=CURRENT_TIMESTAMP`);
    console.log('    '+PRODUITS.length+' produits');
    
    console.log('\n[4] Tiers...');
    const t={};
    for(const x of TIERS){
      const{rows}=await db.query('INSERT INTO tiers(code,raison_sociale,prenom,est_client,est_fournisseur,telephone,email,adresse,credit_max)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)ON CONFLICT(code)DO UPDATE SET raison_sociale=EXCLUDED.raison_sociale,credit_max=EXCLUDED.credit_max RETURNING id',[x.code,x.rs,x.prenom||null,x.client,x.fourn,x.tel,x.email,x.adr,x.credit]);
      t[x.code]=rows[0].id;
    }
    console.log('    '+TIERS.length+' tiers');
    
    console.log('\n[5] Devis...');
    const mkDev=async(num,tid,dateF,dateE,st,sous,notes)=>{
      const{rows}=await db.query('INSERT INTO devis(numero_devis,tiers_id,date_devis,date_validite,statut,sous_total,total,notes,location_id)VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8)RETURNING id',[num,tid,dateF,dateE,st,sous,notes,locId]);
      return rows[0].id;
    };
    const mkDevL=async(did,pid,desc,qte,pu)=>{
      await db.query('INSERT INTO document_lignes(document_type,document_id,produit_id,description,quantite,prix_unitaire,total_ligne)VALUES($1,$2,$3,$4,$5,$6,$7)',['devis',did,pid,desc,qte,pu,qte*pu]);
    };
    const d1=await mkDev(await nDev(),t['CLI-001'],d(-20),d(10),'brouillon',498000,'Laptop usage perso');
    await mkDevL(d1,p['INF-LAP-006'],'Acer Aspire 5',1,429000);
    await mkDevL(d1,p['INF-MSE-001'],'Logitech MX Master',1,69000);
    const numD2=await nDev();
    const d2=await mkDev(numD2,t['CLI-004'],d(-15),d(15),'envoye',3650000,'5 postes travail');
    await mkDevL(d2,p['INF-LAP-001'],'HP ProBook x5',5,595000);
    await mkDevL(d2,p['INF-MON-001'],'Dell P2422H x5',5,135000);
    const d3=await mkDev(await nDev(),t['CLI-005'],d(-30),d(-15),'accepte',2454000,'Infra reseau + laptops');
    await mkDevL(d3,p['INF-LAP-002'],'Dell Latitude x3',3,795000);
    await mkDevL(d3,p['INF-NET-002'],'Switch 8P',1,28000);
    await mkDevL(d3,p['INF-NET-001'],'Routeur AX55',1,79000);
    const d4=await mkDev(await nDev(),t['CLI-006'],d(-45),d(-30),'refuse',7300000,'20 laptops budget');
    await mkDevL(d4,p['INF-LAP-004'],'ASUS VivoBook x20',20,365000);
    const d5=await mkDev(await nDev(),t['CLI-003'],d(-65),d(-35),'converti',959000,'MacBook + cables');
    await mkDevL(d5,p['INF-LAP-005'],'MacBook Air M3',1,945000);
    await mkDevL(d5,p['INF-CBL-002'],'USB-C 1m',1,7500);
    await mkDevL(d5,p['INF-CBL-001'],'HDMI 2.1 2m',1,6500);
    console.log('    5 devis OK');
    
    console.log('\n[6] Factures + paiements...');
    // Reste dû = total à la création, comme FactureService ; les paiements le font
    // baisser ensuite (trigger). Sans lui, une facture impayée affichait 0 dû.
    const mkFac=async(num,tid,did,dateF,dateE,sous,notes)=>{
      const{rows}=await db.query('INSERT INTO factures(numero_facture,tiers_id,devis_id,date_facture,date_echeance,sous_total,total,montant_paye,remaining_due,statut,notes,location_id,magasin_id)VALUES($1,$2,$3,$4,$5,$6,$6,0,$6,$7,$8,$9,$10)RETURNING id',[num,tid,did,dateF,dateE,sous,'en_attente',notes,locId,magId]);
      return rows[0].id;
    };
    const mkFacL=async(fid,pid,desc,qte,pu)=>{
      await db.query('INSERT INTO document_lignes(document_type,document_id,produit_id,description,quantite,prix_unitaire,total_ligne)VALUES($1,$2,$3,$4,$5,$6,$7)',['facture',fid,pid,desc,qte,pu,qte*pu]);
    };
    const mkPay=async(fid,montant,mode,dateP)=>{
      // statut + montant_paye maintenus par trg_after_payment_insert — ne pas
      // les écraser à la main (l'ancienne comparaison === number/string mentait).
      await db.query('INSERT INTO paiements(facture_id,montant,methode_paiement,date_paiement,source)VALUES($1,$2,$3,$4,$5)',[fid,montant,mode,dateP,'direct']);
    };
    const f1=await mkFac(await nFac(),t['CLI-001'],null,d(-40),d(-10),650000,'Vente comptoir');
    await mkFacL(f1,p['INF-LAP-001'],'HP ProBook',1,595000);
    await mkFacL(f1,p['INF-WEB-001'],'Webcam',1,55000);
    await mkPay(f1,650000,'cheque',d(-40));
    const f2=await mkFac(await nFac(),t['CLI-004'],d2,d(-10),d(20),3650000,'Suite '+numD2);
    await mkFacL(f2,p['INF-LAP-001'],'HP ProBook x5',5,595000);
    await mkFacL(f2,p['INF-MON-001'],'Dell P2422H x5',5,135000);
    await mkPay(f2,2000000,'virement',d(-5));
    const f3=await mkFac(await nFac(),t['CLI-005'],d3,d(-28),d(-14),2454000,'Infra direction');
    await mkFacL(f3,p['INF-LAP-002'],'Dell Latitude x3',3,795000);
    await mkFacL(f3,p['INF-NET-002'],'Switch 8P',1,28000);
    await mkFacL(f3,p['INF-NET-001'],'Routeur AX55',1,79000);
    await mkPay(f3,2454000,'cheque',d(-20));
    await db.query('UPDATE devis SET facture_id=$1,statut=$2 WHERE id=$3',[f3,'converti',d3]);
    const f4=await mkFac(await nFac(),t['CLI-002'],null,d(-3),d(27),237000,'Periph bureau');
    await mkFacL(f4,p['INF-MON-004'],'Acer V227Q',1,89000);
    await mkFacL(f4,p['INF-KBD-001'],'MX Keys',1,79000);
    await mkFacL(f4,p['INF-MSE-001'],'MX Master 3S',1,69000);
    const f5=await mkFac(await nFac(),t['CLI-006'],null,d(-7),d(23),3650000,'10 laptops');
    await mkFacL(f5,p['INF-LAP-004'],'ASUS VivoBook x10',10,365000);
    await mkPay(f5,730000,'orange_money',d(-6));
    const f6=await mkFac(await nFac(),t['CLI-003'],d5,d(-60),d(-30),959000,'MacBook + cables');
    await mkFacL(f6,p['INF-LAP-005'],'MacBook Air M3',1,945000);
    await mkFacL(f6,p['INF-CBL-002'],'USB-C',1,7500);
    await mkFacL(f6,p['INF-CBL-001'],'HDMI',1,6500);
    await mkPay(f6,959000,'wave',d(-60));
    await db.query('UPDATE devis SET facture_id=$1,statut=$2 WHERE id=$3',[f6,'converti',d5]);
    const f7=await mkFac(await nFac(),t['MIX-001'],null,d(-5),d(25),714000,'Desktop + imprimante');
    await mkFacL(f7,p['INF-DSK-002'],'OptiPlex 3000',1,499000);
    await mkFacL(f7,p['INF-PRT-001'],'HP LaserJet',1,215000);
    const f8=await mkFac(await nFac(),t['CLI-001'],null,d(-15),d(15),131000,'Upgrade');
    await mkFacL(f8,p['INF-RAM-001'],'Corsair 16Go',1,42000);
    await mkFacL(f8,p['INF-STO-001'],'Samsung 980 Pro',1,89000);
    await mkPay(f8,131000,'mtn_money',d(-15));
    console.log('    8 factures OK');
    
    console.log('\n[7] Commandes fournisseur...');
    // Lot 16-B : brouillon, envoyée, reçue en partie (cf2 : 4 portables sur 5), reçue.
    const mkCF=async(num,tid,dateC,dateE,st,total,notes)=>{
      const{rows}=await db.query('INSERT INTO commandes_fournisseur(numero_commande,tiers_id,date_commande,date_livraison_prevue,statut,sous_total,notes)VALUES($1,$2,$3,$4,$5,$6,$7)RETURNING id',[num,tid,dateC,dateE,st,total,notes]);
      return rows[0].id;
    };
    const mkCFL=async(cid,pid,qte,pu)=>{
      await db.query('INSERT INTO commande_lignes(commande_id,produit_id,quantite,prix_unitaire,total_ligne)VALUES($1,$2,$3,$4,$5)',[cid,pid,qte,pu,qte*pu]);
    };
    const cf1=await mkCF(await nCF(),t['FRN-001'],d(-60),d(-45),'recue',5450000,'Reappro HP');
    await mkCFL(cf1,p['INF-LAP-001'],10,450000);await mkCFL(cf1,p['INF-MON-001'],10,95000);
    const cf2=await mkCF(await nCF(),t['FRN-002'],d(-45),d(-30),'recue_partiel',3460000,'Dell + RAM');
    await mkCFL(cf2,p['INF-LAP-002'],5,620000);await mkCFL(cf2,p['INF-RAM-001'],10,28000);await mkCFL(cf2,p['INF-RAM-002'],5,72000);
    const cf3=await mkCF(await nCF(),t['FRN-003'],d(-10),d(5),'brouillon',665000,'Accessoires');
    await mkCFL(cf3,p['INF-CBL-001'],50,3500);await mkCFL(cf3,p['INF-CBL-002'],40,4000);await mkCFL(cf3,p['INF-KBD-002'],30,6000);await mkCFL(cf3,p['INF-MSE-002'],50,3000);
    const cf4=await mkCF(await nCF(),t['FRN-001'],d(-2),d(10),'envoyee',1100000,'Imprimantes + APC');
    await mkCFL(cf4,p['INF-PRT-001'],5,165000);await mkCFL(cf4,p['INF-UPS-001'],5,55000);
    const cf5=await mkCF(await nCF(),t['MIX-001'],d(-25),d(-15),'recue',1575000,'Desktops + ecrans');
    await mkCFL(cf5,p['INF-DSK-002'],3,390000);await mkCFL(cf5,p['INF-MON-001'],3,135000);
    console.log('    5 commandes OK');
    
    console.log('\n[8] Receptions...');
    const mkRec=async(num,cid,dateR)=>{
      const{rows}=await db.query('INSERT INTO receptions(numero_reception,commande_id,date_reception,location_id)VALUES($1,$2,$3,$4)RETURNING id',[num,cid,dateR,locId]);
      return rows[0].id;
    };
    const mkRecL=async(rid,pid,qcmd,qrec,pu)=>{
      await db.query('INSERT INTO reception_lignes(reception_id,produit_id,quantite_commandee,quantite_recue,cout_unitaire,total_ligne,ecart)VALUES($1,$2,$3,$4,$5,$6,$7)',[rid,pid,qcmd,qrec,pu,qrec*pu,qrec-qcmd]);
    };
    const r1=await mkRec(await nRec(),cf1,d(-45));
    await mkRecL(r1,p['INF-LAP-001'],10,10,450000);await mkRecL(r1,p['INF-MON-001'],10,10,95000);
    const r2=await mkRec(await nRec(),cf2,d(-30));
    await mkRecL(r2,p['INF-LAP-002'],5,4,620000);await mkRecL(r2,p['INF-RAM-001'],10,10,28000);await mkRecL(r2,p['INF-RAM-002'],5,5,72000);
    const r3=await mkRec(await nRec(),cf5,d(-15));
    await mkRecL(r3,p['INF-DSK-002'],3,3,390000);await mkRecL(r3,p['INF-MON-001'],3,3,135000);
    console.log('    3 receptions OK');
    
    console.log('\n[9] Factures fournisseur...');
    // Comme FactureFournisseurService : créée « en attente », reste dû = total ;
    // statut et reste suivent ensuite les paiements (trg_paiement_ff_iud).
    // `st` décrit seulement l'état attendu après les paiements du seed.
    const mkFF=async(num,tid,rid,dateF,dateE,st,total,notes)=>{
      const interne=await nFF();
      const{rows}=await db.query('INSERT INTO factures_fournisseur(tiers_id,reception_id,numero_facture_fournisseur,numero_facture_interne,date_facture,date_echeance,sous_total,total,reste_due,statut,condition_paiement,notes)VALUES($1,$2,$3,$4,$5,$6,$7,$7,$7,$8,$9,$10)RETURNING id',[tid,rid,num,interne,dateF,dateE,total,'en_attente','comptant',notes]);
      return rows[0].id;
    };
    const mkFFL=async(fid,pid,desc,qte,pu)=>{
      await db.query('INSERT INTO facture_fournisseur_lignes(facture_id,produit_id,description,quantite,prix_unitaire,total_ligne)VALUES($1,$2,$3,$4,$5,$6)',[fid,pid,desc,qte,pu,qte*pu]);
    };
    const mkPayF=async(fid,tid,montant,mode,dateP)=>{
      // statut + montant_paye maintenus par trg_paiement_ff_iud.
      await db.query('INSERT INTO paiements_fournisseur(facture_id,montant,methode_paiement,date_paiement,source)VALUES($1,$2,$3,$4,$5)',[fid,montant,mode,dateP,'direct']);
    };
    const ff1=await mkFF('HP-INV-2026-0441',t['FRN-001'],r1,d(-44),d(-14),'payee',5450000,'Laptops + ecrans HP');
    await mkFFL(ff1,p['INF-LAP-001'],'HP ProBook',10,450000);await mkFFL(ff1,p['INF-MON-001'],'Dell P2422H',10,95000);
    await mkPayF(ff1,t['FRN-001'],5450000,'virement',d(-14));
    const ff2=await mkFF('DELL-WAFR-2026-0088',t['FRN-002'],r2,d(-29),d(31),'partiellement_payee',3120000,'Dell + RAM');
    await mkFFL(ff2,p['INF-LAP-002'],'Dell Latitude',4,620000);await mkFFL(ff2,p['INF-RAM-001'],'Corsair',10,28000);await mkFFL(ff2,p['INF-RAM-002'],'Kingston',5,72000);
    await mkPayF(ff2,t['FRN-002'],1500000,'cheque',d(-20));
    const ff4=await mkFF('COMPU-2026-0017',t['MIX-001'],r3,d(-14),d(16),'payee',1575000,'Desktops + ecrans');
    await mkFFL(ff4,p['INF-DSK-002'],'OptiPlex 3000',3,390000);await mkFFL(ff4,p['INF-MON-001'],'Dell P2422H',3,135000);
    await mkPayF(ff4,t['MIX-001'],1575000,'virement',d(-14)); // pas d'espèces : exige session caisse + mouvement
    console.log('    3 factures fournisseur OK');
    
    await db.query('COMMIT');
    // Une requête à la fois : une connexion pg ne les exécute pas en parallèle.
    const cnt=[];
    for(const sql of [
      'SELECT COUNT(DISTINCT categorie)::int n FROM produits','SELECT COUNT(*)::int n FROM produits',
      'SELECT COUNT(*)::int n FROM tiers','SELECT COUNT(*)::int n FROM devis',
      'SELECT COUNT(*)::int n FROM factures','SELECT COUNT(*)::int n FROM paiements',
      'SELECT COUNT(*)::int n FROM commandes_fournisseur','SELECT COUNT(*)::int n FROM receptions',
      'SELECT COUNT(*)::int n FROM factures_fournisseur','SELECT COUNT(*)::int n FROM document_lignes',
    ])cnt.push(await db.query(sql));
    const[cntCat,cntPr,cntTi,cntD,cntF,cntP,cntCf,cntR,cntFf,cntL]=cnt.map(x=>x.rows[0].n);
    console.log('\n==========================================');
    console.log('  NOLYXERP - DEMO SEED');
    console.log('==========================================');
    console.log('  Categories:'+cntCat+'  Produits:'+cntPr+'  Tiers:'+cntTi);
    console.log('  Devis:'+cntD+'  Factures:'+cntF+'  Paiements:'+cntP);
    console.log('  CmdFourn:'+cntCf+'  Receptions:'+cntR+'  FactFourn:'+cntFf);
    console.log('  Lignes docs:'+cntL);
    console.log('==========================================\n');
  }catch(err){
    await db.query('ROLLBACK').catch(()=>{});
    if(err instanceof BaseNonDemo){
      console.error('\nREFUS : '+err.message+'. Rien n\'a été vidé.');
      console.error('Ce script efface les données de la base désignée par DB_NAME / .env. Il ne tourne que sur une instance de démonstration.');
      process.exitCode=2;
      return;
    }
    console.error('ERREUR:'+err.message);
    if(err.detail)console.error('Detail:'+err.detail);
    process.exitCode=1;
  }finally{
    db.release();await pool.end();
  }
}
main();
