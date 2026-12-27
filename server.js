'use strict';
// Anime Nusantara - server HTTP tanpa dependensi eksternal.
// Muat .env lokal lebih dulu supaya kunci API terbaca sebelum modul lain dimuat.
(function loadEnv() {
  const fs = require('fs');
  const path = require('path');
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    if (process.env[m[1]]) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const store = require('./lib/store');
const cv = require('./lib/craftvel');
const catalog = require('./lib/catalog');
const episodes = require('./lib/episodes');
const streams = require('./lib/streams');
const donghua = require('./lib/anichin');
const oauth = require('./lib/oauth');
const authStore = require('./lib/authstore');
const scheduler = require('./lib/scheduler');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers));
  res.end(payload);
}

function ok(res, data, extra = {}) {
  send(res, 200, Object.assign({ data }, extra));
}

function fail(res, status, code, message, extra = {}) {
  send(res, status, Object.assign({ error: { code, message } }, extra));
}

function parseCookies() {
  return {};
}

function serveStatic(req, res, pathname) {
  const rel = pathname.replace(/^\/+/, '') || 'index.html';
  const filePath = path.join(PUBLIC, rel);
  if (!filePath.startsWith(PUBLIC)) return fail(res, 403, 'FORBIDDEN', 'Akses ditolak');
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // fallback SPA untuk rute seperti /anime/<slug>
      if (!path.extname(rel)) return serveIndex(res);
      return fail(res, 404, 'NOT_FOUND', 'Berkas tidak ditemukan');
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const etag = `"${data.length}-${fs.statSync(filePath).mtimeMs | 0}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { 'Cache-Control': 'no-cache, must-revalidate', ETag: etag });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache, must-revalidate', ETag: etag });
    res.end(data);
  });
}

function serveIndex(res) {
  fs.readFile(path.join(PUBLIC, 'index.html'), (err, data) => {
    if (err) return fail(res, 500, 'INDEX_MISSING', 'index.html tidak ada');
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

// ---------- Detail cache ----------
const detailMemory = new Map();
const detailInflight = new Map();

async function loadDetail(slug, cached) {
  const r = await cv.get(`/v1/anime/${encodeURIComponent(slug)}`);
  if (!r.ok) {
    if (cached) return cached.data;
    const err = new Error(r.message);
    err.code = r.code;
    err.status = r.status;
    throw err;
  }
  const data = r.data;
  // setiap detail yang dibuka ikut memperkaya indeks katalog
  try {
    catalog.upsertMany([data]);
    catalog.persist();
  } catch (e) {}
  // strip field berat yang tidak dipakai UI
  delete data.episodes;
  delete data.episode_ranges;
  detailMemory.set(slug, { at: Date.now(), data });
  return data;
}

async function getDetail(slug) {
  const cached = detailMemory.get(slug);
  const maxAge = cached && cached.data.status === 'ongoing' ? 15 * 60 * 1000 : 12 * 60 * 60 * 1000;
  if (cached && Date.now() - cached.at < maxAge) return cached.data;

  // Cache kedaluwarsa: sajikan seketika, segarkan di latar belakang (antrean Craftvel bisa panjang).
  if (cached) {
    if (!detailInflight.has(slug)) {
      const job = loadDetail(slug, cached)
        .catch(() => cached.data)
        .finally(() => detailInflight.delete(slug));
      detailInflight.set(slug, job);
      job.catch(() => {});
    }
    return cached.data;
  }
  if (detailInflight.has(slug)) return detailInflight.get(slug);
  const job = loadDetail(slug, null).finally(() => detailInflight.delete(slug));
  detailInflight.set(slug, job);
  return job;
}

// ---------- Proxy poster ----------
// Host poster Craftvel memberi 429 saat browser memuat puluhan poster sekaligus,
// sehingga banyak gambar asli gagal tampil. Poster diambil sekali lewat sini
// (maks. 3 upstream paralel, retry saat 429) lalu disajikan dari cache disk.
const POSTER_DIR = path.join(store.DATA_DIR, 'posters');
const posterMemory = new Map();
const posterInflight = new Map();
let posterActive = 0;
const posterWaiters = [];

function posterFileFor(slug) {
  return path.join(POSTER_DIR, slug.replace(/[^a-z0-9._-]/gi, '_') + '.webp');
}

async function posterAcquire() {
  if (posterActive >= 3) await new Promise((r) => posterWaiters.push(r));
  posterActive++;
}

function posterRelease() {
  posterActive--;
  const next = posterWaiters.shift();
  if (next) next();
}

function fetchPosterBuffer(url, redirects = 2) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'AnimeNusantara/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(fetchPosterBuffer(new URL(res.headers.location, url).toString(), redirects - 1));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 2e6) req.destroy(new Error('Poster terlalu besar'));
        else chunks.push(c);
      });
      res.on('end', () => {
        if (res.statusCode === 200) resolve(Buffer.concat(chunks));
        else {
          const err = new Error('Upstream poster HTTP ' + res.statusCode);
          err.status = res.statusCode;
          reject(err);
        }
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('Timeout poster')));
    req.on('error', reject);
  });
}

async function fetchPosterWithRetry(url) {
  await posterAcquire();
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetchPosterBuffer(url);
      } catch (err) {
        lastErr = err;
        if (err.status && err.status !== 429 && err.status < 500) break;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
      }
    }
    throw lastErr || new Error('Poster gagal dimuat');
  } finally {
    posterRelease();
  }
}

const ANILIST_COVER_QUERY = 'query ($s: String) { Media(search: $s, type: ANIME, sort: SEARCH_MATCH) { coverImage { extraLarge large } } }';

function anilistCover(title) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ query: ANILIST_COVER_QUERY, variables: { s: title } });
    const req = https.request('https://graphql.anilist.co', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'AnimeNusantara/1.0',
      },
      timeout: 15000,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        try {
          const json = JSON.parse(text);
          const cover = json && json.data && json.data.Media && json.data.Media.coverImage;
          resolve(cover ? cover.extraLarge || cover.large || null : null);
        } catch (err) {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.end(body);
  });
}

// Poster Craftvel tidak ada untuk sebagian judul (mis. entri "end-*"): ambil dari AniList.
async function fetchPosterFallback(slug) {
  const item = catalog.bySlug(slug);
  const dariSlug = slug.replace(/-sub-indo$/, '').replace(/^end-/, '').replace(/-/g, ' ');
  const candidates = [];
  for (const t of [item && item.title_english, item && item.title, dariSlug]) {
    const bersih = String(t || '').trim().replace(/^end\s+/i, '');
    if (bersih && !candidates.includes(bersih)) candidates.push(bersih);
  }
  for (const judul of candidates) {
    const url = await anilistCover(judul);
    if (!url) continue;
    try {
      return await fetchPosterWithRetry(url);
    } catch (err) { /* lanjut kandidat berikutnya */ }
  }
  return null;
}

function detectImageType(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  return 'image/webp';
}

async function servePoster(res, rawSlug) {
  let slug;
  try {
    slug = decodeURIComponent(String(rawSlug || '').replace(/\.webp$/, ''));
  } catch (err) {
    return fail(res, 400, 'BAD_SLUG', 'Slug poster tidak valid');
  }
  if (!slug || slug.length > 300) return fail(res, 400, 'BAD_SLUG', 'Slug poster tidak valid');

  const sendBuffer = (buf) => {
    res.writeHead(200, {
      'Content-Type': detectImageType(buf),
      'Cache-Control': 'public, max-age=86400, immutable',
      'Content-Length': buf.length,
    });
    res.end(buf);
  };

  const mem = posterMemory.get(slug);
  if (mem) return sendBuffer(mem);

  const file = posterFileFor(slug);
  try {
    const disk = fs.readFileSync(file);
    posterMemory.set(slug, disk);
    return sendBuffer(disk);
  } catch (err) { /* belum ada di cache */ }

  if (!posterInflight.has(slug)) {
    const catalogItem = catalog.bySlug(slug);
    const upstream = (catalogItem && catalogItem.poster_url && catalogItem.poster_url.includes('media.craftvel.com'))
      ? catalogItem.poster_url
      : 'https://media.craftvel.com/v1/poster/anime/' + encodeURIComponent(slug) + '.webp';
    const job = fetchPosterWithRetry(upstream)
      .catch(async (err) => {
        const cadangan = await fetchPosterFallback(slug);
        if (cadangan) return cadangan;
        throw err;
      })
      .then((buf) => {
        try {
          fs.mkdirSync(POSTER_DIR, { recursive: true });
          const tmp = file + '.tmp';
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, file);
        } catch (err) { /* cache disk gagal tidak masalah */ }
        if (posterMemory.size > 500) posterMemory.clear();
        posterMemory.set(slug, buf);
        return buf;
      })
      .finally(() => posterInflight.delete(slug));
    posterInflight.set(slug, job);
  }
  try {
    return sendBuffer(await posterInflight.get(slug));
  } catch (err) {
    return fail(res, err.status === 404 ? 404 : 502, 'POSTER_ERROR', 'Poster tidak dapat dimuat');
  }
}

// ---------- Proxy video ----------
// Media host mengirim Alt-Svc h3 sehingga Chromium kadang memilih QUIC dan berhenti
// di readyState 0. Relay lewat server lokal membuat pemutaran konsisten.
// Tautan bisa kedaluwarsa di tengah sesi, jadi relay mencoba semua sumber lalu
// resolve ulang sekali sebelum menyerah (pemutar tidak mati permanen).
//
// Koneksi ke host media dipertahankan (keep-alive) supaya tiap potongan Range
// tidak membuka handshake TLS baru, dan sumber cadangan diuji paralel begitu
// sumber utama gagal supaya mirror mati tidak menambah jeda awal pemutaran.
const mediaAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 32, maxFreeSockets: 16 });

function openUpstream(target, headers, method) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const upReq = https.request(target, { method, headers, agent: mediaAgent, timeout: 12000 }, (up) => {
      // Setelah header tiba, badan video boleh mengalir pelan tanpa diputus timeout.
      upReq.setTimeout(0);
      if (up.statusCode >= 400) {
        up.resume();
        return done({ ok: false, status: up.statusCode });
      }
      done({ ok: true, up });
    });
    upReq.on('timeout', () => upReq.destroy(new Error('TIMEOUT')));
    upReq.on('error', (err) => done({ ok: false, status: 0, error: err.message }));
    upReq.end();
  });
}

async function proxyVideo(req, res, epSlug, q) {
  const wanted = q.get('q');
  let entry = streams.entry(epSlug);
  if (!entry) {
    const resolved = await streams.get(epSlug);
    if (!resolved.ok) {
      return fail(res, 503, resolved.code || 'MEDIA_UNAVAILABLE', 'Tautan video belum tersedia untuk episode ini.');
    }
    entry = resolved.entry;
  }

  const order = (servers) => {
    const list = (servers || []).filter((s) => s && s.url);
    const sorted = list.slice().sort((a, b) => (b.resolution || 0) - (a.resolution || 0));
    const preferred = wanted ? sorted.filter((s) => s.quality === wanted || s.label === wanted) : [];
    const out = [];
    for (const s of preferred.concat(sorted)) if (!out.some((x) => x.url === s.url)) out.push(s);
    return out.slice(0, 4);
  };

  const headers = { 'User-Agent': 'AnimeNusantara/1.0', Accept: '*/*' };
  if (req.headers.range) headers.Range = req.headers.range;
  const method = req.method === 'HEAD' ? 'HEAD' : 'GET';

  if (!order(entry.servers).length) return fail(res, 404, 'STREAM_NOT_FOUND', 'Tidak ada sumber video untuk episode ini.');

  let last = null;
  const labelOf = (s) => s.label || s.quality || 'sumber';
  const failOf = (s, attempt) => {
    const info = { status: attempt.status, error: attempt.error, label: labelOf(s) };
    console.log(`[video] ${epSlug} gagal di ${info.label} (${info.status || info.error})`);
    return info;
  };
  const tryOne = async (s) => {
    const target = (() => {
      try {
        return new URL(s.url);
      } catch (err) {
        return null;
      }
    })();
    if (!target) return { ok: false, status: 0, error: 'URL_TIDAK_VALID' };
    let attempt = await openUpstream(target, headers, method);
    // Soket keep-alive bisa saja baru ditutup upstream; coba sekali lagi sebelum
    // menandai sumber ini mati.
    if (!attempt.ok && attempt.status === 0) attempt = await openUpstream(target, headers, method);
    return attempt;
  };

  const tryAll = async (servers) => {
    const list = order(servers);
    if (!list.length) return null;
    if (res.writableEnded || res.destroyed) return null;
    const first = await tryOne(list[0]);
    if (first.ok) return first;
    last = failOf(list[0], first);
    const rest = list.slice(1);
    if (!rest.length) return null;
    let settled = false;
    return new Promise((resolve) => {
      let remaining = rest.length;
      rest.forEach((s) => {
        tryOne(s).then((attempt) => {
          if (attempt.ok) {
            if (settled) {
              attempt.up.destroy();
              return;
            }
            settled = true;
            if (res.writableEnded || res.destroyed) {
              attempt.up.destroy();
              return resolve(null);
            }
            resolve(attempt);
            return;
          }
          last = failOf(s, attempt);
          remaining -= 1;
          if (remaining === 0 && !settled) {
            settled = true;
            resolve(null);
          }
        }).catch(() => {
          remaining -= 1;
          if (remaining === 0 && !settled) {
            settled = true;
            resolve(null);
          }
        });
      });
    });
  };

  let hit = await tryAll(entry.servers);
  if (!hit) {
    const fresh = await streams.get(epSlug, { force: true }).catch(() => null);
    if (fresh && fresh.ok) hit = await tryAll(fresh.entry.servers);
  }
  if (!hit) {
    if (res.writableEnded || res.destroyed) return;
    return fail(
      res,
      502,
      last && last.status ? 'UPSTREAM_' + last.status : 'UPSTREAM_ERROR',
      last && last.status ? 'Server video menolak permintaan.' : 'Server video tidak bisa dihubungi.'
    );
  }

  const up = hit.up;
  if (res.writableEnded || res.destroyed) {
    up.destroy();
    return;
  }
  const outHeaders = {
    'Content-Type': up.headers['content-type'] || 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=0, no-transform',
  };
  if (up.headers['content-length']) outHeaders['Content-Length'] = up.headers['content-length'];
  if (up.headers['content-range']) outHeaders['Content-Range'] = up.headers['content-range'];
  res.writeHead(up.statusCode, outHeaders);
  up.pipe(res);
  up.on('error', () => res.destroy());
  res.on('close', () => {
    if (!res.writableFinished) up.destroy();
  });
}

// ---------- API ----------
let accountCache = { at: 0, usage: null, cap: null };

async function accountInfo() {
  if (Date.now() - accountCache.at < 60 * 1000) return accountCache;
  const usage = await cv.usage().catch(() => null);
  const cap = await cv.capabilities().catch(() => null);
  accountCache = { at: Date.now(), usage: usage || accountCache.usage, cap: cap || accountCache.cap };
  return accountCache;
}

async function apiStatus() {
  const account = await accountInfo();
  const usage = account.usage;
  const cap = account.cap;
  const epsCache = fs.existsSync(path.join(store.DATA_DIR, 'episodes'))
    ? fs.readdirSync(path.join(store.DATA_DIR, 'episodes')).length
    : 0;
  const home = scheduler.cachedHome();
  return {
    app: 'Anime Nusantara',
    uptimeSeconds: Math.round(process.uptime()),
    craftvel: {
      apiKeyConfigured: cv.hasKey(),
      plan: cap ? cap.plan : null,
      quality: cap ? cap.features : null,
      quota: usage ? { used: usage.quota_used, remaining: usage.quota_remaining, limit: usage.quota_limit, resets_at: usage.resets_at } : null,
    },
    catalog: catalog.stats(),
    episodeCache: { animeCached: epsCache },
    home: {
      generatedAt: home ? home.generatedAt : null,
      latest: home && home.latest ? home.latest.length : 0,
      ongoing: home && home.ongoing ? home.ongoing.length : 0,
      scheduleDays: home && home.schedule ? home.schedule.length : 0,
    },
    donghua: donghua.stats(),
    streams: streams.stats(),
    scheduler: scheduler.status(),
    now: new Date().toISOString(),
  };
}

function withCatalogPoster(item) {
  if (item && !item.poster_url && item.slug) {
    const found = catalog.bySlug(item.slug);
    if (found && found.poster_url) item.poster_url = found.poster_url;
  }
  return item;
}

function withoutSchedule(home) {
  // Jadwal punya endpoint sendiri (/api/schedule); jangan ikutkan ke payload beranda.
  if (!home || typeof home !== 'object') return home;
  const { schedule, ...rest } = home;
  if (Array.isArray(rest.latest)) {
    rest.latest = rest.latest
      .filter((ep) => !(ep && ep.anime && typeof ep.anime.slug === 'string' && ep.anime.slug.startsWith('end-')))
      .map((ep) => (ep && ep.anime ? Object.assign({}, ep, { anime: withCatalogPoster(Object.assign({}, ep.anime)) }) : ep));
  }
  for (const key of ['ongoing', 'popular', 'ongoing_home']) {
    if (Array.isArray(rest[key])) {
      rest[key] = rest[key]
        .filter((a) => !(a && typeof a.slug === 'string' && a.slug.startsWith('end-')))
        .map((a) => withCatalogPoster(Object.assign({}, a)));
    }
  }
  return rest;
}

async function apiHome() {
  const home = scheduler.cachedHome();
  const maxAge = 10 * 60 * 1000;
  const stale = !home || !home.generatedAt || Date.now() - Date.parse(home.generatedAt) > maxAge;
  if (stale) {
    if (home) {
      // Ada cache: sajikan seketika, refresh di latar belakang.
      scheduler.refreshHome().catch(() => {});
      return withoutSchedule(home);
    }
    const fresh = await scheduler.refreshHome();
    if (fresh.skipped) return home || { pending: true };
    return withoutSchedule(scheduler.cachedHome() || home);
  }
  return withoutSchedule(home);
}

async function apiAnimeList(q) {
  const params = {
    q: q.get('q') || '',
    genre: q.get('genre') || '',
    status: q.get('status') || '',
    sort: q.get('sort') || 'latest',
    page: q.get('page') || 1,
    limit: q.get('limit') || 24,
  };
  let result = catalog.search(params);
  // Judul yang belum masuk indeks (mis. seri panjang yang tak muncul di daftar completed)
  // dicari langsung ke upstream lalu disimpan, supaya pencarian tidak pernah kosong.
  if (result.meta.total === 0 && params.q.trim()) {
    const up = await cv.get('/v1/anime/search?q=' + encodeURIComponent(params.q.trim()) + '&limit=50').catch(() => null);
    const found = up && up.ok ? (Array.isArray(up.data) ? up.data : up.data.items || []) : [];
    if (found.length) {
      catalog.upsertMany(found);
      catalog.persist();
      result = catalog.search(params);
    }
  }
  if (result.meta.total === 0 && catalog.size() === 0) {
    return { data: [], meta: result.meta, pending: true };
  }
  return result;
}

async function apiAnimeDetail(slug) {
  const base = await getDetail(slug);
  let eps = null;
  try {
    eps = await episodes.get(slug, { maxAgeMs: base.status === 'ongoing' ? 30 * 60 * 1000 : 24 * 60 * 60 * 1000 });
  } catch (err) {
    eps = { slug, count: 0, data: [], error: err.message };
  }
  const relations = Array.isArray(base.relations) ? base.relations : [];
  relations.forEach((r) => {
    if (r && r.anime) withCatalogPoster(r.anime);
  });
  return Object.assign({}, base, {
    relations,
    episodes: eps ? eps.data : [],
    episodes_count: eps ? eps.count : 0,
    episodes_fetched_at: eps ? eps.fetchedAt : null,
    episodes_stale: Boolean(eps && eps.stale),
    episodes_error: eps && eps.error ? eps.error : null,
  });
}

async function apiEpisodes(slug, q) {
  const force = q.get('refresh') === '1';
  const payload = await episodes.get(slug, { force });
  return payload;
}

async function apiStream(epSlug, q) {
  const force = q.get('refresh') === '1';
  const result = await streams.get(epSlug, { force });
  if (!result.ok) {
    return {
      error: {
        code: result.code || 'MEDIA_UNAVAILABLE',
        message:
          result.code === 'MEDIA_UNAVAILABLE'
            ? 'Server video sedang tidak tersedia. Tekan "Coba lagi" sebentar lagi.'
            : result.code === 'STREAM_NOT_FOUND'
            ? 'Episode ini belum punya tautan video.'
            : 'Gagal memuat tautan video (' + (result.code || 'tidak diketahui') + ').',
      },
      tried: result.tried || [],
      quota: result.quota,
    };
  }
  const entry = result.entry;
  return {
    data: {
      episode: entry.episode,
      url: entry.url,
      servers: entry.servers,
      type: entry.type,
      fromCache: result.fromCache,
      verified: Boolean(result.verified),
      resolvedAt: entry.at,
      quota: entry.quota || null,
    },
  };
}

// ---------- Autentikasi & data per pengguna ----------
// Akun disimpan di data/users.json (lewat store): password hanya disimpan sebagai
// hash scrypt+salt, sesi sebagai hash token. Data pengguna = favorit, riwayat,
// episode tertandai ditonton, dan posisi terakhir pemutar.
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const loginAttempts = new Map();

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

async function makeSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = await authStore.loadSessions();
  const now = Date.now();
  for (const key of Object.keys(sessions)) {
    if (!sessions[key] || sessions[key].expiresAt < now) delete sessions[key];
  }
  sessions[tokenHash(token)] = { username, expiresAt: now + SESSION_MS };
  await authStore.saveSessions(sessions);
  return token;
}

async function sessionUser(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  const session = (await authStore.loadSessions())[tokenHash(token)];
  if (!session || session.expiresAt < Date.now()) return null;
  return session.username;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 262144) req.destroy(new Error('Body terlalu besar'));
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (err) {
        reject(new Error('Body JSON tidak valid'));
      }
    });
    req.on('error', reject);
  });
}

function authRateLimited(req) {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const list = (loginAttempts.get(ip) || []).filter((t) => now - t < 60000);
  list.push(now);
  loginAttempts.set(ip, list);
  return list.length > 10;
}

function defaultUserData() {
  return { bookmarks: [], history: [], watched: {}, positions: {} };
}

function sanitizeUserData(input) {
  const src = input && typeof input === 'object' ? input : {};
  const bookmarks = Array.isArray(src.bookmarks) ? src.bookmarks.slice(0, 1000) : [];
  const history = Array.isArray(src.history) ? src.history.slice(0, 200) : [];
  const watched = {};
  if (src.watched && typeof src.watched === 'object') {
    for (const key of Object.keys(src.watched).slice(0, 1000)) {
      const val = src.watched[key];
      watched[key] = Array.isArray(val) ? val.filter((x) => typeof x === 'string').slice(0, 5000) : [];
    }
  }
  const positions = {};
  if (src.positions && typeof src.positions === 'object') {
    for (const key of Object.keys(src.positions).slice(0, 500)) {
      const val = Number(src.positions[key]);
      if (Number.isFinite(val) && val >= 0) positions[key] = val;
    }
  }
  return { bookmarks, history, watched, positions };
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

async function apiRegister(req, res) {
  const body = await readJsonBody(req).catch(() => null);
  if (!body) return fail(res, 400, 'BODY_INVALID', 'Data tidak valid');
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) {
    return fail(res, 400, 'USERNAME_INVALID', 'Username 3-20 karakter, huruf kecil/angka/garis bawah saja');
  }
  if (password.length < 6 || password.length > 128) {
    return fail(res, 400, 'PASSWORD_INVALID', 'Password minimal 6 karakter');
  }
  const users = await authStore.loadUsers();
  if (users[username]) return fail(res, 409, 'USERNAME_TAKEN', 'Username sudah dipakai, pilih yang lain');
  const salt = crypto.randomBytes(16).toString('hex');
  users[username] = {
    username,
    salt,
    hash: hashPassword(password, salt),
    createdAt: new Date().toISOString(),
    data: defaultUserData(),
  };
  await authStore.saveUsers(users);
  return ok(res, { token: await makeSession(username), username });
}

async function apiLogin(req, res) {
  if (authRateLimited(req)) return fail(res, 429, 'TOO_MANY_ATTEMPTS', 'Terlalu banyak percobaan masuk, tunggu sebentar');
  const body = await readJsonBody(req).catch(() => null);
  if (!body) return fail(res, 400, 'BODY_INVALID', 'Data tidak valid');
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  const user = (await authStore.loadUsers())[username];
  const rejectNow = () => fail(res, 401, 'LOGIN_FAILED', 'Username atau password salah');
  if (!user) return rejectNow();
  if (!user.salt || !user.hash) return rejectNow(); // akun OAuth (Google/Apple/Facebook) tak punya password
  const candidate = Buffer.from(hashPassword(password, user.salt), 'hex');
  const stored = Buffer.from(String(user.hash || ''), 'hex');
  if (candidate.length !== stored.length || !crypto.timingSafeEqual(candidate, stored)) return rejectNow();
  return ok(res, { token: await makeSession(username), username });
}

async function apiLogout(req, res) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (token) {
    const sessions = await authStore.loadSessions();
    delete sessions[tokenHash(token)];
    await authStore.saveSessions(sessions);
  }
  return ok(res, { loggedOut: true });
}

async function apiMe(req, res) {
  const username = await sessionUser(req);
  if (!username) return fail(res, 401, 'UNAUTHORIZED', 'Belum masuk');
  const user = (await authStore.loadUsers())[username] || {};
  return ok(res, {
    username,
    name: user.displayName || username,
    picture: user.picture || '',
    providers: Object.keys(user.providers || {}),
  });
}

// ---------- Login sosial (Google / Facebook / Apple) ----------
function cookieValue(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

function oauthStateCookie(req, value, maxAgeSec) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = proto === 'https' || Boolean(req.socket && req.socket.encrypted) || Boolean(process.env.VERCEL);
  return 'an_oauth=' + encodeURIComponent(value) +
    '; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSec + (secure ? '; Secure' : '');
}

function redirectUriFor(req, provider) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() ||
    (req.socket && req.socket.encrypted ? 'https' : 'http');
  return proto + '://' + req.headers.host + '/api/auth/callback/' + provider;
}

function redirectLogin(res, hash) {
  res.writeHead(302, { Location: '/' + hash, 'Cache-Control': 'no-store' });
  res.end();
}

function startOAuth(req, res, provider) {
  if (!oauth.configured(provider)) return redirectLogin(res, '#login_error=belum_dikonfigurasi');
  const nonce = crypto.randomBytes(24).toString('hex');
  let cookieValue = provider + '.' + nonce;
  let challenge = '';
  if (provider === 'twitter') {
    const verifier = crypto.randomBytes(48).toString('base64url');
    challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    cookieValue += '.' + verifier;
  }
  res.writeHead(302, {
    Location: oauth.authorizationUrl(provider, redirectUriFor(req, provider), nonce, challenge),
    'Set-Cookie': oauthStateCookie(req, cookieValue, 600),
    'Cache-Control': 'no-store',
  });
  res.end();
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 65536) req.destroy(new Error('Body terlalu besar'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function deriveUsername(profile, users) {
  const sumber = (profile.email && profile.email.split('@')[0]) || profile.name || profile.provider;
  let base = sumber.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20);
  if (base.length < 3) base = (profile.provider + '_' + base).slice(0, 20);
  let username = base || 'pengguna';
  while (users[username]) username = (base + '_' + crypto.randomBytes(2).toString('hex')).slice(0, 20);
  return username;
}

async function findOrCreateOAuthUser(profile) {
  const users = await authStore.loadUsers();
  for (const user of Object.values(users)) {
    if (user.providers && user.providers[profile.provider] === profile.sub) {
      if (profile.name && !user.displayName) user.displayName = profile.name;
      if (profile.picture && !user.picture) user.picture = profile.picture;
      if (profile.email && !user.email) user.email = profile.email;
      users[user.username] = user;
      await authStore.saveUsers(users);
      return user.username;
    }
  }
  if (profile.email) {
    for (const user of Object.values(users)) {
      if (user.email && user.email.toLowerCase() === profile.email) {
        user.providers = Object.assign({}, user.providers, { [profile.provider]: profile.sub });
        if (profile.name && !user.displayName) user.displayName = profile.name;
        if (profile.picture && !user.picture) user.picture = profile.picture;
        users[user.username] = user;
        await authStore.saveUsers(users);
        return user.username;
      }
    }
  }
  const username = deriveUsername(profile, users);
  users[username] = {
    username,
    email: profile.email || '',
    displayName: profile.name || username,
    picture: profile.picture || '',
    providers: { [profile.provider]: profile.sub },
    createdAt: new Date().toISOString(),
    data: defaultUserData(),
  };
  await authStore.saveUsers(users);
  return username;
}

async function oauthCallback(req, res, provider, url) {
  let params = url && url.searchParams ? url.searchParams : url;
  if (provider === 'apple' && req.method === 'POST') params = await readFormBody(req);
  const gagal = (kode) => {
    res.writeHead(302, {
      Location: '/#login_error=' + encodeURIComponent(kode),
      'Set-Cookie': oauthStateCookie(req, '', 0),
      'Cache-Control': 'no-store',
    });
    res.end();
  };
  if (params.get('error')) return gagal('ditolak');
  const code = params.get('code') || '';
  const state = params.get('state') || '';
  const cookieParts = cookieValue(req, 'an_oauth').split('.');
  if (!code || cookieParts[0] !== provider || cookieParts[1] !== state) return gagal('state_tidak_valid');
  try {
    const profile = await oauth.exchangeCode(provider, code, redirectUriFor(req, provider), cookieParts[2] || '');
    if (!profile.sub) return gagal('profil_kosong');
    if (provider === 'apple' && params.get('user')) {
      try {
        const u = JSON.parse(params.get('user'));
        const nama = u && u.name ? [u.name.firstName, u.name.lastName].filter(Boolean).join(' ') : '';
        if (nama) profile.name = nama;
      } catch (err) { /* nama Apple hanya dikirim saat persetujuan pertama */ }
    }
    const username = await findOrCreateOAuthUser(profile);
    const token = await makeSession(username);
    res.writeHead(302, {
      Location: '/#auth=' + token + '&user=' + encodeURIComponent(username),
      'Set-Cookie': oauthStateCookie(req, '', 0),
      'Cache-Control': 'no-store',
    });
    res.end();
  } catch (err) {
    console.error('[oauth]', provider, err.message);
    return gagal(err.code || 'gagal');
  }
}

async function apiGetUserData(req, res) {
  const username = await sessionUser(req);
  if (!username) return fail(res, 401, 'UNAUTHORIZED', 'Belum masuk');
  const user = (await authStore.loadUsers())[username];
  if (!user) return fail(res, 401, 'UNAUTHORIZED', 'Akun tidak ditemukan');
  return ok(res, Object.assign(defaultUserData(), user.data || {}));
}

async function apiPutUserData(req, res) {
  const username = await sessionUser(req);
  if (!username) return fail(res, 401, 'UNAUTHORIZED', 'Belum masuk');
  const body = await readJsonBody(req).catch(() => null);
  if (!body) return fail(res, 400, 'BODY_INVALID', 'Data tidak valid');
  const users = await authStore.loadUsers();
  if (!users[username]) return fail(res, 401, 'UNAUTHORIZED', 'Akun tidak ditemukan');
  users[username].data = sanitizeUserData(body);
  await authStore.saveUsers(users);
  return ok(res, { saved: true });
}

// Urutan jadwal: hari ini dulu, lalu hari mendatang, lalu yang belum dijadwalkan,
// terakhir hari yang sudah lewat (supaya halaman tidak dibuka dengan rilis kemarin).
function normalizeSchedule(days) {
  if (!Array.isArray(days)) return days;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const rows = days.map((d) => {
    const raw = d && d.date ? Date.parse(String(d.date) + 'T00:00:00') : NaN;
    const ts = Number.isNaN(raw) ? null : raw;
    return {
      d: Object.assign({}, d, { is_today: ts === today.getTime(), is_past: ts !== null && ts < today.getTime() }),
      ts,
    };
  });
  const rank = (r) => (r.d.is_today ? 0 : r.ts === null ? 2 : r.d.is_past ? 3 : 1);
  rows.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 3) return (b.ts || 0) - (a.ts || 0);
    if (ra === 1) return (a.ts || 0) - (b.ts || 0);
    return 0;
  });
  return rows.map((r) => r.d);
}

async function router(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const q = url.searchParams;

  // ---- API ----
  if (pathname === '/api/status') return ok(res, await apiStatus());

  if (pathname === '/api/health') return ok(res, { ok: true, now: new Date().toISOString() });

  if (pathname === '/api/home') {
    const data = await apiHome();
    return ok(res, data);
  }

  if (pathname === '/api/anime') {
    const result = await apiAnimeList(q);
    return send(res, 200, Object.assign({ data: result.data }, { meta: result.meta, pending: result.pending || false }));
  }

  if (pathname === '/api/genres') {
    const saved = store.read('genres', null);
    if (saved && saved.length) return ok(res, saved.slice(0, 40));
    const r = await cv.get('/v1/anime/genres');
    if (r.ok) {
      const list = r.data.slice().sort((a, b) => b.count - a.count);
      store.write('genres', list);
      return ok(res, list.slice(0, 40));
    }
    return fail(res, 502, 'GENRES_UNAVAILABLE', r.message);
  }

  if (pathname === '/api/schedule') {
    const home = scheduler.cachedHome();
    if (home && home.schedule) return ok(res, normalizeSchedule(home.schedule));
    const r = await cv.get('/v1/anime/schedule');
    if (r.ok) return ok(res, normalizeSchedule(r.data));
    return fail(res, 502, r.code || 'SCHEDULE_UNAVAILABLE', r.message);
  }

  if (pathname.startsWith('/api/anime/')) {
    const rest = pathname.slice('/api/anime/'.length);
    if (rest.endsWith('/episodes')) {
      const slug = rest.slice(0, -'/episodes'.length);
      try {
        return ok(res, await apiEpisodes(slug, q));
      } catch (err) {
        return fail(res, err.status || 502, err.code || 'EPISODES_ERROR', err.message);
      }
    }
    try {
      return ok(res, await apiAnimeDetail(rest));
    } catch (err) {
      return fail(res, err.status && err.status !== 0 ? err.status : 502, err.code || 'ANIME_ERROR', err.message);
    }
  }

  if (pathname.startsWith('/api/poster/')) {
    return servePoster(res, pathname.slice('/api/poster/'.length));
  }

  if (pathname.startsWith('/api/stream/')) {
    const ep = pathname.slice('/api/stream/'.length);
    const payload = await apiStream(ep, q);
    if (payload.error) return send(res, 503, payload);
    return send(res, 200, payload);
  }

  if (pathname.startsWith('/api/video/')) {
    const ep = pathname.slice('/api/video/'.length);
    return proxyVideo(req, res, ep, q);
  }

  if (pathname === '/api/auth/register' && req.method === 'POST') return apiRegister(req, res);
  if (pathname === '/api/auth/login' && req.method === 'POST') return apiLogin(req, res);
  if (pathname === '/api/auth/logout' && req.method === 'POST') return apiLogout(req, res);
  if (pathname === '/api/auth/me') return apiMe(req, res);
  if (pathname === '/api/auth/providers') return ok(res, { providers: oauth.listConfigured() });
  {
    const mulai = pathname.match(/^\/api\/auth\/login\/(google|facebook|apple|twitter)$/);
    if (mulai) return startOAuth(req, res, mulai[1]);
    const balik = pathname.match(/^\/api\/auth\/callback\/(google|facebook|apple|twitter)$/);
    if (balik) return oauthCallback(req, res, balik[1], q);
  }
  if (pathname === '/api/user/data' && req.method === 'GET') return apiGetUserData(req, res);
  if (pathname === '/api/user/data' && req.method === 'PUT') return apiPutUserData(req, res);

  if (pathname === '/api/donghua') {
    try {
      const qText = (q.get('q') || '').trim();
      if (qText) {
        const found = await donghua.search(qText);
        return send(res, 200, { data: found, meta: { q: qText, total: found.length } });
      }
      const jenis = q.get('jenis') === 'series' ? 'series' : 'terbaru';
      if (jenis === 'series') {
        const result = await donghua.seriesPage(q.get('page') || 1);
        return send(res, 200, result);
      }
      const result = await donghua.latest();
      return send(res, 200, result);
    } catch (err) {
      return fail(res, err.status || 502, err.code || 'DONGHUA_ERROR', err.message);
    }
  }

  if (pathname.startsWith('/api/donghua/series/')) {
    const slug = pathname.slice('/api/donghua/series/'.length);
    try {
      return ok(res, await donghua.series(slug));
    } catch (err) {
      return fail(res, err.status || 502, err.code || 'DONGHUA_ERROR', err.message);
    }
  }

  if (pathname.startsWith('/api/donghua/episode/')) {
    const slug = pathname.slice('/api/donghua/episode/'.length);
    try {
      return ok(res, await donghua.episode(slug));
    } catch (err) {
      return fail(res, err.status || 502, err.code || 'DONGHUA_ERROR', err.message);
    }
  }

  if (pathname === '/api/refresh') {
    const layer = q.get('layer') || 'home';
    if (layer === 'home') return ok(res, await scheduler.refreshHome());
    if (layer === 'episodes') return ok(res, await scheduler.refreshOngoingEpisodes());
    if (layer === 'donghua') return ok(res, await scheduler.refreshDonghua());
    if (layer === 'catalog') {
      const started = catalog.buildFull({ force: q.get('force') === '1' });
      started.catch(() => {});
      return ok(res, { started: true, message: 'indeks dibangun di latar belakang' });
    }
    return fail(res, 400, 'INVALID_LAYER', 'layer harus home|episodes|donghua|catalog');
  }

  if (pathname.startsWith('/api/')) return fail(res, 404, 'NOT_FOUND', 'Endpoint tidak ada');

  // ---- Halaman ----
  if (
    pathname === '/' ||
    pathname === '/anime' ||
    pathname === '/donghua' ||
    pathname === '/jadwal' ||
    pathname === '/ongoing' ||
    pathname === '/koleksi' ||
    pathname === '/favorit' ||
    pathname === '/riwayat'
  ) {
    return serveIndex(res);
  }
  if (/^\/(anime|nonton|donghua|nonton-donghua)\/[\w.-]+$/.test(pathname)) return serveIndex(res);

  if (pathname === '/favicon.ico') return send(res, 204, '');
  return serveStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  res.on('finish', () => {
    if (req.url && req.url.startsWith('/api/')) {
      const ms = Date.now() - started;
      if (ms > 1500) console.log(`[slow] ${req.method} ${req.url} ${res.statusCode} ${ms}ms`);
    }
  });
  router(req, res).catch((err) => {
    console.error('[server]', err);
    if (!res.headersSent) fail(res, 500, 'INTERNAL', err.message);
  });
});

// Dipakai oleh handler serverless (api/index.js) yang tidak menjalankan boot().
let initialized = false;
function init() {
  if (initialized) return catalog.size();
  initialized = true;
  const size = catalog.load();
  console.log(`[init] indeks katalog dimuat: ${size} anime`);
  return size;
}

function boot() {
  init();
  const d = donghua.stats();
  console.log(`[boot] donghua: ${d.indexedSeries} judul terindeks dari ${d.source}`);
  server.listen(PORT, HOST, () => {
    console.log(`[boot] Anime Nusantara siap di http://${HOST}:${PORT}`);
    scheduler.start();
  });
}

// Entry point harus berupa fungsi/server yang valid bila Vercel memakai server.js
// sebagai root entrypoint ("Invalid export found in module server.cjs").
function handler(req, res) {
  return router(req, res).catch((err) => {
    console.error('[server]', err);
    if (!res.headersSent) fail(res, 500, 'INTERNAL', err.message);
    else res.end();
  });
}

if (require.main === module) boot();

module.exports = Object.assign(handler, { server, boot, init, router, apiStatus, getDetail });
