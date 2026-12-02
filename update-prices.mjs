import fs from 'node:fs/promises';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const html = await fs.readFile(new URL('index.html', root), 'utf8');
const catalogSource = html.match(/const catalog=(\{.*?\});\s*const confirmed=/s)?.[1];
if (!catalogSource) throw new Error('Katalog in index.html nicht gefunden');
const catalog = vm.runInNewContext(`(${catalogSource})`, Object.create(null), { timeout: 1000 });
const codes = new Set();
for (const [series, entry] of Object.entries(catalog)) {
  for (const size of [48, 55, 65, 77]) {
    if (entry.brand === 'LG') {
      for (const suffix of entry.codes[size]) codes.add(`OLED${size}${suffix}`);
    } else codes.add(`GQ${size}${series}`);
  }
}

const file = new URL('prices.json', root);
let previous = { version: 1, prices: {} };
try { previous = JSON.parse(await fs.readFile(file, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const prices = { ...previous.prices };
const alerts = [];
let removed = 0;
for (const key of Object.keys(prices)) {
  if (!codes.has(key.split('|')[0])) { delete prices[key]; removed++; }
}
const blocked = new Set();
const hosts = { idealo: 'www.idealo.de', amazon: 'www.amazon.de' };
const threshold = 1000;

export function crossedThreshold(wasBelow, newValue, limit = threshold) {
  return Number.isFinite(newValue) && newValue < limit && !wasBelow;
}

export function buildIssue(alerts) {
  const euro = n => new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(n);
  const title = `Preisalarm: ${alerts.length} Angebot${alerts.length === 1 ? '' : 'e'} unter 1.000 €`;
  const lines = alerts.map(a => `- **${a.code} · ${a.shop} · ${euro(a.value)}**${a.firstAlert ? ' (erster Preisalarm)' : a.oldValue === null ? ' (erster geprüfter Preis)' : ` (zuvor ${euro(a.oldValue)})`} — [Angebot prüfen](${a.url})`);
  const body = `Ein neu geprüfter Preis liegt unter 1.000 €.\n\n${lines.join('\n')}\n\nPreise können sich ändern. Versand und Lieferbarkeit beim Händler prüfen.\n`;
  return { title, body };
}

function matches(value, code) {
  const normal = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return normal === code.toUpperCase();
}

function productMatches(product, code) {
  if ([product.sku, product.mpn, product.model].some(v => matches(v, code))) return true;
  const normal = String(product.name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const brand = code.startsWith('OLED') ? 'LG' : 'SAMSUNG';
  return normal.startsWith(brand + code.toUpperCase());
}

function priceNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  let text = value.replace(/[^\d.,]/g, '');
  if (text.includes(',') && text.includes('.')) text = text.lastIndexOf(',') > text.lastIndexOf('.') ? text.replaceAll('.', '').replace(',', '.') : text.replaceAll(',', '');
  else if (text.includes(',')) text = text.replace(',', '.');
  return Number(text);
}

export function extractPrice(page, code, pageUrl = '') {
  const scripts = [...page.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const products = [];
  const groups = [];
  function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const type = node['@type'];
    if (type === 'Product' || (Array.isArray(type) && type.includes('Product'))) products.push(node);
    if (type === 'ProductGroup') groups.push(node);
    for (const [key, value] of Object.entries(node)) if (key !== 'offers') walk(value);
  }
  for (const script of scripts) {
    try { walk(JSON.parse(script[1])); } catch { /* Invalid public JSON-LD is ignored. */ }
  }
  const found = [];
  const groupMatch = groups.some(group => (group.hasVariant || []).some(variant => productMatches(variant, code) && (variant.url === pageUrl || variant['@id'] === pageUrl)));
  for (const product of products) {
    if (!productMatches(product, code) && !(groupMatch && product.offers && product.url === pageUrl)) continue;
    const offers = Array.isArray(product.offers) ? product.offers : [product.offers];
    for (const offer of offers) {
      if (!offer || typeof offer !== 'object' || offer.priceCurrency !== 'EUR') continue;
      const value = priceNumber(offer.price ?? offer.lowPrice);
      if (Number.isFinite(value) && value >= 100 && value <= 30000) found.push(value);
    }
  }
  return found.length ? Math.min(...found) : null;
}

function idealoProductUrl(page, code) {
  for (const match of page.matchAll(/href=["'](https:\/\/www\.idealo\.de\/preisvergleich\/OffersOfProduct\/[^"']+)["']/gi)) {
    const url = match[1].replace(/&amp;/g, '&');
    const slug = url.split('/').pop().split('_-').pop().split('.')[0].toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (slug.includes(code.toUpperCase())) return url;
  }
  return null;
}

async function fetchPage(url, shop) {
  if (blocked.has(shop)) return null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { Accept: 'text/html' }, redirect: 'follow' });
    if ([401, 403, 429, 503].includes(response.status)) { blocked.add(shop); console.warn(`${shop}: HTTP ${response.status}; weitere Anfragen gestoppt`); return null; }
    if (!response.ok || new URL(response.url).hostname !== hosts[shop]) return null;
    return await response.text();
  } catch (error) { console.warn(`${shop}: ${error.message}`); return null; }
}

