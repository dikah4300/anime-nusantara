'use strict';
// Sumber donghua sub Indo: anichin.my (halaman publik).
// Semua fungsi mengembalikan data siap pakai untuk UI:
//   daftar episode terbaru, daftar series, cari judul, detail series, dan server video per episode.
const https = require('https');
const store = require('./store');

const BASE = 'https://anichin.my';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8, maxFreeSockets: 4 });

function fetchText(target, { timeout = 20000, redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(target);
    } catch (err) {
      reject(new Error('URL tidak valid: ' + target));
      return;
    }
    const req = https.get(
      url,
      {
        agent,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, url).toString();
          } catch (err) {
            reject(new Error('Redirect anichin.my tidak valid: ' + res.headers.location));
            return;
          }
          fetchText(nextUrl, { timeout, redirects: redirects - 1 }).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          const notFound = res.statusCode === 404;
          reject(Object.assign(
            new Error(notFound ? 'Tidak ditemukan di anichin.my (HTTP 404)' : 'anichin.my membalas HTTP ' + res.statusCode),
            notFound ? { status: 404, code: 'NOT_FOUND' } : { status: 502 }
          ));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 6e6) {
            req.destroy(new Error('Halaman anichin.my terlalu besar'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }
    );
    req.setTimeout(timeout, () => req.destroy(new Error('anichin.my timeout')));
    req.on('error', reject);
  });
}

function decodeEntities(text) {
  return String(text)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&hellip;/g, '...')
    .replace(/&rsquo;|&lsquo;/g, "'")
    .replace(/&rdquo;|&ldquo;/g, '"');
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function pick(re, html, index = 1) {
  const m = String(html).match(re);
  return m ? m[index] : null;
}

function slugFromUrl(url) {
  if (!url) return null;
  const clean = String(url).split(/[?#]/)[0].replace(/\/+$/, '');
  const parts = clean.split('/');
  const last = parts[parts.length - 1];
  return last && last !== 'series' ? last : null;
}

/* ---------------- cache ---------------- */

const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.until) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value, ttlMs) {
  if (cache.size > 300) cache.clear();
  cache.set(key, { value, until: Date.now() + ttlMs });
  return value;
}

const inflight = new Map();

async function cached(key, ttlMs, loader) {
  const hit = cacheGet(key);
  if (hit) return hit;
  if (inflight.has(key)) return inflight.get(key);
  const pending = (async () => {
    try {
      const value = await loader();
      return cacheSet(key, value, ttlMs);
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, pending);
  return pending;
}

/* ---------------- parser ---------------- */

function upgradePoster(url) {
  if (!url) return '';
  return decodeEntities(url).replace(/resize=\d+,\d+/, 'resize=247,350');
}

function parseLatestCards(html) {
  const items = [];
  const seen = new Set();
  // Ambil hanya blok "Rilisan Terbaru" supaya daftar terpopuler/rekomendasi tidak tercampur.
  let scope = html;
  const heading = html.search(/Rilisan Terbaru/);
  if (heading > 0) {
    const start = html.indexOf('</h3>', heading);
    const nextBox = html.indexOf('<div class="bixbox', start);
    if (start > 0) scope = html.slice(start, nextBox > start ? nextBox : undefined);
  }
  const re = /<article class="bs"[\s\S]*?<\/article>/g;
  for (const m of scope.matchAll(re)) {
    const block = m[0];
    const href = pick(/<a href="(https:\/\/anichin\.my\/[^"]+)" itemprop="url"/, block);
    if (!href || href.includes('/series/')) continue;
    const slug = slugFromUrl(href);
    if (!slug || seen.has(slug)) continue;
    const titleAttr = pick(/<a href="[^"]+" itemprop="url" title="([^"]*)"/, block);
    const headline = pick(/<h2 itemprop="headline">([\s\S]*?)<\/h2>/, block);
    const title = stripTags(headline || titleAttr || '');
    if (!title) continue;
    const seriesTitle = pick(/<div class="tt">\s*([^<]+?)\s*<h2/, block);
    const poster = pick(/<img src="([^"]+)" class="ts-post-image/, block);
    const ep = pick(/<span class="epx">([^<]+)</, block);
    const type = pick(/<div class="typez ([^"]+)">/, block);
    seen.add(slug);
    items.push({
      slug,
      title,
      series: seriesTitle ? stripTags(seriesTitle) : title.replace(/\s+Episode\s+.*$/i, ''),
      episode: ep ? stripTags(ep).replace(/^Ep\.?\s*/i, '') : (title.match(/Episode\s+([\d.]+)/i) || [])[1] || '',
      poster: upgradePoster(poster),
      type: type ? stripTags(type) : 'Donghua',
    });
  }
  return items;
}

