'use strict';
// Minimal base58 (Bitcoin alphabet) used for Solana public keys.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MAP = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

function encode(bytes) {
  const b = Buffer.from(bytes);
  let zeros = 0;
  while (zeros < b.length && b[zeros] === 0) zeros++;
  let n = BigInt('0x' + (b.length ? b.toString('hex') : '0'));
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + out;
}

function decode(str) {
  if (typeof str !== 'string') throw new Error('base58: expected string');
  let n = 0n;
  for (const c of str) {
    const v = MAP.get(c);
    if (v === undefined) throw new Error('base58: invalid character');
    n = n * 58n + v;
  }
  let hex = n.toString(16);
  if (n === 0n) hex = '';
  if (hex.length % 2) hex = '0' + hex;
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex, 'hex')]);
}

module.exports = { encode, decode };
