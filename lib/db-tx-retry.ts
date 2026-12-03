// D21 (ShareME review, Stage 3): MySQL can end one of two concurrent transactions with a deadlock or a lock wait
// timeout; the transaction is then simply run again, instead of the judge's save being answered 400 and dropped.
// No imports, so tests can load it directly.

const LOCK_CODES = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'])
const LOCK_ERRNOS = new Set([1213, 1205])

/** True for a deadlock (1213) or a lock wait timeout (1205): the whole transaction can be run again. */
export function isLockError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false
	const { code, errno } = error as { code?: unknown; errno?: unknown }
	return (typeof code === 'string' && LOCK_CODES.has(code)) || (typeof errno === 'number' && LOCK_ERRNOS.has(errno))
}

/**
 * Runs `run` (one whole transaction: begin, work, commit, with its own rollback on failure) and runs it again when it
 * fails with a lock error, at most `tries` times in all; any other error, or the last lock error, is rethrown.
 */
export async function withTxRetry<T>(run: () => Promise<T>, { tries = 3, isRetryable = isLockError }: { tries?: number; isRetryable?: (error: unknown) => boolean } = {}): Promise<T> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await run()
		} catch (error) {
			if (attempt >= tries || !isRetryable(error)) throw error
		}
	}
}

/** B88 (Phase 6 batch 4): an event write that ran out of its time (`runEventWrite` in storage-db). */
export class SaveBusyError extends Error {
	constructor(message = 'The save ran out of time.') {
		super(message)
		this.name = 'SaveBusyError'
	}
}

const CONNECTION_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST'])

/**
 * True for a failure of a save that may pass when it is sent again: out of time, a lock it could not get, a lost
 * database connection. The admin route answers these 503 (the page keeps the save); anything else, such as a check
 * that refused the content, keeps its 400.
 */
export function isTransientSaveError(error: unknown): boolean {
	if (error instanceof SaveBusyError || isLockError(error)) return true
	if (!error || typeof error !== 'object') return false
	const { code } = error as { code?: unknown }
	return typeof code === 'string' && CONNECTION_CODES.has(code)
}