function parseSeriesIndex(html) {
  const out = [];
  const re = /<a class="series tip" rel="\d+" href="https:\/\/anichin\.my\/series\/([^"\/]+)\/">([^<]+)<\/a>/g;
  for (const m of html.matchAll(re)) {
    out.push({ slug: m[1], title: stripTags(m[2]) });
  }
  return out;
}

function parseSeries(html) {
  const title = stripTags(pick(/<h1 class="entry-title"[^>]*>([\s\S]*?)<\/h1>/, html) || '');
  // Judul alternatif di sumber kadang berakhir "????" (karakter non-ASCII rusak); buang ekornya.
  const alt = stripTags(pick(/<span class="alter">([\s\S]*?)<\/span>/, html) || '').replace(/[\s?]+$/, '');
  const poster = pick(/<div class="thumb"[\s\S]*?<img src="([^"]+)"/, html) || pick(/<img src="([^"]+)" class="ts-post-image/, html);
  const ratingRaw = pick(/<strong>Rating\s+([\d.]+)<\/strong>/, html);
  const infox = pick(/<div class="infox">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/, html) || html;
  const status = stripTags(pick(/<b>Status:<\/b>\s*([^<]+)</, infox) || '');
  const released = stripTags(pick(/<b>Dirilis:<\/b>\s*([^<]+)</, infox) || '');
  const studio = stripTags(pick(/<b>Studio:<\/b>\s*(?:<a[^>]*>)?([^<]+)/, infox) || '');
  const duration = stripTags(pick(/<b>Durasi:<\/b>\s*([^<]+)</, infox) || '');
  const type = stripTags(pick(/<b>Tipe:<\/b>\s*([^<]+)</, infox) || '');
  const genresBlock = pick(/<div class="genxed">([\s\S]*?)<\/div>/, html) || '';
  const genres = Array.from(genresBlock.matchAll(/<a[^>]*>([^<]+)<\/a>/g), (m) => stripTags(m[1])).filter(Boolean);

  // Sinopsis: paragraf pertama blok synp, tanpa paragraf promosi situs.
  const synp = pick(/class="bixbox synp"[\s\S]*?<div class="entry-content"[^>]*>([\s\S]*?)<\/div>/, html) || '';
  const paras = Array.from(synp.matchAll(/<p>([\s\S]*?)<\/p>/g), (m) => stripTags(m[1]));
  const useful = paras.filter((p) => {
    if (!p) return false;
    if (/anichin/i.test(p)) return false;
    if (/^fitur download dan menonton/i.test(p)) return false;
    if (p === title) return false;
    return p.length > 25;
  });
  let synopsis = useful[0] || '';
  // Paragraf pertama di sumber sering diawali judul berulang ("Soul Land Soul Land – ..."); buang awalan judulnya.
  if (title) {
    const judul = title.trim();
    while (judul && synopsis.toLowerCase().startsWith(judul.toLowerCase())) {
      synopsis = synopsis.slice(judul.length).replace(/^[\s–—-]+/, '');
    }
  }
  synopsis = synopsis.slice(0, 900);

  const episodes = [];
  const seen = new Set();
  const epBlock = pick(/<div class="eplister">([\s\S]*?)<\/ul>/, html) || '';
  for (const m of epBlock.matchAll(/<li data-index="\d+">([\s\S]*?)<\/li>/g)) {
    const b = m[1];
    const href = pick(/<a href="(https:\/\/anichin\.my\/[^"]+)"/, b);
    const slug = slugFromUrl(href);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    episodes.push({
      slug,
      title: stripTags(pick(/<div class="epl-title">([\s\S]*?)<\/div>/, b) || ''),
      number: stripTags(pick(/<div class="epl-num">([\s\S]*?)<\/div>/, b) || ''),
      date: stripTags(pick(/<div class="epl-date">([\s\S]*?)<\/div>/, b) || ''),
    });
  }

  return {
    title,
    alt,
    poster: upgradePoster(poster),
    rating: ratingRaw ? Number(ratingRaw) : null,
    status: /ongoing/i.test(status) ? 'ongoing' : /completed/i.test(status) ? 'completed' : '',
    released,
    studio,
    duration,
    type,
    genres,
    synopsis,
    episodes,
  };
}

