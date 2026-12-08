import test from 'node:test';
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import {variantiImmagineEvento} from '../services/eventi/event-image-web.service.js';
const extract=(html,selector='img')=>{const $=cheerio.load(html);return variantiImmagineEvento($,$(selector)[0]);};
test('Responsive picture e alta risoluzione', () => {
    assert.deepEqual(
        extract('<picture><source srcset="poster-400.jpg 400w, poster-1200.jpg 1200w"><img src="poster-200.jpg"></picture>'),
        ['poster-1200.jpg', 'poster-400.jpg', 'poster-200.jpg']
    );
});

test('Lazy loading senza placeholder', () => {
    assert.deepEqual(
        extract('<img src="placeholder.jpg" data-src="locandina.jpg" data-srcset="locandina-hd.jpg 1600w">'),
        ['locandina-hd.jpg', 'locandina.jpg']
    );
});

test('Estrazione CSS background-image', () => {
    assert.deepEqual(
        extract('<div style="background-image:url(locandina-hd.jpg)"></div>', 'div'),
        ['locandina-hd.jpg']
    );
});

test('Deduplicazione ed esclusione loghi e banner', () => {
    assert.deepEqual(
        extract('<img src="poster.jpg" data-src="poster.jpg" srcset="logo.jpg 2000w, poster.jpg 1200w, banner.jpg 1600w">'),
        ['poster.jpg']
    );
});