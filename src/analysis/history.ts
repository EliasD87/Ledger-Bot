import { SoDex } from '../calls/sodex.js';
import { type BinanceFeed, normalizeAsset } from '../calls/prices.js';
import { log } from '../log.js';
import { commodity, yahooSymbol } from './commodities.js';
import type { Close } from './stats.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** US listings in Yahoo's search results: Nasdaq, NYSE, NYSE American and Arca, Cboe BZX. */
const US_EXCHANGES = new Set(['NMS', 'NGM', 'NCM', 'NAS', 'NYQ', 'NYS', 'ASE', 'PCX', 'BTS']);
const UA = { 'user-agent': 'Mozilla/5.0 (Ledger Discord bot)', accept: 'application/json' };

export type AssetKind = 'crypto' | 'stock';

export interface Asset {
  symbol: string;
  kind: AssetKind;
  /** Exchange pair for crypto, e.g. "SOLUSDT". */
  pair?: string;
}

export interface History {
  asset: Asset;
  /** Daily closes, oldest first; the last one is today's so far. */
  closes: Close[];
  source: string;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Daily price history for any crypto (Binance, then Bybit) or US stock or ETF (Yahoo, then Nasdaq),
 * cached for half an hour. None of it touches SoSoValue's quota.
 */
export class MarketHistory {
  private readonly cache = new Map<string, { history: History; at: number }>();

  constructor(
    private readonly deps: {
      resolve: (asset: string) => Promise<string | null>;
      binance: Pick<BinanceFeed, 'candles'>;
      fetchImpl?: typeof fetch;
      now?: () => number;
    },
  ) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * What a member means: a crypto ticker with a USDT market, else a US stock or ETF. Names and tickers
   * the code doesn't know ("nvidia", "spacex", "c3 ai", "dogecoin") are looked up on Yahoo's search.
   */
  async identify(raw: string, hint?: AssetKind): Promise<Asset | null> {
    const typed = raw.trim().replace(/^\$/, '');
    // Oil, gold and friends first: "CL" means crude here, not Colgate.
    const c = hint !== 'crypto' ? commodity(typed) : null;
    if (c) return { symbol: c.symbol, kind: 'stock' };
    const symbol = normalizeAsset(typed);
    if (symbol && hint !== 'stock') {
      const pair = await this.deps.resolve(symbol).catch(() => null);
      if (pair) return { symbol, kind: 'crypto', pair };
    }
    const found = await this.lookup(typed);
    if (found?.kind === 'crypto' && hint !== 'stock') {
      const pair = await this.deps.resolve(found.symbol).catch(() => null);
      if (pair) return { symbol: found.symbol, kind: 'crypto', pair };
    }
    if (found?.kind === 'stock' && hint !== 'crypto') return found;
    // A coin by its name ("hyperliquid", "pudgy penguins"): Yahoo doesn't know most of them.
    if (hint !== 'stock') {
      const coin = await this.coinByName(typed);
      if (coin) {
        const pair = await this.deps.resolve(coin).catch(() => null);
        // Not on Binance: Bybit's daily history uses the same pair name.
        return { symbol: coin, kind: 'crypto', pair: pair ?? `${coin}USDT` };
      }
    }
    if (hint === 'crypto') return null;
    // Only something shaped like a ticker is tried as a stock; a name nothing matched is nothing.
    return symbol && symbol.length <= 5 ? { symbol, kind: 'stock' } : null;
  }

  private readonly coinNames = new Map<string, { symbol: string | null; at: number }>();

