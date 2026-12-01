import { NextResponse } from 'next/server'
import { authorizeAdminRequest } from '@/lib/update-auth'
import { refuseUnlessOwnOrigin } from '@/lib/origin-guard'
import { dumpDatabase, eventScorerDbConfig } from '@/lib/db-backup'

// D19, D23 (Stage 4): the export is one database (no --databases, so no CREATE DATABASE or USE line names it), dumped
// through spawn with no shell, as utf8mb4, straight to the answer: no temp file, and the bytes are never decoded.
export async function POST(request: Request) {
	// S2: only EventScorer's own pages (or server-to-server calls with no Origin) may write.
	const refused = refuseUnlessOwnOrigin(request)
	if (refused) return refused

	try {
		const body: unknown = await request.json().catch(() => ({}))
		const password = body && typeof body === 'object' ? (body as { password?: unknown }).password : undefined
		const refusal = authorizeAdminRequest(request, password)
		if (refusal) return refusal

		const config = eventScorerDbConfig()
		if (!config.database) {
			return NextResponse.json({ error: 'Database name is not configured.' }, { status: 500 })
		}

		let dump: Buffer
		try {
			dump = await dumpDatabase(config)
		} catch (dumpError) {
			console.error('Database export failed:', dumpError instanceof Error ? dumpError.message : 'unknown error')
			return NextResponse.json({ error: 'Database export failed. Please check server logs.' }, { status: 500 })
		}

		return new NextResponse(new Uint8Array(dump), {
			status: 200,
			headers: {
				'Content-Type': 'application/sql; charset=utf-8',
				'Content-Disposition': `attachment; filename="backup-${new Date().toISOString().split('T')[0]}.sql"`,
			},
		})
	} catch (error) {
		console.error('Export error:', error instanceof Error ? error.message : 'unknown error')
		return NextResponse.json({ error: 'An unexpected error occurred.' }, { status: 500 })
	}
}
