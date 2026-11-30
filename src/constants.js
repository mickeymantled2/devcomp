'use strict';
const { PUMP_PROGRAM_ID, PUMP_AMM_PROGRAM_ID, DEFAULT_PUBKEY } = require('./idl');

module.exports = {
  PUMP_PROGRAM_ID,
  PUMP_AMM_PROGRAM_ID,
  DEFAULT_PUBKEY,
  TOKEN_PROGRAM_ID: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  TOKEN_2022_PROGRAM_ID: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  METAPLEX_PROGRAM_ID: 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s',
  WSOL_MINT: 'So11111111111111111111111111111111111111112',
  USDC_MINT: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDT_MINT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY2oG2wTbYz2bvrA',

  // Pyth push oracle: price feed accounts are PDAs of the push oracle program,
  // seeds [shard_id u16 LE, feed_id], owned by the Pyth Solana receiver.
  PYTH_PUSH_ORACLE_PROGRAM_ID: 'pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT',
  PYTH_RECEIVER_PROGRAM_ID: 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ',
  PYTH_FEEDS: {
    SOL: 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d', // Crypto.SOL/USD
    BTC: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43', // Crypto.BTC/USD
  },

  CANONICAL_POOL_INDEX: 0,
  MAX_QUOTE_DEPTH: 6, // pump allows depth up to 5; one extra level of headroom
};
