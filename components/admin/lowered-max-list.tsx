import { formatScore } from '@/lib/admin/format'
import type { ScoreAboveNewMaximum } from '@/lib/admin/lowered-max'

const SHOWN = 12

/** D9 (Stage 4): the saved scores a save puts above a lowered maximum, for the editor's and the rating sheet's confirm. */
export function LoweredMaximumList({ items }: { items: ScoreAboveNewMaximum[] }) {
	const shown = items.slice(0, SHOWN)
	return (
		<div className='flex flex-col gap-space-xs font-body-sm text-body-sm text-slate-700'>
			<p>These saved scores are above the new maximum. They stay stored, but count as the new maximum.</p>
			<ul className='flex flex-col gap-space-xs'>
				{shown.map((item, index) => (
					<li key={index}>
						{item.judgeName} gave {item.contestantName} {formatScore(item.score)} for {item.partName}; the new maximum is {formatScore(item.newMax)}.
					</li>
				))}
			</ul>
			{items.length > shown.length ? <p>And {items.length - shown.length} more.</p> : null}
		</div>
	)
}
