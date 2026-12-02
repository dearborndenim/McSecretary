#!/bin/zsh
set +x  # never trace this script: the --set line expands to every live agent key
# Company OS keys (claude_code plan docs/superpowers/plans/2026-12-01-company-os-build-plan.md, package 0.3):
# two keys in AGENT_KEYS and their AGENT_POLICY entries.
#   os-snapshot: {"os_snapshot": true}. The Mac mini's report-in: POST /spine/os/snapshot, GET /spine/os/commands,
#                POST /spine/os/commands/:id/ack. It files nothing else (403 on proposals, events, runs, outcomes,
#                files, hands proxy, brands, the sweep log and the admin views).
#   runner:      {"runs": true}. A business agent that records runs (POST /spine/runs) and files no proposals,
#                posts and drains no events, for now; 403 on everything else, the OS routes and brands included.
#   Both keep the reads every keyed agent has: /spine/policy/self, their own /spine/trust rows, /spine/feeds.
#   Both names are in RESTRICTED_PREFIXES: a key without its entry stops the boot instead of running unrestricted.
#
# ORDER: DEPLOY THIS BUILD FIRST, THEN --set. A McSecretary build that does not know `os_snapshot` refuses the
# entry at boot (unknown field) and crash-loops. --set therefore asks the LIVE service first: it takes an agent that
# already has an AGENT_POLICY entry, calls GET /spine/policy/self with that agent's key, and stops unless the
# returned policy has an `os_snapshot` field. That is a reliable test because the running build serialises the
# entry it parsed itself, field by field, with every field its parser knows (defaults included), and the same
# parser refuses fields it does not know. Never roll McSecretary back past this build while the entries exist.
#
# 1. Reads the live AGENT_KEYS and AGENT_POLICY through `railway run`, and the `<name>=` lines of $KEYS_FILE
#    (default ~/.foreman/agent-keys, what the Mac mini reads). Per key:
#      live and local both have one  -> they must match, else STOP (the Mac mini would get 401);
#      live has one, local does not  -> STOP: copy the key from the machine that created it;
#      local has one, live does not  -> use the local key;
#      neither has one               -> generate one (24 random bytes, hex).
#    No key, no malformed AGENT_KEYS entry and no existing AGENT_POLICY entry is ever printed.
# 2. Adds `<name>:<key>` to AGENT_KEYS and the entry to AGENT_POLICY only when absent (an existing entry is left as
#    is and reported as matching or not) and validates both with McSecretary's own parseAgentKeys and
#    parseAgentPolicy.
# 3. Without --set it WRITES NOTHING anywhere: it reports what it would do. With --set (and the live check above
#    passed) it appends any generated key to $KEYS_FILE (mode 600), puts the new values in a private temporary
#    folder (mode 700, files 600, removed on every exit) and sets AGENT_KEYS and AGENT_POLICY in ONE railway call
#    (one deploy; an entry naming an agent with no key fails the boot, so the two must land together).
# Run from the McSecretary checkout (Railway-linked), on the Mac mini that holds ~/.foreman/agent-keys.
# Usage: scripts/policy-os.sh [--set]
# Dry run on local values (no Railway, no live check; --set then writes only the scratch key file):
#   KEYS_FILE=/tmp/x/agent-keys LOCAL_POLICY=scripts/policy-legal.sample-before.json LOCAL_KEYS=finance:x,kanban-purchaser:y \
#     scripts/policy-os.sh [--set]
set -euo pipefail
setopt ERR_EXIT NO_UNSET PIPE_FAIL 2>/dev/null || true
cd "$(dirname "$0")/.."
KEYS_FILE=${KEYS_FILE:-$HOME/.foreman/agent-keys}
OS_SET=0
[[ ${1:-} == --set ]] && OS_SET=1
OS_WORK=$(mktemp -d "${TMPDIR:-/tmp}/policy-os.XXXXXX")
chmod 700 "$OS_WORK"
# A signal ends the script (exit 130) and the EXIT trap cleans up: a signal can never fall through to the set line.
trap 'rm -rf "$OS_WORK"' EXIT
trap 'exit 130' INT TERM HUP
# Test only: OS_TEST_PAUSE_AT=read|set sleeps OS_TEST_PAUSE_SECONDS at that stage so a test can signal or tamper.
# (Inline, not a function: zsh skips the top-level EXIT trap when `exit` runs inside a function.)

