'use client'

import { useState, useEffect, useId, useRef, Suspense } from 'react'
import { useSearchParams } from 'next/navigation'

import { buildDirectRatingCriteriaFromConfig, DIRECT_RATING_TRACK_STRAND_OPTION_GROUPS, normalizeDirectRatingConfig, RATING_SHEET_PARTS_UNMATCHED, withLoadedSubCriterionIds } from '@/lib/direct-rating-config'
import { DEFAULT_RUBRIC_LEGEND } from '@/lib/rubric-legend'
import { scoresDroppedByEditorSave } from '@/lib/admin/judges'
import { nameProblems, nameRefusal } from '@/lib/admin/name-check'
import { scoresAboveNewMaximum, type ScoreAboveNewMaximum } from '@/lib/admin/lowered-max'
import { LoweredMaximumList } from '@/components/admin/lowered-max-list'
import { afterRemovingEntry, assignmentFromSlots, planUpdate, rangeTextFor, type Assignment } from '@/lib/rating-sheet/assignments'
import type { AdminEventEditorInput, ContestantInput, CreateEventResponse, DirectRatingConfig, EventScorer, JudgeBreakdown, JudgeInput, EventProgramTag } from '@/lib/types'
import { buttonClassName } from '@/components/ui/button'
import Dialog from '@/components/ui/dialog'
import LeaveGuard, { useFormChanges } from '@/components/leave-guard'
import { BODY_SM, BOX, BOX_SKY, CHECKBOX, CHIP_EMERALD, CHIP_NEUTRAL, CHIP_SKY_XS, DIALOG_TEXT, ERROR_BOX, ERROR_TEXT, EYEBROW, FIELD, FIELD_MONO, FIELD_STRONG, GROUP_BOX, H1, H2, H3, HELP, LABEL, LABEL_SM, LEDE, LINK, LIST_BOX, OPTION_ROW, PANEL, PANEL_SKY, TABLE_SHELL, TBODY_ROW, TEXT_EMERALD, TEXT_MUTED, THEAD_ROW, TH_FIRST, TH_LAST, TOGGLE_ON, WELL, WELL_SKY } from '@/components/ui/form-styles'
import { onPageOrigin } from '@/lib/create/page-origin'
import { answerError, readJsonObject } from '@/lib/read-json'
import { cx } from '@/lib/ui/cx'

type JudgeDraft = {
	id: string
	name: string
	email: string
	assignedRange?: string
}

function isNumberInRange(num: number, rangeStr: string): boolean {
	if (!rangeStr || !rangeStr.trim()) return true
	const parts = rangeStr.split(',')
	for (const part of parts) {
		const p = part.trim()
		if (!p) continue
		if (p.includes('-')) {
			const [startStr, endStr] = p.split('-')
			const start = parseInt(startStr.trim(), 10)
			const end = parseInt(endStr.trim(), 10)
			if (!isNaN(start) && !isNaN(end) && num >= start && num <= end) return true
			if (!isNaN(start) && isNaN(end) && num >= start) return true
		} else {
			const exact = parseInt(p, 10)
			if (!isNaN(exact) && exact === num) return true
		}
	}
	return false
}

type RatingEntry = {
	id: string
	name: string
	noatScore: string
	academicTrack?: string
	laptopAvailable?: string
	programTag?: EventProgramTag | null
}

type CreateEventApiResponse = CreateEventResponse & {
	error?: string
}

type ImportRecord = {
	last_first_name?: string
	first_name?: string
	last_name?: string
	noat_score?: string | number
	program_applied_for?: string
	academic_track?: string
	laptop_available?: string
}

function inferProgramTagFromString(programAppliedFor: string): EventProgramTag | null {
	const upper = programAppliedFor.toUpperCase()
	if (upper.includes('BSINT')) return 'BSINT'
	if (upper.includes('BSCS')) return 'BSCS'
	return null
}

function parseImportRecords(rawJson: string): { records: ImportRecord[]; error: string | null } {
	try {
		const parsed = JSON.parse(rawJson) as unknown
		if (!Array.isArray(parsed)) return { records: [], error: 'JSON must be an array of records.' }
		const records: ImportRecord[] = []
		for (const item of parsed) {
			if (!item || typeof item !== 'object') continue
			const rec = item as Record<string, unknown>
			records.push({
				last_first_name: typeof rec.last_first_name === 'string' ? rec.last_first_name : undefined,
				first_name: typeof rec.first_name === 'string' ? rec.first_name : undefined,
				last_name: typeof rec.last_name === 'string' ? rec.last_name : undefined,
				noat_score: typeof rec.noat_score === 'string' || typeof rec.noat_score === 'number' ? rec.noat_score : undefined,
				program_applied_for: typeof rec.program_applied_for === 'string' ? rec.program_applied_for : undefined,
				academic_track: typeof rec.academic_track === 'string' ? rec.academic_track : undefined,
				laptop_available: typeof rec.laptop_available === 'string' ? rec.laptop_available : undefined,
			})
		}
		return { records, error: null }
	} catch {
		return { records: [], error: 'Invalid JSON.' }
	}
}

function localId(): string {
	return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `id-${Math.random().toString(36).slice(2)}`
}

function createEntry(): RatingEntry {
	return {
		id: localId(),
		name: '',
		noatScore: '',
	}
}

function createEntryWithName(name: string): RatingEntry {
	return {
		...createEntry(),
		name,
	}
}

function createJudge(): JudgeDraft {
	return {
		id: localId(),
		name: '',
		email: '',
		assignedRange: '',
	}
}

function entriesFromNewLines(value: string): string[] {
	return value
		.split(/\r?\n/)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
}

function buildContestantsPayload(entries: RatingEntry[]): (ContestantInput & { id?: string })[] {
	const uniqueContestantNames = new Set<string>()
	const contestants: (ContestantInput & { id?: string })[] = []

	for (const entry of entries) {
		const name = entry.name.trim()
		if (!name) {
			continue
		}

		const nameKey = name.toLowerCase()
		if (uniqueContestantNames.has(nameKey)) {
			continue
		}

		uniqueContestantNames.add(nameKey)
		const parsedNoat = Number.parseFloat(entry.noatScore)
		const noatScore = Number.isFinite(parsedNoat) && parsedNoat >= 0 ? Math.round(parsedNoat * 1000) / 1000 : undefined
		contestants.push({
			id: entry.id,
			name,
			entryType: 'individual',
			...(noatScore !== undefined ? { noatScore } : {}),
			academicTrack: entry.academicTrack,
			laptopAvailable: entry.laptopAvailable,
			programTag: entry.programTag,
		})
	}

	return contestants
}

function buildJudgesPayload(judges: JudgeDraft[]): (JudgeInput & { id?: string })[] {
	const uniqueJudgeNames = new Set<string>()
	const normalizedJudges: (JudgeInput & { id?: string })[] = []

	for (const judge of judges) {
		const name = judge.name.trim()
		if (!name) {
			continue
		}

		const nameKey = name.toLowerCase()
		if (uniqueJudgeNames.has(nameKey)) {
			continue
		}

		uniqueJudgeNames.add(nameKey)
		const email = judge.email.trim()

		normalizedJudges.push({
			id: judge.id,
			name,
			...(email ? { email } : {}),
		})
	}

	return normalizedJudges
}

