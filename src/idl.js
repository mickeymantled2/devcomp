'use strict';
// Borsh account decoder driven by the official Anchor IDLs in /idl
// (copied from github.com/pump-fun/pump-public-docs). No byte offsets are
// written by hand: field order and types come from the IDL at runtime.
//
// Accounts written before a field was appended are shorter than the current
// layout. Per the pump docs, missing trailing fields read as zero / false /
// default pubkey. The decoder implements that by reading past the end of the
// buffer as zero bytes and reporting which fields were missing.

const path = require('node:path');
const fs = require('node:fs');
const bs58 = require('./bs58');

const IDL_DIR = path.join(__dirname, '..', 'idl');

function loadIdl(file) {
  return JSON.parse(fs.readFileSync(path.join(IDL_DIR, file), 'utf8'));
}

const DEFAULT_PUBKEY = '11111111111111111111111111111111';

class Reader {
  constructor(buf, offset) {
    this.buf = buf;
    this.off = offset;
    this.short = false;
  }
  take(n) {
    const start = this.off;
    this.off += n;
    if (this.off <= this.buf.length) return this.buf.subarray(start, this.off);
    // Short legacy account: pad the missing bytes with zeros.
    this.short = true;
    const out = Buffer.alloc(n);
    if (start < this.buf.length) this.buf.copy(out, 0, start);
    return out;
  }
}

const PRIM = {
  bool: (r) => r.take(1)[0] !== 0,
  u8: (r) => r.take(1).readUInt8(0),
  i8: (r) => r.take(1).readInt8(0),
  u16: (r) => r.take(2).readUInt16LE(0),
  i16: (r) => r.take(2).readInt16LE(0),
  u32: (r) => r.take(4).readUInt32LE(0),
  i32: (r) => r.take(4).readInt32LE(0),
  u64: (r) => r.take(8).readBigUInt64LE(0),
  i64: (r) => r.take(8).readBigInt64LE(0),
  u128: (r) => readU128(r.take(16)),
  i128: (r) => readI128(r.take(16)),
  pubkey: (r) => bs58.encode(r.take(32)),
};

function readU128(b) {
  return b.readBigUInt64LE(0) | (b.readBigUInt64LE(8) << 64n);
}
function readI128(b) {
  const u = readU128(b);
  return u >= 1n << 127n ? u - (1n << 128n) : u;
}

class IdlCoder {
  constructor(idl) {
    this.idl = idl;
    this.types = new Map((idl.types || []).map((t) => [t.name, t]));
    this.accounts = new Map((idl.accounts || []).map((a) => [a.name, a]));
  }

  discriminator(accountName) {
    const a = this.accounts.get(accountName);
    if (!a) throw new Error(`IDL ${this.idl.metadata?.name} has no account ${accountName}`);
    return Buffer.from(a.discriminator);
  }

  // Returns { value, missing: [fieldNames] } or throws on wrong discriminator.
  decodeAccount(accountName, data) {
    const disc = this.discriminator(accountName);
    if (!Buffer.isBuffer(data) || data.length < disc.length || !data.subarray(0, disc.length).equals(disc)) {
      const err = new Error(`not a ${accountName} account`);
      err.code = 'BAD_DISCRIMINATOR';
      throw err;
    }
    const def = this.types.get(accountName);
    const r = new Reader(data, disc.length);
    const value = {};
    const missing = [];
    for (const f of def.type.fields) {
      value[f.name] = this.readType(f.type, r);
      if (r.off > data.length) missing.push(f.name);
    }
    return { value, missing };
  }

  readType(t, r) {
    if (typeof t === 'string') {
      const fn = PRIM[t];
      if (!fn) throw new Error(`unsupported IDL type ${t}`);
      return fn(r);
    }
    if (t.array) {
      const [inner, len] = t.array;
      const out = [];
      for (let i = 0; i < len; i++) out.push(this.readType(inner, r));
      return out;
    }
    if (t.vec) {
      const len = PRIM.u32(r);
      const out = [];
      for (let i = 0; i < len && !r.short; i++) out.push(this.readType(t.vec, r));
      return out;
    }
    if (t.option) {
      return PRIM.u8(r) ? this.readType(t.option, r) : null;
    }
    if (t.defined) {
      const name = typeof t.defined === 'string' ? t.defined : t.defined.name;
      const def = this.types.get(name);
      if (!def) throw new Error(`unknown defined type ${name}`);
      if (def.type.kind === 'struct') {
        const o = {};
        for (const f of def.type.fields || []) o[f.name] = this.readType(f.type, r);
        return o;
      }
      if (def.type.kind === 'enum') {
        const idx = PRIM.u8(r);
        const v = def.type.variants[idx];
        if (!v) throw new Error(`bad enum index ${idx} for ${name}`);
        if (!v.fields) return { [v.name]: {} };
        const o = {};
        v.fields.forEach((f, i) => {
          const ft = f.type || f;
          o[f.name || i] = this.readType(ft, r);
        });
        return { [v.name]: o };
      }
    }
    throw new Error(`unsupported IDL type ${JSON.stringify(t)}`);
  }

