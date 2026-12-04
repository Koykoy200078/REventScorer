import { reuseSubCriterionIds } from '@/lib/member-rows'
import type { AdminEventEditorInput, EventScorer } from '@/lib/types'

export interface ScoreAboveNewMaximum {
	judgeName: string
	contestantName: string
	partName: string
	score: number
	newMax: number
}

/**
 * D9 (Stage 4): the saved scores an editor save (Edit After Publish or Update Rating Sheet) puts above a lowered
 * maximum. Parts are matched by id (the editor and the rating sheet send the ids they keep, D39/D17); a part, judge or
 * entry the save removes is not listed. In judge, entry and part order, with the names the save gives them. Such a
 * score then counts as the new maximum, so the admin is asked first.
 */
export function scoresAboveNewMaximum(event: EventScorer, editor: AdminEventEditorInput): ScoreAboveNewMaximum[] {
	const newParts = new Map<string, { name: string; maxScore: number }>()
	// Stage 4 review, D62: the editor sends member rows 2..N without ids, so each part gets the id the save will give it
	// (lib/member-rows.ts reuseSubCriterionIds, under the stored criterion matched by id, else by name, as the server
	// does), or the id it was sent with.
	const compact = (name: string) => name.trim().replace(/\s+/g, ' ')
	const storedById = new Map(event.criteria.map((criterion) => [criterion.id, criterion]))
	const claimedCriteria = new Set(editor.criteria.map((criterion) => (typeof criterion.id === 'string' ? criterion.id : '')).filter((id) => storedById.has(id)))
	for (const criterion of editor.criteria) {
		const name = compact(String(criterion.name ?? ''))
		let stored = typeof criterion.id === 'string' ? storedById.get(criterion.id) : undefined
		if (!stored) {
			stored =
				event.criteria.find((candidate) => !claimedCriteria.has(candidate.id) && candidate.name === name) ??
				event.criteria.find((candidate) => !claimedCriteria.has(candidate.id) && candidate.name.toLowerCase() === name.toLowerCase())
			if (stored) claimedCriteria.add(stored.id)
		}
		const sent = criterion.subCriteria.map((subCriterion) => ({ id: typeof subCriterion.id === 'string' && subCriterion.id ? subCriterion.id : undefined, name: compact(String(subCriterion.name ?? '')) }))
		const ids = reuseSubCriterionIds(sent, stored?.subCriteria ?? [])
		criterion.subCriteria.forEach((subCriterion, index) => {
			const id = ids[index] ?? sent[index].id
			if (id) newParts.set(id, { name: subCriterion.name, maxScore: Number(subCriterion.maxScore) })
		})
	}
	const keptJudges = new Map(editor.judges.filter((judge) => judge.id).map((judge) => [String(judge.id), judge.name]))
	const keptContestants = new Map(editor.contestants.filter((contestant) => contestant.id).map((contestant) => [String(contestant.id), contestant.name]))
	const partOrder = event.criteria.flatMap((criterion) => criterion.subCriteria.map((subCriterion) => subCriterion.id))

	const found: ScoreAboveNewMaximum[] = []
	for (const judge of event.judges) {
		const judgeName = keptJudges.get(judge.id)
		const submission = event.submissions.find((candidate) => candidate.judgeId === judge.id)
		if (judgeName === undefined || !submission) continue
		for (const contestant of event.contestants) {
			const contestantName = keptContestants.get(contestant.id)
			const row = submission.scores[contestant.id]
			if (contestantName === undefined || !row) continue
			for (const partId of partOrder) {
				const part = newParts.get(partId)
				const score = Number(row[partId])
				if (!part || !Number.isFinite(part.maxScore) || !Number.isFinite(score) || score <= part.maxScore) continue
				found.push({ judgeName, contestantName, partName: part.name, score, newMax: part.maxScore })
			}
		}
	}
	return found
}
