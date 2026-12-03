// Phase 6 batch 3 (D41, D51, D59; owner 2026-12-03: "Refuse, name the rows"). A save that cleared or repeated a name
// used to drop that row, with every judge's scores for it (the server and the rating sheet skip blank names; the rating
// sheet also drops repeated ones). These checks name such rows so the save can be refused before anything is sent.
// Type imports only: the tests load this file directly.

import type { AdminEventEditorInput, EventScorer } from '@/lib/types'

export type NameRow = { id?: string; name: string }

// Names are compared as the server stores them (lib/storage-db.ts compactWhitespace, then case-insensitively).
function compact(value: unknown): string {
	return String(value ?? '')
		.replace(/\s+/g, ' ')
		.trim()
}

function plural(label: string): string {
	return label.endsWith('y') ? `${label.slice(0, -1)}ies` : `${label}s`
}

function listNumbers(numbers: number[]): string {
	return numbers.length <= 1 ? String(numbers[0] ?? '') : `${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`
}

function blankRowProblems(label: string, rows: NameRow[], saved: ReadonlyMap<string, string>, blankNewRows: 'skip' | 'refuse'): string[] {
	const problems: string[] = []
	rows.forEach((row, index) => {
		if (compact(row?.name).length > 0) return
		const savedName = row?.id ? compact(saved.get(row.id)) : ''
		if (savedName.length > 0) {
			problems.push(`${label} ${index + 1} has no name (saved as "${savedName}").`)
		} else if (blankNewRows === 'refuse') {
			problems.push(`${label} ${index + 1} has no name.`)
		}
	})
	return problems
}

function duplicateNameProblems(label: string, rows: NameRow[]): string[] {
	const groups = new Map<string, { name: string; numbers: number[] }>()
	rows.forEach((row, index) => {
		const name = compact(row?.name)
		if (name.length === 0) return
		const key = name.toLowerCase()
		const group = groups.get(key)
		if (group) group.numbers.push(index + 1)
		else groups.set(key, { name, numbers: [index + 1] })
	})
	return [...groups.values()].filter((group) => group.numbers.length > 1).map((group) => `${plural(label)} ${listNumbers(group.numbers)} have the same name, "${group.name}".`)
}

/** Rows numbered from 1 as shown. A blank row the event has saved is always named; a blank new row only with 'refuse'. */
export function nameProblems(label: string, rows: NameRow[], saved: ReadonlyMap<string, string>, blankNewRows: 'skip' | 'refuse'): string[] {
	return [...blankRowProblems(label, rows, saved, blankNewRows), ...duplicateNameProblems(label, rows)]
}

/** The published-event editor: judges, entries, criteria and sub-criteria, in the order they are shown. */
export function editorNameProblems(event: Pick<EventScorer, 'judges' | 'contestants' | 'criteria'>, draft: Pick<AdminEventEditorInput, 'judges' | 'contestants' | 'criteria'>): string[] {
	const savedJudges = new Map(event.judges.map((judge) => [judge.id, judge.name]))
	const savedEntries = new Map(event.contestants.map((contestant) => [contestant.id, contestant.name]))
	const savedCriteria = new Map(event.criteria.map((criterion) => [criterion.id, criterion.name]))
	const savedSubCriteria = new Map(event.criteria.flatMap((criterion) => criterion.subCriteria.map((subCriterion) => [subCriterion.id, subCriterion.name] as const)))

	const problems = [...nameProblems('Judge', draft.judges ?? [], savedJudges, 'refuse'), ...nameProblems('Entry', draft.contestants ?? [], savedEntries, 'refuse')]
	;(draft.criteria ?? []).forEach((criterion, index) => {
		problems.push(...blankRowProblems('Criterion', [criterion], savedCriteria, 'refuse').map((problem) => problem.replace(/^Criterion 1 /, `Criterion ${index + 1} `)))
		problems.push(...blankRowProblems(`Criterion ${index + 1}, sub-criterion`, criterion.subCriteria ?? [], savedSubCriteria, 'refuse'))
	})
	return problems
}

/** The message shown instead of saving. */
export function nameRefusal(problems: string[]): string {
	return `Nothing was saved. ${problems.join(' ')} Give each one a name, or remove it, then save again.`
}
