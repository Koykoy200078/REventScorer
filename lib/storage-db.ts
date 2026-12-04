import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import mysql from 'mysql2/promise.js'
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise.js'

import { assignedJudgeIdsForContestant } from '@/lib/admin/judges'
import { deriveDirectRatingConfigFromCriteria, detectDirectRatingScoreFields, normalizeDirectRatingConfig } from '@/lib/direct-rating-config'
import { normalizeRubricLegend } from '@/lib/rubric-legend'
import { isMemberRowName, memberIndexFromLabel, memberIndexMap, moveCellsToCurrentMembers, sameRowForMember, shouldExpandIndividualPresentation, splitMemberRowName as splitMemberCriterionName } from '@/lib/member-rows'
import { assertTestModeDatabase } from '@/lib/test-mode-guard'
import { SaveBusyError, withTxRetry } from '@/lib/db-tx-retry'
import { eventDefinitionVersion } from '@/lib/event-version'
import { shouldImportLegacyJson } from '@/lib/legacy-json'
import { applySchema, EVENTSCORER_SCHEMA_VERSION, TABLE_EVENTS, TABLE_CONTESTANTS, TABLE_CONTESTANT_PARTICIPANTS, TABLE_JUDGES, TABLE_CRITERIA, TABLE_SUBCRITERIA, TABLE_PRESENTATION_SLOTS, TABLE_PRESENTATION_SLOT_JUDGES, TABLE_SUBMISSIONS, TABLE_SUBMISSION_SAVED_CONTESTANTS, TABLE_SUBMISSION_SCORES, TABLE_SUBMISSION_CONTESTANT_DETAILS } from '@/lib/schema-sql'
import type {
	AdminEventEditorInput,
	ContestantEntryType,
	CreateEventInput,
	DirectRatingConfig,
	DroppedMember,
	EventContestant,
	EventCriterion,
	EventJudge,
	EventPresentationSlot,
	EventProgramTag,
	EventScorer,
	EventScoringType,
	EventSubCriterion,
	EventSummary,
	JudgeDirectoryItem,
	JudgeContestantDetailsMap,
	JudgeSessionData,
	JudgeSubmission,
	RubricLegendItem,
	ScoreMatrix,
} from '@/lib/types'

interface StoreShape {
	events: EventScorer[]
}

interface DatabaseConfig {
	host: string
	port: number
	user: string
	password: string
	database: string
	connectionLimit: number
	queueLimit: number
	maxIdle: number
	idleTimeoutMs: number
}

interface EventRow extends RowDataPacket {
	id: string
	title: string
	description: string | null
	created_by: string | null
	event_scoring_type: string | null
	rubric_legend_json: string | null
	rubric_legend_shown: number | null
	direct_rating_config_json: string | null
	created_at: string
}

interface ContestantRow extends RowDataPacket {
	id: string
	name: string
	entry_type: string
	program_tag: string | null
	section: string | null
	noat_score: number | string | null
	academic_track: string | null
	laptop_available: string | null
	sort_order: number
}

interface ContestantParticipantRow extends RowDataPacket {
	contestant_id: string
	participant_name: string
	sort_order: number
}

interface JudgeRow extends RowDataPacket {
	id: string
	name: string
	email: string | null
	token: string
	sort_order: number
}

interface CriterionRow extends RowDataPacket {
	id: string
	name: string
	max_score: number | string
	sort_order: number
}

interface SubCriterionRow extends RowDataPacket {
	id: string
	criterion_id: string
	name: string
	max_score: number | string
	sort_order: number
}

interface PresentationSlotRow extends RowDataPacket {
	id: string
	label: string
	contestant_id: string
	sort_order: number
}

interface PresentationSlotJudgeRow extends RowDataPacket {
	slot_id: string
	judge_id: string
	sort_order: number
}

interface SubmissionRow extends RowDataPacket {
	id: number
	judge_id: string
	submitted_at: string
}

interface SubmissionSavedContestantRow extends RowDataPacket {
	submission_id: number
	contestant_id: string
}

interface SubmissionScoreRow extends RowDataPacket {
	submission_id: number
	contestant_id: string
	subcriterion_id: string
	score: number | string
}

interface SubmissionContestantDetailRow extends RowDataPacket {
	submission_id: number
	contestant_id: string
	strand: string | null
	remark: string | null
	additional_info: string | null
}

interface JudgeLookupRow extends RowDataPacket {
	id: string
	event_id: string
}

interface JudgeDirectoryRow extends RowDataPacket {
	name: string
	email: string | null
	created_at: string | Date
}

interface EventIdRow extends RowDataPacket {
	id: string
}

interface CountRow extends RowDataPacket {
	total: number | string
}

interface MysqlSystemVariableRow extends RowDataPacket {
	Variable_name: string
	Value: number | string
}

interface PersistableScoreRow {
	contestantId: string
	subCriterionId: string
	score: number
}

interface PersistableContestantDetailRow {
	contestantId: string
	strand?: string
	remark?: string
	additionalInfo?: string
}

type SqlExecutor = Pick<Pool, 'execute'> | PoolConnection
type SqlExecuteValues = Parameters<Pool['execute']>[1]

const LEGACY_DATA_FILE = path.join(process.cwd(), 'data', 'events.json')

interface EventScorerGlobalState {
	__eventScorerPoolPromise?: Promise<Pool> | null
	__eventScorerSchemaVersion?: number
	__eventScorerSchemaPromise?: Promise<void> | null
}

const eventScorerGlobalState = globalThis as typeof globalThis & EventScorerGlobalState

function compactWhitespace(value: string): string {
	return value.trim().replace(/\s+/g, ' ')
}

function toPositiveNumber(value: unknown, fieldName: string): number {
	const numericValue = typeof value === 'number' ? value : Number(value)

	if (!Number.isFinite(numericValue) || numericValue <= 0) {
		throw new Error(`${fieldName} must be greater than 0.`)
	}

	return Math.round(numericValue * 1000) / 1000
}

function toPositiveNumberOrNull(value: unknown): number | null {
	const numericValue = typeof value === 'number' ? value : Number(value)

	if (!Number.isFinite(numericValue) || numericValue <= 0) {
		return null
	}

	return Math.round(numericValue * 1000) / 1000
}

function normalizeNoatScore(value: unknown): number | null {
	if (value === null || value === undefined) {
		return null
	}

	if (typeof value === 'string' && value.trim() === '') {
		return null
	}

	const numericValue = typeof value === 'number' ? value : Number(value)

	if (!Number.isFinite(numericValue) || numericValue < 0) {
		return null
	}

	return Math.round(numericValue * 1000) / 1000
}

function uniqueCaseInsensitive(values: string[]): string[] {
	const seen = new Set<string>()
	const result: string[] = []

	for (const value of values) {
		const key = value.toLowerCase()
		if (!seen.has(key)) {
			seen.add(key)
			result.push(value)
		}
	}

	return result
}

function parseEventScoringType(value: unknown): EventScoringType | null {
	if (typeof value !== 'string') {
		return null
	}

	const normalized = compactWhitespace(value)
		.toLowerCase()
		.replace(/[_\s]+/g, '-')

	if (normalized === 'final-oral-defense') {
		return 'final-oral-defense'
	}

	if (normalized === 'standard') {
		return 'standard'
	}

	return null
}

function parseProgramTag(value: unknown): EventProgramTag | null {
	if (typeof value !== 'string') {
		return null
	}

	const normalized = compactWhitespace(value).toUpperCase()

	if (normalized === 'BSINT' || normalized === 'BSCS') {
		return normalized
	}

	return null
}

function inferProgramTagFromContestantName(name: string): EventProgramTag | null {
	const normalizedName = compactWhitespace(name).toUpperCase()

	if (/\bBSINT\b/.test(normalizedName)) {
		return 'BSINT'
	}

	if (/\bBSCS\b/.test(normalizedName)) {
		return 'BSCS'
	}

	return null
}

function inferEventScoringTypeFromCriteria(criteria: unknown): EventScoringType {
	if (!Array.isArray(criteria)) {
		return 'standard'
	}

	const normalizedNames = new Set(
		criteria
			.map((criterion) => {
				if (!criterion || typeof criterion !== 'object') {
					return ''
				}

				const rawName = (criterion as { name?: unknown }).name
				return compactWhitespace(String(rawName ?? '')).toLowerCase()
			})
			.filter((name) => name.length > 0),
	)

	const hasGroupPresentation = normalizedNames.has('group presentation')
	const hasIndividualPresentation = normalizedNames.has('individual presentation')

	return hasGroupPresentation && hasIndividualPresentation ? 'final-oral-defense' : 'standard'
}

function normalizeContestantEntryType(value: unknown): ContestantEntryType {
	return value === 'individual' ? 'individual' : 'group'
}

function normalizeContestantProgramTag(value: unknown): EventProgramTag | null {
	if (value === null || value === undefined) {
		return null
	}

	if (typeof value === 'string' && compactWhitespace(value).length === 0) {
		return null
	}

	const parsed = parseProgramTag(value)
	if (!parsed) {
		throw new Error('Program tag must be either BSINT or BSCS.')
	}

	return parsed
}

function normalizeEventScoringType(value: unknown): EventScoringType {
	return parseEventScoringType(value) ?? 'standard'
}

function normalizeRubricLegendInput(value: unknown): RubricLegendItem[] {
	return normalizeRubricLegend(value)
}

function parseStoredRubricLegend(value: unknown): RubricLegendItem[] {
	if (typeof value !== 'string' || compactWhitespace(value).length === 0) {
		return normalizeRubricLegendInput(undefined)
	}

	try {
		const parsed = JSON.parse(value) as unknown
		return normalizeRubricLegendInput(parsed)
	} catch {
		return normalizeRubricLegendInput(undefined)
	}
}

function parseStoredDirectRatingConfig(value: unknown, criteria: EventCriterion[]): DirectRatingConfig | undefined {
	const derived = deriveDirectRatingConfigFromCriteria(criteria)

	if (typeof value !== 'string' || compactWhitespace(value).length === 0) {
		return derived ?? undefined
	}

	try {
		const parsed = JSON.parse(value) as unknown
		return normalizeDirectRatingConfig(parsed, derived ?? undefined)
	} catch {
		return derived ?? undefined
	}
}

function normalizeContestantParticipants(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return []
	}

	const cleaned = value.map((participant) => compactWhitespace(String(participant ?? ''))).filter((participant) => participant.length > 0)
	return uniqueCaseInsensitive(cleaned)
}

// The id columns are VARCHAR(36), a UUID. B46: the admin editor sent "<prefix>-<uuid>" ids
// (42-53 characters) for what it added, and the save was refused ("Data too long for column
// 'id'"). A candidate longer than that now gets a new UUID; `replacedIds` records the swap so a
// reference to the candidate in the same payload (a presentation slot's contestant and judges)
// follows it.
const MAX_ID_LENGTH = 36

function normalizeUniqueIdCandidate(value: unknown, usedIds: Set<string>, replacedIds?: Map<string, string>): string {
	const candidate = compactWhitespace(String(value ?? ''))
	if (candidate.length > 0 && candidate.length <= MAX_ID_LENGTH && !usedIds.has(candidate)) {
		usedIds.add(candidate)
		return candidate
	}

	let generated = randomUUID()
	while (usedIds.has(generated)) {
		generated = randomUUID()
	}

	usedIds.add(generated)
	if (replacedIds && candidate.length > MAX_ID_LENGTH) {
		replacedIds.set(candidate, generated)
	}
	return generated
}

function normalizeUniqueTokenCandidate(value: unknown, usedTokens: Set<string>): string {
	const candidate = compactWhitespace(String(value ?? ''))
	if (candidate.length > 0 && !usedTokens.has(candidate)) {
		usedTokens.add(candidate)
		return candidate
	}

	let generated = randomBytes(24).toString('hex')
	while (usedTokens.has(generated)) {
		generated = randomBytes(24).toString('hex')
	}

	usedTokens.add(generated)
	return generated
}

function normalizeContestants(contestants: CreateEventInput['contestants']): EventContestant[] {
	const cleaned = contestants
		.map((contestant) => {
			if (typeof contestant === 'string') {
				return {
					name: compactWhitespace(contestant),
					entryType: 'group' as ContestantEntryType,
					participants: [] as string[],
					programTag: null as EventProgramTag | null,
					noatScore: null as number | null,
				}
			}

			if (!contestant || typeof contestant !== 'object') {
				return {
					name: '',
					entryType: 'group' as ContestantEntryType,
					participants: [] as string[],
					programTag: null as EventProgramTag | null,
					noatScore: null as number | null,
				}
			}

			return {
				name: compactWhitespace(contestant.name ?? ''),
				entryType: normalizeContestantEntryType(contestant.entryType),
				participants: normalizeContestantParticipants(contestant.participants),
				programTag: normalizeContestantProgramTag(contestant.programTag),
				noatScore: normalizeNoatScore(contestant.noatScore),
				academicTrack: typeof contestant.academicTrack === 'string' && contestant.academicTrack.trim().length > 0 ? contestant.academicTrack.trim() : undefined,
				laptopAvailable: typeof contestant.laptopAvailable === 'string' && contestant.laptopAvailable.trim().length > 0 ? contestant.laptopAvailable.trim() : undefined,
				// D18 (Stage 4): a section given on create is kept.
				section: typeof contestant.section === 'string' && contestant.section.trim().length > 0 ? compactWhitespace(contestant.section) : undefined,
			}
		})
		.filter((contestant) => contestant.name.length > 0)

	const seen = new Set<string>()
	const unique = [] as Array<{ name: string; entryType: ContestantEntryType; participants: string[]; programTag: EventProgramTag | null; noatScore: number | null; academicTrack?: string; laptopAvailable?: string; section?: string }>

	for (const contestant of cleaned) {
		const key = `${contestant.entryType}|${contestant.programTag ?? 'none'}|${contestant.name.toLowerCase()}`
		if (seen.has(key)) {
			continue
		}

		seen.add(key)
		unique.push(contestant)
	}

	if (unique.length < 2) {
		throw new Error('At least 2 contestants are required.')
	}

	return unique.map((contestant) => ({
		id: randomUUID(),
		name: contestant.name,
		entryType: contestant.entryType,
		participants: contestant.entryType === 'group' && contestant.participants.length > 0 ? contestant.participants : undefined,
		programTag: contestant.programTag ?? undefined,
		noatScore: contestant.noatScore ?? undefined,
		academicTrack: contestant.academicTrack,
		laptopAvailable: contestant.laptopAvailable,
		section: contestant.section,
	}))
}

function normalizeJudges(judges: CreateEventInput['judges']): EventJudge[] {
	const cleaned = judges
		.map((judge) => ({
			name: compactWhitespace(judge.name),
			email: judge.email ? compactWhitespace(judge.email) : undefined,
		}))
		.filter((judge) => judge.name.length > 0)

	if (cleaned.length === 0) {
		throw new Error('At least 1 judge is required.')
	}

	const uniqueByName = uniqueCaseInsensitive(cleaned.map((judge) => judge.name))

	return uniqueByName.map((judgeName) => {
		const judgeData = cleaned.find((candidate) => candidate.name.toLowerCase() === judgeName.toLowerCase())

		return {
			id: randomUUID(),
			name: judgeName,
			email: judgeData?.email,
			token: randomBytes(24).toString('hex'),
		}
	})
}

function normalizeSubCriteria(subCriteria: CreateEventInput['criteria'][number]['subCriteria'], criterionName: string): EventSubCriterion[] {
	const cleaned = subCriteria
		.map((subCriterion) => ({
			name: compactWhitespace(subCriterion.name),
			maxScore: toPositiveNumber(subCriterion.maxScore, `Subcriterion max score (${criterionName})`),
		}))
		.filter((subCriterion) => subCriterion.name.length > 0)

	if (cleaned.length === 0) {
		throw new Error(`Criterion "${criterionName}" must have at least one subcriterion.`)
	}

	return cleaned.map((subCriterion) => ({
		id: randomUUID(),
		name: subCriterion.name,
		maxScore: subCriterion.maxScore,
	}))
}

function expectedMemberCountForContestant(contestant: EventContestant): number {
	if (contestant.entryType === 'individual') {
		return 1
	}

	const participantCount = Array.isArray(contestant.participants) ? contestant.participants.length : 0
	return participantCount > 0 ? participantCount : 1
}

function expandIndividualPresentationSubCriteriaIfNeeded(criterionName: string, subCriteria: CreateEventInput['criteria'][number]['subCriteria'], contestants: EventContestant[]): CreateEventInput['criteria'][number]['subCriteria'] {
	const maxMemberCount = contestants.reduce((maxCount, contestant) => Math.max(maxCount, expectedMemberCountForContestant(contestant)), 1)

	// Review round 3 H1 (D60): the same decision the admin editor makes on the rows it sends (lib/member-rows.ts).
	if (!shouldExpandIndividualPresentation(criterionName, subCriteria.map((subCriterion) => String(subCriterion.name ?? '')), maxMemberCount)) {
		return subCriteria
	}

	const expanded: CreateEventInput['criteria'][number]['subCriteria'] = []

	for (let memberIndex = 1; memberIndex <= maxMemberCount; memberIndex += 1) {
		const memberLabel = `Student ${memberIndex}`

		for (const subCriterion of subCriteria) {
			const baseName = compactWhitespace(String(subCriterion.name ?? ''))
			expanded.push({
				name: `${memberLabel} - ${baseName}`,
				maxScore: subCriterion.maxScore,
			})
		}
	}

	return expanded
}

