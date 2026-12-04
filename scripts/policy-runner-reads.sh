#!/bin/zsh
set +x  # never trace this script: the live values pass through it
# runner reads (the Mac mini's headless runner: sorts Robert's to-do list, writes project advice): sets the
# `runner` AGENT_POLICY entry's `hands_read` to exactly
#   ["quickbooks-sync:/api/integration/plan/directive", "kanban-purchaser:/api/integration/pos"]
# so the runner key may read the plan's numbers for a role and the open supply POs through the hand proxy
# (GET /spine/hands/<hand>/<path>, those paths and their children) and no other hand or path. Not hands_proxy,
# which would open every GET on every hand. Every other field of the runner entry and every other entry stay
# as they are. AGENT_KEYS and ~/.foreman/agent-keys are never read for writing and never changed.
#
# ORDER: DEPLOY THIS BUILD FIRST, THEN --set. A build that does not know `hands_read` refuses the entry at boot
# (unknown field) and McSecretary crash-loops. --set therefore asks the LIVE service first: it calls
# GET /spine/policy/self with the runner key (or another restricted agent's key) and stops unless the returned
# `policy` object has a `hands_read` field (the running build serialises every field its parser knows).
# Never roll McSecretary back past this build while the field is set.
#
# 1. Reads the live AGENT_KEYS and AGENT_POLICY through `railway run`. Stops, nothing written, unless AGENT_POLICY
#    already has a `runner` entry and AGENT_KEYS a `runner` key (scripts/policy-os.sh creates both). No key and
#    no existing AGENT_POLICY entry is ever printed.
# 2. Builds the new AGENT_POLICY (runner's hands_read replaced, nothing else) and validates it with McSecretary's
#    own parseAgentPolicy. If runner already has exactly that list: "nothing to set".
# 3. Without --set it WRITES NOTHING anywhere: it reports what it would do. With --set (and the live check above
#    passed) it puts the new value in a private temporary folder (mode 700, file 600, removed on every exit),
#    reads the live values again and checks: same agents, every other entry unchanged, runner differs only by
#    hands_read; then sets AGENT_POLICY in ONE railway call.
# Run from the McSecretary checkout (Railway-linked).
# Usage: scripts/policy-runner-reads.sh [--set]
# Dry run on local values (no Railway, no live check; --set then writes nothing outside its temporary folder):
#   LOCAL_POLICY=/tmp/x/policy.json LOCAL_KEYS=runner:x,os-snapshot:y scripts/policy-runner-reads.sh [--set]
set -euo pipefail
setopt ERR_EXIT NO_UNSET PIPE_FAIL 2>/dev/null || true
cd "$(dirname "$0")/.."
RR_SET=0
[[ ${1:-} == --set ]] && RR_SET=1
RR_WORK=$(mktemp -d "${TMPDIR:-/tmp}/policy-runner-reads.XXXXXX")
chmod 700 "$RR_WORK"
# A signal ends the script (exit 130) and the EXIT trap cleans up: a signal can never fall through to the set line.
trap 'rm -rf "$RR_WORK"' EXIT
trap 'exit 130' INT TERM HUP

if [[ -n ${LOCAL_POLICY:-} ]]; then
  RUN=(env "AGENT_POLICY=$(cat $LOCAL_POLICY)" "AGENT_KEYS=${LOCAL_KEYS:?LOCAL_KEYS is required with LOCAL_POLICY}" RR_LOCAL=1)
else
  RUN=(railway run --)
