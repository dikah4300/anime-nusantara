
'use strict';
// Penyimpanan akun & sesi. Default: berkas lokal lewat lib/store.
// Bila UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN diisi, akun disimpan
// di Redis (Upstash) sehingga sama di semua perangkat/instance dan tidak
// hilang saat serverless dingin (kasus Vercel: /tmp selalu mulai kosong).
const store = require('./store');

const URL_REST = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const remoteAktif = Boolean(URL_REST && TOKEN);

async function remoteGet(key) {
  const res = await fetch(URL_REST + '/get/' + encodeURIComponent(key), {
    headers: { Authorization: 'Bearer ' + TOKEN },
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new Error('Redis GET gagal (' + res.status + ')');
  return body.result == null ? null : JSON.parse(body.result);
}

async function remoteSet(key, value) {
  const res = await fetch(URL_REST + '/set/' + encodeURIComponent(key), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify(value),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('Redis SET gagal (' + res.status + ')');
}

async function load(key, fileName) {
  if (remoteAktif) {
    const dariRedis = await remoteGet(key);
    if (dariRedis && typeof dariRedis === 'object') return dariRedis;
    // Migrasi pertama: pakai berkas lokal yang sudah ada bila Redis masih kosong.
    const lokal = store.read(fileName, null);
    if (lokal && typeof lokal === 'object' && Object.keys(lokal).length) {
      await remoteSet(key, lokal).catch((e) => console.error('[authstore] migrasi gagal:', e.message));
      return lokal;
    }
    return {};
  }
  const lokal = store.read(fileName, null);
  return lokal && typeof lokal === 'object' ? lokal : {};
}

async function save(key, fileName, value) {
  if (remoteAktif) return remoteSet(key, value);
  store.write(fileName, value);
}

module.exports = {
  remoteAktif,
  loadUsers: () => load('an:users', 'users'),
  saveUsers: (v) => save('an:users', 'users', v),
  loadSessions: () => load('an:sessions', 'sessions'),
  saveSessions: (v) => save('an:sessions', 'sessions', v),
};
