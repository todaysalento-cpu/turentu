import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCommercialEligibility as evaluate } from '../services/production-guard/production-guard.service.js';
const valid = { documents_approved:true, operator_type: 'autista', operator_deleted_at: null, operator_mode: 'flotta', operator_environment: 'produzione', vehicle_environment: 'produzione', commercial_enabled: true, vehicle_status: 'attivo', verification_status: 'verificato', license_number: 'TEST-NCC-001', license_city: 'Lecce' };
test('Operatore e veicolo autorizzati', () => assert.equal(evaluate(valid).allowed, true));
test('Veicolo inesistente', () => assert.equal(evaluate(null).allowed, false));
const cases = [['Operatore TEST', {operator_environment:'test'}],['Veicolo TEST', {vehicle_environment:'test'}],['Operatore non classificato', {operator_environment:'non_classificato'}],['Veicolo non classificato', {vehicle_environment:'non_classificato'}],['Commerciale disabilitato', {commercial_enabled:false}],['Operatore eliminato', {operator_deleted_at:new Date()}],['Operatore cliente', {operator_type:'cliente'}],['Modalita assente', {operator_mode:null}],['Veicolo sospeso', {vehicle_status:'sospeso'}],['Veicolo eliminato', {vehicle_status:'eliminato'}],['Stato assente', {vehicle_status:null}],['Verifica assente', {verification_status:null}],['Licenza assente', {license_number:null}],['Comune licenza assente', {license_city:''}]];
for (const [name, patch] of cases) test(name, () => assert.equal(evaluate({...valid,...patch}).allowed,false));
