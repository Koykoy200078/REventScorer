import type { JudgeContestantDetailsMap, ScoreMatrix } from '@/lib/types'

export interface SubmitScoresRequestBody {
	scores: ScoreMatrix
	contestantId: string
	contestantDetails?: JudgeContestantDetailsMap
	/** D43: the entry's member names as the page showed them, so the server can move a cell to its person. */
	participants?: string[]
}

export interface SubmitScoresResponseBody {
	error?: string
	submittedAt?: string
	/** D78: the saved entry as the server now keeps it (read through lib/judge/stored-save.ts storedSaveFromAnswer). */
	saved?: unknown
	/** D43: the team changed since the page opened; the server moved the cells to the members as they are now. */
	membersChanged?: boolean
}

export interface QueuedScoreUpload {
	id: string
	token: string
	contestantId: string
	contestantName: string
	payload: SubmitScoresRequestBody
	queuedAt: string
}

export const QUEUED_SCORE_UPLOADS_STORAGE_KEY = 'eventscorer:queued-score-uploads:v1'
export const NOT_SAVED_UPLOADS_STORAGE_KEY = 'eventscorer:not-saved-uploads:v1'
export const AUTO_SYNC_INTERVAL_MS = 15_000

/** A save the server refused for good (D6): shown on the judge page under Not saved until the judge dismisses it. */
export interface NotSavedUpload {
	id: string
	token: string
	contestantId: string
	contestantName: string
	message: string
	refusedAt: string
	payload: SubmitScoresRequestBody
}

export type JudgeUploadOutcome = 'done' | 'keep' | 'refused'

export class SubmitScoresError extends Error {
	status?: number

