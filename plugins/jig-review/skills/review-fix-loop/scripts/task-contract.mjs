import { lstatSync, readlinkSync } from "node:fs";
import { validateEvidenceOutputs } from "./evidence-outputs.mjs";
import { normalizeCommitMessage } from "./commit-messages.mjs";
import path from "node:path";
import { safePath, git, repositoryRoot, readRegularFile, unsupported } from "./repository.mjs";
import { dictionary, hash } from "./run-store.mjs";
import { commandSucceeded } from "./job-runtime.mjs";

export function nonempty(value) { return typeof value === "string" && value.trim().length > 0; }
export function command(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonempty);
}
export function timeout(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) throw new Error("timeoutMs must be an integer between 1 and 2147483647.");
  return value;
}
export function validateContract(contract) {
  if (!contract || !nonempty(contract.goal)) throw new Error("Task contract requires a goal.");
  for (const name of ["nonGoals", "compatibilityConstraints", "permittedBehaviorChanges"]) {
    if (!Array.isArray(contract[name]) || !contract[name].every(nonempty)) throw new Error(`Task contract requires ${name} as an array of strings.`);
  }
  for (const name of ["acceptanceCriteria", "requiredValidation", ...(contract.prerequisites === undefined ? [] : ["prerequisites"])]) {
    if (!Array.isArray(contract[name]) || (!contract[name].length && name !== "prerequisites")) throw new Error(`Task contract requires nonempty ${name}.`);
    const ids = new Set();
    for (const item of contract[name]) {
      if (!item || typeof item.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(item.id) || ids.has(item.id)) throw new Error(`Invalid or duplicate ${name} ID.`);
      ids.add(item.id);
      if (name === "acceptanceCriteria" && !nonempty(item.description)) throw new Error("Acceptance criterion requires description.");
      if (name !== "acceptanceCriteria") {
        if (item.requiredEnvironment !== undefined && (!Array.isArray(item.requiredEnvironment) || item.requiredEnvironment.some(name => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))) throw new Error("requiredEnvironment must contain variable names, never values.");
        if (name === "prerequisites" && item.optional) throw new Error("Prerequisites cannot be optional.");
        if (!command(item.argv)) throw new Error("Validation requires a nonempty argv array.");
        if (item.cwd && item.cwd !== ".") safePath(item.cwd);
        if (item.optional !== undefined && typeof item.optional !== "boolean") throw new Error("optional must be boolean.");
        if (item.timeoutMs !== undefined) timeout(item.timeoutMs);
        if (item.inputs !== undefined) {
          if (name === "prerequisites") throw new Error("Prerequisites cannot declare inputs; they are not reused.");
          assertInputs(item.inputs);
        }
      }
    }
  }
  if (!contract.requiredValidation.some(check => !check.optional)) throw new Error("At least one required validation command is necessary.");
  validateEvidenceOutputs(contract.evidenceOutputs);
  const normalized = structuredClone(contract);
  if (contract.baselineCommitMessage !== undefined) normalized.baselineCommitMessage = normalizeCommitMessage(contract.baselineCommitMessage, "baselineCommitMessage");
  const validationIds = new Set(contract.requiredValidation.map(check => check.id));
  if (contract.prerequisites?.some(check => validationIds.has(check.id))) throw new Error("Prerequisite IDs must differ from validation IDs.");
  for (const check of [...normalized.requiredValidation, ...(normalized.prerequisites ?? [])]) if (check.cwd === ".") delete check.cwd;
  return normalized;
}

// Declared inputs are a nonempty list of unique repository-relative paths, or
// ["."]. Admission rejects anything else; a contract frozen by a release that
// did not know the field may still carry it, so the digest applies the same rule.
function assertInputs(inputs) {
  if (!Array.isArray(inputs) || !inputs.length || new Set(inputs).size !== inputs.length) throw new Error("inputs must be a nonempty array of unique repository-relative paths, or [\".\"].");
  for (const input of inputs) if (input !== ".") safePath(input);
}
function admissibleInputs(inputs) {
  try { assertInputs(inputs); return true; } catch { return false; }
}

