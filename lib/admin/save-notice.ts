import type { DroppedMember } from '@/lib/types'

/**
 * The notice after an editor save (Edit After Publish, or its queued save uploaded later). D43 (owner 2026-12-04): a
 * save that took members off a team with their scores names them ("Participant Two (Test Team North)").
 */
export function editorSaveNotice(lead: string, dropped: DroppedMember[] | undefined): string {
	if (!dropped || dropped.length === 0) return `${lead} Judges' scores were kept.`
	const names = dropped.map((member) => `${member.memberName} (${member.contestantName})`).join(', ')
	return `${lead} Judges' scores were kept, except those of members no longer on their team: ${names}.`
}
