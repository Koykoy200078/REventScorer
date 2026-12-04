// D40 (owner 2026-11-26): the one rule for member rows, used by the server, scoring, the judge page and the admin
// editor. A criterion row is a member row when its name has " - " and the label before it ends in a number
// ("Student 2 - Delivery", "Day 2 - Talk"). An en dash, an em dash or a hyphen without spaces does not count: those
// rows are ordinary rows everywhere. This is the rule the server, scoring and the judge page have always used; the
// admin editor used a looser one and rewrote such rows. A leaf module: no imports.

const SEPARATOR = ' - '

/** The label before " - " and the wording after it; a name without " - " is the "Individual" label's whole wording. */
export function splitMemberRowName(name: string): { memberLabel: string; displayName: string } {
	const separatorIndex = name.indexOf(SEPARATOR)
	if (separatorIndex === -1) {
		return { memberLabel: 'Individual', displayName: name }
	}

	const memberLabel = name.slice(0, separatorIndex).trim()
	const displayName = name.slice(separatorIndex + SEPARATOR.length).trim()
	return { memberLabel: memberLabel || 'Individual', displayName: displayName || name }
}

/** The member number a label ends with ("Student 2" -> 2), or null. */
export function memberIndexFromLabel(memberLabel: string): number | null {
	const match = memberLabel.match(/(\d+)\s*$/)
	if (!match) {
		return null
	}

	const index = Number.parseInt(match[1], 10)
	return Number.isFinite(index) && index > 0 ? index : null
}

export function isMemberRowName(name: string): boolean {
	return memberIndexFromLabel(splitMemberRowName(name).memberLabel) !== null && name.includes(SEPARATOR)
}

const compact = (value: string) => value.trim().replace(/\s+/g, ' ')

export function isIndividualPresentationName(name: string): boolean {
	return compact(name).toLowerCase() === 'individual presentation'
}

/**
 * The member number of a row written like a member row with another separator: an en or em dash, a hyphen with or
 * without spaces, or a colon ("Student 2 – X", "Student 2-X", "P2: X"). The label is letters (spaces, "." and "#"
 * allowed) followed by a number, so "Time (3–5 min)" is not one.
 */