  /**
   * A coin's ticker from its name, via CoinGecko's free search; cached for a day. An exact name or ticker
   * match wins ("ethena" is ENA, not the USDe stablecoin listed first); otherwise the top result, if it's a
   * coin with a real market cap rank.
   */
  private async coinByName(query: string): Promise<string | null> {
    const key = query.toLowerCase();
    const cached = this.coinNames.get(key);
    if (cached && this.now - cached.at < DAY) return cached.symbol;
    let symbol: string | null = null;
    try {
      const body = (await this.getJson(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(query)}`)) as {
        coins?: { symbol?: string; name?: string; market_cap_rank?: number | null }[];
      };
      const coins = (body.coins ?? []).filter((c) => c.symbol && /^[A-Za-z0-9]{2,12}$/.test(c.symbol));
      const exact = coins.find((c) => c.name?.toLowerCase() === key || c.symbol!.toLowerCase() === key);
      const top = coins[0] && (coins[0].market_cap_rank ?? Infinity) <= 500 ? coins[0] : undefined;
      symbol = (exact ?? top)?.symbol?.toUpperCase() ?? null;
    } catch {
      return null; // not cached: try again next time
    }
    this.coinNames.set(key, { symbol, at: this.now });
    return symbol;
  }

  private readonly lookups = new Map<string, { asset: Asset | null; at: number }>();

  /** The best US listing or coin for a name or ticker, from Yahoo's search; cached for a day. */
  private async lookup(query: string): Promise<Asset | null> {
    const key = query.toLowerCase();
    const cached = this.lookups.get(key);
    if (cached && this.now - cached.at < DAY) return cached.asset;
    let asset: Asset | null = null;
    try {
      const body = (await this.getJson(
        `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=6&newsCount=0`,
      )) as { quotes?: { symbol?: string; quoteType?: string; exchange?: string }[] };
      const candidates = (body.quotes ?? []).flatMap((q): Asset[] => {
        if (!q.symbol) return [];
        if ((q.quoteType === 'EQUITY' || q.quoteType === 'ETF') && US_EXCHANGES.has(q.exchange ?? '')) return [{ symbol: q.symbol, kind: 'stock' }];
        if (q.quoteType === 'CRYPTOCURRENCY' && q.symbol.endsWith('-USD')) return [{ symbol: q.symbol.slice(0, -4), kind: 'crypto' }];
        return [];
      });
      // An exact ticker match wins. A short, ticker-like query ("ton") takes nothing else: Yahoo's fuzzy
      // match for it (Tonix, TNXP) is a different company. Names ("nvidia", "spacex") take the top result.
      const exact = query.toUpperCase();
      asset = candidates.find((c) => c.symbol === exact) ?? (query.trim().length <= 4 ? null : (candidates[0] ?? null));
    } catch (err) {
      log.debug(`Name lookup for "${query}" failed`, err);
      return null; // not cached: try again next time
    }
    this.lookups.set(key, { asset, at: this.now });
    return asset;
  }

  async daily(asset: Asset): Promise<History | null> {
    const key = `${asset.kind}:${asset.symbol}`;
    const cached = this.cache.get(key);
    if (cached && this.now - cached.at < 30 * MINUTE) return cached.history;
    const sources =
      asset.kind === 'crypto'
        ? [() => this.binance(asset), () => this.bybit(asset), () => this.fromSodex(asset)]
        : [() => this.yahoo(asset), () => this.nasdaq(asset)];
    let best: History | null = null;
    let short: History | null = null;
    for (const source of sources) {
      try {
        const history = await source();
        if (history && history.closes.length >= 30 && history.closes.length > (best?.closes.length ?? 0)) best = history;
        else if (history && history.closes.length >= 5 && history.closes.length > (short?.closes.length ?? 0)) short = history;
        // A year or more is plenty; a short one (a renamed coin, say) is worth checking the next source for.
        if (best && best.closes.length >= 400) break;
      } catch (err) {
        log.debug(`History for ${asset.symbol} from one source failed; trying the next`, err);
      }
    }
    // A new listing (Anthropic began trading 19 Nov) has only days of history: better that than none.
    best ??= short;
    if (best) this.cache.set(key, { history: best, at: this.now });
    return best;
  }

  /**
   * The highest high and lowest low between two moments, from hourly candles (so a quick spike counts).
   * The candle the window starts in is left out: part of it came before. Null if no source answers.
   */
  async range(asset: Asset, from: number, to: number): Promise<{ high: number; low: number } | null> {
    const HOUR = 3_600_000;
    const start = Math.ceil(from / HOUR) * HOUR;
    if (to - start < HOUR) return null;
    const fold = (rows: { t: number; high: number; low: number }[]) => {
      const inside = rows.filter((r) => r.t >= start && r.t < to && r.high > 0 && r.low > 0);
      return inside.length ? { high: Math.max(...inside.map((r) => r.high)), low: Math.min(...inside.map((r) => r.low)) } : null;
    };
    // Up to 1,000 hours a request; a year's window is a few requests.
    const chunks: [number, number][] = [];
    for (let a = start; a < to; a += 1000 * HOUR) chunks.push([a, Math.min(to, a + 1000 * HOUR)]);
    const tries =
      asset.kind === 'crypto'
        ? [
            async () => {
              const rows = [];
              for (const [a, b] of chunks) rows.push(...(await this.deps.binance.candles(asset.pair!, '1h', { startTime: a, endTime: b, limit: 1000 })).map((c) => ({ t: c.openTime, high: c.high, low: c.low })));
              return fold(rows);
            },
            async () => {
              const rows = [];
              for (const [a, b] of chunks) {
                const body = (await this.getJson(`https://api.bybit.com/v5/market/kline?category=spot&symbol=${asset.pair}&interval=60&start=${a}&end=${b}&limit=1000`)) as { result?: { list?: string[][] } };
                rows.push(...(body.result?.list ?? []).map((r) => ({ t: Number(r[0]), high: Number(r[2]), low: Number(r[3]) })));
              }
              return fold(rows);
            },
          ]
        : [
            async () => {
              const body = (await this.getJson(
                `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(asset.symbol))}?period1=${Math.floor(start / 1000)}&period2=${Math.ceil(to / 1000)}&interval=60m`,
              )) as { chart?: { result?: { timestamp?: number[]; indicators?: { quote?: { high?: (number | null)[]; low?: (number | null)[] }[] } }[] } };
              const r = body.chart?.result?.[0];
              const q = r?.indicators?.quote?.[0];
              return fold((r?.timestamp ?? []).map((t, i) => ({ t: t * 1000, high: q?.high?.[i] ?? 0, low: q?.low?.[i] ?? 0 })));
            },
          ];
    for (const attempt of tries) {
      try {
        const found = await attempt();
        if (found) return found;
      } catch (err) {
        log.debug(`Hourly range for ${asset.symbol} from one source failed`, err);
      }
    }
    return null;
  }

