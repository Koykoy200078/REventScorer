import { createHash } from 'node:crypto'

import type { EventScorer } from '@/lib/types'

// JSON with every object's keys sorted, so the same event gives the same text however it was built.
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
	if (value !== null && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
	}
	return JSON.stringify(value) ?? 'null'
}

/**
 * D28 (Stage 4): the version of an event's definition, a sha256 of the event without its submissions (judge saves do
 * not make an open editor stale) and without its own version field. Any change of the title, criteria, contestants,
 * judges, slots or settings changes it. An editor save carries the version it was made from; the server compares it
 * with the event's version under the event lock and refuses a stale save.
 */
export function eventDefinitionVersion(event: EventScorer): string {
	const definition: Partial<EventScorer> = { ...event }
	delete definition.submissions
	delete definition.definitionVersion
	return createHash('sha256').update(canonicalJson(definition)).digest('hex')
}

/** The event with its definition version, as the admin routes return it. */
export function withDefinitionVersion(event: EventScorer): EventScorer {
	return { ...event, definitionVersion: eventDefinitionVersion(event) }
}
