import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import type { Email } from '@/lib/types'

// Stable supabase reference so the hook's useMemo over `supabase` doesn't
// invalidate every render and re-create the service instances.
const stableClient = {} as unknown
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => stableClient,
}))

const saveVersionMock = vi.fn()
vi.mock('@/lib/services/email-version-storage.service', () => ({
  // Class wrapper survives vi.restoreAllMocks(); a vi.fn().mockImplementation
  // gets stripped between tests.
  EmailVersionStorageService: class {
    saveVersion = (...args: unknown[]) => saveVersionMock(...args)
  },
}))

const updateEmailDbMock = vi.fn()
const getEmailMock = vi.fn()
vi.mock('@/lib/services/campaign-storage.service', () => ({
  CampaignStorageService: class {
    updateEmail = (...args: unknown[]) => updateEmailDbMock(...args)
    getEmail = (...args: unknown[]) => getEmailMock(...args)
  },
}))

const trackMock = vi.fn()
vi.mock('@/lib/analytics', () => ({
  track: (...args: unknown[]) => trackMock(...args),
}))

import { useEmailAutosave } from '@/lib/hooks/use-email-autosave'
import { EMAIL_SAVE_DEBOUNCE_MS } from '@/lib/constants/app'
import { at } from './_helpers/at'

const makeEmail = (id: number, uuid: string | null = `uuid-${id}`): Email =>
  ({
    id,
    uuid,
    day: id,
    subject: `S${id}`,
    preview: `P${id}`,
    content: `C${id}`,
  }) as Email

