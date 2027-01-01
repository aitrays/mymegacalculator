const fs = require('fs');
const path = require('path');

const root = __dirname;
const failures = [];
const warnings = [];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '.git' || entry.name === 'node_modules') return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function check(condition, message) {
  if (!condition) failures.push(message);
}

const htmlFiles = walk(root).filter((file) => file.endsWith('.html'));
const canonicalByPath = new Map();

for (const file of htmlFiles) {
  const rel = path.relative(root, file);
  const html = fs.readFileSync(file, 'utf8');

  const descriptions = html.match(/<meta\b[^>]*\bname=["']description["'][^>]*>/gi) || [];
  check(descriptions.length === 1, `${rel}: expected one meta description, found ${descriptions.length}`);
  check(/<meta\b[^>]*\bname=["']referrer["'][^>]*\bcontent=["']strict-origin-when-cross-origin["']/i.test(html)
    || /<meta\b[^>]*\bcontent=["']strict-origin-when-cross-origin["'][^>]*\bname=["']referrer["']/i.test(html),
  `${rel}: missing meta referrer strict-origin-when-cross-origin`);

  const canonical = html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["']/i)
    || html.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']canonical["']/i);
  if (rel !== '404.html') {
    check(Boolean(canonical), `${rel}: missing canonical`);
    if (canonical) {
      check(canonical[1].startsWith('https://mymegacalculator.com'), `${rel}: canonical is not absolute`);
      check(!canonical[1].endsWith('.html'), `${rel}: canonical ends in .html`);
      canonicalByPath.set(new URL(canonical[1]).pathname, rel);
    }
  }

  // FAQ schema must describe the visible FAQ verbatim (audit H9): at most one
  // FAQPage node per page (including inside @graph), and every schema question
  // and answer must appear in the visible text after normalization.
  const decodeEntities = (text) => text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
  const normalizeText = (text) => decodeEntities(String(text || '').replace(/<[^>]+>/g, ' '))
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const visibleText = normalizeText(html
    .replace(/<head\b[\s\S]*?<\/head>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<header\b[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, ' '));
  let faqPages = 0;
  const collectFaq = (node) => {
    if (Array.isArray(node)) { node.forEach(collectFaq); return; }
    if (!node || typeof node !== 'object') return;
    if (node['@type'] === 'FAQPage') {
      faqPages += 1;
      const entities = Array.isArray(node.mainEntity) ? node.mainEntity : [node.mainEntity].filter(Boolean);
      for (const entity of entities) {
        const question = normalizeText(entity && entity.name);
        const answer = normalizeText(entity && entity.acceptedAnswer && entity.acceptedAnswer.text);
        check(Boolean(question) && visibleText.includes(question),
          `${rel}: FAQ schema question not visible verbatim: ${entity && entity.name}`);
        check(Boolean(answer) && visibleText.includes(answer),
          `${rel}: FAQ schema answer not visible verbatim for: ${entity && entity.name}`);
      }
    }
    Object.values(node).forEach(collectFaq);
  };
  for (const match of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      collectFaq(JSON.parse(match[1]));
    } catch (error) {
      failures.push(`${rel}: invalid JSON-LD (${error.message})`);
    }
  }
  check(faqPages <= 1, `${rel}: duplicate FAQPage schema (${faqPages})`);

  const faqHeadings = html.match(/<h2\b[^>]*>\s*(?:Frequently Asked Questions|الأسئلة الشائعة|أسئلة شائعة)/gi) || [];
  check(faqHeadings.length <= 1, `${rel}: duplicate visible FAQ sections (${faqHeadings.length})`);

  const visibleHtml = html.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  check(!/\\(?:frac|text|mathbf|times|div|ge)\b/.test(visibleHtml), `${rel}: raw LaTeX remains visible`);
}

function localFileExists(urlPath) {
  const rel = decodeURIComponent(urlPath).replace(/^\//, '');
  if (!rel) return fs.existsSync(path.join(root, 'index.html'));
  return fs.existsSync(path.join(root, rel))
    || fs.existsSync(path.join(root, `${rel}.html`))
    || fs.existsSync(path.join(root, rel, 'index.html'));
}

for (const file of htmlFiles) {
  const rel = path.relative(root, file);
  const html = fs.readFileSync(file, 'utf8');
  for (const match of html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)) {
    const href = match[1];
    if (/^(#|mailto:|tel:|javascript:|data:)/i.test(href)) continue;
    const url = new URL(href, `https://mymegacalculator.com/${rel}`);
    if (url.hostname !== 'mymegacalculator.com') continue;
    if (/\.(css|js|xml|ico|svg|png|jpe?g|webp|txt)$/i.test(url.pathname)) continue;
    check(localFileExists(url.pathname), `${rel}: broken internal link ${href}`);
    check(!url.pathname.endsWith('.html'), `${rel}: non-canonical .html internal link ${href}`);
    check(url.pathname !== '/ar/categories/morocco', `${rel}: internal link to noindex duplicate /ar/categories/morocco`);
  }
}

const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
check(new Set(sitemapUrls).size === sitemapUrls.length, 'sitemap.xml: duplicate URLs');
for (const url of sitemapUrls) {
  check(url.startsWith('https://mymegacalculator.com'), `sitemap.xml: non-canonical host ${url}`);
  check(!url.endsWith('.html'), `sitemap.xml: .html URL ${url}`);
  check(localFileExists(new URL(url).pathname), `sitemap.xml: missing local page ${url}`);
}
for (const match of sitemap.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)) {
  check(/^\d{4}-\d{2}-\d{2}$/.test(match[1]), `sitemap.xml: invalid lastmod ${match[1]}`);
}
check(!/<changefreq>/.test(sitemap), 'sitemap.xml: changefreq should be removed');
check(!/<priority>/.test(sitemap), 'sitemap.xml: priority should be removed');
check((sitemap.match(/<lastmod>/g) || []).length < sitemapUrls.length,
  'sitemap.xml: lastmod should be limited to materially changed pages, not set on every URL');

// Trust / AdSense-readiness checks: no fabricated identity, placeholder contact,
// unsupported ratings, or absolute privacy/advertising claims.
const bannedTrustPhrases = [
  'Alex Morgan',
  'john@example.com',
  'aggregateRating',
  'AggregateRating',
  'never store, track, or sell',
  'without registration or ads',
  'manually created by the founder',
  'does not use AI-generated',
  'engineers, designers, and math enthusiasts',
  'years of experience building web applications',
  'thoroughly tested against known mathematical standards',
  'Clinical & Epidemiological Health Guide',
  'exhaustive medical',
  // Arabic absolute privacy/accuracy/medical claims (audit H8)
  'لا نخزن أو نسجل أو نتتبع',
  'لا نخزن، نسجل، أو نتتبع',
  'لا نسجل أو نخزن أي بيانات شخصية',
  'ولا نخزن أي بيانات شخصية',
  'أقصى درجات الدقة',
  'أعلى مستويات الدقة',
  'دليل طبي وسريري معتمد',
  'مبرمجة يدوياً ومختبرة',
  'لا تغادر جهازك أبداً',
  'الخصوصية والأمان الكاملين',
];
for (const file of htmlFiles) {
  const rel = path.relative(root, file);
  const html = fs.readFileSync(file, 'utf8');
  for (const phrase of bannedTrustPhrases) {
    check(!html.includes(phrase), `${rel}: banned trust claim remains: ${phrase}`);
  }
  check(!/"@type"\s*:\s*"Person"/.test(html), `${rel}: Person schema remains; publisher should be Organization`);
}
const llms = fs.readFileSync(path.join(root, 'llms.txt'), 'utf8');
for (const phrase of bannedTrustPhrases) {
  check(!llms.includes(phrase), `llms.txt: banned trust claim remains: ${phrase}`);
}
for (const authorFile of ['author-alex-morgan.html', 'ar/author-alex-morgan.html']) {
  const html = fs.readFileSync(path.join(root, authorFile), 'utf8');
  check(html.includes('"@type":"Organization"') || html.includes('"@type": "Organization"'),
    `${authorFile}: publisher schema should be Organization`);
  check(!html.includes('Alex Morgan'), `${authorFile}: former persona name remains`);
}

// Sitemap/noindex consistency: indexable sitemap pages must not be noindex,
// and noindex canonical pages must not be submitted in the sitemap.
const sitemapPathSet = new Set(sitemapUrls.map((url) => new URL(url).pathname));
for (const file of htmlFiles) {
  const rel = path.relative(root, file);
  if (rel === '404.html') continue;
  const html = fs.readFileSync(file, 'utf8');
  const canonical = html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["']/i)
    || html.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']canonical["']/i);
  if (!canonical) continue;
  const pathname = new URL(canonical[1]).pathname;
  const robots = html.match(/<meta\b[^>]*\bname=["']robots["'][^>]*\bcontent=["']([^"']+)["']/i)
    || html.match(/<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']robots["']/i);
  const noindex = Boolean(robots && /noindex/i.test(robots[1]));
  if (noindex && canonicalByPath.get(pathname) === rel) {
    check(!sitemapPathSet.has(pathname), `${rel}: noindex page is in sitemap (${pathname})`);
  }
}
for (const url of sitemapUrls) {
  const pathname = new URL(url).pathname;
  const rel = canonicalByPath.get(pathname);
  check(Boolean(rel), `sitemap.xml: no canonical page found for ${url}`);
  if (rel) {
    const html = fs.readFileSync(path.join(root, rel), 'utf8');
    check(!/<meta\b[^>]*\bname=["']robots["'][^>]*\bcontent=["'][^"']*noindex/i.test(html)
      && !/<meta\b[^>]*\bcontent=["'][^"']*noindex[^"']*["'][^>]*\bname=["']robots["']/i.test(html),
    `sitemap.xml: sitemap URL is noindex (${url})`);
  }
}

for (const required of ['calculators.html', 'ar/calculators.html', 'countries/morocco/index.html', 'images/og-bmi-calculator.jpg']) {
  check(fs.existsSync(path.join(root, required)), `missing ${required}`);
}

const tileEn = fs.readFileSync(path.join(root, 'tile-calculator.html'), 'utf8');
const tileAr = fs.readFileSync(path.join(root, 'ar/tile-calculator.html'), 'utf8');
for (const [name, html] of [['tile EN', tileEn], ['tile AR', tileAr]]) {
  for (const id of ['tilesPerBox', 'pricePerBox', 'boxesResult', 'tileCostResult']) {
    check(html.includes(`id="${id}"`), `${name}: missing #${id}`);
  }
}

const notFound = fs.readFileSync(path.join(root, '404.html'), 'utf8');
check(notFound.includes('directoryPaths') && notFound.includes('window.location.replace'),
  '404.html: canonical-variant redirect logic missing');

// Hreflang reciprocity: every indexable page declares itself, its counterpart
// (when one is declared), and x-default; declared counterparts must declare back.
{
  const norm = (p) => (p.length > 1 ? p.replace(/\/$/, '') : p);
  const pages = new Map(); // normalized canonical pathname -> {rel, noindex, hreflang: Map lang->pathname}
  for (const file of htmlFiles) {
    const rel = path.relative(root, file);
    if (rel === '404.html') continue;
    const html = fs.readFileSync(file, 'utf8');
    const canonical = html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["']/i)
      || html.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']canonical["']/i);
    if (!canonical) continue;
    const robots = html.match(/<meta\b[^>]*\bname=["']robots["'][^>]*\bcontent=["']([^"']+)["']/i)
      || html.match(/<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']robots["']/i);
    const hreflang = new Map();
    for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
      if (!/\brel=["']alternate["']/i.test(tag)) continue;
      const lang = tag.match(/\bhreflang=["']([^"']+)["']/i);
      const href = tag.match(/\bhref=["']([^"']+)["']/i);
      if (lang && href) hreflang.set(lang[1], norm(new URL(href[1]).pathname));
    }
    pages.set(norm(new URL(canonical[1]).pathname), {
      rel,
      noindex: Boolean(robots && /noindex/i.test(robots[1])),
      hreflang,
    });
  }
  for (const [pathname, page] of pages) {
    if (page.noindex) continue;
    check(page.hreflang.size > 0, `${page.rel}: indexable page has no hreflang`);
    check([...page.hreflang.values()].includes(pathname),
      `${page.rel}: hreflang does not declare itself (${pathname})`);
    check(page.hreflang.has('x-default'), `${page.rel}: hreflang missing x-default`);
    for (const [lang, target] of page.hreflang) {
      if (lang === 'x-default') continue;
      const targetPage = pages.get(target);
      check(Boolean(targetPage), `${page.rel}: hreflang ${lang} target not found (${target})`);
      if (!targetPage) continue;
      check(!targetPage.noindex, `${page.rel}: hreflang ${lang} points to noindex page (${target})`);
      check([...targetPage.hreflang.values()].includes(pathname),
        `${page.rel}: hreflang not reciprocal, ${targetPage.rel} does not declare ${pathname} back`);
    }
  }
}

// Calculator acceptance examples (formula-level; browser interaction is checked separately).
const bmi = (kg, cm) => kg / ((cm / 100) ** 2);
check(bmi(70, 175).toFixed(1) === '22.9', 'BMI 175cm/70kg should be 22.9');
check(bmi(90, 180).toFixed(1) === '27.8', 'BMI 180cm/90kg should be 27.8');
check((20 / 100) * 150 === 30, '20% of 150 should be 30');
check(((120 - 80) / 80) * 100 === 50, '80 to 120 should be +50%');
const monthlyRate = 0.065 / 12;
const loanPayment = 250000 * monthlyRate / (1 - (1 + monthlyRate) ** -360);
check(loanPayment.toFixed(2) === '1580.17', `loan payment should be 1580.17, got ${loanPayment.toFixed(2)}`);
const tiles = Math.ceil((20 / 0.36) * 1.10);
check(tiles === 62, `tile example should be 62, got ${tiles}`);
check(Math.ceil(tiles / 4) === 16, '62 tiles at 4 per box should require 16 boxes');
check(Math.ceil(tiles / 4) * 25 === 400, '16 boxes at 25 should cost 400');

if (warnings.length) console.warn(warnings.join('\n'));
if (failures.length) {
  console.error(`FAIL (${failures.length})`);
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`PASS: ${htmlFiles.length} HTML files, ${sitemapUrls.length} sitemap URLs, calculator examples OK`);
