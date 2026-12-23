import assert from "node:assert/strict"
import type { HttpResponse } from "../helpers/nginx.mts"

export const assertOwnResponse = (response: HttpResponse, status: number, code: string): void => {
  assert.equal(response.status, status)
  assert.match(String(response.headers["content-type"] ?? ""), /^application\/json/)
  assert.equal(response.headers["cache-control"], "no-store")
  assert.equal(response.headers["strict-transport-security"], "max-age=31536000")
  assert.deepEqual(JSON.parse(response.body), { error: { code } })
}
