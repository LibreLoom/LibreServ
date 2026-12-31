import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';

import vectors from '../../../../luna/crates/lunad/src/backup/offsite/vectors.json';
import {
	aesOpen,
	aesSeal,
	aesSealWith,
	canonical,
	chunkId,
	decrypt,
	derive,
	encrypt,
	encryptWith,
	entropyToPhrase,
	hmacSha256Hex,
	newEntropy,
	open,
	packId,
	phraseToEntropy,
	scopeKeysFromSeed,
	seal,
	sealWith,
	sha256Hex,
	checkPublicKey,
	SEAL_PUBLIC_LEN,
	SEAL_SECRET_LEN,
	SIG_LEN,
	SIG_PUBLIC_LEN,
	sign,
	signerPublic,
	verify,
} from './backupCrypto.js';

const hex = (s) => hexToBytes(s);
const LUNA_ID = vectors.luna_id;
const ENTROPY = hex(vectors.entropy);
const KEYS = derive(ENTROPY, LUNA_ID);

describe('vectors.json (byte for byte)', () => {
	it('derives the same phrase and keys', () => {
		expect(entropyToPhrase(ENTROPY)).toBe(vectors.phrase);
		expect(bytesToHex(KEYS.sealSecret)).toBe(vectors.seal_secret);
		expect(bytesToHex(KEYS.sealPublic)).toBe(vectors.seal_public);
		expect(bytesToHex(KEYS.selfKey)).toBe(vectors.self_key);
		expect(bytesToHex(KEYS.authSecret)).toBe(vectors.auth_secret);
		expect(bytesToHex(KEYS.authPublic)).toBe(vectors.auth_public);
	});

	it('reads the phrase back to the same entropy', () => {
		expect(phraseToEntropy(vectors.phrase)).toEqual(ENTROPY);
	});

	it('signs and verifies like the Rust signer', () => {
		const seed = hex(vectors.signer_seed);
		const msg = utf8ToBytes('snapshot record');
		expect(bytesToHex(signerPublic(seed))).toBe(vectors.signer_public);
		const sig = sign(seed, 'snapshot', msg);
		expect(verify(hex(vectors.signer_public), 'snapshot', msg, sig)).toBe(true);
		const again = sign(seed, 'snapshot', msg);
		expect(bytesToHex(again)).not.toBe(bytesToHex(sig));
		expect(verify(hex(vectors.signer_public), 'snapshot', msg, again)).toBe(true);
	});

	it('computes chunk ids, pack ids and canonical bytes', () => {
		const dedupKey = new Uint8Array(32).fill(0xa5);
		expect(bytesToHex(chunkId(dedupKey, utf8ToBytes('luna chunk one')))).toBe(vectors.chunk_id);
		expect(bytesToHex(packId(utf8ToBytes('ciphertext bytes')))).toBe(vectors.pack_id);
		const bytes = canonical([
			['luna_id', utf8ToBytes(LUNA_ID)],
			['protection', utf8ToBytes('p1')],
			['version', Uint8Array.of(0, 0, 0, 2)],
		]);
		expect(bytesToHex(bytes)).toBe(vectors.canonical);
	});

	it('reproduces the seal vector', () => {
		const s = vectors.seal;
		const sealed = sealWith(
			hex(s.ephemeral_secret),
			hex(s.mlkem_message),
			hex(s.nonce),
			KEYS.sealPublic,
			hex(s.aad),
			hex(s.msg),
		);
		expect(bytesToHex(sealed)).toBe(s.sealed);
		expect(open(KEYS.sealSecret, hex(s.aad), hex(s.sealed))).toEqual(hex(s.msg));
	});

	it('reproduces the 24-word vector', () => {
		const long = vectors.long;
		expect(entropyToPhrase(hex(long.entropy))).toBe(long.phrase);
		expect(phraseToEntropy(long.phrase)).toEqual(hex(long.entropy));
		const keys = derive(hex(long.entropy), LUNA_ID);
		expect(bytesToHex(keys.sealSecret)).toBe(long.seal_secret);
		expect(bytesToHex(keys.sealPublic)).toBe(long.seal_public);
		expect(bytesToHex(keys.selfKey)).toBe(long.self_key);
		expect(bytesToHex(keys.authPublic)).toBe(long.auth_public);
	});

	it('refuses entropy of any other length', () => {
		expect(() => derive(new Uint8Array(20), LUNA_ID)).toThrow('32 bytes');
	});

	it('reproduces the encrypt vector', () => {
		const e = vectors.encrypt;
		const sealed = encryptWith(hex(e.key), hex(e.nonce), hex(e.aad), hex(e.msg));
		expect(bytesToHex(sealed)).toBe(e.sealed);
		expect(decrypt(hex(e.key), hex(e.aad), hex(e.sealed))).toEqual(hex(e.msg));
	});

	it('reproduces the AES-256-GCM vector the pack body and index use', async () => {
		const a = vectors.aes;
		const sealed = await aesSealWith(hex(a.key), hex(a.nonce), hex(a.aad), hex(a.msg));
		expect(bytesToHex(sealed)).toBe(a.sealed);
		expect(await aesOpen(hex(a.key), hex(a.aad), hex(a.sealed))).toEqual(hex(a.msg));
		expect(await sha256Hex(hex(a.msg))).toBe(bytesToHex(sha256(hex(a.msg))));
		expect(await hmacSha256Hex(hex(a.key), hex(a.msg))).toBe(bytesToHex(hmac(sha256, hex(a.key), hex(a.msg))));
	});
});