  // Byte length of an account's current layout (fixed-size types only).
  accountSize(accountName) {
    const def = this.types.get(accountName);
    return 8 + def.type.fields.reduce((n, f) => n + this.sizeOf(f.type), 0);
  }

  sizeOf(t) {
    const S = { bool: 1, u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, u128: 16, i128: 16, pubkey: 32 };
    if (typeof t === 'string') {
      if (!(t in S)) throw new Error(`variable size type ${t}`);
      return S[t];
    }
    if (t.array) return this.sizeOf(t.array[0]) * t.array[1];
    if (t.defined) {
      const def = this.types.get(typeof t.defined === 'string' ? t.defined : t.defined.name);
      if (def.type.kind === 'struct') return def.type.fields.reduce((n, f) => n + this.sizeOf(f.type), 0);
    }
    throw new Error(`variable size type ${JSON.stringify(t)}`);
  }

  // Encode an account from a plain object (used by tests to synthesize buffers).
  encodeAccount(accountName, value, { truncateAfter } = {}) {
    const def = this.types.get(accountName);
    const parts = [this.discriminator(accountName)];
    for (const f of def.type.fields) {
      parts.push(this.encodeType(f.type, value[f.name]));
      if (truncateAfter && f.name === truncateAfter) break;
    }
    return Buffer.concat(parts);
  }

  encodeType(t, v) {
    if (typeof t === 'string') {
      switch (t) {
        case 'bool': return Buffer.from([v ? 1 : 0]);
        case 'u8': return Buffer.from([Number(v || 0)]);
        case 'u16': { const b = Buffer.alloc(2); b.writeUInt16LE(Number(v || 0)); return b; }
        case 'u32': { const b = Buffer.alloc(4); b.writeUInt32LE(Number(v || 0)); return b; }
        case 'i32': { const b = Buffer.alloc(4); b.writeInt32LE(Number(v || 0)); return b; }
        case 'u64': { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v || 0)); return b; }
        case 'i64': { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v || 0)); return b; }
        case 'u128':
        case 'i128': {
          let x = BigInt(v || 0);
          if (x < 0n) x += 1n << 128n;
          const b = Buffer.alloc(16);
          b.writeBigUInt64LE(x & ((1n << 64n) - 1n), 0);
          b.writeBigUInt64LE(x >> 64n, 8);
          return b;
        }
        case 'pubkey': return Buffer.from(bs58.decode(v || DEFAULT_PUBKEY));
        default: throw new Error(`encode: unsupported ${t}`);
      }
    }
    if (t.array) {
      const [inner, len] = t.array;
      const arr = v || [];
      const parts = [];
      for (let i = 0; i < len; i++) parts.push(this.encodeType(inner, arr[i]));
      return Buffer.concat(parts);
    }
    if (t.defined) {
      const def = this.types.get(typeof t.defined === 'string' ? t.defined : t.defined.name);
      if (def.type.kind === 'struct') {
        return Buffer.concat(def.type.fields.map((f) => this.encodeType(f.type, (v || {})[f.name])));
      }
      if (def.type.kind === 'enum') {
        const name = Object.keys(v || {})[0];
        const idx = def.type.variants.findIndex((x) => x.name === name);
        if (idx < 0) throw new Error(`encode: bad enum variant ${name}`);
        const variant = def.type.variants[idx];
        const parts = [Buffer.from([idx])];
        for (const f of variant.fields || []) parts.push(this.encodeType(f.type, v[name][f.name]));
        return Buffer.concat(parts);
      }
    }
    throw new Error(`encode: unsupported ${JSON.stringify(t)}`);
  }
}

const pumpIdl = loadIdl('pump.json');
const ammIdl = loadIdl('pump_amm.json');
const pythIdl = loadIdl('pyth_price_update.json');

module.exports = {
  IdlCoder,
  pump: new IdlCoder(pumpIdl),
  amm: new IdlCoder(ammIdl),
  pyth: new IdlCoder(pythIdl),
  PUMP_PROGRAM_ID: pumpIdl.address,
  PUMP_AMM_PROGRAM_ID: ammIdl.address,
  DEFAULT_PUBKEY,
};
