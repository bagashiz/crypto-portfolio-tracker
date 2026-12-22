const HL_INFO_URL = "https://api.hyperliquid.xyz/info";
const JUP_PRICE_URL = "https://api.jup.ag/price/v3";
const JUP_BALANCES_URL = "https://api.jup.ag/ultra/v1/balances";

const SOL_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const CACHE_KEYS = {
  HL_PRICES: "HL_PRICES",
  HL_BALANCES: "HL_BALANCES",
  JUP_BALANCES: "JUP_BALANCES"
};

/* -------------------------------------------------------------------------- */
/* Properties                                                                 */
/* -------------------------------------------------------------------------- */

function getScriptProp(name) {
  const value = PropertiesService.getScriptProperties().getProperty(name);

  if (!value) {
    throw new Error(`Missing Script Property: ${name}`);
  }

  return value;
}

function getCacheTtlSeconds() {
  const value = PropertiesService.getScriptProperties().getProperty("CACHE_TTL_SECONDS");

  if (!value) {
    return 300;
  }

  const ttl = Number(value);

  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new Error("CACHE_TTL_SECONDS invalid");
  }

  return ttl;
}

/* -------------------------------------------------------------------------- */
/* Cache                                                                       */
/* -------------------------------------------------------------------------- */

function cacheGet(key) {
  const raw = CacheService.getScriptCache().get(key);

  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function cachePut(key, value) {
  CacheService.getScriptCache().put(key, JSON.stringify(value), getCacheTtlSeconds());
}

/* -------------------------------------------------------------------------- */
/* Stale cache                                                                 */
/* -------------------------------------------------------------------------- */

function staleGet(key) {
  const raw = PropertiesService.getScriptProperties().getProperty("STALE_" + key);

  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function stalePut(key, value) {
  PropertiesService.getScriptProperties().setProperty("STALE_" + key, JSON.stringify(value));
}

/* -------------------------------------------------------------------------- */
/* Locked cached fetch                                                         */
/* -------------------------------------------------------------------------- */

function withCachedFetch(key, fetcher) {
  const cached = cacheGet(key);

  if (cached) {
    return cached;
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);

  try {
    const secondCheck = cacheGet(key);

    if (secondCheck) {
      return secondCheck;
    }

    try {
      const result = fetcher();
      cachePut(key, result);
      stalePut(key, result);
      return result;
    } catch (err) {
      const stale = staleGet(key);

      if (stale) {
        return stale;
      }

      throw err;
    }
  } finally {
    lock.releaseLock();
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function normalizeTicker(x) {
  return String(x).trim().toUpperCase();
}

function normalizeMint(x) {
  return String(x).trim();
}

/* -------------------------------------------------------------------------- */
/* Hyperliquid Prices                                                         */
/* -------------------------------------------------------------------------- */

function getHlPrices() {
  return withCachedFetch(CACHE_KEYS.HL_PRICES, function () {
    const res = UrlFetchApp.fetch(HL_INFO_URL, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ type: "spotMetaAndAssetCtxs" }),
      muteHttpExceptions: true
    });

    if (res.getResponseCode() !== 200) {
      throw new Error(res.getContentText());
    }

    const body = JSON.parse(res.getContentText());
    const meta = body[0];
    const ctxs = body[1];

    const ctxMap = {};
    for (const ctx of ctxs) {
      ctxMap[ctx.coin] = ctx;
    }

    const prices = {};
    for (const token of meta.tokens) {
      const pair = meta.universe.find(
        u => u.tokens[0] === token.index && u.tokens[1] === 0
      );

      if (!pair) continue;

      const ctx = ctxMap[pair.name];

      if (!ctx || ctx.midPx == null) {
        continue;
      }

      prices[token.name] = Number(ctx.midPx);
    }

    return prices;
  });
}

/* -------------------------------------------------------------------------- */
/* Hyperliquid Balances                                                       */
/* -------------------------------------------------------------------------- */

function getHlBalances() {
  return withCachedFetch(CACHE_KEYS.HL_BALANCES, function () {
    const wallet = getScriptProp("HL_WALLET_ADDRESS");

    const res = UrlFetchApp.fetch(HL_INFO_URL, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ type: "spotClearinghouseState", user: wallet }),
      muteHttpExceptions: true
    });

    if (res.getResponseCode() !== 200) {
      throw new Error(res.getContentText());
    }

    const body = JSON.parse(res.getContentText());
    const balances = {};

    for (const item of body.balances || []) {
      balances[item.coin] = Number(item.total);
    }

    return balances;
  });
}

