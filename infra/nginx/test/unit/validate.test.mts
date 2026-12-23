const at = <T,>(values: readonly T[], index: number): T => {
  const value = values.at(index)
  if (value === undefined) throw new Error(`missing item ${index}`)
  return value
}

import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { findDuplicateConflicts } from "../../validate.mts"

const server = (listen: string, names: string, extra = "") => `server {
  ${listen}
  server_name ${names};
  ${extra}
  location / { return 200 "ok"; }
}
`

describe("Nginx duplicate-listen validation (T05/T25)", () => {
  it("accepts another vhost with a different name on the same listen", () => {
    const config = `
      ${server("listen 443 ssl;", "alfredopetri.dev.br www.alfredopetri.dev.br")}
      ${server("listen 443 ssl;", "other.example")}
    `
    assert.deepEqual(findDuplicateConflicts(config), [])
  })

  it("rejects a repeated server_name on the same listen", () => {
    const config = `
      ${server("listen 443 ssl;", "alfredopetri.dev.br")}
      ${server("listen 443 ssl http2;", "alfredopetri.dev.br")}
    `
    const conflicts = findDuplicateConflicts(config)
    assert.equal(conflicts.length, 1)
    assert.match(at(conflicts, 0), /server_name.*alfredopetri\.dev\.br.*443/)
  })

  it("allows the same server_name on a different listen", () => {
    const config = `
      ${server("listen 80;", "alfredopetri.dev.br")}
      ${server("listen 443 ssl;", "alfredopetri.dev.br")}
      ${server("listen 127.0.0.1:8443 ssl;", "alfredopetri.dev.br")}
    `
    assert.deepEqual(findDuplicateConflicts(config), [])
  })

  it("rejects two default_server blocks on the same listen", () => {
    const config = `
      ${server("listen 443 ssl default_server;", "a.example")}
      ${server("listen 443 default_server ssl;", "b.example")}
    `
    const conflicts = findDuplicateConflicts(config)
    assert.equal(conflicts.length, 1)
    assert.match(at(conflicts, 0), /default_server.*443/)
  })

  it("normalizes 443, 0.0.0.0:443 and *:443 to the same listen", () => {
    const config = `
      ${server("listen 443 ssl;", "alfredopetri.dev.br")}
      ${server("listen 0.0.0.0:443 ssl default_server;", "alfredopetri.dev.br")}
      ${server("listen *:443 ssl default_server;", "other.example")}
    `
    const conflicts = findDuplicateConflicts(config)
    assert.equal(conflicts.filter((item) => /server_name/.test(item)).length, 1)
    assert.equal(conflicts.filter((item) => /default_server/.test(item)).length, 1)
  })

  it("treats a server block without listen as the default port 80 listen", () => {
    const config = `
      server { server_name alfredopetri.dev.br; location / { return 200 "a"; } }
      ${server("listen 80;", "alfredopetri.dev.br")}
    `
    const conflicts = findDuplicateConflicts(config)
    assert.equal(conflicts.length, 1)
    assert.match(at(conflicts, 0), /server_name.*alfredopetri\.dev\.br.*80/)
  })

  it("ignores comments and quoted server names", () => {
    const config = `
      # server { listen 443 ssl; server_name alfredopetri.dev.br; }
      ${server("listen 443 ssl;", '"alfredopetri.dev.br" "www.alfredopetri.dev.br"')}
    `
    assert.deepEqual(findDuplicateConflicts(config), [])
  })
})
