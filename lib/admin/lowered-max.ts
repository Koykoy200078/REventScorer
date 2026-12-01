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
	// Stage 4 review: the editor sends member rows 2..N without ids (D39 keeps their ids by name), so a part sent without
	// an id is matched by its name.
	const nameKey = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase()
	const newPartsByName = new Map<string, { name: string; maxScore: number }>()
	for (const criterion of editor.criteria) {
		for (const subCriterion of criterion.subCriteria) {
			const part = { name: subCriterion.name, maxScore: Number(subCriterion.maxScore) }
			if (typeof subCriterion.id === 'string' && subCriterion.id) newParts.set(subCriterion.id, part)
			else newPartsByName.set(nameKey(subCriterion.name), part)
		}
	}
	const storedNames = new Map(event.criteria.flatMap((criterion) => criterion.subCriteria.map((subCriterion) => [subCriterion.id, subCriterion.name] as const)))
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
				const part = newParts.get(partId) ?? newPartsByName.get(nameKey(storedNames.get(partId) ?? ''))
				const score = Number(row[partId])
				if (!part || !Number.isFinite(part.maxScore) || !Number.isFinite(score) || score <= part.maxScore) continue
				found.push({ judgeName, contestantName, partName: part.name, score, newMax: part.maxScore })
			}
		}
	}
	return found
}