describe('AES-256-GCM, the bulk cipher', () => {
	it('round trips and rejects a wrong key, a wrong aad, tampering and a short blob', async () => {
		const key = new Uint8Array(32).fill(7);
		const aad = utf8ToBytes('pack-aad');
		const msg = utf8ToBytes('a pack body, in full');
		const sealed = await aesSeal(key, aad, msg);
		expect(await aesOpen(key, aad, sealed)).toEqual(msg);

		await expect(aesOpen(new Uint8Array(32).fill(8), aad, sealed)).rejects.toThrow(/could not be opened/);
		await expect(aesOpen(key, utf8ToBytes('other'), sealed)).rejects.toThrow(/could not be opened/);
		const tampered = sealed.slice();
		tampered[tampered.length - 1] ^= 1;
		await expect(aesOpen(key, aad, tampered)).rejects.toThrow(/could not be opened/);
		await expect(aesOpen(key, aad, sealed.slice(0, 20))).rejects.toThrow('This encrypted data is too short to be valid.');
	});

	it('uses a fresh nonce every time, so the same body never seals alike', async () => {
		const key = new Uint8Array(32).fill(7);
		const msg = utf8ToBytes('the same bytes twice');
		const a = await aesSeal(key, utf8ToBytes('aad'), msg);
		const b = await aesSeal(key, utf8ToBytes('aad'), msg);
		expect(bytesToHex(a)).not.toBe(bytesToHex(b));
		expect(a.slice(0, 12)).not.toEqual(b.slice(0, 12));
	});
});

describe('seal and open', () => {
	it('round trips with random keys', () => {
		const sealed = seal(KEYS.sealPublic, utf8ToBytes('aad'), utf8ToBytes('hello'));
		expect(open(KEYS.sealSecret, utf8ToBytes('aad'), sealed)).toEqual(utf8ToBytes('hello'));
	});

	it('rejects the wrong key, wrong aad, tampering and short input', () => {
		const other = derive(new Uint8Array(32).fill(9), LUNA_ID);
		const aad = utf8ToBytes('aad');
		const sealed = seal(KEYS.sealPublic, aad, utf8ToBytes('hello'));
		expect(() => open(other.sealSecret, aad, sealed)).toThrow(
			'This sealed copy could not be opened. It was changed, or it was sealed to a different key.',
		);
		expect(() => open(KEYS.sealSecret, utf8ToBytes('other'), sealed)).toThrow(/could not be opened/);
		const tampered = sealed.slice();
		tampered[tampered.length - 1] ^= 1;
		expect(() => open(KEYS.sealSecret, aad, tampered)).toThrow(/could not be opened/);
		expect(() => open(KEYS.sealSecret, aad, sealed.slice(0, 10))).toThrow('This sealed copy is too short to be valid.');
	});

	it('seals and opens with a 24-word phrase', () => {
		const long = derive(new Uint8Array(32).fill(5), LUNA_ID);
		const sealed = seal(long.sealPublic, utf8ToBytes('aad'), utf8ToBytes('hello'));
		expect(open(long.sealSecret, utf8ToBytes('aad'), sealed)).toEqual(utf8ToBytes('hello'));
	});

	it('refuses to seal to an unusable public key', () => {
		const bad = 'This recovery key is not valid. Set up the recovery phrase again.';
		const aad = utf8ToBytes('aad');
		const msg = utf8ToBytes('x');
		// Too short: an X25519-only key.
		expect(() => seal(new Uint8Array(32), aad, msg)).toThrow(bad);
		// X25519 half is the identity point.
		const lowOrder = KEYS.sealPublic.slice();
		lowOrder.fill(0, 0, 32);
		expect(() => seal(lowOrder, aad, msg)).toThrow(bad);
		// ML-KEM half fails the FIPS 203 modulus check.
		const badKem = KEYS.sealPublic.slice();
		badKem[32] = 0xff;
		badKem[33] |= 0x0f;
		expect(() => seal(badKem, aad, msg)).toThrow(bad);
		expect(() => checkPublicKey(KEYS.sealPublic)).not.toThrow();
	});

	it('needs both secrets to open a copy', () => {
		const other = derive(new Uint8Array(32).fill(9), LUNA_ID);
		const aad = utf8ToBytes('aad');
		const sealed = seal(KEYS.sealPublic, aad, utf8ToBytes('hello'));
		const onlyX = KEYS.sealSecret.slice();
		onlyX.set(other.sealSecret.slice(32), 32);
		const onlyK = other.sealSecret.slice();
		onlyK.set(KEYS.sealSecret.slice(32), 32);
		expect(() => open(onlyX, aad, sealed)).toThrow(/could not be opened/);
		expect(() => open(onlyK, aad, sealed)).toThrow(/could not be opened/);
	});

	it('has the documented layout', () => {
		const sealed = seal(KEYS.sealPublic, utf8ToBytes('aad'), utf8ToBytes('hello'));
		expect(sealed.length).toBe(32 + 1088 + 24 + 5 + 16);
		expect(KEYS.sealPublic.length).toBe(SEAL_PUBLIC_LEN);
		expect(KEYS.sealSecret.length).toBe(SEAL_SECRET_LEN);
	});
});

