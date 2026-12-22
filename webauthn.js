'use strict';
// WebAuthn (passkey) verification for the panel, using only Node's crypto.
// Implements the server side of the registration and login ceremonies:
// CBOR/COSE parsing, client data checks (challenge, origin, type), RP ID hash
// checks, signature verification (ES256/ES384/ES512, RS256/RS384/RS512,
// EdDSA), and signature counter clone detection.
const crypto = require('node:crypto');

// Errors carry an HTTP status: 400 for malformed input, 401 for failed checks.
class WebAuthnError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function bad(message) { return new WebAuthnError(400, message); }
function denied(message) { return new WebAuthnError(401, message); }

// --- Minimal CBOR decoder (RFC 8949) ---------------------------------------
// Supports the types WebAuthn attestation objects and COSE keys use:
// unsigned/negative integers, byte/text strings, arrays, maps, tags (skipped),
// and the simple values false/true/null. Indefinite lengths and floats are
// rejected: CTAP2 canonical CBOR (required for authenticator data) forbids
// them in these structures.
function readCbor(buf, offset = 0) {
  if (!Buffer.isBuffer(buf)) throw bad('Expected CBOR bytes.');
  const need = (n, what) => { if (offset + n > buf.length) throw bad(`CBOR ${what} is truncated.`); };
  need(1, 'item');
  const initial = buf[offset++];
  const major = initial >> 5;
  const ai = initial & 0x1f;
  let length = ai;
  if (ai >= 24) {
    if (ai === 31) throw bad('Indefinite-length CBOR is not supported.');
    const extra = ai === 24 ? 1 : ai === 25 ? 2 : ai === 26 ? 4 : 8;
    need(extra, 'length');
    length = 0;
    for (let i = 0; i < extra; i++) length = length * 256 + buf[offset++];
    if (!Number.isSafeInteger(length)) throw bad('CBOR length is too large.');
  }
  switch (major) {
    case 0: return { value: length, offset };
    case 1: return { value: -1 - length, offset };
    case 2: {
      need(length, 'byte string');
      return { value: buf.subarray(offset, offset + length), offset: offset + length };
    }
    case 3: {
      need(length, 'text string');
      return { value: buf.toString('utf8', offset, offset + length), offset: offset + length };
    }
    case 4: {
      const items = [];
      for (let i = 0; i < length; i++) {
        const item = readCbor(buf, offset);
        items.push(item.value);
        offset = item.offset;
      }
      return { value: items, offset };
    }
    case 5: {
      const map = new Map();
      for (let i = 0; i < length; i++) {
        const key = readCbor(buf, offset);
        const value = readCbor(buf, key.offset);
        map.set(key.value, value.value);
        offset = value.offset;
      }
      return { value: map, offset };
    }
    case 6: {
      const inner = readCbor(buf, offset); // Skip the tag number.
      return { value: inner.value, offset: inner.offset };
    }
    case 7:
      if (ai === 20) return { value: false, offset };
      if (ai === 21) return { value: true, offset };
      if (ai === 22 || ai === 23) return { value: null, offset };
      throw bad('Unsupported CBOR simple value.');
    default:
      throw bad('Unsupported CBOR type.');
  }
}

function decodeCbor(buf) {
  const { value, offset } = readCbor(buf, 0);
  if (offset !== buf.length) throw bad('Trailing bytes after CBOR value.');
  return value;
}

// --- COSE public keys (RFC 8152 §7) ----------------------------------------
const SIGNATURE_ALGORITHMS = {
  [-7]: { hash: 'sha256', kty: 2 },   // ES256
  [-35]: { hash: 'sha384', kty: 2 },  // ES384
  [-36]: { hash: 'sha512', kty: 2 },  // ES512
  [-257]: { hash: 'sha256', kty: 3 }, // RS256
  [-258]: { hash: 'sha384', kty: 3 }, // RS384
  [-259]: { hash: 'sha512', kty: 3 }, // RS512
  [-8]: { hash: null, kty: 1 },       // EdDSA (Ed25519/Ed448)
};