function parseEpisode(html, slug) {
  const title = stripTags(pick(/<h1 class="entry-title"[^>]*>([\s\S]*?)<\/h1>/, html) || '') || stripTags(pick(/<title>([^<]*)<\/title>/, html) || '');

  // Server: opsi <select class="mirror"> berisi iframe ter-encode base64.
  const servers = [];
  const seenSrc = new Set();
  const mirrorBlock = pick(/<select class="mirror"[^>]*>([\s\S]*?)<\/select>/, html) || '';
  for (const m of mirrorBlock.matchAll(/<option value="([^"]+)"[^>]*>([^<]*)<\/option>/g)) {
    const value = decodeEntities(m[1]);
    if (!value) continue;
    let decoded = '';
    try {
      decoded = Buffer.from(value, 'base64').toString('utf8');
    } catch (err) {
      decoded = '';
    }
    const src = pick(/src="([^"]+)"/, decoded);
    if (!src || seenSrc.has(src)) continue;
    const label = stripTags(m[2]).replace(/\[(ads|setting dns)\]/gi, '').trim() || 'Server ' + (servers.length + 1);
    seenSrc.add(src);
    servers.push({ label, src: decodeEntities(src) });
  }
  if (!servers.length) {
    const def = pick(/<div class="player-embed"[^>]*>[\s\S]*?<iframe[^>]*src="([^"]+)"/, html);
    if (def) servers.push({ label: 'Server 1', src: decodeEntities(def) });
  }

  const det = pick(/<div class="det">([\s\S]*?)<div class="episodelist">/, html) || '';
  const seriesHref = pick(/<h2><a href="(https:\/\/anichin\.my\/series\/[^"]+)"/, det) || pick(/<h2><a href="(https:\/\/anichin\.my\/series\/[^"]+)"/, html);
  const seriesTitle = stripTags(pick(/<h2><a [^>]*>([^<]+)<\/a><\/h2>/, det) || '');
  const seriesSlug = slugFromUrl(seriesHref);

  const navBlock = pick(/<div class="naveps bignav">([\s\S]*?)<\/div>\s*<div class="kln"/, html) || pick(/<div class="naveps bignav">([\s\S]*?)<\/div>/, html) || '';
  const prevHref = pick(/<a[^>]*aria-label="prev"[^>]*href="([^"]+)"/, navBlock) || pick(/<a href="([^"]+)"[^>]*rel="prev"/, navBlock);
  const nextHref = pick(/<a[^>]*aria-label="next"[^>]*href="([^"]+)"/, navBlock) || pick(/<a href="([^"]+)"[^>]*rel="next"/, navBlock);

  const episodes = [];
  const seenEp = new Set();
  const listBlock = pick(/<div class="episodelist">([\s\S]*?)<\/ul>/, html) || '';
  for (const m of listBlock.matchAll(/<li data-id="\d+">([\s\S]*?)<\/li>/g)) {
    const b = m[1];
    const href = pick(/<a href="(https:\/\/anichin\.my\/[^"]+)"/, b);
    const epSlug = slugFromUrl(href);
    if (!epSlug || seenEp.has(epSlug)) continue;
    seenEp.add(epSlug);
    const heading = stripTags(pick(/<h3>([\s\S]*?)<\/h3>/, b) || '');
    const meta = stripTags(pick(/<span>([\s\S]*?)<\/span>/, b) || '');
    const num = (meta.match(/Eps?\s*([\d.]+)/i) || heading.match(/Episode\s*([\d.]+)/i) || [])[1] || '';
    episodes.push({
      slug: epSlug,
      title: heading,
      number: num,
      date: (meta.match(/-\s*(.+)$/) || [])[1] || '',
      poster: '',
    });
  }

  const poster = pick(/<div class="episodelist">[\s\S]*?<img src="([^"]+)"/, html);
  const epNum = (title.match(/Episode\s*([\d.]+)/i) || [])[1] || '';
  return {
    slug,
    title,
    episode: epNum,
    seriesSlug,
    seriesTitle,
    poster: upgradePoster(poster),
    servers,
    prev: slugFromUrl(prevHref),
    next: slugFromUrl(nextHref),
    episodes,
  };
}

/* ---------------- API publik ---------------- */

