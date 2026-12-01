import { cookies, headers } from 'next/headers'
import { notFound } from 'next/navigation'

import { AdminLiveDashboard } from '@/components/admin-live-dashboard'
import { isEditorRequested, parseAdminTabParam } from '@/lib/admin/tabs'
import { redactJudgeSecrets } from '@/lib/judge-redaction'
import { compileEventResults } from '@/lib/scoring'
import { getEventById } from '@/lib/storage'
import { withDefinitionVersion } from '@/lib/event-version'
import { UPDATE_AUTH_COOKIE_NAME, verifyUpdateAuthCookieValue } from '@/lib/update-auth'
import { buildAdminWsToken } from '@/lib/ws-auth'

export const dynamic = 'force-dynamic'

export default async function AdminEventPage({ params, searchParams }: { params: Promise<{ eventId: string }>; searchParams?: Promise<{ update?: string | string[]; editor?: string | string[]; tab?: string | string[] }> }) {
	const { eventId } = await params
	const resolvedSearchParams = searchParams ? await searchParams : undefined
	// The editor flag (R45) and the tab (R40) come from the URL, so the first render matches the server.
	const openEditor = isEditorRequested(resolvedSearchParams)
	const initialTab = parseAdminTabParam(resolvedSearchParams?.tab)
	const cookieStore = await cookies()
	const authCookie = cookieStore.get(UPDATE_AUTH_COOKIE_NAME)?.value
	const unlocked = verifyUpdateAuthCookieValue(authCookie)
	const allowEventEditor = openEditor && unlocked
	const storedEvent = await getEventById(eventId)

	if (!storedEvent) {
		notFound()
	}

	// S5: a browser without the update password gets no judge link token or email.
	// D28: the version is of the whole event, judge links included, before any redaction.
	const versioned = withDefinitionVersion(storedEvent)
	const event = unlocked ? versioned : redactJudgeSecrets(versioned)

	const compiled = compileEventResults(event)
	const requestHeaders = await headers()
	const host = requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host') ?? ''
	const protocol = requestHeaders.get('x-forwarded-proto') ?? 'http'
	const baseUrl = host ? `${protocol}://${host}` : ''
	const wsAuthToken = buildAdminWsToken(event.id)

	return <AdminLiveDashboard initialEvent={event} initialCompiled={compiled} baseUrl={baseUrl} initialOpenEditor={allowEventEditor} allowEventEditor={allowEventEditor} openEditor={openEditor} initialTab={initialTab} wsAuthToken={wsAuthToken ?? undefined} initialJudgeLinksLocked={!unlocked} />
}