if [[ -n ${LOCAL_POLICY:-} ]]; then
  RUN=(env "AGENT_POLICY=$(cat $LOCAL_POLICY)" "AGENT_KEYS=${LOCAL_KEYS:?LOCAL_KEYS is required with LOCAL_POLICY}" OS_LOCAL=1)
else
  RUN=(railway run --)
fi
export KEYS_FILE OS_WORK OS_SET
RESULT=$("${RUN[@]}" node --import tsx -e '
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const ENTRIES = {
  "os-snapshot": { os_snapshot: true },
  "runner": { runs: true },
};
const local = !!process.env.OS_LOCAL;
const doSet = process.env.OS_SET === "1";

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
  const names = (csv) => {
    try { return [...parseAgentKeys(csv, { minLength }).values()]; }
    catch { throw new Error("malformed AGENT_KEYS entry"); }
  };

  // 1. Read and decide; nothing is written in this part.
  const rawKeys = process.env.AGENT_KEYS || "";
  const before = names(rawKeys);
  let parts = rawKeys.split(",").map((s) => s.trim()).filter(Boolean);
  const keyOf = (name) => {
    const part = parts.find((s) => s.slice(0, s.indexOf(":")).trim() === name);
    return part ? part.slice(part.indexOf(":") + 1).trim() : null;
  };
  const kf = process.env.KEYS_FILE;
  const keysText = fs.existsSync(kf) ? fs.readFileSync(kf, "utf8") : "";
  const toAppend = [];
  const report = [];
  let changed = false;

  for (const name of Object.keys(ENTRIES)) {
    const liveKey = keyOf(name);
    const localLine = keysText.split("\n").find((l) => l.startsWith(name + "="));
    const localKey = localLine ? localLine.slice(name.length + 1).trim() : null;
    if (localKey !== null && localKey.length < 16) throw new Error("the " + name + "= line in " + kf + " is shorter than 16 characters");
    let key, source;
    if (liveKey && localKey) {
      if (liveKey !== localKey) throw new Error("AGENT_KEYS has a " + name + " key that differs from the one in " + kf + "; fix by hand, the Mac mini would get 401");
      key = localKey; source = "in " + kf + " and already in AGENT_KEYS";
    } else if (liveKey) {
      throw new Error("AGENT_KEYS already has a " + name + " key but " + kf + " has no " + name + "= line; copy the key from the machine that created it (nothing written)");
    } else if (localKey) {
      key = localKey; source = "in " + kf + "; " + (doSet ? "added" : "would be added") + " to AGENT_KEYS"; changed = true;
    } else {
      key = crypto.randomBytes(24).toString("hex"); changed = true;
      source = doSet ? "generated, appended to " + kf + ", added to AGENT_KEYS" : "would be generated, appended to " + kf + " and added to AGENT_KEYS";
      toAppend.push(name + "=" + key);
    }
    if (!liveKey) parts = [...parts, name + ":" + key];
    report.push(name + " key: " + source);
  }
  const newKeys = parts.join(",");

  let p = {};
  if (process.env.AGENT_POLICY) {
    try { p = JSON.parse(process.env.AGENT_POLICY); } catch { throw new Error("AGENT_POLICY is not valid JSON"); }
  }
  const probeAgents = Object.keys(p).filter((n) => !(n in ENTRIES) && keyOf(n));
  for (const [name, entry] of Object.entries(ENTRIES)) {
    if (!p[name]) {
      p[name] = entry;
      changed = true;
      report.push("AGENT_POLICY " + name + ": " + (doSet ? "added " : "would add ") + JSON.stringify(entry));
    } else {
      const same = JSON.stringify(p[name]) === JSON.stringify(entry);
      report.push("AGENT_POLICY " + name + ": already present (left as is; " + (same ? "matches" : "DIFFERS from") + " " + JSON.stringify(entry) + ")");
    }
  }
  const raw = JSON.stringify(p);
  const known = names(newKeys);
  parseAgentPolicy(raw, known);
  report.push("validated with parseAgentKeys + parseAgentPolicy; agents with keys: " + known.length + " (was " + before.length + ")");

  if (!doSet || !changed) {
    for (const line of report) console.log(line);
    console.log(changed ? "changes: yes (nothing written: run with --set)" : "changes: none");
    return;
  }

  // 2. --set: the live build must already know os_snapshot (deploy first, then --set).
  if (!local) {
    const probe = probeAgents[0];
    if (!probe) throw new Error("no agent with an AGENT_POLICY entry and a key to ask the live build with; deploy this build first, then check by hand");
    let res;
    try {
      res = await fetch(baseUrl().replace(/\/+$/, "") + "/spine/policy/self", {
        headers: { Authorization: "Bearer " + keyOf(probe), Accept: "application/json" }, signal: AbortSignal.timeout(15000),
      });
    } catch { throw new Error("could not reach the live McSecretary to check its build; nothing written"); }
    const body = res.ok ? await res.json().catch(() => null) : null;
    const pol = body && typeof body === "object" ? body.policy : null;
    if (!pol || typeof pol !== "object" || !Object.prototype.hasOwnProperty.call(pol, "os_snapshot")) {
      throw new Error("the live McSecretary does not know os_snapshot (asked GET /spine/policy/self as " + probe + ", HTTP " + res.status + "): deploy this build first, then --set; nothing written");
    }
    report.push("live build knows os_snapshot (GET /spine/policy/self as " + probe + ")");
  }

  // 3. Every check passed: write.
  if (toAppend.length > 0) {
    fs.mkdirSync(path.dirname(kf), { recursive: true });
    const sep = keysText && !keysText.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(kf, sep + toAppend.join("\n") + "\n", { mode: 0o600 });
  }
  if (fs.existsSync(kf)) fs.chmodSync(kf, 0o600);
  for (const [file, text] of [["policy.json", raw], ["keys.csv", newKeys]]) {
    const f = path.join(process.env.OS_WORK, file);
    fs.writeFileSync(f, text, { mode: 0o600 });
    fs.chmodSync(f, 0o600);
  }
  for (const line of report) console.log(line);
  console.log("changes: yes (written)");
})().catch((err) => { console.error("STOPPED, nothing changed: " + err.message); process.exit(1); });')
print -r -- "$RESULT"

