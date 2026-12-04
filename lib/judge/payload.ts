import { contestantDetailsPayload } from '@/lib/judge/matrix'
import type { InputContestantDetailsMap, InputScoreMatrix } from '@/lib/judge/matrix'
import { applicableSubCriteriaForContestant } from '@/lib/judge/members'
import type { SubmitScoresRequestBody } from '@/lib/judge/score-queue'
import { parseAndClampScore, round } from '@/lib/judge/score-input'
import type { EventContestant, EventCriterion, ScoreMatrix } from '@/lib/types'

const DETAIL_KEYS = ['strand', 'remark', 'additionalInfo'] as const

/**
 * The judge save's payload, moved verbatim out of submitScores (components/judge-scoring-form.tsx,
 * Stage 5 Task 5 Step 3). `criteria` are the migrated criteria the form scores, `rawCriteria` the
 * event's own (the legacy 3-field back-fill writes onto their ids).
 */

/** One contestant's row: 0 where a cell does not apply, else the typed value clamped and rounded to
 * 3 decimals; plus, for a migrated legacy 3-field event, the old keys the admin still reads. */
export function buildContestantRow(contestant: EventContestant, criteria: EventCriterion[], rawCriteria: EventCriterion[], scores: InputScoreMatrix): Record<string, number> {
	const row: Record<string, number> = {}

	for (const criterion of criteria) {
		const applicableSubCriterionIds = new Set(applicableSubCriteriaForContestant(criterion, contestant).map((subCriterion) => subCriterion.id))

		for (const subCriterion of criterion.subCriteria) {
			if (!applicableSubCriterionIds.has(subCriterion.id)) {
				row[subCriterion.id] = 0
				continue
			}

			const rawValue = scores[contestant.id]?.[subCriterion.id] ?? '0'
			row[subCriterion.id] = round(parseAndClampScore(rawValue, subCriterion.maxScore))
		}
	}

	// ADD BACKWARD COMPATIBILITY FIELDS FOR ADMIN DASHBOARD
	if (criteria.some((c) => c.id === 'legacy-migrated-criterion')) {
		const oldInterviewId = rawCriteria.flatMap((c) => c.subCriteria).find((sc) => !sc.name.toLowerCase().includes('ave') && !sc.name.toLowerCase().includes('gpa') && sc.name.toLowerCase() !== 'noat')?.id
		const oldAveId = rawCriteria.flatMap((c) => c.subCriteria).find((sc) => sc.name.toLowerCase().includes('ave') || sc.name.toLowerCase().includes('gpa'))?.id
		const oldNoatId = rawCriteria.flatMap((c) => c.subCriteria).find((sc) => sc.name.toLowerCase() === 'noat')?.id

		if (oldInterviewId) {
			const contentScore = row['legacy-migrated-interviewContent'] ?? 0
			const commScore = row['legacy-migrated-interviewComm'] ?? 0
			const persScore = row['legacy-migrated-interviewPers'] ?? 0
			const interestScore = row['legacy-migrated-interviewInterest'] ?? 0
			const specialScore = row['legacy-migrated-interviewSpecial'] ?? 0
			row[oldInterviewId] = round(contentScore + commScore + persScore + interestScore + specialScore)
		}

		if (oldAveId && row['legacy-migrated-aveGpa'] !== undefined) {
			row[oldAveId] = row['legacy-migrated-aveGpa']
		}

		if (oldNoatId && row['legacy-migrated-noat'] !== undefined) {
			row[oldNoatId] = row['legacy-migrated-noat']
		}
	}

	return row
}

