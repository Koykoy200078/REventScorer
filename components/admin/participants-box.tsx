'use client'

import { useState } from 'react'

import { participantNamesFromText } from '@/lib/admin/editor-snapshot'

/**
 * B37/D50 (owner 2026-12-04 "One name per line"): the editor's Participants box. It shows what the admin types (spaces,
 * new lines and commas as written) and gives the draft the names that text holds. When the draft's names change
 * elsewhere (a reload, a restored draft), the typed text no longer gives them and the box shows the names instead.
 */
export function ParticipantsBox({ names, onNamesChange, className }: { names: string[]; onNamesChange: (names: string[]) => void; className?: string }) {
	const [typed, setTyped] = useState<string | null>(null)
	const joined = names.join('\n')
	const value = typed !== null && participantNamesFromText(typed).join('\n') === joined ? typed : joined
	return (
		<textarea
			value={value}
			onChange={(event) => {
				setTyped(event.target.value)
				onNamesChange(participantNamesFromText(event.target.value))
			}}
			rows={2}
			className={className}
		/>
	)
}
