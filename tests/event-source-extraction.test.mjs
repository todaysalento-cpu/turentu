import {test} from 'node:test';
import assert from 'node:assert/strict';
import {estraiEventiFonteWeb} from '../services/eventi/sources/event-source-discovery.js';

const base = 'https://calendario.example';
const card = (date, slug, title) =>
    `<article><h2><a href="/eventi/${slug}">${title}</a></h2>
      <time datetime="${date}"></time><span class="event-city">Lecce</span></article>`;
const fixture = pages => () => ({
    readPage:async url => {
        if (!Object.hasOwn(pages,url)) throw new Error('HTTP 404');
        return pages[url];
    }
});

test('estrae schede HTML e paginazione preservando date e dettagli',async()=>{
    const result = await estraiEventiFonteWeb('calendario.example',[base+'/eventi'],{
        network:fixture({
            [base+'/eventi']:`<link rel="next" href="/eventi?page=2"><main>
                ${card('2032-05-01T22:00','tour','Tour')}${card('2032-05-02T22:00','tour','Tour')}</main>`,
            [base+'/eventi?page=2']:`<main>${card('2032-06-02','festival','Festival')}</main>`,
            [base+'/eventi/tour']:`<script type="application/ld+json">
                {"@type":"MusicEvent","name":"Tour","startDate":"2032-05-01T22:00",
                "location":{"name":"Teatro","address":{"addressLocality":"Lecce"}},
                "image":"/locandina.jpg"}</script>`
        })
    });
    assert.equal(result.schede.length,3);
    const first = result.schede.find(evento=>evento.data==='2032-05-01T22:00');
    assert.equal(first.sede,'Teatro');
    assert.equal(first.immagine,base+'/locandina.jpg');
    assert.equal(result.schede.filter(evento=>evento.titolo==='Tour').length,2);
});

test('distingue una pagina dinamica leggibile da una fonte irraggiungibile',async()=>{
    const url = base+'/eventi';
    const result = await estraiEventiFonteWeb('calendario.example',[url],{
        network:fixture({[url]:'<div id="root"></div><script src="/app.js"></script>'})
    });
    assert.equal(result.schede.length,0);
    assert.equal(result.pagine[0].dinamica,true);
    await assert.rejects(estraiEventiFonteWeb('calendario.example',[url],{
        network:fixture({})
    }),{message:'FONTE_WEB_NON_LEGGIBILE'});
});

test('conserva le fonti Brave oltre il limite di analisi immediata',async()=>{
    const {discoverEventSources}=await import('../services/eventi/sources/event-source-discovery.js');
    const urls=Array.from({length:20},(_,index)=>'https://fonte'+index+'.example/eventi');
    let lette=0;
    const fonti=await discoverEventSources('eventi Puglia',{
        db:{query:async()=>({rows:[]})},key:'test',budget:{maxAnalyzed:18},
        fetchWeb:async()=>new Response(JSON.stringify({web:{results:urls.map(url=>({url,title:'Eventi Puglia'}))}})),
        network:()=>({readPage:async()=>{lette++;return '<main></main>';}})
    });
    assert.equal(fonti.length,20);
    assert.equal(lette,18);
    assert.equal(fonti.filter(fonte=>fonte.pagine[0].leggibile===null).length,2);
});

 test('discovery pagina Brave e interrompe le richieste dopo 429',async()=>{
    const {discoverEventSources}=await import('../services/eventi/sources/event-source-discovery.js');
    const offsets=[];
    const fonti=await discoverEventSources('eventi Puglia',{
        db:{query:async()=>({rows:[]})},key:'test',budget:{maxAnalyzed:1,maxRequests:12},
        fetchWeb:async url=>{
            const offset=url.searchParams.get('offset'); offsets.push(offset);
            if(offsets.length===11) return new Response('',{status:429});
            return new Response(JSON.stringify({web:{results:[{url:`https://fonte${offset}.example/eventi`,title:'Eventi Puglia'}]}}));
        },
        network:()=>({readPage:async()=>'<main></main>'})
    });
    assert.equal(offsets.length,11);
    assert.ok(offsets.includes('1'));
    assert.equal(fonti.length,2);
});

test('crawler segue sitemap index e ignora domini esterni', async()=>{
    const maps=[];
    const result=await estraiEventiFonteWeb('calendario.example',[base+'/eventi'],{
        network:()=>({
            readPage:async url=>url===base+'/eventi' ? '<main></main>' : `<main>${card('2032-05-01','tour','Tour')}</main>`,
            readSitemap:async url=>{
                maps.push(url);
                return url.endsWith('/sitemap.xml') ? `<sitemapindex><sitemap><loc>${base}/events.xml</loc></sitemap><sitemap><loc>https://other.example/map.xml</loc></sitemap></sitemapindex>` : `<urlset><url><loc>${base}/eventi/tour</loc></url><url><loc>https://other.example/eventi/test</loc></url></urlset>`;
            }
        })
    });
    assert.deepEqual(maps,[base+'/sitemap.xml',base+'/events.xml']);
    assert.equal(result.schede.length,1);
    assert.ok(result.pagine.every(page=>page.url.startsWith(base+'/')));
});


test('fallback HTML italiano: schede e tabelle con date esplicite',async()=>{
    const url=base+'/eventi';
    const result=await estraiEventiFonteWeb('calendario.example',[url],{network:fixture({[url]:`<main>
      <article><h2><a href="/eventi/jazz">Jazz</a></h2><p>12 maggio 2032 ore 21:30</p><span class="comune">Lecce</span><img data-lazy-src="/jazz.jpg"></article>
      <table><tr><td><a href="/eventi/teatro">Teatro</a></td><td>13/05/2032</td></tr></table>
      <article><h2><a href="/eventi/errore">Errore</a></h2><p>31 febbraio 2032</p></article>
      <article><h2><a href="/eventi/intervallo">Intervallo</a></h2><p>dal 12 al 14 maggio 2032</p></article>
      <article><h2><a href="/eventi/senza-anno">Senza anno</a></h2><p>12 maggio</p></article>
      </main>`})});
    assert.equal(result.schede.length,2);
    const jazz=result.schede.find(e=>e.titolo==='Jazz');
    assert.equal(jazz.data,'2032-05-12T21:30');
    assert.equal(jazz.comune,'Lecce');
    assert.equal(jazz.immagine,base+'/jazz.jpg');
    assert.equal(result.schede.find(e=>e.titolo==='Teatro').data,'2032-05-13');
});
