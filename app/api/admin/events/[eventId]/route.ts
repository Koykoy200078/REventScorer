import { cookies } from 'next/headers'

import { compileEventResults } from '@/lib/scoring'
import { deleteEventById, EventConflictError, getEventById, isTransientSaveError, updateContestantJudgeAssignments, updateContestantProgramTags, updateEventDefinition } from '@/lib/storage'
import { withDefinitionVersion } from '@/lib/event-version'
import { redactJudgeSecrets } from '@/lib/judge-redaction'
import { isUnlockedRequest, UPDATE_AUTH_COOKIE_NAME, verifyUpdateAuthCookieValue } from '@/lib/update-auth'
import { refuseUnlessOwnOrigin } from '@/lib/origin-guard'
import type { DroppedMember } from '@/lib/types'
import { backupDatabase, backupDir, eventScorerDbConfig } from '@/lib/db-backup'

export const dynamic = 'force-dynamic'

const UPDATE_PASSWORD_REQUIRED = { error: 'Update password required.' }

// S5: without the update password the event comes without its judges' link tokens and emails;
// the compiled results are the same either way (the golden snapshot reads them without it).
export async function GET(request: Request, context: { params: Promise<{ eventId: string }> }): Promise<Response> {
	const { eventId } = await context.params
	const event = await getEventById(eventId)

	if (!event) {
		return Response.json({ error: 'Event not found.' }, { status: 404 })
	}

	const compiled = compileEventResults(event)
	const unlocked = isUnlockedRequest(request)
	// D28: the version is of the whole event, judge links included, before any redaction.
	const versioned = withDefinitionVersion(event)

	return Response.json({ event: unlocked ? versioned : redactJudgeSecrets(versioned), compiled, judgeLinksLocked: !unlocked })
}

export async function PATCH(request: Request, context: { params: Promise<{ eventId: string }> }): Promise<Response> {
	// S2: only EventScorer's own pages (or server-to-server calls with no Origin) may write.
	const refused = refuseUnlessOwnOrigin(request)
	if (refused) return refused

	// S6: every change (program tags, judge assignment, the event editor) needs the update password.
	if (!isUnlockedRequest(request)) {
		return Response.json(UPDATE_PASSWORD_REQUIRED, { status: 401 })
	}

	try {
		const { eventId } = await context.params
		const body = (await request.json()) as {
			contestantId?: unknown
			judgeIds?: unknown
			programTag?: unknown
			programAssignments?: unknown
			eventEditor?: unknown
			baseVersion?: unknown
		}

		let event
		// D43: an editor save also answers which members it took off a team, with their scores.
		let droppedMembers: DroppedMember[] | undefined

		if (body.eventEditor && typeof body.eventEditor === 'object') {
			const saved = await updateEventDefinition(eventId, body.eventEditor, typeof body.baseVersion === 'string' ? { baseVersion: body.baseVersion } : {})
			event = saved.event
			droppedMembers = saved.droppedMembers
		} else if (Array.isArray(body.programAssignments)) {
			event = await updateContestantProgramTags(eventId, body.programAssignments)
		} else if (Object.prototype.hasOwnProperty.call(body, 'programTag')) {
			if (typeof body.contestantId !== 'string' || body.contestantId.trim().length === 0) {
				throw new Error('Contestant ID is required.')
			}

			event = await updateContestantProgramTags(eventId, [{ contestantId: body.contestantId, programTag: body.programTag }])
		} else {
			if (typeof body.contestantId !== 'string' || body.contestantId.trim().length === 0) {
				throw new Error('Contestant ID is required.')
			}

			event = await updateContestantJudgeAssignments(eventId, body.contestantId, body.judgeIds)
		}

		// D28: the answer's event is read back as GET reads it, so its version is the one the next read gives.
		const fresh = (await getEventById(event.id)) ?? event
		const compiled = compileEventResults(fresh)

		return Response.json({ ok: true, event: withDefinitionVersion(fresh), compiled, ...(droppedMembers ? { droppedMembers } : {}) })
	} catch (error) {
		if (error instanceof EventConflictError) {
			return Response.json({ error: error.message }, { status: 409 })
		}
		// B88 (Phase 6 batch 4): out of time, a lock or a lost database connection may pass: a 503, so the page keeps the
		// save and sends it again. A refusal of the content keeps its 400 (the page shows it and queues nothing).
		if (isTransientSaveError(error)) {
			console.error('Admin event save failed:', error instanceof Error ? error.message : 'unknown error')
			return Response.json({ error: 'The server could not save the changes just now.' }, { status: 503 })
		}
		const message = error instanceof Error ? error.message : 'Unable to update judge assignments.'
		const status = message.toLowerCase().includes('not found') ? 404 : 400
		return Response.json({ error: message }, { status })
	}
}

export async function DELETE(request: Request, context: { params: Promise<{ eventId: string }> }): Promise<Response> {
	// S2: only EventScorer's own pages (or server-to-server calls with no Origin) may write.
	const refused = refuseUnlessOwnOrigin(request)
	if (refused) return refused

	try {
		const { eventId } = await context.params
		const cookieStore = await cookies()
		const authCookie = cookieStore.get(UPDATE_AUTH_COOKIE_NAME)?.value

		if (!verifyUpdateAuthCookieValue(authCookie)) {
			return Response.json({ error: 'Update password required.' }, { status: 401 })
		}

		let body: { confirmText?: unknown } = {}
		try {
			body = (await request.json()) as { confirmText?: unknown }
		} catch {
			return Response.json({ error: 'Invalid request body.' }, { status: 400 })
		}

		const confirmText = typeof body.confirmText === 'string' ? body.confirmText.trim() : ''
		if (confirmText !== 'DELETE') {
			return Response.json({ error: 'Type DELETE to confirm removal.' }, { status: 400 })
		}

		if (!(await getEventById(eventId))) {
			return Response.json({ error: 'Event not found.' }, { status: 404 })
		}

		// D25 (Stage 4): a delete removes the event's submissions for good, so the database is backed up first; if that
		// fails, nothing is deleted.
		let backupFile: string
		try {
			backupFile = await backupDatabase({ ...eventScorerDbConfig(), dir: backupDir(), prefix: 'pre-delete' })
		} catch (error) {
			console.error('Backup before delete failed:', error instanceof Error ? error.message : 'unknown error')
			return Response.json({ error: 'The backup before the delete failed, so nothing was deleted.' }, { status: 500 })
		}

		await deleteEventById(eventId)
		return Response.json({ ok: true, backupFile })
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unable to delete event.'
		const status = message.toLowerCase().includes('not found') ? 404 : 400
		return Response.json({ error: message }, { status })
	}
}
// touch 
