/**
 * Insurance-fund debt and protocol-backstop monitor, plus order-book liquidity
 * and market-maker funds.
 *
 * One GraphQL query against the vault subgraph, then eth_calls pinned to the
 * subgraph's block: the vault's USDC balance for the backing check, and the
 * venues' backstop views (legs, unrealized PnL, pending funding) for the
 * backstop equity. Every read describes the same block, so indexer lag cannot
 * open a false gap.
 *
 * The market maker's /health/raw (reached inside the VPC through its internal
 * ALB) adds what the chain cannot show: quarantined markets, gas throttle,
 * paused placements, and its own resting orders.
 *
 * On any failure this publishes CheckSuccess=0 and no value metrics. Value
 * alarms treat missing data as ignore and keep their last state.
 *
 * All external reads live in ./gateway.ts; this file only derives metrics.
 */
import type { MetricDatum } from "@aws-sdk/client-cloudwatch";
import {
  type BitcoinTip,
  DIFFICULTY_PERIOD,
  type FeedHistory,
  type MarketMakerHealth,
  type MarketMakerState,
  marketName,
  readAccountRisks,
  readBitcoinTip,
  readBlockNumber,
  readBlockTimestamp,
  readChainState,
  readGlide,
  readMarketMaker,
  readMarketMakerHealth,
  readPointsMeta,
  readPriceMoves,
  readPrices,
  readPublicBitcoinTips,
  readSubgraphMeta,
  WATCHED_SUBGRAPHS,
  readVault,
} from "./gateway.ts";
import {
  describeError,
  dim,
  log,
  metric,
  publishFailure,
  push,
  redact,
  toUnits,
  utilizationPct,
} from "./lib.ts";
import { EPOCH_BLOCKS, projectRetarget, retargetRisk } from "./retarget.ts";

// Terraform sets and validates this (var.vault_env); nothing is optional here.
const { CW_NAMESPACE } = process.env as Record<string, string>;
/** Empty where the market maker service is not deployed. */
const MM_HEALTH_URL = process.env.MM_HEALTH_URL ?? "";
/** Venue dimension values, matching the per-venue metrics the subgraph tags by address. */
const FUTURES_VENUE = process.env.FUTURES_ADDRESS?.toLowerCase() ?? "";
const PERPS_VENUE = process.env.PERPS_ADDRESS?.toLowerCase() ?? "";
/** Bitcoin consensus: the block subsidy halves every 210,000 blocks. */
const HALVING_INTERVAL = 210_000;

export async function handler(): Promise<{ statusCode: number; body: string }> {
  log(`vault monitor ${new Date().toISOString()}`);
  try {
    const { points, summary } = await collect();
    await push(CW_NAMESPACE, points);
    log(`ok ${summary}`);
    return { statusCode: 200, body: "ok" };
  } catch (error) {
    log(`check failed: ${describeError(error)}`);
    await publishFailure(CW_NAMESPACE);
    return { statusCode: 500, body: redact(describeError(error)) };
  }
}