/* -------------------------------------------------------------------------- */
/* Jupiter Balances                                                           */
/* -------------------------------------------------------------------------- */

function getJupBalances() {
  return withCachedFetch(CACHE_KEYS.JUP_BALANCES, function () {
    const wallet = getScriptProp("SOL_WALLET_ADDRESS");
    const apiKey = getScriptProp("JUP_API_KEY");

    const res = UrlFetchApp.fetch(`${JUP_BALANCES_URL}/${wallet}`, {
      headers: { "x-api-key": apiKey },
      muteHttpExceptions: true
    });

    if (res.getResponseCode() !== 200) {
      throw new Error(res.getContentText());
    }

    return JSON.parse(res.getContentText());
  });
}

/* -------------------------------------------------------------------------- */
/* Jupiter Prices                                                             */
/* -------------------------------------------------------------------------- */

function jupCacheKey(mint) {
  return "JUP_PRICE_" + mint;
}

/**
 * Pick the USD price to use for one price/v3 response entry, preferring the off-chain
 * reference price (`stockData.price`) over the raw on-chain swap price (`usdPrice`) — a
 * tokenized-stock mint can have a thin pool, so its last swap price can drift far from the
 * real share price. Generic: `stockData` can appear on ANY mint (not just a hardcoded
 * "stock" one) and can be absent from one that happens to be a stock token too (a
 * degenerate/empty object, or Jupiter not having classified it yet) — always fall through
 * rather than assume its shape. Returns null, never 0, when neither field is a usable
 * positive number.
 *
 * NOTE: this reference price is the underlying real-world asset's market price — it hides
 * any premium/discount the token itself trades at, and (separately from the Scaled UI
 * Amount multiplier applied to quantity, see getJupMarketData) ignores any shares-per-token
 * ratio a particular wrapper might use.
 */
function pickJupPrice(entry) {
  const stockPrice = Number(entry?.stockData?.price);
  if (Number.isFinite(stockPrice) && stockPrice > 0) return stockPrice;

  const onchainPrice = Number(entry?.usdPrice);
  if (Number.isFinite(onchainPrice) && onchainPrice > 0) return onchainPrice;

  return null;
}

/**
 * Batched price/v3 lookup for one or more mints, with per-mint caching + stale fallback
 * (same cache/stale-on-failure shape as withCachedFetch, hand-rolled here because one HTTP
 * call serves many mints' cache entries at once, which withCachedFetch's single-key wrapper
 * can't express).
 *
 * Returns, per mint: `{ price: number|null, multiplier: number }`.
 *  - `price`: see pickJupPrice. Falls back to the mint's last good cached price
 *    (`STALE_JUP_PRICE_<mint>`) when the live response doesn't have one; `null` only when
 *    there's no stale copy either. A price is NEVER cached or returned as 0.
 *  - `multiplier`: the mint's Token-2022 Scaled UI Amount multiplier
 *    (`scaledUiConfig.multiplier`) — raw SPL balances for such a mint are NOT already scaled
 *    by this (confirmed against a live wallet holding a scaled-UI mint: ultra/v1/balances'
 *    `uiAmount` matched the plain decimal conversion, not the multiplier-applied one), so a
 *    caller must multiply it in themselves. Defaults to 1 for an ordinary (non-scaled) mint,
 *    or when it genuinely can't be determined (Jupiter unreachable AND no stale data) —
 *    failing open to "unscaled" is the safe default since that's correct for the
 *    overwhelming majority of mints, including the cash row's USDC.
 *
 * No hardcoded mint list: which mints carry stockData/scaledUiConfig is read fresh from
 * Jupiter every time, not special-cased by symbol, so swapping which stock token is held
 * needs no code change here.
 */
