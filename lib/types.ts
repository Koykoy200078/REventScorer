export type ScoreMatrix = Record<string, Record<string, number>>

export interface JudgeContestantDetails {
	strand?: string
	remark?: string
	additionalInfo?: string
}

export type JudgeContestantDetailsMap = Record<string, JudgeContestantDetails>

export interface JudgeInput {
	name: string
	email?: string
}

export type EventScoringType = 'standard' | 'final-oral-defense'
export type EventProgramTag = 'BSINT' | 'BSCS'

export type DirectScoreFieldKey = 'aveGpa' | 'noat' | 'interviewContent' | 'interviewComm' | 'interviewPers' | 'interviewInterest' | 'interviewSpecial'

export interface DirectRatingMaxScores {
	aveGpa: number
	noat: number
	interviewContent: number
	interviewComm: number
	interviewPers: number
	interviewInterest: number
	interviewSpecial: number
}

export type DirectRatingScoreWeights = Record<DirectScoreFieldKey, number>

export interface DirectRatingStrandBonusConfig {
	singleAlignedBonusPoints: number
	multiAlignedBonusPoints: number
	singleAlignedStrands: string[]
	multiAlignedStrands: string[]
}

export interface DirectRatingConfig {
	maxScores: DirectRatingMaxScores
	scoreWeights?: DirectRatingScoreWeights
	strandBonus: DirectRatingStrandBonusConfig
}

export type ContestantEntryType = 'group' | 'individual'

export interface ContestantInput {
	name: string
	entryType?: ContestantEntryType
	participants?: string[]
	programTag?: EventProgramTag | null
	section?: string
	noatScore?: number
	academicTrack?: string
	laptopAvailable?: string
}

export interface SubCriterionInput {
	id?: string
	name: string
	maxScore: number
}

export interface RubricLegendItem {
	score: number
	label: string
}

export interface CriterionInput {
	name: string
	subCriteria: SubCriterionInput[]
}

export interface PresentationSlotInput {
	label: string
	contestantIndex: number
	judgeNames: string[]
}

export interface AdminContestantEditorInput {
	id?: string
	name: string
	entryType?: ContestantEntryType
	participants?: string[]
	programTag?: EventProgramTag | null
	section?: string
	noatScore?: number | string | null
	academicTrack?: string
	laptopAvailable?: string
}

export interface AdminJudgeEditorInput {
	id?: string
	name: string
	email?: string
	token?: string
}

export interface AdminSubCriterionEditorInput {
	id?: string
	name: string
	maxScore: number
}

export interface AdminCriterionEditorInput {
	id?: string
	name: string
	subCriteria: AdminSubCriterionEditorInput[]
}

export interface AdminPresentationSlotEditorInput {
	id?: string
	label: string
	contestantId?: string
	contestantIndex?: number
	judgeIds?: string[]
	judgeNames?: string[]
}

export interface AdminEventEditorInput {
	title: string
	description?: string
	createdBy?: string
	eventScoringType?: EventScoringType
	rubricLegend?: RubricLegendItem[]
	/** The Rubric Legend switch; a payload without it keeps the event's own (a page opened before it existed). */
	showRubricLegend?: boolean
	directRatingConfig?: DirectRatingConfig
	contestants: AdminContestantEditorInput[]
	judges: AdminJudgeEditorInput[]
	criteria: AdminCriterionEditorInput[]
	presentationSlots?: AdminPresentationSlotEditorInput[]
}

export interface CreateEventInput {
	title: string
	description?: string
	createdBy?: string
	eventScoringType?: EventScoringType
	rubricLegend?: RubricLegendItem[]
	/** "Enable Rubric Legend"; absent means on, as every event was before the switch was saved. */
	showRubricLegend?: boolean
	directRatingConfig?: DirectRatingConfig
	contestants: Array<string | ContestantInput>
	judges: JudgeInput[]
	criteria: CriterionInput[]
	presentationSlots?: PresentationSlotInput[]
}

/** D43: a team member an editor save took off the team whose scores (above 0, from any judge) it dropped. */
export interface DroppedMember {
	contestantName: string
	memberName: string
}

export interface EventContestant {
	id: string
	name: string
	entryType?: ContestantEntryType
	participants?: string[]
	programTag?: EventProgramTag | null
	section?: string
	noatScore?: number
	academicTrack?: string
	laptopAvailable?: string
}

