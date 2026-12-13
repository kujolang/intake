# Audit log tail reads

Pagination keeps the chunks of a split log record until a newline completes the record. It assembles the bytes once, and skips UTF-8 decoding for records outside the requested page. Newest-first ordering, Unicode, CRLF handling, malformed-line diagnostics, and complete records are preserved.

Seven paired reads of a 4 MiB UTF-8 record on Node 26.13.1 produced matching result digests. The median fell from 3,562 ms to 88 ms. This is a local large-record benchmark.

The full `npm run release:check` passed on Node 26.13.1, including 252 tests and the dependency audit. All three browser suites passed with the locked Playwright Chromium revision.