describe('useEmailAutosave', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    saveVersionMock.mockReset().mockResolvedValue({})
    updateEmailDbMock.mockReset().mockResolvedValue(undefined)
    getEmailMock.mockReset().mockResolvedValue(null)
    trackMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('initializes clean', () => {
    const { result } = renderHook(() => useEmailAutosave([], null, vi.fn()))
    expect(result.current.isSaving).toBe(false)
    expect(result.current.lastSaved).toBeNull()
  })

  it('saves a snapshot version inside the same debounce as the DB write', async () => {
    // Audit-fix: saveVersion is no longer fired synchronously from saveEmail;
    // it's deferred into the same setTimeout(EMAIL_SAVE_DEBOUNCE_MS) as the
    // DB write, and persists the *previous* snapshot (so the version row
    // captures the state the user was in BEFORE this typing burst). For
    // the snapshot diff to fire we need the emails array to actually reflect
    // the new subject when the timer runs (the hook reads emailsRef inside
    // setTimeout). So drive a re-render with the updated email.
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]

    const { result, rerender } = renderHook(
      ({ list }: { list: Email[] }) => useEmailAutosave(list, 'camp', updateEmail),
      { initialProps: { list: emails } },
    )
    await act(async () => {
      await result.current.saveEmail(1, { subject: 'New' })
    })

    // Local update is sync; saveVersion + DB write are deferred.
    expect(updateEmail).toHaveBeenCalledWith(1, { subject: 'New' })
    expect(saveVersionMock).not.toHaveBeenCalled()

    // Simulate parent applying the update so emailsRef in the hook sees it.
    rerender({ list: [{ ...emails[0], subject: 'New' } as Email] })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    expect(saveVersionMock).toHaveBeenCalledWith('uuid-1', 1, {
      subject: 'S1',
      content: 'C1',
    })
  })

  it('skips versioning when skipVersioning=true', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' }, true)
    })
    expect(saveVersionMock).not.toHaveBeenCalled()
    expect(updateEmail).toHaveBeenCalledWith(1, { subject: 'X' })
  })

  it('does NOT call DB update when no campaign id', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, null, updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' })
    })
    await act(async () => {
      vi.advanceTimersByTime(EMAIL_SAVE_DEBOUNCE_MS + 100)
    })
    expect(updateEmailDbMock).not.toHaveBeenCalled()
  })

  it('debounces DB writes — multiple saves within window collapse to one', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result, rerender } = renderHook(
      ({ list }: { list: Email[] }) => useEmailAutosave(list, 'camp', updateEmail),
      { initialProps: { list: emails } },
    )

    // Three rapid saves — only the last should hit the DB after debounce
    await act(async () => {
      await result.current.saveEmail(1, { subject: 'A' })
    })
    rerender({ list: [{ ...emails[0], subject: 'A' } as Email] })
    await act(async () => {
      vi.advanceTimersByTime(200)
      await result.current.saveEmail(1, { subject: 'B' })
    })
    rerender({ list: [{ ...emails[0], subject: 'B' } as Email] })
    await act(async () => {
      vi.advanceTimersByTime(200)
      await result.current.saveEmail(1, { subject: 'C' })
    })
    rerender({ list: [{ ...emails[0], subject: 'C' } as Email] })

    // Before debounce elapses
    expect(updateEmailDbMock).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
    // The persisted payload reads from emailsRef (latest array) — subject should be 'C'
    expect(updateEmailDbMock).toHaveBeenCalledWith('camp', 1, {
      subject: 'C',
      content: 'C1',
      preview: 'P1',
    })
  })

  it('sets lastSaved after successful DB write', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    expect(result.current.lastSaved).toBeInstanceOf(Date)
  })

  it('continues update flow even if version save fails', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    saveVersionMock.mockRejectedValue(new Error('version err'))
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' })
    })
    expect(updateEmail).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it('skips versioning when email lacks a uuid', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const updateEmail = vi.fn()
    const emails = [makeEmail(1, null)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' })
    })
    expect(saveVersionMock).not.toHaveBeenCalled()
    expect(updateEmail).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it('fires email_edited once per email id, even across multiple saves to the same id', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1), makeEmail(2)]
    const { result, rerender } = renderHook(
      ({ list }: { list: Email[] }) => useEmailAutosave(list, 'camp', updateEmail),
      { initialProps: { list: emails } },
    )

    // First save on email 1 — should fire once.
    await act(async () => {
      await result.current.saveEmail(1, { subject: 'A' })
    })
    rerender({ list: [{ ...at(emails, 0), subject: 'A' }, at(emails, 1)] })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    // Second save on email 1 — must NOT fire again.
    await act(async () => {
      await result.current.saveEmail(1, { subject: 'B' })
    })
    rerender({ list: [{ ...at(emails, 0), subject: 'B' }, at(emails, 1)] })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    // Save on email 2 — distinct id, must fire its own event.
    await act(async () => {
      await result.current.saveEmail(2, { subject: 'C' })
    })
    rerender({
      list: [{ ...emails[0], subject: 'B' } as Email, { ...emails[1], subject: 'C' } as Email],
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    const fired = trackMock.mock.calls.filter((c) => c[0] === 'email_edited')
    expect(fired).toHaveLength(2)
    expect(fired.map((c) => c[1])).toEqual([{ day: 1 }, { day: 2 }])
  })

  it('does not fire email_edited when skipVersioning=true (e.g. version restore)', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'restored' }, true)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    const fired = trackMock.mock.calls.filter((c) => c[0] === 'email_edited')
    expect(fired).toHaveLength(0)
  })

  it('cleanup() clears pending debounced write', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' })
    })
    act(() => {
      result.current.cleanup()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 100)
    })
    expect(updateEmailDbMock).not.toHaveBeenCalled()
  })

  // Leaving the editor (History, All campaigns) inside the debounce window
  // used to drop the write, so the edit was gone after a reload.
  it('unmounting writes a pending edit right away instead of dropping it', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result, unmount } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' })
    })
    await act(async () => {
      unmount()
    })
    expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
    expect(updateEmailDbMock.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ subject: 'X' }))
  })

  // The preview flushes its own pending edit while the page unmounts; that
  // write must carry the new text even though the page will not re-render.
  it('a save made during unmount still writes the new text', async () => {
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result, unmount } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))
    const { saveEmail } = result.current

    await act(async () => {
      unmount()
      await saveEmail(1, { subject: 'Late' })
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 100)
    })
    expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
    expect(updateEmailDbMock.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ subject: 'Late' }),
    )
  })

  // "Saved" showed while the edit still waited out the debounce.
  it('reports isSaving while a write is waiting out the debounce', async () => {
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', vi.fn()))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' })
    })
    expect(updateEmailDbMock).not.toHaveBeenCalled()
    expect(result.current.isSaving).toBe(true)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })
    expect(result.current.isSaving).toBe(false)
  })

  // Closing the tab inside the debounce window lost the edit.
  it('writes a pending edit right away when the page is hidden', async () => {
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', vi.fn()))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'Closing' })
    })
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
    expect(updateEmailDbMock.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ subject: 'Closing' }),
    )
  })

  it('asks the browser to hold the page on unload while a write is pending', async () => {
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', vi.fn()))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'Closing' })
    })
    const event = new Event('beforeunload', { cancelable: true })
    await act(async () => {
      window.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
  })

  it('swallows DB errors and resets isSaving', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // An email with no row: nothing to retry, so the hook settles.
    updateEmailDbMock.mockRejectedValue(
      Object.assign(new Error('db err'), { name: 'EmailNotSavedError' }),
    )
    const updateEmail = vi.fn()
    const emails = [makeEmail(1)]
    const { result } = renderHook(() => useEmailAutosave(emails, 'camp', updateEmail))

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'X' })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })
    expect(result.current.isSaving).toBe(false)
    expect(result.current.lastSaved).toBeNull()
    errSpy.mockRestore()
  })
  // Bug: day ids are 1..N in every campaign, so after switching campaigns
  // the version history baseline was the previous campaign's text.
  it('seeds version snapshots per campaign, not from the previous campaign', async () => {
    const updateEmail = vi.fn()
    const emailA = makeEmail(1)
    const emailB = { ...makeEmail(1, 'uuid-b1'), subject: 'B subject', content: 'B body' }
    const { result, rerender } = renderHook(
      ({ list, campaignId }: { list: Email[]; campaignId: string }) =>
        useEmailAutosave(list, campaignId, updateEmail),
      { initialProps: { list: [emailA], campaignId: 'camp-a' } },
    )

    rerender({ list: [emailB], campaignId: 'camp-b' })
    await act(async () => {
      await result.current.saveEmail(1, { subject: 'B edited' })
    })
    rerender({ list: [{ ...emailB, subject: 'B edited' }], campaignId: 'camp-b' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    expect(saveVersionMock).toHaveBeenCalledTimes(1)
    expect(saveVersionMock).toHaveBeenCalledWith('uuid-b1', 1, {
      subject: 'B subject',
      content: 'B body',
    })
  })

  // Same id collision: a pending write for campaign A read the emails list
  // when its timer fired, by then campaign B's, and wrote B's text into A.
  it('switching campaign writes a pending edit with the old campaign text', async () => {
    const updateEmail = vi.fn()
    const emailB = { ...makeEmail(1, 'uuid-b1'), subject: 'B subject', content: 'B body' }
    const { result, rerender } = renderHook(
      ({ list, campaignId }: { list: Email[]; campaignId: string }) =>
        useEmailAutosave(list, campaignId, updateEmail),
      { initialProps: { list: [makeEmail(1)], campaignId: 'camp-a' } },
    )

    await act(async () => {
      await result.current.saveEmail(1, { subject: 'A edited' })
    })
    rerender({ list: [emailB], campaignId: 'camp-b' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
    })

    expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
    expect(updateEmailDbMock).toHaveBeenCalledWith('camp-a', 1, {
      subject: 'A edited',
      content: 'C1',
      preview: 'P1',
    })
  })

  describe('save errors', () => {
    const notSaved = () =>
      Object.assign(new Error('Day 1 is not saved yet'), { name: 'EmailNotSavedError' })

    const editAndFlush = async (
      result: { current: ReturnType<typeof useEmailAutosave> },
      subject: string,
    ) => {
      await act(async () => {
        await result.current.saveEmail(1, { subject })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
      })
    }

    // Bug: an edit to an email with no database row matched 0 rows and the
    // header still said "Saved". The hook has to say it wasn't kept.
    it('reports an edit to an unsaved email instead of passing it as saved', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValue(notSaved())
      const { result } = renderHook(() => useEmailAutosave([makeEmail(1)], 'camp', vi.fn()))

      expect(result.current.saveError).toBeNull()
      await editAndFlush(result, 'Lost')

      expect(result.current.saveError).toMatch(/not saved/i)
      expect(result.current.lastSaved).toBeNull()
      expect(result.current.isSaving).toBe(false)
      // One write per pause, no retry loop.
      expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
      errSpy.mockRestore()
    })

    it('reports other failed writes too, and clears once a save works', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValueOnce(new Error('network down'))
      const { result } = renderHook(() => useEmailAutosave([makeEmail(1)], 'camp', vi.fn()))

      await editAndFlush(result, 'First')
      expect(result.current.saveError).toMatch(/not saved yet/i)

      await editAndFlush(result, 'Second')
      expect(result.current.saveError).toBeNull()
      expect(result.current.lastSaved).not.toBeNull()
      errSpy.mockRestore()
    })

    // Bug: a write lost to a dropped connection waited for the user's next
    // keystroke; if they stopped typing, the edit was gone on reload.
    it('retries a write the connection dropped, by itself, until it saves', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock
        .mockRejectedValueOnce(new Error('Failed to fetch'))
        .mockRejectedValueOnce(new Error('Failed to fetch'))
      const emails = [makeEmail(1)]
      const { result } = renderHook(() => useEmailAutosave(emails, 'camp', vi.fn()))

      await editAndFlush(result, 'Kept')
      expect(result.current.saveError).toMatch(/not saved yet/i)
      expect(result.current.isSaving).toBe(true)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_950) // 2 s after the failed write: retry, fails
      })
      expect(updateEmailDbMock).toHaveBeenCalledTimes(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_999) // backoff doubled: not yet
      })
      expect(updateEmailDbMock).toHaveBeenCalledTimes(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })

      expect(updateEmailDbMock).toHaveBeenCalledTimes(3)
      expect(updateEmailDbMock).toHaveBeenLastCalledWith(
        'camp',
        1,
        expect.objectContaining({ subject: 'Kept' }),
      )
      expect(result.current.saveError).toBeNull()
      expect(result.current.isSaving).toBe(false)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(updateEmailDbMock).toHaveBeenCalledTimes(3)
      errSpy.mockRestore()
    })

    it('keeps retrying every 30 s while the editor is open, and stops once it closes', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValue(new Error('Failed to fetch'))
      const { result, unmount } = renderHook(() =>
        useEmailAutosave([makeEmail(1)], 'camp', vi.fn()),
      )

      await editAndFlush(result, 'Offline')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60 * 60_000)
      })
      // 2 + 4 + 8 + 16 s, then every 30 s for the rest of the hour.
      expect(updateEmailDbMock.mock.calls.length).toBeGreaterThan(100)
      expect(result.current.saveError).toMatch(/not saved yet/i)

      // Bug: a retry left running after unmount wrote its frozen text over
      // whatever a newer editor had saved since.
      const beforeUnmount = updateEmailDbMock.mock.calls.length
      unmount()
      // Unmounting writes the pending edit once, without waiting for its timer.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(updateEmailDbMock.mock.calls.length).toBe(beforeUnmount + 1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000)
      })
      expect(updateEmailDbMock.mock.calls.length).toBe(beforeUnmount + 1)
      errSpy.mockRestore()
    })

    // Bug: a laptop that came back online wrote its old text over an edit made
    // on another device meanwhile, and that edit was gone.
    it('a retry keeps text saved from another device as a version before writing', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValueOnce(new Error('Failed to fetch'))
      getEmailMock.mockResolvedValue({ ...makeEmail(1), subject: 'From my phone' })
      const { result } = renderHook(() => useEmailAutosave([makeEmail(1)], 'camp', vi.fn()))

      await editAndFlush(result, 'From my laptop')
      expect(getEmailMock).not.toHaveBeenCalled()
      saveVersionMock.mockClear()
      // The version cannot be kept yet: nothing is written over the phone's text.
      saveVersionMock.mockRejectedValueOnce(new Error('Failed to fetch'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000)
      })

      expect(saveVersionMock).toHaveBeenLastCalledWith('uuid-1', 1, {
        subject: 'From my phone',
        content: 'C1',
      })
      expect(updateEmailDbMock).toHaveBeenCalledTimes(2)
      expect(result.current.saveError).toBeNull()
    })

    it('stops and says so when the database refuses the write', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValue({ code: '42501', message: 'permission denied' })
      const { result } = renderHook(() => useEmailAutosave([makeEmail(1)], 'camp', vi.fn()))

      await editAndFlush(result, 'Refused')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000)
      })

      expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
      expect(result.current.saveError).toMatch(/could not be saved/i)
      expect(result.current.isSaving).toBe(false)
    })

    // Bug: the retry read its text, then waited for the stored text. Typing
    // saved meanwhile was overwritten by the older text, under a "Saved".
    it('a slow retry never finishes over newer typing', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValueOnce(new Error('Failed to fetch'))
      let answer = (_stored: Email | null) => {}
      getEmailMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      const emails = [makeEmail(1)]
      const { result } = renderHook(() => useEmailAutosave(emails, 'camp', vi.fn()))

      await editAndFlush(result, 'Old')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      await editAndFlush(result, 'New')
      expect(result.current.isSaving).toBe(true)
      await act(async () => {
        answer(null)
        await vi.advanceTimersByTimeAsync(0)
      })

      const written = updateEmailDbMock.mock.calls.map((call) => call[2].subject)
      expect(written).toEqual(['Old', 'Old', 'New'])
      expect(result.current.isSaving).toBe(false)
    })

    // Bug: typing before the retry fired reset the counter that also asked for
    // the check, so the phone's text was overwritten without a version.
    it('typing before the retry still keeps text saved from another device', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValueOnce(new Error('Failed to fetch'))
      getEmailMock.mockResolvedValue({ ...makeEmail(1), subject: 'From my phone' })
      const { result } = renderHook(() => useEmailAutosave([makeEmail(1)], 'camp', vi.fn()))

      await editAndFlush(result, 'From my laptop')
      saveVersionMock.mockClear()
      await editAndFlush(result, 'From my laptop, more')

      expect(saveVersionMock).toHaveBeenCalledWith('uuid-1', 1, {
        subject: 'From my phone',
        content: 'C1',
      })
      expect(updateEmailDbMock).toHaveBeenCalledTimes(2)
      // Saved again: the next edit has nothing to check.
      getEmailMock.mockClear()
      await editAndFlush(result, 'Later')
      expect(getEmailMock).not.toHaveBeenCalled()
    })

    it('saving another email does not hide that one was refused', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValueOnce({ code: '23514', message: 'check violation' })
      const emails = [makeEmail(1), makeEmail(2)]
      const { result, rerender } = renderHook(
        ({ list }) => useEmailAutosave(list, 'camp', vi.fn()),
        { initialProps: { list: emails } },
      )

      await editAndFlush(result, 'Refused')
      await act(async () => {
        await result.current.saveEmail(2, { subject: 'Fine' })
        await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
      })
      expect(updateEmailDbMock).toHaveBeenCalledTimes(2)
      expect(result.current.saveError).toMatch(/Day 1 could not be saved/)

      // A regenerated sequence has new emails: the old refusal is not theirs.
      rerender({ list: [makeEmail(1, 'new-1'), makeEmail(2, 'new-2')] })
      expect(result.current.saveError).toBeNull()
    })

    it('a write that waited across a campaign switch keeps its own text', async () => {
      let finish = () => {}
      updateEmailDbMock.mockImplementationOnce(
        () => new Promise<void>((resolve) => (finish = resolve)),
      )
      const { result, rerender } = renderHook(
        ({ campaignId, list }: { campaignId: string; list: Email[] }) =>
          useEmailAutosave(list, campaignId, vi.fn()),
        { initialProps: { campaignId: 'camp-a', list: [makeEmail(1)] } },
      )

      await editAndFlush(result, 'A1')
      await act(async () => {
        await result.current.saveEmail(1, { subject: 'A2' })
      })
      rerender({ campaignId: 'camp-b', list: [{ ...makeEmail(1), subject: 'B' }] })
      await act(async () => {
        finish()
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(updateEmailDbMock).toHaveBeenLastCalledWith(
        'camp-a',
        1,
        expect.objectContaining({ subject: 'A2' }),
      )
    })

    it('a save started by the page closing gets one try, not an hour of retries', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValue(new Error('Failed to fetch'))
      const { result, unmount } = renderHook(() =>
        useEmailAutosave([makeEmail(1)], 'camp', vi.fn()),
      )
      unmount()
      await editAndFlush(result, 'Last words')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60 * 60_000)
      })
      expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
    })

    it('a request that never answers does not block the next save', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockImplementationOnce(() => new Promise(() => {}))
      const emails = [makeEmail(1)]
      const { result } = renderHook(() => useEmailAutosave(emails, 'camp', vi.fn()))

      await editAndFlush(result, 'Hangs')
      await editAndFlush(result, 'New')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(25_000)
      })
      expect(updateEmailDbMock.mock.lastCall?.[2].subject).toBe('New')
      expect(result.current.isSaving).toBe(false)
      expect(result.current.saveError).toBeNull()
    })

    it('drops the error when the sequence is replaced while a retry waits', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValue(new Error('Failed to fetch'))
      const { result, rerender } = renderHook(
        ({ emails }) => useEmailAutosave(emails, 'camp', vi.fn()),
        { initialProps: { emails: [makeEmail(1)] } },
      )

      await editAndFlush(result, 'Old sequence')
      expect(result.current.saveError).toMatch(/not saved yet/i)
      rerender({ emails: [] })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })

      expect(updateEmailDbMock).toHaveBeenCalledTimes(1)
      expect(result.current.saveError).toBeNull()
      expect(result.current.isSaving).toBe(false)
    })

    it('does not carry a save error into the next campaign', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      updateEmailDbMock.mockRejectedValue(notSaved())
      const { result, rerender } = renderHook(
        ({ campaignId }: { campaignId: string }) =>
          useEmailAutosave([makeEmail(1)], campaignId, vi.fn()),
        { initialProps: { campaignId: 'camp-a' } },
      )

      await editAndFlush(result, 'A1')
      expect(result.current.saveError).not.toBeNull()

      // A pending A edit is flushed on the switch and fails too.
      await act(async () => {
        await result.current.saveEmail(1, { subject: 'A2' })
      })
      rerender({ campaignId: 'camp-b' })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EMAIL_SAVE_DEBOUNCE_MS + 50)
      })

      expect(updateEmailDbMock).toHaveBeenCalledTimes(2)
      expect(result.current.saveError).toBeNull()
      errSpy.mockRestore()
    })
  })
})
