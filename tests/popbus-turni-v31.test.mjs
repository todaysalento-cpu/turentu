import test from 'node:test'
import assert from 'node:assert/strict'
import { turno } from '../popbus.mjs'
const t=Date.parse('2027-01-06T10:00:00Z')
const day={start:'2026-11-19 00:00:00+00',fine:'2026-11-19 23:59:00+00',giorni_esclusi:[]}
for(const [name,row,want] of [
 ['407 PostgreSQL',day,true],
 ['407 ISO',{start:'2026-11-19T00:00:00.000Z',fine:'2026-11-19T23:59:00.000Z'},true],
 ['senza fuso',{start:'2026-11-19 09:00:00',fine:'2026-11-19 13:00:00'},true],
 ['orario semplice',{start:'11:00',fine:'12:00'},true],
 ['fuori turno',{...day,fine:'2026-11-19 10:30:00'},false],
 ['chiusura',{...day,giorni_esclusi:[3]},false],
 ['assenza',{...day,inattivita:[{start:'2027-01-06T10:20Z',fine:'2027-01-06T11:00Z'}]},false],
 ['errore',{...day,start:'25:00'},false],
 ['sospeso',{...day,disponibile:false},false]
])test(name,()=>assert.equal(turno(row,t,t+3600000),want))
