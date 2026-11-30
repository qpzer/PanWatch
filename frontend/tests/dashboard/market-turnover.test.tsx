import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dashboardApi, type DashboardTurnoverResponse } from '@panwatch/api'
import MarketTurnover from '@/components/MarketTurnover'

vi.mock('@panwatch/api', () => ({
  dashboardApi: { turnover: vi.fn() },
}))

const previousCurve = Array.from({ length: 9 }, (_, index) => ({
  minute: index * 30,
  time: `${String(9 + Math.floor((index * 30) / 60)).padStart(2, '0')}:${String((index * 30) % 60).padStart(2, '0')}`,
  amount_yuan: (index + 1) * 1e10,
}))

const currentCurve = Array.from({ length: 4 }, (_, index) => ({
  minute: index * 30,
  time: `${String(9 + Math.floor((index * 30) / 60)).padStart(2, '0')}:${String((index * 30) % 60).padStart(2, '0')}`,
  amount_yuan: (index + 1) * 3e10,
}))

function snapshot(overrides: Partial<DashboardTurnoverResponse> = {}): DashboardTurnoverResponse {
  return {
    available: true,
    degraded: false,
    stale: false,
    status: 'after_hours',
    is_trading: false,
    source: 'eastmoney',
    current_date: '2026-11-30',
    previous_date: '2026-11-27',
    current_total_yuan: 123_456_000_000,
    previous_total_yuan: 90_050_000_000,
    estimated_total_yuan: 200_070_000_000,
    comparison_change_pct: 2.34,
    elapsed_minutes: 90,
    data_time: '2026-11-30T10:30:00+08:00',
    fetched_at: '2026-11-30T10:31:00+08:00',
    current_curve: currentCurve,
    previous_curve: previousCurve,
    error: null,
    ...overrides,
  }
}

const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 640,
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth)
  else delete (HTMLElement.prototype as unknown as { clientWidth?: number }).clientWidth
})

describe('market turnover dashboard module', () => {
  it('renders the three turnover cards, status, and cumulative curve', async () => {
    vi.mocked(dashboardApi.turnover).mockResolvedValue(snapshot())

    render(<MarketTurnover />)

    expect(await screen.findByRole('heading', { name: '沪深两市成交额' })).toBeTruthy()
    expect(screen.getByText('上一交易日总成交额')).toBeTruthy()
    expect(screen.getByText('当日实时总成交额')).toBeTruthy()
    expect(screen.getByText('当日预估总成交额')).toBeTruthy()
    expect(screen.getByText('900.5')).toBeTruthy()
    expect(screen.getByText('1,234.56')).toBeTruthy()
    expect(screen.getByText('2,000.7')).toBeTruthy()
    expect(screen.getByText('+2.34%')).toBeTruthy()
    expect(screen.getByText('对数模型 · 已交易 1.5 小时')).toBeTruthy()
    expect(screen.getByText('已收盘')).toBeTruthy()
    expect(screen.getByRole('img', { name: '沪深两市累计成交额对比曲线' })).toBeTruthy()
    expect(screen.getByText('单位：亿元 · 交易分钟 0–240')).toBeTruthy()
    expect(screen.getByText('2026-11-30')).toBeTruthy()
    expect(screen.getByText('09:30')).toBeTruthy()
    expect(screen.getByText('15:00')).toBeTruthy()
  })

  it('labels the estimate as the full-day actual value after close', async () => {
    vi.mocked(dashboardApi.turnover).mockResolvedValue(snapshot({ elapsed_minutes: 240 }))
    render(<MarketTurnover />)
    expect(await screen.findByText('已收盘 · 全天实际')).toBeTruthy()
    expect(screen.queryByText(/对数模型/)).toBeNull()
  })

  it('shows the empty state and reloads when retry succeeds', async () => {
    vi.mocked(dashboardApi.turnover)
      .mockResolvedValueOnce(snapshot({
        available: false,
        degraded: true,
        status: 'unknown',
        previous_date: null,
        current_total_yuan: null,
        previous_total_yuan: null,
        estimated_total_yuan: null,
        comparison_change_pct: null,
        elapsed_minutes: 0,
        current_curve: [],
        previous_curve: [],
        error: 'upstream_unavailable',
      }))
      .mockResolvedValueOnce(snapshot())

    render(<MarketTurnover />)

    expect(await screen.findByText('暂无成交额数据')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('1,234.56')).toBeTruthy()
  })

  it('keeps the last data on refresh errors and marks stale or degraded data', async () => {
    vi.mocked(dashboardApi.turnover).mockResolvedValueOnce(snapshot())

    render(<MarketTurnover />)
    expect(await screen.findByText('1,234.56')).toBeTruthy()

    vi.mocked(dashboardApi.turnover).mockRejectedValueOnce(new Error('offline'))
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(await screen.findByText('刷新失败，正在显示上次数据')).toBeTruthy()
    expect(screen.getByText('1,234.56')).toBeTruthy()

    vi.mocked(dashboardApi.turnover).mockResolvedValueOnce(snapshot({
      stale: true,
      degraded: true,
      current_total_yuan: 130_000_000_000,
    }))
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(await screen.findByText('数据可能已过期')).toBeTruthy()
    expect(screen.getByText('数据不完整，部分来源暂不可用')).toBeTruthy()
    expect(screen.getByText('1,300')).toBeTruthy()
  })

  it('refreshes every 60 seconds while the market is trading', async () => {
    vi.useFakeTimers()
    vi.mocked(dashboardApi.turnover).mockResolvedValue(snapshot({ is_trading: true, status: 'trading' }))

    render(<MarketTurnover />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const initialCalls = vi.mocked(dashboardApi.turnover).mock.calls.length
    expect(initialCalls).toBeGreaterThan(0)

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(vi.mocked(dashboardApi.turnover).mock.calls.length).toBeGreaterThan(initialCalls)
  })

  it('does not poll when the market is closed', async () => {
    vi.useFakeTimers()
    vi.mocked(dashboardApi.turnover).mockResolvedValue(snapshot({ is_trading: false }))

    render(<MarketTurnover />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const calls = vi.mocked(dashboardApi.turnover).mock.calls.length

    await act(async () => { await vi.advanceTimersByTimeAsync(180_000) })
    expect(vi.mocked(dashboardApi.turnover).mock.calls.length).toBe(calls)
  })
})