function getJupMarketData(mints) {
  const result = {};
  const missing = [];

  for (const mint of mints) {
    const cached = cacheGet(jupCacheKey(mint));

    if (cached !== null) {
      result[mint] = cached;
    } else {
      missing.push(mint);
    }
  }

  if (missing.length === 0) {
    return result;
  }

  let body = null;

  try {
    const apiKey = getScriptProp("JUP_API_KEY");

    const res = UrlFetchApp.fetch(`${JUP_PRICE_URL}?ids=${missing.join(",")}`, {
      headers: { "x-api-key": apiKey },
      muteHttpExceptions: true
    });

    if (res.getResponseCode() !== 200) {
      throw new Error(res.getContentText());
    }

    body = JSON.parse(res.getContentText());
  } catch (_) {
    body = null; // fall through to per-mint stale below
  }

  for (const mint of missing) {
    const entry = body ? body[mint] : null;
    const price = pickJupPrice(entry);
    const multiplier = Number(entry?.scaledUiConfig?.multiplier) || 1;

    if (price !== null) {
      const data = { price, multiplier };
      cachePut(jupCacheKey(mint), data);
      stalePut(jupCacheKey(mint), data);
      result[mint] = data;
      continue;
    }

    const stale = staleGet(jupCacheKey(mint));
    result[mint] = stale || { price: null, multiplier };
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* Single Cell Functions                                                      */
/* -------------------------------------------------------------------------- */

/**
 * =HL_PRICE("UBTC")
 */
function HL_PRICE(ticker) {
  ticker = normalizeTicker(ticker);
  const prices = getHlPrices();
  return Number(prices[ticker] || 0);
}

/**
 * =HL_BALANCE("USDC")
 */
function HL_BALANCE(ticker) {
  ticker = normalizeTicker(ticker);
  const balances = getHlBalances();
  return Number(balances[ticker] || 0);
}

/**
 * =JUP_PRICE("mint")
 */
function JUP_PRICE(mint) {
  mint = normalizeMint(mint);
  const data = getJupMarketData([mint])[mint];

  if (data.price === null) {
    throw new Error(`No usable Jupiter price for mint ${mint}: no stockData.price, no usdPrice, and no stale fallback.`);
  }

  return data.price;
}

/**
 * =JUP_BALANCE("mint")
 *
 * Scales the raw ultra/v1/balances uiAmount by the mint's Scaled UI Amount multiplier (see
 * getJupMarketData) — skipped entirely for a zero balance, so an unheld/unpriceable mint
 * never blocks on a price lookup it doesn't need.
 */
function JUP_BALANCE(mint) {
  mint = normalizeMint(mint);
  const balances = getJupBalances();
  const rawUi = Number(balances[mint]?.uiAmount || 0);

  if (rawUi === 0) return 0;

  const multiplier = getJupMarketData([mint])[mint].multiplier;
  return rawUi * multiplier;
}

/* -------------------------------------------------------------------------- */
/* Batch Functions                                                            */
/* -------------------------------------------------------------------------- */

/**
 * =HL_PRICES(A2:A10)
 */
function HL_PRICES(range) {
  const prices = getHlPrices();
  return range.map(row => [Number(prices[normalizeTicker(row[0])] || 0)]);
}

/**
 * =HL_BALANCES(A2:A10)
 */
function HL_BALANCES(range) {
  const balances = getHlBalances();
  return range.map(row => [Number(balances[normalizeTicker(row[0])] || 0)]);
}

/**
 * =JUP_PRICES(A2:A10)
 */
function JUP_PRICES(range) {
  const mints = range.map(r => normalizeMint(r[0]));
  const data = getJupMarketData(mints);

  return mints.map(mint => {
    if (data[mint].price === null) {
      throw new Error(`No usable Jupiter price for mint ${mint}: no stockData.price, no usdPrice, and no stale fallback.`);
    }

    return [data[mint].price];
  });
}

/**
 * =JUP_BALANCES(A2:A10)
 */
function JUP_BALANCES(range) {
  const balances = getJupBalances();
  const mints = range.map(row => normalizeMint(row[0]));
  const rawUis = mints.map(mint => Number(balances[mint]?.uiAmount || 0));

  const needMultiplier = mints.filter((mint, i) => rawUis[i] !== 0);
  const data = needMultiplier.length > 0 ? getJupMarketData(needMultiplier) : {};

  return mints.map((mint, i) => {
    const rawUi = rawUis[i];
    if (rawUi === 0) return [0];
    return [rawUi * data[mint].multiplier];
  });
}

/* -------------------------------------------------------------------------- */
/* Combined Assets                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Hyperliquid USDC + Solana USDC
 *
 * =USDC_BALANCE()
 */
function USDC_BALANCE() {
  return HL_BALANCE("USDC") + JUP_BALANCE(SOL_USDC_MINT);
}

/* -------------------------------------------------------------------------- */
/* Historical snapshots                                                        */
/* -------------------------------------------------------------------------- */

const HOLDINGS_SHEET = "Holdings";
const HISTORY_SHEET = "History";
const TRANSACTIONS_SHEET = "Transactions";
const SUMMARY_SHEET = "Summary";

/**
 * Fresh USD value for one Holdings row, routed by its Network column. Mirrors the
 * Holdings Qty×Price logic but computes live (the cells use custom functions, which can
 * go stale if the sheet isn't open — so a trigger must not just read them).
 */
function valueForHoldingsRow(network, id) {
  switch (network) {
    case "Hyperliquid & Solana": return USDC_BALANCE(); // price = 1
    case "Hyperliquid": return HL_BALANCE(id) * HL_PRICE(id);
    case "Solana": return JUP_BALANCE(id) * JUP_PRICE(id);
    default: return 0;
  }
}

/**
 * Locate a Holdings column index (0-based) by its header name, so column reorders in the
 * builder don't silently shift what this trigger reads. Throws if the header is missing.
 */
function holdingsColIndex(header, columnName) {
  const idx = header.indexOf(columnName);
  if (idx === -1) throw new Error(`Holdings column not found: ${columnName}`);
  return idx;
}

/**
 * Compute portfolio totals. Total Value is fetched FRESH (price/balance are custom
 * functions); Cost Basis and Realized PnL are read from the Holdings columns because those
 * are native SUMIFS formulas over Transactions and always recalc reliably.
 *
 * Columns are resolved BY HEADER NAME (Network, Ticker/Mint, Cost Basis, Real. PnL), not by
 * fixed index — the Holdings layout is code-managed and gets reordered, which previously
 * mis-read Val. % as Cost Basis and Cost Basis as Real. PnL.
 *
 * Cash rows (USDC) have no Cost Basis — Holdings leaves that cell BLANK, not zero — so they
 * must be excluded from Unreal./Real. PnL, same as Summary's `SUM(Holdings[Unreal. PnL])`
 * does (that per-row column is blank for cash too). Computing PnL as a single
 * `totalValue - costBasis` at the portfolio level double-counts cash: totalValue includes
 * the cash balance but costBasis doesn't, so the whole cash balance reads as fake profit.
 * Summing per-row instead nets each invested asset's own Value against its own Cost Basis.
 */
function computePortfolioTotals() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(HOLDINGS_SHEET);
  if (!sheet) throw new Error(`Sheet not found: ${HOLDINGS_SHEET}`);

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) throw new Error("Holdings has no data rows");

  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const cNetwork = holdingsColIndex(header, "Network");
  const cId = holdingsColIndex(header, "Ticker/Mint");
  const cCost = holdingsColIndex(header, "Cost Basis");
  const cReal = holdingsColIndex(header, "Real. PnL");

  const rows = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();

  let totalValue = 0;
  let costBasis = 0;
  let unrealizedPnl = 0;
  let realizedPnl = 0;

  for (const row of rows) {
    if (!row[0]) continue; // no Asset name => not a data row
    const network = String(row[cNetwork]);
    const id = String(row[cId]);
    const value = valueForHoldingsRow(network, id);
    totalValue += value;

    if (row[cCost] === "") continue; // cash row: no cost basis, excluded from PnL
    const cost = Number(row[cCost]) || 0;
    costBasis += cost;
    unrealizedPnl += value - cost;
    realizedPnl += Number(row[cReal]) || 0;
  }

  const totalPnl = unrealizedPnl + realizedPnl;

  return { totalValue, costBasis, unrealizedPnl, realizedPnl, totalPnl };
}

