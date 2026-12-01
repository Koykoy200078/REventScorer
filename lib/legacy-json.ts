/**
 * D12 (Stage 4): whether start-up imports the old data/events.json into an empty database. It used to do so whenever
 * es_events was empty, so deleting every event (or importing an empty dump) and restarting brought old events back.
 * Now only when EVENTSCORER_IMPORT_JSON=1; EVENTSCORER_SKIP_JSON_MIGRATION=1 still wins.
 */
export function shouldImportLegacyJson(env: Record<string, string | undefined>): boolean {
	return env.EVENTSCORER_IMPORT_JSON === '1' && env.EVENTSCORER_SKIP_JSON_MIGRATION !== '1'
}