// A check that declares inputs asserts that its outcome is a function of those
// paths' contents alone: each names a file or a directory with its descendants,
// and "." names every source file. This digest identifies exactly that content,
// so a passing result can serve any later state that leaves it unchanged. Git
// history, the index, ignored files, and undeclared paths are outside it.
// An input that selects no file identifies nothing: a pattern, a misspelt or
// ignored path, or one relative to the check's cwd would otherwise give every
// source state the same digest. Such a check has no digest and always executes,
// as does one whose declaration admission would refuse: an empty list selects
// nothing yet would otherwise match every state.
export function checkInputsHash(check, files) {
  if (check?.inputs === undefined || !admissibleInputs(check.inputs)) return null;
  const selected = dictionary(), matched = new Set();
  for (const name of Object.keys(files).sort()) {
    if (files[name] === null) continue;
    const inputs = check.inputs.filter(input => input === "." || name === input || name.startsWith(`${input}/`));
    if (!inputs.length) continue;
    selected[name] = files[name];
    for (const input of inputs) matched.add(input);
  }
  return matched.size === check.inputs.length ? hash(selected) : null;
}

// The earlier result that can stand for a check on these files: its latest
// execution among records, when that one passed on the same declared-input
// content. Any later execution withdraws an earlier pass, including a failure
// recorded without a digest while the source was drifting.
export function unchangedInputsResult(records, check, files) {
  const inputsHash = checkInputsHash(check, files);
  if (!inputsHash) return null;
  const latest = records.findLast(record => record.purpose === "validation" && record.checkId === check.id);
  return latest?.inputsHash === inputsHash && latest.execution === "completed" && commandSucceeded(latest) ? latest : null;
}

// The record that proves a check for this source state, if any: the latest one
// executed on exactly that state, or one an accepted reuse binding attaches to
// it. A declared-inputs binding stands only while the check's latest execution
// is still the one it bound, as when it was made: any later execution of the
// check, including a failure recorded while the source was changing, withdraws
// it, and returning to the bound state does not restore it. A binding accepted
// by triage is its own assessment and keeps standing. records must already be
// limited to those after the latest upstream landing.
export function applicableValidation(records, checkId, { fingerprint, candidateHash, reuse = [] }) {
  const latest = records.findLast(record => record.purpose === "validation" && record.checkId === checkId);
  return records.findLast(record => record.checkId === checkId &&
    (record.fingerprint === fingerprint && record.candidateHash === candidateHash ||
      reuse.some(binding => binding.assignmentId === record.assignmentId && binding.fingerprint === fingerprint && binding.candidateHash === candidateHash
        && (binding.basis !== "declared-inputs" || latest?.assignmentId === record.assignmentId))));
}

// Discovery is evidence for the planner, never authority to execute arbitrary
// package scripts. The host pins concrete argv commands in the task contract.
export function discoverValidation(root) {
  root = repositoryRoot(root);
  const files = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").toString().split("\0").filter(Boolean);
  const sources = [...new Set(files.filter(name => /(^|\/)(AGENTS\.md|CONTRIBUTING\.md|\.jig\.toml|jig-contract\.json|package\.json|Cargo\.toml|Makefile|Justfile|justfile|go\.mod|pyproject\.toml)$/.test(name) || /^\.github\/workflows\/.*\.ya?ml$/.test(name)))].sort();
  const candidates = [];
  const included = new Set(files);
  const readManifest = name => {
    const visited = new Set(); let target = name;
    for (;;) {
      if (!included.has(target) || visited.has(target)) throw unsupported(`Unsupported manifest target for ${name}: ${target} is untracked by discovery or cyclic.`);
      visited.add(target); safePath(target);
      let stat;
      try { stat = lstatSync(path.join(root, target)); }
      catch (error) { if (error.code === "ENOENT" && target === name && visited.size === 1) return null; throw error; }
      if (!stat.isSymbolicLink()) return readRegularFile(root, target).bytes;
      const link = readlinkSync(path.join(root, target));
      if (path.isAbsolute(link)) throw unsupported(`Unsupported manifest target for ${name}: absolute symlink ${target}.`);
      target = path.posix.normalize(path.posix.join(path.posix.dirname(target), link));
      try { safePath(target); } catch { throw unsupported(`Unsupported manifest target for ${name}: symlink leaves the supported repository paths.`); }
    }
  };
  for (const name of sources.filter(name => /(^|\/)package\.json$/.test(name))) {
    const bytes = readManifest(name);
    if (bytes === null) continue;
    let pkg;
    try { pkg = JSON.parse(bytes.toString("utf8")); }
    catch { continue; /* Invalid JSON remains a discovery source, never a command. */ }
    try {
      for (const key of Object.keys(pkg.scripts ?? {}).filter(key => /^(test|check|lint|typecheck|build|format:check)(:|$)/.test(key))) candidates.push({ source: name, argv: ["npm", "run", key], ...(path.dirname(name) === "." ? {} : { cwd: path.dirname(name) }) });
    } catch { /* A malformed package object remains a source to inspect. */ }
  }
  return { sources, candidates };
}
