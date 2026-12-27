'use strict';
// Login sosial Google / Facebook / Apple (OAuth2 authorization code flow).
// Tanpa kredensial provider di .env, provider dianggap tidak dikonfigurasi
// dan tombolnya tidak ditampilkan. Lihat .env.example untuk daftar variabel.
const crypto = require('crypto');

const PROVIDERS = ['google', 'facebook', 'apple', 'twitter'];

function env(name) {
  return String(process.env[name] || '').trim();
}

function configured(provider) {
  if (provider === 'google') return Boolean(env('GOOGLE_CLIENT_ID') && env('GOOGLE_CLIENT_SECRET'));
  if (provider === 'facebook') return Boolean(env('FACEBOOK_CLIENT_ID') && env('FACEBOOK_CLIENT_SECRET'));
  if (provider === 'apple') {
    return Boolean(
      env('APPLE_CLIENT_ID') && env('APPLE_TEAM_ID') && env('APPLE_KEY_ID') &&
      (env('APPLE_PRIVATE_KEY') || env('APPLE_PRIVATE_KEY_PATH'))
    );
  }
  if (provider === 'twitter') return Boolean(env('TWITTER_CLIENT_ID') && env('TWITTER_CLIENT_SECRET'));
  return false;
}

function listConfigured() {
  return PROVIDERS.filter(configured);
}

function authorizationUrl(provider, redirectUri, state, codeChallenge) {
  const q = new URLSearchParams();
  if (provider === 'google') {
    q.set('client_id', env('GOOGLE_CLIENT_ID'));
    q.set('redirect_uri', redirectUri);
    q.set('response_type', 'code');
    q.set('scope', 'openid email profile');
    q.set('state', state);
    q.set('prompt', 'select_account');
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + q.toString();
  }
  if (provider === 'facebook') {
    q.set('client_id', env('FACEBOOK_CLIENT_ID'));
    q.set('redirect_uri', redirectUri);
    q.set('response_type', 'code');
    q.set('scope', 'email,public_profile');
    q.set('state', state);
    return 'https://www.facebook.com/v19.0/dialog/oauth?' + q.toString();
  }
  if (provider === 'apple') {
    q.set('client_id', env('APPLE_CLIENT_ID'));
    q.set('redirect_uri', redirectUri);
    q.set('response_type', 'code');
    q.set('scope', 'name email');
    q.set('state', state);
    q.set('response_mode', 'form_post');
    return 'https://appleid.apple.com/auth/authorize?' + q.toString();
  }
  if (provider === 'twitter') {
    q.set('client_id', env('TWITTER_CLIENT_ID'));
    q.set('redirect_uri', redirectUri);
    q.set('response_type', 'code');
    q.set('scope', 'tweet.read users.read offline.access');
    q.set('state', state);
    q.set('code_challenge', codeChallenge);
    q.set('code_challenge_method', 'S256');
    return 'https://x.com/i/oauth2/authorize?' + q.toString();
  }
  throw Object.assign(new Error('Provider tidak dikenal'), { code: 'PROVIDER_UNKNOWN' });
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, Object.assign({ signal: AbortSignal.timeout(20000) }, options));
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) {
    const pesan = body && (body.error_description || (body.error && body.error.message) || body.error);
    throw Object.assign(new Error('Respons provider gagal (' + res.status + ')' + (pesan ? ': ' + pesan : '')), { code: 'PROVIDER_ERROR' });
  }
  return body;
}

function postForm(url, params, extraHeaders) {
  return fetchJson(url, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, extraHeaders || {}),
    body: new URLSearchParams(params).toString(),
  });
}

// ---- Apple: client_secret adalah JWT ES256 yang ditandatangani kunci .p8 ----
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function appleClientSecret() {
  const clientId = env('APPLE_CLIENT_ID');
  let pem = env('APPLE_PRIVATE_KEY');
  if (!pem && env('APPLE_PRIVATE_KEY_PATH')) {
    const fs = require('fs');
    pem = fs.readFileSync(env('APPLE_PRIVATE_KEY_PATH'), 'utf8');
  }
  pem = pem.replace(/\\n/g, '\n');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: env('APPLE_KEY_ID'), typ: 'JWT' }));
  const body = b64url(JSON.stringify({
    iss: env('APPLE_TEAM_ID'),
    iat: now,
    exp: now + 600,
    aud: 'https://appleid.apple.com',
    sub: clientId,
  }));
  const signingInput = head + '.' + body;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: pem,
    dsaEncoding: 'ieee-p1363',
  });
  return signingInput + '.' + b64url(sig);
}

