// B88, admin half (Phase 6 batch 4): reading the server's answer on the admin pages. An answer that is not JSON (a
// request cut on its way and answered with a plain "Internal Server Error") showed as a raw "Unexpected token ..."
// error. No imports, so tests can load it directly.

/** The answer's body when it is a JSON object, else null (plain text, an array, an empty body). Never throws. */
export async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
	try {
		const parsed: unknown = JSON.parse(await response.text())
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
	} catch {
		return null
	}
}

/**
 * What to show for a failed answer: the server's own message when it gave one; else, for a server failure (500 and
 * above) or an answer that could not be read, the HTTP status; else `fallback`.
 */
export function answerError(status: number, body: Record<string, unknown> | null, fallback: string): string {
	if (body && typeof body.error === 'string' && body.error.trim().length > 0) return body.error
	if (status >= 500 || body === null) return `The server did not answer properly (HTTP ${status}).`
	return fallback
}
