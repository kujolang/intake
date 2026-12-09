# Item list read performance

Item listing now reads and validates records in batches of eight while holding the existing store lock. It retains only matching records and preserves record validation, ordering and pagination. The batch helper waits for reads in the current batch to settle before reporting the first error in list order.

On Intel macOS with Node 22.23.5, listing one filtered page from 1,500 synthetic records took a median of 220.36 ms before the change and 99.35 ms after it, a 54.9% reduction across eleven alternating samples after warmup. Both implementations returned identical serialized output. All 252 tests and the offline smoke check passed on Node 22.23.5.
