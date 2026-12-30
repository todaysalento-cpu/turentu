import test from 'node:test';
import assert from 'node:assert/strict';
import {renderApiMonitor} from '../services/google-api/api-monitor-view.js';
test('monitor renders separate currencies and escapes stored labels',()=>{
 const html=renderApiMonitor({asOf:'<script>',google:{mode:'enforce',reservedEur:1.25,budgetMonthlyEur:20,projectionEur:3.75,month:{'caller:<script>:authorized_requests':1}},geoapify:{mode:'enforce',reservedCredits:10,budgetMonthlyCredits:100,projectionCredits:30}});
 assert.match(html,/Google Maps Platform/);assert.match(html,/Geoapify/);
 assert.match(html,/1,25/);assert.match(html,/10 crediti/);assert.doesNotMatch(html,/<script>/);
 assert.match(html,/&lt;script&gt;/);
});