function normalizeCriteria(criteria: CreateEventInput['criteria'], contestants: EventContestant[]): EventCriterion[] {
	const cleaned = criteria
		.map((criterion) => ({
			name: compactWhitespace(criterion.name),
			subCriteria: criterion.subCriteria,
		}))
		.filter((criterion) => criterion.name.length > 0)

	if (cleaned.length === 0) {
		throw new Error('At least 1 parent criterion is required.')
	}

	return cleaned.map((criterion) => {
		const expandedSubCriteria = expandIndividualPresentationSubCriteriaIfNeeded(criterion.name, criterion.subCriteria, contestants)
		const normalizedSubCriteria = normalizeSubCriteria(expandedSubCriteria, criterion.name)
		const maxScore = Math.round(normalizedSubCriteria.reduce((sum, subCriterion) => sum + subCriterion.maxScore, 0) * 1000) / 1000

		if (maxScore <= 0) {
			throw new Error(`Criterion "${criterion.name}" must have total max score greater than 0.`)
		}

		return {
			id: randomUUID(),
			name: criterion.name,
			maxScore,
			subCriteria: normalizedSubCriteria,
		}
	})
}

function normalizePresentationSlots(slots: CreateEventInput['presentationSlots'], contestants: EventContestant[], judges: EventJudge[]): EventPresentationSlot[] | undefined {
	if (!Array.isArray(slots) || slots.length === 0) {
		return undefined
	}

	if (slots.length !== contestants.length) {
		throw new Error('Presentation slots must match the number of contestants.')
	}

	const judgeIdByName = new Map(judges.map((judge) => [judge.name.toLowerCase(), judge.id]))
	const usedContestantIndices = new Set<number>()

	const normalized = slots.map((slot, index) => {
		const contestantIndex = Number(slot.contestantIndex)
		if (!Number.isInteger(contestantIndex) || contestantIndex < 0 || contestantIndex >= contestants.length) {
			throw new Error('Presentation slot contestant index is invalid.')
		}

		if (usedContestantIndices.has(contestantIndex)) {
			throw new Error('Each contestant can only be assigned to one presentation slot.')
		}
		usedContestantIndices.add(contestantIndex)

		const contestant = contestants[contestantIndex]
		const label = compactWhitespace(slot.label ?? '') || `Slot ${index + 1}`
		const judgeNames = Array.isArray(slot.judgeNames) ? slot.judgeNames.map((name) => compactWhitespace(name)) : []
		const uniqueJudgeNames = uniqueCaseInsensitive(judgeNames.filter((name) => name.length > 0))
		const judgeIds = uniqueJudgeNames.map((name) => {
			const judgeId = judgeIdByName.get(name.toLowerCase())
			if (!judgeId) {
				throw new Error(`Judge "${name}" not found for presentation slot.`)
			}
			return judgeId
		})

		return {
			id: randomUUID(),
			label,
			contestantId: contestant.id,
			judgeIds,
		}
	})

	if (usedContestantIndices.size !== contestants.length) {
		throw new Error('Each contestant must be assigned to a presentation slot.')
	}

	return normalized
}

function buildEvent(input: CreateEventInput): EventScorer {
	const title = compactWhitespace(input.title ?? '')

	if (!title) {
		throw new Error('Event title is required.')
	}

	const description = input.description ? compactWhitespace(input.description) : undefined
	const createdBy = input.createdBy ? compactWhitespace(input.createdBy) : undefined
	const eventScoringType = normalizeEventScoringType(input.eventScoringType)
	const rubricLegend = normalizeRubricLegendInput(input.rubricLegend)
	// The Rubric Legend switch: absent means on, as every event was before it was saved.
	const showRubricLegend = input.showRubricLegend !== false

	const normalizedContestants = normalizeContestants(input.contestants ?? [])
	const normalizedJudges = normalizeJudges(input.judges ?? [])
	const normalizedCriteria = normalizeCriteria(input.criteria ?? [], normalizedContestants)
	const normalizedPresentationSlots = normalizePresentationSlots(input.presentationSlots, normalizedContestants, normalizedJudges)
	const derivedDirectRatingConfig = deriveDirectRatingConfigFromCriteria(normalizedCriteria)
	const directRatingConfig = input.directRatingConfig !== undefined || derivedDirectRatingConfig ? normalizeDirectRatingConfig(input.directRatingConfig, derivedDirectRatingConfig ?? undefined) : undefined

	return {
		id: randomUUID(),
		title,
		description,
		createdBy,
		eventScoringType,
		rubricLegend,
		showRubricLegend,
		directRatingConfig,
		createdAt: new Date().toISOString(),
		contestants: normalizedContestants,
		judges: normalizedJudges,
		criteria: normalizedCriteria,
		presentationSlots: normalizedPresentationSlots,
		submissions: [],
	}
}

// D18 (Stage 4): neither the admin editor nor the rating sheet has a section field, so a contestant the payload sends
// without one keeps its stored section (by id, as D7 keeps emails); a section the payload sends is taken.
// Phase 6 batch 3 (D41, D51; owner 2026-12-03): a blank name is refused, naming the row and the name it has saved. Skipped,
// as before, the save deleted that judge (with their link), entry, criterion or sub-criterion and every score for it.
function blankNameError(label: string, position: number, savedName: string | undefined): Error {
	const saved = compactWhitespace(String(savedName ?? ''))
	return new Error(`${label} ${position} has no name${saved ? ` (saved as "${saved}")` : ''}.`)
}

// Phase 6 final review: a page opened (or a save queued) before the name check expanded a blank shared member row to
// "Student 1 - ", "Student 2 - "; compacted that reads "Student 1 -", not blank, and was saved as a name while the other
// members' rows lost their ids and scores. A member label with no wording counts as blank.
function isMemberRowWithoutWording(name: string): boolean {
	const match = name.match(/^(.*\S)\s+-$/)
	return match !== null && memberIndexFromLabel(match[1]) !== null
}

function normalizeContestantsForAdminEditor(rawContestants: AdminEventEditorInput['contestants'], replacedIds?: Map<string, string>, storedSections: ReadonlyMap<string, string> = new Map(), storedNames: ReadonlyMap<string, string> = new Map()): EventContestant[] {
	if (!Array.isArray(rawContestants)) {
		throw new Error('Contestants payload must be an array.')
	}

	const usedIds = new Set<string>()
	const usedNames = new Set<string>()
	const contestants: EventContestant[] = []

	for (const [index, rawContestant] of rawContestants.entries()) {
		if (!rawContestant || typeof rawContestant !== 'object') {
			continue
		}

		const contestantName = compactWhitespace(String(rawContestant.name ?? ''))
		if (contestantName.length === 0) {
			throw blankNameError('Entry', index + 1, storedNames.get(String(rawContestant.id ?? '')))
		}

		const nameKey = contestantName.toLowerCase()
		if (usedNames.has(nameKey)) {
			throw new Error(`Contestant name "${contestantName}" is duplicated.`)
		}
		usedNames.add(nameKey)

		const entryType = normalizeContestantEntryType(rawContestant.entryType)
		const participants = normalizeContestantParticipants(rawContestant.participants)
		const programTag = normalizeContestantProgramTag(rawContestant.programTag)
		const noatScore = normalizeNoatScore(rawContestant.noatScore)

		contestants.push({
			id: normalizeUniqueIdCandidate(rawContestant.id, usedIds, replacedIds),
			name: contestantName,
			entryType,
			participants: entryType === 'group' && participants.length > 0 ? participants : undefined,
			programTag: programTag ?? undefined,
			noatScore: noatScore ?? undefined,
			academicTrack: typeof rawContestant.academicTrack === 'string' && rawContestant.academicTrack.trim().length > 0 ? rawContestant.academicTrack.trim() : undefined,
			laptopAvailable: typeof rawContestant.laptopAvailable === 'string' && rawContestant.laptopAvailable.trim().length > 0 ? rawContestant.laptopAvailable.trim() : undefined,
			section: (typeof rawContestant.section === 'string' && rawContestant.section.trim().length > 0 ? compactWhitespace(rawContestant.section) : undefined) ?? storedSections.get(String(rawContestant.id ?? '')),
		})
	}

	if (contestants.length < 2) {
		throw new Error('At least 2 contestants are required.')
	}

	return contestants
}

// D7: a judge the event already has (same id) keeps its stored link token, and its stored email
// when the payload's is empty; a token sent by the client is ignored. A new judge gets a new
// token. So an edit never changes a link, and a browser shown redacted judges (S5) cannot blank one.
function normalizeJudgesForAdminEditor(rawJudges: AdminEventEditorInput['judges'], storedJudges: EventJudge[], replacedIds?: Map<string, string>): EventJudge[] {
	if (!Array.isArray(rawJudges)) {
		throw new Error('Judges payload must be an array.')
	}

	const storedById = new Map(storedJudges.map((judge) => [judge.id, judge]))
	const usedIds = new Set<string>()
	const usedNames = new Set<string>()
	const usedTokens = new Set<string>(storedJudges.map((judge) => judge.token))
	const judges: EventJudge[] = []

	for (const [index, rawJudge] of rawJudges.entries()) {
		if (!rawJudge || typeof rawJudge !== 'object') {
			continue
		}

		const judgeName = compactWhitespace(String(rawJudge.name ?? ''))
		if (judgeName.length === 0) {
			throw blankNameError('Judge', index + 1, storedById.get(String(rawJudge.id ?? ''))?.name)
		}

		const nameKey = judgeName.toLowerCase()
		if (usedNames.has(nameKey)) {
			throw new Error(`Judge name "${judgeName}" is duplicated.`)
		}
		usedNames.add(nameKey)

		const email = typeof rawJudge.email === 'string' ? compactWhitespace(rawJudge.email) : ''
		const id = normalizeUniqueIdCandidate(rawJudge.id, usedIds, replacedIds)
		const stored = storedById.get(id)
		const storedEmail = stored?.email && stored.email.length > 0 ? stored.email : undefined

		judges.push({
			id,
			name: judgeName,
			email: email.length > 0 ? email : storedEmail,
			token: stored ? stored.token : normalizeUniqueTokenCandidate(undefined, usedTokens),
		})
	}

	if (judges.length === 0) {
		throw new Error('At least 1 judge is required.')
	}

	return judges
}

// D39: an admin save (Edit After Publish, the rating sheet) may send a sub-criterion without its id, or with an id
// this event does not know: the editor sends member rows 2..N without ids, the rating sheet sends no ids at all.
// A row that is still there keeps its existing id, so a judge page opened before the save (judge pages never
// re-fetch) keeps saving to the right cells: first by exact name, then, for member rows renamed through member 1
// (D27: "Student 1 - X" keeps its id and becomes "Student 1 - Y"), "<label> - <old wording>". Each existing id is
// used at most once; ids the payload already gives for this criterion are claimed first.
function reuseSubCriterionIds(subCriteria: Array<{ id?: string; name: string }>, previous: EventCriterion['subCriteria']): Array<string | undefined> {
	const previousIds = new Set(previous.map((sub) => sub.id))
	const chosen = subCriteria.map((sub) => (sub.id && previousIds.has(sub.id) ? sub.id : undefined))
	const claimed = new Set(chosen.filter((id): id is string => Boolean(id)))
	const renamedWordings = new Map<string, string>()
	subCriteria.forEach((sub, index) => {
		const keptId = chosen[index]
		const { memberLabel, displayName } = splitMemberCriterionName(sub.name)
		if (!keptId || memberIndexFromLabel(memberLabel) !== 1) {
			return
		}
		const old = previous.find((candidate) => candidate.id === keptId)
		const oldWording = old ? splitMemberCriterionName(old.name).displayName : ''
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
		const byName = take(sub.name)
		if (byName) {
			return byName
		}
		const { memberLabel, displayName } = splitMemberCriterionName(sub.name)
		const memberIndex = memberIndexFromLabel(memberLabel)
		const oldWording = memberIndex !== null ? renamedWordings.get(displayName.toLowerCase()) : undefined
		const renamed = oldWording ? take(`${memberLabel} - ${oldWording}`) : undefined
		// Review F1: rows expanded per member from plain rows ("Delivery" -> "Student 1 - Delivery") give member 1 the
		// plain row's id, so its scores and an open judge page's cells follow it.
		return renamed ?? (memberIndex === 1 ? take(displayName) : undefined)
	})
}

function normalizeCriteriaForAdminEditor(rawCriteria: AdminEventEditorInput['criteria'], contestants: EventContestant[], previousCriteria: EventCriterion[] = []): EventCriterion[] {
	if (!Array.isArray(rawCriteria)) {
		throw new Error('Criteria payload must be an array.')
	}

	const usedCriterionIds = new Set<string>()
	const usedSubCriterionIds = new Set<string>()
	const criteria: EventCriterion[] = []
	// D39: a criterion keeps its id when the payload gives it; one sent without a known id takes the id of the
	// existing criterion with the same name (the rating sheet sends none).
	const previousCriteriaById = new Map(previousCriteria.map((criterion) => [criterion.id, criterion]))
	const previousSubCriterionNames = new Map(previousCriteria.flatMap((criterion) => criterion.subCriteria.map((subCriterion) => [subCriterion.id, subCriterion.name] as const)))
	const claimedCriterionIds = new Set(
		rawCriteria
			.map((rawCriterion) => (rawCriterion && typeof rawCriterion === 'object' && typeof rawCriterion.id === 'string' ? rawCriterion.id : ''))
			.filter((id) => previousCriteriaById.has(id)),
	)

	for (const [criterionIndex, rawCriterion] of rawCriteria.entries()) {
		if (!rawCriterion || typeof rawCriterion !== 'object') {
			continue
		}

		const criterionName = compactWhitespace(String(rawCriterion.name ?? ''))
		if (criterionName.length === 0) {
			throw blankNameError('Criterion', criterionIndex + 1, previousCriteriaById.get(String(rawCriterion.id ?? ''))?.name)
		}

		const rawSubCriteria = Array.isArray(rawCriterion.subCriteria) ? rawCriterion.subCriteria : []
		const baseSubCriteria = rawSubCriteria
			.map((rawSubCriterion, subCriterionIndex) => {
				if (!rawSubCriterion || typeof rawSubCriterion !== 'object') {
					return null
				}

				const subCriterionName = compactWhitespace(String(rawSubCriterion.name ?? ''))
				if (subCriterionName.length === 0 || isMemberRowWithoutWording(subCriterionName)) {
					throw blankNameError(`Criterion ${criterionIndex + 1}, sub-criterion`, subCriterionIndex + 1, previousSubCriterionNames.get(String('id' in rawSubCriterion ? (rawSubCriterion.id ?? '') : '')))
				}

				const id = 'id' in rawSubCriterion && typeof rawSubCriterion.id === 'string' ? rawSubCriterion.id : undefined
				const maxScore = toPositiveNumber(rawSubCriterion.maxScore, `Subcriterion max score (${criterionName})`)
				return {
					id,
					name: subCriterionName,
					maxScore,
				}
			})
			.filter((subCriterion): subCriterion is { id: string | undefined; name: string; maxScore: number } => Boolean(subCriterion))

		if (baseSubCriteria.length === 0) {
			throw new Error(`Criterion "${criterionName}" must have at least one subcriterion.`)
		}

		const expandedSubCriteria = expandIndividualPresentationSubCriteriaIfNeeded(criterionName, baseSubCriteria as unknown as import('@/lib/types').SubCriterionInput[], contestants)
		const rawCriterionId = typeof rawCriterion.id === 'string' ? rawCriterion.id : undefined
		let previousCriterion = rawCriterionId ? previousCriteriaById.get(rawCriterionId) : undefined
		if (!previousCriterion) {
			previousCriterion =
				previousCriteria.find((candidate) => !claimedCriterionIds.has(candidate.id) && candidate.name === criterionName) ??
				previousCriteria.find((candidate) => !claimedCriterionIds.has(candidate.id) && candidate.name.toLowerCase() === criterionName.toLowerCase())
			if (previousCriterion) {
				claimedCriterionIds.add(previousCriterion.id)
			}
		}
		const reusedSubCriterionIds = reuseSubCriterionIds(
			expandedSubCriteria.map((subCriterion) => ({ id: typeof subCriterion.id === 'string' ? subCriterion.id : undefined, name: compactWhitespace(String(subCriterion.name ?? '')) })),
			previousCriterion?.subCriteria ?? [],
		)
		const normalizedSubCriteria = expandedSubCriteria.map((subCriterion, subCriterionIndex) => ({
			id: normalizeUniqueIdCandidate(reusedSubCriterionIds[subCriterionIndex] ?? subCriterion.id, usedSubCriterionIds),
			name: compactWhitespace(String(subCriterion.name ?? '')),
			maxScore: toPositiveNumber(subCriterion.maxScore, `Subcriterion max score (${criterionName})`),
		}))

		const maxScore = Math.round(normalizedSubCriteria.reduce((sum, subCriterion) => sum + subCriterion.maxScore, 0) * 1000) / 1000
		if (maxScore <= 0) {
			throw new Error(`Criterion "${criterionName}" must have total max score greater than 0.`)
		}

		criteria.push({
			id: normalizeUniqueIdCandidate(previousCriterion?.id ?? rawCriterion.id, usedCriterionIds),
			name: criterionName,
			maxScore,
			subCriteria: normalizedSubCriteria,
		})
	}

	if (criteria.length === 0) {
		throw new Error('At least 1 parent criterion is required.')
	}

	return criteria
}

