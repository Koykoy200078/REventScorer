// LAN names (ShareME design 2026-11-28-lan-names): the links shown after creating an event use the address this page
// was opened with (http://scorer.local in the office), not the server's guess, which is SERVER_IP or its first
// network adapter (possibly a virtual one a phone cannot reach). Used by the Create form and the rating sheet.
import type { CreateEventResponse } from '@/lib/types'

const SCHEME_AND_HOST = /^https?:\/\/[^/]+/

/** A copy of the response with the admin link and every judge link moved to `origin`; paths and other fields kept. */
export function onPageOrigin<T extends Pick<CreateEventResponse, 'adminUrl' | 'judgeLinks'>>(response: T, origin: string): T {
	return {
		...response,
		adminUrl: response.adminUrl.replace(SCHEME_AND_HOST, origin),
		judgeLinks: response.judgeLinks.map((link) => ({ ...link, url: link.url.replace(SCHEME_AND_HOST, origin) })),
	}
}
