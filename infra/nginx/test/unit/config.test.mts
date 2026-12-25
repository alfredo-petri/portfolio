import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

import { REFERENCE_NGINX_IMAGE, resolveNginxImage } from "../helpers/nginx.mts"

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")

const hasSetHeader = (config: string, header: string) =>
  new RegExp(`proxy_set_header\\s+${header}\\b`, "i").test(config)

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

describe("versioned Nginx configuration invariants (P3n review round)", () => {
  const files = {
    edge: read("edge.conf"),
    contingency: read("contingency/contingency.conf"),
    interim: read("interim/interim.conf"),
    common: read("snippets/http-common.conf"),
    apex: read("snippets/apex-common.conf"),
    own: read("snippets/own-response-headers.conf"),
    external: read("snippets/external-proxy.conf"),
    local: read("snippets/local-proxy.conf"),
    api: read("snippets/api-proxy.conf"),
    auth: read("snippets/auth-proxy.conf"),
    rum: read("snippets/rum-proxy.conf"),
    clientKey: read("snippets/client-key.conf"),
    externalTarget: read("external-target.conf"),
  }

  it("keeps access logs off and sends vhost errors only to the sanitizer socket", () => {
    for (const [name, config] of [
      ["edge", files.edge],
      ["contingency", files.contingency],
      ["interim", files.interim],
    ] as const) {
      assert.match(config, /access_log off;/, name)
      assert.match(
        config,
        /error_log syslog:server=unix:\/run\/portfolio\/log\/nginx-error\.sock,tag=portfolio warn;/,
        name
      )
      assert.doesNotMatch(config, /default_server/, name)
    }
  })

  it("uses one shared apex block and one shared http block across edge, contingency and interim", () => {
    for (const config of [files.edge, files.contingency, files.interim]) {
      assert.match(config, /include \/etc\/nginx\/portfolio\/snippets\/http-common\.conf;/)
      assert.match(config, /include \/etc\/nginx\/portfolio\/snippets\/apex-common\.conf;/)
      assert.doesNotMatch(config, /location ~\* \^\/\+rum\/v1\/traces\$/)
      assert.doesNotMatch(config, /limit_req_zone/)
    }
    assert.match(files.common, /snippets\/redirects\.conf/)
    assert.match(files.common, /snippets\/client-key\.conf/)
    assert.match(files.common, /upstreams\.conf/)
    assert.match(files.common, /limit_req_zone \$portfolio_client_key zone=portfolio_contact:/)
    assert.match(files.common, /limit_req_zone \$portfolio_client_key zone=portfolio_rum:/)
    assert.doesNotMatch(files.common, /binary_remote_addr/)
  })

  it("routes protected local paths through case-insensitive regex locations in the shared apex block", () => {
    assert.match(files.apex, /location ~\* \^\/\+v1\/contact-messages\$/)
    for (const prefix of ["v1", "auth", "rum", "health", "mcp"]) {
      assert.ok(
        files.apex.includes(
          `location ~* "^(?:/|\\x5c|%2f|%5c)+${prefix}(?:[/?#;]|\\x5c|%[0-9a-f]{2}|[[:space:]]|$)" {`
        ),
        `${prefix} must keep every separator form local`
      )
    }
    assert.match(files.apex, /location ~\* \^\/\+rum\/v1\/traces\$/)
    assert.match(files.apex, /proxy_pass http:\/\/portfolio_api;/)
    assert.match(files.apex, /proxy_pass http:\/\/portfolio_rum;/)
    for (const config of [files.edge, files.contingency, files.interim]) {
      assert.match(config, /https:\/\/alfredopetri\.dev\.br/)
    }
  })

  const assertPinnedRateLimits = (common: string, apex: string) => {
    assert.match(
      common,
      /limit_req_zone \$portfolio_client_key zone=portfolio_contact:10m rate=12r\/m;/
    )
    assert.match(
      common,
      /limit_req_zone \$portfolio_client_key zone=portfolio_rum:10m rate=60r\/m;/
    )
    assert.match(
      apex,
      /location ~\* \^\/\+v1\/contact-messages\$ \{\n\s+limit_req zone=portfolio_contact burst=5 nodelay;/
    )
    assert.match(
      apex,
      /location ~\* \^\/\+rum\/v1\/traces\$ \{[\s\S]*?limit_req zone=portfolio_rum burst=20 nodelay;/
    )
  }

  it("pins the contact and RUM rate and burst limits", () => {
    assertPinnedRateLimits(files.common, files.apex)
    assert.throws(() =>
      assertPinnedRateLimits(files.common, files.apex.replace("burst=5", "burst=8"))
    )
    assert.throws(() =>
      assertPinnedRateLimits(files.common, files.apex.replace("burst=20", "burst=24"))
    )
    assert.throws(() =>
      assertPinnedRateLimits(files.common.replace("rate=12r/m", "rate=20r/m"), files.apex)
    )
    assert.throws(() =>
      assertPinnedRateLimits(files.common.replace("rate=60r/m", "rate=30r/m"), files.apex)
    )
  })

  it("pins public-web gzip compression and explicit gzip off on private routes", () => {
    const assertCompression = (config: typeof files) => {
      assert.doesNotMatch(config.common, /^\s*gzip\b/m)
      assert.doesNotMatch(
        config.common,
        /^\s*(?:client_\w+|proxy_\w+|access_log|error_log|sendfile|tcp_nopush|tcp_nodelay|keepalive_timeout|types_hash_max_size|ssl_\w+|add_header|server|location|upstream|if)\b/m
      )
      // http-common.conf may only carry namespaced http-context definitions; response, proxy,
      // compression and logging directives belong to the host or apex server blocks.
      const topLevel = config.common
        .split("\n")
        .map((line) => line.replace(/#.*$/, "").trim())
        .filter(Boolean)
      let insideMap = false
      for (const line of topLevel) {
        if (insideMap) {
          if (line === "}") insideMap = false
          else assert.match(line, /^(?:default|""|"https:\/\/alfredopetri\.dev\.br") (?:0|1);$/)
          continue
        }
        if (line.startsWith("map $http_origin $portfolio_rum_origin_rejected")) {
          assert.match(line, /^map \$http_origin \$portfolio_rum_origin_rejected \{$/)
          insideMap = true
          continue
        }
        assert.match(
          line,
          /^(?:include \/etc\/nginx\/portfolio\/(?:snippets\/redirects\.conf|snippets\/client-key\.conf|upstreams\.conf);|limit_req_zone \$portfolio_client_key zone=portfolio_(?:contact|rum):10m rate=(?:12r\/m|60r\/m);)$/,
          `unexpected http-common directive: ${line}`
        )
      }
      assert.equal(insideMap, false, "unterminated Origin map")
      assert.match(config.apex, /gzip on;/)
      assert.match(config.apex, /gzip_vary on;/)
      assert.match(config.apex, /gzip_proxied any;/)
      assert.match(config.apex, /gzip_comp_level 5;/)
      assert.match(config.apex, /gzip_min_length 1024;/)
      const types = /gzip_types ([^;]+);/.exec(config.apex)?.[1] ?? ""
      for (const type of [
        "text/css",
        "text/javascript",
        "application/javascript",
        "application/json",
        "application/xml",
        "text/xml",
        "image/svg+xml",
        "application/manifest+json",
        "text/plain",
      ]) {
        assert.ok(types.split(/\s+/).includes(type), `gzip_types must include ${type}`)
      }
      for (const excluded of [
        "text/html",
        "font/woff2",
        "font/woff",
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/x-icon",
      ]) {
        assert.equal(
          types.split(/\s+/).includes(excluded),
          false,
          `gzip_types excludes ${excluded}`
        )
      }
      for (const [name, snippet] of [
        ["api", config.api],
        ["auth", config.auth],
        ["rum", config.rum],
        ["own", config.own],
      ] as const) {
        assert.match(snippet, /gzip off;/, `${name} must explicitly disable gzip`)
      }
      assert.match(config.external, /proxy_set_header Accept-Encoding \$http_accept_encoding;/)
      assert.doesNotMatch(config.external, /proxy_hide_header\s+Content-Encoding/i)
    }
    assertCompression(files)
    assert.throws(() =>
      assertCompression({ ...files, apex: files.apex.replace("gzip on;", "gzip off;") })
    )
    assert.throws(() =>
      assertCompression({
        ...files,
        apex: files.apex.replace("gzip_types ", "gzip_types font/woff2 "),
      })
    )
    assert.throws(() =>
      assertCompression({
        ...files,
        apex: files.apex.replace(" text/plain;", ";"),
      })
    )
    assert.throws(() =>
      assertCompression({
        ...files,
        common: `${files.common}\ngzip on;\n`,
      })
    )
    assert.throws(() =>
      assertCompression({ ...files, api: files.api.replace("gzip off;", "gzip on;") })
    )
    assert.throws(() => assertCompression({ ...files, auth: files.auth.replace("gzip off;", "") }))
    assert.throws(() => assertCompression({ ...files, rum: files.rum.replace("gzip off;", "") }))
  })

  it("emits JSON own responses with HSTS, no-store, Retry-After on 429 and 503 for upstream timeouts", () => {
    assert.match(files.own, /add_header Strict-Transport-Security "max-age=31536000" always;/)
    assert.match(files.own, /add_header Cache-Control "no-store" always;/)
    assert.match(files.apex, /error_page 400 = \/__bad_request;/)
    assert.match(files.apex, /location = \/__bad_request \{\n {4}internal;/)
    assert.match(files.apex, /error_page 403 = @origin_not_allowed;/)
    assert.match(files.apex, /error_page 404 = @not_found;/)
    assert.match(files.apex, /error_page 405 = @method_not_allowed;/)
    assert.match(files.apex, /error_page 413 = @payload_too_large;/)
    assert.match(files.apex, /error_page 415 = @unsupported_media_type;/)
    assert.match(files.apex, /error_page 429 = @rate_limited;/)
    assert.match(files.apex, /error_page 502 504 = @unavailable;/)
    assert.match(files.apex, /return 429 '\{"error":\{"code":"rate_limited"\}\}';/)
    assert.match(files.apex, /add_header Retry-After "\d+" always;/)
    assert.match(files.apex, /return 503 '\{"error":\{"code":"unavailable"\}\}';/)
    assert.match(files.api, /proxy_max_temp_file_size 0;/)
    assert.match(files.api, /proxy_read_timeout 2s;/)
    assert.match(files.api, /proxy_send_timeout 2s;/)
    assert.match(files.api, /proxy_connect_timeout 1s;/)
  })

  it("allows external branches only GET/HEAD without a body, with Range and If-Range removed together", () => {
    assert.match(files.external, /proxy_pass_request_headers off;/)
    assert.match(files.external, /proxy_pass_request_body off;/)
    assert.match(files.external, /proxy_http_version 1\.1;/)
    assert.match(files.external, /if \(\$request_method !~ "\^\(GET\|HEAD\)\$"\)/)
    assert.match(files.external, /if \(\$http_transfer_encoding != ""\)/)
    assert.match(files.external, /proxy_set_header Range "";/)
    assert.match(files.external, /proxy_set_header If-Range "";/)
    assert.match(files.external, /proxy_hide_header Set-Cookie;/)
    assert.match(files.external, /proxy_hide_header Strict-Transport-Security;/)
    assert.equal(hasSetHeader("proxy_set_header X-Api-Key value;", "X-Api-Key"), true)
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
      assert.equal(hasSetHeader(files.external, header), false, `${header} must not be forwarded`)
    }
    assert.equal(
      /\$http_(?:cookie|authorization|proxy_authorization|x_api_key|x_forwarded|forwarded|x_real_ip)/i.test(
        files.external
      ),
      false
    )
  })

  it("overwrites X-Forwarded-For for the API instead of appending it", () => {
    assert.match(files.local, /proxy_set_header X-Forwarded-For \$remote_addr;/)
    assert.match(files.local, /proxy_set_header X-Forwarded-Proto https;/)
    assert.match(files.local, /proxy_set_header X-Real-IP \$remote_addr;/)
    assert.doesNotMatch(files.local, /proxy_add_x_forwarded_for/)
    for (const config of [files.edge, files.contingency, files.interim]) {
      assert.doesNotMatch(config, /proxy_add_x_forwarded_for/)
    }
  })

  it("strips transport headers and Content-Length handling before the RUM gateway", () => {
    assert.match(files.rum, /proxy_pass_request_headers off;/)
    assert.match(files.rum, /proxy_http_version 1\.1;/)
    assert.match(files.rum, /proxy_hide_header Set-Cookie;/)
    assert.doesNotMatch(files.rum, /Content-Length|Transfer-Encoding/i)
    assert.equal(hasSetHeader("proxy_set_header Cookie value;", "Cookie"), true)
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
      assert.equal(hasSetHeader(files.rum, header), false, `${header} must not be set for RUM`)
    }
  })

  it("pins the production external target as HTTPS with certificate verification", () => {
    assert.match(files.externalTarget, /resolver 127\.0\.0\.53 valid=300s ipv6=off;/)
    assert.match(
      files.externalTarget,
      /set \$portfolio_external_base "https:\/\/portfolio-gules-omega-42\.vercel\.app";/
    )
    assert.match(files.external, /proxy_ssl_server_name on;/)
    assert.match(files.external, /proxy_ssl_verify on;/)
    assert.match(files.external, /proxy_ssl_name \$portfolio_external_host;/)
    assert.match(
      files.external,
      /proxy_ssl_trusted_certificate \/etc\/ssl\/certs\/ca-certificates\.crt;/
    )
  })
})
