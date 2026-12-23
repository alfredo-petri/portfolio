import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

import { REFERENCE_NGINX_IMAGE, resolveNginxImage } from "../helpers/nginx.mts"

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")

describe("Nginx test image pinning (production 1.28.3 reference)", () => {
  it("uses the host production version and digest as the default reference", () => {
    assert.equal(
      REFERENCE_NGINX_IMAGE,
      "nginx:1.28.3-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236"
    )
    assert.equal(resolveNginxImage({}), REFERENCE_NGINX_IMAGE)
    assert.equal(
      resolveNginxImage({
        PORTFOLIO_NGINX_IMAGE:
          "nginx:1.29-alpine@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de",
      }),
      "nginx:1.29-alpine@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de"
    )
  })

  it("refuses an unpinned override instead of silently using a floating tag", () => {
    assert.throws(() => resolveNginxImage({ PORTFOLIO_NGINX_IMAGE: "nginx:1.28-alpine" }), /sha256/)
    assert.throws(
      () => resolveNginxImage({ PORTFOLIO_NGINX_IMAGE: "nginx:1.28-alpine@sha256:abc" }),
      /sha256/
    )
  })
})

describe("versioned Nginx configuration invariants (P3n)", () => {
  const edge = read("edge.conf")
  const contingency = read("contingency/contingency.conf")
  const interim = read("interim/interim.conf")
  const external = read("snippets/external-proxy.conf")
  const local = read("snippets/local-proxy.conf")
  const rum = read("snippets/rum-proxy.conf")
  const clientKey = read("snippets/client-key.conf")

  it("keeps access logs off and sends the vhost error log only to the sanitizer socket", () => {
    for (const [name, config] of [
      ["edge", edge],
      ["contingency", contingency],
      ["interim", interim],
    ] as const) {
      assert.match(config, /access_log off;/, name)
      assert.match(
        config,
        /error_log syslog:server=unix:\/run\/portfolio\/log\/nginx-error\.sock,tag=portfolio;/,
        name
      )
      assert.doesNotMatch(config, /default_server/, name)
    }
  })

  it("declares the redirect maps, body limits and body buffers on the edge", () => {
    for (const [name, config] of [
      ["edge", edge],
      ["contingency", contingency],
      ["interim", interim],
    ] as const) {
      assert.match(config, /snippets\/redirects\.conf/, name)
      assert.match(config, /snippets\/client-key\.conf/, name)
      assert.match(config, /client_max_body_size 64k;/, name)
      assert.match(config, /client_body_buffer_size 128k;/, name)
      assert.match(config, /error_page 413 = @payload_too_large;/, name)
      assert.match(config, /return 413 '\{"error":\{"code":"payload_too_large"\}\}';/, name)
      assert.match(config, /add_header Cache-Control "no-store" always;/, name)
    }
  })

  it("keys both Nginx rate-limit zones by the map, never by $binary_remote_addr", () => {
    for (const config of [edge, contingency]) {
      assert.match(config, /limit_req_zone \$portfolio_client_key zone=portfolio_contact:/)
      assert.match(config, /limit_req_zone \$portfolio_client_key zone=portfolio_rum:/)
      assert.doesNotMatch(config, /binary_remote_addr/)
    }
    assert.match(clientKey, /map \$remote_addr \$portfolio_client_key/)
    assert.match(clientKey, /portfolio_v6a/)
    assert.match(clientKey, /"0:0:0:0"/)
  })

  it("uses the closed header list and a closed allowlist on every external upstream branch", () => {
    assert.match(external, /proxy_pass_request_headers off;/)
    assert.match(external, /proxy_hide_header Set-Cookie;/)
    assert.match(external, /proxy_hide_header Strict-Transport-Security;/)
    for (const header of [
      "Cookie",
      "Authorization",
      "Proxy-Authorization",
      "X-Api-Key",
      "X-Forwarded-For",
      "X-Forwarded-Host",
      "X-Forwarded-Proto",
      "Forwarded",
      "X-Real-IP",
    ]) {
      const directive = new RegExp(`proxy_set_header\\s+${header}\b`, "i")
      assert.equal(directive.test(external), false, `${header} must not be passed through`)
    }
    assert.equal(
      /\$http_(?:cookie|authorization|proxy_authorization|x_api_key|x_forwarded|forwarded|x_real_ip)/i.test(
        external
      ),
      false
    )
  })

  it("overwrites X-Forwarded-For for the API instead of appending it", () => {
    assert.match(local, /proxy_set_header X-Forwarded-For \$remote_addr;/)
    assert.match(local, /proxy_set_header X-Forwarded-Proto https;/)
    assert.match(local, /proxy_set_header X-Real-IP \$remote_addr;/)
    assert.doesNotMatch(local, /proxy_add_x_forwarded_for/)
    assert.doesNotMatch(edge, /proxy_add_x_forwarded_for/)
  })

  it("strips transport headers before the RUM gateway and rejects invalid RUM origins at the edge", () => {
    assert.match(rum, /proxy_pass_request_headers off;/)
    assert.match(rum, /proxy_hide_header Set-Cookie;/)
    for (const header of [
      "Cookie",
      "Authorization",
      "Proxy-Authorization",
      "X-Api-Key",
      "X-Forwarded-For",
      "Forwarded",
      "X-Real-IP",
      "Referer",
      "User-Agent",
    ]) {
      assert.equal(
        new RegExp(`proxy_set_header\\s+${header}\b`, "i").test(rum),
        false,
        `${header} must not be set for RUM`
      )
    }
    for (const config of [edge, contingency, interim]) {
      assert.match(config, /https:\/\/alfredopetri\.dev\.br/)
    }
  })

  it("routes local API, auth and RUM through the active slot includes, never external", () => {
    for (const config of [edge, contingency]) {
      assert.match(config, /include \/etc\/nginx\/portfolio\/upstreams\.conf;/)
      assert.match(config, /proxy_pass http:\/\/portfolio_api;/)
      assert.match(config, /proxy_pass http:\/\/portfolio_rum;/)
      assert.match(config, /location = \/rum\/v1\/traces/)
    }
    assert.match(contingency, /snippets\/external-proxy\.conf/)
    assert.match(contingency, /location \^~ \/v1\//)
    assert.match(contingency, /location \^~ \/auth\//)
    assert.match(interim, /snippets\/external-proxy\.conf/)
  })
})
