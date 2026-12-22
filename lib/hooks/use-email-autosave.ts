'use client'

import { useRef, useCallback, useEffect, useState, useMemo } from 'react'
import { createClient } from '@/lib/supabase/client'
import { CampaignStorageService } from '@/lib/services/campaign-storage.service'
import { EmailVersionStorageService } from '@/lib/services/email-version-storage.service'
import { EMAIL_SAVE_DEBOUNCE_MS } from '@/lib/constants/app'
import type { Email } from '@/lib/types'
import { track } from '@/lib/analytics'

interface EmailAutosaveReturn {
  saveEmail: (id: number, updates: Partial<Email>, skipVersioning?: boolean) => Promise<void>
  isSaving: boolean
  lastSaved: Date | null
  /** Why the last write failed; null once a write works again. */
  saveError: string | null
  cleanup: () => void
}

type Snapshot = { subject: string; content: string }

// Email ids are day numbers, 1..N in every campaign, so anything kept per
// email is keyed by campaign too.
const emailKey = (campaignId: string | null, id: number) => `${campaignId ?? ''}:${id}`

// Matched by name: tests mock the storage module without its error classes.
const isUnsavedEmail = (error: unknown) =>
  error instanceof Error && error.name === 'EmailNotSavedError'

// The database answered and said no (bad data, a broken rule, no permission):
// Postgres error classes 22, 23 and 42. Trying the same write again can't work.
const isRefusedWrite = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^(22|23|42)[0-9A-Z]{3}$/.test(code)
}

type SaveError = { message: string; final: boolean; uuid: Email['uuid'] }

const saveErrorMessage = (error: unknown, day: number, retries: boolean) => {
  if (isUnsavedEmail(error)) {
    return 'This email was not saved, so your edits to it are not kept. Copy anything you need, then generate the sequence again.'
  }
  if (!retries) {
    return `Your last edit to Day ${day} could not be saved. Copy your text, then reload the page and paste it back in.`
  }
  return 'Your last edit is not saved yet. Stay on this page: it keeps trying and saves by itself as soon as our database answers.'
}

// A failed write tries again by itself while the editor is open: sooner at
// first, then every 30 s, so the banner's "saves by itself" stays true.
const RETRY_FIRST_MS = 2_000
const RETRY_MAX_MS = 30_000
const retryDelay = (attempt: number) => Math.min(RETRY_FIRST_MS * 2 ** attempt, RETRY_MAX_MS)

// A request that never answers counts as failed, so the next write gets its turn.
const REQUEST_TIMEOUT_MS = 20_000
const answered = <T>(request: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The database did not answer')), REQUEST_TIMEOUT_MS)
  })
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Per-email autosave with versioning that captures *pauses*, not keystrokes.
 *
 * The previous implementation saved a fresh `email_versions` row on every
 * call to `saveEmail` (i.e. every keystroke), then debounced only the DB
 * write. That meant 200 chars of typing produced ~200 version rows plus
 * an N+1 read on every one. This rewrite folds the version save into the
 * same debounce: when the timer fires we compare the email's current state
 * to the last-known snapshot, save the *snapshot* as a version (so it
 * represents the state the user was in before this typing burst), then
 * advance the snapshot. The `saveVersion` service still has its own
 * duplicate-content guard, so back-to-back identical pauses (e.g. after a
 * restore-from-history) won't insert duplicate rows.
 */
