import type { AdminScoreRealtimeUpdate } from '@/lib/types'

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * B38 (Stage 4): the data of a live score:update frame, or null when it is not one. Only a well-formed update reaches
 * the dashboard: a malformed frame (a date that cannot be read, a missing id) once crashed every open dashboard while
 * it drew the date.
 */
export function parseScoreUpdate(data: unknown): AdminScoreRealtimeUpdate | null {
	if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
	const update = data as Record<string, unknown>
	if (!isText(update.eventId) || !isText(update.judgeId) || typeof update.judgeName !== 'string') return null
	if (!isText(update.submittedAt) || !Number.isFinite(Date.parse(update.submittedAt))) return null
	if (!isCount(update.submittedJudgeCount) || !isCount(update.totalJudgeCount)) return null
	return {
		eventId: update.eventId,
		judgeId: update.judgeId,
		judgeName: update.judgeName,
		submittedAt: update.submittedAt,
		submittedJudgeCount: update.submittedJudgeCount,
		totalJudgeCount: update.totalJudgeCount,
	}
}
