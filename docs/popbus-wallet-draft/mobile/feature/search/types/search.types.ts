export interface Coord {
  lat: number;
  lon: number;
}

export interface LocationValue {
  nome: string;
  coord: Coord;
}

export interface RicercaForm {
  localitaOrigine: LocationValue | null;
  localitaDestinazione: LocationValue | null;
  start_datetime: string;
  posti_richiesti: number;
}

export interface Risultato {
  id: string;
  oraPartenza: string;
  oraArrivo: string;
  localitaOrigine: string;
  localitaDestinazione: string;
  durataMs?: number;
  prezzo?: number;
  prezzo_massimo_popbus?: number;
  /** Solo capability restituita dal backend: mai dedotta dal client. */
  wallet_popbus_eligible?: boolean;
  modello: string;
  tipoVeicolo?: string;
  servizi?: string[];
  stato?: string;
}

export type ActiveInput = "origine" | "destinazione" | "data" | "posti" | null;

export type FiltroSlot = "Tutte" | "Liberi" | "Prenotabili";