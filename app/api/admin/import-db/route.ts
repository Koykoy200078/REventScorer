import { NextResponse } from 'next/server'
import { authorizeAdminRequest } from '@/lib/update-auth'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { refuseUnlessOwnOrigin } from '@/lib/origin-guard'
import { reapplySchema } from '@/lib/storage-db'
import { backupDatabase, backupDir, eventScorerDbConfig, findOtherDatabase, importDump } from '@/lib/db-backup'

// S13: the largest upload Import DB reads, in MB (EVENTSCORER_IMPORT_MAX_MB, default 50).
function importLimitMb(): number {
	const mb = Number(process.env.EVENTSCORER_IMPORT_MAX_MB)
	return Number.isFinite(mb) && mb > 0 ? mb : 50
}

export async function POST(request: Request) {
	// S2: only EventScorer's own pages (or server-to-server calls with no Origin) may write.
	const refused = refuseUnlessOwnOrigin(request)
	if (refused) return refused

	// S13: the size is checked before anything is read, so an oversized upload never fills memory.
	const length = request.headers.get('content-length')
	if (length === null) {
		return NextResponse.json({ error: 'Upload size unknown.' }, { status: 411 })
	}
	const limitMb = importLimitMb()
	if (!(Number(length) <= limitMb * 1024 * 1024)) {
		return NextResponse.json({ error: `File too large: the limit is ${limitMb} MB.` }, { status: 413 })
	}

	let tempFilePath: string | null = null

	try {
		const formData = await request.formData().catch(() => null)
		if (!formData) {
			return NextResponse.json({ error: 'Invalid form data.' }, { status: 400 })
		}

		const refusal = authorizeAdminRequest(request, formData.get('password'))
		if (refusal) return refusal

		const file = formData.get('file') as File | null
		if (!file || !/\.sql$/i.test(file.name)) {
			return NextResponse.json({ error: 'Invalid or missing .sql file.' }, { status: 400 })
		}

		const config = eventScorerDbConfig()
		if (!config.database) {
			return NextResponse.json({ error: 'Database name is not configured.' }, { status: 500 })
		}

		const bytes = Buffer.from(await file.arrayBuffer())
		// The charset (Stage 4): the import reads the file as UTF-8; a file that is not would lose its non-ASCII text
		// without a word, so it is refused before anything runs.
		if (!isUtf8(bytes)) {
			return NextResponse.json({ error: 'The file is not UTF-8 text.' }, { status: 400 })
		}

		tempFilePath = path.join(os.tmpdir(), `eventscorer_import_${randomUUID()}.sql`)
		await fs.writeFile(tempFilePath, bytes)

		// S13/D19: a statement that names another database would run there even without USE: refuse the whole file
		// before anything runs.
		const other = await findOtherDatabase(tempFilePath, config.database)
		if (other) {
			return NextResponse.json({ error: `This file writes into another database (${other.database}, line ${other.line}), so nothing was imported.` }, { status: 400 })
		}

		// S13: a backup of the current data first; without one, nothing is imported.
		let backupFile: string
		try {
			backupFile = await backupDatabase({ ...config, dir: backupDir() })
		} catch (backupError) {
			console.error('Backup before import failed:', backupError)
			return NextResponse.json({ error: 'Backup failed, so nothing was imported.' }, { status: 500 })
		}

		// A backup made by an older version may lack columns this one reads (rubric_legend_shown): add them right after
		// the import, whether it finished or stopped part-way (it may already have replaced a table). False when even
		// that fails; EventScorer then needs a restart.
		const restoreSchema = async (): Promise<boolean> => {
			try {
				await reapplySchema()
				return true
			} catch (schemaError) {
				console.error('Could not update the database tables after the import:', schemaError)
				return false
			}
		}

		// S13: the dump runs with this database selected, database statements removed and the client's own commands off
		// (lib/db-backup.ts says what this does not stop); mysql's output goes to the
		// server log, never into the answer.
		try {
			await importDump({ ...config, filePath: tempFilePath })
		} catch (importError) {
			console.error('Database import failed:', importError)
			// D24 (Stage 4): what the dump did before it stopped has already committed (table drops and creates commit at
			// once), so the database is put back from the backup taken a moment ago. Tables the file created and the backup
			// does not have stay; EventScorer does not read them.
			let restored = false
			try {
				await importDump({ ...config, filePath: path.join(backupDir(), backupFile) })
				restored = true
			} catch (restoreError) {
				console.error('Putting the backup back after a failed import failed:', restoreError)
			}
			await restoreSchema()
			return NextResponse.json(
				restored
					? { error: `The import failed, so the database was put back from the backup ${backupFile}. Check the SQL syntax.`, backupFile, restored: true }
					: { error: `The import failed, and putting the database back from ${backupFile} failed too. Import that backup file to restore the data.`, backupFile, restored: false },
				{ status: 500 },
			)
		}
		if (!(await restoreSchema())) {
			return NextResponse.json({ error: 'The import finished, but EventScorer could not update the database tables. Restart EventScorer.', backupFile }, { status: 500 })
		}
		return NextResponse.json({ success: true, backupFile })
	} catch (error) {
		console.error('Import error:', error)
		return NextResponse.json({ error: 'An unexpected error occurred.' }, { status: 500 })
	} finally {
		if (tempFilePath) {
			await fs.unlink(tempFilePath).catch(() => {}) // Cleanup
		}
	}
}
