// D48 final review (Phase 6 batch 4): a judge save sends only the cells changed on its page (owner, D48: "Merge per
// cell"), judged against what the page last knew. A cell changed and then set back to that value would be left out,
// though the server may hold another device's value of it by now, and the page would say Saved. These marks keep the
// cells, and the details, that the judge changed on this page since its last confirmed save of each entry; a save
// sends them whatever their value. No imports, so tests can load it directly.

const DETAILS = '#details'

export class EditMarks {
	#seq = 0
	#byContestant = new Map<string, Map<string, number>>()

	#mark(contestantId: string, key: string): void {
		this.#seq += 1
		const marks = this.#byContestant.get(contestantId) ?? new Map<string, number>()
		marks.set(key, this.#seq)
		this.#byContestant.set(contestantId, marks)
	}

	/** The judge changed this cell (a sub-criterion id) of this entry. */
	markCell(contestantId: string, subCriterionId: string): void {
		this.#mark(contestantId, subCriterionId)
	}

	/** The judge changed a detail (strand, remark or additional info) of this entry. */
	markDetails(contestantId: string): void {
		this.#mark(contestantId, DETAILS)
	}

	/** The cells of this entry changed since its last confirmed save. */
	cells(contestantId: string): string[] {
		return [...(this.#byContestant.get(contestantId)?.keys() ?? [])].filter((key) => key !== DETAILS)
	}

	/** Whether the details of this entry changed since its last confirmed save. */
	detailsChanged(contestantId: string): boolean {
		return this.#byContestant.get(contestantId)?.has(DETAILS) ?? false
	}

	/** The marks of an entry as they are when its save is built, for `clearSent` once the save is confirmed. */
	snapshot(contestantId: string): ReadonlyMap<string, number> {
		return new Map(this.#byContestant.get(contestantId) ?? [])
	}

	/** Clears the marks a confirmed save carried; one changed again while the save was on its way stays. */
	clearSent(contestantId: string, sent: ReadonlyMap<string, number>): void {
		const marks = this.#byContestant.get(contestantId)
		if (!marks) return
		for (const [key, seq] of sent) {
			if (marks.get(key) === seq) marks.delete(key)
		}
		if (marks.size === 0) this.#byContestant.delete(contestantId)
	}

	/** Clears every mark of an entry (its form was replaced by a newer save). */
	clear(contestantId: string): void {
		this.#byContestant.delete(contestantId)
	}
}
