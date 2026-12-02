#!/bin/zsh
# Company OS keys (claude_code plan docs/superpowers/plans/2026-12-01-company-os-build-plan.md, package 0.3):
# two keys in AGENT_KEYS and their AGENT_POLICY entries.
#   os-snapshot: {"os_snapshot": true}. The Mac mini's report-in: POST /spine/os/snapshot, GET /spine/os/commands,
#                POST /spine/os/commands/:id/ack, and nothing else it can file (no proposals, events, runs,
#                outcomes, files, hands proxy, brands, admin reads).
#   runner:      {"runs": true}. A business agent that records runs (POST /spine/runs) and files no proposals,
#                posts and drains no events, for now.
#   Read routes every key has whatever its entry says (/spine/policy/self, /spine/trust (own rows), /spine/feeds,
#   /spine/brands) stay readable by both.
# 1. Reads the live AGENT_KEYS and AGENT_POLICY through `railway run` FIRST, and the `<name>=` lines of $KEYS_FILE
#    (default ~/.foreman/agent-keys, what the kit reads). Per key:
#      live and local both have one  -> they must match, else STOP (the Mac mini would get 401);
#      live has one, local does not  -> STOP without writing anything: copy the key from the machine that created it;
#      local has one, live does not  -> use the local key;
#      neither has one               -> generate one (24 random bytes, hex) and append `<name>=<key>` to $KEYS_FILE
#                                       (600) only after everything else has validated.
#    No key, no malformed AGENT_KEYS entry and no existing AGENT_POLICY entry is ever printed.
# 2. Adds `<name>:<key>` to AGENT_KEYS and the entry to AGENT_POLICY only when absent (idempotent; an existing entry
#    is left as is and reported as matching or not), validates both with McSecretary's own parseAgentKeys and
#    parseAgentPolicy (a bad value stops the boot), and writes them to $KEYS_OUT (default
#    ~/.foreman/agent-keys.os.csv) and $OUT (default ~/.foreman/agent-policy.os.json), mode 600, outside the repo.
# 3. Sets nothing unless --set is given; with --set it sets AGENT_KEYS and AGENT_POLICY in ONE railway call (one deploy;
#    a policy entry naming an agent with no key fails McSecretary's boot, so the two must land together).
# Run from the McSecretary checkout (Railway-linked), on the Mac mini that holds ~/.foreman/agent-keys.
# Usage: scripts/policy-os.sh [--set]
# Dry run on local values (no Railway; use a scratch key file):
#   KEYS_FILE=/tmp/agent-keys LOCAL_POLICY=scripts/policy-legal.sample-before.json LOCAL_KEYS=finance:x,kanban-purchaser:y \
#     OUT=/tmp/os-policy.json KEYS_OUT=/tmp/os-keys.csv scripts/policy-os.sh
set -euo pipefail
cd "$(dirname "$0")/.."
KEYS_FILE=${KEYS_FILE:-$HOME/.foreman/agent-keys}
OUT=${OUT:-$HOME/.foreman/agent-policy.os.json}          # outside the repo: never commit the live policy
KEYS_OUT=${KEYS_OUT:-$HOME/.foreman/agent-keys.os.csv}   # holds every live key: never commit, never print

if [[ -n ${LOCAL_POLICY:-} ]]; then
  RUN=(env "AGENT_POLICY=$(cat $LOCAL_POLICY)" "AGENT_KEYS=${LOCAL_KEYS:?LOCAL_KEYS is required with LOCAL_POLICY}" OS_LOCAL=1)
else
  RUN=(railway run --)