  /** Hourly prices over the last `days` (up to 41), for short-window charts. Oldest first, as timestamps. */
  async hourly(asset: Asset, days: number): Promise<{ points: { t: number; v: number }[]; source: string } | null> {
    const hours = Math.min(1000, Math.max(24, Math.round(days * 24)));
    const tries =
      asset.kind === 'crypto'
        ? [
            async () => ({
              points: (await this.deps.binance.candles(asset.pair!, '1h', { limit: hours })).map((c) => ({ t: c.openTime, v: c.close })),
              source: 'Binance',
            }),
            async () => {
              const body = (await this.getJson(`https://api.bybit.com/v5/market/kline?category=spot&symbol=${asset.pair}&interval=60&limit=${hours}`)) as {
                result?: { list?: string[][] };
              };
              return { points: [...(body.result?.list ?? [])].reverse().map((r) => ({ t: Number(r[0]), v: Number(r[4]) })), source: 'Bybit' };
            },
          ]
        : [
            async () => {
              const range = days <= 5 ? '5d' : days <= 30 ? '1mo' : '3mo';
              const interval = days <= 2 ? '5m' : '60m';
              const body = (await this.getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(asset.symbol))}?range=${range}&interval=${interval}`)) as {
                chart?: { result?: { timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] };
              };
              const r = body.chart?.result?.[0];
              // Counted back from the last trade, so a weekend or holiday still shows the latest sessions.
              const from = ((r?.timestamp ?? []).at(-1) ?? this.now / 1000) * 1000 - days * DAY;
              const points = (r?.timestamp ?? []).flatMap((t, i) => {
                const v = r?.indicators?.quote?.[0]?.close?.[i];
                return v && t * 1000 >= from ? [{ t: t * 1000, v }] : [];
              });
              return { points, source: 'Yahoo Finance' };
            },
          ];
    for (const attempt of tries) {
      try {
        const result = await attempt();
        if (result.points.filter((p) => p.v > 0).length >= 6) return { ...result, points: result.points.filter((p) => p.v > 0) };
      } catch (err) {
        log.debug(`Hourly prices for ${asset.symbol} from one source failed`, err);
      }
    }
    return null;
  }

  private async getJson(url: string): Promise<unknown> {
    const res = await (this.deps.fetchImpl ?? fetch)(url, { headers: UA, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${new URL(url).host} returned HTTP ${res.status}`);
    return res.json();
  }

