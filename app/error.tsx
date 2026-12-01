'use client'

import { useEffect } from 'react'

import { buttonClassName } from '@/components/ui/button'

// B38 (Stage 4): a page that fails while it draws shows this instead of a blank screen; Try again draws it again.
export default function ErrorPage({ error, unstable_retry }: { error: Error & { digest?: string }; unstable_retry: () => void }) {
	useEffect(() => {
		console.error(error)
	}, [error])

	return (
		<main className='min-h-[60vh] flex items-center justify-center p-space-lg'>
			<div role='alert' className='max-w-md w-full flex flex-col items-center gap-space-sm text-center'>
				<h1 className='font-headline-sm text-headline-sm text-on-surface font-semibold'>Something went wrong on this page</h1>
				<p className='font-body-md text-body-md text-on-surface-variant'>Saved scores are not affected. Try again; if it keeps happening, reload the page.</p>
				<button type='button' onClick={() => unstable_retry()} className={buttonClassName('unified-secondary')}>
					Try again
				</button>
			</div>
		</main>
	)
}