/**
 * Append one snapshot row to History. Run by the daily time-driven trigger
 * (see setupDailySnapshotTrigger); also safe to run by hand for an on-demand point.
 */
function snapshotPortfolio() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const history = ss.getSheetByName(HISTORY_SHEET);
  if (!history) throw new Error(`Sheet not found: ${HISTORY_SHEET} — build it first (sheet:build history)`);

  const t = computePortfolioTotals();
  history.appendRow([new Date(), t.totalValue, t.costBasis, t.unrealizedPnl, t.realizedPnl, t.totalPnl]);
}

/**
 * One-time setup: install the daily trigger for snapshotPortfolio. Triggers can't be
 * created by pushing code, so RUN THIS ONCE from the Apps Script editor (it will prompt for
 * authorization). Re-running replaces the existing snapshot trigger rather than duplicating.
 * Fires daily around midnight in the project timezone (Asia/Jakarta).
 */
function setupDailySnapshotTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === "snapshotPortfolio")
    .forEach(t => ScriptApp.deleteTrigger(t));

  ScriptApp.newTrigger("snapshotPortfolio")
    .timeBased()
    .everyDays(1)
    .atHour(0)
    .create();
}

/* -------------------------------------------------------------------------- */
/* Custom menu (refresh + privacy)                                            */
/* -------------------------------------------------------------------------- */