function normalizePresentationSlotsForAdminEditor(rawSlots: AdminEventEditorInput['presentationSlots'], contestants: EventContestant[], judges: EventJudge[], replacedIds: Map<string, string> = new Map()): EventPresentationSlot[] | undefined {
	if (rawSlots === undefined) {
		return undefined
	}

	if (!Array.isArray(rawSlots) || rawSlots.length === 0) {
		return undefined
	}

	if (rawSlots.length !== contestants.length) {
		throw new Error('Presentation slots must match the number of contestants.')
	}

	const usedSlotIds = new Set<string>()
	const usedContestantIds = new Set<string>()
	const validContestantIds = new Set(contestants.map((contestant) => contestant.id))
	const validJudgeIds = new Set(judges.map((judge) => judge.id))
	const judgeIdByName = new Map(judges.map((judge) => [judge.name.toLowerCase(), judge.id]))

	const normalizedSlots = rawSlots.map((rawSlot, index) => {
		if (!rawSlot || typeof rawSlot !== 'object') {
			throw new Error('Invalid presentation slot payload.')
		}

		const rawContestantId = compactWhitespace(String(rawSlot.contestantId ?? ''))
		let contestantId = replacedIds.get(rawContestantId) ?? rawContestantId
		if (!contestantId) {
			const contestantIndex = Number(rawSlot.contestantIndex)
			if (Number.isInteger(contestantIndex) && contestantIndex >= 0 && contestantIndex < contestants.length) {
				contestantId = contestants[contestantIndex].id
			}
		}

		if (!contestantId || !validContestantIds.has(contestantId)) {
			throw new Error('Presentation slot contestant mapping is invalid.')
		}

		if (usedContestantIds.has(contestantId)) {
			throw new Error('Each contestant can only be assigned to one presentation slot.')
		}
		usedContestantIds.add(contestantId)

		let judgeIds: string[] = []

		if (Array.isArray(rawSlot.judgeIds) && rawSlot.judgeIds.length > 0) {
			judgeIds = uniqueCaseInsensitive(
				rawSlot.judgeIds.map((judgeId) => {
					const candidate = compactWhitespace(String(judgeId ?? ''))
					return replacedIds.get(candidate) ?? candidate
				}),
			)
			judgeIds = judgeIds.filter((judgeId) => validJudgeIds.has(judgeId))
		} else if (Array.isArray(rawSlot.judgeNames) && rawSlot.judgeNames.length > 0) {
			judgeIds = uniqueCaseInsensitive(rawSlot.judgeNames.map((judgeName) => compactWhitespace(String(judgeName ?? '').toLowerCase())))
			judgeIds = judgeIds.map((judgeName) => judgeIdByName.get(judgeName) ?? '').filter((judgeId) => judgeId.length > 0)
		}

		return {
			id: normalizeUniqueIdCandidate(rawSlot.id, usedSlotIds),
			label: compactWhitespace(String(rawSlot.label ?? '')) || `Slot ${index + 1}`,
			contestantId,
			judgeIds,
		}
	})

	if (usedContestantIds.size !== contestants.length) {
		throw new Error('Each contestant must be assigned to a presentation slot.')
	}

	return normalizedSlots
}

function normalizeEventEditorInput(previousEvent: EventScorer, rawInput: unknown): EventScorer {
	if (!rawInput || typeof rawInput !== 'object') {
		throw new Error('Event editor payload is invalid.')
	}

	const source = rawInput as Partial<AdminEventEditorInput>
	const title = compactWhitespace(String(source.title ?? ''))
	if (!title) {
		throw new Error('Event title is required.')
	}

	const description = typeof source.description === 'string' ? compactWhitespace(source.description) : ''
	const createdBy = typeof source.createdBy === 'string' ? compactWhitespace(source.createdBy) : ''
	const eventScoringType = normalizeEventScoringType(source.eventScoringType)
	const rubricLegend = normalizeRubricLegendInput(source.rubricLegend)
	// The Rubric Legend switch: a payload without it (a page opened before it existed, the rating sheet's older
	// copy) keeps the event's own.
	const showRubricLegend = typeof source.showRubricLegend === 'boolean' ? source.showRubricLegend : previousEvent.showRubricLegend !== false
	// Over-long ids the page made for new contestants and judges, and the UUIDs that replace them (B46).
	const replacedIds = new Map<string, string>()
	const contestants = normalizeContestantsForAdminEditor(
		source.contestants ?? [],
		replacedIds,
		new Map(previousEvent.contestants.filter((contestant) => contestant.section).map((contestant) => [contestant.id, String(contestant.section)])),
		new Map(previousEvent.contestants.map((contestant) => [contestant.id, contestant.name])),
	)
	const judges = normalizeJudgesForAdminEditor(source.judges ?? [], previousEvent.judges, replacedIds)
	const criteria = normalizeCriteriaForAdminEditor(source.criteria ?? [], contestants, previousEvent.criteria)
	const presentationSlots = normalizePresentationSlotsForAdminEditor(source.presentationSlots, contestants, judges, replacedIds)
	const derivedDirectRatingConfig = deriveDirectRatingConfigFromCriteria(criteria)
	// D32: a payload without directRatingConfig (the admin dashboard's editor sends none) keeps the
	// event's own weights and strand bonus; only the maximum scores follow the criteria. Before, the
	// config derived from the criteria (default weights, no bonus) replaced them and changed scores.
	const storedDirectRatingConfig = previousEvent.directRatingConfig ? normalizeDirectRatingConfig(previousEvent.directRatingConfig) : undefined
	const fallbackDirectRatingConfig = storedDirectRatingConfig && derivedDirectRatingConfig ? { ...storedDirectRatingConfig, maxScores: { ...derivedDirectRatingConfig.maxScores } } : (derivedDirectRatingConfig ?? storedDirectRatingConfig)
	const directRatingConfig = source.directRatingConfig !== undefined || previousEvent.directRatingConfig || derivedDirectRatingConfig ? normalizeDirectRatingConfig(source.directRatingConfig, fallbackDirectRatingConfig ?? undefined) : undefined

	return {
		...previousEvent,
		title,
		description: description.length > 0 ? description : undefined,
		createdBy: createdBy.length > 0 ? createdBy : undefined,
		eventScoringType,
		rubricLegend,
		showRubricLegend,
		directRatingConfig,
		contestants,
		judges,
		criteria,
		presentationSlots,
		submissions: [],
	}
}

// D39: `clampContestantId` (the entry a judge is saving) clamps a value above a sub-criterion's maximum to the maximum,
// so a save from a page loaded before an admin lowered that maximum still lands; every other row is checked as before.
function normalizeScoreMatrix(event: EventScorer, rawMatrix: unknown, options: { clampContestantId?: string } = {}): ScoreMatrix {
	if (!rawMatrix || typeof rawMatrix !== 'object') {
		throw new Error('Scores payload must be an object.')
	}

	const matrix = rawMatrix as Record<string, Record<string, unknown>>
	const normalized: ScoreMatrix = {}

	for (const contestant of event.contestants) {
		const contestantScores = matrix[contestant.id] ?? {}
		normalized[contestant.id] = {}

		for (const parentCriterion of event.criteria) {
			for (const subCriterion of parentCriterion.subCriteria) {
				const incomingValue = contestantScores[subCriterion.id] ?? 0
				const typedValue = typeof incomingValue === 'number' ? incomingValue : Number(incomingValue)
				// Review F6: only a finite number is clamped; anything else is refused below as before.
				const numeric = contestant.id === options.clampContestantId && Number.isFinite(typedValue) && typedValue > subCriterion.maxScore ? subCriterion.maxScore : typedValue

				if (!Number.isFinite(numeric)) {
					throw new Error(`Score for ${contestant.name} / ${subCriterion.name} must be a number.`)
				}

				if (numeric < 0 || numeric > subCriterion.maxScore) {
					throw new Error(`Score for ${contestant.name} / ${subCriterion.name} must be between 0 and ${subCriterion.maxScore}.`)
				}

				normalized[contestant.id][subCriterion.id] = Math.round(numeric * 1000) / 1000
			}
		}
	}

	return normalized
}

// D5/D9 (Stage 3): one contestant's cells, as normalizeScoreMatrix treats the contestant being saved: a cell above its
// maximum is clamped, an absent cell is 0, anything else that is not a number from 0 to the maximum is refused. Only
// this contestant is checked, so a score another entry kept from before a lowered maximum does not block the save.
function normalizeContestantScores(event: EventScorer, contestant: EventScorer['contestants'][number], rawRow: Record<string, unknown>): Record<string, number> {
	const row: Record<string, number> = {}
	for (const parentCriterion of event.criteria) {
		for (const subCriterion of parentCriterion.subCriteria) {
			const incomingValue = rawRow[subCriterion.id] ?? 0
			const typedValue = typeof incomingValue === 'number' ? incomingValue : Number(incomingValue)
			const numeric = Number.isFinite(typedValue) && typedValue > subCriterion.maxScore ? subCriterion.maxScore : typedValue
			if (!Number.isFinite(numeric)) {
				throw new Error(`Score for ${contestant.name} / ${subCriterion.name} must be a number.`)
			}
			if (numeric < 0) {
				throw new Error(`Score for ${contestant.name} / ${subCriterion.name} must be between 0 and ${subCriterion.maxScore}.`)
			}
			row[subCriterion.id] = Math.round(numeric * 1000) / 1000
		}
	}
	return row
}

function normalizeContestantDetailText(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== 'string') {
		return undefined
	}

	const normalized = value.trim()
	if (!normalized) {
		return undefined
	}

	return normalized.slice(0, maxLength)
}

function normalizeContestantDetails(event: EventScorer, rawDetails: unknown): JudgeContestantDetailsMap {
	if (rawDetails === undefined || rawDetails === null) {
		return {}
	}

	if (typeof rawDetails !== 'object') {
		throw new Error('Contestant details payload must be an object.')
	}

	const sourceDetails = rawDetails as Record<string, unknown>
	const normalized: JudgeContestantDetailsMap = {}

	for (const contestant of event.contestants) {
		const rawContestantDetails = sourceDetails[contestant.id]
		if (!rawContestantDetails || typeof rawContestantDetails !== 'object') {
			continue
		}

		const rawDetailsRecord = rawContestantDetails as Record<string, unknown>
		const strand = normalizeContestantDetailText(rawDetailsRecord.strand, 255)
		const remark = normalizeContestantDetailText(rawDetailsRecord.remark, 255)
		const additionalInfo = normalizeContestantDetailText(rawDetailsRecord.additionalInfo, 2000)

		if (!strand && !remark && !additionalInfo) {
			continue
		}

		normalized[contestant.id] = {
			...(strand ? { strand } : {}),
			...(remark ? { remark } : {}),
			...(additionalInfo ? { additionalInfo } : {}),
		}
	}

	return normalized
}

function hasPositiveScoreForContestant(scores: ScoreMatrix, contestantId: string): boolean {
	const contestantScores = scores[contestantId]

	if (!contestantScores || typeof contestantScores !== 'object') {
		return false
	}

	for (const rawScore of Object.values(contestantScores)) {
		const numericScore = Number(rawScore)
		if (Number.isFinite(numericScore) && numericScore > 0) {
			return true
		}
	}

	return false
}

function savedContestantIdsForSubmission(event: EventScorer, submission: EventScorer['submissions'][number]): Set<string> {
	const validContestantIds = new Set(event.contestants.map((contestant) => contestant.id))

	if (Array.isArray(submission.savedContestantIds) && submission.savedContestantIds.length > 0) {
		return new Set(submission.savedContestantIds.filter((contestantId) => validContestantIds.has(contestantId)))
	}

	// B56/B76 (owner 2026-11-26): a judge with no saved list left, as a save that took them off their only entry leaves
	// them, counts only entries they are still assigned to. No slots (or no judge on any slot) means every judge, as before.
	const inferredSavedIds = event.contestants
		.filter((contestant) => assignedJudgeIdsForContestant(event, contestant.id).includes(submission.judgeId) && hasPositiveScoreForContestant(submission.scores, contestant.id))
		.map((contestant) => contestant.id)

	return new Set(inferredSavedIds)
}

function countSubmittedJudges(event: EventScorer): number {
	const submissionsByJudge = new Map(event.submissions.map((submission) => [submission.judgeId, submission]))

	return event.judges.reduce((count, judge) => {
		const submission = submissionsByJudge.get(judge.id)
		if (!submission) {
			return count
		}

		const savedContestantIds = savedContestantIdsForSubmission(event, submission)
		return savedContestantIds.size > 0 ? count + 1 : count
	}, 0)
}

function hasAnyAssignedJudges(event: EventScorer): boolean {
	if (!Array.isArray(event.presentationSlots) || event.presentationSlots.length === 0) {
		return false
	}

	return event.presentationSlots.some((slot) => slot.judgeIds.length > 0)
}

function assignedSlotsForJudge(event: EventScorer, judgeId: string): EventPresentationSlot[] | null {
	if (!Array.isArray(event.presentationSlots) || event.presentationSlots.length === 0) {
		return null
	}

	if (!hasAnyAssignedJudges(event)) {
		return null
	}

	return event.presentationSlots.filter((slot) => slot.judgeIds.includes(judgeId))
}

function isJudgeAssignedToContestant(event: EventScorer, judgeId: string, contestantId: string): boolean {
	if (!Array.isArray(event.presentationSlots) || event.presentationSlots.length === 0) {
		return true
	}

	if (!hasAnyAssignedJudges(event)) {
		return true
	}

	return event.presentationSlots.some((slot) => slot.contestantId === contestantId && slot.judgeIds.includes(judgeId))
}

function normalizeJudgeAssignmentIds(event: EventScorer, rawJudgeIds: unknown): string[] {
	if (!Array.isArray(rawJudgeIds)) {
		throw new Error('Judge assignments must be an array of judge IDs.')
	}

	const cleanedJudgeIds = Array.from(new Set(rawJudgeIds.map((judgeId) => compactWhitespace(String(judgeId ?? ''))).filter((judgeId) => judgeId.length > 0)))

	if (cleanedJudgeIds.length === 0) {
		throw new Error('At least 1 judge must be assigned to a participant.')
	}

	const validJudgeIds = new Set(event.judges.map((judge) => judge.id))

	for (const judgeId of cleanedJudgeIds) {
		if (!validJudgeIds.has(judgeId)) {
			throw new Error('One or more selected judges are not part of this event.')
		}
	}

	return cleanedJudgeIds
}

function normalizeProgramTagAssignments(event: EventScorer, rawAssignments: unknown): Array<{ contestantId: string; programTag: EventProgramTag | null; section: string | null; noatScore: number | null }> {
	if (!Array.isArray(rawAssignments) || rawAssignments.length === 0) {
		throw new Error('Program tag assignments must include at least one participant.')
	}

	const validContestantIds = new Set(event.contestants.map((contestant) => contestant.id))
	const existingContestantById = new Map(event.contestants.map((c) => [c.id, c]))
	const byContestantId = new Map<string, { programTag: EventProgramTag | null; section: string | null; noatScore: number | null }>()

	for (const assignment of rawAssignments) {
		if (!assignment || typeof assignment !== 'object') {
			throw new Error('Invalid program tag assignment payload.')
		}

		const contestantId = compactWhitespace(String((assignment as { contestantId?: unknown }).contestantId ?? ''))
		if (contestantId.length === 0) {
			throw new Error('Program tag assignment is missing a participant ID.')
		}

		if (!validContestantIds.has(contestantId)) {
			throw new Error('Participant not found for this event.')
		}

		const programTag = normalizeContestantProgramTag((assignment as { programTag?: unknown }).programTag)

		// Preserve existing section and noatScore from the contestant if not provided in the assignment
		const existing = existingContestantById.get(contestantId)
		const rawSection = (assignment as { section?: unknown }).section
		const section = typeof rawSection === 'string' && rawSection.trim().length > 0 ? rawSection.trim() : (existing?.section ?? null)
		const rawNoatScore = (assignment as { noatScore?: unknown }).noatScore
		const noatScore = rawNoatScore != null && !Number.isNaN(Number(rawNoatScore)) ? Number(rawNoatScore) : (existing?.noatScore ?? null)

		byContestantId.set(contestantId, { programTag, section, noatScore })
	}

	return Array.from(byContestantId.entries()).map(([contestantId, data]) => ({ contestantId, programTag: data.programTag, section: data.section, noatScore: data.noatScore }))
}