describe('encrypt and decrypt', () => {
	it('round trips and rejects wrong key or aad', () => {
		const key = new Uint8Array(32).fill(7);
		const sealed = encrypt(key, utf8ToBytes('aad'), utf8ToBytes('pack'));
		expect(decrypt(key, utf8ToBytes('aad'), sealed)).toEqual(utf8ToBytes('pack'));
		expect(() => decrypt(new Uint8Array(32).fill(8), utf8ToBytes('aad'), sealed)).toThrow(
			'This encrypted data could not be opened. It was changed, or the key is wrong.',
		);
		expect(() => decrypt(key, utf8ToBytes('other'), sealed)).toThrow(/could not be opened/);
		expect(() => decrypt(key, utf8ToBytes('aad'), sealed.slice(0, 20))).toThrow(
			'This encrypted data is too short to be valid.',
		);
	});
});

describe('signatures', () => {
	const seed = new Uint8Array(32).fill(3);
	const msg = utf8ToBytes('record');

	it('verify only under their domain and message', () => {
		const pub = signerPublic(seed);
		const sig = sign(seed, 'snapshot', msg);
		expect(pub.length).toBe(SIG_PUBLIC_LEN);
		expect(sig.length).toBe(SIG_LEN);
		expect(verify(pub, 'snapshot', msg, sig)).toBe(true);
		expect(verify(pub, 'other', msg, sig)).toBe(false);
		expect(verify(pub, 'snapshot', utf8ToBytes('changed'), sig)).toBe(false);
		expect(verify(signerPublic(new Uint8Array(32).fill(4)), 'snapshot', msg, sig)).toBe(false);
	});

	it('are hedged: both verify and differ', () => {
		const pub = signerPublic(seed);
		const a = sign(seed, 'snapshot', msg);
		const b = sign(seed, 'snapshot', msg);
		expect(a).not.toEqual(b);
		expect(verify(pub, 'snapshot', msg, a)).toBe(true);
		expect(verify(pub, 'snapshot', msg, b)).toBe(true);
	});

	it('need both the Ed25519 and the ML-DSA half to verify', () => {
		const pub = signerPublic(seed);
		const sig = sign(seed, 'snapshot', msg);
		const edBad = sig.slice();
		edBad[0] ^= 1;
		const mlBad = sig.slice();
		mlBad[mlBad.length - 1] ^= 1;
		const mlZero = sig.slice();
		mlZero.fill(0, 64);
		expect(verify(pub, 'snapshot', msg, edBad)).toBe(false);
		expect(verify(pub, 'snapshot', msg, mlBad)).toBe(false);
		expect(verify(pub, 'snapshot', msg, mlZero)).toBe(false);
		expect(verify(pub, 'snapshot', msg, sig.slice(0, 64))).toBe(false);

		const other = signerPublic(new Uint8Array(32).fill(4));
		const mixedMl = pub.slice();
		mixedMl.set(other.slice(32), 32);
		const mixedEd = pub.slice();
		mixedEd.set(other.slice(0, 32), 0);
		expect(verify(mixedMl, 'snapshot', msg, sig)).toBe(false);
		expect(verify(mixedEd, 'snapshot', msg, sig)).toBe(false);
	});
});