async function latest(page = 1, { fresh = false } = {}) {
  // Beranda anichin.my hanya punya satu halaman rilisan terbaru yang valid.
  return cached('latest' + (fresh ? ':' + Date.now() : ''), 2 * 60 * 1000, async () => {
    const html = await fetchText(BASE + '/');
    const items = parseLatestCards(html);
    if (!items.length) throw Object.assign(new Error('Daftar rilisan terbaru tidak terbaca dari anichin.my'), { status: 502, code: 'PARSE_EMPTY' });
    return { data: items, meta: { page: 1, total_pages: 1 } };
  });
}

const SERIES_PER_PAGE = 30;

async function seriesPage(page = 1) {
  // Halaman arsip /series/page/N/ di sumber selalu mengembalikan 20 judul yang
  // sama, jadi katalog series disusun dari indeks A-Z list-mode (565 judul).
  const index = await seriesIndex();
  const total = index.length;
  const totalPages = Math.max(1, Math.ceil(total / SERIES_PER_PAGE));
  const p = Math.min(Math.max(parseInt(page, 10) || 1, 1), totalPages);
  const start = (p - 1) * SERIES_PER_PAGE;
  return { data: index.slice(start, start + SERIES_PER_PAGE), meta: { page: p, total_pages: totalPages, total } };
}

async function seriesIndex() {
  const saved = store.read('anichin-index', null);
  if (saved && Array.isArray(saved.items) && saved.items.length && Date.now() - (saved.at || 0) < 12 * 60 * 60 * 1000) {
    return saved.items;
  }
  const hit = cacheGet('index');
  if (hit) return hit;
  let items = [];
  try {
    const html = await fetchText(BASE + '/series/list-mode/', { timeout: 30000 });
    items = parseSeriesIndex(html);
  } catch (err) {
    // Sumber sedang tidak terjangkau: pakai indeks tersimpan (meski kedaluwarsa) daripada gagal total.
    if (saved && Array.isArray(saved.items) && saved.items.length) return saved.items;
    throw err;
  }
  if (items.length) {
    cacheSet('index', items, 12 * 60 * 60 * 1000);
    store.write('anichin-index', { at: Date.now(), items });
  } else if (saved && Array.isArray(saved.items) && saved.items.length) {
    return saved.items;
  }
  return items;
}

async function search(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const index = await seriesIndex();
  const words = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const item of index) {
    const hay = item.title.toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    const score = hay === q ? 0 : hay.startsWith(q) ? 1 : hay.includes(q) ? 2 : 3;
    scored.push({ score, item });
  }
  scored.sort((a, b) => a.score - b.score || a.item.title.localeCompare(b.item.title));
  return scored.slice(0, 60).map((s) => s.item);
}

async function series(slug) {
  const clean = String(slug || '').replace(/[^a-z0-9-]/gi, '');
  if (!clean) throw Object.assign(new Error('Slug series tidak valid'), { status: 400, code: 'BAD_SLUG' });
  return cached('series-detail:' + clean, 10 * 60 * 1000, async () => {
    const html = await fetchText(BASE + '/series/' + clean + '/');
    const data = parseSeries(html);
    if (!data.title) throw Object.assign(new Error('Series tidak ditemukan di sumber'), { status: 404, code: 'NOT_FOUND' });
    data.slug = clean;
    data.source_url = BASE + '/series/' + clean + '/';
    return data;
  });
}

async function episode(slug) {
  const clean = String(slug || '').replace(/[^a-z0-9-]/gi, '');
  if (!clean) throw Object.assign(new Error('Slug episode tidak valid'), { status: 400, code: 'BAD_SLUG' });
  return cached('episode:' + clean, 3 * 60 * 1000, async () => {
    const html = await fetchText(BASE + '/' + clean + '/');
    const data = parseEpisode(html, clean);
    if (!data.title) throw Object.assign(new Error('Episode tidak ditemukan di sumber'), { status: 404, code: 'NOT_FOUND' });
    data.source_url = BASE + '/' + clean + '/';
    return data;
  });
}

function stats() {
  let episodes = 0;
  let seriesCached = 0;
  for (const key of cache.keys()) {
    if (key.startsWith('episode:')) episodes += 1;
    if (key.startsWith('series-detail:') || key.startsWith('series:')) seriesCached += 1;
  }
  const idx = store.read('anichin-index', null);
  const total = idx && idx.items ? idx.items.length : 0;
  return { source: 'anichin.my', total, indexedSeries: total, cachedEpisodes: episodes, cachedLists: seriesCached };
}

module.exports = { latest, seriesPage, seriesIndex, search, series, episode, stats, _parse: { parseLatestCards, parseSeriesIndex, parseSeries, parseEpisode } };