function ensurePresentationSlotsForAssignmentUpdates(event: EventScorer): EventPresentationSlot[] {
	const existingSlots = Array.isArray(event.presentationSlots) ? event.presentationSlots : []
	const hasAnyJudgeAssigned = existingSlots.some((slot) => slot.judgeIds.length > 0)
	const existingSlotByContestantId = new Map(existingSlots.map((slot) => [slot.contestantId, slot]))
	const allJudgeIds = event.judges.map((judge) => judge.id)
	const validJudgeIds = new Set(allJudgeIds)

	return event.contestants.map((contestant, index) => {
		const existingSlot = existingSlotByContestantId.get(contestant.id)
		const baseJudgeIds = hasAnyJudgeAssigned ? (existingSlot?.judgeIds ?? allJudgeIds) : allJudgeIds
		const normalizedJudgeIds = Array.from(new Set(baseJudgeIds.filter((judgeId) => validJudgeIds.has(judgeId))))

		return {
			id: existingSlot?.id ?? randomUUID(),
			label: compactWhitespace(existingSlot?.label ?? '') || `Slot ${index + 1}`,
			contestantId: contestant.id,
			judgeIds: normalizedJudgeIds,
		}
	})
}

function buildSavedContestantIds(event: EventScorer, previousSubmission: EventScorer['submissions'][number] | undefined, savedContestantId: string): string[] {
	const validContestantIds = new Set(event.contestants.map((contestant) => contestant.id))

	if (!validContestantIds.has(savedContestantId)) {
		throw new Error('Contestant not found for this event.')
	}

	const savedIds = new Set<string>()

	if (previousSubmission) {
		for (const contestantId of savedContestantIdsForSubmission(event, previousSubmission)) {
			savedIds.add(contestantId)
		}
	}

	savedIds.add(savedContestantId)

	return Array.from(savedIds)
}

function normalizeIsoTimestamp(value: unknown, fallbackIso?: string): string {
	if (typeof value === 'string' && value.trim().length > 0) {
		const parsed = new Date(value)
		if (Number.isFinite(parsed.getTime())) {
			return parsed.toISOString()
		}
	}

	if (typeof fallbackIso === 'string' && fallbackIso.trim().length > 0) {
		const parsedFallback = new Date(fallbackIso)
		if (Number.isFinite(parsedFallback.getTime())) {
			return parsedFallback.toISOString()
		}
	}

	return new Date().toISOString()
}

function toMySqlDateTime(isoTimestamp: string): string {
	const normalizedIso = normalizeIsoTimestamp(isoTimestamp)
	return normalizedIso.slice(0, 23).replace('T', ' ')
}

function fromMySqlDateTime(value: unknown): string {
	if (value instanceof Date) {
		return value.toISOString()
	}

	const raw = compactWhitespace(String(value ?? ''))
	if (!raw) {
		return new Date().toISOString()
	}

	const withT = raw.includes('T') ? raw : raw.replace(' ', 'T')
	const withTimezone = /z$/i.test(withT) ? withT : `${withT}Z`
	const parsed = new Date(withTimezone)

	if (!Number.isFinite(parsed.getTime())) {
		return new Date().toISOString()
	}

	return parsed.toISOString()
}

function parseIntegerWithFallback(value: string | undefined, fallback: number): number {
	if (!value) {
		return fallback
	}

	const parsed = Number.parseInt(value, 10)
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return fallback
	}

	return parsed
}

function parseNonNegativeIntegerWithFallback(value: string | undefined, fallback: number): number {
	if (!value) {
		return fallback
	}

	const parsed = Number.parseInt(value, 10)
	if (!Number.isFinite(parsed) || parsed < 0) {
		return fallback
	}

	return parsed
}

function resolveEffectiveConnectionLimit(requestedLimit: number, serverMaxConnections: number | null): number {
	if (!Number.isFinite(serverMaxConnections) || !serverMaxConnections || serverMaxConnections <= 0) {
		return requestedLimit
	}

	const reservedConnections = parseIntegerWithFallback(process.env.EVENTSCORER_DB_RESERVED_CONNECTIONS, 5)
	const availableConnections = Math.max(1, serverMaxConnections - reservedConnections)
	return Math.max(1, Math.min(requestedLimit, availableConnections))
}

function normalizeDatabaseName(value: string | undefined): string {
	const normalized = compactWhitespace(value ?? '')
	if (!normalized) {
		return 'shareme_eventscorer'
	}

	if (!/^[A-Za-z0-9_]+$/.test(normalized)) {
		throw new Error('Database name may only contain letters, numbers, and underscores.')
	}

	return normalized
}

function buildDatabaseConfig(): DatabaseConfig {
	const host = compactWhitespace(process.env.EVENTSCORER_DB_HOST ?? process.env.MYSQL_HOST ?? process.env.DB_HOST ?? '127.0.0.1')
	const port = parseIntegerWithFallback(process.env.EVENTSCORER_DB_PORT ?? process.env.MYSQL_PORT ?? process.env.DB_PORT, 3306)
	const user = compactWhitespace(process.env.EVENTSCORER_DB_USER ?? process.env.MYSQL_USER ?? process.env.DB_USER ?? '')
	const password = process.env.EVENTSCORER_DB_PASSWORD ?? process.env.MYSQL_PASSWORD ?? process.env.DB_PASSWORD ?? ''
	const database = normalizeDatabaseName(process.env.EVENTSCORER_DB_NAME ?? process.env.MYSQL_DATABASE ?? process.env.DB_NAME)
	assertTestModeDatabase(database)
	const connectionLimit = parseIntegerWithFallback(process.env.EVENTSCORER_DB_POOL_SIZE ?? process.env.MYSQL_POOL_SIZE, 4)
	const queueLimit = parseNonNegativeIntegerWithFallback(process.env.EVENTSCORER_DB_QUEUE_LIMIT ?? process.env.MYSQL_QUEUE_LIMIT, 200)
	const defaultMaxIdle = Math.min(connectionLimit, 2)
	const requestedMaxIdle = parseNonNegativeIntegerWithFallback(process.env.EVENTSCORER_DB_MAX_IDLE ?? process.env.MYSQL_MAX_IDLE, defaultMaxIdle)
	const maxIdle = Math.min(connectionLimit, Math.max(1, requestedMaxIdle))
	const idleTimeoutMs = parseIntegerWithFallback(process.env.EVENTSCORER_DB_IDLE_TIMEOUT_MS ?? process.env.MYSQL_IDLE_TIMEOUT_MS, 15000)

	if (!host) {
		throw new Error('Database host is required.')
	}

	if (!user) {
		throw new Error('Database user is required. Set EVENTSCORER_DB_USER in .env.')
	}

	return {
		host,
		port,
		user,
		password,
		database,
		connectionLimit,
		queueLimit,
		maxIdle,
		idleTimeoutMs,
	}
}

async function getPool(): Promise<Pool> {
	const existingPoolPromise = eventScorerGlobalState.__eventScorerPoolPromise
	if (existingPoolPromise) {
		const pool = await existingPoolPromise
		await ensureSchemaVersion(pool)
		return pool
	}

	const initializingPoolPromise = initializePool().catch((error) => {
		if (eventScorerGlobalState.__eventScorerPoolPromise === initializingPoolPromise) {
			eventScorerGlobalState.__eventScorerPoolPromise = null
		}

		throw error
	})

	eventScorerGlobalState.__eventScorerPoolPromise = initializingPoolPromise
	const pool = await initializingPoolPromise
	await ensureSchemaVersion(pool)
	return pool
}

async function ensureSchemaVersion(pool: Pool): Promise<void> {
	const currentVersion = eventScorerGlobalState.__eventScorerSchemaVersion ?? 0
	if (currentVersion >= EVENTSCORER_SCHEMA_VERSION) {
		return
	}

	const existingSchemaPromise = eventScorerGlobalState.__eventScorerSchemaPromise
	if (existingSchemaPromise) {
		await existingSchemaPromise
		return
	}

	const schemaPromise = ensureSchema(pool)
		.then(() => {
			eventScorerGlobalState.__eventScorerSchemaVersion = EVENTSCORER_SCHEMA_VERSION
		})
		.finally(() => {
			if (eventScorerGlobalState.__eventScorerSchemaPromise === schemaPromise) {
				eventScorerGlobalState.__eventScorerSchemaPromise = null
			}
		})

	eventScorerGlobalState.__eventScorerSchemaPromise = schemaPromise
	await schemaPromise
}

// Design 2026-11-26-create-rubric-legend: an SQL import (Import DB) may replace the tables with an older layout, for
// example a backup made before rubric_legend_shown existed, while this process has already applied the schema. Run
// it again at once, so the missing columns are added (with their defaults) before the next read names them.
export async function reapplySchema(): Promise<void> {
	const pool = await getPool()
	await ensureSchema(pool)
	eventScorerGlobalState.__eventScorerSchemaVersion = EVENTSCORER_SCHEMA_VERSION
}