let jwksCache = { at: 0, keys: null };
async function verifyAppleIdToken(idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw Object.assign(new Error('id_token Apple tidak valid'), { code: 'APPLE_TOKEN_INVALID' });
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  if (!jwksCache.keys || Date.now() - jwksCache.at > 3600 * 1000) {
    const jwks = await fetchJson('https://appleid.apple.com/auth/keys');
    jwksCache = { at: Date.now(), keys: jwks.keys || [] };
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw Object.assign(new Error('Kunci Apple tidak ditemukan'), { code: 'APPLE_TOKEN_INVALID' });
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const okSig = crypto.verify(
    'sha256',
    Buffer.from(parts[0] + '.' + parts[1]),
    { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(parts[2], 'base64url')
  );
  if (!okSig) throw Object.assign(new Error('Tanda tangan id_token Apple tidak valid'), { code: 'APPLE_TOKEN_INVALID' });
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (payload.iss !== 'https://appleid.apple.com' || !aud.includes(env('APPLE_CLIENT_ID')) || !payload.exp || payload.exp * 1000 < Date.now()) {
    throw Object.assign(new Error('Klaim id_token Apple tidak valid'), { code: 'APPLE_TOKEN_INVALID' });
  }
  return payload;
}

async function exchangeCode(provider, code, redirectUri, codeVerifier) {
  if (provider === 'google') {
    const tok = await postForm('https://oauth2.googleapis.com/token', {
      code,
      client_id: env('GOOGLE_CLIENT_ID'),
      client_secret: env('GOOGLE_CLIENT_SECRET'),
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    const profile = await fetchJson('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + tok.access_token },
    });
    return {
      provider,
      sub: String(profile.sub || ''),
      email: String(profile.email || '').toLowerCase(),
      name: String(profile.name || ''),
      picture: String(profile.picture || ''),
    };
  }
  if (provider === 'facebook') {
    const tok = await fetchJson(
      'https://graph.facebook.com/v19.0/oauth/access_token?' + new URLSearchParams({
        client_id: env('FACEBOOK_CLIENT_ID'),
        client_secret: env('FACEBOOK_CLIENT_SECRET'),
        redirect_uri: redirectUri,
        code,
      })
    );
    const p = await fetchJson(
      'https://graph.facebook.com/v19.0/me?' + new URLSearchParams({
        fields: 'id,name,email,picture',
        access_token: tok.access_token,
      })
    );
    return {
      provider,
      sub: String(p.id || ''),
      email: String(p.email || '').toLowerCase(),
      name: String(p.name || ''),
      picture: (p.picture && p.picture.data && p.picture.data.url) || '',
    };
  }
  if (provider === 'apple') {
    const tok = await postForm('https://appleid.apple.com/auth/token', {
      code,
      client_id: env('APPLE_CLIENT_ID'),
      client_secret: appleClientSecret(),
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    const payload = await verifyAppleIdToken(tok.id_token);
    return {
      provider,
      sub: String(payload.sub || ''),
      email: String(payload.email || '').toLowerCase(),
      name: '',
      picture: '',
    };
  }
  if (provider === 'twitter') {
    const basic = Buffer.from(env('TWITTER_CLIENT_ID') + ':' + env('TWITTER_CLIENT_SECRET')).toString('base64');
    const tok = await postForm('https://api.x.com/2/oauth2/token', {
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      code_verifier: codeVerifier || '',
    }, { Authorization: 'Basic ' + basic });
    const me = await fetchJson('https://api.x.com/2/users/me', {
      headers: { Authorization: 'Bearer ' + tok.access_token },
    });
    const u = me.data || {};
    return {
      provider,
      sub: String(u.id || ''),
      email: '',
      name: String(u.name || u.username || ''),
      picture: String(u.profile_image_url || ''),
    };
  }
  throw Object.assign(new Error('Provider tidak dikenal'), { code: 'PROVIDER_UNKNOWN' });
}

module.exports = { PROVIDERS, configured, listConfigured, authorizationUrl, exchangeCode };