if [[ $OS_SET == 1 && $RESULT == *"changes: yes (written)"* ]]; then
  if [[ ${OS_TEST_PAUSE_AT:-} == read ]]; then sleep ${OS_TEST_PAUSE_SECONDS:-3}; fi
  # The values to set, read ONCE into variables; the set line below uses only these.
  NEW_KEYS=""
  NEW_POLICY=""
  [[ -s $OS_WORK/keys.csv ]] && NEW_KEYS=$(<"$OS_WORK/keys.csv")
  [[ -s $OS_WORK/policy.json ]] && NEW_POLICY=$(<"$OS_WORK/policy.json")
  if [[ -z $NEW_KEYS || -z $NEW_POLICY ]]; then
    echo "STOPPED, nothing set: a new value is empty or missing" >&2
    exit 1
  fi
  # Check the exact values against the live ones (read again now) with McSecretary's own parsers: every live key
  # and policy entry still there and unchanged, plus os-snapshot and runner, nothing else. Counts only are printed.
  COUNTS=$(NEW_KEYS=$NEW_KEYS NEW_POLICY=$NEW_POLICY "${RUN[@]}" node --import tsx -e '
(async () => {
  const { parseAgentPolicy } = await import("./src/spine/agent-policy.ts");
  const { parseAgentKeys } = await import("./src/spine/agent-keys.ts");
  const ADDED = ["os-snapshot", "runner"];
  const minLength = process.env.OS_LOCAL ? undefined : 16;
  const keyMap = (csv, which) => {
    let m;
    try { m = parseAgentKeys(csv, { minLength }); } catch { throw new Error(which + " AGENT_KEYS does not parse"); }
    return new Map([...m].map(([k, n]) => [n, k])); // name -> key
  };
  const policyObj = (raw, which) => {
    if (!raw) return {};
    let p;
    try { p = JSON.parse(raw); } catch { throw new Error(which + " AGENT_POLICY is not valid JSON"); }
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error(which + " AGENT_POLICY is not an object");
    return p;
  };
  const newKeysRaw = process.env.NEW_KEYS || "";
  const newPolicyRaw = process.env.NEW_POLICY || "";
  if (!newKeysRaw || !newPolicyRaw) throw new Error("a new value is empty");
  const liveKeys = keyMap(process.env.AGENT_KEYS || "", "live");
  const livePolicy = policyObj(process.env.AGENT_POLICY || "", "live");
  const newKeys = keyMap(newKeysRaw, "new");
  const newPolicy = policyObj(newPolicyRaw, "new");
  try { parseAgentPolicy(newPolicyRaw, newKeys.keys()); } catch (e) { throw new Error("new AGENT_POLICY does not validate: " + e.message); }
  for (const [name, key] of liveKeys) {
    if (newKeys.get(name) !== key) throw new Error("live key " + name + " is missing or changed in the new AGENT_KEYS");
  }
  for (const name of Object.keys(livePolicy)) {
    if (JSON.stringify(newPolicy[name]) !== JSON.stringify(livePolicy[name])) throw new Error("live policy entry " + name + " is missing or changed in the new AGENT_POLICY");
  }
  const wantKeys = new Set([...liveKeys.keys(), ...ADDED]);
  const wantPolicy = new Set([...Object.keys(livePolicy), ...ADDED]);
  if (newKeys.size !== wantKeys.size || ![...newKeys.keys()].every((n) => wantKeys.has(n))) throw new Error("new AGENT_KEYS is not the live keys plus os-snapshot and runner");
  const np = Object.keys(newPolicy);
  if (np.length !== wantPolicy.size || !np.every((n) => wantPolicy.has(n))) throw new Error("new AGENT_POLICY is not the live entries plus os-snapshot and runner");
  console.log("counts: keys " + liveKeys.size + " -> " + newKeys.size + ", policy entries " + Object.keys(livePolicy).length + " -> " + np.length);
})().catch((err) => { console.error("STOPPED, nothing set: " + err.message); process.exit(1); });')
  if [[ $COUNTS != "counts: "* ]]; then
    echo "STOPPED, nothing set: the check of the new values did not pass" >&2
    exit 1
  fi
  print -r -- "${COUNTS#counts: }"
  if [[ ${OS_TEST_PAUSE_AT:-} == set ]]; then sleep ${OS_TEST_PAUSE_SECONDS:-3}; fi
  if [[ -n ${LOCAL_POLICY:-} ]]; then
    echo "Local mode: the key file was written; nothing set on Railway."
  else
    railway variables --set "AGENT_KEYS=$NEW_KEYS" --set "AGENT_POLICY=$NEW_POLICY" >/dev/null
    echo "AGENT_KEYS and AGENT_POLICY set on Railway in one change; McSecretary is redeploying. Check GET /spine/policy/self with each key (restricted: true)."
  fi
elif [[ $OS_SET == 1 ]]; then
  echo "Nothing to set: Railway already has the os-snapshot and runner keys and policies."
else
  echo "Nothing written, nothing set. Deploy this build first, then --set:"
  echo "  cd ~/Documents/Claude/claude_code/McSecretary && scripts/policy-os.sh --set"
fi