	constructor(message: string, status?: number) {
		super(message)
		this.name = 'SubmitScoresError'
		this.status = status
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object'
}

export function queuedScoreUploadId(token: string, contestantId: string): string {
	return `${token}:${contestantId}`
}

// P13: the last stored text and its entries; a typing pause reads the queue, which rarely changes.
let lastRead: { raw: string; entries: QueuedScoreUpload[] } | null = null

export function readQueuedScoreUploads(): QueuedScoreUpload[] {
	if (typeof window === 'undefined') {
		return []
	}

	try {
		const raw = window.localStorage.getItem(QUEUED_SCORE_UPLOADS_STORAGE_KEY)
		if (!raw) {
			return []
		}
		if (lastRead?.raw === raw) {
			return [...lastRead.entries]
		}

		const parsed = JSON.parse(raw) as unknown
		if (!Array.isArray(parsed)) {
			return []
		}

		const normalized: QueuedScoreUpload[] = []
		// D33 (Stage 3): an item an older page queued carries the whole score sheet; it is cut to its contestant.
		let migrated = false

		for (const entry of parsed) {
			if (!isRecord(entry)) {
				continue
			}

			const token = typeof entry.token === 'string' ? entry.token.trim() : ''
			const contestantId = typeof entry.contestantId === 'string' ? entry.contestantId.trim() : ''
			const contestantName = typeof entry.contestantName === 'string' ? entry.contestantName.trim() : ''
			const queuedAt = typeof entry.queuedAt === 'string' ? entry.queuedAt : new Date().toISOString()

			if (!token || !contestantId || !contestantName) {
				continue
			}

			const payload = entry.payload
			if (!isRecord(payload)) {
				continue
			}

			const payloadContestantId = typeof payload.contestantId === 'string' ? payload.contestantId.trim() : ''
			const payloadScores = payload.scores
			const payloadContestantDetails = payload.contestantDetails

			if (!payloadContestantId || !isRecord(payloadScores) || (payloadContestantDetails !== undefined && !isRecord(payloadContestantDetails))) {
				continue
			}

			const detailsRecord = payloadContestantDetails as Record<string, unknown> | undefined
			if (Object.keys(payloadScores).some((key) => key !== payloadContestantId) || (detailsRecord !== undefined && Object.keys(detailsRecord).some((key) => key !== payloadContestantId))) {
				migrated = true
			}
			const ownRow = isRecord(payloadScores[payloadContestantId]) ? (payloadScores[payloadContestantId] as ScoreMatrix[string]) : {}
			const ownDetails = detailsRecord !== undefined && isRecord(detailsRecord[payloadContestantId]) ? (detailsRecord[payloadContestantId] as JudgeContestantDetailsMap[string]) : undefined
			// D43: the names its page showed go with it, also after a reload.
			const ownParticipants = Array.isArray(payload.participants) && payload.participants.length > 0 && payload.participants.every((name) => typeof name === 'string') ? (payload.participants as string[]) : undefined

			normalized.push({
				id: typeof entry.id === 'string' && entry.id.trim().length > 0 ? entry.id : queuedScoreUploadId(token, contestantId),
				token,
				contestantId,
				contestantName,
				payload: {
					contestantId: payloadContestantId,
					scores: { [payloadContestantId]: ownRow },
					...(ownDetails !== undefined ? { contestantDetails: { [payloadContestantId]: ownDetails } } : {}),
					...(ownParticipants ? { participants: ownParticipants } : {}),
				},
				queuedAt,
			})
		}

		if (migrated) {
			// Written back once, so the old full sheets stop filling the browser's storage.
			try {
				writeQueuedScoreUploads(normalized)
				lastRead = { raw: window.localStorage.getItem(QUEUED_SCORE_UPLOADS_STORAGE_KEY) ?? '', entries: normalized }
				return [...normalized]
			} catch {
				/* the slices are still used; the next read tries the write again */
			}
		}
		lastRead = { raw, entries: normalized }
		return [...normalized]
	} catch {
		return []
	}
}

export function writeQueuedScoreUploads(queue: QueuedScoreUpload[]): void {
	if (typeof window === 'undefined') {
		return
	}

	if (queue.length === 0) {
		window.localStorage.removeItem(QUEUED_SCORE_UPLOADS_STORAGE_KEY)
		return
	}

	window.localStorage.setItem(QUEUED_SCORE_UPLOADS_STORAGE_KEY, JSON.stringify(queue))
}

export function listQueuedScoreUploadsForToken(token: string): QueuedScoreUpload[] {
	const normalizedToken = token.trim()
	if (!normalizedToken) {
		return []
	}

	return readQueuedScoreUploads()
		.filter((entry) => entry.token === normalizedToken)
		.sort((left, right) => new Date(left.queuedAt).getTime() - new Date(right.queuedAt).getTime())
}

export function upsertQueuedScoreUpload(upload: QueuedScoreUpload): void {
	const queue = readQueuedScoreUploads()
	const existingIndex = queue.findIndex((entry) => entry.id === upload.id)

	if (existingIndex >= 0) {
		queue[existingIndex] = upload
	} else {
		queue.push(upload)
	}

	writeQueuedScoreUploads(queue)
}

/**
 * D37 (Phase 6 batch 4): the queued save with this id as stored now, or undefined when it is gone. The page reads an
 * entry again just before it sends it: a direct save (or another tab) may have replaced or removed it meanwhile.
 */
export function freshQueuedUpload(uploadId: string): QueuedScoreUpload | undefined {
	return readQueuedScoreUploads().find((entry) => entry.id === uploadId)
}

/**
 * Removes a queued save. With `expectedQueuedAt` (the sync passes the queue time of the save it uploaded), only while
 * the item still holds that save: one queued again meanwhile is newer and stays (D29).
 */
export function removeQueuedScoreUpload(uploadId: string, expectedQueuedAt?: string): void {
	const queue = readQueuedScoreUploads()
	const nextQueue = queue.filter((entry) => entry.id !== uploadId || (expectedQueuedAt !== undefined && entry.queuedAt !== expectedQueuedAt))

	if (nextQueue.length === queue.length) {
		return
	}

	writeQueuedScoreUploads(nextQueue)
}

export function isServerUnreachableScoreUploadError(error: unknown): boolean {
	if (typeof navigator !== 'undefined' && !navigator.onLine) {
		return true
	}

	if (error instanceof TypeError) {
		return true
	}

	if (error instanceof SubmitScoresError && typeof error.status === 'number' && [502, 503, 504].includes(error.status)) {
		return true
	}

	// D6 (Stage 3): the save's 20 s timeout means the server did not answer in time.
	if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
		return true
	}

