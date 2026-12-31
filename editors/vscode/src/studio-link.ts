/**
 * "Open in Studio": a moment link (`#src=<base64url source>&t=<step>`, then the input as `&in=`), built with the studio's own
 * encoder so the two can never disagree. By default it is a `hindsight://open` link, which opens the
 * program in the Hindsight desktop app; links hold up to 30,000 characters there, because Windows
 * hands them to the app on a command line. An http(s) base points at a studio served some other
 * way (`npm run dev` in a checkout), whose links hold programs up to 60,000 characters.
 */
import { APP_LINK_BASE, appLink, MAX_APP_LINK_LENGTH } from '../../../src/studio/desktop/bridge'
import { normalizeLineEndings } from '../../../src/studio/lib/line-endings'
import { MAX_SHARED_SOURCE_LENGTH, shareFragment } from '../../../src/studio/lib/share'

export { APP_LINK_BASE }

export type StudioLink =
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string }

export const STUDIO_URL_ERROR =
  'hindsight.studioUrl must be hindsight://open (the Hindsight app) or an http(s) URL.'

function count(n: number): string {
  return n.toLocaleString('en-US')
}

/** The link that opens the program and its input with the pen's step, or why the program cannot be linked. */
export function studioLink(
  source: string,
  step: number | null,
  base: string = APP_LINK_BASE,
  input = '',
): StudioLink {
  const page = base.trim().replace(/#.*$/, '')
  // The studio keeps LF line breaks (it normalizes links too); a CRLF file's link is shorter so.
  const text = normalizeLineEndings(source)
  const read = normalizeLineEndings(input)
  if (/^hindsight:\/\/open\/?$/i.test(page)) return desktopLink(text, step, read)
  if (/^https?:\/\/[^/?#\s]+/i.test(page)) return pageLink(text, step, page, read)
  return { ok: false, error: STUDIO_URL_ERROR }
}

const tooLong = (input: string) =>
  input === '' ? 'This program is too long' : 'This program and its input are too long'

function desktopLink(source: string, step: number | null, input: string): StudioLink {
  const url = appLink(source, step, input)
  if (url !== null) return { ok: true, url }
  return {
    ok: false,
    error: `${tooLong(input)} for a link to the Hindsight app (links hold up to ${count(MAX_APP_LINK_LENGTH)} characters). Open its file in the app instead, with File > Open.`,
  }
}

function pageLink(source: string, step: number | null, page: string, input: string): StudioLink {
  const fragment = shareFragment(source, step, input)
  if (fragment === null)
    return {
      ok: false,
      error: `${tooLong(input)} for a studio link (links hold up to ${count(MAX_SHARED_SOURCE_LENGTH)} characters). Save a trace with \`hindsight record\` and open it in the studio instead.`,
    }
  // A bare origin gets its root path, as the studio's own links have.
  const root = /^https?:\/\/[^/?]+$/i.test(page) ? `${page}/` : page
  return { ok: true, url: `${root}${fragment}` }
}