describe('derive', () => {
	it('is bound to the Luna id', () => {
		const other = derive(ENTROPY, 'luna-test-2');
		expect(other.sealPublic).not.toEqual(KEYS.sealPublic);
		expect(other.selfKey).not.toEqual(KEYS.selfKey);
		expect(other.authPublic).not.toEqual(KEYS.authPublic);
	});

	it('clamps the X25519 secret', () => {
		expect(KEYS.sealSecret[0] & 7).toBe(0);
		expect(KEYS.sealSecret[31] & 0x80).toBe(0);
		expect(KEYS.sealSecret[31] & 0x40).toBe(0x40);
	});
});

describe('canonical and ids', () => {
	it('is length prefixed and unambiguous', () => {
		expect(canonical([['ab', utf8ToBytes('c')]])).not.toEqual(canonical([['a', utf8ToBytes('bc')]]));
	});

	it('gives chunk ids that depend on the key and the chunk', () => {
		const a = chunkId(new Uint8Array(32).fill(1), utf8ToBytes('chunk'));
		expect(a).toEqual(chunkId(new Uint8Array(32).fill(1), utf8ToBytes('chunk')));
		expect(a).not.toEqual(chunkId(new Uint8Array(32).fill(2), utf8ToBytes('chunk')));
		expect(a).not.toEqual(chunkId(new Uint8Array(32).fill(1), utf8ToBytes('other')));
	});
});

describe('recovery phrase', () => {
	it('round trips, ignoring case and extra spaces', () => {
		const phrase = entropyToPhrase(ENTROPY);
		const messy = `  ${phrase.toUpperCase().replaceAll(' ', '   ')}  `;
		expect(phraseToEntropy(messy)).toEqual(ENTROPY);
	});

	it('maps all-zero entropy to the BIP39 vector', () => {
		const phrase = entropyToPhrase(new Uint8Array(32));
		expect(phrase).toBe(
			'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art',
		);
		expect(phraseToEntropy(phrase)).toEqual(new Uint8Array(32));
	});

	it('gives plain error sentences', () => {
		const unknown = vectors.phrase.replace('abandon', 'lunaxyz');
		expect(() => phraseToEntropy(unknown)).toThrow("That word isn't on the recovery phrase list: lunaxyz");
		expect(() => phraseToEntropy('abandon '.repeat(11) + 'abandon')).toThrow(
			'Your recovery phrase has 12 words. It needs 24.',
		);
		expect(() => phraseToEntropy('abandon abandon')).toThrow('Your recovery phrase has 2 words. It needs 24.');
	});

	it('makes 32 random bytes', () => {
		expect(newEntropy()).toHaveLength(32);
		expect(newEntropy()).not.toEqual(newEntropy());
	});
});

describe('scope key vector (byte for byte, plan §5)', () => {
	const scope = vectors.scope;
	const ownerKeys = derive(hex(vectors.entropy), LUNA_ID);

	it('derives the scope key pair from its seed', () => {
		const keys = scopeKeysFromSeed(hex(scope.seed));
		expect(bytesToHex(keys.sealSecret)).toBe(scope.seal_secret);
		expect(bytesToHex(keys.sealPublic)).toBe(scope.seal_public);
		expect(keys.sealPublic).toHaveLength(SEAL_PUBLIC_LEN);
	});

	it('reproduces the sealed scope secret, and the owner phrase opens it', () => {
		const s = scope.scope_secret;
		const sealed = sealWith(hex(s.ephemeral_secret), hex(s.mlkem_message), hex(s.nonce), ownerKeys.sealPublic, hex(s.aad), hex(s.msg));
		expect(bytesToHex(sealed)).toBe(s.sealed);
		expect(open(ownerKeys.sealSecret, hex(s.aad), hex(s.sealed))).toEqual(hex(s.msg));
		expect(bytesToHex(open(ownerKeys.sealSecret, hex(s.aad), hex(s.sealed)))).toBe(scope.seal_secret);
	});

	it('reproduces the sealed pack key, which only the scope key opens', () => {
		const s = scope.pack_key;
		const sealed = sealWith(hex(s.ephemeral_secret), hex(s.mlkem_message), hex(s.nonce), hex(scope.seal_public), hex(s.aad), hex(s.msg));
		expect(bytesToHex(sealed)).toBe(s.sealed);
		expect(open(hex(scope.seal_secret), hex(s.aad), hex(s.sealed))).toEqual(hex(s.msg));
		expect(() => open(ownerKeys.sealSecret, hex(s.aad), hex(s.sealed))).toThrow();
	});
});

