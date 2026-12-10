import test from 'node:test';
import assert from 'node:assert/strict';
import {canTransition,deliveryState} from '../../services/today/production-policy.js';
test('production roles and transitions',()=>{
 assert.equal(canTransition('produzione','confermato','in_produzione','ritiro'),true);
 assert.equal(canTransition('produzione','ricevuto','confermato','ritiro'),false);
 assert.equal(canTransition('consegne','pronto','completato','ritiro'),true);
 assert.equal(canTransition('consegne','pronto','completato','domicilio'),false);
 assert.equal(canTransition('consegne','pronto','in_consegna','ritiro'),false);
 assert.equal(canTransition('titolare','confermato','annullato','ritiro',true),false);
 assert.equal(canTransition('titolare','completato','pronto','ritiro'),false);
 assert.equal(canTransition('cliente','confermato','pronto','ritiro'),false);
 assert.equal(deliveryState('completato'),'consegnato');
});
