---
"@portfolio/web": patch
---

Make the browser tests of the JavaScript measurement that count repeated requests for a `no-cache` script start after the `load` event of the page. They could start at any moment of the load, and the CI once saw three runs of a script with a single request. The case of three answers now holds the load until its script starts, so that the order is always the same, and the case of an unchanged file also checks that the server answered `304`. The measurement, its limits and the delivered pages do not change.
