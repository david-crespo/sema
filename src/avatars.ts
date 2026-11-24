// The avatars the page shows, kept in Store so that GitHub is asked for one
// rarely. An avatar stored within AVATAR_TTL_MS is served as it is. An older
// one is served too, and fetched again in the background. One that isn't
// stored is fetched while the request waits. Requests for a login share a
// fetch in flight, and after a failed fetch, the login isn't fetched again
// for AVATAR_RETRY_MS.

import { logError } from "./log.ts"
import type { Store } from "./store.ts"
import { errorMessage, type Avatar } from "./types.ts"

const HOUR_MS = 60 * 60 * 1000
export const AVATAR_TTL_MS = 7 * 24 * HOUR_MS
export const AVATAR_RETRY_MS = HOUR_MS

export class Avatars {
  #store: Store
  #fetch: (login: string) => Promise<Avatar | null>
  /** Fetches in flight, by lowercase login */
  #fetching = new Map<string, Promise<Avatar | null | undefined>>()
  /** When each login's last fetch failed, by Date.now() */
  #failedAt = new Map<string, number>()

  constructor(store: Store, fetch: (login: string) => Promise<Avatar | null>) {
    this.#store = store
    this.#fetch = fetch
  }

  /** A login's avatar: the image, null when GitHub has none, or undefined
   *  when none is stored and it can't be fetched now */
  async get(login: string): Promise<Avatar | null | undefined> {
    const key = login.toLowerCase()
    const stored = this.#store.avatar(key)
    if (stored && Date.now() - Date.parse(stored.fetchedAt) < AVATAR_TTL_MS)
      return stored.image
    const fetching = this.#refresh(key)
    return stored ? stored.image : fetching
  }

  /** Fetch and store a login's avatar, or join the fetch in flight. Resolves
   *  to undefined when the fetch fails, and at once within AVATAR_RETRY_MS of
   *  a failed one. Never rejects. */
  #refresh(login: string): Promise<Avatar | null | undefined> {
    const inFlight = this.#fetching.get(login)
    if (inFlight) return inFlight
    if (Date.now() - (this.#failedAt.get(login) ?? -Infinity) < AVATAR_RETRY_MS)
      return Promise.resolve(undefined)
    const fetching = this.#fetch(login)
      .then((image) => {
        this.#store.saveAvatar(login, image)
        this.#failedAt.delete(login)
        return image
      })
      .catch((e: unknown) => {
        this.#failedAt.set(login, Date.now())
        logError(`couldn't fetch the avatar of ${login}: ${errorMessage(e)}`)
        return undefined
      })
      .finally(() => this.#fetching.delete(login))
    this.#fetching.set(login, fetching)
    return fetching
  }
}