if (process.argv.includes('--self-test')) {
  const sample = object => `<script type="application/ld+json">${JSON.stringify(object)}</script>`;
  const product = { '@type': 'Product', name: 'LG OLED65G59LS (65 Zoll)', offers: { '@type': 'AggregateOffer', priceCurrency: 'EUR', lowPrice: '1.599,00' } };
  if (extractPrice(sample(product), 'OLED65G59LS') !== 1599) throw new Error('Preisformat nicht erkannt');
  if (extractPrice(sample(product), 'OLED55G59LS') !== null) throw new Error('Falsches Modell zugeordnet');
  if (extractPrice(sample({ ...product, offers: { priceCurrency: 'USD', price: 999 } }), 'OLED65G59LS') !== null) throw new Error('Falsche Währung angenommen');
  if (extractPrice(sample({ ...product, name: 'Fernbedienung für LG OLED65G59LS' }), 'OLED65G59LS') !== null) throw new Error('Zubehör als Fernseher erkannt');
  const group = { '@type': 'ProductGroup', hasVariant: [{ '@type': 'Product', name: 'LG OLED65G59LS (65 Zoll)', url: 'https://www.idealo.de/a' }] };
  if (extractPrice(sample([group, { ...product, name: 'LG OLED-G59LS', url: 'https://www.idealo.de/a' }]), 'OLED65G59LS', 'https://www.idealo.de/a') !== 1599) throw new Error('Variante nicht erkannt');
  if (idealoProductUrl('<a href="https://www.idealo.de/preisvergleich/OffersOfProduct/123_-oled65g59ls-lg.html">', 'OLED65G59LS') === null) throw new Error('Produktlink nicht erkannt');
  if (!crossedThreshold(false, 999) || crossedThreshold(true, 950) || crossedThreshold(false, 1000)) throw new Error('Preisschwelle falsch erkannt');
  const issue = buildIssue([{ code: 'OLED55C68LA', shop: 'idealo', value: 999, oldValue: 1099, firstAlert: false, url: 'https://www.idealo.de/preisvergleich/' }]);
  if (!issue.title.includes('Preisalarm') || !issue.body.includes('OLED55C68LA')) throw new Error('Preisalarm fehlerhaft');
  console.log('JSON-LD-Prüfung bestanden');
  process.exit(0);
}
let updated = 0;
for (const code of codes) {
  for (const shop of ['idealo', 'amazon']) {
    if (blocked.has(shop)) continue;
    const url = shop === 'idealo'
      ? `https://${hosts[shop]}/preisvergleich/MainSearchProductCategory.html?q=${encodeURIComponent(code)}`
      : `https://${hosts[shop]}/s?k=${encodeURIComponent(code)}`;
    const page = await fetchPage(url, shop);
    if (!page) continue;
    const productUrl = shop === 'idealo' ? idealoProductUrl(page, code) : null;
    const sourceUrl = productUrl || url;
    const productPage = productUrl ? await fetchPage(productUrl, shop) : page;
    if (!productPage) continue;
    const value = extractPrice(productPage, code, sourceUrl);
    if (value === null) continue;
    const oldPrice = prices[`${code}|${shop}`];
    const oldValue = oldPrice?.value;
    if (crossedThreshold(oldPrice?.alertedUnder1000, value)) alerts.push({ code, shop, value, oldValue: Number.isFinite(oldValue) ? oldValue : null, firstAlert: Number.isFinite(oldValue) && oldValue < threshold, url: sourceUrl });
    prices[`${code}|${shop}`] = { value, checkedAt: new Date().toISOString(), url: sourceUrl, alertedUnder1000: value < threshold };
    updated++;
  }
}
if (updated || removed) await fs.writeFile(file, JSON.stringify({ version: 1, prices }, null, 2) + '\n');
console.log(`${codes.size} Modelle, ${updated} Preise erfolgreich geprüft, ${alerts.length} neue Preisalarme, ${removed} entfernte Modellpreise gelöscht, gesperrte Quellen: ${[...blocked].join(', ') || 'keine'}`);
if (process.argv.includes('--notify') && alerts.length) {
  const repository = process.env.GITHUB_REPOSITORY;
  const owner = process.env.GITHUB_REPOSITORY_OWNER;
  const token = process.env.GITHUB_TOKEN;
  if (!repository || !owner || !token) throw new Error('GitHub-Umgebung für Benachrichtigung fehlt');
  const { title, body } = buildIssue(alerts);
  const response = await fetch(`https://api.github.com/repos/${repository}/issues`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' },
    body: JSON.stringify({ title, body, assignees: [owner] }),
  });
  if (response.status !== 201) throw new Error(`GitHub-Issue konnte nicht erstellt werden (HTTP ${response.status})`);
  const issue = await response.json();
  console.log(`Preisalarm erstellt: ${issue.html_url}`);
}
