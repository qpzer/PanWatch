import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { RefreshCw, TrendingUp } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { dashboardApi, type DashboardTurnoverResponse } from '@panwatch/api'
import TurnoverChart from '@/components/TurnoverChart'
import { useQuoteRefresh } from '@/hooks/useQuoteRefresh'
import { formatNumber } from '@/i18n/format'
import { marketSignTextClass } from '@/lib/market-colors'

function formatClock(value: string | null | undefined): string {
  if (!value) return '--'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '--'
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
}

function pct(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '--'
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
}

function Amount({ value, unit }: { value: number | null; unit: string }) {
  if (value == null || !Number.isFinite(value)) {
    return <span className="font-mono">--</span>
  }
  const yi = value / 1e8
  return (
    <span className="font-mono">
      {formatNumber(yi, { maximumFractionDigits: 2 })}
      <span className="ml-1 text-[11px] font-normal text-muted-foreground">{unit}</span>
    </span>
  )
}

export default function MarketTurnover() {
  const { t } = useTranslation('configuration')
  const titleId = useId()
  const [snapshot, setSnapshot] = useState<DashboardTurnoverResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const loadId = useRef(0)

  const load = useCallback(async (signal?: AbortSignal) => {
    const id = ++loadId.current
    setLoading(true)
    try {
      const value = await dashboardApi.turnover(signal)
      if (signal?.aborted || id !== loadId.current) return
      setSnapshot(value)
      setFailed(false)
    } catch {
      if (signal?.aborted || id !== loadId.current) return
      setFailed(true)
    } finally {
      if (id === loadId.current && !signal?.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      controller.abort()
      loadId.current += 1
    }
  }, [load])

  useQuoteRefresh(snapshot?.is_trading === true, 60, async (_automatic, signal) => {
    await load(signal)
  })

  const statusLabel = snapshot
    ? t(`dashboardRuntime.marketTurnover.status.${snapshot.status}`)
    : t('dashboardRuntime.marketTurnover.loading')
  const unit = t('dashboardRuntime.marketTurnover.unit')
  const hours = snapshot ? (snapshot.elapsed_minutes / 60).toFixed(1) : '0.0'
  const hasCurve = Boolean(snapshot && (snapshot.current_curve.length > 0 || snapshot.previous_curve.length > 0))
  const retry = () => void load()

  return (
    <section aria-labelledby={titleId} className="card mb-3 p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
        <h2 id={titleId} className="text-sm font-semibold">{t('dashboardRuntime.marketTurnover.title')}</h2>
        <div className="ml-auto flex items-center gap-2 text-[11px] text-muted-foreground">
          {snapshot && <span>{snapshot.current_date}</span>}
          {snapshot && (
            <span className="inline-flex items-center gap-1.5">
              <span className={`h-1.5 w-1.5 rounded-full ${snapshot.is_trading ? 'bg-primary' : 'bg-muted-foreground/40'}`} />
              <span>{statusLabel}</span>
            </span>
          )}
          {snapshot && <span>{t('dashboardRuntime.marketTurnover.updatedAt', { time: formatClock(snapshot.fetched_at) })}</span>}
          <button
            type="button"
            onClick={retry}
            disabled={loading}
            aria-label={t('dashboardRuntime.marketTurnover.refresh')}
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {!snapshot ? (
        loading ? (
          <div className="py-6 text-center text-[12px] text-muted-foreground">{t('dashboardRuntime.marketTurnover.loading')}</div>
        ) : (
          <div className="flex flex-col items-center gap-2 py-6 text-[12px] text-muted-foreground">
            <span>{t('dashboardRuntime.marketTurnover.loadFailed')}</span>
            <button type="button" onClick={retry} className="rounded border border-border/60 px-2.5 py-1 text-[11px] text-primary hover:bg-accent/30">
              {t('dashboardRuntime.marketTurnover.retry')}
            </button>
          </div>
        )
      ) : (
        <>
          {(failed || snapshot.stale || snapshot.degraded) && (
            <div role="status" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-600 dark:text-amber-400">
              {failed && <span>{t('dashboardRuntime.marketTurnover.loadFailedKeep')}</span>}
              {snapshot.stale && <span>{t('dashboardRuntime.marketTurnover.stale')}</span>}
              {snapshot.degraded && <span>{t('dashboardRuntime.marketTurnover.degraded')}</span>}
              {failed && (
                <button type="button" onClick={retry} className="ml-auto rounded border border-amber-500/40 px-2 py-0.5 text-[10px] hover:bg-amber-500/10">
                  {t('dashboardRuntime.marketTurnover.retry')}
                </button>
              )}
            </div>
          )}

          {!snapshot.available ? (
            <div className="flex flex-col items-center gap-2 py-6 text-[12px] text-muted-foreground">
              <span>{t('dashboardRuntime.marketTurnover.noData')}</span>
              <button type="button" onClick={retry} className="rounded border border-border/60 px-2.5 py-1 text-[11px] text-primary hover:bg-accent/30">
                {t('dashboardRuntime.marketTurnover.retry')}
              </button>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                <div className="card-subtle p-3">
                  <div className="text-[11px] text-muted-foreground">{t('dashboardRuntime.marketTurnover.cards.previous')}</div>
                  <div className="mt-1 text-[20px] font-semibold leading-tight text-muted-foreground">
                    <Amount value={snapshot.previous_total_yuan} unit={unit} />
                  </div>
                  {snapshot.previous_date && (
                    <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                      {t('dashboardRuntime.marketTurnover.previousDate', { date: snapshot.previous_date })}
                    </div>
                  )}
                </div>

                <div className="card-subtle p-3 ring-1 ring-primary/20">
                  <div className="text-[11px] text-muted-foreground">{t('dashboardRuntime.marketTurnover.cards.current')}</div>
                  <div className="mt-1 text-[20px] font-semibold leading-tight text-primary">
                    <Amount value={snapshot.current_total_yuan} unit={unit} />
                  </div>
                  <div className="mt-0.5 flex items-center gap-1 text-[10.5px]">
                    <span className="text-muted-foreground">{t('dashboardRuntime.marketTurnover.comparison')}</span>
                    <span className={`font-mono ${marketSignTextClass(snapshot.comparison_change_pct)}`}>
                      {pct(snapshot.comparison_change_pct)}
                    </span>
                  </div>
                </div>

                <div className="card-subtle p-3">
                  <div className="text-[11px] text-muted-foreground">{t('dashboardRuntime.marketTurnover.cards.estimated')}</div>
                  <div className="mt-1 text-[20px] font-semibold leading-tight text-primary">
                    <Amount value={snapshot.estimated_total_yuan} unit={unit} />
                  </div>
                  <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                    {snapshot.elapsed_minutes >= 240
                      ? t('dashboardRuntime.marketTurnover.actualHint')
                      : t('dashboardRuntime.marketTurnover.estimatedHint', { hours })}
                  </div>
                </div>
              </div>

              <div className="mt-3">
                {hasCurve ? (
                  <TurnoverChart current={snapshot.current_curve} previous={snapshot.previous_curve} />
                ) : (
                  <div className="py-4 text-center text-[11px] text-muted-foreground">
                    {t('dashboardRuntime.marketTurnover.noCurve')}
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  )
}
