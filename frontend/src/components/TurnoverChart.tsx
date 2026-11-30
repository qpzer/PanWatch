import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { DashboardTurnoverCurvePoint } from '@panwatch/api'
import { formatNumber } from '@/i18n/format'

interface TurnoverChartProps {
  current: DashboardTurnoverCurvePoint[]
  previous: DashboardTurnoverCurvePoint[]
  height?: number
  className?: string
}

const TRADING_MINUTES = 240
const GRID_FRACS = [0, 0.5, 1]
const X_TICKS = [
  { minute: 0, label: '09:30' },
  { minute: 60, label: '10:30' },
  { minute: 120, label: '11:30' },
  { minute: 180, label: '14:00' },
  { minute: 240, label: '15:00' },
]

function normalize(points: DashboardTurnoverCurvePoint[]): DashboardTurnoverCurvePoint[] {
  return (points || [])
    .filter((point) =>
      Number.isFinite(point.minute)
      && Number.isFinite(point.amount_yuan)
      && point.minute >= 0
      && point.minute <= TRADING_MINUTES
      && point.amount_yuan >= 0,
    )
    .sort((a, b) => a.minute - b.minute)
}

function axisAmount(value: number): string {
  return formatNumber(value / 1e8, { maximumFractionDigits: value >= 1e10 ? 0 : 1 })
}

function TurnoverChartSvg({
  current,
  previous,
  width,
  height,
  ariaLabel,
}: {
  current: DashboardTurnoverCurvePoint[]
  previous: DashboardTurnoverCurvePoint[]
  width: number
  height: number
  ariaLabel: string
}) {
  const gradientId = `turnover-area-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const padLeft = 42
  const padRight = 10
  const padTop = 10
  const padBottom = 20
  const innerW = Math.max(10, width - padLeft - padRight)
  const innerH = Math.max(10, height - padTop - padBottom)
  const maxAmount = Math.max(
    0,
    ...current.map((point) => point.amount_yuan),
    ...previous.map((point) => point.amount_yuan),
  )
  const max = maxAmount > 0 ? maxAmount * 1.05 : 1
  const baseline = padTop + innerH
  const xAt = (minute: number) => padLeft + (innerW * minute) / TRADING_MINUTES
  const yAt = (amount: number) => baseline - (innerH * amount) / max
  const linePoints = (points: DashboardTurnoverCurvePoint[]) =>
    points.map((point) => `${xAt(point.minute).toFixed(1)},${yAt(point.amount_yuan).toFixed(1)}`).join(' ')

  const currentLine = linePoints(current)
  const previousLine = linePoints(previous)
  const currentStart = current[0]
  const currentEnd = current[current.length - 1]
  const currentArea = current.length >= 2
    ? `${xAt(currentStart.minute).toFixed(1)},${baseline.toFixed(1)} ${currentLine} ${xAt(currentEnd.minute).toFixed(1)},${baseline.toFixed(1)}`
    : ''

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel}>
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="hsl(var(--primary))" stopOpacity={0.2} />
          <stop offset="100%" stopColor="hsl(var(--primary))" stopOpacity={0} />
        </linearGradient>
      </defs>

      {GRID_FRACS.map((frac) => {
        const y = baseline - innerH * frac
        return (
          <g key={frac}>
            <line
              x1={padLeft}
              x2={padLeft + innerW}
              y1={y}
              y2={y}
              stroke="hsl(var(--border))"
              strokeWidth={1}
              strokeDasharray={frac === 0 ? undefined : '4 4'}
            />
            <text
              x={padLeft - 6}
              y={y}
              textAnchor="end"
              dominantBaseline="middle"
              fontSize={9}
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              fill="hsl(var(--muted-foreground))"
            >
              {axisAmount(max * frac)}
            </text>
          </g>
        )
      })}

      {X_TICKS.map(({ minute, label }) => {
        const x = xAt(minute)
        return (
          <g key={minute}>
            <line
              x1={x}
              x2={x}
              y1={baseline}
              y2={baseline + 3}
              stroke="hsl(var(--border))"
              strokeWidth={1}
            />
            <text
              x={x}
              y={baseline + 13}
              textAnchor={minute === 0 ? 'start' : minute === TRADING_MINUTES ? 'end' : 'middle'}
              fontSize={9}
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              fill="hsl(var(--muted-foreground))"
            >
              {label}
            </text>
          </g>
        )
      })}

      {previous.length >= 2 && (
        <polyline
          points={previousLine}
          fill="none"
          stroke="hsl(var(--muted-foreground))"
          strokeWidth={1.5}
          strokeDasharray="5 4"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}

      {currentArea && <polygon points={currentArea} fill={`url(#${gradientId})`} stroke="none" />}
      {current.length >= 2 && (
        <polyline
          points={currentLine}
          fill="none"
          stroke="hsl(var(--primary))"
          strokeWidth={2}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}
      {current.length >= 1 && (
        <>
          <circle cx={xAt(currentEnd.minute)} cy={yAt(currentEnd.amount_yuan)} r={4} fill="hsl(var(--card))" />
          <circle cx={xAt(currentEnd.minute)} cy={yAt(currentEnd.amount_yuan)} r={2.5} fill="hsl(var(--primary))" />
        </>
      )}
    </svg>
  )
}

export default function TurnoverChart({
  current,
  previous,
  height = 170,
  className,
}: TurnoverChartProps) {
  const { t } = useTranslation('configuration')
  const containerRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const currentPoints = normalize(current)
  const previousPoints = normalize(previous)

  useLayoutEffect(() => {
    const element = containerRef.current
    if (!element) return
    const update = () => setWidth(element.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  if (currentPoints.length === 0 && previousPoints.length === 0) return null

  return (
    <div className={className}>
      <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-[2px] w-3.5 rounded-full bg-primary" />
          {t('dashboardRuntime.marketTurnover.currentCurve')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-0 w-3.5 border-t-[1.5px] border-dashed border-muted-foreground/70" />
          {t('dashboardRuntime.marketTurnover.previousCurve')}
        </span>
        <span className="ml-auto">{t('dashboardRuntime.marketTurnover.axis')}</span>
      </div>
      <div ref={containerRef} style={{ width: '100%', height }}>
        {width > 0 && (
          <TurnoverChartSvg
            current={currentPoints}
            previous={previousPoints}
            width={width}
            height={height}
            ariaLabel={t('dashboardRuntime.marketTurnover.chart')}
          />
        )}
      </div>
    </div>
  )
}
