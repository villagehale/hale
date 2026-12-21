/**
 * Homepage responsive regression for every locale the site defines.
 *
 * Not part of `pnpm test` (that lane does not install a browser). Run it
 * against a local site:
 *
 *   NEXT_PUBLIC_HALE_SMS_NUMBER=+16462352164 pnpm --filter @hale/site dev
 *   pnpm --filter @hale/site test:layout
 *
 * SHOT_DIR=/tmp/layout-after writes an above-the-fold screenshot per locale
 * and width. BASE_URL overrides http://localhost:3001.
 */
import { mkdirSync } from 'node:fs';
import playwright from 'playwright';

const { chromium } = playwright;
const base = process.env.BASE_URL ?? 'http://localhost:3001';
const shotDir = process.env.SHOT_DIR;
if (shotDir) mkdirSync(shotDir, { recursive: true });

const widths = [1440, 1200, 1024, 850, 768, 390];
const locales = [
  ['en', '/'],
  ['fr', '/fr'],
  ['zh', '/zh'],
];

const PUNCT = /^[。，、．.!?？！；;：:]+$/;

const browser = await chromium.launch({ headless: true });
const failures = [];

for (const [locale, path] of locales) {
  for (const width of widths) {
    const context = await browser.newContext({
      viewport: { width, height: width < 500 ? 844 : 1000 },
      deviceScaleFactor: 1,
    });
    await context.addInitScript(() => localStorage.setItem('hale-site-consent', 'granted'));
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const response = await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
    if (!response || !response.ok()) {
      failures.push(`${locale} ${width}: page responded ${response?.status() ?? 'nothing'}`);
      await context.close();
      continue;
    }
    await page.evaluate(() => document.fonts.ready);
    const report = await page.evaluate(({ punct }) => {
      const intersects = (a, b) =>
        Boolean(a && b && a.width >= 2 && b.width >= 2 && a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1);
      const inside = (inner, outer) => inner.left >= outer.left - 2 && inner.right <= outer.right + 2;
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const problems = [];
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      if (overflow > 1) problems.push(`page is ${overflow}px wider than the viewport`);

      const h1 = box(document.querySelector('.hero h1'));
      const sub = box(document.querySelector('.hero .sub'));
      const cta = box(document.querySelector('.hero .cta-row'));
      const loop = box(document.querySelector('.hero .loop'));
      const targets = [
        ['headline', h1],
        ['subhead', sub],
        ['actions', cta],
        ['steps', loop],
      ];
      for (const art of [document.querySelector('.cal'), document.querySelector('.phone')]) {
        const ar = box(art);
        for (const [name, target] of targets) {
          if (intersects(ar, target)) problems.push(`${art.className} overlaps the ${name}`);
        }
      }

      for (const li of document.querySelectorAll('.loop li')) {
        const outer = box(li);
        for (const kid of li.querySelectorAll('b, small')) {
          const inner = box(kid);
          if (inner && outer && !inside(inner, outer)) {
            const text = (kid.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 32);
            problems.push(`step text “${text}” leaves its column`);
          }
        }
      }

      for (const tier of document.querySelectorAll('.hs-tier')) {
        const outer = box(tier);
        for (const span of tier.querySelectorAll('.hs-checks li > span, .hs-tier-body')) {
          const inner = box(span);
          if (inner && outer && !inside(inner, outer)) {
            const text = (span.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 32);
            problems.push(`pricing text “${text}” leaves its card`);
          }
        }
      }

      const lead = document.querySelector('.h1-lead');
      const name = document.querySelector('.h1-name');
      if (!lead || !name) problems.push('hero lines are missing');
      else {
        if (lead.getClientRects().length !== 1) problems.push('hero lead wraps');
        if (name.getClientRects().length !== 1) problems.push('hero highlight wraps');
      }

      const punctRe = new RegExp(punct);
      const latin = /[A-Za-zÀ-ÿ]/;
      const nodes = document.querySelectorAll('h1, h2, h3, p, b, small, span, a, button');
      for (const el of nodes) {
        if (el.closest('.chat-gallery, .cal, .phone, .im-chat')) continue;
        let parent = el;
        let scrolled = false;
        while (parent && parent !== document.body) {
          const ox = getComputedStyle(parent).overflowX;
          if (ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip') {
            scrolled = true;
            break;
          }
          parent = parent.parentElement;
        }
        if (scrolled) continue;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const node = [...el.childNodes].find((child) => child.nodeType === 3 && child.data.trim());
        if (!node) continue;
        const range = document.createRange();
        const placed = [];
        let line = 0;
        let lastTop = null;
        for (let i = 0; i < node.length; i++) {
          const ch = node.data[i];
          if (/\s/.test(ch)) continue;
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const rect = range.getClientRects()[0];
          if (!rect || rect.width === 0) continue;
          if (lastTop !== null && Math.abs(rect.top - lastTop) > 2) line += 1;
          lastTop = rect.top;
          placed.push({ ch, line, i });
        }
        const rows = [];
        for (const item of placed) {
          if (!rows[item.line]) rows[item.line] = '';
          rows[item.line] += item.ch;
        }
        for (const row of rows) {
          if (row && punctRe.test(row)) {
            problems.push(`punctuation sits on its own line: “${row}”`);
            break;
          }
          if (row && /^[。，、]/.test(row)) {
            problems.push(`line starts with punctuation: “${row.slice(0, 12)}”`);
            break;
          }
        }
        for (let k = 1; k < placed.length; k++) {
          const prev = placed[k - 1];
          const next = placed[k];
          if (next.line === prev.line || next.i !== prev.i + 1) continue;
          if (latin.test(prev.ch) && latin.test(next.ch)) {
            const text = (node.data || '').replace(/\s+/g, ' ').trim().slice(0, 40);
            problems.push(`a word splits in “${text}”`);
            break;
          }
        }
        if (problems.length > 12) break;
      }
      return problems;
    }, { punct: PUNCT.source });

    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/${locale}-${width}-fold.png` });
    }
    if (report.length) {
      failures.push(`${locale} ${width}: ${report.join('; ')}`);
      console.info('FAIL', locale, width);
      for (const item of report) console.info('  ', item);
    } else {
      console.info('ok', locale, width);
    }
    await context.close();
  }
}

await browser.close();
if (failures.length) {
  console.error(`\n${failures.length} layout failure(s)`);
  process.exit(1);
}
console.info('\nall locales and widths passed');
