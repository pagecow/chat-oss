// Independent check of the Tauri updater signatures on release artifacts.
//
// WHY THIS EXISTS: every other gate in the release runbook (size, tar structure,
// Info.plist version, notarization) is blind to an artifact signed with the WRONG
// key. That failure is silent and total: each installed copy downloads the update,
// fails minisign verification against the public key baked into the app, and
// refuses to install it — for that platform, for every user. CI signs the Windows
// and Linux artifacts with the TAURI_SIGNING_PRIVATE_KEY *repository secret*, so a
// mis-pasted or rotated secret is exactly how it happens. This script proves —
// BEFORE you publish — that every `.sig` is a valid signature of its artifact
// under the public key in src-tauri/tauri.conf.json.
//
// usage:
//   node scripts/verify-updater-sig.mjs <artifact> <artifact.sig> [<artifact> <artifact.sig> ...]
//   node scripts/verify-updater-sig.mjs --selftest     (known-answer + negative controls; no files needed)
//
// Exit 0 only if every pair verifies. The `.sig` file is base64 of a minisign
// signature file: algorithm "ED" = Ed25519 over the BLAKE2b-512 hash of the file
// ("prehashed"), plus a second signature over (signature || trusted comment).
// Both are checked, the way the updater's `minisign-verify` does.
//
// Plain Node (crypto has native Ed25519 + blake2b512), no dependencies, no shell —
// runs the same on macOS, Windows, Linux. It only reads files; it never runs them.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const CONF = fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url));
// DER SubjectPublicKeyInfo prefix that turns a raw 32-byte Ed25519 key into an importable one.
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const b64 = (s) => Buffer.from(s.trim(), 'base64');

export function edVerify(sig, msg, rawPk) {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, rawPk]), format: 'der', type: 'spki' });
    return verify(null, msg, key, sig);
  } catch {
    return false;
  }
}

export function parsePubkey(pubB64) {
  const lines = b64(pubB64).toString('utf8').split('\n').filter((l) => l.trim());
  const raw = b64(lines[1] ?? '');
  if (raw.length !== 42 || raw.subarray(0, 2).toString() !== 'Ed') throw new Error('unexpected public key format');
  return { keyId: raw.subarray(2, 10), pk: raw.subarray(10) };
}

// A Tauri `.sig` is base64 of the minisign signature file; accept the plain text too.
function sigText(content) {
  const t = content.trim();
  return t.startsWith('untrusted comment:') ? t : b64(t).toString('utf8');
}

function parseSig(text) {
  const L = text.split('\n');
  const raw = b64(L[1] ?? '');
  if (raw.length !== 74) throw new Error(`unexpected signature length ${raw.length} (want 74)`);
  if (!(L[2] ?? '').startsWith('trusted comment: ')) throw new Error('signature has no trusted comment');
  return {
    algo: raw.subarray(0, 2).toString(),
    keyId: raw.subarray(2, 10),
    sig: raw.subarray(10),
    trusted: L[2].slice('trusted comment: '.length),
    gsig: b64(L[3] ?? ''),
  };
}

export async function verifyArtifact(pubB64, sigContent, openStream) {
  const { keyId: pubKeyId, pk } = parsePubkey(pubB64);
  const { algo, keyId, sig, trusted, gsig } = parseSig(sigText(sigContent));
  let msg;
  if (algo === 'ED') {
    const h = createHash('blake2b512');
    for await (const chunk of openStream()) h.update(chunk);
    msg = h.digest();
  } else if (algo === 'Ed') {
    const parts = [];
    for await (const chunk of openStream()) parts.push(chunk);
    msg = Buffer.concat(parts);
  } else {
    throw new Error(`unknown signature algorithm "${algo}"`);
  }
  return {
    algo,
    trusted,
    keyIdMatches: keyId.equals(pubKeyId),
    signatureOk: edVerify(sig, msg, pk),
    trustedCommentOk: edVerify(gsig, Buffer.concat([sig, Buffer.from(trusted, 'utf8')]), pk),
  };
}

