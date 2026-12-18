# Review snapshot I/O

`store-io.mjs` runs the real store and controller helpers against disposable files.
Run it from the repository root with Node 22 or 24 and Git 2.42+. An optional
argument selects a different checkout to measure with the same driver.

```sh
baseline=$(mktemp -d)
git archive 91d6e70 plugins/jig-review | tar -xf - -C "$baseline"
node plugins/jig-review/benchmarks/store-io.mjs "$baseline"
node plugins/jig-review/benchmarks/store-io.mjs
rm -rf "$baseline"
```

Choose a disk-backed `TMPDIR` for representative sync timings. The driver
counts bytes transferred through synchronous Node file reads and writes,
exclusive temporary file opens, file and directory syncs, blob directory
scans and installed blobs. It counts `copyFileSync` calls and their logical
sizes separately. Byte counts exclude setup, cleanup and I/O inside Git
subprocesses.
These are application measurements. Physical SSD writes depend on caching,
filesystem behavior and the device.

## Results

The comparison used Linux arm64 in Docker, OverlayFS, Node 24.19.0 and Git
2.47.3. Each row shows **91d6e70 → patched**. Five rounds ran the driver
against the base revision, the patch and the previous PR revision (`34a41f4`)
in that order. Counts were identical across rounds. Times are medians in
milliseconds and depend heavily on sync latency. A separate Linux `strace`
run checked the blob byte counts, temporary opens and sync calls.

| Workload | Bytes written | Temp files | Syncs | Bytes read | Time (ms) |
|---|---:|---:|---:|---:|---:|
| Cold capture | 4,194,304 → 4,194,304 | 256 → 256 | 512 → 512 | 4,194,304 → 8,388,608 | 5,053 → 2,487 |
| Unchanged capture | 4,194,304 → 0 | 256 → 0 | 512 → 0 | 4,194,304 → 4,194,304 | 4,907 → 12.9 |
| One new file digest | 4,194,304 → 16,384 | 256 → 1 | 512 → 2 | 4,194,304 → 4,210,688 | 5,271 → 46.6 |
| Unchanged Git snapshot | 4,194,304 → 0 | 256 → 0 | 512 → 0 | 4,194,304 → 4,194,304 | 3,525 → 83.9 |
| Git snapshot with hard-linked backup | 4,194,304 → 0 | 256 → 0 | 512 → 0 | 4,194,304 → 4,194,304 | 3,053 → 82.8 |
| 32 controller saves | 4,338,514 → 2,235,378 | 96 → 64 | 192 → 128 | 0 → 2,103,136 | 1,587 → 1,086 |
| 32 repeated cancellations | 4,128 → 0 | 64 → 0 | 128 → 0 | 0 → 736 | 733 → 3.27 |

- Each capture calls `storeFile` on 256 unique 16 KiB files. Both versions
  installed 256, zero and one blob respectively. A miss now reads and hashes
  the same open source twice. The cold timing ranges overlapped. Unchanged
  captures ranged from 0.664 to 10.37 seconds on the base revision and from
  10.1 to 18.2 milliseconds with the patch.
- In a separate fault-injection run, directory syncs failed after publication
  for 64 different blobs. Retrying all 64 synced the directory once, with
  zero new temporary files or data writes. The next capture needed no sync.
  The [publication tests](../tests/blob-safety.test.mjs) cover interrupted and
  concurrent writers. An active v19 snapshot adopting 64 existing single-link
  digests outside its saved baseline also needed just one directory sync and
  no new blob writes. The [controller tests](../tests/controller-boundaries.test.mjs)
  verify recovery before checkpointing and replacement of unreadable reports.
  Two consecutive staging unlink failures also left the checkpoint untouched.
  Retrying reused the published inode and advanced to `PREFLIGHT`.
- The Git snapshot calls `snapshot` after staging those files and warming
  comparison metadata. In addition to the counts above, Git index copies fell
  from two (36,768 bytes) to one (18,384 bytes). The private copy keeps Git
  stat refreshes out of the checkout.
- The `linkedBackup` workload adds a separate backup link to each of the 256
  saved file blobs. Compared with the same workload on `34a41f4`,
  blob directory scans fell from 256 to one, and syncs
  from 256 to zero. Median time fell from 139 ms to 82.8 ms. A controller
  operation can reuse its scan while holding the lock. A competing publisher
  invalidates the scan. Standalone calls with only a directory path recheck
  extra links for concurrent publications.
- Each save adds an event with four unchanged 16 KiB validation output tails.
  Checking the on-disk report costs one read per save and still repairs stale
  reports. Cancellation polls use a previously claimed job with no result.
- In a separate inline panel review, replacing a 128 KiB line produced
  identical 262,333-byte context while avoiding 18 unused JSON pages
  (275,408 bytes). The [evidence tests](../tests/review-evidence.test.mjs)
  cover the fixture and the switch to paged output.

## Remaining costs

- **Simultaneous misses.** In a separate 32-process stress run on one store,
  8,192 unchanged captures produced zero writes, temporaries and syncs. Racing
  for one new digest installed one complete blob, but all 32 writers staged
  it (512 KiB, 64 syncs). Coalescing could save up to 31 copies here. It would
  require a way to recover abandoned reservations without blocking other
  writers. Normal controller operations already hold a per-checkout lock.
- **Run history.** Every event changes authoritative `run.json`. Its complete
  validation history and the `events.jsonl` projection are still atomically
  replaced. The 32 saves wrote 50,073 bytes of JSONL for 2,894 new bytes.
  An incremental journal would need safe handling of torn records, readers
  during publication and replay. Moving historical results into immutable
  manifests would also require a compatible run format.
- **Workspace and run isolation.** An isolated workspace can copy the full
  source tree, and a fresh run stores its own unique blobs. Verified
  copy-on-write clones could avoid most workspace data writes on compatible
  filesystems. Hard links to editable files would let edits corrupt evidence.
  Sharing blobs between runs would need coordinated pruning and retention
  accounting. Each run currently remains independently resumable.