export async function collect(): Promise<{
  points: MetricDatum[];
  summary: string;
}> {
  const vault = await readVault();
  const { block, decimals } = vault;
  const usdc = (raw: bigint) => toUnits(raw, decimals);

  // Chain reads, all pinned to the subgraph block.
  const at = { blockNumber: BigInt(block) };
  // Best-effort reads that failed; PartialCheckFailures alarms on the count.
  const failed: string[] = [];
  const [
    { usdcRaw, ...backstop },
    timestamp,
    headBlock,
    pointsMeta,
    maker,
    makerHealth,
    bitcoinTip,
    publicTips,
    prices,
    subgraphMetas,
    glide,
    accounts,
  ] = await Promise.all([
      readChainState(at, vault.collateralToken),
      // Goldsky leaves _meta.block.timestamp null; the age alarm needs the real one.
      vault.timestamp
        ? Promise.resolve(vault.timestamp)
        : readBlockTimestamp(at),
      readBlockNumber(),
      readPointsMeta().catch((error) => {
        // Best-effort: a points failure must not fail the vault debt check.
        failed.push("points");
        log(`points drift failed: ${describeError(error)}`);
        return null;
      }),
      // Best-effort for the same reason; MarketCheckSuccess=0 flags it.
      readMarketMaker(at, vault.marginEngine).catch((error) => {
        failed.push("market_maker");
        log(`market maker check failed: ${describeError(error)}`);
        return null;
      }),
      MM_HEALTH_URL
        ? readMarketMakerHealth(MM_HEALTH_URL).catch((error) => {
            failed.push("mm_health");
            log(`market maker health failed: ${describeError(error)}`);
            return null;
          })
        : undefined,
      // Best-effort: the halving countdown must not fail the vault debt check.
      readBitcoinTip().catch((error) => {
        failed.push("halving");
        log(`halving check failed: ${describeError(error)}`);
        return null;
      }),
      // Never rejects; each explorer that fails is left out.
      readPublicBitcoinTips(),
      // Best-effort for the same reason.
      readPrices(at, vault.marginEngine).catch((error) => {
        failed.push("prices");
        log(`price check failed: ${describeError(error)}`);
        return null;
      }),
      // Best-effort: these subgraphs feed the UI and market maker, not the vault check.
      Promise.all(
        Object.entries(WATCHED_SUBGRAPHS)
          .filter(([, url]) => url)
          .map(([name, url]) =>
            readSubgraphMeta(url).then(
              (meta) => ({ name, meta }),
              (error) => {
                failed.push(`subgraph_${name}`);
                log(`${name} subgraph check failed: ${describeError(error)}`);
                return null;
              },
            ),
          ),
      ),
      // Best-effort: the glide display must not fail the vault debt check.
      readGlide(at).catch((error) => {
        failed.push("glide");
        log(`glide check failed: ${describeError(error)}`);
        return null;
      }),
      // Best-effort: the retarget forecast must not fail the vault debt check.
      readAccountRisks(at, vault.marginEngine).catch((error) => {
        failed.push("retarget_accounts");
        log(`retarget account check failed: ${describeError(error)}`);
        return null;
      }),
    ]);
  // Best-effort: needs the feed addresses readPrices resolved.
  const moves = prices
    ? await readPriceMoves(at.blockNumber, prices.feeds).catch((error) => {
        failed.push("price_moves");
        log(`price move check failed: ${describeError(error)}`);
        return null;
      })
    : null;
  const head = Number(headBlock);

  // Derived figures.
  const gapRaw = vault.totalSupply - vault.insuranceDebt - usdcRaw;
  // A 1-unit gap must stay above the >0 alarm after float conversion.
  const gap =
    gapRaw > 0n ? Math.max(usdc(gapRaw), 1 / 10 ** decimals) : usdc(gapRaw);
  const age = Math.max(0, Math.floor(Date.now() / 1000) - timestamp);
  const behind = Math.max(0, head - block);
  // Equity the vault would see if every backstop leg were closed at the mark
  // now. Negative means a loss is forming that BadDebt has not recorded yet.
  const equity =
    vault.backstopBalance + backstop.unrealizedPnl + backstop.pendingFunding;
  // Band + caller fee is what an unwind may give away; above the liquidation fee
  // the venue kept, a self-dealing liquidate-and-unwind loop profits (X3-R3A-2).
  const unwindBudget = Math.min(
    ...backstop.unwindBudgetBps.map((venue) => venue.bps),
  );
  const overBudget = Math.max(
    0,
    vault.backstopUnwindBandBps + vault.backstopUnwindFeeBps - unwindBudget,
  );
  const futuresNet = backstop.futuresLegs.reduce(
    (sum, leg) => sum + leg.net,
    0n,
  );
  const abs = (n: bigint) => (n < 0n ? -n : n);
  // Gross exposure, each leg at its own mark: futures legs at different expiries do not offset.
  const futuresNotional = backstop.futuresLegs.reduce(
    (sum, leg) => sum + abs(leg.net) * leg.mark,
    0n,
  );
  const perpsNotional =
    (abs(backstop.perpsNet) * backstop.perpsMark) / 1_000_000n;

  const points: MetricDatum[] = [
    metric("InsuranceFundBalance", usdc(vault.insuranceFundBalance)),
    metric("InsuranceDebt", usdc(vault.insuranceDebt)),
    metric("InsuranceDebtCap", usdc(vault.insuranceDebtCap)),
    metric(
      "InsuranceDebtUtilizationPct",
      utilizationPct(vault.insuranceDebt, vault.insuranceDebtCap),
    ),
    metric("TimingDebt", usdc(vault.timingDebt)),
    metric("UncoveredLoss", usdc(vault.uncoveredLoss)),
    metric("InsuranceCapital", usdc(vault.insuranceCapital)),
    metric("TraderBadDebtTotal", usdc(vault.traderBadDebtTotal)),
    metric("BackstopBadDebtTotal", usdc(vault.backstopBadDebtTotal)),
    metric("BackstopBalance", usdc(vault.backstopBalance)),
    metric("BackstopUnrealizedPnl", usdc(backstop.unrealizedPnl)),
    metric("BackstopPendingFunding", usdc(backstop.pendingFunding)),
    metric("BackstopEquity", usdc(equity)),
    metric("BackstopUnwindBandBps", vault.backstopUnwindBandBps, "Count"),
    metric("BackstopUnwindFeeBps", vault.backstopUnwindFeeBps, "Count"),
    metric("BackstopUnwindOverBudgetBps", overBudget, "Count"),
    metric(
      "BackstopOpenLegs",
      backstop.futuresLegs.length + (backstop.perpsNet === 0n ? 0 : 1),
      "Count",
    ),
    // Raw contract units: futures counts whole contracts, perps is 1e6-scaled.
    metric("BackstopFuturesNetQuantity", futuresNet, "Count"),
    metric("BackstopPerpsNetQuantity", backstop.perpsNet, "Count"),
    metric("BackstopNotional", usdc(futuresNotional + perpsNotional)),
    metric(
      "BackstopNotional",
      usdc(futuresNotional),
      "None",
      dim("Venue", FUTURES_VENUE),
    ),
    metric(
      "BackstopNotional",
      usdc(perpsNotional),
      "None",
      dim("Venue", PERPS_VENUE),
    ),
    metric("Halted", vault.halted ? 1 : 0, "Count"),
    metric("FuturesFeeBalance", usdc(vault.futuresFeeBalance)),
    metric("PerpsFeeBalance", usdc(vault.perpsFeeBalance)),
    metric("BackingGap", gap),
    metric("MarginEngineUnset", vault.marginEngineUnset ? 1 : 0, "Count"),
    metric("UnpinnedTradableSlots", backstop.unpinnedTradableSlots, "Count"),
    metric("SubgraphDataAgeSeconds", age, "Seconds"),
    metric("SubgraphIndexingErrors", vault.indexingErrors ? 1 : 0, "Count"),
    metric("CheckSuccess", 1, "Count"),
  ];
  for (const leg of backstop.futuresLegs) {
    points.push(
      metric(
        "BackstopFuturesNetQuantity",
        leg.net,
        "Count",
        dim("Market", marketName(`futures:${leg.expirationAt}`)),
      ),
    );
  }
  for (const { venue, bps } of backstop.unwindBudgetBps) {
    points.push(
      metric("BackstopUnwindBudgetBps", bps, "Count", dim("Venue", venue)),
    );
  }
  for (const venue of vault.venues) {
    points.push(
      metric(
        "TraderBadDebtTotal",
        usdc(venue.traderBadDebtTotal),
        "None",
        dim("Venue", venue.id),
      ),
    );
    points.push(
      metric(
        "BackstopBadDebtTotal",
        usdc(venue.backstopBadDebtTotal),
        "None",
        dim("Venue", venue.id),
      ),
    );
  }
  points.push(
    metric("SubgraphBlocksBehind", behind, "Count", dim("Subgraph", "vault")),
  );
  if (pointsMeta) {
    points.push(
      metric(
        "SubgraphBlocksBehind",
        Math.max(0, head - pointsMeta.block),
        "Count",
        dim("Subgraph", "points"),
      ),
      metric(
        "SubgraphIndexingErrors",
        pointsMeta.hasIndexingErrors ? 1 : 0,
        "Count",
        dim("Subgraph", "points"),
      ),
    );
  }

  for (const entry of subgraphMetas) {
    if (!entry) continue;
    points.push(
      metric(
        "SubgraphBlocksBehind",
        Math.max(0, head - entry.meta.block),
        "Count",
        dim("Subgraph", entry.name),
      ),
      metric(
        "SubgraphIndexingErrors",
        entry.meta.hasIndexingErrors ? 1 : 0,
        "Count",
        dim("Subgraph", entry.name),
      ),
    );
  }

  if (bitcoinTip) points.push(...halvingMetrics(bitcoinTip));
  if (bitcoinTip)
    points.push(metric("RetargetBlocksLeft", EPOCH_BLOCKS - (bitcoinTip.height % EPOCH_BLOCKS), "Count"));
  const retarget = bitcoinTip ? projectRetarget(bitcoinTip) : null;
  if (retarget) {
    points.push(
      metric("RetargetDifficultyChangePct", retarget.difficultyChange * 100),
      metric("RetargetProjectedStepPct", retarget.indexStep * 100),
    );
    if (prices && prices.mmSpotShock > 0n)
      points.push(
        metric("RetargetStepShockPct", (Math.abs(retarget.indexStep) / (Number(prices.mmSpotShock) / 1e18)) * 100),
      );
    if (accounts) {
      const risk = retargetRisk(
        accounts.map((account) => ({
          balance: usdc(account.balance),
          maintenance: usdc(account.maintenance),
          netExposure: usdc(account.netExposure),
          buyOrderExposure: usdc(account.buyOrderExposure),
          sellOrderExposure: usdc(account.sellOrderExposure),
          unrealizedPnl: usdc(account.unrealizedPnl),
          fundingOwed: usdc(account.fundingOwed),
        })),
        retarget.indexStep,
        vault.backstopUnwindBandBps + vault.backstopUnwindFeeBps,
      );
      points.push(
        metric("RetargetAtRiskAccounts", risk.atRisk, "Count"),
        metric("RetargetPotentialBadDebt", risk.potentialBadDebt),
      );
    }
  }
  if (glide) {
    // WAD → percent. The glide runs over the last week before the halving; perps' mark
    // sits that share of the step below the index.
    points.push(
      metric("GlideProgressPct", Number(glide.progress) / 1e16),
      metric("HalvingStepPct", Number(glide.step) / 1e16),
      metric(
        "PerpsMarkDiscountPct",
        backstop.futuresMark > 0n
          ? (1 - Number(backstop.perpsMark) / Number(backstop.futuresMark)) * 100
          : 0,
      ),
    );
  }
  if (prices) {
    points.push(
      ...feedMetrics("Hashprice", "HashpriceFeedAgeSeconds", prices.hashprice),
      ...feedMetrics("Btc", "BtcUsdFeedAgeSeconds", prices.btcUsd),
      // WAD → percent, the unit the move alarms compare against.
      metric("MmSpotShockPct", Number(prices.mmSpotShock) / 1e16),
      metric("SpvFeedAgeSeconds", secondsSince(prices.spv.updatedAt), "Seconds"),
    );
    // Proxy round ids are phase << 64 | round; across a phase change the difference is meaningless.
    const { roundId, roundId1h } = prices.btcUsd;
    if (roundId >> 64n === roundId1h >> 64n)
      points.push(metric("BtcUsdUpdates1h", Number(roundId - roundId1h), "Count"));
    const tip = consensusTip([
      ...(bitcoinTip ? [bitcoinTip.height] : []),
      ...publicTips.heights,
    ]);
    if (tip !== null)
      points.push(metric("SpvBlocksBehind", Math.max(0, tip - prices.spv.height), "Count"));
    if (moves) {
      // N63: a move inside the keeper's window may take an account from just above MM
      // past zero equity only if it exceeds the MM shock less what the unwind gives away.
      const budget =
        Number(prices.mmSpotShock) / 1e16 -
        (vault.backstopUnwindBandBps + vault.backstopUnwindFeeBps) / 100;
      const ratio = (pct: number) => (budget > 0 ? pct / budget : 1000);
      points.push(
        metric("HashpriceMaxStepPct", moves.hashprice.maxStepPct),
        metric("HashpriceMaxMove5mPct", moves.hashprice.maxWindowMovePct),
        metric("BtcMaxStepPct", moves.btc.maxStepPct),
        metric("BtcMaxMove5mPct", moves.btc.maxWindowMovePct),
        metric("PriceMoveBudgetPct", budget),
        metric("HashpriceMoveBudgetRatio", ratio(moves.hashprice.maxWindowMovePct)),
        metric("BtcMoveBudgetRatio", ratio(moves.btc.maxWindowMovePct)),
      );
    }
  }
  if (publicTips.errors.length) log(`bitcoin explorers failed: ${publicTips.errors.join("; ")}`);
  if (!publicTips.heights.length) failed.push("bitcoin_explorers");

  const book = maker ? marketMakerMetrics(maker, decimals) : null;
  points.push(...(book?.points ?? []));
  points.push(metric("MarketCheckSuccess", book ? 1 : 0, "Count"));

  let healthSummary = "";
  if (makerHealth !== undefined) {
    const health = makerHealth ? healthMetrics(makerHealth) : null;
    points.push(...(health?.points ?? []));
    points.push(metric("MmHealthCheckSuccess", health ? 1 : 0, "Count"));
    healthSummary = ` ${health?.summary ?? "mm_health=failed"}`;
  }

  const summary =
    `block=${block} head=${head} behind=${behind} age=${age}s debt=${vault.insuranceDebt} gap_raw=${gapRaw} ` +
    `halted=${vault.halted} backstop_equity=${equity} ${book?.summary ?? "mm=failed"}${healthSummary}` +
    (failed.length ? ` failed=${failed.sort().join(",")}` : "");
  points.push(metric("PartialCheckFailures", failed.length, "Count"));
  return { points, summary };
}