/**
 * Simple trigger: add the "Portfolio" menu on open. Just builds the menu (no
 * authorization needed); the items themselves run with full auth.
 */
function onOpen() {
  refreshPortfolioMenu();
}

/**
 * (Re)builds the "Portfolio" menu. Split out from onOpen so togglePrivacyMode can call it
 * too — re-creating the menu with the same name replaces it, letting the privacy item's
 * label flip (Hide/Show) immediately after a click instead of only on the next sheet open.
 */
function refreshPortfolioMenu() {
  const hidden = isPrivacyModeOn();
  SpreadsheetApp.getUi()
    .createMenu("Portfolio")
    .addItem("Refresh prices", "refreshPortfolio")
    .addItem(hidden ? "Show amounts" : "Hide amounts", "togglePrivacyMode")
    .addToUi();
}

/**
 * Drop the price/balance cache, then force the Holdings live cells to re-run so the
 * custom functions refetch immediately (clearing the cache alone does nothing — the
 * cells keep their last value until a recalc). Invoked from Portfolio ▸ Refresh prices.
 *
 * Only the CacheService hot copies are removed; the STALE_* fallbacks in Script
 * Properties are left in place (they're the failure fallback and get overwritten on the
 * next successful fetch anyway).
 */
function refreshPortfolio() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(HOLDINGS_SHEET);
  if (!sheet) throw new Error(`Sheet not found: ${HOLDINGS_SHEET}`);

  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const cNetwork = holdingsColIndex(header, "Network");
  const cId = holdingsColIndex(header, "Ticker/Mint");

  // Per-mint Jupiter price keys are only cached for Solana rows (HL uses one bulk key).
  const keys = [CACHE_KEYS.HL_PRICES, CACHE_KEYS.HL_BALANCES, CACHE_KEYS.JUP_BALANCES];
  const rows = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  for (const row of rows) {
    if (!row[0]) continue;
    if (String(row[cNetwork]) === "Solana") {
      keys.push("JUP_PRICE_" + String(row[cId]).trim());
    }
  }
  CacheService.getScriptCache().removeAll(keys);

  forceHoldingsRecalc(sheet, header);
  ss.toast("Prices refreshed", "Portfolio", 5);
}