fi
export OUT KEYS_OUT KEYS_FILE
RESULT=$("${RUN[@]}" node --import tsx -e '
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const ENTRIES = {
  "os-snapshot": { os_snapshot: true },
  "runner": { runs: true },
};
(async () => {
  const { parseAgentPolicy } = await import("./src/spine/agent-policy.ts");
  const { parseAgentKeys } = await import("./src/spine/agent-keys.ts");
  const minLength = process.env.OS_LOCAL ? undefined : 16;
  // parseAgentKeys names a bad entry in its message; that entry may hold a key, so say only this.
  const names = (csv) => {
    try { return [...parseAgentKeys(csv, { minLength }).values()]; }
    catch { throw new Error("malformed AGENT_KEYS entry"); }
  };

  // 1. The live side first; nothing is written until every check below has passed.
  const rawKeys = process.env.AGENT_KEYS || "";
  const before = names(rawKeys);
  let parts = rawKeys.split(",").map((s) => s.trim()).filter(Boolean);
  const kf = process.env.KEYS_FILE;
  const keysText = fs.existsSync(kf) ? fs.readFileSync(kf, "utf8") : "";
  const toAppend = [];
  const report = [];
  let changed = false;

  for (const name of Object.keys(ENTRIES)) {
    const livePart = parts.find((s) => s.slice(0, s.indexOf(":")).trim() === name);
    const liveKey = livePart ? livePart.slice(livePart.indexOf(":") + 1).trim() : null;
    const localLine = keysText.split("\n").find((l) => l.startsWith(name + "="));
    const localKey = localLine ? localLine.slice(name.length + 1).trim() : null;
    if (localKey !== null && localKey.length < 16) throw new Error("the " + name + "= line in " + kf + " is shorter than 16 characters");
    let key, source;
    if (liveKey && localKey) {
      if (liveKey !== localKey) throw new Error("AGENT_KEYS has a " + name + " key that differs from the one in " + kf + "; fix by hand, the Mac mini would get 401");
      key = localKey; source = "reused from " + kf + ", already in AGENT_KEYS";
    } else if (liveKey) {
      throw new Error("AGENT_KEYS already has a " + name + " key but " + kf + " has no " + name + "= line; copy the key from the machine that created it (nothing written)");
    } else if (localKey) {
      key = localKey; source = "reused from " + kf + ", added to AGENT_KEYS"; changed = true;
    } else {
      key = crypto.randomBytes(24).toString("hex"); source = "generated, appended to " + kf + ", added to AGENT_KEYS"; changed = true;
      toAppend.push(name + "=" + key);
    }
    if (!liveKey) parts = [...parts, name + ":" + key];
    report.push(name + " key: " + source);
  }
  const newKeys = parts.join(",");

  // 2. The policy entries.
  const p = process.env.AGENT_POLICY ? JSON.parse(process.env.AGENT_POLICY) : {};
  for (const [name, entry] of Object.entries(ENTRIES)) {
    if (!p[name]) {
      p[name] = entry;
      changed = true;
      report.push("AGENT_POLICY " + name + ": added " + JSON.stringify(entry));
    } else {
      const same = JSON.stringify(p[name]) === JSON.stringify(entry);
      report.push("AGENT_POLICY " + name + ": already present (left as is; " + (same ? "matches" : "DIFFERS from") + " " + JSON.stringify(entry) + ")");
    }
  }
  const raw = JSON.stringify(p);
  const known = names(newKeys);
  parseAgentPolicy(raw, known);

  // 3. Every check passed: write.
  if (toAppend.length > 0) {
    fs.mkdirSync(path.dirname(kf), { recursive: true });
    const sep = keysText && !keysText.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(kf, sep + toAppend.join("\n") + "\n", { mode: 0o600 });
    fs.chmodSync(kf, 0o600);
  }
  fs.writeFileSync(process.env.OUT, raw, { mode: 0o600 });
  fs.writeFileSync(process.env.KEYS_OUT, newKeys, { mode: 0o600 });
  for (const line of report) console.log(line);
  console.log("validated with parseAgentKeys + parseAgentPolicy; agents with keys: " + known.length + " (was " + before.length + ")");
  console.log(changed ? "changes: yes" : "changes: none");
})().catch((err) => { console.error("STOPPED, nothing changed: " + err.message); process.exit(1); });')
print -r -- "$RESULT"

# Apply, only on --set, only when something changed.
SET_CMD='cd ~/Documents/Claude/claude_code/McSecretary && scripts/policy-os.sh --set'
if [[ ${1:-} == --set && -z ${LOCAL_POLICY:-} ]]; then
  if [[ $RESULT == *"changes: none"* ]]; then
    echo "Nothing to set: Railway already has the os-snapshot and runner keys and policies."
  else
    railway variables --set "AGENT_KEYS=$(cat $KEYS_OUT)" --set "AGENT_POLICY=$(cat $OUT)" >/dev/null
    echo "AGENT_KEYS and AGENT_POLICY set on Railway in one change; McSecretary is redeploying. Check GET /spine/policy/self with each key (restricted: true)."
  fi
else
  echo "Wrote $OUT and $KEYS_OUT. Not set."
  echo "To apply (Rob runs this if the classifier blocks Claude): $SET_CMD"
fi
