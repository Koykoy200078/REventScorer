import { baselineAfterSave, restoredDetails } from '@/lib/judge/draft-state'
import type { ContestantBaseline, ContestantDetailsInput } from '@/lib/judge/draft-state'
import type { InputScoreMatrix } from '@/lib/judge/matrix'
import type { SubmitScoresRequestBody } from '@/lib/judge/score-queue'
import { parseAndClampScore, round } from '@/lib/judge/score-input'
import type { DirectRatingConfig, EventCriterion, JudgeContestantDetails } from '@/lib/types'

/**
 * D78 (owner 2026-12-04: "Update it after Save"). A judge save sends only the cells changed on its page (D48), and the
 * server keeps the others as they stand (D39), so another device may have saved some of them since this page loaded.
 * The save answers with the entry as the server now keeps it, and after a direct save the page shows that: each cell
 * the save did not send takes the stored value, and so do the details when it did not send them. Kept as the form has
 * them: the cells the judge changed while the save was on its way (and the locked NOAT cell), and the details when they
 * changed meanwhile. The baseline takes the stored row too, so the next save does not put the old values back.
 *
 * Only a direct save: its body was built from this form just before it went, so a cell it left out held the value the
 * page last knew. An upload of a queued save leaves the form as before (a draft restored into it has no edit marks).
 * A legacy 3-field event keeps today's behaviour: the server keeps one interview sum, which cannot give back the five
 * interview cells the judge typed.
 */

const LEGACY_CRITERION_ID = 'legacy-migrated-criterion'
const DETAIL_FIELDS = ['strand', 'remark', 'additionalInfo'] as const

/** The entry as the server keeps it after a save: its cells, and its details (null when none are kept). */
export interface StoredSave {
	scores: Record<string, number>
	details: JudgeContestantDetails | null
}

function isLegacy(criteria: EventCriterion[]): boolean {
	return criteria.some((criterion) => criterion.id === LEGACY_CRITERION_ID)
}

/** A score as the save sends it and the server keeps it: clamped, 3 decimals, 0 and below as 0. */
function asSent(value: number): number {
	return Number.isFinite(value) && value > 0 ? round(value) : 0
}

/** The stored entry from a save's answer (`saved`), or null when it has none for this entry or none it can use. */
export function storedSaveFromAnswer(answer: unknown, contestantId: string): StoredSave | null {
	if (!answer || typeof answer !== 'object') return null
	// D43: a save the server moved to other members: shown here, its row would put them under the names this page shows.
	if ((answer as { membersChanged?: unknown }).membersChanged === true) return null
	const saved = (answer as { saved?: unknown }).saved
	if (!saved || typeof saved !== 'object') return null
	const { contestantId: savedId, scores, contestantDetails } = saved as { contestantId?: unknown; scores?: unknown; contestantDetails?: unknown }
	if (savedId !== contestantId) return null
	if (!scores || typeof scores !== 'object' || Array.isArray(scores)) return null
	const row: Record<string, number> = {}
	for (const [cellId, value] of Object.entries(scores)) {
		if (typeof value !== 'number' || !Number.isFinite(value)) return null
		row[cellId] = value
	}
	if (contestantDetails === null || contestantDetails === undefined) return { scores: row, details: null }
	if (typeof contestantDetails !== 'object' || Array.isArray(contestantDetails)) return null
	const details: JudgeContestantDetails = {}
	for (const field of DETAIL_FIELDS) {
		const value = (contestantDetails as Record<string, unknown>)[field]
		if (typeof value === 'string') details[field] = value
	}
	return { scores: row, details }
}

/** The stored entry the page follows after a direct save: none on a legacy 3-field event (see above). */
export function storedSaveToShow(criteria: EventCriterion[], stored: StoredSave | null): StoredSave | null {
	return stored && !isLegacy(criteria) ? stored : null
}

/**
 * The cells of the form row to change after a direct save: each cell of `criteria` the save did not `sent` and the
 * page does not `keep`, whose stored value differs from what the form shows. Null when there is none to change.
 */
export function formRowAfterStoredSave(criteria: EventCriterion[], values: Record<string, string> | undefined, stored: StoredSave | null, sent: ReadonlySet<string>, keep: ReadonlySet<string>): Record<string, string> | null {
	if (!stored || isLegacy(criteria)) return null
	const changes: Record<string, string> = {}
	for (const criterion of criteria) {
		for (const subCriterion of criterion.subCriteria) {
			const cellId = subCriterion.id
			const storedValue = stored.scores[cellId]
			if (sent.has(cellId) || keep.has(cellId) || typeof storedValue !== 'number') continue
			if (asSent(parseAndClampScore(values?.[cellId] ?? '0', subCriterion.maxScore)) === asSent(storedValue)) continue
			changes[cellId] = String(storedValue)
		}
	}
	return Object.keys(changes).length > 0 ? changes : null
}

/** The details the form shows after a direct save that did not send them, unless they changed meanwhile (`kept`).
 * Null when they stay as they are. */
export function formDetailsAfterStoredSave(current: ContestantDetailsInput | undefined, stored: StoredSave | null, sent: boolean, kept: boolean): ContestantDetailsInput | null {
	if (!stored || sent || kept) return null
	const next = restoredDetails(undefined, stored.details ?? undefined)
	const same = DETAIL_FIELDS.every((field) => (current?.[field] ?? '').trim() === next[field].trim())
	return same ? null : next
}

/**
 * The baseline after a direct save: the row the server keeps, its sent cells as sent (a cell the server clamped stays
 * as before), and the details it keeps. Without a stored row, or on a legacy 3-field event, as before (baselineAfterSave).
 */
export function baselineAfterStoredSave(rawCriteria: EventCriterion[], criteria: EventCriterion[], directRatingConfig: DirectRatingConfig | undefined, contestantId: string, payload: SubmitScoresRequestBody, previous: ContestantBaseline | undefined, stored: StoredSave | null): ContestantBaseline {
	if (!stored || isLegacy(criteria)) return baselineAfterSave(rawCriteria, directRatingConfig, contestantId, payload, previous)
	const row = { ...stored.scores, ...payload.scores[contestantId] }
	return baselineAfterSave(rawCriteria, directRatingConfig, contestantId, { scores: { [contestantId]: row }, contestantDetails: { [contestantId]: stored.details ?? {} } }, previous)
}

/** The form's rows with `changes` put into one contestant's row. */
export function withRowChanges(scores: InputScoreMatrix, contestantId: string, changes: Record<string, string>): InputScoreMatrix {
	return { ...scores, [contestantId]: { ...scores[contestantId], ...changes } }
}