	if (error instanceof Error) {
		const normalizedMessage = error.message.toLowerCase()
		if (normalizedMessage.includes('upstream') || normalizedMessage.includes('unavailable') || normalizedMessage.includes('network')) {
			return true
		}
	}

	return false
}

/**
 * What becomes of a judge save after one upload try (D6, Stage 3), from the answer's status or the error thrown: a 2xx is
 * done; a 400 or a 404 is refused for good (the save moves to Not saved); anything else is kept for another try: a 409
 * (not assigned, until the organiser changes that), a server error, the 20 s timeout, a network failure, an error with
 * no status. A save is never dropped.
 */
export function judgeUploadOutcome(statusOrError: unknown): JudgeUploadOutcome {
	const status = typeof statusOrError === 'number' ? statusOrError : statusOrError instanceof SubmitScoresError ? statusOrError.status : undefined
	if (status === undefined) return 'keep'
	if (status >= 200 && status < 300) return 'done'
	if (status === 400 || status === 404) return 'refused'
	return 'keep'
}

function readNotSavedUploads(): NotSavedUpload[] {
	if (typeof window === 'undefined') return []
	try {
		const raw = window.localStorage.getItem(NOT_SAVED_UPLOADS_STORAGE_KEY)
		if (!raw) return []
		const parsed: unknown = JSON.parse(raw)
		if (!Array.isArray(parsed)) return []
		return parsed.filter(
			(entry): entry is NotSavedUpload =>
				isRecord(entry) &&
				['id', 'token', 'contestantId', 'contestantName', 'message', 'refusedAt'].every((key) => typeof entry[key] === 'string') &&
				isRecord(entry.payload),
		)
	} catch {
		return []
	}
}

/** Throws when the device refuses the write: the caller then keeps the save queued instead. */
function writeNotSavedUploads(entries: NotSavedUpload[]): void {
	if (typeof window === 'undefined') return
	if (entries.length === 0) {
		window.localStorage.removeItem(NOT_SAVED_UPLOADS_STORAGE_KEY)
		return
	}
	window.localStorage.setItem(NOT_SAVED_UPLOADS_STORAGE_KEY, JSON.stringify(entries))
}

export function listNotSavedUploadsForToken(token: string): NotSavedUpload[] {
	const normalizedToken = token.trim()
	if (!normalizedToken) return []
	return readNotSavedUploads()
		.filter((entry) => entry.token === normalizedToken)
		.sort((left, right) => new Date(left.refusedAt).getTime() - new Date(right.refusedAt).getTime())
}

/** Moves a refused save to Not saved: one item per judge link and contestant, a newer refusal replacing the older one. */
export function addNotSavedUpload(upload: QueuedScoreUpload, message: string, refusedAt: string): void {
	const entry: NotSavedUpload = { id: upload.id, token: upload.token, contestantId: upload.contestantId, contestantName: upload.contestantName, message, refusedAt, payload: upload.payload }
	writeNotSavedUploads([...readNotSavedUploads().filter((existing) => existing.id !== entry.id), entry])
}

export function dismissNotSavedUpload(id: string): void {
	const entries = readNotSavedUploads()
	const next = entries.filter((entry) => entry.id !== id)
	if (next.length !== entries.length) writeNotSavedUploads(next)
}