function dateDisplay(iso: string): string {
	return new Intl.DateTimeFormat('en-US', {
		dateStyle: 'medium',
		timeStyle: 'short',
	}).format(new Date(iso))
}

export function RatingSheet() {
	// B63: leaving with changes asks first.
	const formChanges = useFormChanges()
	const searchParams = useSearchParams()
	const editEventId = searchParams.get('editEventId')

	const errorRef = useRef<HTMLDivElement>(null)
	
	const [entries, setEntries] = useState<RatingEntry[]>(() => [createEntry()])
	const [title, setTitle] = useState('Direct Rating Sheet')
	const [description, setDescription] = useState('Final Rating is auto-computed from AVE/GPA, NOAT, and Interview using admin-configured max scores. Strand alignment bonus is applied to Interview points only.')
	const [directRatingConfig, setDirectRatingConfig] = useState<DirectRatingConfig>(() => normalizeDirectRatingConfig(undefined))
	const [createdBy, setCreatedBy] = useState('')
	const [judges, setJudges] = useState<JudgeDraft[]>(() => [createJudge()])
	const [bulkEnabled, setBulkEnabled] = useState(false)
	const [bulkNamesText, setBulkNamesText] = useState('')
	const [importJsonMode, setImportJsonMode] = useState(false)
	const [importJsonText, setImportJsonText] = useState('')
	const [importParsed, setImportParsed] = useState<ImportRecord[] | null>(null)
	const [importParseError, setImportParseError] = useState<string | null>(null)
	const [isSaving, setIsSaving] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [created, setCreated] = useState<CreateEventResponse | null>(null)
	const [publishedAt, setPublishedAt] = useState<string | null>(null)
	const [copiedValue, setCopiedValue] = useState<string | null>(null)
	const [isLoadingExisting, setIsLoadingExisting] = useState(false)
	// D44: why the event did not load; the form is not shown then.
	const [loadError, setLoadError] = useState<string | null>(null)
	const [isPasswordModalOpen, setIsPasswordModalOpen] = useState(false)
	const [updatePassword, setUpdatePassword] = useState('')
	const [updatePasswordError, setUpdatePasswordError] = useState('')
	const [isVerifyingPassword, setIsVerifyingPassword] = useState(false)
	// Phase 3 Task 13: why the password box is open ('publish' retries the save, 'load' reads the
	// event again: a locked read has no judge emails or links), and a key that re-runs the load.
	const [passwordPurpose, setPasswordPurpose] = useState<'publish' | 'load'>('publish')
	const [loadKey, setLoadKey] = useState(0)
	// True while an edited event was read locked and the form was not filled: publishing then would
	// overwrite the event with an empty form, so it asks to load the event first.
	const [loadedLocked, setLoadedLocked] = useState(false)
	// D47 (owner 2026-11-26): on Update Rating Sheet, the judges of each applicant (null on a new sheet: nothing is
	// scored yet, so typed ranges by row number are fine), the assignment as loaded, and the loaded event for the B56
	// question before an Update takes a judge off an applicant they scored.
	const [assignment, setAssignment] = useState<Assignment | null>(null)
	const [loadedAssignment, setLoadedAssignment] = useState<Assignment>({})
	const [loadedEvent, setLoadedEvent] = useState<{ event: EventScorer; judgeBreakdown: JudgeBreakdown[] } | null>(null)
	// D28 (Stage 4): the definition version an Update is made from.
	const [loadedVersion, setLoadedVersion] = useState<string | undefined>(undefined)
	const [ratingRemovals, setRatingRemovals] = useState<Array<{ judgeName: string; contestantName: string }> | null>(null)
	// Review F5: the admin's answer to the question survives the password box (a 401 retry does not ask again).
	const confirmedRemovalsRef = useRef(false)
	// D9 (Stage 4): the saved scores an Update would put above a lowered maximum, asked about after the removals.
	const [ratingLowered, setRatingLowered] = useState<ScoreAboveNewMaximum[] | null>(null)
	const confirmedLoweredRef = useRef(false)

	useEffect(() => {
		if (!editEventId) return
		let mounted = true
		setIsLoadingExisting(true)
		setLoadError(null)

		// D44: a failed load shows why, and no form: an empty form published over the event would replace its applicants
		// and judges, with every score and judge link.
		fetch(`/api/eventscorer/admin/events/${editEventId}`)
			.then(async (res) => {
				const data = await res.json().catch(() => null)
				if (!res.ok) throw new Error(typeof data?.error === 'string' && data.error ? data.error : `The server answered ${res.status}.`)
				return data
			})
			.then((data: any) => {
				if (!mounted) return
				if (data && data.judgeLinksLocked === true) {
					setLoadedLocked(true)
					setPasswordPurpose('load')
					setIsPasswordModalOpen(true)
					return
				}
				if (!data || !data.event) {
					setLoadError('The answer did not contain the rating sheet.')
					return
				}
				if (data && data.event) {
					setLoadedLocked(false)
					const ev = data.event
					setTitle(ev.title || 'Direct Rating Sheet')
					setDescription(ev.description || '')
					setCreatedBy(ev.createdBy || '')
					if (ev.directRatingConfig) {
						setDirectRatingConfig(normalizeDirectRatingConfig(ev.directRatingConfig))
					}
					const loadedEntryIds: string[] = (ev.contestants ?? []).map((c: any) => String(c.id))
					const loadedJudgeIds: string[] = (ev.judges ?? []).map((j: any) => String(j.id))
					const loadedAssignmentValue = assignmentFromSlots(loadedEntryIds, loadedJudgeIds, ev.presentationSlots ?? [])
					setAssignment(loadedAssignmentValue)
					setLoadedAssignment(loadedAssignmentValue)
					setLoadedEvent({ event: ev, judgeBreakdown: data.compiled?.judgeBreakdown ?? [] })
					setLoadedVersion(typeof ev.definitionVersion === 'string' ? ev.definitionVersion : undefined)
					if (ev.judges && ev.judges.length > 0) {
						setJudges(ev.judges.map((j: any) => ({ id: j.id, name: j.name, email: j.email || '', assignedRange: rangeTextFor(j.id, loadedEntryIds, loadedAssignmentValue) })))
					}
					if (ev.contestants && ev.contestants.length > 0) {
						setEntries(ev.contestants.map((c: any) => {

							return {
								id: c.id || localId(),
								name: c.name,
								// D42 (owner 2026-11-26): the master NOAT counts for every judge, so a blank master stays blank here
								// (it was filled with the judges' average, which an unchanged Update then saved as the master); 0 is a master.
								noatScore: typeof c.noatScore === 'number' && Number.isFinite(c.noatScore) ? String(c.noatScore) : '',
								// D31 (Stage 4): the master fields only. A judge's strand or remark is theirs; shown here, an unchanged Update
								// saved it as the master track and laptop note, which pre-fill every judge's page.
								academicTrack: c.academicTrack || '',
								laptopAvailable: c.laptopAvailable || '',
								programTag: c.programTag || null,
							}
						}))
					}
				}
			})
			.catch((err) => {
				console.error('Failed to load event data', err)
				if (mounted) setLoadError(err instanceof TypeError ? 'The server could not be reached.' : err instanceof Error ? err.message : 'Loading failed.')
			})
			.finally(() => {
				if (mounted) setIsLoadingExisting(false)
			})

		return () => {
			mounted = false
		}
	}, [editEventId, loadKey])

	const totalEntries = entries.length
	const selectedAlignedStrandSet = new Set([...directRatingConfig.strandBonus.singleAlignedStrands, ...directRatingConfig.strandBonus.multiAlignedStrands].map((strand) => strand.toLowerCase()))

	const updateEntry = (id: string, patch: Partial<RatingEntry>) => {
		setEntries((previous) => previous.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)))
	}

	const updateJudge = (id: string, patch: Partial<JudgeDraft>) => {
		setJudges((previous) => previous.map((judge) => (judge.id === id ? { ...judge, ...patch } : judge)))
	}

	const addEntry = () => {
		setEntries((previous) => [...previous, createEntry()])
	}

	const addJudge = () => {
		setJudges((previous) => [...previous, createJudge()])
	}

	const updateDirectMaxScore = (field: keyof DirectRatingConfig['maxScores'], value: string) => {
		const numericValue = Number.parseFloat(value)

		setDirectRatingConfig((previous) => {
			const normalized = normalizeDirectRatingConfig(previous)

			if (!Number.isFinite(numericValue) || numericValue <= 0) {
				return normalized
			}

			return {
				...normalized,
				maxScores: {
					...normalized.maxScores,
					[field]: Math.round(numericValue * 1000) / 1000,
				},
			}
		})
	}

	const updateAlignedBonusPoints = (value: string) => {
		const numericValue = Number.parseFloat(value)

		setDirectRatingConfig((previous) => {
			const normalized = normalizeDirectRatingConfig(previous)

			if (!Number.isFinite(numericValue) || numericValue < 0) {
				return normalized
			}

			return {
				...normalized,
				strandBonus: {
					...normalized.strandBonus,
					singleAlignedBonusPoints: Math.round(numericValue * 1000) / 1000,
					multiAlignedBonusPoints: Math.round(numericValue * 1000) / 1000,
				},
			}
		})
	}

	const toggleAlignedStrand = (strand: string, checked: boolean) => {
		setDirectRatingConfig((previous) => {
			const normalized = normalizeDirectRatingConfig(previous)
			const normalizedStrand = strand.toLowerCase()
			const currentSelections = [...normalized.strandBonus.singleAlignedStrands, ...normalized.strandBonus.multiAlignedStrands]
			const uniqueSelections: string[] = []
			const seen = new Set<string>()

			for (const currentStrand of currentSelections) {
				const currentKey = currentStrand.toLowerCase()
				if (seen.has(currentKey)) {
					continue
				}

				seen.add(currentKey)
				uniqueSelections.push(currentStrand)
			}

			const selectionsWithoutTarget = uniqueSelections.filter((entry) => entry.toLowerCase() !== normalizedStrand)
			const nextSelections = checked ? [...selectionsWithoutTarget, strand] : selectionsWithoutTarget
			const nextSingle = nextSelections.length === 1 ? nextSelections : []
			const nextMulti = nextSelections.length > 1 ? nextSelections : []

			return normalizeDirectRatingConfig(
				{
					...normalized,
					strandBonus: {
						...normalized.strandBonus,
						singleAlignedStrands: nextSingle,
						multiAlignedStrands: nextMulti,
					},
				},
				normalized,
			)
		})
	}

	const addBulkEntries = () => {
		const names = entriesFromNewLines(bulkNamesText)
		if (names.length === 0) {
			return
		}

		setEntries((previous) => {
			const incomingNames = [...names]
			const nextEntries = previous.map((entry) => {
				if (incomingNames.length === 0) {
					return entry
				}

				if (entry.name.trim().length > 0) {
					return entry
				}

				const name = incomingNames.shift()
				if (!name) {
					return entry
				}

				return {
					...entry,
					name,
				}
			})

			if (incomingNames.length === 0) {
				return nextEntries
			}

			return [...nextEntries, ...incomingNames.map((name) => createEntryWithName(name))]
		})
		setBulkNamesText('')
		setBulkEnabled(false)
	}

	const removeEntry = (id: string) => {
		if (entries.length <= 1) {
			return
		}
		const remaining = entries.filter((entry) => entry.id !== id)
		setEntries(remaining)
		if (!assignment) {
			return
		}
		// D47: every remaining applicant keeps its judges (lib/rating-sheet/assignments.ts afterRemovingEntry).
		const { assignment: next, rangeTexts } = afterRemovingEntry(assignment, entries, judges, id)
		setAssignment(next)
		setJudges((previous) => previous.map((judge) => ({ ...judge, assignedRange: rangeTexts[judge.id] ?? judge.assignedRange })))
	}

	const removeJudge = (id: string) => {
		if (judges.length <= 1) {
			return
		}
		setJudges((previous) => previous.filter((judge) => judge.id !== id))
		if (assignment) {
			setAssignment(Object.fromEntries(Object.entries(assignment).map(([entryId, judgeIds]) => [entryId, judgeIds.filter((judgeId) => judgeId !== id)])))
		}
	}

	function handleImportPaste(text: string) {
		setImportJsonText(text)
		setImportParseError(null)
		if (!text.trim()) {
			setImportParsed(null)
			return
		}
		const { records, error: parseError } = parseImportRecords(text)
		if (parseError) {
			setImportParseError(parseError)
			setImportParsed(null)
			return
		}
		if (records.length === 0) {
			setImportParseError('No valid records found in the JSON data.')
			setImportParsed(null)
			return
		}
		setImportParsed(records)
	}

	function parseImportJson(): void {
		handleImportPaste(importJsonText)
	}

	function addEntriesFromImportData(): void {
		if (!importParsed || importParsed.length === 0) {
			return
		}
		const incomingRecords = [...importParsed]
		
		setEntries((previous) => {
			const nextEntries = previous.map((entry) => {
				if (incomingRecords.length === 0 || entry.name.trim().length > 0) return entry
				const rec = incomingRecords.shift()!
				return {
					...entry,
					name: rec.last_first_name?.trim() || '',
					noatScore: rec.noat_score !== undefined ? String(rec.noat_score) : '',
					academicTrack: rec.academic_track?.trim() || undefined,
					laptopAvailable: rec.laptop_available?.trim() || undefined,
					programTag: rec.program_applied_for ? inferProgramTagFromString(rec.program_applied_for) : null,
				}
			})
			
			if (incomingRecords.length === 0) return nextEntries
			
			const newEntries = incomingRecords.map((rec) => ({
				id: localId(),
				name: rec.last_first_name?.trim() || '',
				noatScore: rec.noat_score !== undefined ? String(rec.noat_score) : '',
				academicTrack: rec.academic_track?.trim() || undefined,
				laptopAvailable: rec.laptop_available?.trim() || undefined,
				programTag: rec.program_applied_for ? inferProgramTagFromString(rec.program_applied_for) : null,
			}))
			return [...nextEntries, ...newEntries]
		})
		setImportJsonText('')
		setImportParsed(null)
		setImportParseError(null)
		setImportJsonMode(false)
	}

	async function copyLink(value: string): Promise<void> {
		try {
			if (navigator.clipboard && window.isSecureContext) {
				await navigator.clipboard.writeText(value)
			} else {
				const textArea = document.createElement('textarea')
				textArea.value = value
				textArea.style.position = 'fixed'
				textArea.style.left = '-999999px'
				textArea.style.top = '-999999px'
				document.body.appendChild(textArea)
				textArea.focus()
				textArea.select()
				const success = document.execCommand('copy')
				textArea.remove()
				if (!success) {
					throw new Error('Copy command failed')
				}
			}

			setCopiedValue(value)
			window.setTimeout(() => {
				setCopiedValue((currentValue) => (currentValue === value ? null : currentValue))
			}, 1800)
		} catch (copyError) {
			console.error('Clipboard copy failed:', copyError)
			setCopiedValue(null)
		}
	}

	async function publishRatingSheet({ confirmedRemovals = false, confirmedLowered = false }: { confirmedRemovals?: boolean; confirmedLowered?: boolean } = {}) {
		setError(null)
		if (editEventId && loadedLocked) {
			setPasswordPurpose('load')
			setIsPasswordModalOpen(true)
			return
		}
		// Phase 6 batch 3 (D59, D41; owner 2026-12-03): a cleared or repeated judge or applicant name refuses the save and
		// names the rows. The sheet dropped such rows before sending, so an Update deleted that applicant (its slot and every
		// rating) or that judge (their link). Empty rows the event never had are still skipped.
		const savedEvent = editEventId ? loadedEvent?.event : undefined
		const nameIssues = [
			...nameProblems('Judge', judges, new Map((savedEvent?.judges ?? []).map((judge) => [judge.id, judge.name])), 'skip'),
			...nameProblems('Applicant', entries, new Map((savedEvent?.contestants ?? []).map((contestant) => [contestant.id, contestant.name])), 'skip'),
		]
		if (nameIssues.length > 0) {
			setError(nameRefusal(nameIssues))
			setTimeout(() => errorRef.current?.scrollIntoView({ behavior: 'smooth' }), 100)
			return
		}
		setIsSaving(true)

		const contestants = buildContestantsPayload(entries)
		const normalizedJudges = buildJudgesPayload(judges)

		if (contestants.length < 2) {
			setIsSaving(false)
			setError('At least 2 unique contestant names are required before publishing.')
			setTimeout(() => errorRef.current?.scrollIntoView({ behavior: 'smooth' }), 100)
			return
		}

		if (normalizedJudges.length === 0) {
			setIsSaving(false)
			setError('At least 1 judge name is required before publishing.')
			setTimeout(() => errorRef.current?.scrollIntoView({ behavior: 'smooth' }), 100)
			return
		}

		// D47: an Update keeps each applicant's judges (typed ranges become per-applicant judges); a new sheet maps typed
		// ranges to row numbers as before.
		let updateSlots: Array<{ label: string; contestantId: string; judgeIds: string[] }> | null = null
		if (editEventId && assignment) {
			const { slots, overlaps } = planUpdate(assignment, loadedAssignment, entries, judges, new Set(contestants.map((contestant) => String(contestant.id))), new Set(normalizedJudges.map((judge) => String(judge.id))))
			if (overlaps.length > 0) {
				const names = overlaps[0].judgeIds.map((judgeId) => judges.find((judge) => judge.id === judgeId)?.name || 'Unnamed Judge')
				setIsSaving(false)
				setError(`Overlap detected: Entry ${overlaps[0].position} is assigned to multiple judges (${names.join(', ')}). Ranges should not overlap.`)
				setTimeout(() => errorRef.current?.scrollIntoView({ behavior: 'smooth' }), 100)
				return
			}
			updateSlots = slots
		} else {
			const explicitAssignments: Record<number, string[]> = {}
			for (const judge of judges) {
				if (judge.assignedRange && judge.assignedRange.trim()) {
					for (let i = 1; i <= entries.length; i++) {
						if (isNumberInRange(i, judge.assignedRange)) {
							if (!explicitAssignments[i]) explicitAssignments[i] = []
							explicitAssignments[i].push(judge.name || 'Unnamed Judge')
						}
					}
				}
			}

			for (const [entryStr, judgeNames] of Object.entries(explicitAssignments)) {
				if (judgeNames.length > 1) {
					setIsSaving(false)
					setError(`Overlap detected: Entry ${entryStr} is assigned to multiple judges (${judgeNames.join(', ')}). Ranges should not overlap.`)
					setTimeout(() => errorRef.current?.scrollIntoView({ behavior: 'smooth' }), 100)
					return
				}
			}
		}

		// D17: an Update keeps the ids of the loaded parts, so judge pages opened before it keep saving to them. D46/D49: when
		// the loaded parts can't each be given one of today's seven, the Update would drop their scores, so nothing is sent.
		const builtCriteria = buildDirectRatingCriteriaFromConfig(normalizeDirectRatingConfig(directRatingConfig))
		const criteria = editEventId && loadedEvent ? withLoadedSubCriterionIds(builtCriteria, loadedEvent.event.criteria) : builtCriteria
		if (!criteria) {
			setIsSaving(false)
			setError(RATING_SHEET_PARTS_UNMATCHED)
			setTimeout(() => errorRef.current?.scrollIntoView({ behavior: 'smooth' }), 100)
			return
		}

		const payload = {
			title: title.trim() || 'Direct Rating Sheet',
			description: description.trim(),
			createdBy: createdBy.trim(),
			eventScoringType: 'direct_rating',
			rubricLegend: DEFAULT_RUBRIC_LEGEND,
			showRubricLegend: false,
			directRatingConfig: normalizeDirectRatingConfig(directRatingConfig),
			contestants: contestants,
			judges: normalizedJudges,
			criteria,
			// B130 (Phase 6 batch 4): a blank row sends no applicant, so it gets no slot; the slots count the applicants sent,
			// while the typed ranges still count the rows as shown.
			presentationSlots: updateSlots ?? entries.map((entry, index) => ({ entry, rowNumber: index + 1 })).filter(({ entry }) => entry.name.trim().length > 0).map(({ rowNumber }, slotIndex) => {
				let assignedJudges = judges.filter(j => {
					if (!j.assignedRange || !j.assignedRange.trim()) return true
					return isNumberInRange(rowNumber, j.assignedRange)
				})
				
				if (assignedJudges.length === 0) {
					assignedJudges = judges
				}

				if (editEventId) {
					return {
						label: `Slot ${slotIndex + 1}`,
						contestantIndex: slotIndex,
						judgeIds: assignedJudges.map(j => j.id)
					}
				} else {
					return {
						label: `Slot ${slotIndex + 1}`,
						contestantIndex: slotIndex,
						judgeNames: assignedJudges.map(j => j.name)
					}
				}
			})
		}

		try {
			const method = editEventId ? 'PATCH' : 'POST'
			const url = editEventId ? `/api/eventscorer/admin/events/${editEventId}` : '/api/eventscorer/events'
			
			// D47: before an Update takes a judge off an applicant they scored, ask, as the admin editor does (B56). Review F5:
			// with the judges' figures as they are now, so a judge who scored after the sheet was opened is named too.
			if (editEventId && loadedEvent && (!confirmedRemovals || !confirmedLowered)) {
				const current = (await fetch(`/api/eventscorer/admin/events/${editEventId}`)
					.then((res) => (res.ok ? res.json() : null))
					.catch(() => null)) as { event?: EventScorer; compiled?: { judgeBreakdown?: JudgeBreakdown[] } } | null
				// Phase 6 review: without the latest figures a judge who scored after the sheet was opened would not be asked
				// about, and their score could stop counting; the event version leaves submissions out, so nothing else stops it.
				if (!current?.event || !current.compiled) throw new Error("The judges' latest scores could not be checked, so nothing was saved. Try again.")
				const figures = { event: current.event, judgeBreakdown: current.compiled.judgeBreakdown ?? [] }
				if (!confirmedRemovals) {
					const removals = scoresDroppedByEditorSave(figures.event, figures.judgeBreakdown, payload as unknown as AdminEventEditorInput)
					if (removals.length > 0) {
						setRatingRemovals(removals)
						return
					}
				}
				// D9: then the saved scores a lowered maximum would cap (judges who scored after the sheet was opened included).
				const lowered = scoresAboveNewMaximum(figures.event, payload as unknown as AdminEventEditorInput)
				if (lowered.length > 0) {
					setRatingLowered(lowered)
					return
				}
			}

			const requestBody = editEventId ? { eventEditor: payload, ...(loadedVersion ? { baseVersion: loadedVersion } : {}) } : payload

			const response = await fetch(url, {
				method,
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(requestBody),
			})

			// B88 (Phase 6 batch 4): an answer that is not JSON (a plain "Internal Server Error") no longer shows as a raw
			// "Unexpected token ..." error.
			const body = await readJsonObject(response)

			if (response.status === 401) {
				setPasswordPurpose('publish')
				setIsPasswordModalOpen(true)
				return
			}

			if (!response.ok || !body) {
				const message = answerError(response.status, body, 'Unable to publish rating sheet.')
				// A server failure or an answer that could not be read may come after the sheet was saved.
				const outcomeUnknown = response.status >= 500 || !body
				const note = editEventId ? 'Reload the sheet to see whether the update was saved.' : 'The event may have been created anyway: check the event list before creating it again.'
				throw new Error(outcomeUnknown ? `${message} ${note}` : message)
			}
			const responseData = body as { event?: EventScorer; compiled?: { judgeBreakdown?: JudgeBreakdown[] } }

			if (editEventId) {
				const origin = window.location.origin
				const ev = responseData.event
				// D28: the next Update is made from this saved version.
				setLoadedVersion(typeof ev?.definitionVersion === 'string' ? ev.definitionVersion : undefined)
				// Phase 6 final review: the next Update checks names against the event as saved now, so a row this Update added
				// and the admin then clears is refused, not taken for a new empty row and deleted.
				if (ev) setLoadedEvent({ event: ev, judgeBreakdown: responseData.compiled?.judgeBreakdown ?? [] })
				setCreated({
					eventId: editEventId,
					adminUrl: `${origin}/admin/${editEventId}`,
					judgeLinks: (ev?.judges || []).map((j: any) => ({
						judgeId: j.id,
						judgeName: j.name,
						token: j.token,
						url: `${origin}/judge/${j.token}`
					}))
				})
			} else {
				// LAN names: a new sheet's links use this page's address (scorer.local), as the Create form's do.
				setCreated(onPageOrigin(body as unknown as CreateEventApiResponse, window.location.origin))
			}
			
			setPublishedAt(new Date().toISOString())
			formChanges.markUnchanged()
		} catch (publishError) {
			const errorMessage = publishError instanceof Error ? publishError.message : 'Unable to publish rating sheet.'
			setError(errorMessage)
			setTimeout(() => errorRef.current?.scrollIntoView({ behavior: 'smooth' }), 100)
		} finally {
			setIsSaving(false)
		}
	}

	const passwordRef = useRef<HTMLInputElement>(null)
	const passwordFormId = useId()
	const saveButtonRef = useRef<HTMLButtonElement>(null)
	const cancelPassword = () => {
		setIsPasswordModalOpen(false)
		setUpdatePassword('')
		setUpdatePasswordError('')
		// B68: Save was disabled while its request ran, so it lost the focus; give it back once the box has gone.
		requestAnimationFrame(() => {
			if (document.activeElement === null || document.activeElement === document.body) saveButtonRef.current?.focus()
		})
	}
	const handlePasswordSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
		event.preventDefault()
		if (!updatePassword.trim()) {
			setUpdatePasswordError('Password is required.')
			return
		}
		setIsVerifyingPassword(true)
		setUpdatePasswordError('')
		try {
			const response = await fetch('/api/admin/update-auth', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ password: updatePassword }),
			})
			if (!response.ok) {
				const responseBody = (await response.json().catch(() => null)) as { error?: string } | null
				setUpdatePasswordError(responseBody?.error || 'Incorrect password.')
				return
			}
			setIsPasswordModalOpen(false)
			setUpdatePassword('')
			setUpdatePasswordError('')
			if (passwordPurpose === 'load') {
				setLoadKey((key) => key + 1)
			} else {
				void publishRatingSheet({ confirmedRemovals: confirmedRemovalsRef.current, confirmedLowered: confirmedLoweredRef.current })
			}
		} catch {
			setUpdatePasswordError('Unable to verify password. Try again.')
		} finally {
			setIsVerifyingPassword(false)
		}
	}

	if (isLoadingExisting) {
		return (
			<div className="flex items-center justify-center min-h-[40vh]">
				<p className={LEDE}>Loading existing event data...</p>
			</div>
		)
	}

	// D44: no form for a sheet that did not load.
	if (editEventId && loadError) {
		return (
			<section className='mx-auto w-full max-w-6xl px-4 pt-6 sm:px-8'>
				<div className={PANEL} role='alert'>
					<h1 className={H1}>This rating sheet could not be loaded</h1>
					<p className={cx(LEDE, 'mt-3')}>{loadError} Nothing has been changed. Try again, or go back to the dashboard.</p>
					<button type='button' onClick={() => setLoadKey((key) => key + 1)} className={cx(buttonClassName('admin-primary'), 'mt-4')}>
						Try again
					</button>
				</div>
			</section>
		)
	}

	return (
		<section className='mx-auto w-full max-w-6xl px-4 pt-6 sm:px-8' onInput={formChanges.onInput}>
			<div className={PANEL}>
				<p className={EYEBROW}>Dynamic Event Scorer</p>
				<h1 className={cx(H1, 'mt-2')}>{editEventId ? 'Update Rating Sheet' : 'Create Rating Sheet'}</h1>
				<p className={cx(LEDE, 'mt-3 max-w-3xl')}>Set direct score max values and optional strand bonuses in admin. Judges enter scores and details, and any aligned bonus is applied to Interview before Final Rating is auto-computed.</p>
			</div>

			<div className={cx(PANEL, 'mt-6')}>
				<h2 className={H2}>Publish Settings</h2>
				<div className='mt-4 grid gap-3 sm:grid-cols-2'>
					<label className={LABEL}>
						Rating Sheet Title
						<input value={title} onChange={(event) => setTitle(event.target.value)} placeholder='Direct Rating Sheet' className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
					</label>
					<label className={LABEL}>
						Created By (Optional)
						<input value={createdBy} onChange={(event) => setCreatedBy(event.target.value)} placeholder='Admissions Committee' className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
					</label>
					<label className={cx(LABEL, 'sm:col-span-2')}>
						Description (Optional)
						<textarea
							value={description}
							onChange={(event) => setDescription(event.target.value)}
							rows={2}
							placeholder='Final Rating auto-compute: normalized AVE/GPA, NOAT, Interview, with optional aligned bonus applied to Interview only.'
							className={cx(FIELD, 'mt-2 w-full px-3 py-2')}
						/>
					</label>
				</div>

				<div className={cx(WELL, 'mt-5')}>
					<div className='flex flex-wrap items-center justify-between gap-2'>
						<h3 className={H3}>Direct Rating Defaults</h3>
						<span className={CHIP_EMERALD}>Base Final Rating Scale: 0-100</span>
					</div>
					<p className={cx(HELP, 'mt-1')}>Set max scores per field (default 100). Strand bonus is added to Interview points only (capped by Interview max), then Final Rating is computed as the average percentage.</p>

					<div className='mt-2 grid grid-cols-2 gap-3'>
						<label className={EYEBROW}>
							AVE/GPA Max
							<input type='number' min={1} step='0.01' value={directRatingConfig.maxScores.aveGpa} onChange={(event) => updateDirectMaxScore('aveGpa', event.target.value)} className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
						</label>
						<label className={EYEBROW}>
							NOAT Max
							<input type='number' min={1} step='0.01' value={directRatingConfig.maxScores.noat} onChange={(event) => updateDirectMaxScore('noat', event.target.value)} className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
						</label>
					</div>

					<div className={cx(BOX, 'mt-3')}>
						<p className={cx(EYEBROW, 'mb-2')}>Interview Components Max Scores</p>
						<div className='grid grid-cols-2 gap-3 md:grid-cols-5'>
							<label className={EYEBROW}>
								Content Max
								<input type='number' min={1} step='0.01' value={directRatingConfig.maxScores.interviewContent} onChange={(event) => updateDirectMaxScore('interviewContent', event.target.value)} className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
							</label>
							<label className={EYEBROW}>
								Comm. Skills Max
								<input type='number' min={1} step='0.01' value={directRatingConfig.maxScores.interviewComm} onChange={(event) => updateDirectMaxScore('interviewComm', event.target.value)} className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
							</label>
							<label className={EYEBROW}>
								Personality Max
								<input type='number' min={1} step='0.01' value={directRatingConfig.maxScores.interviewPers} onChange={(event) => updateDirectMaxScore('interviewPers', event.target.value)} className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
							</label>
							<label className={EYEBROW}>
								Interest Max
								<input type='number' min={1} step='0.01' value={directRatingConfig.maxScores.interviewInterest} onChange={(event) => updateDirectMaxScore('interviewInterest', event.target.value)} className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
							</label>
							<label className={EYEBROW}>
								Special Skills Max
								<input type='number' min={1} step='0.01' value={directRatingConfig.maxScores.interviewSpecial} onChange={(event) => updateDirectMaxScore('interviewSpecial', event.target.value)} className={cx(FIELD, 'mt-2 w-full px-3 py-2')} />
							</label>
						</div>
					</div>

					<div className={cx(BOX, 'mt-4')}>
						<div className='flex items-center justify-between gap-2'>
							<p className={EYEBROW}>Aligned Strand Bonus Points</p>
							<input
								type='number'
								min={0}
								step='0.01'
								aria-label='Aligned strand bonus points'
								value={directRatingConfig.strandBonus.singleAlignedBonusPoints}
								onChange={(event) => updateAlignedBonusPoints(event.target.value)}
								className={cx(FIELD_STRONG, 'w-24 text-right px-2 py-1')}
							/>
						</div>
						<p className={cx(HELP, 'mt-1')}>Use one bonus value for both single-aligned and multi-aligned strand matches.</p>
					</div>

					<div className={cx(BOX, 'mt-3')}>
						<div className='flex flex-wrap items-center justify-between gap-2'>
							<p className={EYEBROW}>Aligned Strand Selection</p>
							<span className={CHIP_EMERALD}>Selected: {selectedAlignedStrandSet.size}</span>
						</div>
						<p className={cx(HELP, 'mt-1')}>DepEd has 4 main SHS tracks. Check one or more offered strands/tracks to mark them as aligned. The same bonus value is applied for any aligned match.</p>
						<div className={cx(LIST_BOX, 'mt-2 max-h-44 space-y-2 overflow-y-auto')}>
							{DIRECT_RATING_TRACK_STRAND_OPTION_GROUPS.map((group) => (
								<div key={group.track} className={GROUP_BOX}>
									<p className={cx(EYEBROW, 'px-1')}>{group.track}</p>
									<div className='mt-1 space-y-1'>
										{group.options.map((option) => {
											const indentStyle = option.depth > 0 ? { paddingLeft: `${8 + option.depth * 12}px` } : undefined

											if (option.hasChildren) {
												return (
													<div key={`aligned-${group.track}-${option.value}`} style={indentStyle} className={cx(LABEL_SM, 'px-2 py-1')}>
														{option.label}
													</div>
												)
											}

											const isChecked = selectedAlignedStrandSet.has(option.value.toLowerCase())

											return (
												<label key={`aligned-${group.track}-${option.value}`} style={indentStyle} className={cx(OPTION_ROW, 'flex items-start gap-2')}>
													<input type='checkbox' checked={isChecked} onChange={(event) => toggleAlignedStrand(option.value, event.target.checked)} className={cx(CHECKBOX, 'mt-0.5 h-4 w-4')} />
													<span>{option.label}</span>
												</label>
											)
										})}
									</div>
								</div>
							))}
						</div>
					</div>

					<p className={cx(HELP, 'mt-3')}>Final Rating formula: ((AVE/GPA / Max AVE) x 100 + (NOAT / Max NOAT) x 100 + ((Interview + aligned strand bonus) / Max Interview) x 100) / 3, with Interview capped at its max score.</p>
				</div>

				<div className={cx(WELL, 'mt-5')}>
					<div className='flex flex-wrap items-center justify-between gap-2'>
						<h3 className={H3}>Judges</h3>
						<button type='button' onClick={addJudge} className={buttonClassName('admin-outline', 'xs')}>
							Add Judge
						</button>
					</div>
					<div className='mt-3 space-y-2'>
						{judges.map((judge) => (
							<div key={judge.id} className={`grid gap-2 ${judges.length > 1 ? 'sm:grid-cols-[1fr_1fr_1fr_auto]' : 'sm:grid-cols-[1fr_1fr_auto]'}`}>
								<input
									type='text'
									value={judge.name}
									onChange={(e) => updateJudge(judge.id, { name: e.target.value })}
									placeholder='Judge Name'
									className={cx(FIELD, 'px-3 py-1.5')}
								/>
								<input
									type='email'
									value={judge.email}
									onChange={(e) => updateJudge(judge.id, { email: e.target.value })}
									placeholder='Email (optional)'
									className={cx(FIELD, 'px-3 py-1.5')}
								/>
								{judges.length > 1 ? (
									<input
										type='text'
										value={judge.assignedRange || ''}
										onChange={(e) => updateJudge(judge.id, { assignedRange: e.target.value })}
										placeholder='Entries Range (e.g. 1-25)'
										className={cx(FIELD, 'px-3 py-1.5')}
										title='Specify which entry numbers this judge will rate, separated by commas (e.g., 1-25, 30-50). Leave blank to assign all.'
									/>
								) : null}
								<button type='button' onClick={() => removeJudge(judge.id)} disabled={judges.length <= 1} className={buttonClassName('admin-remove', 'sm')}>
									Remove
								</button>
							</div>
						))}
					</div>
				</div>
			</div>

			<div className={cx(PANEL, 'mt-6')}>
				<div className='flex flex-wrap items-center justify-between gap-3'>
					<h2 className={H2}>Rating Entries</h2>
					<div className='flex flex-wrap items-center gap-2'>
						<span className={CHIP_NEUTRAL}>Total: {totalEntries}</span>
						<button type='button' onClick={addEntry} className={buttonClassName('admin-sky')}>
							Add Row
						</button>
						<button type='button' onClick={() => { setBulkEnabled((current) => !current); setImportJsonMode(false); }} className={bulkEnabled ? TOGGLE_ON : buttonClassName('admin-sky')}>
							{bulkEnabled ? 'Hide Bulk Add' : 'Bulk Add Names'}
						</button>
						<button type='button' onClick={() => { setImportJsonMode((current) => !current); setBulkEnabled(false); }} className={importJsonMode ? TOGGLE_ON : buttonClassName('admin-sky')}>
							{importJsonMode ? 'Hide Import JSON' : 'Import from JSON Data'}
						</button>
					</div>
				</div>

				{bulkEnabled ? (
					<div className={cx(WELL_SKY, 'mt-4')}>
						<label className={EYEBROW}>
							Bulk Names
							<textarea value={bulkNamesText} onChange={(event) => setBulkNamesText(event.target.value)} rows={4} className={cx(FIELD, 'mt-2 w-full px-3 py-2')} placeholder='One student name per line' />
						</label>
						<div className='mt-3 flex flex-wrap gap-2'>
							<button type='button' onClick={addBulkEntries} className={buttonClassName('admin-primary')}>
								Add Names
							</button>
							<button type='button' onClick={() => setBulkNamesText('')} className={buttonClassName('admin-outline')}>
								Clear
							</button>
						</div>
					</div>
				) : null}

				{importJsonMode ? (
					<div className={cx(WELL_SKY, 'mt-4')}>
						<p className={EYEBROW}>Import from JSON Data</p>
						<p className={cx(HELP, 'mt-1')}>Paste the JSON array from your import file. Names, NOAT scores, program tags, academic track, and laptop availability will be auto-imported.</p>
						<textarea
							value={importJsonText}
							onChange={(event) => handleImportPaste(event.target.value)}
							rows={6}
							placeholder='Paste JSON array here, e.g. [{"last_first_name": "...", "noat_score": "20", ...}]'
							className={cx(FIELD_MONO, 'mt-2 w-full px-3 py-2')}
						/>
						{importParseError ? <p className={cx(ERROR_TEXT, 'mt-1')}>{importParseError}</p> : null}
						{importParsed ? (
							<div className={cx(BOX_SKY, 'mt-2')}>
								<p className={LABEL_SM}>{importParsed.length} record{importParsed.length !== 1 ? 's' : ''} parsed</p>
								<div className='mt-1 max-h-32 overflow-y-auto space-y-1'>
									{importParsed.slice(0, 8).map((record, idx) => (
										<p key={idx} className={BODY_SM}>
											{idx + 1}. {record.last_first_name ?? '(no name)'}
											{record.program_applied_for ? <span className={cx(CHIP_SKY_XS, 'ml-2')}>{inferProgramTagFromString(record.program_applied_for) ?? '?'}</span> : null}
											{record.noat_score !== undefined ? <span className={cx(TEXT_EMERALD, 'ml-1')}> · NOAT: {record.noat_score}</span> : null}
											{record.academic_track ? <span className={cx(TEXT_MUTED, 'ml-1 truncate')}> · {record.academic_track.slice(0, 40)}{record.academic_track.length > 40 ? '…' : ''}</span> : null}
										</p>
									))}
									{importParsed.length > 8 ? <p className={HELP}>...and {importParsed.length - 8} more</p> : null}
								</div>
							</div>
						) : null}
						<div className='mt-3 flex flex-wrap gap-2'>
							<button type='button' onClick={parseImportJson} className={buttonClassName('admin-sky')}>
								Parse JSON
							</button>
							{importParsed && importParsed.length > 0 ? (
								<button type='button' onClick={addEntriesFromImportData} className={buttonClassName('admin-primary')}>
									Import {importParsed.length} Entries
								</button>
							) : null}
						</div>
					</div>
				) : null}

				<div className={cx(TABLE_SHELL, 'mt-4 overflow-x-auto')}>
					<table className='w-full border-separate border-spacing-0'>
						<thead>
							<tr className={cx(THEAD_ROW, 'text-left')}>
								<th className={cx(TH_FIRST, 'px-2 py-2')}>Name</th>
								<th className='px-2 py-2'>Academic Track</th>
								<th className='px-2 py-2'>Laptop / Remark</th>
								<th className='px-2 py-2 text-right'>NOAT</th>
								<th className={cx(TH_LAST, 'text-right px-2 py-2')}>Action</th>
							</tr>
						</thead>
						<tbody>
							{entries.map((entry) => (
								<tr key={entry.id} className={TBODY_ROW}>
									<td className='px-2 py-2'>
										<input type='text' value={entry.name} onChange={(event) => updateEntry(entry.id, { name: event.target.value })} className={cx(FIELD, 'min-w-0 w-full px-2 py-2')} placeholder='Student' />
										{entry.programTag ? <span className={cx(CHIP_SKY_XS, 'mt-1 inline-block')}>{entry.programTag}</span> : null}
									</td>
									<td className='px-2 py-2'>
										<input
											type='text'
											value={entry.academicTrack ?? ''}
											onChange={(event) => updateEntry(entry.id, { academicTrack: event.target.value })}
											className={cx(FIELD, 'w-full px-2 py-2')}
											placeholder='Track/Strand'
										/>
									</td>
									<td className='px-2 py-2'>
										<input
											type='text'
											value={entry.laptopAvailable ?? ''}
											onChange={(event) => updateEntry(entry.id, { laptopAvailable: event.target.value })}
											className={cx(FIELD, 'w-full px-2 py-2')}
											placeholder='Remark'
										/>
									</td>
									<td className='px-2 py-2 text-right'>
										<input
											type='number'
											min={0}
											max={directRatingConfig.maxScores.noat}
											step='0.01'
											value={entry.noatScore}
											onChange={(event) => updateEntry(entry.id, { noatScore: event.target.value })}
											className={cx(FIELD, 'w-24 text-right px-2 py-2')}
											placeholder='0'
										/>
									</td>
									<td className='px-2 py-2 text-right'>
										<button type='button' onClick={() => removeEntry(entry.id)} className={buttonClassName('admin-remove', 'xs')} disabled={entries.length <= 1}>
											Remove
										</button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>

				<p className={cx(HELP, 'mt-4')}>Rows are used to build the contestant list when publishing. Optional NOAT values are admin-only and display as read-only on the judge side.</p>

				{error ? <div ref={errorRef} role='alert' className={cx(ERROR_BOX, 'mt-4')}>{error}</div> : <div ref={errorRef} />}

				<div className='mt-4 flex flex-wrap items-center gap-3'>
					<button
						ref={saveButtonRef}
						type='button'
						onClick={() => {
							confirmedRemovalsRef.current = false
							confirmedLoweredRef.current = false
							void publishRatingSheet()
						}}
						disabled={isSaving}
						className={buttonClassName('admin-primary')}>
						{isSaving ? (editEventId ? 'Updating Rating Sheet...' : 'Publishing Rating Sheet...') : (editEventId ? 'Update Rating Sheet and Generate Judge Links' : 'Save Rating Sheet and Generate Judge Links')}
					</button>
				</div>
			</div>

			{created ? (
				<section className={cx(PANEL_SKY, 'mt-6')}>
					<h2 className={H2}>Rating Sheet Published Successfully</h2>
					<p className={cx(LEDE, 'mt-1')}>Share each judge link privately.</p>

					<div className={cx(BOX_SKY, 'mt-4')}>
						<p className={EYEBROW}>Admin Results Page</p>
						<a href={created.adminUrl} className={cx(LINK, 'mt-1 block break-all')}>
							{created.adminUrl}
						</a>
					</div>

					<div className='mt-4 space-y-3'>
						{created.judgeLinks.map((link) => (
							<div key={link.judgeId} className={BOX_SKY}>
								<div className='mb-2 flex items-center justify-between gap-2'>
									<p className={H3}>{link.judgeName}</p>
									<button type='button' onClick={() => void copyLink(link.url)} className={buttonClassName('admin-outline', 'xs')}>
										{copiedValue === link.url ? 'Copied' : 'Copy Link'}
									</button>
								</div>
								<a href={link.url} className={cx(LINK, 'block break-all')}>
									{link.url}
								</a>
							</div>
						))}
					</div>

					{publishedAt ? <p className={cx(HELP, 'mt-3')}>Generated at {dateDisplay(publishedAt)}</p> : null}
				</section>
			) : null}

			{/* B68: the shared Dialog (a named dialog, a labelled field, Escape, a focus trap and focus return). */}
			<Dialog
				open={isPasswordModalOpen}
				onClose={cancelPassword}
				title='Authentication Required'
				initialFocusRef={passwordRef}
				className='max-w-md'
				actions={
					<>
						<button type='button' onClick={cancelPassword} className={buttonClassName('admin-tonal')}>
							Cancel
						</button>
						<button type='submit' form={passwordFormId} disabled={isVerifyingPassword} className={buttonClassName('admin-confirm')}>
							{isVerifyingPassword ? 'Checking...' : 'Confirm'}
						</button>
					</>
				}
			>
				<form id={passwordFormId} className='flex flex-col gap-space-sm' onSubmit={handlePasswordSubmit}>
					<p className={DIALOG_TEXT}>{editEventId ? 'Enter the update password to edit this event.' : 'Enter the update password to publish this rating sheet.'}</p>
					<label className={cx(EYEBROW, 'flex flex-col gap-space-xs')}>
						Password
						<input
							ref={passwordRef}
							type='password'
							autoComplete='current-password'
							value={updatePassword}
							onChange={(e) => {
								setUpdatePassword(e.target.value)
								if (updatePasswordError) setUpdatePasswordError('')
							}}
							className={cx(FIELD, 'w-full px-3 py-2 normal-case tracking-normal font-normal')}
							required
						/>
					</label>
					{updatePasswordError ? (
						<p role='alert' className={ERROR_TEXT}>
							{updatePasswordError}
						</p>
					) : null}
				</form>
			</Dialog>
			<Dialog
				open={ratingRemovals !== null}
				onClose={() => setRatingRemovals(null)}
				data-testid='rating-removal-confirm'
				eyebrow='Scores will be dropped'
				title='Update and drop these scores?'
				className='max-w-md'
				actions={
					<>
						<button type='button' data-testid='rating-removal-cancel' onClick={() => setRatingRemovals(null)} className={buttonClassName('admin-tonal')}>
							Go back
						</button>
						<button
							type='button'
							data-testid='rating-removal-accept'
							onClick={() => {
								setRatingRemovals(null)
								confirmedRemovalsRef.current = true
								void publishRatingSheet({ confirmedRemovals: true })
							}}
							className={buttonClassName('admin-confirm')}
						>
							Update and drop these scores
						</button>
					</>
				}
			>
				<ul className={cx(DIALOG_TEXT, 'flex flex-col gap-space-xs')}>
					{(ratingRemovals ?? []).map((removal, index) => (
						<li key={index}>
							{removal.judgeName} has already scored {removal.contestantName}; removing them drops that score from the results.
						</li>
					))}
				</ul>
			</Dialog>
			<Dialog
				open={ratingLowered !== null}
				onClose={() => setRatingLowered(null)}
				data-testid='rating-lowered-confirm'
				eyebrow='Scores above the new maximum'
				title='Update with scores above the new maximum?'
				className='max-w-md'
				actions={
					<>
						<button type='button' data-testid='rating-lowered-cancel' onClick={() => setRatingLowered(null)} className={buttonClassName('admin-tonal')}>
							Go back
						</button>
						<button
							type='button'
							data-testid='rating-lowered-accept'
							onClick={() => {
								setRatingLowered(null)
								confirmedRemovalsRef.current = true
								confirmedLoweredRef.current = true
								void publishRatingSheet({ confirmedRemovals: true, confirmedLowered: true })
							}}
							className={buttonClassName('admin-confirm')}
						>
							Update anyway
						</button>
					</>
				}
			>
				<LoweredMaximumList items={ratingLowered ?? []} />
			</Dialog>
			<LeaveGuard changed={formChanges.changed} />
		</section>
	)
}
