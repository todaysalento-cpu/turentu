BEGIN;
CREATE TABLE today.unita_misura (codice text PRIMARY KEY);
INSERT INTO today.unita_misura VALUES ('pz'),('kg'),('l'),('conf');
CREATE TABLE today.categorie_prodotti (
 id uuid PRIMARY KEY, azienda_id uuid NOT NULL REFERENCES today.aziende(id), nome text NOT NULL CHECK(length(trim(nome)) BETWEEN 1 AND 160), UNIQUE(azienda_id,id), UNIQUE(azienda_id,nome));
CREATE TABLE today.prodotti (
 id uuid PRIMARY KEY, azienda_id uuid NOT NULL REFERENCES today.aziende(id), categoria_id uuid, nome text NOT NULL CHECK(length(trim(nome)) BETWEEN 1 AND 160), descrizione text NOT NULL DEFAULT '', attivo boolean NOT NULL DEFAULT true, pubblico boolean NOT NULL DEFAULT false, stagionale boolean NOT NULL DEFAULT false,
 UNIQUE(azienda_id,id), FOREIGN KEY(azienda_id,categoria_id) REFERENCES today.categorie_prodotti(azienda_id,id));
CREATE TABLE today.varianti_prodotti (
 id uuid PRIMARY KEY, azienda_id uuid NOT NULL, prodotto_id uuid NOT NULL, nome text NOT NULL CHECK(length(trim(nome)) BETWEEN 1 AND 160), sku text, barcode text, unita text NOT NULL REFERENCES today.unita_misura(codice), prezzo_centesimi integer NOT NULL CHECK(prezzo_centesimi>=0), iva_bp integer NOT NULL CHECK(iva_bp BETWEEN 0 AND 10000), quantita_minima numeric(12,3) NOT NULL CHECK(quantita_minima>0), preparazione_minuti integer NOT NULL CHECK(preparazione_minuti>=0), su_ordinazione boolean NOT NULL DEFAULT false, attivo boolean NOT NULL DEFAULT true,
 UNIQUE(azienda_id,id), UNIQUE(azienda_id,sku), FOREIGN KEY(azienda_id,prodotto_id) REFERENCES today.prodotti(azienda_id,id));
ALTER TABLE today.punti_vendita ADD CONSTRAINT today_sede_azienda_unique UNIQUE(azienda_id,id);
CREATE TABLE today.prodotti_disponibilita (
 azienda_id uuid NOT NULL, variante_id uuid NOT NULL, punto_vendita_id uuid NOT NULL, disponibile boolean NOT NULL, PRIMARY KEY(azienda_id,variante_id,punto_vendita_id), FOREIGN KEY(azienda_id,variante_id) REFERENCES today.varianti_prodotti(azienda_id,id), FOREIGN KEY(azienda_id,punto_vendita_id) REFERENCES today.punti_vendita(azienda_id,id));
CREATE TABLE today.prodotti_immagini (
 id uuid PRIMARY KEY, azienda_id uuid NOT NULL, prodotto_id uuid NOT NULL, url text NOT NULL, posizione integer NOT NULL DEFAULT 0 CHECK(posizione>=0), FOREIGN KEY(azienda_id,prodotto_id) REFERENCES today.prodotti(azienda_id,id));
CREATE INDEX ON today.prodotti(azienda_id,categoria_id);
CREATE INDEX ON today.varianti_prodotti(azienda_id,prodotto_id);
CREATE INDEX ON today.prodotti_immagini(azienda_id,prodotto_id);
COMMIT;