fi
export RR_WORK RR_SET
RESULT=$("${RUN[@]}" node --import tsx -e '
const fs = require("fs");
const os = require("os");
const path = require("path");
const AGENT = "runner";
const READS = ["quickbooks-sync:/api/integration/plan/directive", "kanban-purchaser:/api/integration/pos"];
const local = !!process.env.RR_LOCAL;
const doSet = process.env.RR_SET === "1";

function baseUrl() {
  if (process.env.MCSECRETARY_URL) return process.env.MCSECRETARY_URL;
  try {
    for (const line of fs.readFileSync(path.join(process.env.FOREMAN_HOME || os.homedir(), ".foreman", "env"), "utf8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?MCSECRETARY_URL\s*=\s*(.*)$/);
      if (m) return m[1].trim().replace(/^([\x27"])(.*)\1$/, "$2");
    }
  } catch { /* fall through */ }
  throw new Error("MCSECRETARY_URL is not set (environment or ~/.foreman/env); cannot check the live build");
}

(async () => {
  const { parseAgentPolicy } = await import("./src/spine/agent-policy.ts");
  const { parseAgentKeys } = await import("./src/spine/agent-keys.ts");
  const minLength = local ? undefined : 16;
  // parseAgentKeys names a bad entry in its message; that entry may hold a key, so say only this.
  let keyMap;
  try { keyMap = new Map([...parseAgentKeys(process.env.AGENT_KEYS || "", { minLength })].map(([k, n]) => [n, k])); }
  catch { throw new Error("malformed AGENT_KEYS entry"); }
  if (!keyMap.has(AGENT)) throw new Error("AGENT_KEYS has no runner key; run scripts/policy-os.sh first (nothing written)");

  let p;
  try { p = JSON.parse(process.env.AGENT_POLICY || ""); } catch { throw new Error("AGENT_POLICY is missing or not valid JSON (nothing written)"); }
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("AGENT_POLICY is not an object (nothing written)");
  const entry = p[AGENT];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("AGENT_POLICY has no runner entry; run scripts/policy-os.sh first (nothing written)");
  parseAgentPolicy(JSON.stringify(p), keyMap.keys());

  const report = [];
  if (JSON.stringify(entry.hands_read) === JSON.stringify(READS)) {
    report.push("AGENT_POLICY runner: hands_read already " + JSON.stringify(READS));
    for (const line of report) console.log(line);
    console.log("changes: none");
    return;
  }
  const had = Object.hasOwn(entry, "hands_read");
  p[AGENT] = { ...entry, hands_read: READS };
  const raw = JSON.stringify(p);
  parseAgentPolicy(raw, keyMap.keys());
  report.push("AGENT_POLICY runner: hands_read " + (had ? "replaced" : "added") + ", " + (doSet ? "set to " : "would be set to ") + JSON.stringify(READS) + "; every other field and entry unchanged");
  report.push("validated with parseAgentPolicy; policy entries: " + Object.keys(p).length);

  if (!doSet) {
    for (const line of report) console.log(line);
    console.log("changes: yes (nothing written: run with --set)");
    return;
  }

  // --set: the live build must already know hands_read (deploy first, then --set).
  if (!local) {
    const restricted = [AGENT, ...Object.keys(p).filter((n) => n !== AGENT)].filter((n) => keyMap.has(n));
    const probe = restricted[0];
    let res;
    try {
      res = await fetch(baseUrl().replace(/\/+$/, "") + "/spine/policy/self", {
        headers: { Authorization: "Bearer " + keyMap.get(probe), Accept: "application/json" }, signal: AbortSignal.timeout(15000),
      });
    } catch { throw new Error("could not reach the live McSecretary to check its build; nothing written"); }
    const body = res.ok ? await res.json().catch(() => null) : null;
    const pol = body && typeof body === "object" ? body.policy : null;
    if (!pol || typeof pol !== "object" || !Object.hasOwn(pol, "hands_read")) {
      throw new Error("the live McSecretary does not know hands_read (asked GET /spine/policy/self as " + probe + ", HTTP " + res.status + "): deploy this build first, then --set; nothing written");
    }
    report.push("live build knows hands_read (GET /spine/policy/self as " + probe + ")");
  }

  const f = path.join(process.env.RR_WORK, "policy.json");
  fs.writeFileSync(f, raw, { mode: 0o600 });
  fs.chmodSync(f, 0o600);
  for (const line of report) console.log(line);
  console.log("changes: yes (written)");
})().catch((err) => { console.error("STOPPED, nothing changed: " + err.message); process.exit(1); });')
print -r -- "$RESULT"

if [[ $RR_SET == 1 && $RESULT == *"changes: yes (written)"* ]]; then
  # The value to set, read ONCE into a variable; the set line below uses only this.
  NEW_POLICY=""
  [[ -s $RR_WORK/policy.json ]] && NEW_POLICY=$(<"$RR_WORK/policy.json")
  if [[ -z $NEW_POLICY ]]; then
    echo "STOPPED, nothing set: the new value is empty or missing" >&2
    exit 1
  fi
  # Check the exact value against the live one (read again now): same agents, every other entry unchanged,
  # runner differs only by hands_read, which is exactly the list. Counts only are printed.
  COUNTS=$(NEW_POLICY=$NEW_POLICY "${RUN[@]}" node --import tsx -e '
(async () => {
  const { parseAgentPolicy } = await import("./src/spine/agent-policy.ts");
  const { parseAgentKeys } = await import("./src/spine/agent-keys.ts");
  const AGENT = "runner";
  const READS = ["quickbooks-sync:/api/integration/plan/directive", "kanban-purchaser:/api/integration/pos"];
  const minLength = process.env.RR_LOCAL ? undefined : 16;
  let names;
  try { names = [...parseAgentKeys(process.env.AGENT_KEYS || "", { minLength }).values()]; } catch { throw new Error("live AGENT_KEYS does not parse"); }
  const obj = (raw, which) => {
    let p;
    try { p = JSON.parse(raw || ""); } catch { throw new Error(which + " AGENT_POLICY is not valid JSON"); }
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error(which + " AGENT_POLICY is not an object");
    return p;
  };
  const live = obj(process.env.AGENT_POLICY, "live");
  const next = obj(process.env.NEW_POLICY, "new");
  try { parseAgentPolicy(process.env.NEW_POLICY, names); } catch (e) { throw new Error("new AGENT_POLICY does not validate: " + e.message); }
  const lk = Object.keys(live).sort();
  const nk = Object.keys(next).sort();
  if (JSON.stringify(lk) !== JSON.stringify(nk)) throw new Error("new AGENT_POLICY does not name the same agents as the live one");
  for (const name of lk) {
    if (name === AGENT) continue;
    if (JSON.stringify(next[name]) !== JSON.stringify(live[name])) throw new Error("live policy entry " + name + " is changed in the new AGENT_POLICY");
  }
  const strip = (e) => { const { hands_read: _h, ...rest } = e || {}; return JSON.stringify(rest); };
  if (!live[AGENT] || strip(next[AGENT]) !== strip(live[AGENT])) throw new Error("the runner entry differs by more than hands_read");
  if (JSON.stringify(next[AGENT].hands_read) !== JSON.stringify(READS)) throw new Error("the new runner hands_read is not the expected list");
  console.log("counts: policy entries " + lk.length + " -> " + nk.length + ", runner hands_read " + (live[AGENT].hands_read?.length ?? 0) + " -> " + READS.length);
})().catch((err) => { console.error("STOPPED, nothing set: " + err.message); process.exit(1); });')
  if [[ $COUNTS != "counts: "* ]]; then
    echo "STOPPED, nothing set: the check of the new value did not pass" >&2
    exit 1
  fi
  print -r -- "${COUNTS#counts: }"
  if [[ -n ${LOCAL_POLICY:-} ]]; then
    echo "Local mode: nothing set on Railway."
  else
    railway variables --set "AGENT_POLICY=$NEW_POLICY" >/dev/null
    echo "AGENT_POLICY set on Railway; McSecretary is redeploying. Check GET /spine/policy/self with the runner key (policy.hands_read)."
  fi
elif [[ $RR_SET == 1 ]]; then
  echo "Nothing to set: the runner entry already has exactly these reads."
elif [[ $RESULT == *"changes: none"* ]]; then
  echo "Nothing to set: the runner entry already has exactly these reads."
else
  echo "Nothing written, nothing set. Deploy this build first, then --set:"
  echo "  cd ~/Documents/Claude/claude_code/McSecretary && scripts/policy-runner-reads.sh --set"
fi
