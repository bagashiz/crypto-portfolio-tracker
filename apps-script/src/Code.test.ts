import { test, expect, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * Code.gs is plain Apps Script (no module system, relies on globals like UrlFetchApp,
 * CacheService, PropertiesService). Loaded here via `new Function` with fake
 * implementations of those globals, so the Jupiter pricing/scaling logic can be tested
 * without a live Apps Script project.
 */
const CODE_GS_PATH = new URL("./Code.gs", import.meta.url).pathname;

interface Fakes {
  cache: Map<string, string>;
  props: Map<string, string>;
  fetchResponse: { code: number; body: unknown } | (() => { code: number; body: unknown });
  fetchCalls: string[];
}

function makeFakes(): Fakes {
  return {
    cache: new Map(),
    props: new Map([["JUP_API_KEY", "test-key"]]),
    fetchResponse: { code: 200, body: {} },
    fetchCalls: [],
  };
}

function loadCode(fakes: Fakes) {
  const src = readFileSync(CODE_GS_PATH, "utf8");

  const CacheService = {
    getScriptCache: () => ({
      get: (key: string) => (fakes.cache.has(key) ? fakes.cache.get(key)! : null),
      put: (key: string, value: string, _ttl: number) => void fakes.cache.set(key, value),
      removeAll: (keys: string[]) => keys.forEach((k) => fakes.cache.delete(k)),
    }),
  };

  const PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (key: string) => (fakes.props.has(key) ? fakes.props.get(key)! : null),
      setProperty: (key: string, value: string) => void fakes.props.set(key, value),
    }),
  };

  const LockService = {
    getScriptLock: () => ({ waitLock: (_ms: number) => {}, releaseLock: () => {} }),
  };

  const UrlFetchApp = {
    fetch: (url: string, _opts: unknown) => {
      fakes.fetchCalls.push(url);
      const r = typeof fakes.fetchResponse === "function" ? fakes.fetchResponse() : fakes.fetchResponse;
      return {
        getResponseCode: () => r.code,
        getContentText: () => JSON.stringify(r.body),
      };
    },
  };

  const SpreadsheetApp = {};
  const ScriptApp = {};

  const fn = new Function(
    "CacheService",
    "PropertiesService",
    "LockService",
    "UrlFetchApp",
    "SpreadsheetApp",
    "ScriptApp",
    `${src}
    return { getJupMarketData, JUP_PRICE, JUP_BALANCE, JUP_PRICES, JUP_BALANCES, pickJupPrice, getJupBalances };`,
  );

  return fn(CacheService, PropertiesService, LockService, UrlFetchApp, SpreadsheetApp, ScriptApp) as {
    getJupMarketData: (mints: string[]) => Record<string, { price: number | null; multiplier: number }>;
    JUP_PRICE: (mint: string) => number;
    JUP_BALANCE: (mint: string) => number;
    JUP_PRICES: (range: string[][]) => number[][];
    JUP_BALANCES: (range: string[][]) => number[][];
    pickJupPrice: (entry: unknown) => number | null;
    getJupBalances: () => Record<string, { uiAmount: number }>;
  };
}

/** Stub out getJupBalances (reads SOL_WALLET_ADDRESS + hits a different endpoint) by
 * monkeypatching the returned module object isn't possible since it's a plain function
 * closure — instead, tests that need a balance pre-set the wallet balances endpoint via
 * fetchResponse switching on URL, or (simpler) we fake it by pre-seeding the JUP_BALANCES
 * cache key the same way Code.gs itself does. */
function seedBalances(fakes: Fakes, balances: Record<string, { uiAmount: number }>) {
  fakes.cache.set("JUP_BALANCES", JSON.stringify(balances));
}

let fakes: Fakes;

beforeEach(() => {
  fakes = makeFakes();
});

