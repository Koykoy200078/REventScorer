// S13 (ShareME review, Phase 3 Task 14): a safer Import DB. Before an uploaded dump runs, the whole file is read once
// and refused if a statement head names another database; then the current database is backed up; then the dump is
// streamed into mysql in binary mode with the database statements removed. That stops a dump from choosing another
// database the usual ways (CREATE DATABASE/USE lines, qualified statement heads, the client's own \u, connect,
// source and quit). It is not a sandbox: SQL can still reach other databases in forms these line rules do not see,
// or change MySQL accounts. Only a MySQL login limited to the EventScorer database confines an import (register S13).
// The line rules are the same as ShareME's scripts/test-db-reset.js (copied: this public repo must not import
// ShareME files). mysql and mysqldump run with no shell, the password in MYSQL_PWD.
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as readline from 'node:readline'

import { assertTestModeDatabase } from '@/lib/test-mode-guard'

export type DbConnection = { host: string; port: number; user: string; password: string; database: string }

// A dump line that creates, drops or switches databases, optionally inside a versioned comment (/*!40000 USE x */).
// USE may quote the name with backticks, double or single quotes, with or without a space.
const DB_STATEMENT = /^\s*(?:\/\*!\d*\s*)?(?:(?:CREATE|DROP)\s+(?:DATABASE|SCHEMA)\b|USE(?:\s*[`"']|\s+\w))/i
// Server-wide state a dump of a GTID server sets: it needs admin rights and is never wanted here.
const SERVER_STATE = /^\s*(?:\/\*!\d*\s*)?SET\s+@@(?:GLOBAL\.GTID_PURGED|SESSION\.SQL_LOG_BIN)\b/i
// A statement head that names a table in a given database (INSERT INTO `other`.`t`): it would run there even with
// every USE removed. Data rows ("(…" or "\t(…") and comments are never statement heads.
const QUALIFIED_HEAD =
	/^\s*(?:\/\*!\d*\s*)?(?:(?:INSERT|REPLACE)(?:\s+IGNORE)?\s+INTO|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|LOCK\s+TABLES|DELETE\s+FROM|UPDATE|TRUNCATE(?:\s+TABLE)?)\s+(?:`([^`]+)`|([A-Za-z0-9_$]+))\s*\.\s*(?:`[^`]+`|[A-Za-z0-9_$]+)/i

const KEEP_BACKUPS = 20

/** What a backup is taken before: an import (S13) or an event delete (D25). Each keeps its own newest 20. */
export type BackupPrefix = 'pre-import' | 'pre-delete'

/** EventScorer's database, from the server's .env (the test stack refuses a name not ending in _test). */
export function eventScorerDbConfig(): DbConnection {
	const host = (process.env.EVENTSCORER_DB_HOST ?? process.env.MYSQL_HOST ?? process.env.DB_HOST ?? '127.0.0.1').trim()
	const portStr = process.env.EVENTSCORER_DB_PORT ?? process.env.MYSQL_PORT ?? process.env.DB_PORT
	const port = portStr ? parseInt(portStr, 10) : 3306
	const user = (process.env.EVENTSCORER_DB_USER ?? process.env.MYSQL_USER ?? process.env.DB_USER ?? '').trim()
	const password = process.env.EVENTSCORER_DB_PASSWORD ?? process.env.MYSQL_PASSWORD ?? process.env.DB_PASSWORD ?? ''
	// Normalized as storage-db.ts does.
	const database = (process.env.EVENTSCORER_DB_NAME ?? process.env.MYSQL_DATABASE ?? process.env.DB_NAME ?? '').trim().replace(/[^a-zA-Z0-9_$]/g, '')
	assertTestModeDatabase(database)
	return { host, port, user, password, database }
}

/** Where backups go (EVENTSCORER_BACKUP_DIR, default data/backups, git-ignored). */
export function backupDir(): string {
	const dir = (process.env.EVENTSCORER_BACKUP_DIR ?? '').trim()
	return dir || path.join(process.cwd(), 'data', 'backups')
}

/** The line, or null for a line that creates, drops or switches databases or sets server-wide state. */
export function filterDumpLine(line: string): string | null {
	return DB_STATEMENT.test(line) || SERVER_STATE.test(line) ? null : line
}

/** The database a statement head names, when it is not `database`; else null. */
export function otherDatabaseIn(line: string, database: string): string | null {
	const match = QUALIFIED_HEAD.exec(line)
	if (!match) return null
	const named = match[1] || match[2]
	return named.toLowerCase() === database.toLowerCase() ? null : named
}

/** Reads the whole file; the first statement that names another database, or null. */
export async function findOtherDatabase(filePath: string, database: string): Promise<{ database: string; line: number } | null> {
	const lines = readline.createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity })
	let number = 0
	for await (const line of lines) {
		number += 1
		const named = otherDatabaseIn(line, database)
		if (named) {
			lines.close()
			return { database: named, line: number }
		}
	}
	return null
}

function stamp(date: Date): string {
	const two = (n: number) => String(n).padStart(2, '0')
	return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
}

function run(command: string, args: string[], password: string, stdin?: (child: ReturnType<typeof spawn>) => Promise<void>): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { env: { ...process.env, MYSQL_PWD: password }, stdio: [stdin ? 'pipe' : 'ignore', 'ignore', 'pipe'], windowsHide: true })
		let stderr = ''
		child.stderr?.on('data', (chunk) => (stderr += chunk))
		child.on('error', reject)
		child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}: ${stderr.trim().slice(0, 2000)}`))))
		if (stdin) {
			stdin(child).catch((error) => {
				child.kill()
				reject(error)
			})
		}
	})
}

