// ============================================================================
// APIP Trading Intelligence & Performance Platform
// KPI Calculation Script
// ============================================================================

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

function maxDrawdown(trades: { result_r: number }[]): { value: number; sequence_length: number } {
  if (trades.length === 0) return { value: 0, sequence_length: 0 }

  let equity = 0
  let peak = 0
  let maxDD = 0
  let maxSeq = 0
  let currentSeq = 0

  for (const t of trades) {
    equity += t.result_r
    if (equity > peak) {
      peak = equity
      currentSeq = 0
    } else {
      const dd = equity - peak
      if (dd < maxDD) maxDD = dd
      if (t.result_r < 0) {
        currentSeq++
        if (currentSeq > maxSeq) maxSeq = currentSeq
      } else {
        currentSeq = 0
      }
    }
  }

  return { value: maxDD, sequence_length: maxSeq }
}

function generateMonths(n: number): { start: string; end: string }[] {
  const months = []
  const now = new Date()
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    const start = d.toISOString().slice(0, 10)
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10)
    months.push({ start, end })
  }
  return months
}

async function main() {
  const SUPABASE_URL = process.env.SUPABASE_URL
  const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Missing required env vars'); process.exit(1)
  }

  const isDryRun = process.argv.includes('--dry-run')
  const monthsArg = process.argv.find(a => a.startsWith('--months='))?.split('=')[1]
  const numMonths = Number(monthsArg ?? 12)

  const db: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false }
  })

  console.log(`Mode: ${isDryRun ? 'DRY RUN' : 'LIVE'}`)
  console.log(`Computing KPIs for last ${numMonths} months\n`)

  const months = generateMonths(numMonths)
  const generatedAt = new Date().toISOString()

  const { data: analysts } = await db
    .from('analysts').select('analyst_id, display_name, active')
  if (!analysts?.length) { console.error('No active analysts'); process.exit(1) }

  const { data: teamRow } = await db.from('teams').select('team_id').eq('active', true).single()
  const teamId = teamRow?.team_id ?? null

  const windowStart = months[months.length - 1]!.start

  // Load API publications for trigger rate denominator
  // Only ACUITY_PERFORMANCE_API has both triggered and untriggered setups
  const allPubRows: any[] = []
  let pubPage = 0, pubHasMore = true
  while (pubHasMore) {
    const { data: pubBatch } = await db
      .from('analyst_publications')
      .select('analyst_id, published_at, reconciliation_status')
      .eq('source_system', 'ACUITY_PERFORMANCE_API')
      .gte('published_at', windowStart)
      .order('published_at', { ascending: true })
      .range(pubPage * 1000, pubPage * 1000 + 999)
    if (!pubBatch?.length) { pubHasMore = false } else {
      allPubRows.push(...pubBatch)
      pubHasMore = pubBatch.length === 1000
      pubPage++
    }
  }

  // Group publications by analyst_id + month
  const pubsByAnalystMonth = new Map<string, { total: number; triggered: number }>()
  for (const p of allPubRows) {
    const month = p.published_at.slice(0, 7)
    const key = `${p.analyst_id}::${month}`
    const existing = pubsByAnalystMonth.get(key) ?? { total: 0, triggered: 0 }
    const isTriggered = p.reconciliation_status === 'WEBHOOK_TRUE'
    pubsByAnalystMonth.set(key, {
      total: existing.total + 1,
      triggered: existing.triggered + (isTriggered ? 1 : 0),
    })
  }
  console.log(`  Publications loaded: ${allPubRows.length}`)

  // Load post-trade reviews for alignment rate. Bucketing below filters by the joined
  // trade's published_at (not this query's own created_at), so this can't be scoped by a
  // created_at filter without risking dropping a review for an in-window trade that was
  // reviewed late -- paginate the full table instead, past 1000 (PostgREST's default page
  // size), the same way the publications query above already is.
  const reviewRows: any[] = []
  let reviewPage = 0, reviewHasMore = true
  while (reviewHasMore) {
    const { data: reviewBatch } = await db
      .from('post_trade_reviews')
      .select(`
        trade_id, alignment_score, direction_alignment, entry_alignment, created_at,
        trade:trade_id ( analyst_id, published_at )
      `)
      .order('trade_id', { ascending: true })
      .range(reviewPage * 1000, reviewPage * 1000 + 999)
    if (!reviewBatch?.length) { reviewHasMore = false } else {
      reviewRows.push(...reviewBatch)
      reviewHasMore = reviewBatch.length === 1000
      reviewPage++
    }
  }

  const reviewsByAnalystId = new Map<string, any[]>()
  for (const r of reviewRows) {
    const analystId = (r.trade as any)?.analyst_id
    if (!analystId) continue
    if (!reviewsByAnalystId.has(analystId)) reviewsByAnalystId.set(analystId, [])
    reviewsByAnalystId.get(analystId)!.push(r)
  }
  console.log(`  Post-trade reviews loaded: ${reviewRows.length}`)

  // Load all trades
  const PAGE_SIZE = 1000
  const allTrades: any[] = []
  let page = 0, hasMore = true

  process.stdout.write('Loading trades')
  while (hasMore) {
    const { data, error } = await db.from('actual_trades')
      .select('analyst_id, market_id, direction, result_r, triggered, published_at, source_system')
      .gte('published_at', windowStart)
      .order('published_at', { ascending: true })
      .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1)

    if (error) { console.error(`\nPagination error: ${error.message}`); break }
    if (!data?.length) { hasMore = false } else {
      allTrades.push(...data)
      hasMore = data.length === PAGE_SIZE
      page++
      process.stdout.write('.')
    }
  }
  console.log(`\nLoaded ${allTrades.length} trades\n`)

  // Dedup: MANUAL_BACKFILL is the authoritative, complete history for every date before
  // the live feed took over -- any ACUITY_PERFORMANCE_API row before LIVE_API_START is
  // either a duplicate of a backfill trade or an incomplete/incorrect webhook capture, so
  // it's dropped outright rather than merged (confirmed: Ian Coleman's July 2026 summed
  // both sources to +15.95R against backfill's real +7.84R for that month). From
  // LIVE_API_START onwards the live feed is primary: a triggered API row wins, and
  // MANUAL_BACKFILL is kept only to fill days the API has no triggered trade for that
  // day -- same per-day source-preference rule as TeamPerformanceGrid.tsx's
  // preferApiPerDay(), just scoped to the live-feed era instead of applied everywhere.
  const LIVE_API_START = '2026-08-01'
  const dedupedTrades: any[] = []
  const apiKeySet = new Set(
    allTrades
      .filter(t => t.source_system === 'ACUITY_PERFORMANCE_API' && t.triggered && t.result_r !== null && t.published_at.slice(0, 10) >= LIVE_API_START)
      .map(t => `${t.analyst_id}::${t.published_at.slice(0, 10)}`)
  )
  for (const t of allTrades) {
    const tradeDate = t.published_at.slice(0, 10)
    if (tradeDate < LIVE_API_START) {
      // Before the live feed: MANUAL_BACKFILL is authoritative, skip any API trades
      if (t.source_system === 'ACUITY_PERFORMANCE_API') continue
    } else {
      // From the live feed onwards: prefer API, skip MANUAL_BACKFILL only if a triggered
      // API trade exists for the same analyst+date
      if (t.source_system === 'MANUAL_BACKFILL') {
        const key = `${t.analyst_id}::${tradeDate}`
        if (apiKeySet.has(key)) continue
      }
    }
    dedupedTrades.push(t)
  }
  console.log(`Deduped ${allTrades.length - dedupedTrades.length} trades (MANUAL_BACKFILL authoritative before ${LIVE_API_START}, API-shadowed backfill dropped from ${LIVE_API_START} onward)\n`)

  const kpiRows: any[] = []

  for (const analyst of analysts) {
    const analystTrades = dedupedTrades.filter(t => t.analyst_id === analyst.analyst_id)
    const monthlyRows: any[] = []

    for (const { start, end } of months) {
      const monthTrades = analystTrades.filter(t =>
        t.published_at.slice(0, 10) >= start && t.published_at.slice(0, 10) <= end
      )
      if (monthTrades.length === 0) continue

      // Return (R) -- sum of closed triggered trades only
      const allTriggered = monthTrades.filter(t => t.triggered)
      const triggered = allTriggered.filter(t => t.result_r !== null)
      const returnR = triggered.reduce((s, t) => s + Number(t.result_r), 0)

      // Win rate
      const wins = triggered.filter(t => Number(t.result_r) > 0)
      const winRate = triggered.length > 0 ? wins.length / triggered.length : null

      // Trigger rate -- API publications as denominator, only when untriggered pubs exist
      const monthKey = `${analyst.analyst_id}::${start.slice(0, 7)}`
      const pubStats = pubsByAnalystMonth.get(monthKey)
      const hasUntriggered = pubStats && (pubStats.total - pubStats.triggered) > 0
      const triggerRate = hasUntriggered && pubStats!.total >= 5
        ? pubStats!.triggered / pubStats!.total
        : null
      const totalSetups = pubStats?.total ?? 0
      const apiTriggered = pubStats?.triggered ?? 0

      // Max drawdown
      const sortedTriggered = [...triggered].sort((a, b) =>
        a.published_at.localeCompare(b.published_at)
      )
      const dd = maxDrawdown(sortedTriggered.map(t => ({ result_r: Number(t.result_r) })))

      monthlyRows.push({
        start, end, returnR, winRate, triggerRate,
        drawdown: dd.value, tradeCount: monthTrades.length,
        triggeredCount: triggered.length
      })

      const baseKpi = {
        period_start: start,
        period_end: end,
        team_id: teamId,
        analyst_id: analyst.analyst_id,
        kpi_visibility: 'ANALYST_OWN',
        includes_historical_backfill: true,
        requires_recommendation_version: false,
        data_freshness: 'MONTHLY',
        generated_at: generatedAt,
      }

      kpiRows.push(
        {
          ...baseKpi,
          kpi_name: 'total_return_r',
          kpi_value: { value: returnR, unit: 'R', trade_count: triggered.length }
        },
        {
          ...baseKpi,
          kpi_name: 'max_drawdown',
          kpi_value: { value: dd.value, unit: 'R', sequence_length: dd.sequence_length }
        },
      )

      if (winRate !== null) {
        kpiRows.push({
          ...baseKpi,
          kpi_name: 'win_rate',
          kpi_value: { value: winRate, unit: 'rate', wins: wins.length, triggered: triggered.length }
        })
      }

      if (triggerRate !== null) {
        kpiRows.push({
          ...baseKpi,
          kpi_name: 'triggered_rate',
          kpi_value: {
            value: triggerRate,
            unit: 'rate',
            triggered: apiTriggered,
            total_setups: totalSetups,
          }
        })
      }

      // Alignment rate
      const analystReviews = reviewsByAnalystId.get(analyst.analyst_id) ?? []
      const monthReviews = analystReviews.filter(r => {
        const pubDate = (r.trade as any)?.published_at?.slice(0, 10)
        return pubDate >= start && pubDate <= end
      })

      if (monthReviews.length > 0) {
        // 0-4 scale (direction + entry + stop + target, 1 point each) -- was still reading
        // the original 0-2 scale (direction + entry only) from before migration 047 widened
        // alignment_score's range, so every review here was landing in "not aligned" (score
        // 0-2 all fell into the old fullyAligned===2/partiallyAligned===1 checks matching
        // nothing above 2, or worse, a genuine 2 being miscounted as "fully aligned" under
        // the old scale when it's actually only half-aligned on the new one).
        const fullyAligned = monthReviews.filter(r => r.alignment_score === 4).length
        const partiallyAligned = monthReviews.filter(r => r.alignment_score >= 2 && r.alignment_score < 4).length
        const notAligned = monthReviews.filter(r => r.alignment_score <= 1).length
        const alignmentRate = (fullyAligned + partiallyAligned * 0.5) / monthReviews.length
        kpiRows.push({
          ...baseKpi,
          kpi_name: 'alignment_rate',
          kpi_value: {
            value: alignmentRate,
            unit: 'rate',
            fully_aligned: fullyAligned,
            partially_aligned: partiallyAligned,
            not_aligned: notAligned,
            reviewed: monthReviews.length,
          },
          requires_recommendation_version: true,
        })
      }
    }

    const latestMonth = monthlyRows[0]
    if (latestMonth) {
      console.log(
        `  ${analyst.display_name}: ${monthlyRows.length} months | ` +
        `Latest: R=${latestMonth.returnR.toFixed(2)}, ` +
        `Win=${latestMonth.winRate !== null ? (latestMonth.winRate * 100).toFixed(0) + '%' : '—'}, ` +
        `Trigger=${latestMonth.triggerRate !== null ? (latestMonth.triggerRate * 100).toFixed(0) + '%' : '—'} ` +
        `(${latestMonth.triggeredCount}/${latestMonth.tradeCount}), ` +
        `DD=${latestMonth.drawdown.toFixed(2)}R`
      )
    }
  }

  console.log(`Total KPI rows: ${kpiRows.length}`)

  if (isDryRun) {
    console.log('\nDRY RUN -- nothing written.')
    return
  }

  console.log(`Replacing existing KPIs from ${windowStart} onward...`)
  const analystIds = analysts.map(a => a.analyst_id)
  const { error: delError } = await db
    .from('executive_kpis')
    .delete()
    .in('analyst_id', analystIds)
    .in('kpi_name', ['total_return_r', 'return_r', 'win_rate', 'triggered_rate', 'trigger_rate', 'max_drawdown', 'alignment_rate'])
    .gte('period_start', windowStart)

  if (delError) { console.error('Delete error:', delError.message); process.exit(1) }

  // Also delete stale NULL analyst_id rows for the same window (e.g. old team-level
  // aggregate rows this script no longer writes but that were never cleaned up) --
  // .in('analyst_id', analystIds) above skips them entirely, since NULL never matches
  // an IN list, so they accumulate and corrupt team-total queries that don't expect them.
  // Excludes kpi_visibility='INTERNAL_ONLY' deliberately: that was calculateShadowKpis.ts's
  // namespace (analyst_id IS NULL is how it marked a shadow-system row). That script was
  // removed (dead code -- its output was never read by anything, see
  // fix/shadow-monitor-diagnosis), but any historical INTERNAL_ONLY rows it already wrote
  // may still exist in the table; this exclusion just avoids this script reaching into
  // that now-orphaned namespace and deleting rows it was never responsible for.
  const { error: delNullError } = await db
    .from('executive_kpis')
    .delete()
    .is('analyst_id', null)
    .neq('kpi_visibility', 'INTERNAL_ONLY')
    .gte('period_start', windowStart)

  if (delNullError) { console.error('Delete null-analyst error:', delNullError.message); process.exit(1) }

  const BATCH = 500
  let inserted = 0
  for (let i = 0; i < kpiRows.length; i += BATCH) {
    const { error } = await db.from('executive_kpis').insert(kpiRows.slice(i, i + BATCH))
    if (error) { console.error(`Insert error: ${error.message}`); process.exit(1) }
    inserted += Math.min(BATCH, kpiRows.length - i)
    process.stdout.write(`\rInserted ${inserted}/${kpiRows.length}`)
  }

  console.log(`\nDone. ${inserted} KPI rows written.`)
}

const thisFilePath = fileURLToPath(import.meta.url)
const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(thisFilePath)
if (invokedDirectly) {
  main().catch(err => { console.error('Fatal:', err); process.exit(1) })
}
