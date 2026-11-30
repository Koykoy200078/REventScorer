import { InfoRow } from '@/components/ui/banner'
import { Button } from '@/components/ui/button'
import Icon from '@/components/ui/icon'
import type { NotSavedUpload } from '@/lib/judge/score-queue'

/**
 * The judge page's notices (Stage 5 Task 5, spec §2.5), rendered once under the context region, with
 * today's texts: the success row (B-3, emerald), the error row (the same shape in rose), the
 * pending-uploads row (amber, only while saves are queued) and the auto-upload line. The test ids
 * sit on rows whose only text is the message (the icons are SVG without text). Stage 3 (D6): the Not saved list, the
 * saves the server refused for good, each with its entry, the server's message and a Dismiss button.
 */
export function JudgeNotices({
	error,
	successMessage,
	queuedCount,
	isAutoSyncing,
	notSaved = [],
	onDismissNotSaved,
}: {
	error: string | null
	successMessage: string | null
	queuedCount: number
	isAutoSyncing: boolean
	notSaved?: NotSavedUpload[]
	onDismissNotSaved?: (id: string) => void
}) {
	return (
		<>
			{successMessage ? <InfoRow data-testid='judge-success' role='status' tone='emerald' icon='check_circle' heading={successMessage} className='[overflow-wrap:anywhere]' /> : null}
			{error ? (
				<div data-testid='judge-error' role='alert' className='p-space-sm rounded-lg bg-rose-50 border border-rose-200 flex items-start gap-space-xs [overflow-wrap:anywhere]'>
					<Icon name='warning' className='text-rose-600 text-[18px] shrink-0 mt-0.5' />
					<span className='font-label-md text-label-md text-rose-700 font-bold'>{error}</span>
				</div>
			) : null}
			{queuedCount > 0 ? (
				<div data-testid='pending-uploads' className='p-space-sm rounded-lg bg-amber-50 border border-amber-200 flex items-start gap-space-xs'>
					<Icon name='sync' className='text-amber-600 text-[18px] shrink-0 mt-0.5' />
					<span className='font-label-md text-label-md text-amber-800 font-semibold'>Pending uploads: {queuedCount}. Saved locally and waiting to sync.</span>
				</div>
			) : null}
			{notSaved.length > 0 ? (
				<section data-testid='not-saved' aria-labelledby='not-saved-heading' className='p-space-sm rounded-lg bg-rose-50 border border-rose-200 flex flex-col gap-space-xs'>
					<div className='flex items-start gap-space-xs'>
						<Icon name='warning' className='text-rose-600 text-[18px] shrink-0 mt-0.5' />
						<div className='flex flex-col'>
							<h2 id='not-saved-heading' className='font-label-md text-label-md text-rose-700 font-bold'>
								Not saved
							</h2>
							<p className='font-body-sm text-body-sm text-rose-800'>The server refused {notSaved.length === 1 ? 'this save' : 'these saves'}. Enter the scores again, or ask the organiser.</p>
						</div>
					</div>
					<ul className='flex flex-col gap-space-xs'>
						{notSaved.map((item) => (
							<li key={item.id} data-testid='not-saved-item' className='flex items-start justify-between gap-space-sm [overflow-wrap:anywhere]'>
								<span className='font-body-sm text-body-sm text-rose-800'>
									<span className='font-semibold'>{item.contestantName}</span>: {item.message}
								</span>
								{onDismissNotSaved ? (
									<Button variant='unified-secondary' size='xs' className='shrink-0 whitespace-nowrap' onClick={() => onDismissNotSaved(item.id)}>
										Dismiss
									</Button>
								) : null}
							</li>
						))}
					</ul>
				</section>
			) : null}
			{isAutoSyncing ? <p className='font-body-sm text-body-sm text-slate-500'>Auto-uploading pending saves...</p> : null}
		</>
	)
}