function coseToKey(input) {
  const cose = Buffer.isBuffer(input) ? decodeCbor(input) : input;
  if (!(cose instanceof Map)) throw bad('COSE key is not a CBOR map.');
  const kty = cose.get(1);
  const bytesOf = (label, keyId) => {
    const value = cose.get(keyId);
    if (!Buffer.isBuffer(value) || value.length === 0 || value.length > 512) throw bad(`COSE key is missing ${label}.`);
    return value;
  };
  const finish = (jwk, defaultAlg) => {
    const explicit = typeof cose.get(3) === 'number' ? cose.get(3) : null;
    const algorithm = explicit === null ? defaultAlg : explicit;
    const spec = SIGNATURE_ALGORITHMS[algorithm];
    if (!spec || spec.kty !== kty) throw bad('Unsupported signature algorithm.');
    let keyObject;
    try { keyObject = crypto.createPublicKey({ key: jwk, format: 'jwk' }); }
    catch { throw bad('Passkey public key is invalid.'); }
    return { algorithm, hash: spec.hash, keyObject };
  };
  if (kty === 2) { // Elliptic curve
    const curves = {
      1: { crv: 'P-256', alg: -7, coord: 32 },
      2: { crv: 'P-384', alg: -35, coord: 48 },
      3: { crv: 'P-521', alg: -36, coord: 66 },
    };
    const curve = curves[cose.get(-1)];
    if (!curve) throw bad('Unsupported elliptic curve.');
    return finish({ kty: 'EC', crv: curve.crv, x: bytesOf('x', -2).toString('base64url'), y: bytesOf('y', -3).toString('base64url') }, curve.alg);
  }
  if (kty === 3) { // RSA
    return finish({ kty: 'RSA', n: bytesOf('n', -1).toString('base64url'), e: bytesOf('e', -2).toString('base64url') }, -257);
  }
  if (kty === 1) { // OKP (Ed25519/Ed448)
    const curves = { 6: 'Ed25519', 7: 'Ed448' };
    const crv = curves[cose.get(-1)];
    if (!crv) throw bad('Unsupported OKP curve.');
    return finish({ kty: 'OKP', crv, x: bytesOf('x', -2).toString('base64url') }, -8);
  }
  throw bad('Unsupported COSE key type.');
}

// --- Signature verification -------------------------------------------------
function derInteger(buf) {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start++;
  let value = buf.subarray(start);
  if (value.length === 0) value = Buffer.from([0]);
  if (value[0] & 0x80) value = Buffer.concat([Buffer.from([0]), value]);
  return Buffer.concat([Buffer.from([0x02, value.length]), value]);
}
function rawEcdsaToDer(signature, coordLength) {
  if (signature.length !== coordLength * 2) return null;
  const body = Buffer.concat([derInteger(signature.subarray(0, coordLength)), derInteger(signature.subarray(coordLength))]);
  const header = body.length < 128 ? Buffer.from([0x30, body.length]) : Buffer.from([0x30, 0x81, body.length]);
  return Buffer.concat([header, body]);
}

function verifySignature({ keyObject, hash }, data, signature) {
  if (!Buffer.isBuffer(signature) || signature.length === 0 || signature.length > 1024) return false;
  if (hash === null) return crypto.verify(null, data, keyObject, signature);
  if (crypto.verify(hash, data, keyObject, signature)) return true;
  // A few authenticators return raw r||s instead of DER for ECDSA; retry with
  // the DER encoding Node expects.
  if (keyObject.asymmetricKeyType === 'ec') {
    const coord = { 'P-256': 32, 'P-384': 48, 'P-521': 66 }[keyObject.asymmetricKeyDetails && keyObject.asymmetricKeyDetails.namedCurve];
    if (coord) {
      const der = rawEcdsaToDer(signature, coord);
      if (der && crypto.verify(hash, data, keyObject, der)) return true;
    }
  }
  return false;
}

// --- Authenticator data and client data ------------------------------------
function parseAuthenticatorData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) throw bad('Authenticator data is truncated.');
  const out = {
    rpIdHash: buf.subarray(0, 32),
    flags: buf[32],
    counter: buf.readUInt32BE(33),
    userPresent: (buf[32] & 0x01) !== 0,
    userVerified: (buf[32] & 0x04) !== 0,
    credentialId: null,
    coseKeyBytes: null,
  };
  if (out.flags & 0x40) { // Attested credential data follows.
    const base = 37;
    if (buf.length < base + 18) throw bad('Attested credential data is truncated.');
    const credentialLength = buf.readUInt16BE(base + 16);
    const credentialStart = base + 18;
    const credentialEnd = credentialStart + credentialLength;
    if (credentialLength === 0 || buf.length < credentialEnd) throw bad('Credential id is truncated.');
    out.credentialId = buf.subarray(credentialStart, credentialEnd);
    const { value, offset } = readCbor(buf, credentialEnd);
    out.coseKeyBytes = buf.subarray(credentialEnd, offset);
    out.coseKey = value;
  }
  return out;
}

function parseClientData(clientDataJSON) {
  if (!Buffer.isBuffer(clientDataJSON) || clientDataJSON.length === 0 || clientDataJSON.length > 4096) throw bad('Missing or oversized client data.');
  let client;
  try { client = JSON.parse(clientDataJSON.toString('utf8')); }
  catch { throw bad('Client data is not valid JSON.'); }
  if (!client || typeof client !== 'object') throw bad('Client data is not a JSON object.');
  return client;
}

