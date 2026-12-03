import { analizzaIndirizzoNcc } from './ncc-normalizzazione-indirizzi.service.js';
import { normalizzaLocalita } from './ncc-locality-resolver.service.js';

// NCC_SICUREZZA_INDIRIZZO_V294A635

export function valutaSicurezzaIndirizzoNcc({ originale, analisi, amministrazione, usaAmministrazione }) {
      // NCC_GEOCODING_SICUREZZA_NOTE_V294A51
      // NCC_GEOCODING_PARENTESI_TERRITORIALI_V294A54
      const analisiBase = usaAmministrazione ? amministrazione.componenti?.analisiBase : null;
      const nomiTerritoriali = new Set([amministrazione.comune, amministrazione.localita?.nome].filter(Boolean).map(normalizzaLocalita));
      const noteResidue = usaAmministrazione ? amministrazione.noteResidue ?? [] : [];
      const riferimentiSicuri = new Set((usaAmministrazione ? amministrazione.componenti?.riferimentiParentetici ?? [] : []).filter(n => nomiTerritoriali.has(normalizzaLocalita(n)) && !noteResidue.some(r => normalizzaLocalita(r) === normalizzaLocalita(n))).map(normalizzaLocalita));
      const senzaParentesiTerritoriali = testo => String(testo ?? '').replace(/\(([^()]+)\)/g, (intero, nome) => riferimentiSicuri.has(normalizzaLocalita(nome)) ? ' ' : intero);
      const analisiRivalutata = riferimentiSicuri.size ? analizzaIndirizzoNcc(senzaParentesiTerritoriali(originale)) : analisi;
      const baseRivalutata = riferimentiSicuri.size && analisiBase ? analizzaIndirizzoNcc(senzaParentesiTerritoriali(analisiBase.originale)) : analisiBase;
      const noteSicurezza = [...new Set([...(analisi.note ?? []), ...(analisiBase?.note ?? [])].filter(n => !riferimentiSicuri.has(normalizzaLocalita(n))).concat(noteResidue, analisiRivalutata.note ?? [], baseRivalutata?.note ?? []))];
      const alternativeSicurezza = [...new Set([...(analisi.alternative ?? []), ...(analisiBase?.alternative ?? []), ...(analisiRivalutata.alternative ?? []), ...(baseRivalutata?.alternative ?? [])])];
      const contieneAmbiguita = Boolean(analisiRivalutata.ambiguo || baseRivalutata?.ambiguo || (usaAmministrazione && (noteSicurezza.length > 0 || alternativeSicurezza.length > 1)));
      const analisiSicurezza = { ...analisi, civico: usaAmministrazione ? amministrazione.civico : analisi.civico, ambiguo: contieneAmbiguita, note: noteSicurezza, alternative: alternativeSicurezza, puntoInteresse: analisiBase?.puntoInteresse ?? analisi.puntoInteresse };

      // NCC_GEOCODING_SICUREZZA_POI_V294A52
      const strutturaDaConfermare = Boolean(usaAmministrazione && analisiSicurezza.puntoInteresse && analisiSicurezza.puntoInteresse !== amministrazione.indirizzoBase);

  return { contieneAmbiguita, analisiSicurezza, strutturaDaConfermare };
}
