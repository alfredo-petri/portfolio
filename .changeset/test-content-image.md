---
"@portfolio/web": patch
---

Refuse the web image built with invented test content wherever a release is checked or deployed. The OCI validation rejects any image with the `io.portfolio.content` label or the test title, requires exactly one executable image in each index and accepts only in-toto layers in an attestation. Manifests reject the `portfolio-web-test-content` repository even when it is pinned by digest, and the release commands now refuse unknown and repeated options instead of ignoring them. The operator CLI reads the image of the requested digest before it creates a container, and the image that a container runs before `init` records it, `rollback` reactivates it or `recover` moves the traffic to it; the last two answer `image_refused` without changing anything. The formats of the descriptor and of the manifests do not change.
