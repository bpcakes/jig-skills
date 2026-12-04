// A command-backed provider for transcript tests. As a reviewer it records its
// session where the worker names it; in any other role it must be told nothing.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { openTranscript, TRANSCRIPT_VARIABLE, transcriptMetaPath } from "../../skills/panel-review/scripts/review-transcript.mjs";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const text = Buffer.concat(chunks).toString("utf8"), a = JSON.parse(text);
const scenario = process.argv[2] ?? "settled", file = process.env[TRANSCRIPT_VARIABLE];
const envelope = { assignmentId: a.id, fingerprint: a.fingerprint };
if (a.role !== "review") {
  assert.equal(file, undefined, `${a.role} commands are not given a transcript location`);
  process.stdout.write(JSON.stringify({ ...envelope, decisions: a.findings.map(finding => ({ id: finding.id, status: "fixed", evidence: "Nothing to decide" })) }));
} else {
  assert.ok(file, "a reviewer command is told where to record its session");
  assert.ok(!text.includes(file), "the assignment shown to the reviewer does not name its transcript");
  const transcript = openTranscript(file, { provider: a.provider, kind: "event-stream" });
  transcript.write(`${JSON.stringify({ type: "command", assignment: a.id, command: "rg value" })}\n`);
  // A session killed before its adapter settles leaves no facts file.
  if (scenario === "killed") process.exit(1);
  // A session still recording while its siblings are issued.
  if (scenario === "slow") await new Promise(resolve => setTimeout(resolve, 3000));
  transcript.close();
  // Facts are this command's own claim; the controller must not take a
  // location or unknown fields from them.
  if (scenario === "forged") writeFileSync(transcriptMetaPath(file), JSON.stringify({ path: "/elsewhere/transcript.jsonl", provider: a.provider,
    kind: "event-stream", bytes: 7, retainedBytes: 7, truncated: false, settled: true, note: "x" }));
  if (scenario === "malformed") writeFileSync(transcriptMetaPath(file), JSON.stringify("complete"));
  process.stdout.write(JSON.stringify({ ...envelope, complete: true, findings: [],
    acceptance: [{ criterionId: "value", status: "satisfied", evidence: "Read the export", validationIds: ["unit"] }] }));
}