function checkClientData(client, { type, challenge, expectedRpId, expectedOrigins }) {
  if (client.type !== type) throw denied('Unexpected passkey ceremony type.');
  if (typeof client.challenge !== 'string' || client.challenge !== challenge) throw denied('Passkey challenge does not match.');
  if (typeof client.origin !== 'string' || !originMatches(client.origin, expectedRpId, expectedOrigins)) throw denied('Passkey was created for a different site.');
}

function originMatches(origin, expectedRpId, expectedOrigins) {
  if (Array.isArray(expectedOrigins) && expectedOrigins.length > 0) return expectedOrigins.includes(origin);
  let url;
  try { url = new URL(origin); } catch { return false; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  const rpId = String(expectedRpId || '').toLowerCase();
  return host === rpId || host.endsWith('.' + rpId);
}

function rpIdHashMatches(authData, expectedRpId) {
  return crypto.timingSafeEqual(authData.rpIdHash, crypto.createHash('sha256').update(String(expectedRpId)).digest());
}

// --- Ceremonies -------------------------------------------------------------
// Registration: parse the "none" attestation object, check the client data
// and RP ID, and return the new credential for storage.
function verifyRegistration({ attestationObject, clientDataJSON, challenge, expectedRpId, expectedOrigins }) {
  if (!Buffer.isBuffer(attestationObject) || attestationObject.length === 0 || attestationObject.length > 8192) throw bad('Missing or oversized attestation object.');
  let attestation;
  try { attestation = decodeCbor(attestationObject); }
  catch (error) { if (error instanceof WebAuthnError) throw error; throw bad('Attestation object is not valid CBOR.'); }
  if (!(attestation instanceof Map)) throw bad('Attestation object is not a CBOR map.');
  if (attestation.get('fmt') !== 'none') throw bad('Unsupported attestation format. Enable attestation "none" in the client.');
  const attestationStatement = attestation.get('attStmt');
  if (attestationStatement instanceof Map && attestationStatement.size > 0) throw bad('Unexpected attestation statement.');
  const authDataBytes = attestation.get('authData');
  if (!Buffer.isBuffer(authDataBytes)) throw bad('Attestation is missing authenticator data.');

  const client = parseClientData(clientDataJSON);
  checkClientData(client, { type: 'webauthn.create', challenge, expectedRpId, expectedOrigins });

  const authData = parseAuthenticatorData(authDataBytes);
  if (!authData.userPresent) throw denied('Passkey registration requires a user presence check.');
  if (!rpIdHashMatches(authData, expectedRpId)) throw denied('Passkey was created for a different site.');
  if (!authData.credentialId || !authData.coseKeyBytes) throw bad('Attestation did not include credential data.');

  // Parsing the COSE key validates it and resolves the signature algorithm.
  const { algorithm } = coseToKey(authData.coseKeyBytes);
  return {
    credentialId: authData.credentialId,
    publicKeyCose: authData.coseKeyBytes,
    algorithm,
    counter: authData.counter,
  };
}

// Login: verify the assertion signature over authenticatorData and the hash of
// client data, check the client data and RP ID, and enforce the counter.
function verifyAssertion({ authenticatorData, clientDataJSON, signature, challenge, expectedRpId, expectedOrigins, publicKeyCose, algorithm, counter }) {
  const client = parseClientData(clientDataJSON);
  checkClientData(client, { type: 'webauthn.get', challenge, expectedRpId, expectedOrigins });

  if (!Buffer.isBuffer(authenticatorData)) throw bad('Missing authenticator data.');
  const authData = parseAuthenticatorData(authenticatorData);
  if (!authData.userPresent) throw denied('Passkey login requires a user presence check.');
  if (!rpIdHashMatches(authData, expectedRpId)) throw denied('Passkey was created for a different site.');

  const key = coseToKey(publicKeyCose);
  const storedAlgorithm = Number.isInteger(algorithm) ? algorithm : key.algorithm;
  const spec = SIGNATURE_ALGORITHMS[storedAlgorithm];
  if (!spec) throw bad('Unsupported signature algorithm.');
  const signedData = Buffer.concat([authenticatorData, crypto.createHash('sha256').update(clientDataJSON).digest()]);
  if (!verifySignature({ keyObject: key.keyObject, hash: spec.hash }, signedData, signature)) throw denied('Passkey signature is invalid.');

  const stored = Number.isInteger(counter) ? counter : 0;
  const seen = authData.counter;
  if (stored > 0 && seen > 0 && seen <= stored) throw denied('Passkey counter went backwards; the passkey may have been cloned.');
  return { counter: Math.max(stored, seen) };
}

module.exports = {
  WebAuthnError,
  SIGNATURE_ALGORITHMS,
  decodeCbor,
  readCbor,
  coseToKey,
  parseAuthenticatorData,
  parseClientData,
  originMatches,
  verifyRegistration,
  verifyAssertion,
};
