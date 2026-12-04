// Typed client for sema's JSON API. Development builds also check each
// response against the server's schemas; production builds leave them out.

import { hc } from "hono/client"
import type { ZodType } from "zod"
import type { AppType } from "../src/server.ts"

type Schemas = typeof import("../src/types.ts")

export const api = hc<AppType>(location.origin).api

// Production builds drop this branch, so the schemas and zod stay out of them
// oxlint-disable-next-line no-restricted-imports
const schemas = import.meta.env.DEV ? await import("../src/types.ts") : null

/** `data`, after checking it against a server schema in development builds */
export function checked<T>(pick: (s: Schemas) => ZodType, data: T): T {
  if (schemas) pick(schemas).parse(data)
  return data
}

/** The data the server put in the page's block `id`, checked like a response,
 *  or null when it is missing or doesn't parse. The block is taken out of the
 *  page, so its data is used once. */
export function pageData<T>(id: string, pick: (s: Schemas) => ZodType): T | null {
  const block = document.getElementById(id)
  block?.remove()
  try {
    return block?.textContent ? checked(pick, JSON.parse(block.textContent)) : null
  } catch {
    return null
  }
}

export class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** An error with the server's message for a failed response, or with its
 *  status when the body is JSON rather than a message */
export async function httpError(res: Response) {
  const text = await res.text()
  const json = res.headers.get("content-type")?.includes("json")
  return new HttpError(res.status, (!json && text) || `HTTP ${res.status}`)
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

let writes: Promise<unknown> = Promise.resolve()

/** Run writes one at a time, in the order the page makes them, so that an
 *  undo reaches the server after the act it undoes. These are the writes the
 *  server answers without waiting on GitHub. A merge or auto-merge request
 *  waits on GitHub, for seconds at times, so it doesn't go through here,
 *  where it would hold up an undo past its deadline. */
export function serial<T>(send: () => Promise<T>): Promise<T> {
  const res = writes.then(send)
  writes = res.catch(() => {})
  return res
}
