// Daily news builder for "News on the Run".
// Reads real RSS feeds, asks Gemini to write 5-sentence English + Bangla summaries
// (using ONLY the article text it is given), and saves everything to news.json.
// Runs automatically every day via GitHub Actions. Needs no npm packages (Node 20+).

import { readFile, writeFile } from 'node:fs/promises';

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const TIMEZONE = 'Asia/Dhaka';
const STORIES_PER_CATEGORY = 4;
const KEEP_DAYS = 3;          // how many days of older stories stay in the app
const MAX_TOTAL = 80;

// ------------------------------------------------------------------
// EDIT THIS LIST to change what news you get. Each line is an RSS feed.
// If a feed stops working, it is skipped (see the Actions log) - just replace it.
// ------------------------------------------------------------------
const FEEDS = {
  'AI & Tech': [
    { source: '9to5Mac', url: 'https://9to5mac.com/feed/' },
    { source: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
    { source: 'TechCrunch', url: 'https://techcrunch.com/category/artificial-intelligence/feed/' },
    { source: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/index' }
  ],
  'Cameras & Gear': [
    { source: 'PetaPixel', url: 'https://petapixel.com/feed/' },
    { source: 'SoundGuys', url: 'https://www.soundguys.com/feed/' },
    { source: 'What Hi-Fi?', url: 'https://www.whathifi.com/feeds/all' },
    { source: 'Fstoppers', url: 'https://fstoppers.com/rss.xml' }
  ],
  'Music & Guitars': [
    { source: 'Guitar World', url: 'https://www.guitarworld.com/feeds/all' },
    { source: 'Rolling Stone', url: 'https://www.rollingstone.com/music/feed/' },
    { source: 'Billboard', url: 'https://www.billboard.com/feed/' },
    { source: 'Premier Guitar', url: 'https://www.premierguitar.com/feed' }
  ],
  'Cinema & Gaming': [
    { source: 'Variety', url: 'https://variety.com/v/film/feed/' },
    { source: 'The Hollywood Reporter', url: 'https://www.hollywoodreporter.com/c/movies/feed/' },
    { source: 'IGN', url: 'https://feeds.ign.com/ign/all' },
    { source: 'Eurogamer', url: 'https://www.eurogamer.net/feed' }
  ],
  'Space & Travel': [
    { source: 'Space.com', url: 'https://www.space.com/feeds/all' },
    { source: 'NASA', url: 'https://www.nasa.gov/feed/' },
    { source: 'The Daily Star', url: 'https://www.thedailystar.net/travel/rss.xml' },
    { source: 'The Himalayan Times', url: 'https://thehimalayantimes.com/rssFeed/15' }
  ]
};

const FALLBACK_KIND = {
  'AI & Tech': 'tech', 'Cameras & Gear': 'camera', 'Music & Guitars': 'guitar',
  'Cinema & Gaming': 'cinema', 'Space & Travel': 'space'
};

const UA = 'Mozilla/5.0 (compatible; NewsOnTheRunBot/1.0)';

// ---------- small helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decodeEntities(s = '') {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;|&#039;/g, "'").replace(/&amp;/g, '&');
}
function stripHtml(html = '') {
  let h = html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');          // unwrap CDATA first
  if (!/<[a-z!\/]/i.test(h) && /&lt;/.test(h)) h = decodeEntities(h);   // HTML that was escaped as text
  h = h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
       .replace(/<[^>]+>/g, ' ');
  return decodeEntities(h).replace(/\s+/g, ' ').trim();
}
function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : '';
}
function attr(block, tagName, attrName) {
  const m = block.match(new RegExp(`<${tagName}\\b[^>]*?\\b${attrName}=["']([^"']+)["']`, 'i'));
  return m ? decodeEntities(m[1]) : '';
}
const isHttp = (u) => /^https?:\/\//i.test(u || '');

async function getText(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}

// ---------- RSS / Atom parsing ----------
function parseFeed(xml, source) {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>|<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  return blocks.map((b) => {
    const title = stripHtml(tag(b, 'title'));
    let link = stripHtml(tag(b, 'link'));
    if (!isHttp(link)) link = attr(b, 'link', 'href');
    const rawDesc = tag(b, 'content:encoded') || tag(b, 'content') || tag(b, 'description') || tag(b, 'summary');
    const dateStr = stripHtml(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date'));
    const date = new Date(dateStr);
    let image = attr(b, 'media:content', 'url') || attr(b, 'media:thumbnail', 'url');
    if (!image) { const e = b.match(/<enclosure\b[^>]*>/i); if (e && /image/i.test(e[0])) image = attr(e[0], 'enclosure', 'url'); }
    if (!image) { const m = decodeEntities(rawDesc).match(/<img\b[^>]*?\bsrc=["']([^"']+)["']/i); if (m) image = m[1]; }
    return {
      source, title, url: link, image: isHttp(image) ? image : '',
      text: stripHtml(rawDesc).slice(0, 3500),
      time: isNaN(date) ? 0 : date.getTime()
    };
  }).filter((i) => i.title && isHttp(i.url));
}

// Try to get more article text + a picture from the article page itself.
async function enrich(item) {
  if (item.text.length >= 900 && item.image) return;
  try {
    const html = await getText(item.url, 12000);
    if (!item.image) {
      const og = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
              || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
      if (og && isHttp(decodeEntities(og[1]))) item.image = decodeEntities(og[1]);
    }
    if (item.text.length < 900) {
      const paras = (html.match(/<p[\s>][\s\S]*?<\/p>/gi) || []).map(stripHtml).filter((p) => p.length > 60);
      const body = paras.join(' ').slice(0, 3500);
      if (body.length > item.text.length) item.text = body;
    }
  } catch { /* fine - we keep what the feed gave us */ }
}

// ---------- Gemini ----------
async function gemini(prompt, schema) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3, responseMimeType: 'application/json', responseSchema: schema }
        })
      });
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      return JSON.parse(text);
    } catch (err) {
      console.warn(`  Gemini attempt ${attempt} failed: ${err.message}`);
      if (attempt === 3) throw err;
      await sleep(4000 * attempt);
    }
  }
}

const SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      index: { type: 'INTEGER' },
      title_en: { type: 'STRING' },
      title_bn: { type: 'STRING' },
      en: { type: 'ARRAY', items: { type: 'STRING' } },
      bn: { type: 'ARRAY', items: { type: 'STRING' } }
    },
    required: ['index', 'title_en', 'title_bn', 'en', 'bn']
  }
};

function buildPrompt(category, items) {
  const articles = items.map((it, i) =>
    `--- ARTICLE ${i} ---\nSource: ${it.source}\nHeadline: ${it.title}\nText: ${it.text}`).join('\n\n');
  return `You are the editor of a calm, easy-to-read news app. Category: "${category}".
For each article below, write a summary using ONLY facts stated in that article's text.
Rules:
- Exactly 5 short, clear sentences in English ("en") and exactly 5 fluent, natural sentences in Bangla ("bn"). The Bangla must say the same things as the English.
- Also give a short, neutral headline in English ("title_en") and Bangla ("title_bn").
- Do NOT invent facts, numbers, quotes, or dates. Keep brand and product names in their original spelling.
- If an article's text is too thin to support 5 factual sentences, leave it out of your answer.
- Return "index" equal to the ARTICLE number.

${articles}`;
}

// ---------- formatting ----------
const fmtDate = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, month: 'short', day: 'numeric', year: 'numeric' }).format(ms);
const fmtTime = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, hour: 'numeric', minute: '2-digit', hour12: true }).format(ms);
function idFor(url) {
  let h = 0; for (const c of url) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 'n' + h.toString(36);
}

// ---------- main ----------
async function main() {
  if (!API_KEY) { console.error('GEMINI_API_KEY is missing. Add it in GitHub: Settings > Secrets and variables > Actions.'); process.exit(1); }

  let existing = { stories: [] };
  try { existing = JSON.parse(await readFile('news.json', 'utf8')); } catch {}
  const knownUrls = new Set((existing.stories || []).map((s) => s.url));

  const fresh = [];
  for (const [category, feeds] of Object.entries(FEEDS)) {
    console.log(`\n== ${category}`);
    let items = [];
    for (const f of feeds) {
      try {
        const list = parseFeed(await getText(f.url), f.source);
        console.log(`  ${f.source}: ${list.length} items`);
        items.push(...list.sort((a, b) => b.time - a.time).slice(0, 5));
      } catch (e) { console.warn(`  ${f.source}: FAILED (${e.message}) - skipping`); }
    }
    // newest first, skip anything we already published, one story per publisher at a time
    items = items.filter((i) => !knownUrls.has(i.url)).sort((a, b) => b.time - a.time);
    const picked = [], perSource = {};
    for (const it of items) {
      if ((perSource[it.source] || 0) >= 2) continue;
      perSource[it.source] = (perSource[it.source] || 0) + 1;
      picked.push(it);
      if (picked.length >= STORIES_PER_CATEGORY + 2) break;   // a couple spare in case some get skipped
    }
    if (!picked.length) { console.log('  nothing new'); continue; }
    await Promise.all(picked.map(enrich));
    const usable = picked.filter((p) => p.text.length >= 200);

    try {
      const out = await gemini(buildPrompt(category, usable), SCHEMA);
      let added = 0;
      for (const o of Array.isArray(out) ? out : []) {
        const src = usable[o.index];
        if (!src || added >= STORIES_PER_CATEGORY) continue;
        if (!Array.isArray(o.en) || o.en.length !== 5 || !Array.isArray(o.bn) || o.bn.length !== 5) continue;
        const when = src.time || Date.now();
        fresh.push({
          id: idFor(src.url), category, fallbackKind: FALLBACK_KIND[category],
          title_en: o.title_en, title_bn: o.title_bn || o.title_en,
          source: src.source, date: fmtDate(when), time: fmtTime(when),
          url: src.url, image: src.image || '', publishedAt: when,
          en: o.en, bn: o.bn, addedAt: Date.now()
        });
        added++;
      }
      console.log(`  added ${added} stories`);
    } catch (e) { console.warn(`  Could not summarise ${category}: ${e.message}`); }
    await sleep(1500); // be gentle with the free API limit
  }

  if (!fresh.length) { console.error('\nNo new stories were produced - leaving news.json unchanged.'); process.exit(1); }

  const cutoff = Date.now() - KEEP_DAYS * 86400000;
  const kept = (existing.stories || []).filter((s) => (s.addedAt || 0) >= cutoff);
  const stories = [...fresh, ...kept].slice(0, MAX_TOTAL);
  await writeFile('news.json', JSON.stringify({ updated: new Date().toISOString(), stories }, null, 1));
  console.log(`\nSaved ${stories.length} stories (${fresh.length} new).`);
}

main().catch((e) => { console.error(e); process.exit(1); });
