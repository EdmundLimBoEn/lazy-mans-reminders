import { afterEach, expect, it, vi } from 'vitest'
import { connectionRefresh } from './connectionRefresh'

afterEach(() => vi.unstubAllGlobals())

it('reads fresh data on cache restoration without duplicating the initial page load', async () => {
  const browser = new EventTarget()
  vi.stubGlobal('window', browser)
  const show = (persisted: boolean) =>
    browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }))
  let saved = 'Original'
  const snapshots: string[] = []
  const recovery = connectionRefresh(async () => { snapshots.push(saved) }, vi.fn())
  show(false)
  await Promise.resolve()
  expect(snapshots).toEqual(['Original'])

  saved = 'Edited elsewhere'
  show(true)
  await Promise.resolve()
  expect(snapshots).toEqual(['Original', 'Edited elsewhere'])
  recovery.dispose()
  show(true)
  await Promise.resolve()
  expect(snapshots).toHaveLength(2)
})

it('coalesces overlapping recovery signals into one follow-up read', async () => {
  const browser = new EventTarget()
  vi.stubGlobal('window', browser)
  let finish!: () => void
  const load = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    .mockResolvedValue(undefined)
  const recovery = connectionRefresh(load, vi.fn())
  for (let i = 0; i < 20; i++) {
    browser.dispatchEvent(new Event('online'))
    recovery.onStatus('SUBSCRIBED')
  }
  expect(load).toHaveBeenCalledTimes(1)
  finish()
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
  recovery.dispose()
})

it('retains pending recovery after a rejected read and cancels queued work on disposal', async () => {
  vi.stubGlobal('window', new EventTarget())
  let reject!: (error: Error) => void
  let finish!: () => void
  const error = new Error('Offline')
  const onError = vi.fn()
  const load = vi.fn().mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
    .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const recovery = connectionRefresh(load, onError)
  recovery.onStatus('SUBSCRIBED')
  reject(error)
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
  expect(onError).toHaveBeenCalledWith(error)
  recovery.refresh()
  recovery.dispose()
  finish()
  await Promise.resolve()
  expect(load).toHaveBeenCalledTimes(2)
})
