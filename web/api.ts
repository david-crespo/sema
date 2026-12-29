// Typed API client. Development builds validate responses against server Zod schemas.

import { hc } from "hono/client"
import type { ZodType } from "zod"
import type { AppType } from "../src/server.ts"

type Schemas = typeof import("../src/types.ts")

export const api = hc<AppType>(location.origin).api

// Tree-shaken out of production builds to exclude zod and schemas.
// oxlint-disable-next-line no-restricted-imports
const schemas = import.meta.env.DEV ? await import("../src/types.ts") : null

/** Validate `data` against a server schema in development; no-op in production. */
export function checked<T>(pick: (s: Schemas) => ZodType, data: T): T {
  if (schemas) pick(schemas).parse(data)
  return data
}

/** Read and remove a one-shot JSON data block embedded in the HTML by the server. */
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

/** Build an HttpError using plain-text response bodies, or the HTTP status if JSON or empty. */
export async function httpError(res: Response) {
  const text = await res.text()
  const json = res.headers.get("content-type")?.includes("json")
  return new HttpError(res.status, (!json && text) || `HTTP ${res.status}`)
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

let writes: Promise<unknown> = Promise.resolve()

/** Serialize fast UI writes so an undo always reaches the server after its action.
 *  Slow GitHub-bound requests (merges, auto-merge) bypass this queue to avoid stalling undo. */
export function serial<T>(send: () => Promise<T>): Promise<T> {
  const res = writes.then(send)
  writes = res.catch(() => {})
  return res
}