test("stock token: prefers stockData.price over usdPrice, and scales balance by the multiplier", () => {
  const mint = "STOCK_MINT";
  fakes.fetchResponse = {
    code: 200,
    body: {
      [mint]: {
        usdPrice: 100,
        stockData: { price: 105, id: "stonk" },
        scaledUiConfig: { multiplier: 1.02 },
      },
    },
  };

  const code = loadCode(fakes);
  expect(code.JUP_PRICE(mint)).toBe(105);

  seedBalances(fakes, { [mint]: { uiAmount: 10 } });
  expect(code.JUP_BALANCE(mint)).toBeCloseTo(10.2, 10);
});

test("normal token: no stockData at all, falls back to usdPrice, multiplier defaults to 1", () => {
  const mint = "NORMAL_MINT";
  fakes.fetchResponse = { code: 200, body: { [mint]: { usdPrice: 1.15 } } };

  const code = loadCode(fakes);
  expect(code.JUP_PRICE(mint)).toBe(1.15);

  seedBalances(fakes, { [mint]: { uiAmount: 50 } });
  expect(code.JUP_BALANCE(mint)).toBe(50);
});

test("stockData present but missing/invalid .price: falls back to usdPrice", () => {
  const mint = "EMPTY_STOCKDATA_MINT";
  fakes.fetchResponse = {
    code: 200,
    body: { [mint]: { usdPrice: 42, stockData: {} } },
  };

  const code = loadCode(fakes);
  expect(code.JUP_PRICE(mint)).toBe(42);
});

test("price missing (mint absent from response) WITH a stale value: returns the stale price, never 0", () => {
  const mint = "STALE_MINT";
  // Seed a prior good value the way getJupMarketData itself would have.
  fakes.props.set("STALE_JUP_PRICE_" + mint, JSON.stringify({ price: 7.5, multiplier: 1 }));
  fakes.fetchResponse = { code: 200, body: {} }; // mint absent this time

  const code = loadCode(fakes);
  expect(code.JUP_PRICE(mint)).toBe(7.5);
});

test("price missing without a stale value: JUP_PRICE throws a clear error; JUP_BALANCE does not throw (multiplier defaults to 1)", () => {
  const mint = "UNPRICEABLE_MINT";
  fakes.fetchResponse = { code: 200, body: {} }; // mint absent, no stale data anywhere

  const code = loadCode(fakes);
  expect(() => code.JUP_PRICE(mint)).toThrow();

  seedBalances(fakes, { [mint]: { uiAmount: 3 } });
  expect(code.JUP_BALANCE(mint)).toBe(3);
});

test("JUP_BALANCE never caches/returns 0 as a price substitute, and skips price lookup entirely for a zero balance", () => {
  const mint = "ZERO_BALANCE_MINT";
  seedBalances(fakes, { [mint]: { uiAmount: 0 } });

  const code = loadCode(fakes);
  expect(code.JUP_BALANCE(mint)).toBe(0);
  expect(fakes.fetchCalls.length).toBe(0); // no price/v3 call needed for a zero balance
});

test("getJupMarketData never caches a price of 0", () => {
  const mint = "ZERO_USD_PRICE_MINT";
  fakes.fetchResponse = { code: 200, body: { [mint]: { usdPrice: 0 } } };

  const code = loadCode(fakes);
  const data = code.getJupMarketData([mint]);
  expect(data[mint]?.price).toBeNull();
  expect(fakes.cache.has("JUP_PRICE_" + mint)).toBe(false);
});

test("pickJupPrice: generic, no hardcoded mint — any entry shape with stockData.price wins, any without falls through", () => {
  const code = loadCode(fakes);
  expect(code.pickJupPrice({ stockData: { price: 10 }, usdPrice: 5 })).toBe(10);
  expect(code.pickJupPrice({ usdPrice: 5 })).toBe(5);
  expect(code.pickJupPrice({})).toBeNull();
  expect(code.pickJupPrice(undefined)).toBeNull();
  expect(code.pickJupPrice({ stockData: { price: -1 }, usdPrice: 5 })).toBe(5); // invalid stock price falls through
});