/**
 * D48 (Phase 6 batch 4; owner 2026-12-03: "Merge per cell"): the cells of a contestant's row that a save sends. The
 * server merges a save cell by cell (D39), so a page loaded earlier that re-saves an entry must not send the cells it
 * did not change: they would put back what it loaded over a later save made elsewhere. Kept: every cell that does not
 * apply to the contestant (0, as before, so a score stored there is cleared), and every other cell whose value differs
 * from `baselineInputs` (what the page last loaded or saved; a cell it never saw counts as 0). With no baseline, the
 * whole row. A legacy 3-field event's summed interview key is part of the row, so it goes whenever its sum changed.
 * `alwaysSend` (D37): the cells a save of the entry still queued on this device sent; that save may land first, so
 * these go too, whatever their value, and this save replaces it in any order. The page adds the cells the judge changed
 * on it since the entry's last confirmed save (D48 final review), even when back at the baseline.
 */
export function buildContestantChanges(contestant: EventContestant, criteria: EventCriterion[], rawCriteria: EventCriterion[], scores: InputScoreMatrix, baselineInputs: Record<string, number> | undefined, alwaysSend: ReadonlySet<string> = new Set()): Record<string, number> {
	const row = buildContestantRow(contestant, criteria, rawCriteria, scores)
	if (!baselineInputs) return row

	const notApplicable = new Set<string>()
	for (const criterion of criteria) {
		const applicable = new Set(applicableSubCriteriaForContestant(criterion, contestant).map((subCriterion) => subCriterion.id))
		for (const subCriterion of criterion.subCriteria) {
			if (!applicable.has(subCriterion.id)) notApplicable.add(subCriterion.id)
		}
	}

	const changes: Record<string, number> = {}
	for (const [cellId, value] of Object.entries(row)) {
		if (notApplicable.has(cellId) || alwaysSend.has(cellId) || value !== Number(baselineInputs[cellId] ?? 0)) changes[cellId] = value
	}
	return changes
}

/** Every contestant's row, in roster order: the `scores` of the save's body. */
export function buildScorePayload(contestants: EventContestant[], criteria: EventCriterion[], rawCriteria: EventCriterion[], scores: InputScoreMatrix): ScoreMatrix {
	const payload: ScoreMatrix = {}

	for (const contestant of contestants) {
		payload[contestant.id] = buildContestantRow(contestant, criteria, rawCriteria, scores)
	}

	return payload
}

/**
 * The save's body (Stage 3, P5/D33): only the contestant being saved; the server keeps the others as they are. Its
 * details go along when there are any, or as an empty object when the judge cleared details that had something at
 * the last save or load (`baselineDetails`, D34). A form that was and is empty sends none, so the stored details
 * are kept (B45): a page open on another device cannot wipe details saved there.
 *
 * D48 (Phase 6 batch 4): with a baseline, the details go only when they differ from it (trimmed), and then all of them,
 * as the server replaces them together; the same details are not sent, so details saved since on another device stay.
 * `detailsQueued` (D37): a save of the entry still queued on this device sent details; that save may land first, so
 * this one sends its details too, whatever they are (an empty object clears them). The page also sets it when the judge
 * changed the details on it since the entry's last confirmed save (D48 final review).
 *
 * `participants` (D43): the entry's member names as the page shows them; the server moves each cell to its person
 * when the team changed after the page opened.
 */
export function buildSaveRequest(contestantId: string, scores: ScoreMatrix, contestantDetails: InputContestantDetailsMap, baselineDetails?: InputContestantDetailsMap[string], detailsQueued = false, participants?: string[]): SubmitScoresRequestBody {
	const details = contestantDetails[contestantId]
	const sent = details ? contestantDetailsPayload(details) : undefined
	const before = baselineDetails ? contestantDetailsPayload(baselineDetails) : undefined
	const changed = sent !== undefined && before !== undefined && DETAIL_KEYS.some((key) => (sent[key] ?? '') !== (before[key] ?? ''))
	const sendDetails = sent !== undefined && (detailsQueued || (before === undefined ? Object.keys(sent).length > 0 : changed))

	return {
		scores: { [contestantId]: scores[contestantId] ?? {} },
		contestantId,
		...(sendDetails ? { contestantDetails: { [contestantId]: sent } } : {}),
		...(participants && participants.length > 0 ? { participants } : {}),
	}
}