function lookAlikeMemberIndex(name: string): number | null {
	const match = compact(name).match(/^\p{L}[\p{L} .#]*?\s?(\d+)\s?[-\u2013\u2014:]\s?\S/u)
	const index = match ? Number.parseInt(match[1], 10) : 0
	return index > 0 ? index : null
}

/**
 * D63/B101 (owner 2026-12-04 "Leave them as written"): a row that already looks numbered: a member row, a row written
 * like one with another separator for any member ("Student 1 – X", "P2: X"), or a row led by a bare number and a
 * separator with a space after it ("1 – X", "#2 – X", "1: X", but not "5-minute pitch" or "10:30 session"). A criterion with such a row is never expanded or prefixed per member: its rows stay as written, scored once
 * per team.
 */
export function looksNumberedRow(name: string): boolean {
	const compacted = compact(name)
	return isMemberRowName(compacted) || lookAlikeMemberIndex(compacted) !== null || /^#?\s?\d+\s?[-\u2013\u2014:]\s\S/u.test(compacted)
}

/**
 * Review round 3 H1 (D60): whether an "Individual Presentation" criterion of plain rows is expanded per member (member
 * 1 keeping the rows' ids). The admin editor asks this about the rows it sends and the server about the rows it
 * receives, with the same team size, so the two always agree (they used to decide differently, and the server's
 * expansion drops ids). Not expanded when any row already looks numbered (D63): expanded, such a row would count for
 * member 1 (D58) or get doubled wording.
 */
export function shouldExpandIndividualPresentation(criterionName: string, rowNames: string[], memberCount: number): boolean {
	if (!isIndividualPresentationName(criterionName) || memberCount <= 1) {
		return false
	}
	return !rowNames.some(looksNumberedRow)
}

/** The label without its number: "Student 2" -> "Student", "Day 2" -> "Day", "2" -> "". */
export function memberLabelWord(memberLabel: string): string {
	return memberLabel.replace(/\s*\d+\s*$/, '').trim()
}

const nameKey = (name: string) => compact(name).toLowerCase()

/**
 * D43 (owner 2026-12-04 "Scores follow the person"): where each member of a team's old list sits in its new list, by
 * name (spacing and letter case ignored): old member number (from 1) to new member number, or null when the member is
 * no longer on the list. Position counts only when nothing was added, removed or moved (same length, every name still
 * there in its place): a name changed there is the same person renamed. Empty when either list is empty: with no names
 * to follow, rows stay by position.
 */
export function memberIndexMap(oldNames: string[], newNames: string[]): Map<number, number | null> {
	const moves = new Map<number, number | null>()
	if (oldNames.length === 0 || newNames.length === 0) return moves

	const newIndexByName = new Map<string, number>()
	newNames.forEach((name, index) => {
		if (!newIndexByName.has(nameKey(name))) newIndexByName.set(nameKey(name), index + 1)
	})
	const matched = oldNames.map((name) => newIndexByName.get(nameKey(name)) ?? null)
	const inPlace = oldNames.length === newNames.length && matched.every((newIndex, index) => newIndex === null || newIndex === index + 1)
	matched.forEach((newIndex, index) => moves.set(index + 1, newIndex ?? (inPlace ? index + 1 : null)))
	return moves
}

/** The row of member `memberIndex` with the same label word and wording as `rowName` (letter case ignored). */
export function sameRowForMember<T extends { name: string }>(rows: T[], rowName: string, memberIndex: number): T | undefined {
	const { memberLabel, displayName } = splitMemberRowName(compact(rowName))
	const word = memberLabelWord(memberLabel).toLowerCase()
	const wording = displayName.toLowerCase()
	return rows.find((row) => {
		if (!isMemberRowName(compact(row.name))) return false
		const split = splitMemberRowName(compact(row.name))
		return memberIndexFromLabel(split.memberLabel) === memberIndex && memberLabelWord(split.memberLabel).toLowerCase() === word && split.displayName.toLowerCase() === wording
	})
}

/**
 * D43 (owner 2026-12-04 "Move it to the person"): the cells a judge page sent for one entry, moved to the members as the
 * team is now. `shownNames` is the team the page showed (it never re-reads the event): each member row's cell goes to
 * that person's row of the same wording in its criterion, and a person no longer on the team loses it. `moved` says the
 * team changed since the page opened. A page that sent no names (older code) is taken as current.
 */
export function moveCellsToCurrentMembers(
	criteria: Array<{ subCriteria: Array<{ id: string; name: string }> }>,
	cells: Record<string, unknown>,
	shownNames: string[],
	currentNames: string[],
): { cells: Record<string, unknown>; moved: boolean } {
	const changed = shownNames.length > 0 && currentNames.length > 0 && (shownNames.length !== currentNames.length || shownNames.some((name, index) => nameKey(name) !== nameKey(currentNames[index])))
	if (!changed) return { cells, moved: false }

	const moves = memberIndexMap(shownNames, currentNames)
	const rowsById = new Map(criteria.flatMap((criterion) => criterion.subCriteria.map((row) => [row.id, { row, criterion }] as const)))
	const kept: Record<string, unknown> = {}
	const movedCells: Array<[string, unknown]> = []
	for (const [id, value] of Object.entries(cells)) {
		const found = rowsById.get(id)
		const name = found ? compact(found.row.name) : ''
		const memberIndex = found && isMemberRowName(name) ? memberIndexFromLabel(splitMemberRowName(name).memberLabel) : null
		if (!found || memberIndex === null) {
			kept[id] = value
			continue
		}
		// A row past the team the page showed was not that team's: the page sends it as 0 (D48), and since the change it
		// may hold the score of a member the editor moved there.
		if (!moves.has(memberIndex)) continue
		const newIndex = moves.get(memberIndex) ?? null
		if (newIndex === null) continue
		if (newIndex === memberIndex) {
			kept[id] = value
			continue
		}
		const target = sameRowForMember(found.criterion.subCriteria, name, newIndex)
		if (target) movedCells.push([target.id, value])
	}
	// A member who moved takes their row over a cell sent for whoever sat there before.
	for (const [id, value] of movedCells) kept[id] = value
	return { cells: kept, moved: true }
}

// D39: an admin save (Edit After Publish, the rating sheet) may send a sub-criterion without its id, or with an id
// this event does not know: the editor sends member rows 2..N without ids, the rating sheet sends no ids at all.
// A row that is still there keeps its existing id, so a judge page opened before the save (judge pages never
// re-fetch) keeps saving to the right cells: by exact name, or, for member rows renamed through member 1 (D27:
// "Student 1 - X" keeps its id and becomes "Student 1 - Y"), "<label> - <old wording>". Each existing id is used at
// most once; ids the payload already gives for this criterion are claimed first. Used by the server's save and by the
// admin's lowered-maximum check (lib/admin/lowered-max.ts), so both give a row the same id.
// D62 (owner 2026-12-04 "Stay with the row"): a row of member 2 or more follows member 1's row before its exact name,
// so retyping wordings (swapping two rows, say) only renames the rows and every member's scores stay on them.
export function reuseSubCriterionIds(subCriteria: Array<{ id?: string; name: string }>, previous: Array<{ id: string; name: string }>): Array<string | undefined> {
	const previousIds = new Set(previous.map((sub) => sub.id))
	const chosen = subCriteria.map((sub) => (sub.id && previousIds.has(sub.id) ? sub.id : undefined))
	const claimed = new Set(chosen.filter((id): id is string => Boolean(id)))
	const renamedWordings = new Map<string, string>()
	subCriteria.forEach((sub, index) => {
		const keptId = chosen[index]
		const { memberLabel, displayName } = splitMemberRowName(sub.name)
		if (!keptId || memberIndexFromLabel(memberLabel) !== 1) {
			return
		}
		const old = previous.find((candidate) => candidate.id === keptId)
		const oldWording = old ? splitMemberRowName(old.name).displayName : ''
		if (oldWording && oldWording.toLowerCase() !== displayName.toLowerCase()) {
			renamedWordings.set(displayName.toLowerCase(), oldWording)
		}
	})
	// Exact name first, then the same name in other letter case (review F4: a case-only rename keeps the ids).
	const take = (name: string): string | undefined => {
		const match =
			previous.find((candidate) => !claimed.has(candidate.id) && candidate.name === name) ??
			previous.find((candidate) => !claimed.has(candidate.id) && candidate.name.toLowerCase() === name.toLowerCase())
		if (match) {
			claimed.add(match.id)
		}
		return match?.id
	}
	return subCriteria.map((sub, index) => {
		if (chosen[index]) {
			return chosen[index]
		}
		const { memberLabel, displayName } = splitMemberRowName(sub.name)
		const memberIndex = memberIndexFromLabel(memberLabel)
		const oldWording = memberIndex !== null ? renamedWordings.get(displayName.toLowerCase()) : undefined
		const followed = oldWording && memberIndex !== null && memberIndex >= 2 ? take(`${memberLabel} - ${oldWording}`) : undefined
		if (followed) {
			return followed
		}
		const byName = take(sub.name)
		if (byName) {
			return byName
		}
		const renamed = oldWording ? take(`${memberLabel} - ${oldWording}`) : undefined
		// Review F1: rows expanded per member from plain rows ("Delivery" -> "Student 1 - Delivery") give member 1 the
		// plain row's id, so its scores and an open judge page's cells follow it.
		return renamed ?? (memberIndex === 1 ? take(displayName) : undefined)
	})
}