/**
 * Backs up `database` with mysqldump into `dir` as <prefix>-YYYYMMDD-HHMMSS.sql (pre-import by default; one
 * database, no CREATE DATABASE or USE, utf8mb4) and keeps the newest 20 files of that prefix. Returns the file name.
 */
export async function backupDatabase(connection: DbConnection & { dir: string; now?: Date; prefix?: BackupPrefix }): Promise<string> {
	const prefix = connection.prefix ?? 'pre-import'
	await fs.mkdir(connection.dir, { recursive: true })
	let name = `${prefix}-${stamp(connection.now ?? new Date())}.sql`
	for (let n = 1; await fs.stat(path.join(connection.dir, name)).then(() => true, () => false); n += 1) {
		name = `${prefix}-${stamp(new Date((connection.now ?? new Date()).getTime() + n * 1000))}.sql`
	}
	const file = path.join(connection.dir, name)
	const args = mysqldumpArgs(connection)
	args.splice(args.length - 1, 0, `--result-file=${file}`)
	await run('mysqldump', args, connection.password)
	const old = (await fs.readdir(connection.dir)).filter((entry) => new RegExp(`^${prefix}-\\d{8}-\\d{6}\\.sql$`).test(entry)).sort().reverse().slice(KEEP_BACKUPS)
	await Promise.all(old.map((entry) => fs.unlink(path.join(connection.dir, entry)).catch(() => {})))
	return name
}

/**
 * The mysqldump arguments for an export or a backup of `database` (D19, Stage 4): the one database by name, so no
 * CREATE DATABASE or USE line names it and an import goes where the importer says; one transaction instead of table
 * locks; no tablespaces (which would need the PROCESS privilege); utf8mb4 (the charset); DROP TABLE before each
 * table, so the dump replaces what is there. The password goes in MYSQL_PWD, never here.
 */
export function mysqldumpArgs(connection: DbConnection): string[] {
	return ['-h', connection.host, '-P', String(connection.port), '-u', connection.user, '--single-transaction', '--no-tablespaces', '--routines', '--set-gtid-purged=OFF', '--add-drop-table', '--default-character-set=utf8mb4', connection.database]
}

/**
 * The dump of `database` as bytes, straight from mysqldump's output (D19, D23): no shell and no file left in the
 * temp folder, and the text is never decoded on the way, so it reaches the browser as mysqldump wrote it.
 */
export function dumpDatabase(connection: DbConnection): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const child = spawn('mysqldump', mysqldumpArgs(connection), { env: { ...process.env, MYSQL_PWD: connection.password }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
		const chunks: Buffer[] = []
		let stderr = ''
		child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
		child.stderr.on('data', (chunk) => (stderr += chunk))
		child.on('error', reject)
		child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`mysqldump exited ${code}: ${stderr.trim().slice(0, 2000)}`))))
	})
}

/**
 * The mysql arguments for an import into `database`. --binary-mode turns off the client's own commands (\u and
 * connect, which switch databases; source; quit, which ends part-way with success; system) for piped input: MySQL 9's
 * client has them off by default, the office server's 8.0 client does not. --commands=OFF is not used: an 8.0 client
 * does not know it and would refuse to start. The password goes in MYSQL_PWD, never here.
 */
export function mysqlImportArgs(connection: DbConnection): string[] {
	return ['-h', connection.host, '-P', String(connection.port), '-u', connection.user, '--binary-mode', '--default-character-set=utf8mb4', `--database=${connection.database}`]
}

/** Streams `filePath` into `database` through mysql, line by line, without the lines filterDumpLine removes. */
export async function importDump(connection: DbConnection & { filePath: string }): Promise<void> {
	await run(
		'mysql',
		mysqlImportArgs(connection),
		connection.password,
		async (child) => {
			const input = child.stdin
			if (!input) throw new Error('mysql has no input')
			input.on('error', () => {
				/* mysql stopped early: its exit code and output report why */
			})
			// mysql may stop part-way (an SQL error): then stop writing instead of waiting for room that never comes.
			let stopped = false
			child.once('close', () => (stopped = true))
			const lines = readline.createInterface({ input: createReadStream(connection.filePath, { encoding: 'utf8' }), crlfDelay: Infinity })
			for await (const line of lines) {
				if (stopped || input.destroyed) break
				const kept = filterDumpLine(line)
				if (kept === null) continue
				if (!input.write(`${kept}\n`)) {
					await new Promise<void>((resolve) => {
						const done = () => {
							input.off('drain', done)
							child.off('close', done)
							resolve()
						}
						input.once('drain', done)
						child.once('close', done)
					})
				}
			}
			lines.close()
			if (!input.destroyed) input.end()
		},
	)
}