/**
 * Force the Holdings Qty./Price custom-function cells to re-execute by blanking their
 * formulas, flushing, then restoring them — with the cache cleared, the restore makes the
 * functions fetch fresh. Everything downstream (Value, Val.%, PnL, Summary) recomputes.
 */
function forceHoldingsRecalc(sheet, header) {
  const numRows = sheet.getLastRow() - 1;
  if (numRows < 1) return;

  const qtyRange = sheet.getRange(2, holdingsColIndex(header, "Qty.") + 1, numRows, 1);
  const priceRange = sheet.getRange(2, holdingsColIndex(header, "Price") + 1, numRows, 1);
  const qtyFormulas = qtyRange.getFormulas();
  const priceFormulas = priceRange.getFormulas();

  qtyRange.clearContent();
  priceRange.clearContent();
  SpreadsheetApp.flush();

  qtyRange.setFormulas(qtyFormulas);
  priceRange.setFormulas(priceFormulas);
  SpreadsheetApp.flush();
}

/* -------------------------------------------------------------------------- */
/* Privacy mode (custom menu)                                                 */
/* -------------------------------------------------------------------------- */

// A bare boolean cell (Z1) on each masked tab, no data validation / no visible checkbox —
// menu-only control. Summary!Z1 is the master; the other three are followers.
const PRIVACY_CELL = "Z1";
const PRIVACY_FOLLOWER_SHEETS = [HOLDINGS_SHEET, TRANSACTIONS_SHEET, HISTORY_SHEET];

function isPrivacyModeOn() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SUMMARY_SHEET);
  if (!sheet) throw new Error(`Sheet not found: ${SUMMARY_SHEET}`);
  return sheet.getRange(PRIVACY_CELL).getValue() === true;
}

/**
 * Mirrors the Summary!Z1 privacy flag onto each masked tab's own local Z1 cell. Every tab's
 * privacy-mask conditional-format rule (see the builder modules in sheets/) reads its OWN
 * local cell rather than Summary!Z1 directly, because a CUSTOM_FORMULA conditional-format
 * rule cannot reference another sheet at all — confirmed against the live Sheets API, which
 * rejects even a same-sheet-qualified formula (e.g. `='Summary'!$Z$1`) when the rule lives on
 * a different tab. This keeps the masking purely visual: no cell value, formula, or number
 * format is ever touched, so nothing downstream (Val. %, Summary's rollups, the charts) can
 * break the way it did with the two earlier approaches (number-format swap: blocked by
 * Sheets Tables' typed-column restriction; cell-content swap: cascaded #VALUE! errors).
 */
function syncPrivacyFollowers(on) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  for (const name of PRIVACY_FOLLOWER_SHEETS) {
    const sheet = ss.getSheetByName(name);
    if (sheet) sheet.getRange(PRIVACY_CELL).setValue(on);
  }
}

/** Flips the Summary!Z1 privacy flag and mirrors it to the follower cells. Invoked from
 * Portfolio ▸ Hide/Show amounts — menu-only, no visible checkbox in the sheet. */
function togglePrivacyMode() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SUMMARY_SHEET);
  if (!sheet) throw new Error(`Sheet not found: ${SUMMARY_SHEET}`);

  const range = sheet.getRange(PRIVACY_CELL);
  const on = !(range.getValue() === true);
  range.setValue(on);
  syncPrivacyFollowers(on);

  ss.toast(on ? "Amounts hidden" : "Amounts visible", "Portfolio", 5);
  refreshPortfolioMenu();
}