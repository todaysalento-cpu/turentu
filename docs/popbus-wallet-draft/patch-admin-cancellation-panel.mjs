import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {fileURLToPath} from 'node:url';
const folder=process.argv[2];if(!folder)throw Error('specificare una cartella di deploy COPIA; mai la produzione');
const root=path.resolve(folder),original=path.resolve('D:/TURENTU/deploy-admin-rc821');if(root===original||!root.endsWith('deploy-admin-popbus-cancel-dev-v1'))throw Error('solo copia sandbox nominata');
const assets=path.join(root,'assets');const file=path.join(assets,'index-admin-vehicle-rc821.js');const old=fs.readFileSync(file,'utf8');const anchor='n.createElement(F0,{rows:M,panel:N})';assert.equal(old.split(anchor).length,2,'anchor unico');
const next='N.path==="/admin/corse"?n.createElement(PopbusAdminCancelPanel,{React:n,api:Ne,rows:M,token:u.token,refresh:()=>y(_=>_+1),expire:m}):'+anchor;
const overlay=path.join(path.dirname(fileURLToPath(import.meta.url)),'popbus-admin-cancel-panel.mjs');fs.copyFileSync(overlay,path.join(assets,'popbus-admin-cancel-panel.mjs'));
fs.writeFileSync(file,'import {PopbusAdminCancelPanel} from "./popbus-admin-cancel-panel.mjs";\n'+old.replace(anchor,next));
console.log('Pannello aggiunto alla sola copia sandbox. Non pubblicato.');