/**
 * A feed's USD price and its signed change over 1 h and 24 h, in percent. The
 * alarms compare |change| with the MM spot shock: a move that size puts the
 * most levered accounts at liquidation.
 */
function feedMetrics(prefix: string, ageMetric: string, feed: FeedHistory): MetricDatum[] {
  const change = (past: bigint) =>
    past > 0n ? (Number(feed.now - past) / Number(past)) * 100 : 0;
  return [
    metric(`${prefix}Usd`, toUnits(feed.now, feed.decimals)),
    metric(`${prefix}Change1hPct`, change(feed.ago1h)),
    metric(`${prefix}Change24hPct`, change(feed.ago24h)),
    metric(ageMetric, secondsSince(feed.updatedAt), "Seconds"),
  ];
}

/**
 * The upper median of the tips that answered: a node stuck behind, or one
 * explorer reporting a wrong height, is outvoted, and with two answers the
 * higher one wins so a stuck node still shows. Null when none answered.
 */
function consensusTip(heights: number[]): number | null {
  if (!heights.length) return null;
  const sorted = [...heights].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function secondsSince(timestamp: number): number {
  return Math.max(0, Math.floor(Date.now() / 1000) - timestamp);
}

/**
 * Countdown to the next Bitcoin halving, which cuts the subsidy part of
 * hashprice in half in one block. Days use the average block time over the
 * last retarget period, so the reminder alarms fire close to the real date.
 */
function halvingMetrics({ height, time, periodStartTime }: BitcoinTip): MetricDatum[] {
  const next = (Math.floor(height / HALVING_INTERVAL) + 1) * HALVING_INTERVAL;
  const blocks = next - height;
  const blockSeconds = (time - periodStartTime) / DIFFICULTY_PERIOD;
  return [
    metric("BtcBlocksUntilHalving", blocks, "Count"),
    metric("BtcDaysUntilHalving", (blocks * blockSeconds) / 86_400),
  ];
}

/**
 * Book liquidity and market-maker funds. A book with an empty side is what
 * traders see when the market maker stops quoting one way (position cap,
 * utilization gate, halt, or a dead process), so it is measured on-chain
 * rather than trusted from the market maker's own logs.
 */
function marketMakerMetrics(
  maker: MarketMakerState,
  decimals: number,
): { points: MetricDatum[]; summary: string } {
  const usdc = (raw: bigint) => toUnits(raw, decimals);
  const points: MetricDatum[] = [];
  let minSide = Number.POSITIVE_INFINITY;
  let futuresMaxNotional = 0;
  let perpsNotional = 0;
  let maxDrift: number | null = null;

  for (const book of maker.markets) {
    const market = dim("Market", book.market);
    const absNet = book.mmNet < 0n ? -book.mmNet : book.mmNet;
    const notional = usdc((absNet * book.markPrice) / book.quantityScale);
    minSide = Math.min(minSide, book.bids.length, book.asks.length);
    if (book.market === marketName("perps")) perpsNotional = notional;
    else futuresMaxNotional = Math.max(futuresMaxNotional, notional);

    points.push(
      metric("BookBidLevels", book.bids.length, "Count", market),
      metric("BookAskLevels", book.asks.length, "Count", market),
      metric("MmPositionNotional", notional, "None", market),
    );
    const [bid, ask] = [book.bids[0], book.asks[0]];
    if (bid !== undefined && ask !== undefined) {
      const mid = Number(bid + ask) / 2;
      // Quotes left resting while the market maker is not requoting keep the
      // book two-sided but walk away from the mark as the oracle moves.
      const mark = Number(book.markPrice);
      const drift = (Math.abs(mid - mark) / mark) * 10_000;
      maxDrift = Math.max(maxDrift ?? 0, drift);
      points.push(
        metric("BookSpreadBps", (Number(ask - bid) / mid) * 10_000, "None", market),
        metric("BookMidDriftBps", drift, "None", market),
      );
    }
  }

  const utilization = utilizationPct(maker.portfolioIM, maker.vaultBalance);
  points.push(
    metric("BookMinSideLevels", minSide, "Count"),
    metric("MmPerpsPositionNotional", perpsNotional),
    metric("MmFuturesMaxPositionNotional", futuresMaxNotional),
    metric("MmVaultBalance", usdc(maker.vaultBalance)),
    metric("MmPortfolioIM", usdc(maker.portfolioIM)),
    metric("MmUtilizationPct", utilization),
    metric("MmEthBalance", toUnits(maker.ethBalance, 18)),
  );
  if (maxDrift !== null) points.push(metric("BookMaxMidDriftBps", maxDrift));

  const summary = `book_min_side=${minSide} mm_util=${utilization.toFixed(1)}% mm_eth=${toUnits(maker.ethBalance, 18)}`;
  return { points, summary };
}

/**
 * The market maker's self-reported state. A market can sit quarantined behind
 * its circuit breaker, or the whole process can be gas-throttled or paused on
 * stale inputs, while its old orders keep the book looking healthy.
 */
function healthMetrics(
  health: MarketMakerHealth,
  now = Date.now(),
): { points: MetricDatum[]; summary: string } {
  const tickAge = health.lastTickAt
    ? Math.max(0, Math.floor((now - health.lastTickAt) / 1000))
    : health.uptimeSeconds;
  const quarantined = health.markets.filter(
    (market) => market.breaker === "quarantined",
  ).length;
  const minOwnOrders = Math.min(
    ...health.markets.map((market) => market.ownOrders),
    // No markets at all quotes nothing.
    ...(health.markets.length ? [] : [0]),
  );

  const points: MetricDatum[] = [
    metric("MmRunning", health.status === "running" ? 1 : 0, "Count"),
    metric("MmTickAgeSeconds", tickAge, "Seconds"),
    metric("MmThrottled", health.throttled ? 1 : 0, "Count"),
    metric("MmQuarantinedMarkets", quarantined, "Count"),
    metric("MmMarketCount", health.markets.length, "Count"),
    metric("MmMinOwnOrders", minOwnOrders, "Count"),
  ];
  if (health.pauseNew !== undefined) {
    points.push(metric("MmPausedNew", health.pauseNew ? 1 : 0, "Count"));
  }
  for (const market of health.markets) {
    points.push(
      metric("MmOwnOrders", market.ownOrders, "Count", dim("Market", market.market)),
    );
  }

  const summary = `mm_status=${health.status} quarantined=${quarantined} min_own_orders=${minOwnOrders} throttled=${health.throttled}`;
  return { points, summary };
}
