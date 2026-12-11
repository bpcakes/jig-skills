import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readBrief, reviewGuidance } from '../skills/panel-review/scripts/review-brief.mjs';
import { buildReviewPrompt } from '../skills/panel-review/scripts/review-context.mjs';
import { parseArgs } from '../skills/panel-review/scripts/review-options.mjs';
import { parseArgs as loopArgs } from '../skills/review-fix-loop/scripts/loop-options.mjs';
import { runClaudeReview } from '../skills/panel-review/scripts/claude-review.mjs';
import { runCursorReview } from '../skills/panel-review/scripts/cursor-review.mjs';
import { runAntigravityReview } from '../skills/panel-review/scripts/antigravity-review.mjs';

const brief = { goal: 'Expose cancellation', requirements: [{ id: 'R1', text: 'Queued jobs can be cancelled.', source: 'User request' }], constraints: ['Retain running-job behavior'], nonGoals: [], unknowns: ['Persistence requirements unavailable'] };
test('native and external reviewers receive exactly the same pinned task context', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jig-brief-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'brief.json');
  writeFileSync(file, JSON.stringify(brief));
  const pinned = readBrief(file);
  assert.deepEqual(readBrief(file, pinned.hash), pinned);
  const prompt = buildReviewPrompt({ label: 'working tree' }, { text: 'diff' }, { taskBrief: pinned });
  assert.ok(prompt.includes(reviewGuidance(pinned)));
  assert.ok(prompt.includes(JSON.stringify(brief)));
  writeFileSync(file, JSON.stringify({ ...brief, goal: 'Different task' }));
  assert.throws(() => readBrief(file, pinned.hash), /TASK_BRIEF_CHANGED/);
  writeFileSync(file, JSON.stringify({ ...brief, requirements: [...brief.requirements, ...brief.requirements] }));
  assert.throws(() => readBrief(file), /Invalid task brief/);
  writeFileSync(file, 'x'.repeat(64 * 1024 + 1));
  assert.throws(() => readBrief(file), /exceeds 64 KiB/);
  const fifo = path.join(dir, 'brief.fifo');
  execFileSync('mkfifo', [fifo]);
  assert.throws(() => readBrief(fifo), /regular file/);
});

test('Beads flag is opt-in, duplicate-safe, and cannot be silently lost by the controller', () => {
  assert.equal(parseArgs([]).logToBeads, undefined);
  assert.equal(parseArgs(['--log-to-beads']).logToBeads, true);
  assert.throws(() => parseArgs(['--log-to-beads', '--log-to-beads']), /Duplicate/);
  assert.throws(() => loopArgs(['--log-to-beads']), /panel-review parent/);
});

for (const run of [runClaudeReview, runCursorReview, runAntigravityReview]) {
  test(`${run.name} refuses an unpinned brief before launching a provider`, async () => {
    await assert.rejects(run({ expectedFingerprint: 'a'.repeat(64), taskBrief: '/missing/brief.json' }), /must be supplied together/);
    await assert.rejects(run({ expectedFingerprint: 'a'.repeat(64), taskBriefHash: 'b'.repeat(64) }), /must be supplied together/);
  });
}
