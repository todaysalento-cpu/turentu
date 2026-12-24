import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const requireMobile=createRequire('D:/applicazioni/my-app/package.json');
const ts=requireMobile('typescript');
const base=new URL('./mobile/feature/booking-flow/',import.meta.url);
const cardId='virtual_pop_catalogo_1234567890abcdef_standard';
const date=new Date(Date.now()+72*3600000).toISOString();
const quote={id:cardId,tipo:'pop-bus',livello_popbus:'L2',wallet_popbus_eligible:true,
 fermate_catalogo_prenotabili:true,punti_da_confermare:true,prezzo:25,prezzo_massimo_popbus:35,
 start_datetime:date,posti_richiesti:1,origine:{lat:40,lon:18},destinazione:{lat:40.6,lon:17.9},
 origine_nodo_territoriale_id:1,destinazione_nodo_territoriale_id:2,
 fermate_pixel_popbus:{salita:{nome:'Maglie',lat:40.1,lon:18.1,fermata_id:'421'},discesa:{nome:'Brindisi',lat:40.6,lon:17.9,fermata_id:'535'}}};
const noop=()=>{};
function load(rel,require,extra={}){
 const input=readFileSync(new URL(rel,base),'utf8'),mod={exports:{}};
 const out=ts.transpileModule(input,{fileName:rel,compilerOptions:{jsx:ts.JsxEmit.React,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
 vm.runInNewContext(out,{require,module:mod,exports:mod.exports,console,Intl,Date,process:{env:{EXPO_PUBLIC_API_URL:'https://test.invalid'}},AbortController,setTimeout,clearTimeout,...extra});
 return mod.exports;
}
const copy=load('hooks/payment-success-copy.ts',()=>({}));
const walletResponse={creditoRiservato:true,pagatoConWallet:false,clientSecret:null,requestId:'token-1',importoAutorizzato:35,
 pending:[{id:1,cliente_id:1,request_id:'token-1',payment_intent_id:'popbus_hold:token-1',stato:'in_attesa',prezzo:'25',prezzo_massimo_autorizzato:'35',conferma_entro:date}]};
test('payment copy identifies hold, capture and private/card semantics',()=>{
 const held=copy.paymentSuccessCopy(quote,{method:'wallet_hold',amount:25,confirmationDeadline:date});
 assert.match(held.message,/Credito riservato/);assert.match(held.message,/liberato/);
 assert.doesNotMatch(held.message,/utilizzato dal tuo portafoglio/);
 assert.match(copy.paymentSuccessCopy(quote,{method:'wallet_hold_captured',amount:25}).title,/contabilizzata/);
 assert.match(copy.paymentSuccessCopy(quote,{method:'card',amount:25}).message,/carta/);
});
test('checkout screen Wallet selectable only on explicit server capability and sufficient balance',()=>{
 let state,saldo=50,selectedWallet=false,cursor=0;
 const useStore=()=>state;useStore.getState=()=>state;
 const React={createElement:(type,props,...children)=>({type,props:props||{},children}),useState:v=>[cursor++===0?selectedWallet:v,noop],useMemo:f=>f(),useRef:v=>({current:v}),useEffect:noop};
 const rn={View:'View',Text:'Text',TouchableOpacity:'TouchableOpacity',StyleSheet:{create:x=>x},Alert:{alert:noop}};
 const req=n=>n==='react'?React:n==='react-native'?rn:n.includes('SheetScroll')?{ScrollView:'ScrollView'}:
 n.includes('vector-icons')?{MaterialCommunityIcons:'Icon'}:n.includes('booking.store')?{useBookingStore:useStore,pixelSelectionValid:()=>true}:
 n.includes('useBookingPayment')?{useBookingPayment:()=>({loading:false,walletCheckReady:true,walletUnresolved:false,paymentReceipt:{current:null}})}:
 n.includes('WalletContext')?{useWallet:()=>({saldo})}:n.includes('navigation-lock')?{useNavigationLockStore:()=>false}:n.includes('payment-success-copy')?copy:{};
 const Screen=load('components/steps/StepPagamento.tsx',req).default;
 function render(slot){state={selectedIds:[slot.id],selectedSlotsMap:{[slot.id]:slot},fermateCatalogoConfermateSlotId:slot.id};cursor=0;const items=[];
 function walk(n){if(Array.isArray(n))return n.forEach(walk);if(n==null||typeof n==='boolean')return; if(typeof n==='object'){items.push(n);walk(n.children);}else items.push(String(n));}
 walk(Screen({}));return items;}
 let r=render(quote);const wallet=r.find(n=>n.type==='TouchableOpacity'&&n.children.some(c=>JSON.stringify(c).includes('Riserva credito Wallet')));
 assert.ok(wallet);assert.equal(wallet.props.disabled,false);
 assert.doesNotMatch(render({...quote,wallet_popbus_eligible:false}).filter(x=>typeof x==='string').join(' '),/Riserva credito Wallet/);
 saldo=30;r=render(quote);assert.equal(r.find(n=>n.type==='TouchableOpacity'&&n.children.some(c=>JSON.stringify(c).includes('Riserva credito Wallet'))).props.disabled,true);
 saldo=50;selectedWallet=true;r=render(quote);const text=r.filter(x=>typeof x==='string').join(' ');
 assert.match(text,/credito viene riservato nel Wallet/);assert.doesNotMatch(text,/viene preautorizzato sulla carta/);
});
test('mobile API rejects unsupported quote/incorrect receipt and protects wallet hold retry',async()=>{
 let selected=quote,data=walletResponse,sent,attempt,fetchCalls=0;
 const mockStore={viaggioAR:false,selectedSlotsMap:{[cardId]:selected},fermateCatalogoConfermateSlotId:cardId};
 const req=n=>n.includes('async-storage')?{getItem:async()=> 'token'}:n.includes('booking.store')?{useBookingStore:{getState:()=>mockStore},luogoDesideratoValido:()=>false,puntoRaccolta:()=>null}:n.includes('wallet-payment-guard')?{
  getWalletPaymentUserId:async()=> '1',getWalletPaymentAttempt:async()=>attempt,prepareWalletPaymentAttempt:async(userId,body)=>{attempt={key:'test-key',body,userId};return attempt;},assertNoUnresolvedWalletPayment:noop,clearResolvedWalletPayment:async()=>{attempt=null;}}:{};
 const fetch=async(url,options)=>{sent={url,options};fetchCalls++;return {ok:true,text:async()=>JSON.stringify(data),json:async()=>data};};
 const api=load('service/booking.service.ts',req,{fetch});
 const payload={usaWallet:true,type:'privata',prezzo:25,prezzo_massimo_popbus:35,wallet_popbus_max:35,slots:[quote]};
 const good=await api.createPaymentIntent(payload);assert.equal(good.creditoRiservato,true);assert.equal(good.walletVerification.key,'test-key');
 assert.equal(sent.options.headers['Idempotency-Key'],'test-key');assert.equal(JSON.parse(sent.options.body).punti_da_confermare,true);
 data={...walletResponse,pagatoConWallet:true};await assert.rejects(api.createPaymentIntent(payload),/Esito Wallet/);
 data={...walletResponse,pending:[{...walletResponse.pending[0],payment_intent_id:'wallet_token-1'}]};await assert.rejects(api.createPaymentIntent(payload),/Riferimento Wallet/);
 mockStore.selectedSlotsMap[cardId]={...quote,wallet_popbus_eligible:false};const before=fetchCalls;await assert.rejects(api.createPaymentIntent(payload),/non disponibile/);assert.equal(fetchCalls,before);
 mockStore.selectedSlotsMap[cardId]=quote;mockStore.fermateCatalogoConfermateSlotId='other';await assert.rejects(api.createPaymentIntent(payload),/Accetta i punti/);
 mockStore.fermateCatalogoConfermateSlotId=cardId;
 data={stato:'credito_riservato',metodo:'wallet_hold',definitivo:true,idempotencyKey:'test-key',requestId:'token-1',richiestaId:1,importoCents:3500,requestState:'in_attesa',creditoRiservato:true,pagatoConWallet:false,confermaEntro:date};
 const result=await api.recoverWalletPayment();assert.equal(result.data.creditoRiservato,true);assert.equal(sent.options.method,'GET');
 data={...data,importoCents:3600};await assert.rejects(api.recoverWalletPayment(),/non verificabile/);
 data={stato:'credito_rilasciato',idempotencyKey:'test-key',definitivo:true,nuovoPagamentoConsentito:true};
 assert.equal((await api.cancelUnresolvedWalletPayment()).closed,true);assert.equal(attempt,null);
});
