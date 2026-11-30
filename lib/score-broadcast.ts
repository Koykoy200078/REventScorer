import type { AdminScoreRealtimeUpdate } from '@/lib/types'

/**
 * B42 (Stage 3): the live-score broadcast after a judge save, to the first local backend origin that takes it. The
 * save is already stored, so the broadcast never holds it up for long: one timeout covers every origin (2 s by
 * default), and it never throws. A failure is only logged; the admin pages refresh on their own.
 */
export async function broadcastScoreUpdate(payload: AdminScoreRealtimeUpdate, { origins, timeoutMs = 2000 }: { origins: readonly string[]; timeoutMs?: number }): Promise<void> {
	const body = JSON.stringify(payload)
	const broadcastSecret = (process.env.EVENTSCORER_ADMIN_SECRET ?? '').trim()
	const signal = AbortSignal.timeout(timeoutMs)

	for (const origin of origins) {
		const targetUrl = `${origin}/api/eventscorer/broadcast`
		try {
			const response = await fetch(targetUrl, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(broadcastSecret ? { 'x-eventscorer-admin-secret': broadcastSecret } : {}),
				},
				body,
				cache: 'no-store',
				signal,
			})
			if (response.ok) return
			console.warn(`[eventscorer] Broadcast failed via ${targetUrl} (status ${response.status})`)
		} catch (error) {
			console.warn(`[eventscorer] Broadcast transport failure via ${targetUrl}: ${error instanceof Error ? error.message : 'unknown error'}`)
			if (signal.aborted) return
		}
	}
}
