'use client'

import { useEffect, type ReactNode } from 'react'
import { useAppShell } from './context'
import { BLOCK_EVENT, isBlockEvent } from '../closeout/reading'
import { AppShellProvider } from './shell'
import type { ShellBindings } from './ports'
import { ChatPanel } from '@/app/(b)/b4-chat-panel'
import { WishPanel } from '@/app/(b)/b4-wish-panel'
import { Invitations } from '@/app/(b)/b4-invitations'
import { ReplyBody } from '@/app/(b)/b4-reply-body'
import { PreferencesBody } from '@/app/(b)/b7-preferences-body'
import { readFinds, readMessage } from './content-reader'
import { FeedbackSurface } from './feedback-surface'
import { SharedDog } from './shared-dog'
import { tripSceneFor } from '@/lib/appearance/trip-scenes'

/** A is the only editor of this composition point. B/E export bodies; never another home/nav. */
const bindings: ShellBindings = {
  ChatPanel, WishPanel, Invitations, ReplyBody, PreferencesBody, readFinds, readMessage,
  Dog: SharedDog,
  resolveTripVisual: tripSceneFor,
  tripVisuals: { running: tripSceneFor([]), done: tripSceneFor([]) },
  // Approved E7 journal is available alongside the mailbox.
  // Missing bindings remain explicit; do not synthesize a successful empty response.
  routes: { mailbox: true, journal: true },
}
export function AppProviders({ children }: { children: ReactNode }) {
  return <AppShellProvider bindings={bindings}><BlockInvalidation /><FeedbackSurface>{children}</FeedbackSurface></AppShellProvider>
}
function BlockInvalidation() {
  const { session, committed } = useAppShell()
  const dogId = session?.dog?.id
  useEffect(() => {
    function invalidate(event: Event) {
      if (dogId && isBlockEvent(event, dogId)) {
        committed({ resource: 'exchanges' })
        committed({ resource: 'journal' })
        committed({ resource: 'invitations' })
      }
    }
    window.addEventListener(BLOCK_EVENT, invalidate)
    return () => window.removeEventListener(BLOCK_EVENT, invalidate)
  }, [dogId, committed])
  return null
}