async function selftest() {
  // 1. Known-answer test for the primitive: RFC 8032 section 7.1, test 1 (empty message).
  const pk = Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex');
  const sg = Buffer.from(
    'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    'hex',
  );
  assert.ok(edVerify(sg, Buffer.alloc(0), pk), 'the RFC 8032 vector must verify');
  const flipped = Buffer.from(sg);
  flipped[5] ^= 1;
  assert.ok(!edVerify(flipped, Buffer.alloc(0), pk), 'a flipped signature bit must FAIL');
  assert.ok(!edVerify(sg, Buffer.from([0]), pk), 'a different message must FAIL');

  // 2. The minisign container + prehash path, with throwaway keys — including the one
  //    case this script exists for: a signature made by a DIFFERENT key that claims
  //    the right key id.
  const mk = () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return { privateKey, rawPk: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32) };
  };
  const real = mk();
  const impostor = mk();
  const keyId = randomBytes(8);
  const pubB64 = Buffer.from(
    `untrusted comment: minisign public key: ${keyId.toString('hex').toUpperCase()}\n` +
      `${Buffer.concat([Buffer.from('Ed'), keyId, real.rawPk]).toString('base64')}\n`,
  ).toString('base64');
  const data = randomBytes(300_000);
  const trusted = 'timestamp:1\tfile:synthetic.bin';
  const box = (signer, kid, data2, comment) => {
    const s = sign(null, createHash('blake2b512').update(data2).digest(), signer);
    const g = sign(null, Buffer.concat([s, Buffer.from(trusted)]), signer);
    return Buffer.from(
      `untrusted comment: signature from tauri secret key\n` +
        `${Buffer.concat([Buffer.from('ED'), kid, s]).toString('base64')}\n` +
        `trusted comment: ${comment}\n${g.toString('base64')}\n`,
    ).toString('base64');
  };
  const open = (buf) => () => Readable.from([buf]);

  const good = await verifyArtifact(pubB64, box(real.privateKey, keyId, data, trusted), open(data));
  assert.ok(good.keyIdMatches && good.signatureOk && good.trustedCommentOk, 'a correct signature must pass');

  const tampered = await verifyArtifact(pubB64, box(real.privateKey, keyId, data, trusted), open(Buffer.concat([data, Buffer.from('x')])));
  assert.ok(!tampered.signatureOk, 'a modified artifact must FAIL');

  const wrongId = await verifyArtifact(pubB64, box(real.privateKey, randomBytes(8), data, trusted), open(data));
  assert.ok(!wrongId.keyIdMatches, 'a different key id must be flagged');

  const wrongKey = await verifyArtifact(pubB64, box(impostor.privateKey, keyId, data, trusted), open(data));
  assert.ok(wrongKey.keyIdMatches && !wrongKey.signatureOk, 'a signature from a DIFFERENT key with the right id must FAIL');

  const wrongComment = await verifyArtifact(pubB64, box(real.privateKey, keyId, data, 'timestamp:2\tfile:other'), open(data));
  assert.ok(!wrongComment.trustedCommentOk, 'a tampered trusted comment must FAIL');

  console.log('selftest: PASS (RFC 8032 vector + 2 negative primitive controls + minisign round trip + 4 negative container controls)');
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--selftest') return selftest();
  if (args.length < 2 || args.length % 2 !== 0) {
    console.error('usage: node scripts/verify-updater-sig.mjs <artifact> <artifact.sig> [<artifact> <artifact.sig> ...]\n       node scripts/verify-updater-sig.mjs --selftest');
    process.exit(2);
  }
  const pubB64 = JSON.parse(readFileSync(CONF, 'utf8')).plugins.updater.pubkey;
  console.log(`app public key id (src-tauri/tauri.conf.json): ${parsePubkey(pubB64).keyId.toString('hex').toUpperCase()}`);
  let allOk = true;
  for (let i = 0; i < args.length; i += 2) {
    const [artifact, sigFile] = [args[i], args[i + 1]];
    const r = await verifyArtifact(pubB64, readFileSync(sigFile, 'utf8'), () => createReadStream(artifact));
    const ok = r.keyIdMatches && r.signatureOk && r.trustedCommentOk;
    allOk &&= ok;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${basename(artifact)}  algo=${r.algo} key_id_match=${r.keyIdMatches} signature_ok=${r.signatureOk} trusted_comment_ok=${r.trustedCommentOk}\n      signed: ${r.trusted}`,
    );
  }
  console.log(allOk ? 'RESULT: ALL SIGNATURES VALID' : 'RESULT: SIGNATURE FAILURE — DO NOT PUBLISH');
  process.exit(allOk ? 0 : 1);
}

// Only run when executed directly (so the helpers stay importable).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`verify-updater-sig: ${err.message}`);
    process.exit(2);
  });
}
