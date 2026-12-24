---
"@portfolio/web": minor
---

Add browser RUM behind the explicit `WEB_RUM=true` build flag. With the flag unset (the Vercel default), the static build keeps the same HTML, assets and CSS. When enabled, the web build emits a hashed script that reads the version and commit from the page metadata and sends Web Vitals (LCP, INP, CLS) and JS errors to the same-origin RUM gateway (`POST /rum/v1/traces`) using the closed OTLP contract, with an ephemeral instance id, fixed route literals, SHA-256 error fingerprints and no `deployment.environment`, cookies, referrer, PII or CORS. The Playwright suite drives the real Node wrapper and RUM gateway in `production`, `preview` and `isolated` modes and measures the Home JavaScript budget with RUM enabled.

Also apply the web wrapper review findings: only a missing file answers 404 (other open or read errors answer 500 with `no-store`), raw `#` in the request target answers 400 without `Location`, `/_server-islands/*` answers the bilingual 404 on GET and POST, shutdown tests drain by events, descriptor checks poll until zero with a deadline on a file larger than the socket buffer, aborts cover the 404 page, no TCP listener is asserted, a second process on the same socket exits with code 1 naming `WEB_SOCKET_PATH` while the first keeps serving, and test sockets stay in `tmpdir()`.