export function useEmailAutosave(
  emails: Email[],
  currentCampaignId: string | null,
  updateEmail: (id: number, updates: Partial<Email>) => void,
): EmailAutosaveReturn {
  const saveTimerRef = useRef<Map<number, NodeJS.Timeout>>(new Map())
  // The write each pending timer will run, so unmounting can run it now.
  const pendingWriteRef = useRef<Map<number, () => Promise<void>>>(new Map())
  const previousSnapshotRef = useRef<Map<string, Snapshot>>(new Map())
  // Tracks which emails (campaign + id) have already fired `email_edited`
  // this hook lifetime. Persists across re-renders without triggering them,
  // and resets naturally if the user navigates away and back.
  const trackedEditsRef = useRef<Set<string>>(new Set())
  // Failed attempts in a row per email, for the retry backoff. A new edit resets it.
  const retryCountRef = useRef<Map<number, number>>(new Map())
  // Emails whose last write failed. Only a write that works clears it: until
  // then the stored text may have come from another device.
  const failedWritesRef = useRef<Set<string>>(new Set())
  // The last write started per email. The next one waits for it, so a slow
  // write can't finish after a newer one and put the old text back.
  const lastWriteRef = useRef<Map<string, Promise<void>>>(new Map())
  // Goes up when the editor closes or shows another campaign. A write from
  // before that keeps the text it started with (the emails ref now holds other
  // text) and does not retry: it would overwrite what a newer editor saved.
  const visitRef = useRef(0)
  // The page's own unmount can still start a write after that: it gets one try.
  const openRef = useRef(true)
  useEffect(() => {
    openRef.current = true
    return () => {
      openRef.current = false
    }
  }, [])
  // Writes started but not finished. `isSaving` covers these and the ones
  // still waiting out the debounce, so the UI never says "Saved" early.
  const inFlightRef = useRef(0)
  const [inFlight, setInFlight] = useState(0)
  const [pendingCount, setPendingCount] = useState(0)
  const isSaving = inFlight > 0 || pendingCount > 0
  const [lastSaved, setLastSaved] = useState<Date | null>(null)
  const [saveErrors, setSaveErrors] = useState<Record<number, SaveError>>({})
  const setErrorFor = useCallback((id: number, error: SaveError | null) => {
    setSaveErrors(({ [id]: _old, ...rest }) => (error ? { ...rest, [id]: error } : rest))
  }, [])
  // One banner for all emails: text the user must copy comes before text that
  // still saves by itself. An error goes with its email when Regenerate replaces it.
  const saveError = useMemo(() => {
    const shown = emails.flatMap((e) => {
      const error = saveErrors[e.id]
      return error && error.uuid === e.uuid ? [error] : []
    })
    return (shown.find((e) => e.final) ?? shown[0])?.message ?? null
  }, [emails, saveErrors])
  // A write flushed while switching campaigns finishes after the switch;
  // its result must not show up on the next campaign.
  const currentCampaignIdRef = useRef(currentCampaignId)
  currentCampaignIdRef.current = currentCampaignId
  // biome-ignore lint/correctness/useExhaustiveDependencies: currentCampaignId is the trigger: another campaign starts with no save error.
  useEffect(() => {
    setSaveErrors({})
  }, [currentCampaignId])

  // Latest emails array — read inside the deferred timer so the saved data
  // reflects the keystroke that fired the debounce, not whatever was in
  // scope when saveEmail was invoked.
  const emailsRef = useRef(emails)
  useEffect(() => {
    emailsRef.current = emails
  }, [emails])

  // Seed snapshots when an email first becomes visible. Only fill missing
  // entries — re-seeding on every render would clobber the snapshot the
  // debounce relies on.
  useEffect(() => {
    for (const email of emails) {
      const key = emailKey(currentCampaignId, email.id)
      if (!previousSnapshotRef.current.has(key)) {
        previousSnapshotRef.current.set(key, {
          subject: email.subject,
          content: email.content,
        })
      }
    }
  }, [emails, currentCampaignId])

  const supabase = createClient()
  const campaignService = useMemo(() => new CampaignStorageService(supabase), [supabase])
  const versionStorageService = useMemo(() => new EmailVersionStorageService(supabase), [supabase])

  const saveEmail = useCallback(
    async (id: number, updates: Partial<Email>, skipVersioning = false) => {
      // Apply locally immediately so the editor stays responsive.
      updateEmail(id, updates)
      // And to the ref the write reads: after the page unmounts it never
      // re-renders, so the ref would otherwise still hold the old text.
      emailsRef.current = emailsRef.current.map((e) => (e.id === id ? { ...e, ...updates } : e))

      if (!currentCampaignId) return
      // A new edit restarts the retry backoff from its shortest wait.
      retryCountRef.current.delete(id)

      // Reset any pending debounce for this email — only the latest paused
      // state for a given email gets persisted/versioned.
      const existingTimer = saveTimerRef.current.get(id)
      if (existingTimer) clearTimeout(existingTimer)

      const isCurrentCampaign = () => currentCampaignIdRef.current === currentCampaignId
      const key = emailKey(currentCampaignId, id)
      const visit = visitRef.current
      const sameVisit = () => visitRef.current === visit && isCurrentCampaign()
      const latestText = () => emailsRef.current.find((e) => e.id === id)

      const store = async (textAtStart: Email | undefined) => {
        // Read after any wait, so it is the newest text.
        const currentEmail = sameVisit() ? latestText() : textAtStart
        try {
          if (!currentEmail) {
            // The sequence was replaced (Regenerate), so the edit has no email left.
            retryCountRef.current.delete(id)
            failedWritesRef.current.delete(key)
            if (isCurrentCampaign()) setErrorFor(id, null)
            return
          }

          // After a failed write the email may have changed on another device.
          // Keep that text in the version history before writing over it; if that
          // fails, this attempt fails and tries again.
          if (failedWritesRef.current.has(key) && currentEmail.uuid) {
            const stored = await answered(campaignService.getEmail(currentCampaignId, id))
            if (
              stored &&
              (stored.subject !== currentEmail.subject || stored.content !== currentEmail.content)
            ) {
              await answered(
                versionStorageService.saveVersion(currentEmail.uuid, currentEmail.day, {
                  subject: stored.subject,
                  content: stored.content,
                }),
              )
            }
          }

          if (!skipVersioning && currentEmail.uuid) {
            const snapshot = previousSnapshotRef.current.get(key)
            if (
              snapshot &&
              (snapshot.subject !== currentEmail.subject ||
                snapshot.content !== currentEmail.content)
            ) {
              try {
                await answered(
                  versionStorageService.saveVersion(currentEmail.uuid, currentEmail.day, snapshot),
                )
              } catch (error) {
                console.error('Failed to save version:', error)
                // Continue with the DB update even if versioning fails.
              }
              previousSnapshotRef.current.set(key, {
                subject: currentEmail.subject,
                content: currentEmail.content,
              })
            }
          }

          await answered(
            campaignService.updateEmail(currentCampaignId, id, {
              subject: currentEmail.subject,
              content: currentEmail.content,
              preview: currentEmail.preview,
            }),
          )
          retryCountRef.current.delete(id)
          failedWritesRef.current.delete(key)
          setLastSaved(new Date())
          if (isCurrentCampaign()) setErrorFor(id, null)

          // Fire once per (email id, hook lifetime). The funnel cares about
          // "did the user actually engage with the editor for this day," not
          // raw keystroke volume, and the snapshot guard above means we only
          // get here when the content genuinely changed.
          if (!trackedEditsRef.current.has(key) && !skipVersioning) {
            trackedEditsRef.current.add(key)
            track('email_edited', { day: currentEmail.day })
          }
        } catch (error) {
          console.error('Failed to save email to database:', error)
          failedWritesRef.current.add(key)
          if (isCurrentCampaign()) {
            const canRetry =
              !isUnsavedEmail(error) && !isRefusedWrite(error) && sameVisit() && openRef.current
            setErrorFor(id, {
              message: saveErrorMessage(error, currentEmail?.day ?? id, canRetry),
              final: !canRetry,
              uuid: currentEmail?.uuid,
            })
            // Keep the edit pending and try again with backoff, unless a newer
            // edit already queued its own write. A write that can never work (no
            // database row, or one the database refuses) does not retry.
            const attempt = retryCountRef.current.get(id) ?? 0
            if (canRetry && !saveTimerRef.current.has(id)) {
              retryCountRef.current.set(id, attempt + 1)
              saveTimerRef.current.set(
                id,
                setTimeout(() => void write(), retryDelay(attempt)),
              )
              pendingWriteRef.current.set(id, write)
              setPendingCount(pendingWriteRef.current.size)
            }
          }
        }
      }

      const write = async () => {
        saveTimerRef.current.delete(id)
        pendingWriteRef.current.delete(id)
        setPendingCount(pendingWriteRef.current.size)
        inFlightRef.current += 1
        setInFlight(inFlightRef.current)
        const text = latestText()
        const before = lastWriteRef.current.get(key)
        const mine = before !== undefined ? before.then(() => store(text)) : store(text)
        lastWriteRef.current.set(key, mine)
        try {
          await mine
        } finally {
          if (lastWriteRef.current.get(key) === mine) lastWriteRef.current.delete(key)
          inFlightRef.current -= 1
          setInFlight(inFlightRef.current)
        }
      }

      // The tab is going away: the debounce would never fire, write now.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        pendingWriteRef.current.delete(id)
        setPendingCount(pendingWriteRef.current.size)
        await write()
        return
      }

      saveTimerRef.current.set(
        id,
        setTimeout(() => void write(), EMAIL_SAVE_DEBOUNCE_MS),
      )
      pendingWriteRef.current.set(id, write)
      setPendingCount(pendingWriteRef.current.size)
    },
    [currentCampaignId, updateEmail, campaignService, versionStorageService, setErrorFor],
  )

  const cleanup = useCallback(() => {
    for (const timer of saveTimerRef.current.values()) {
      clearTimeout(timer)
    }
    saveTimerRef.current.clear()
    pendingWriteRef.current.clear()
    setPendingCount(0)
  }, [])

  // Closing or hiding the tab inside the debounce window: write now, and ask
  // the browser to hold the page while a write is still on its way.
  useEffect(() => {
    const flush = () => {
      for (const timer of saveTimerRef.current.values()) clearTimeout(timer)
      saveTimerRef.current.clear()
      const pending = [...pendingWriteRef.current.values()]
      pendingWriteRef.current.clear()
      for (const write of pending) void write()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const unsaved = pendingWriteRef.current.size > 0 || inFlightRef.current > 0
      flush()
      if (unsaved) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', onBeforeUnload)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', onBeforeUnload)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Leaving the editor, or opening another campaign in it, inside the
  // debounce window: write now, don't drop it. This cleanup runs before the
  // emails ref takes the next campaign's list, so the write reads its own
  // campaign's text.
  // biome-ignore lint/correctness/useExhaustiveDependencies: currentCampaignId is the trigger: switching campaigns runs the cleanup that flushes pending writes.
  useEffect(() => {
    const timers = saveTimerRef.current
    const writes = pendingWriteRef.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      const pending = [...writes.values()]
      writes.clear()
      for (const write of pending) void write()
      visitRef.current += 1
    }
  }, [currentCampaignId])

  return {
    saveEmail,
    isSaving,
    lastSaved,
    saveError,
    cleanup,
  }
}
