// Audits each store a test closes (see Store.check), and fails the test when
// one breaks an invariant.

import { afterEach, expect } from "vitest"
import { Store } from "./store.ts"

const problems: string[] = []
const close = Store.prototype.close
Store.prototype.close = function (this: Store) {
  problems.push(...this.check())
  close.call(this)
}

afterEach(() => {
  expect(problems.splice(0), "the store audit").toEqual([])
})