async function initializePool(): Promise<Pool> {
	const config = buildDatabaseConfig()
	let serverMaxConnections: number | null = null

	const bootstrap = await mysql.createConnection({
		host: config.host,
		port: config.port,
		user: config.user,
		password: config.password,
	})

	try {
		await bootstrap.query(`CREATE DATABASE IF NOT EXISTS \`${config.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)

		const [systemVariableRows] = await bootstrap.query<MysqlSystemVariableRow[]>(`SHOW VARIABLES LIKE 'max_connections'`)
		const parsedMaxConnections = Number(systemVariableRows[0]?.Value ?? 0)
		if (Number.isFinite(parsedMaxConnections) && parsedMaxConnections > 0) {
			serverMaxConnections = parsedMaxConnections
		}
	} finally {
		await bootstrap.end()
	}

	const effectiveConnectionLimit = resolveEffectiveConnectionLimit(config.connectionLimit, serverMaxConnections)
	if (effectiveConnectionLimit < config.connectionLimit && serverMaxConnections) {
		console.warn(`[eventscorer] MySQL max_connections=${serverMaxConnections}; capping pool size to ${effectiveConnectionLimit} (requested ${config.connectionLimit}).`)
	}

	const effectiveMaxIdle = Math.min(config.maxIdle, effectiveConnectionLimit)

	const pool = mysql.createPool({
		host: config.host,
		port: config.port,
		user: config.user,
		password: config.password,
		database: config.database,
		waitForConnections: true,
		connectionLimit: effectiveConnectionLimit,
		queueLimit: config.queueLimit,
		maxIdle: effectiveMaxIdle,
		idleTimeout: config.idleTimeoutMs,
		decimalNumbers: true,
		dateStrings: true,
		enableKeepAlive: true,
		keepAliveInitialDelay: 0,
	})

	await ensureSchemaVersion(pool)
	await migrateLegacyJsonIfNeeded(pool)
	return pool
}

async function ensureSchema(pool: Pool): Promise<void> {
	await applySchema((sql, params) => pool.execute(sql, params))
}

async function selectRows<T extends RowDataPacket>(executor: SqlExecutor, statement: string, params: SqlExecuteValues = []): Promise<T[]> {
	const [rows] = await executor.execute<T[]>(statement, params)
	return rows
}

function chunkArray<T>(items: T[], chunkSize: number): T[][] {
	if (chunkSize <= 0) {
		return [items]
	}

	const chunks: T[][] = []
	for (let index = 0; index < items.length; index += chunkSize) {
		chunks.push(items.slice(index, index + chunkSize))
	}

	return chunks
}

function normalizeLegacyContestants(value: unknown): EventContestant[] {
	if (!Array.isArray(value)) {
		return []
	}

	const seenContestantIds = new Set<string>()
	const normalized: EventContestant[] = []

	for (const rawContestant of value) {
		if (!rawContestant || typeof rawContestant !== 'object') {
			continue
		}

		const source = rawContestant as Partial<EventContestant>
		const name = compactWhitespace(String(source.name ?? ''))
		if (!name) {
			continue
		}

		let contestantId = compactWhitespace(String(source.id ?? ''))
		if (!contestantId || seenContestantIds.has(contestantId)) {
			contestantId = randomUUID()
		}
		seenContestantIds.add(contestantId)

		const entryType = normalizeContestantEntryType(source.entryType)
		const participants = normalizeContestantParticipants(source.participants)
		const programTag = parseProgramTag(source.programTag) ?? inferProgramTagFromContestantName(name)
		const noatScore = normalizeNoatScore((source as { noatScore?: unknown }).noatScore)

		normalized.push({
			id: contestantId,
			name,
			entryType,
			participants: entryType === 'group' && participants.length > 0 ? participants : undefined,
			programTag: programTag ?? undefined,
			noatScore: noatScore ?? undefined,
		})
	}

	return normalized
}

function normalizeLegacyJudges(value: unknown): EventJudge[] {
	if (!Array.isArray(value)) {
		return []
	}

	const seenJudgeIds = new Set<string>()
	const seenTokens = new Set<string>()
	const normalized: EventJudge[] = []

	for (const rawJudge of value) {
		if (!rawJudge || typeof rawJudge !== 'object') {
			continue
		}

		const source = rawJudge as Partial<EventJudge>
		const name = compactWhitespace(String(source.name ?? ''))
		if (!name) {
			continue
		}

		let judgeId = compactWhitespace(String(source.id ?? ''))
		if (!judgeId || seenJudgeIds.has(judgeId)) {
			judgeId = randomUUID()
		}
		seenJudgeIds.add(judgeId)

		let token = compactWhitespace(String(source.token ?? ''))
		if (!token || seenTokens.has(token)) {
			token = randomBytes(24).toString('hex')
		}
		seenTokens.add(token)

		const email = typeof source.email === 'string' ? compactWhitespace(source.email) : ''
		normalized.push({
			id: judgeId,
			name,
			email: email || undefined,
			token,
		})
	}

	return normalized
}

function normalizeLegacyCriteria(value: unknown): EventCriterion[] {
	if (!Array.isArray(value)) {
		return []
	}

	const seenCriterionIds = new Set<string>()
	const seenSubCriterionIds = new Set<string>()
	const normalizedCriteria: EventCriterion[] = []

	for (const rawCriterion of value) {
		if (!rawCriterion || typeof rawCriterion !== 'object') {
			continue
		}

		const sourceCriterion = rawCriterion as Partial<EventCriterion>
		const criterionName = compactWhitespace(String(sourceCriterion.name ?? ''))
		if (!criterionName) {
			continue
		}

		let criterionId = compactWhitespace(String(sourceCriterion.id ?? ''))
		if (!criterionId || seenCriterionIds.has(criterionId)) {
			criterionId = randomUUID()
		}
		seenCriterionIds.add(criterionId)

		const sourceSubCriteria = Array.isArray(sourceCriterion.subCriteria) ? sourceCriterion.subCriteria : []
		const normalizedSubCriteria: EventSubCriterion[] = []

		for (const rawSubCriterion of sourceSubCriteria) {
			if (!rawSubCriterion || typeof rawSubCriterion !== 'object') {
				continue
			}

			const sourceSubCriterion = rawSubCriterion as Partial<EventSubCriterion>
			const subCriterionName = compactWhitespace(String(sourceSubCriterion.name ?? ''))
			if (!subCriterionName) {
				continue
			}

			const maxScore = toPositiveNumberOrNull(sourceSubCriterion.maxScore)
			if (maxScore === null) {
				continue
			}

			let subCriterionId = compactWhitespace(String(sourceSubCriterion.id ?? ''))
			if (!subCriterionId || seenSubCriterionIds.has(subCriterionId)) {
				subCriterionId = randomUUID()
			}
			seenSubCriterionIds.add(subCriterionId)

			normalizedSubCriteria.push({
				id: subCriterionId,
				name: subCriterionName,
				maxScore,
			})
		}

		if (normalizedSubCriteria.length === 0) {
			continue
		}

		const criterionMaxScore = Math.round(normalizedSubCriteria.reduce((sum, subCriterion) => sum + subCriterion.maxScore, 0) * 1000) / 1000
		if (criterionMaxScore <= 0) {
			continue
		}

		normalizedCriteria.push({
			id: criterionId,
			name: criterionName,
			maxScore: criterionMaxScore,
			subCriteria: normalizedSubCriteria,
		})
	}

	return normalizedCriteria
}

function normalizeLegacyPresentationSlots(value: unknown, contestants: EventContestant[], judges: EventJudge[]): EventPresentationSlot[] | undefined {
	if (!Array.isArray(value) || value.length === 0) {
		return undefined
	}

	const validContestantIds = new Set(contestants.map((contestant) => contestant.id))
	const validJudgeIds = new Set(judges.map((judge) => judge.id))
	const usedContestantIds = new Set<string>()
	const seenSlotIds = new Set<string>()
	const normalizedSlots: EventPresentationSlot[] = []

	for (const rawSlot of value) {
		if (!rawSlot || typeof rawSlot !== 'object') {
			continue
		}

		const sourceSlot = rawSlot as Partial<EventPresentationSlot>
		const contestantId = compactWhitespace(String(sourceSlot.contestantId ?? ''))
		if (!contestantId || !validContestantIds.has(contestantId) || usedContestantIds.has(contestantId)) {
			continue
		}
		usedContestantIds.add(contestantId)

		let slotId = compactWhitespace(String(sourceSlot.id ?? ''))
		if (!slotId || seenSlotIds.has(slotId)) {
			slotId = randomUUID()
		}
		seenSlotIds.add(slotId)

		const rawJudgeIds = Array.isArray(sourceSlot.judgeIds) ? sourceSlot.judgeIds : []
		const judgeIds = Array.from(new Set(rawJudgeIds.map((judgeId) => compactWhitespace(String(judgeId ?? ''))).filter((judgeId) => judgeId.length > 0 && validJudgeIds.has(judgeId))))

		const label = compactWhitespace(String(sourceSlot.label ?? '')) || `Slot ${normalizedSlots.length + 1}`
		normalizedSlots.push({
			id: slotId,
			label,
			contestantId,
			judgeIds,
		})
	}

	if (normalizedSlots.length !== contestants.length) {
		return undefined
	}

	return normalizedSlots
}

function normalizeLegacySubmissions(event: EventScorer, value: unknown): JudgeSubmission[] {
	if (!Array.isArray(value)) {
		return []
	}

	const validJudgeIds = new Set(event.judges.map((judge) => judge.id))
	const validContestantIds = new Set(event.contestants.map((contestant) => contestant.id))
	const latestSubmissionByJudge = new Map<string, JudgeSubmission>()

	for (const rawSubmission of value) {
		if (!rawSubmission || typeof rawSubmission !== 'object') {
			continue
		}

		const sourceSubmission = rawSubmission as Partial<JudgeSubmission>
		const judgeId = compactWhitespace(String(sourceSubmission.judgeId ?? ''))
		if (!judgeId || !validJudgeIds.has(judgeId)) {
			continue
		}

		let normalizedScores: ScoreMatrix
		try {
			normalizedScores = normalizeScoreMatrix(event, sourceSubmission.scores ?? {})
		} catch {
			continue
		}

		const submittedAt = normalizeIsoTimestamp(sourceSubmission.submittedAt, event.createdAt)
		const savedContestantIds = Array.isArray(sourceSubmission.savedContestantIds) ? Array.from(new Set(sourceSubmission.savedContestantIds.map((contestantId) => compactWhitespace(String(contestantId ?? ''))).filter((contestantId) => validContestantIds.has(contestantId)))) : []
		let contestantDetails: JudgeContestantDetailsMap = {}

		try {
			contestantDetails = normalizeContestantDetails(event, sourceSubmission.contestantDetails)
		} catch {
			contestantDetails = {}
		}

		const normalizedSubmission: JudgeSubmission = {
			judgeId,
			submittedAt,
			scores: normalizedScores,
			savedContestantIds: savedContestantIds.length > 0 ? savedContestantIds : undefined,
			contestantDetails: Object.keys(contestantDetails).length > 0 ? contestantDetails : undefined,
		}

		const existingSubmission = latestSubmissionByJudge.get(judgeId)
		if (!existingSubmission) {
			latestSubmissionByJudge.set(judgeId, normalizedSubmission)
			continue
		}

		const existingTime = new Date(existingSubmission.submittedAt).getTime()
		const currentTime = new Date(submittedAt).getTime()
		if (!Number.isFinite(existingTime) || currentTime >= existingTime) {
			latestSubmissionByJudge.set(judgeId, normalizedSubmission)
		}
	}

	return Array.from(latestSubmissionByJudge.values())
}

function normalizeLegacyEventForImport(rawEvent: unknown): EventScorer | null {
	if (!rawEvent || typeof rawEvent !== 'object') {
		return null
	}

	const sourceEvent = rawEvent as Partial<EventScorer>
	const title = compactWhitespace(String(sourceEvent.title ?? ''))
	if (!title) {
		return null
	}

	const contestants = normalizeLegacyContestants(sourceEvent.contestants)
	if (contestants.length < 2) {
		return null
	}

	const judges = normalizeLegacyJudges(sourceEvent.judges)
	if (judges.length === 0) {
		return null
	}

	const criteria = normalizeLegacyCriteria(sourceEvent.criteria)
	if (criteria.length === 0) {
		return null
	}

	const rawEventId = compactWhitespace(String(sourceEvent.id ?? ''))
	const eventId = rawEventId || randomUUID()
	const description = compactWhitespace(String(sourceEvent.description ?? '')) || undefined
	const createdBy = compactWhitespace(String(sourceEvent.createdBy ?? '')) || undefined
	const createdAt = normalizeIsoTimestamp(sourceEvent.createdAt)
	const eventScoringType = parseEventScoringType(sourceEvent.eventScoringType) ?? inferEventScoringTypeFromCriteria(criteria)
	const rubricLegend = normalizeRubricLegendInput(sourceEvent.rubricLegend)
	const derivedDirectRatingConfig = deriveDirectRatingConfigFromCriteria(criteria)
	const directRatingConfig = sourceEvent.directRatingConfig !== undefined || derivedDirectRatingConfig ? normalizeDirectRatingConfig(sourceEvent.directRatingConfig, derivedDirectRatingConfig ?? undefined) : undefined
	const presentationSlots = normalizeLegacyPresentationSlots(sourceEvent.presentationSlots, contestants, judges)

	const normalizedEvent: EventScorer = {
		id: eventId,
		title,
		description,
		createdBy,
		eventScoringType,
		rubricLegend,
		// Events from the old JSON store show the legend, as they always did (owner: "keep old events").
		showRubricLegend: true,
		directRatingConfig,
		createdAt,
		contestants,
		judges,
		criteria,
		presentationSlots,
		submissions: [],
	}

	normalizedEvent.submissions = normalizeLegacySubmissions(normalizedEvent, sourceEvent.submissions)
	return normalizedEvent
}

async function migrateLegacyJsonIfNeeded(pool: Pool): Promise<void> {
	// D12 (Stage 4): only when asked (EVENTSCORER_IMPORT_JSON=1), never by itself.
	if (!shouldImportLegacyJson(process.env)) {
		return
	}

	const [countRow] = await selectRows<CountRow>(pool, `SELECT COUNT(*) AS total FROM ${TABLE_EVENTS}`)
	const existingEventCount = Number(countRow?.total ?? 0)
	if (existingEventCount > 0) {
		return
	}

	let rawFile: string
	try {
		rawFile = await readFile(LEGACY_DATA_FILE, 'utf8')
	} catch (error) {
		const maybeError = error as NodeJS.ErrnoException
		if (maybeError.code === 'ENOENT') {
			return
		}
		throw error
	}

	if (!rawFile.trim()) {
		return
	}

	let parsedStore: StoreShape
	try {
		parsedStore = JSON.parse(rawFile) as StoreShape
	} catch {
		return
	}

	if (!parsedStore || !Array.isArray(parsedStore.events) || parsedStore.events.length === 0) {
		return
	}

	const normalizedEvents: EventScorer[] = []
	const seenEventIds = new Set<string>()
	const seenJudgeTokens = new Set<string>()

	for (const rawEvent of parsedStore.events) {
		const normalized = normalizeLegacyEventForImport(rawEvent)
		if (!normalized) {
			continue
		}

		let normalizedEvent = normalized
		if (seenEventIds.has(normalizedEvent.id)) {
			normalizedEvent = { ...normalizedEvent, id: randomUUID() }
		}
		seenEventIds.add(normalizedEvent.id)

		const normalizedJudges = normalizedEvent.judges.map((judge) => {
			let token = judge.token
			while (seenJudgeTokens.has(token)) {
				token = randomBytes(24).toString('hex')
			}
			seenJudgeTokens.add(token)

			return token === judge.token ? judge : { ...judge, token }
		})

		normalizedEvents.push({
			...normalizedEvent,
			judges: normalizedJudges,
		})
	}

	if (normalizedEvents.length === 0) {
		return
	}

	const connection = await pool.getConnection()
	try {
		await connection.beginTransaction()
		for (const event of normalizedEvents) {
			await insertEventGraph(connection, event)
		}
		await connection.commit()
		console.info(`[eventscorer] Imported ${normalizedEvents.length} legacy event(s) from data/events.json into MySQL.`)
	} catch (error) {
		await connection.rollback()
		throw error
	} finally {
		connection.release()
	}
}

function buildPersistableScoreRows(event: EventScorer, scores: ScoreMatrix): PersistableScoreRow[] {
	const rows: PersistableScoreRow[] = []

	for (const contestant of event.contestants) {
		for (const criterion of event.criteria) {
			for (const subCriterion of criterion.subCriteria) {
				const rawScore = scores[contestant.id]?.[subCriterion.id] ?? 0
				const numericScore = Number(rawScore)
				if (!Number.isFinite(numericScore)) {
					continue
				}

				const roundedScore = Math.round(numericScore * 1000) / 1000
				if (roundedScore <= 0) {
					continue
				}

				rows.push({
					contestantId: contestant.id,
					subCriterionId: subCriterion.id,
					score: roundedScore,
				})
			}
		}
	}

	return rows
}

function buildPersistableContestantDetailRows(event: EventScorer, contestantDetails: JudgeContestantDetailsMap): PersistableContestantDetailRow[] {
	const rows: PersistableContestantDetailRow[] = []

	for (const contestant of event.contestants) {
		const details = contestantDetails[contestant.id]
		if (!details || typeof details !== 'object') {
			continue
		}

		const strand = normalizeContestantDetailText(details.strand, 255)
		const remark = normalizeContestantDetailText(details.remark, 255)
		const additionalInfo = normalizeContestantDetailText(details.additionalInfo, 2000)

		if (!strand && !remark && !additionalInfo) {
			continue
		}

		rows.push({
			contestantId: contestant.id,
			...(strand ? { strand } : {}),
			...(remark ? { remark } : {}),
			...(additionalInfo ? { additionalInfo } : {}),
		})
	}

	return rows
}

async function ensureSubmissionRow(connection: PoolConnection, eventId: string, judgeId: string, submittedAt: string): Promise<number> {
	await connection.execute(
		`INSERT INTO ${TABLE_SUBMISSIONS} (event_id, judge_id, submitted_at)
		 VALUES (?, ?, ?)
		 ON DUPLICATE KEY UPDATE submitted_at = VALUES(submitted_at)`,
		[eventId, judgeId, toMySqlDateTime(submittedAt)],
	)

	const submissionRows = await selectRows<SubmissionRow>(
		connection,
		`SELECT id, judge_id, submitted_at
		 FROM ${TABLE_SUBMISSIONS}
		 WHERE event_id = ? AND judge_id = ?
		 LIMIT 1`,
		[eventId, judgeId],
	)

	if (submissionRows.length === 0) {
		throw new Error('Unable to save submission.')
	}

	return Number(submissionRows[0].id)
}

async function replaceSavedContestantIds(connection: PoolConnection, submissionId: number, savedContestantIds: string[]): Promise<void> {
	await connection.execute(`DELETE FROM ${TABLE_SUBMISSION_SAVED_CONTESTANTS} WHERE submission_id = ?`, [submissionId])

	const uniqueSavedIds = Array.from(new Set(savedContestantIds.map((contestantId) => compactWhitespace(contestantId)).filter((contestantId) => contestantId.length > 0)))
	if (uniqueSavedIds.length === 0) {
		return
	}

	const chunks = chunkArray(uniqueSavedIds, 300)
	for (const chunk of chunks) {
		const placeholders = chunk.map(() => '(?, ?)').join(', ')
		const params = chunk.flatMap((contestantId) => [submissionId, contestantId])
		await connection.execute(`INSERT INTO ${TABLE_SUBMISSION_SAVED_CONTESTANTS} (submission_id, contestant_id) VALUES ${placeholders}`, params)
	}
}

async function replaceSubmissionScores(connection: PoolConnection, submissionId: number, scoreRows: PersistableScoreRow[]): Promise<void> {
	await connection.execute(`DELETE FROM ${TABLE_SUBMISSION_SCORES} WHERE submission_id = ?`, [submissionId])

	if (scoreRows.length === 0) {
		return
	}

	const chunks = chunkArray(scoreRows, 400)
	for (const chunk of chunks) {
		const placeholders = chunk.map(() => '(?, ?, ?, ?)').join(', ')
		const params = chunk.flatMap((row) => [submissionId, row.contestantId, row.subCriterionId, row.score])
		await connection.execute(`INSERT INTO ${TABLE_SUBMISSION_SCORES} (submission_id, contestant_id, subcriterion_id, score) VALUES ${placeholders}`, params)
	}
}

async function replaceSubmissionContestantDetails(connection: PoolConnection, submissionId: number, detailRows: PersistableContestantDetailRow[]): Promise<void> {
	await connection.execute(`DELETE FROM ${TABLE_SUBMISSION_CONTESTANT_DETAILS} WHERE submission_id = ?`, [submissionId])

	if (detailRows.length === 0) {
		return
	}

	const chunks = chunkArray(detailRows, 250)
	for (const chunk of chunks) {
		const placeholders = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')
		const params = chunk.flatMap((row) => [submissionId, row.contestantId, row.strand ?? null, row.remark ?? null, row.additionalInfo ?? null])
		await connection.execute(`INSERT INTO ${TABLE_SUBMISSION_CONTESTANT_DETAILS} (submission_id, contestant_id, strand, remark, additional_info) VALUES ${placeholders}`, params)
	}
}

async function upsertSubmissionWithScores(connection: PoolConnection, event: EventScorer, judgeId: string, submittedAt: string, scores: ScoreMatrix, savedContestantIds: string[], contestantDetails: JudgeContestantDetailsMap): Promise<void> {
	const submissionId = await ensureSubmissionRow(connection, event.id, judgeId, submittedAt)
	const scoreRows = buildPersistableScoreRows(event, scores)
	const detailRows = buildPersistableContestantDetailRows(event, contestantDetails)

	await replaceSubmissionScores(connection, submissionId, scoreRows)
	await replaceSubmissionContestantDetails(connection, submissionId, detailRows)
	await replaceSavedContestantIds(connection, submissionId, savedContestantIds)
}

async function insertEventGraph(connection: PoolConnection, event: EventScorer): Promise<void> {
	await connection.execute(
		`INSERT INTO ${TABLE_EVENTS} (id, title, description, created_by, event_scoring_type, rubric_legend_json, rubric_legend_shown, direct_rating_config_json, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[event.id, event.title, event.description ?? null, event.createdBy ?? null, normalizeEventScoringType(event.eventScoringType), JSON.stringify(normalizeRubricLegendInput(event.rubricLegend)), event.showRubricLegend === false ? 0 : 1, event.directRatingConfig ? JSON.stringify(normalizeDirectRatingConfig(event.directRatingConfig)) : null, toMySqlDateTime(event.createdAt)],
	)

	for (let contestantIndex = 0; contestantIndex < event.contestants.length; contestantIndex += 1) {
		const contestant = event.contestants[contestantIndex]
		const entryType = normalizeContestantEntryType(contestant.entryType)
		const programTag = normalizeContestantProgramTag(contestant.programTag)
		const noatScore = normalizeNoatScore(contestant.noatScore)

		await connection.execute(
			`INSERT INTO ${TABLE_CONTESTANTS} (id, event_id, name, entry_type, program_tag, section, noat_score, academic_track, laptop_available, sort_order)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[contestant.id, event.id, contestant.name, entryType, programTag, contestant.section ?? null, noatScore, contestant.academicTrack ?? null, contestant.laptopAvailable ?? null, contestantIndex],
		)

		const participants = entryType === 'group' && Array.isArray(contestant.participants) ? contestant.participants : []
		for (let participantIndex = 0; participantIndex < participants.length; participantIndex += 1) {
			const participantName = compactWhitespace(participants[participantIndex] ?? '')
			if (!participantName) {
				continue
			}

			await connection.execute(
				`INSERT INTO ${TABLE_CONTESTANT_PARTICIPANTS} (contestant_id, participant_name, sort_order)
				 VALUES (?, ?, ?)`,
				[contestant.id, participantName, participantIndex],
			)
		}
	}

	for (let judgeIndex = 0; judgeIndex < event.judges.length; judgeIndex += 1) {
		const judge = event.judges[judgeIndex]
		const token = compactWhitespace(judge.token)
		if (!token) {
			throw new Error(`Judge token is missing for ${judge.name}.`)
		}

		await connection.execute(
			`INSERT INTO ${TABLE_JUDGES} (id, event_id, name, email, token, sort_order)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			[judge.id, event.id, judge.name, judge.email ?? null, token, judgeIndex],
		)
	}

	for (let criterionIndex = 0; criterionIndex < event.criteria.length; criterionIndex += 1) {
		const criterion = event.criteria[criterionIndex]
		let criterionTotal = 0

		for (const subCriterion of criterion.subCriteria) {
			criterionTotal += toPositiveNumber(subCriterion.maxScore, `Subcriterion max score (${criterion.name})`)
		}

		criterionTotal = Math.round(criterionTotal * 1000) / 1000
		if (criterionTotal <= 0) {
			throw new Error(`Criterion "${criterion.name}" must have total max score greater than 0.`)
		}

		await connection.execute(
			`INSERT INTO ${TABLE_CRITERIA} (id, event_id, name, max_score, sort_order)
			 VALUES (?, ?, ?, ?, ?)`,
			[criterion.id, event.id, criterion.name, criterionTotal, criterionIndex],
		)

		for (let subCriterionIndex = 0; subCriterionIndex < criterion.subCriteria.length; subCriterionIndex += 1) {
			const subCriterion = criterion.subCriteria[subCriterionIndex]
			const subCriterionMax = toPositiveNumber(subCriterion.maxScore, `Subcriterion max score (${criterion.name})`)

			await connection.execute(
				`INSERT INTO ${TABLE_SUBCRITERIA} (id, criterion_id, name, max_score, sort_order)
				 VALUES (?, ?, ?, ?, ?)`,
				[subCriterion.id, criterion.id, subCriterion.name, subCriterionMax, subCriterionIndex],
			)
		}
	}

	const validJudgeIds = new Set(event.judges.map((judge) => judge.id))
	if (Array.isArray(event.presentationSlots) && event.presentationSlots.length > 0) {
		for (let slotIndex = 0; slotIndex < event.presentationSlots.length; slotIndex += 1) {
			const slot = event.presentationSlots[slotIndex]
			await connection.execute(
				`INSERT INTO ${TABLE_PRESENTATION_SLOTS} (id, event_id, label, contestant_id, sort_order)
				 VALUES (?, ?, ?, ?, ?)`,
				[slot.id, event.id, slot.label, slot.contestantId, slotIndex],
			)

			const slotJudgeIds = Array.from(new Set(slot.judgeIds.filter((judgeId) => validJudgeIds.has(judgeId))))
			for (let judgeIndex = 0; judgeIndex < slotJudgeIds.length; judgeIndex += 1) {
				await connection.execute(
					`INSERT INTO ${TABLE_PRESENTATION_SLOT_JUDGES} (slot_id, judge_id, sort_order)
					 VALUES (?, ?, ?)`,
					[slot.id, slotJudgeIds[judgeIndex], judgeIndex],
				)
			}
		}
	}

	for (const submission of event.submissions) {
		const savedContestantIds = Array.from(savedContestantIdsForSubmission(event, submission))
		await upsertSubmissionWithScores(connection, event, submission.judgeId, submission.submittedAt, submission.scores, savedContestantIds, submission.contestantDetails ?? {})
	}
}

// D27: the admin editor shows a member criterion's rows once ("Student 1 - X" stands for every
// member) and sends the other members' rows back without their ids. After a rename (X to Y) an old
// "Student N - X" matches neither id nor name, so it follows Student 1: the old "Student 1 - X"
// keeps its id, its new name gives the new wording, and "Student N - X" maps to "Student N - Y".
function memberRenameTarget(oldCriterion: EventCriterion, newCriterion: EventCriterion, oldSub: EventCriterion['subCriteria'][number]): EventCriterion['subCriteria'][number] | undefined {
	const { memberLabel, displayName } = splitMemberCriterionName(oldSub.name)
	if (memberIndexFromLabel(memberLabel) === null) {
		return undefined
	}

	const sameWording = (name: string) => splitMemberCriterionName(name).displayName.toLowerCase() === displayName.toLowerCase()
	const oldFirstMember = oldCriterion.subCriteria.find((sub) => memberIndexFromLabel(splitMemberCriterionName(sub.name).memberLabel) === 1 && sameWording(sub.name))
	const newFirstMember = oldFirstMember ? newCriterion.subCriteria.find((sub) => sub.id === oldFirstMember.id) : undefined
	if (!newFirstMember) {
		return undefined
	}

	const target = `${memberLabel} - ${splitMemberCriterionName(newFirstMember.name).displayName}`.toLowerCase()
	return newCriterion.subCriteria.find((sub) => sub.name.toLowerCase() === target)
}

// B47: every row of an event is deleted here, deepest table first, and the event row last. On
// MySQL 9.7.4 `DELETE FROM es_events` with ON DELETE CASCADE left rows behind: one of the event's
// presentation slots and one submission (tables with two cascading parents), and the sub-criteria
// of every criterion but the first (a cascade two levels down). So no row of an event is left to a
// cascade: the editor's delete-and-insert then never meets an old id, and Delete leaves nothing.
async function deleteEventRows(connection: PoolConnection, eventId: string): Promise<void> {
	const eventSubmissions = `SELECT id FROM ${TABLE_SUBMISSIONS} WHERE event_id = ?`
	const eventSlots = `SELECT id FROM ${TABLE_PRESENTATION_SLOTS} WHERE event_id = ?`
	const eventContestants = `SELECT id FROM ${TABLE_CONTESTANTS} WHERE event_id = ?`
	const eventCriteria = `SELECT id FROM ${TABLE_CRITERIA} WHERE event_id = ?`
	const statements = [
		`DELETE FROM ${TABLE_SUBMISSION_SCORES} WHERE submission_id IN (${eventSubmissions})`,
		`DELETE FROM ${TABLE_SUBMISSION_SAVED_CONTESTANTS} WHERE submission_id IN (${eventSubmissions})`,
		`DELETE FROM ${TABLE_SUBMISSION_CONTESTANT_DETAILS} WHERE submission_id IN (${eventSubmissions})`,
		`DELETE FROM ${TABLE_SUBMISSIONS} WHERE event_id = ?`,
		`DELETE FROM ${TABLE_PRESENTATION_SLOT_JUDGES} WHERE slot_id IN (${eventSlots})`,
		`DELETE FROM ${TABLE_PRESENTATION_SLOTS} WHERE event_id = ?`,
		`DELETE FROM ${TABLE_CONTESTANT_PARTICIPANTS} WHERE contestant_id IN (${eventContestants})`,
		`DELETE FROM ${TABLE_SUBCRITERIA} WHERE criterion_id IN (${eventCriteria})`,
		`DELETE FROM ${TABLE_CONTESTANTS} WHERE event_id = ?`,
		`DELETE FROM ${TABLE_JUDGES} WHERE event_id = ?`,
		`DELETE FROM ${TABLE_CRITERIA} WHERE event_id = ?`,
		`DELETE FROM ${TABLE_EVENTS} WHERE id = ?`,
	]
	for (const statement of statements) {
		await connection.execute(statement, [eventId])
	}
}

async function replacePresentationSlotsForEvent(connection: PoolConnection, eventId: string, slots: EventPresentationSlot[]): Promise<void> {
	// B47: the slot judges go explicitly, not by cascade.
	await connection.execute(`DELETE FROM ${TABLE_PRESENTATION_SLOT_JUDGES} WHERE slot_id IN (SELECT id FROM ${TABLE_PRESENTATION_SLOTS} WHERE event_id = ?)`, [eventId])
	await connection.execute(`DELETE FROM ${TABLE_PRESENTATION_SLOTS} WHERE event_id = ?`, [eventId])

	for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
		const slot = slots[slotIndex]
		await connection.execute(
			`INSERT INTO ${TABLE_PRESENTATION_SLOTS} (id, event_id, label, contestant_id, sort_order)
			 VALUES (?, ?, ?, ?, ?)`,
			[slot.id, eventId, slot.label, slot.contestantId, slotIndex],
		)

		const uniqueJudgeIds = Array.from(new Set(slot.judgeIds.map((judgeId) => compactWhitespace(judgeId)).filter((judgeId) => judgeId.length > 0)))
		for (let judgeIndex = 0; judgeIndex < uniqueJudgeIds.length; judgeIndex += 1) {
			await connection.execute(
				`INSERT INTO ${TABLE_PRESENTATION_SLOT_JUDGES} (slot_id, judge_id, sort_order)
				 VALUES (?, ?, ?)`,
				[slot.id, uniqueJudgeIds[judgeIndex], judgeIndex],
			)
		}
	}
}

async function loadEventById(executor: SqlExecutor, eventId: string): Promise<EventScorer | undefined> {
	const eventRows = await selectRows<EventRow>(
		executor,
		`SELECT id, title, description, created_by, event_scoring_type, rubric_legend_json, rubric_legend_shown, direct_rating_config_json, created_at
		 FROM ${TABLE_EVENTS}
		 WHERE id = ?
		 LIMIT 1`,
		[eventId],
	)

	if (eventRows.length === 0) {
		return undefined
	}

	const eventRow = eventRows[0]

	const contestantRows = await selectRows<ContestantRow>(
		executor,
		`SELECT id, name, entry_type, program_tag, section, noat_score, academic_track, laptop_available, sort_order
		 FROM ${TABLE_CONTESTANTS}
		 WHERE event_id = ?
		 ORDER BY sort_order ASC, id ASC`,
		[eventId],
	)

	const contestantParticipantRows = await selectRows<ContestantParticipantRow>(
		executor,
		`SELECT cp.contestant_id, cp.participant_name, cp.sort_order
		 FROM ${TABLE_CONTESTANT_PARTICIPANTS} cp
		 INNER JOIN ${TABLE_CONTESTANTS} c ON c.id = cp.contestant_id
		 WHERE c.event_id = ?
		 ORDER BY cp.sort_order ASC, cp.id ASC`,
		[eventId],
	)

	const judgesRows = await selectRows<JudgeRow>(
		executor,
		`SELECT id, name, email, token, sort_order
		 FROM ${TABLE_JUDGES}
		 WHERE event_id = ?
		 ORDER BY sort_order ASC, id ASC`,
		[eventId],
	)

	const criteriaRows = await selectRows<CriterionRow>(
		executor,
		`SELECT id, name, max_score, sort_order
		 FROM ${TABLE_CRITERIA}
		 WHERE event_id = ?
		 ORDER BY sort_order ASC, id ASC`,
		[eventId],
	)

	const subCriteriaRows = await selectRows<SubCriterionRow>(
		executor,
		`SELECT sc.id, sc.criterion_id, sc.name, sc.max_score, sc.sort_order
		 FROM ${TABLE_SUBCRITERIA} sc
		 INNER JOIN ${TABLE_CRITERIA} c ON c.id = sc.criterion_id
		 WHERE c.event_id = ?
		 ORDER BY sc.sort_order ASC, sc.id ASC`,
		[eventId],
	)

	const presentationSlotRows = await selectRows<PresentationSlotRow>(
		executor,
		`SELECT id, label, contestant_id, sort_order
		 FROM ${TABLE_PRESENTATION_SLOTS}
		 WHERE event_id = ?
		 ORDER BY sort_order ASC, id ASC`,
		[eventId],
	)

	const presentationSlotJudgeRows = await selectRows<PresentationSlotJudgeRow>(
		executor,
		`SELECT psj.slot_id, psj.judge_id, psj.sort_order
		 FROM ${TABLE_PRESENTATION_SLOT_JUDGES} psj
		 INNER JOIN ${TABLE_PRESENTATION_SLOTS} ps ON ps.id = psj.slot_id
		 WHERE ps.event_id = ?
		 ORDER BY psj.sort_order ASC, psj.judge_id ASC`,
		[eventId],
	)

	const submissionRows = await selectRows<SubmissionRow>(
		executor,
		`SELECT id, judge_id, submitted_at
		 FROM ${TABLE_SUBMISSIONS}
		 WHERE event_id = ?
		 ORDER BY submitted_at ASC, id ASC`,
		[eventId],
	)

	const submissionSavedContestantRows = await selectRows<SubmissionSavedContestantRow>(
		executor,
		`SELECT ssc.submission_id, ssc.contestant_id
		 FROM ${TABLE_SUBMISSION_SAVED_CONTESTANTS} ssc
		 INNER JOIN ${TABLE_SUBMISSIONS} s ON s.id = ssc.submission_id
		 WHERE s.event_id = ?
		 ORDER BY ssc.contestant_id ASC`,
		[eventId],
	)

	const submissionScoreRows = await selectRows<SubmissionScoreRow>(
		executor,
		`SELECT ss.submission_id, ss.contestant_id, ss.subcriterion_id, ss.score
		 FROM ${TABLE_SUBMISSION_SCORES} ss
		 INNER JOIN ${TABLE_SUBMISSIONS} s ON s.id = ss.submission_id
		 WHERE s.event_id = ?
		 ORDER BY ss.contestant_id ASC, ss.subcriterion_id ASC`,
		[eventId],
	)

	const submissionContestantDetailRows = await selectRows<SubmissionContestantDetailRow>(
		executor,
		`SELECT scd.submission_id, scd.contestant_id, scd.strand, scd.remark, scd.additional_info
		 FROM ${TABLE_SUBMISSION_CONTESTANT_DETAILS} scd
		 INNER JOIN ${TABLE_SUBMISSIONS} s ON s.id = scd.submission_id
		 WHERE s.event_id = ?
		 ORDER BY scd.contestant_id ASC`,
		[eventId],
	)

	const participantsByContestantId = new Map<string, string[]>()
	for (const participantRow of contestantParticipantRows) {
		const participantList = participantsByContestantId.get(participantRow.contestant_id) ?? []
		participantList.push(participantRow.participant_name)
		participantsByContestantId.set(participantRow.contestant_id, participantList)
	}

	const contestants: EventContestant[] = contestantRows.map((contestantRow) => {
		const entryType = normalizeContestantEntryType(contestantRow.entry_type)
		const participants = participantsByContestantId.get(contestantRow.id) ?? []
		const programTag = parseProgramTag(contestantRow.program_tag) ?? inferProgramTagFromContestantName(contestantRow.name)
		const noatScore = normalizeNoatScore(contestantRow.noat_score)

		return {
			id: contestantRow.id,
			name: contestantRow.name,
			entryType,
			participants: entryType === 'group' && participants.length > 0 ? participants : undefined,
			programTag: programTag ?? undefined,
			section: typeof contestantRow.section === 'string' && contestantRow.section.length > 0 ? contestantRow.section : undefined,
			noatScore: noatScore ?? undefined,
			academicTrack: typeof contestantRow.academic_track === 'string' && contestantRow.academic_track.length > 0 ? contestantRow.academic_track : undefined,
			laptopAvailable: typeof contestantRow.laptop_available === 'string' && contestantRow.laptop_available.length > 0 ? contestantRow.laptop_available : undefined,
		}
	})

	const judges: EventJudge[] = judgesRows.map((judgeRow) => ({
		id: judgeRow.id,
		name: judgeRow.name,
		email: judgeRow.email ?? undefined,
		token: judgeRow.token,
	}))

	const subCriteriaByCriterionId = new Map<string, EventSubCriterion[]>()
	for (const subCriterionRow of subCriteriaRows) {
		const list = subCriteriaByCriterionId.get(subCriterionRow.criterion_id) ?? []
		list.push({
			id: subCriterionRow.id,
			name: subCriterionRow.name,
			maxScore: Number(subCriterionRow.max_score),
		})
		subCriteriaByCriterionId.set(subCriterionRow.criterion_id, list)
	}

	const criteria: EventCriterion[] = criteriaRows.map((criterionRow) => {
		const subCriteria = subCriteriaByCriterionId.get(criterionRow.id) ?? []
		const computedMaxScore = Math.round(subCriteria.reduce((sum, subCriterion) => sum + subCriterion.maxScore, 0) * 1000) / 1000
		const fallbackMaxScore = Number(criterionRow.max_score)

		return {
			id: criterionRow.id,
			name: criterionRow.name,
			maxScore: computedMaxScore > 0 ? computedMaxScore : fallbackMaxScore,
			subCriteria,
		}
	})

	const judgeIdsBySlotId = new Map<string, string[]>()
	for (const slotJudgeRow of presentationSlotJudgeRows) {
		const list = judgeIdsBySlotId.get(slotJudgeRow.slot_id) ?? []
		list.push(slotJudgeRow.judge_id)
		judgeIdsBySlotId.set(slotJudgeRow.slot_id, list)
	}

	const presentationSlots = presentationSlotRows.length
		? presentationSlotRows.map((slotRow) => ({
				id: slotRow.id,
				label: slotRow.label,
				contestantId: slotRow.contestant_id,
				judgeIds: judgeIdsBySlotId.get(slotRow.id) ?? [],
			}))
		: undefined

	const savedContestantIdsBySubmissionId = new Map<number, string[]>()
	for (const savedRow of submissionSavedContestantRows) {
		const list = savedContestantIdsBySubmissionId.get(savedRow.submission_id) ?? []
		list.push(savedRow.contestant_id)
		savedContestantIdsBySubmissionId.set(savedRow.submission_id, list)
	}

	const scoresBySubmissionId = new Map<number, ScoreMatrix>()
	for (const scoreRow of submissionScoreRows) {
		const submissionScores = scoresBySubmissionId.get(scoreRow.submission_id) ?? {}
		const contestantScores = submissionScores[scoreRow.contestant_id] ?? {}
		contestantScores[scoreRow.subcriterion_id] = Math.round(Number(scoreRow.score) * 1000) / 1000
		submissionScores[scoreRow.contestant_id] = contestantScores
		scoresBySubmissionId.set(scoreRow.submission_id, submissionScores)
	}

	const contestantDetailsBySubmissionId = new Map<number, JudgeContestantDetailsMap>()
	for (const detailRow of submissionContestantDetailRows) {
		const strand = normalizeContestantDetailText(detailRow.strand, 255)
		const remark = normalizeContestantDetailText(detailRow.remark, 255)
		const additionalInfo = normalizeContestantDetailText(detailRow.additional_info, 2000)

		if (!strand && !remark && !additionalInfo) {
			continue
		}

		const submissionDetails = contestantDetailsBySubmissionId.get(detailRow.submission_id) ?? {}
		submissionDetails[detailRow.contestant_id] = {
			...(strand ? { strand } : {}),
			...(remark ? { remark } : {}),
			...(additionalInfo ? { additionalInfo } : {}),
		}
		contestantDetailsBySubmissionId.set(detailRow.submission_id, submissionDetails)
	}

	const submissions: JudgeSubmission[] = submissionRows.map((submissionRow) => {
		const scores = scoresBySubmissionId.get(submissionRow.id) ?? {}
		const savedContestantIds = savedContestantIdsBySubmissionId.get(submissionRow.id) ?? []
		const contestantDetails = contestantDetailsBySubmissionId.get(submissionRow.id)

		return {
			judgeId: submissionRow.judge_id,
			submittedAt: fromMySqlDateTime(submissionRow.submitted_at),
			scores,
			savedContestantIds: savedContestantIds.length > 0 ? Array.from(new Set(savedContestantIds)) : undefined,
			contestantDetails: contestantDetails && Object.keys(contestantDetails).length > 0 ? contestantDetails : undefined,
		}
	})

	const eventScoringType = parseEventScoringType(eventRow.event_scoring_type) ?? inferEventScoringTypeFromCriteria(criteria)
	const rubricLegend = parseStoredRubricLegend(eventRow.rubric_legend_json)
	const directRatingConfig = parseStoredDirectRatingConfig(eventRow.direct_rating_config_json, criteria)

	return {
		id: eventRow.id,
		title: eventRow.title,
		description: eventRow.description ?? undefined,
		createdBy: eventRow.created_by ?? undefined,
		eventScoringType,
		rubricLegend,
		showRubricLegend: Number(eventRow.rubric_legend_shown ?? 1) !== 0,
		directRatingConfig,
		createdAt: fromMySqlDateTime(eventRow.created_at),
		contestants,
		judges,
		criteria,
		presentationSlots,
		submissions,
	}
}

export async function listEvents(): Promise<EventScorer[]> {
	const pool = await getPool()
	const eventIdRows = await selectRows<EventIdRow>(pool, `SELECT id FROM ${TABLE_EVENTS} ORDER BY created_at DESC, id DESC`)

	const events: EventScorer[] = []
	for (const row of eventIdRows) {
		const event = await loadEventById(pool, row.id)
		if (event) {
			events.push(event)
		}
	}

	return events
}

export async function listEventSummaries(): Promise<EventSummary[]> {
	const events = await listEvents()

	return events.map((event) => ({
		id: event.id,
		title: event.title,
		createdAt: event.createdAt,
		contestantCount: event.contestants.length,
		judgeCount: event.judges.length,
		submittedJudgeCount: countSubmittedJudges(event),
		isDirectRating: detectDirectRatingScoreFields(event.criteria).length > 0,
	}))
}

export async function listJudgeDirectory(): Promise<JudgeDirectoryItem[]> {
	const pool = await getPool()
	const rows = await selectRows<JudgeDirectoryRow>(
		pool,
		`SELECT j.name, j.email, e.created_at
		 FROM ${TABLE_JUDGES} AS j
		 INNER JOIN ${TABLE_EVENTS} AS e ON e.id = j.event_id
		 WHERE TRIM(j.name) <> ''
		 ORDER BY e.created_at DESC, j.sort_order ASC`,
	)

	const byName = new Map<string, JudgeDirectoryItem>()

	for (const row of rows) {
		const name = compactWhitespace(row.name)
		if (!name) {
			continue
		}

		const key = name.toLowerCase()
		const normalizedEmail = row.email ? compactWhitespace(row.email) : ''
		const lastUsedAt = fromMySqlDateTime(row.created_at)
		const existing = byName.get(key)

		if (!existing) {
			byName.set(key, {
				name,
				...(normalizedEmail ? { email: normalizedEmail } : {}),
				lastUsedAt,
				usageCount: 1,
			})
			continue
		}

		if (!existing.email && normalizedEmail) {
			existing.email = normalizedEmail
		}

		if (new Date(lastUsedAt).getTime() > new Date(existing.lastUsedAt).getTime()) {
			existing.lastUsedAt = lastUsedAt
		}

		existing.usageCount += 1
	}

	const judges = Array.from(byName.values())
	judges.sort((left, right) => {
		const dateDiff = new Date(right.lastUsedAt).getTime() - new Date(left.lastUsedAt).getTime()
		if (dateDiff !== 0) {
			return dateDiff
		}
		return left.name.localeCompare(right.name, 'en', { sensitivity: 'base' })
	})

	return judges
}

export async function createEvent(input: CreateEventInput): Promise<EventScorer> {
	const event = buildEvent(input)
	const pool = await getPool()
	const connection = await pool.getConnection()

	try {
		await connection.beginTransaction()
		await insertEventGraph(connection, event)
		await connection.commit()
		return event
	} catch (error) {
		await connection.rollback()
		throw error
	} finally {
		connection.release()
	}
}

export async function getEventById(eventId: string): Promise<EventScorer | undefined> {
	const pool = await getPool()
	return loadEventById(pool, eventId)
}

export async function deleteEventById(eventId: string): Promise<void> {
	const normalizedEventId = compactWhitespace(eventId)
	if (!normalizedEventId) {
		throw new Error('Event ID is required.')
	}

	const pool = await getPool()
	const existingEvent = await loadEventById(pool, normalizedEventId)
	if (!existingEvent) {
		throw new Error('Event not found.')
	}

	const connection = await pool.getConnection()
	try {
		await connection.beginTransaction()
		await deleteEventRows(connection, normalizedEventId)
		await connection.commit()
	} catch (error) {
		await connection.rollback()
		throw error
	} finally {
		connection.release()
	}
}

/**
 * D8 (Stage 4): an event write's first statement. It waits for judge saves in flight (they hold the event row FOR
 * SHARE) and for other event writes; REPEATABLE READ takes its snapshot at the first plain read after it, so every
 * read of the write sees what they committed.
 */
/** B88 (Phase 6 batch 4): an event write's time, as a judge save's (stage 3): the page's request is cut at 30 s on its
 * way through and then queued and sent again, so the write gives up well before. */
export const EVENT_WRITE_BUDGET_MS = 15_000

/**
 * Runs one event write (`work`, between BEGIN and COMMIT) as one transaction, run again on a deadlock or a lock wait
 * timeout (D21). It has EVENT_WRITE_BUDGET_MS in all: each lock wait is cut at 5 s, no try starts after the budget,
 * and a write that reaches its COMMIT later rolls back instead. Then it throws SaveBusyError (the route answers 503 and
 * the page keeps the save), so a write the page gave up on never lands after the one it sends again.
 */
async function runEventWrite<T>(work: (connection: PoolConnection) => Promise<T>): Promise<T> {
	const deadline = Date.now() + EVENT_WRITE_BUDGET_MS
	const pool = await getPool()
	return withTxRetry(async () => {
		if (Date.now() >= deadline) throw new SaveBusyError()
		const connection = await pool.getConnection()
		let lockWaitSet = false
		try {
			const left = deadline - Date.now()
			if (left <= 0) throw new SaveBusyError()
			await connection.query('SET SESSION innodb_lock_wait_timeout = ?', [Math.max(1, Math.min(JUDGE_SAVE_LOCK_WAIT_SECONDS, Math.ceil(left / 1000)))])
			lockWaitSet = true
			await connection.beginTransaction()
			const result = await work(connection)
			if (Date.now() >= deadline) throw new SaveBusyError()
			await connection.commit()
			return result
		} catch (error) {
			await connection.rollback().catch(() => {})
			throw error
		} finally {
			// The pooled connection goes back with the server's own lock wait.
			if (lockWaitSet) await connection.query('SET SESSION innodb_lock_wait_timeout = DEFAULT').catch(() => {})
			connection.release()
		}
	})
}

async function lockEventForWrite(connection: PoolConnection, eventId: string): Promise<void> {
	const rows = await selectRows<RowDataPacket>(connection, `SELECT id FROM ${TABLE_EVENTS} WHERE id = ? FOR UPDATE`, [eventId])
	if (rows.length === 0) {
		throw new Error('Event not found.')
	}
}

export async function updateContestantJudgeAssignments(eventId: string, contestantId: string, rawJudgeIds: unknown): Promise<EventScorer> {
	return runEventWrite((connection) => updateContestantJudgeAssignmentsOnce(connection, eventId, contestantId, rawJudgeIds))
}

async function updateContestantJudgeAssignmentsOnce(connection: PoolConnection, eventId: string, contestantId: string, rawJudgeIds: unknown): Promise<EventScorer> {
	await lockEventForWrite(connection, eventId)

	const event = await loadEventById(connection, eventId)
	if (!event) {
		throw new Error('Event not found.')
	}

	const contestantExists = event.contestants.some((contestant) => contestant.id === contestantId)
	if (!contestantExists) {
		throw new Error('Contestant not found for this event.')
	}

	const updatedJudgeIds = normalizeJudgeAssignmentIds(event, rawJudgeIds)
	const updatedSlots = ensurePresentationSlotsForAssignmentUpdates(event).map((slot) => (slot.contestantId === contestantId ? { ...slot, judgeIds: updatedJudgeIds } : slot))
	const assignedJudgeIdsByContestant = new Map(updatedSlots.map((slot) => [slot.contestantId, new Set(slot.judgeIds)]))

	const updatedSubmissions = event.submissions.map((submission) => {
		const filteredSavedContestantIds = Array.from(savedContestantIdsForSubmission(event, submission)).filter((savedContestantId) => {
			const assignedJudgeIds = assignedJudgeIdsByContestant.get(savedContestantId)
			if (!assignedJudgeIds) {
				return true
			}

			return assignedJudgeIds.has(submission.judgeId)
		})

		return {
			...submission,
			savedContestantIds: filteredSavedContestantIds,
		}
	})

	const updatedEvent: EventScorer = {
		...event,
		presentationSlots: updatedSlots,
		submissions: updatedSubmissions,
	}

	await replacePresentationSlotsForEvent(connection, eventId, updatedSlots)
	for (const submission of updatedSubmissions) {
		const submissionId = await ensureSubmissionRow(connection, eventId, submission.judgeId, submission.submittedAt)
		const savedContestantIds = Array.isArray(submission.savedContestantIds) ? submission.savedContestantIds : []
		await replaceSavedContestantIds(connection, submissionId, savedContestantIds)
	}

	return updatedEvent
}

// Stage 4 review: the program save (program tag, section, master NOAT) is an event write too: it takes the event lock
// first (D8), so an editor save waits for it and then meets the D28 check instead of writing over it.
export async function updateContestantProgramTags(eventId: string, rawAssignments: unknown): Promise<EventScorer> {
	return runEventWrite((connection) => updateContestantProgramTagsOnce(connection, eventId, rawAssignments))
}

async function updateContestantProgramTagsOnce(connection: PoolConnection, eventId: string, rawAssignments: unknown): Promise<EventScorer> {
	await lockEventForWrite(connection, eventId)

	const event = await loadEventById(connection, eventId)
	if (!event) {
		throw new Error('Event not found.')
	}

	const assignments = normalizeProgramTagAssignments(event, rawAssignments)
	const assignmentByContestantId = new Map(assignments.map((assignment) => [assignment.contestantId, assignment]))

	for (const assignment of assignments) {
		await connection.execute(
			`UPDATE ${TABLE_CONTESTANTS}
			 SET program_tag = ?, section = ?, noat_score = ?
			 WHERE event_id = ? AND id = ?`,
			[assignment.programTag, assignment.section ?? null, assignment.noatScore ?? null, eventId, assignment.contestantId],
		)
	}

	const updatedEvent: EventScorer = {
		...event,
		contestants: event.contestants.map((contestant) => {
			const matched = assignmentByContestantId.get(contestant.id)
			if (!matched) {
				return contestant
			}

			return {
				...contestant,
				programTag: matched.programTag ?? undefined,
				section: matched.section ?? contestant.section,
				noatScore: matched.noatScore ?? contestant.noatScore,
			}
		}),
	}

	return updatedEvent
}

/** D28 (Stage 4): an editor save made from an older copy of the event; the route answers 409 with this message. */
export class EventConflictError extends Error {
	constructor() {
		super('This event was changed in another tab or on another PC since you opened it. Your changes were not saved. Reload to see the current event, then make your changes again.')
		this.name = 'EventConflictError'
	}
}

/**
 * Saves the event editor's (or Update Rating Sheet's) whole event. `baseVersion` is the definition version the page
 * made it from (D28): checked under the event lock, a different one is an EventConflictError. Without it (an older
 * page) the save goes through as before. `droppedMembers`: the members the save took off a team whose scores it
 * dropped (D43), in entry then member order.
 */
export async function updateEventDefinition(eventId: string, rawInput: unknown, options: { baseVersion?: string } = {}): Promise<{ event: EventScorer; droppedMembers: DroppedMember[] }> {
	return runEventWrite((connection) => updateEventDefinitionOnce(connection, eventId, rawInput, options.baseVersion))
}

async function updateEventDefinitionOnce(connection: PoolConnection, eventId: string, rawInput: unknown, baseVersion: string | undefined): Promise<{ event: EventScorer; droppedMembers: DroppedMember[] }> {
	await lockEventForWrite(connection, eventId)

	const existingEvent = await loadEventById(connection, eventId)
	if (!existingEvent) {
		throw new Error('Event not found.')
	}
	if (baseVersion !== undefined && eventDefinitionVersion(existingEvent) !== baseVersion) {
		throw new EventConflictError()
	}

	const normalizedEvent = normalizeEventEditorInput(existingEvent, rawInput)

	await deleteEventRows(connection, eventId)
	await insertEventGraph(connection, normalizedEvent)

	// Restore previous submissions mapped to new UUIDs
	const subCriterionMap = new Map<string, string>()
	for (const oldCriterion of existingEvent.criteria) {
		const newCriterion = normalizedEvent.criteria.find((c) => c.id === oldCriterion.id) ?? normalizedEvent.criteria.find((c) => c.name === oldCriterion.name)
		if (!newCriterion) continue
		for (const oldSub of oldCriterion.subCriteria) {
			const newSub = newCriterion.subCriteria.find((s) => s.id === oldSub.id) ?? newCriterion.subCriteria.find((s) => s.name === oldSub.name) ?? memberRenameTarget(oldCriterion, newCriterion, oldSub)
			if (newSub) {
				subCriterionMap.set(oldSub.id, newSub.id)
			}
		}
	}

	// D43 (owner 2026-12-04 "Scores follow the person"): a member row's scores follow the member by name when the save
	// changes a team's list. A member still on the team takes them to the row of their new number (same wording); a member
	// no longer on it loses them, and is named when any judge gave them a score above 0.
	const oldContestantsById = new Map(existingEvent.contestants.map((c) => [c.id, c]))
	const newContestantsById = new Map(normalizedEvent.contestants.map((c) => [c.id, c]))
	const memberMoves = new Map<string, Map<number, number | null>>()
	for (const [contestantId, newContestant] of newContestantsById) {
		const oldContestant = oldContestantsById.get(contestantId)
		if (oldContestant) memberMoves.set(contestantId, memberIndexMap(oldContestant.participants ?? [], newContestant.participants ?? []))
	}
	const oldSubById = new Map(existingEvent.criteria.flatMap((criterion) => criterion.subCriteria.map((sub) => [sub.id, { sub, criterion }] as const)))
	const newCriterionBySubId = new Map(normalizedEvent.criteria.flatMap((criterion) => criterion.subCriteria.map((sub) => [sub.id, criterion] as const)))
	// Where an old cell of an entry goes: its new sub id (null: dropped), whether it moved to another member, and the old
	// member number when that member is no longer on the team. A moved cell's row is member 1's of the same wording when
	// the save deleted the cell's own row (the team got smaller); with no such row the cell goes, as a deleted row's do.
	const targetOf = (contestantId: string, oldSubId: string): { subId: string | null; moved: boolean; droppedMember?: number } => {
		const mapped = subCriterionMap.get(oldSubId) ?? null
		const old = oldSubById.get(oldSubId)
		const moves = memberMoves.get(contestantId)
		const memberIndex = old && isMemberRowName(old.sub.name) ? memberIndexFromLabel(splitMemberCriterionName(old.sub.name).memberLabel) : null
		if (!old || !moves || memberIndex === null || !moves.has(memberIndex)) return { subId: mapped, moved: false }
		const newIndex = moves.get(memberIndex) as number | null
		if (newIndex === null) return { subId: null, moved: false, droppedMember: memberIndex }
		if (newIndex === memberIndex) return { subId: mapped, moved: false }
		const firstMemberRow = sameRowForMember(old.criterion.subCriteria, old.sub.name, 1)
		const anchorId = mapped ?? (firstMemberRow ? subCriterionMap.get(firstMemberRow.id) : undefined)
		const anchorCriterion = anchorId ? newCriterionBySubId.get(anchorId) : undefined
		const anchor = anchorCriterion?.subCriteria.find((sub) => sub.id === anchorId)
		const target = anchor && anchorCriterion ? sameRowForMember(anchorCriterion.subCriteria, anchor.name, newIndex) : undefined
		return { subId: target?.id ?? null, moved: true }
	}
	const contestantOrder = new Map(normalizedEvent.contestants.map((c, index) => [c.id, index]))
	const dropped = new Map<string, { contestantId: string; memberIndex: number }>()
	const noteDropped = (contestantId: string, memberIndex: number, score: number) => {
		if (Number(score) > 0) dropped.set(`${contestantId}:${memberIndex}`, { contestantId, memberIndex })
	}

	const validContestantIds = new Set(normalizedEvent.contestants.map((c) => c.id))
	const validJudgeIds = new Set(normalizedEvent.judges.map((j) => j.id))
	// B56 (owner 2026-11-26): a judge this save takes off an entry no longer counts there, as Edit Judge does (the score
	// itself is kept). Only assignments this save removes are dropped from a judge's saved list; a judge left with no
	// list counts only where still assigned (savedContestantIdsForSubmission).
	const assignedBefore = new Map(existingEvent.contestants.map((c) => [c.id, new Set(assignedJudgeIdsForContestant(existingEvent, c.id))]))
	const assignedAfter = new Map(normalizedEvent.contestants.map((c) => [c.id, new Set(assignedJudgeIdsForContestant(normalizedEvent, c.id))]))
	const unassignedBySave = (judgeId: string, contestantId: string) => (assignedBefore.get(contestantId)?.has(judgeId) ?? false) && !(assignedAfter.get(contestantId)?.has(judgeId) ?? false)

	for (const oldSubmission of existingEvent.submissions) {
		if (!validJudgeIds.has(oldSubmission.judgeId)) {
			continue
		}

		const newScores: ScoreMatrix = {}
		for (const contestantId of Object.keys(oldSubmission.scores)) {
			if (!validContestantIds.has(contestantId)) continue
			const row: ScoreMatrix[string] = {}
			const movedCells: Array<[string, number]> = []
			for (const [oldSubId, score] of Object.entries(oldSubmission.scores[contestantId] ?? {})) {
				const target = targetOf(contestantId, oldSubId)
				if (target.droppedMember !== undefined) noteDropped(contestantId, target.droppedMember, score)
				if (!target.subId) continue
				if (target.moved) movedCells.push([target.subId, score])
				else row[target.subId] = score
			}
			// A member who moved takes their own row over whatever the row held before.
			for (const [subId, score] of movedCells) row[subId] = score
			newScores[contestantId] = row
		}

		const newSavedContestantIds = Array.isArray(oldSubmission.savedContestantIds)
			? oldSubmission.savedContestantIds.filter((id) => validContestantIds.has(id) && !unassignedBySave(oldSubmission.judgeId, id))
			: []

		const newContestantDetails: JudgeContestantDetailsMap = {}
		if (oldSubmission.contestantDetails) {
			for (const contestantId of Object.keys(oldSubmission.contestantDetails)) {
				if (validContestantIds.has(contestantId)) {
					newContestantDetails[contestantId] = oldSubmission.contestantDetails[contestantId]
				}
			}
		}

		await upsertSubmissionWithScores(
			connection,
			normalizedEvent,
			oldSubmission.judgeId,
			oldSubmission.submittedAt,
			newScores,
			newSavedContestantIds,
			newContestantDetails
		)

		normalizedEvent.submissions.push({
			...oldSubmission,
			scores: newScores,
			savedContestantIds: newSavedContestantIds,
			contestantDetails: newContestantDetails,
		})
	}

	const droppedMembers = [...dropped.values()]
		.sort((a, b) => (contestantOrder.get(a.contestantId) ?? 0) - (contestantOrder.get(b.contestantId) ?? 0) || a.memberIndex - b.memberIndex)
		.map(({ contestantId, memberIndex }) => ({
			contestantName: newContestantsById.get(contestantId)?.name ?? '',
			memberName: oldContestantsById.get(contestantId)?.participants?.[memberIndex - 1] ?? '',
		}))
	return { event: normalizedEvent, droppedMembers }
}

export async function getJudgeSessionByToken(token: string): Promise<JudgeSessionData | undefined> {
	const normalizedToken = compactWhitespace(token)
	if (!normalizedToken) {
		return undefined
	}

	const pool = await getPool()
	const judgeRows = await selectRows<JudgeLookupRow>(
		pool,
		`SELECT id, event_id
		 FROM ${TABLE_JUDGES}
		 WHERE token = ?
		 LIMIT 1`,
		[normalizedToken],
	)

	if (judgeRows.length === 0) {
		return undefined
	}

	const judgeLookup = judgeRows[0]
	const event = await loadEventById(pool, judgeLookup.event_id)
	if (!event) {
		return undefined
	}

	const judge = event.judges.find((candidate) => candidate.id === judgeLookup.id)
	if (!judge) {
		return undefined
	}

	const submission = event.submissions.find((item) => item.judgeId === judge.id)
	const assignedSlots = assignedSlotsForJudge(event, judge.id)
	const allSlots = Array.isArray(event.presentationSlots) && event.presentationSlots.length > 0 ? event.presentationSlots : undefined
	const contestantsById = new Map(event.contestants.map((contestant) => [contestant.id, contestant]))
	const orderedContestants = assignedSlots ? assignedSlots.map((slot) => contestantsById.get(slot.contestantId)).filter((contestant): contestant is EventContestant => Boolean(contestant)) : event.contestants

	return {
		event: {
			id: event.id,
			title: event.title,
			description: event.description,
			eventScoringType: event.eventScoringType,
			rubricLegend: event.rubricLegend,
			showRubricLegend: event.showRubricLegend,
			directRatingConfig: event.directRatingConfig,
			contestants: orderedContestants,
			criteria: event.criteria,
			presentationSlots: assignedSlots ?? allSlots,
		},
		judge: {
			id: judge.id,
			name: judge.name,
			email: judge.email,
		},
		submission,
	}
}

/**
 * A judge save the route refuses with its own status (D6, Stage 3): 400 for input it cannot take, 404 for a judge link,
 * event or contestant that is not there, 409 for an entry the judge is not assigned to. Any other error is the
 * server's own (a database error, say), answered 503 so the page keeps the save and tries it again.
 */
export class JudgeSaveError extends Error {
	readonly status: 400 | 404 | 409

	constructor(message: string, status: 400 | 404 | 409) {
		super(message)
		this.name = 'JudgeSaveError'
		this.status = status
	}
}

/** A judge save's time (B88): the page waits 20 s, so the server gives up within 15 s, each lock wait at most 5 s. */
export const JUDGE_SAVE_BUDGET_MS = 15_000
const JUDGE_SAVE_LOCK_WAIT_SECONDS = 5

/** D17 (Stage 4, owner 2026-12-01): the answer to a save holding scores for parts the sheet no longer has. */
export const RATING_SHEET_CHANGED = 'The rating sheet changed since this page was opened. Reload the page, then enter these scores again.'

/**
 * D17: whether a judge's row holds a score above 0 for a part the event no longer has (the page was opened before the
 * sheet changed: renamed or removed parts). Those scores used to be dropped while the save answered 200. A 0 or junk
 * there is ignored as before, and the judge page's own legacy-migrated-* keys are never such a part.
 */
function hasScoreForUnknownPart(event: EventScorer, row: Record<string, unknown>): boolean {
	const known = new Set(event.criteria.flatMap((criterion) => criterion.subCriteria.map((subCriterion) => subCriterion.id)))
	return Object.entries(row).some(([key, value]) => {
		if (known.has(key) || key.startsWith('legacy-migrated-')) return false
		const score = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
		return Number.isFinite(score) && score > 0
	})
}

/** A check of the sent scores or details that fails is the page's input: a 400, never a retry. */
function asInputError<T>(run: () => T): T {
	try {
		return run()
	} catch (error) {
		throw new JudgeSaveError(error instanceof Error && error.message ? error.message : 'The scores could not be read.', 400)
	}
}
/**
 * Saves one judge's scores for one contestant (D5/D9/D21, Stage 3). One transaction, retried on a deadlock or a lock
 * wait timeout: the event row is held FOR SHARE and this judge's submission row is locked before anything of it is
 * read, so two saves of one judge run one after the other and each sees the other's committed cells (READ COMMITTED).
 * Only this contestant's cells (merged cell by cell with the stored row, D39) and, when sent, its details are
 * validated and replaced; the other contestants' rows are left as they are. `scores` is that contestant's row;
 * `contestantDetails` undefined keeps the stored details (B45), an object (even empty) replaces them.
 *
 * The page gives a save 20 s, then keeps it and may send a newer one (B88). So a save has 15 s (`budgetMs`): each lock
 * wait is cut at 5 s, no try starts after the budget, and a save that reaches its COMMIT later rolls back instead.
 * It then answers 503, and the page keeps it.
 */
export async function submitJudgeScoresByToken(
	token: string,
	input: { contestantId: string; scores?: unknown; contestantDetails?: unknown; participants?: string[] },
	{ budgetMs = JUDGE_SAVE_BUDGET_MS }: { budgetMs?: number } = {},
): Promise<{ event: EventScorer; judge: EventJudge; submittedAt: string; membersChanged: boolean }> {
	const normalizedToken = compactWhitespace(token)
	if (!normalizedToken) {
		throw new JudgeSaveError('Judge link not found.', 404)
	}
	const contestantId = input.contestantId

	const deadline = Date.now() + budgetMs
	const outOfTime = () => new Error('The save ran out of time.')
	const pool = await getPool()
	return withTxRetry(async () => {
		if (Date.now() >= deadline) throw outOfTime()
		const connection = await pool.getConnection()
		let lockWaitSet = false
		try {
			const left = deadline - Date.now()
			if (left <= 0) throw outOfTime()
			await connection.query('SET SESSION innodb_lock_wait_timeout = ?', [Math.max(1, Math.min(JUDGE_SAVE_LOCK_WAIT_SECONDS, Math.ceil(left / 1000)))])
			lockWaitSet = true
			await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
			await connection.beginTransaction()

			const judgeRows = await selectRows<JudgeLookupRow>(
				connection,
				`SELECT id, event_id
				 FROM ${TABLE_JUDGES}
				 WHERE token = ?
				 LIMIT 1`,
				[normalizedToken],
			)
			if (judgeRows.length === 0) {
				throw new JudgeSaveError('Judge link not found.', 404)
			}
			const judgeLookup = judgeRows[0]

			// The event row is held FOR SHARE while this save runs (an editor's write of it waits; the copy of the event it
			// works from may still be older, D8), and this judge's submission row is locked before it is read: a second save
			// of the same judge waits here, then reads this one's committed cells.
			const eventLock = await selectRows<RowDataPacket>(connection, `SELECT id FROM ${TABLE_EVENTS} WHERE id = ? FOR SHARE`, [judgeLookup.event_id])
			if (eventLock.length === 0) {
				throw new JudgeSaveError('Event not found.', 404)
			}
			const submittedAt = new Date().toISOString()
			const submissionId = await ensureSubmissionRow(connection, judgeLookup.event_id, judgeLookup.id, submittedAt)
			await selectRows<RowDataPacket>(connection, `SELECT id FROM ${TABLE_SUBMISSIONS} WHERE id = ? FOR UPDATE`, [submissionId])

			const event = await loadEventById(connection, judgeLookup.event_id)
			if (!event) {
				throw new JudgeSaveError('Event not found.', 404)
			}
			const judge = event.judges.find((candidate) => candidate.id === judgeLookup.id)
			if (!judge) {
				throw new JudgeSaveError('Judge link not found.', 404)
			}
			const contestant = event.contestants.find((candidate) => candidate.id === contestantId)
			if (!contestant) {
				throw new JudgeSaveError('Contestant not found for this event.', 404)
			}
			if (!isJudgeAssignedToContestant(event, judge.id, contestantId)) {
				throw new JudgeSaveError('You are not assigned to score this presentation.', 409)
			}

			const previousSubmission = event.submissions.find((submission) => submission.judgeId === judge.id)
			// D39: cell by cell, so a cell the page did not send (a sub-criterion added after it loaded) keeps its stored value.
			const sentRow = input.scores && typeof input.scores === 'object' ? (input.scores as Record<string, unknown>) : {}
			if (hasScoreForUnknownPart(event, sentRow)) {
				throw new JudgeSaveError(RATING_SHEET_CHANGED, 400)
			}
			// D43 (owner 2026-12-04 "Move it to the person"): a page opened before the team changed sent the names it showed;
			// its cells go to those people's rows now, and a person no longer on the team loses theirs.
			const { cells: incomingRow, moved: membersChanged } = moveCellsToCurrentMembers(event.criteria, sentRow, input.participants ?? [], contestant.participants ?? [])
			const row = asInputError(() => normalizeContestantScores(event, contestant, { ...(previousSubmission?.scores[contestantId] ?? {}), ...incomingRow }))
			const details = input.contestantDetails === undefined ? undefined : (asInputError(() => normalizeContestantDetails(event, { [contestantId]: input.contestantDetails }))[contestantId] ?? {})
			const savedContestantIds = buildSavedContestantIds(event, previousSubmission, contestantId)

			// Only this contestant's rows are replaced.
			await connection.execute(`DELETE FROM ${TABLE_SUBMISSION_SCORES} WHERE submission_id = ? AND contestant_id = ?`, [submissionId, contestantId])
			const scoreRows = buildPersistableScoreRows(event, { [contestantId]: row })
			if (scoreRows.length > 0) {
				const placeholders = scoreRows.map(() => '(?, ?, ?, ?)').join(', ')
				await connection.execute(
					`INSERT INTO ${TABLE_SUBMISSION_SCORES} (submission_id, contestant_id, subcriterion_id, score) VALUES ${placeholders}`,
					scoreRows.flatMap((scoreRow) => [submissionId, scoreRow.contestantId, scoreRow.subCriterionId, scoreRow.score]),
				)
			}
			if (details !== undefined) {
				await connection.execute(`DELETE FROM ${TABLE_SUBMISSION_CONTESTANT_DETAILS} WHERE submission_id = ? AND contestant_id = ?`, [submissionId, contestantId])
				for (const detailRow of buildPersistableContestantDetailRows(event, { [contestantId]: details })) {
					await connection.execute(
						`INSERT INTO ${TABLE_SUBMISSION_CONTESTANT_DETAILS} (submission_id, contestant_id, strand, remark, additional_info) VALUES (?, ?, ?, ?, ?)`,
						[submissionId, detailRow.contestantId, detailRow.strand ?? null, detailRow.remark ?? null, detailRow.additionalInfo ?? null],
					)
				}
			}
			await replaceSavedContestantIds(connection, submissionId, savedContestantIds)
			// Past its budget the page may already hold a newer save of this contestant: this one must not land after it.
			if (Date.now() >= deadline) throw outOfTime()
			await connection.commit()

			// The answer's event (its judge counts) as it now stands for this judge.
			const contestantDetails = { ...(previousSubmission?.contestantDetails ?? {}) }
			if (details !== undefined) {
				if (Object.keys(details).length > 0) contestantDetails[contestantId] = details
				else delete contestantDetails[contestantId]
			}
			const submission = {
				judgeId: judge.id,
				scores: { ...(previousSubmission?.scores ?? {}), [contestantId]: row },
				submittedAt,
				savedContestantIds,
				contestantDetails: Object.keys(contestantDetails).length > 0 ? contestantDetails : undefined,
			}
			event.submissions = [...event.submissions.filter((candidate) => candidate.judgeId !== judge.id), submission]
			return { event, judge, submittedAt, membersChanged }
		} catch (error) {
			await connection.rollback().catch(() => {})
			throw error
		} finally {
			// The pooled connection goes back with the server's own lock wait.
			if (lockWaitSet) await connection.query('SET SESSION innodb_lock_wait_timeout = DEFAULT').catch(() => {})
			connection.release()
		}
	})
}