  private async binance(asset: Asset): Promise<History> {
    const candles = await this.deps.binance.candles(asset.pair!, '1d', { limit: 1000 });
    return { asset, closes: candles.map((c) => ({ date: isoDay(c.openTime), close: c.close })), source: 'Binance' };
  }

  private sodexSource?: SoDex;

  /** SoDEX's daily candles: the last layer, for coins neither Binance nor Bybit has. */
  private async fromSodex(asset: Asset): Promise<History | null> {
    this.sodexSource ??= new SoDex({ fetchImpl: this.deps.fetchImpl });
    const closes = await this.sodexSource.daily(asset.symbol);
    return closes ? { asset, closes, source: 'SoDEX' } : null;
  }

  private async bybit(asset: Asset): Promise<History> {
    const body = (await this.getJson(`https://api.bybit.com/v5/market/kline?category=spot&symbol=${asset.pair}&interval=D&limit=1000`)) as { result?: { list?: string[][] } };
    const rows = [...(body.result?.list ?? [])].reverse();
    return { asset, closes: rows.map((r) => ({ date: isoDay(Number(r[0])), close: Number(r[4]) })).filter((c) => c.close > 0), source: 'Bybit' };
  }

  private async yahoo(asset: Asset): Promise<History> {
    const body = (await this.getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(asset.symbol))}?range=5y&interval=1d`)) as {
      chart?: { result?: { timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] };
    };
    const r = body.chart?.result?.[0];
    const closes = (r?.timestamp ?? []).flatMap((t, i) => {
      const close = r?.indicators?.quote?.[0]?.close?.[i];
      return close ? [{ date: isoDay(t * 1000), close }] : [];
    });
    return { asset, closes, source: 'Yahoo Finance' };
  }

  private async nasdaq(asset: Asset): Promise<History> {
    const from = isoDay(this.now - 5 * 365 * 86_400_000);
    const body = (await this.getJson(
      `https://api.nasdaq.com/api/quote/${encodeURIComponent(asset.symbol)}/historical?assetclass=stocks&fromdate=${from}&todate=${isoDay(this.now)}&limit=9999`,
    )) as { data?: { tradesTable?: { rows?: { date: string; close: string }[] } } | null };
    const rows = [...(body.data?.tradesTable?.rows ?? [])].reverse();
    const closes = rows.flatMap((r) => {
      const [m, d, y] = r.date.split('/');
      const close = Number(r.close.replace(/[$,]/g, ''));
      return y && close > 0 ? [{ date: `${y}-${m!.padStart(2, '0')}-${d!.padStart(2, '0')}`, close }] : [];
    });
    return { asset, closes, source: 'Nasdaq' };
  }
}
