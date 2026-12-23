---
"@portfolio/api": patch
"@portfolio/web": patch
---

Add the versioned edge and contingency Nginx configuration, generated from the shared redirect rules without changing the temporary `307` legacy and permanent `308` trailing-slash redirects. External upstream branches (contingency and the interim pre-cut proxy) forward only an allowlist of public headers, remove the closed list of credentials and forwarding headers, and hide upstream `Set-Cookie` and Strict-Transport-Security. The API receives an overwritten `X-Forwarded-For` instead of an appended client value, contact submissions and RUM traces have per-client `limit_req` zones keyed by IPv4 address or IPv6 `/64`, oversized bodies return the JSON `413` contract without disk buffering, and the vhost `error_log` goes to a local syslog sanitizer with a content-free audit trail and a discarded-message fallback. Add CI tests against a real pinned Nginx container and fake Unix-socket upstreams.