export interface EventJudge {
	id: string
	name: string
	email?: string
	token: string
}

export interface EventSubCriterion {
	id: string
	name: string
	maxScore: number
}

export interface EventCriterion {
	id: string
	name: string
	maxScore: number
	subCriteria: EventSubCriterion[]
}

export interface EventPresentationSlot {
	id: string
	label: string
	contestantId: string
	judgeIds: string[]
}

export interface JudgeSubmission {
	judgeId: string
	submittedAt: string
	scores: ScoreMatrix
	savedContestantIds?: string[]
	contestantDetails?: JudgeContestantDetailsMap
}

export interface EventScorer {
	id: string
	title: string
	description?: string
	createdBy?: string
	eventScoringType?: EventScoringType
	rubricLegend?: RubricLegendItem[]
	/** Whether judges see the Rubric Legend line (es_events.rubric_legend_shown, default on). */
	showRubricLegend: boolean
	directRatingConfig?: DirectRatingConfig
	createdAt: string
	contestants: EventContestant[]
	judges: EventJudge[]
	criteria: EventCriterion[]
	presentationSlots?: EventPresentationSlot[]
	submissions: JudgeSubmission[]
	/** D28 (Stage 4): the version of the definition (lib/event-version.ts), on events the admin routes return. */
	definitionVersion?: string
}

export interface EventSummary {
	id: string
	title: string
	createdAt: string
	contestantCount: number
	judgeCount: number
	submittedJudgeCount: number
	isDirectRating: boolean
}

export interface JudgeDirectoryItem {
	name: string
	email?: string
	lastUsedAt: string
	usageCount: number
}

export interface JudgeProfile {
	id: string
	name: string
	email?: string
}

export interface JudgeSessionData {
	event: Pick<EventScorer, 'id' | 'title' | 'description' | 'eventScoringType' | 'rubricLegend' | 'showRubricLegend' | 'directRatingConfig' | 'contestants' | 'criteria' | 'presentationSlots'>
	judge: JudgeProfile
	submission?: JudgeSubmission
}

export interface JudgeLinkItem {
	judgeId: string
	judgeName: string
	token: string
	url: string
}

export interface CreateEventResponse {
	eventId: string
	adminUrl: string
	judgeLinks: JudgeLinkItem[]
}

export interface CompiledContestantResult {
	rank: number
	contestantId: string
	contestantName: string
	averageScore: number
	finalRating?: number
	baseFinalRating?: number
	bonusPoints?: number
	groupAverageScore?: number
	individualAverageScore?: number
	groupRating?: number
	individualRating?: number
	weightedScore?: number
	totalScore: number
	judgeCount: number
	perJudgeTotals: Record<string, number>
	participantScores?: Array<{
		participantLabel: string
		averageScore: number
		maxScore: number
		rating?: number
	}>
	directDetails?: {
		aveGpa: number
		noat: number
		interviewContent: number
		interviewComm: number
		interviewPers: number
		interviewInterest: number
		interviewSpecial: number
		totalInterview: number
		strand: string
		remark: string
		additionalInfo: string
	}
}

export interface JudgeBreakdown {
	judgeId: string
	judgeName: string
	submitted: boolean
	submittedAt?: string
	totalsByContestant: Record<string, number>
	/**
	 * Design 2026-11-27-judge-score-sheets: per entry in totalsByContestant, the judge's subtotal per parent criterion
	 * (they add up to the total). Empty for a rating-sheet event, whose figures are directPartsByContestant.
	 */
	criterionTotalsByContestant: Record<string, Record<string, number>>
	/**
	 * Rating-sheet events: the judge's counted parts per entry (NOAT with the master applied; interview once) and the
	 * aligned-strand bonus the final rating adds to the interview, in the interview's units (owner 2026-11-27).
	 */
	directPartsByContestant?: Record<string, { aveGpa: number; noat: number; interview: number; bonus: number }>
}

export interface EventCompiledResults {
	maxPossibleScore: number
	groupMaxScore?: number
	individualMaxScore?: number
	hasWeightedScores?: boolean
	submittedJudgeCount: number
	totalJudgeCount: number
	rankings: CompiledContestantResult[]
	judgeBreakdown: JudgeBreakdown[]
}

export interface AdminScoreRealtimeUpdate {
	eventId: string
	judgeId: string
	judgeName: string
	submittedAt: string
	submittedJudgeCount: number
	totalJudgeCount: number
}
