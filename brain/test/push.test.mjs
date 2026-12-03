// node test/push.test.mjs — plays the phone: decrypts what push.js sends and checks the VAPID signature.
import assert from 'node:assert';
import { encrypt, vapid, publicKey, b64u, unb64u } from '../src/push.js';

const S = crypto.subtle, te = new TextEncoder();
const hkdf = async (salt, ikm, info, len) => new Uint8Array(await S.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await S.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), len * 8));
const cat = (...a) => Uint8Array.from(a.flatMap(x => [...x]));

// the phone's own keys, as a browser makes them for a subscription
const ua = await S.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const uaPub = new Uint8Array(await S.exportKey('raw', ua.publicKey)), auth = crypto.getRandomValues(new Uint8Array(16));
const sub = { endpoint: 'https://web.push.apple.com/QGuQyavXutnMH0', keys: { p256dh: b64u(uaPub), auth: b64u(auth) } };

const text = JSON.stringify({ title: 'Jarvis', body: 'Recordatorio: llamar a mamá ñ 🎉' });
const body = await encrypt(sub, text);
// decrypt like the phone: header (salt, record size, key id = server public key), then aes128gcm
const salt = body.slice(0, 16), rs = new DataView(body.buffer).getUint32(16), idLen = body[20], asPub = body.slice(21, 21 + idLen);
assert.strictEqual(rs, 4096); assert.strictEqual(idLen, 65);
const asKey = await S.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
const secret = new Uint8Array(await S.deriveBits({ name: 'ECDH', public: asKey }, ua.privateKey, 256));
const ikm = await hkdf(auth, secret, cat(te.encode('WebPush: info\0'), uaPub, asPub), 32);
const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16), nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
const plain = new Uint8Array(await S.decrypt({ name: 'AES-GCM', iv: nonce }, await S.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), body.slice(21 + idLen)));
assert.strictEqual(plain[plain.length - 1], 2, 'last-record delimiter');
assert.strictEqual(new TextDecoder().decode(plain.slice(0, -1)), text, 'payload round trip');

// VAPID: a JWT for the push service's origin, signed with our key, verifiable with the public key we hand out
const kp = await S.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await S.exportKey('jwk', kp.privateKey);
const h = await vapid(sub.endpoint, jwk, 'https://jarvis.example');
const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h);
assert.strictEqual(k, publicKey(jwk));
const [hd, cl, sig] = jwt.split('.'), claims = JSON.parse(new TextDecoder().decode(unb64u(cl)));
assert.strictEqual(claims.aud, 'https://web.push.apple.com'); assert.ok(claims.exp > Date.now() / 1000);
const pub = await S.importKey('raw', unb64u(k), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
assert.ok(await S.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, unb64u(sig), te.encode(hd + '.' + cl)), 'VAPID signature');
console.log('push ok');
