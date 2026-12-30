#!/usr/bin/env bash
# Self-contained checks in a temporary HOME. Usage: ./test.sh   (exit 0 = all passed)
set -uo pipefail
src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export HOME="$T/home" HC_TERMINAL_ID=t9; unset XDG_STATE_HOME XDG_CONFIG_HOME
mkdir -p "$HOME/.config/kraal/telemetry" "$T/bin" "$T/nojq"
cp "$(command -v bash)" "$T/bin/agy"; cp "$(command -v bash)" "$T/bin/claude"
for c in bash cat dirname date mkdir mv rm; do ln -s "$(command -v $c)" "$T/nojq/$c"; done
SL="$src/kraal-telemetry-statusline"; F="$HOME/.local/state/kraal/telemetry/agents/t9.json"
chain="$HOME/.config/kraal/telemetry/chain.agy"; fails=0
ok() { if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1: got [$2] want [$3]"; fails=$((fails+1)); fi; }
wait_file() { for _ in $(seq 60); do [ -s "$F" ] && return; sleep 0.05; done; }
# Runs the status line two shells below a process named like the engine, as in real life.
run() { "$T/bin/$1" -c 'echo $$ > "$2"; bash -c "\"$1\" $3; exit \$?"; r=$?; [ -z "$4" ] || sleep "$4"; exit $r' _ "$SL" "$T/pid" "$1" "${2:-}"; }
AGY='{"model":{"display_name":"M"},"email":"someone@example.com","conversation_id":"abcdef12-3456","cwd":"/home/someone/x","agent_state":"working","context_window":{"context_window_size":1000,"total_input_tokens":250,"used_percentage":25},"quota":{"gemini-5h":{"remaining_fraction":0.9,"reset_time":"2026-12-26T20:00:00.5Z"}}}'
CLA='{"model":{"display_name":"C"},"session_id":"99999999-aaaa","context_window":{"context_window_size":1000,"total_input_tokens":200,"used_percentage":50},"rate_limits":{"five_hour":{"used_percentage":7,"resets_at":1798309322}}}'

ok "statusline --version prints v0.1.0" "$("$SL" --version </dev/null)" "v0.1.0"
"$SL" --version </dev/null >/dev/null; ok "statusline --version exits 0" "$?" 0
ok "statusline -v prints v0.1.0" "$("$SL" -v </dev/null)" "v0.1.0"
"$SL" -v </dev/null >/dev/null; ok "statusline -v exits 0" "$?" 0

ok "own line" "$(printf '%s' "$AGY" | run agy)" "M · ctx 25%"
wait_file
ok "agy, point = window: unknown" "$(jq -c '[.windowPercent,.compactPercent,.usedTokens,.windowTokens]' "$F")" '[25,null,250,1000]'
ok "pid is the agent" "$(jq .pid "$F")" "$(cat "$T/pid")"
ok "start ticks present" "$(jq '.pidStartTicks > 0' "$F")" true
ok "session, quota" "$(jq -c '[.sessionId,.quota["5h"].usedPercent,.quota["5h"].resetsAt]' "$F")" '["abcdef12-3456",10,"2026-12-26T20:00:00Z"]'
ok "no email, no path" "$(grep -cE 'someone|@|/home' "$F")" 0
ok "mode 600" "$(stat -c %a "$F")" 600
rm -f "$F"; printf '%s' "${AGY/\"used_percentage\":25/\"used_percentage\":50}" | run agy >/dev/null; wait_file
ok "agy, percentage of the compaction point" "$(jq -c '[.windowPercent,.compactPercent,.compactAtTokens]' "$F")" '[25,50,500]'
rm -f "$F"; printf '%s' "$CLA" | run claude >/dev/null; wait_file
ok "claude percentages" "$(jq -c '[.windowPercent,.compactPercent,.compactAtTokens,.sessionId,.quota["5h"].usedPercent]' "$F")" '[20,50,400,"99999999-aaaa",7]'

ZERO='{"session_id":"99999999-aaaa","context_window":{"context_window_size":1000,"total_input_tokens":0,"used_percentage":0}}'
for e in claude agy; do
  rm -f "$F"; printf '%s' "$ZERO" | run $e >/dev/null; wait_file
  ok "$e: 0 tokens is not measured" "$(jq -c '[.usedTokens,.windowPercent,.compactPercent,.windowTokens]' "$F")" '[null,null,null,1000]'
done

rm -f "$F"; printf '%s' "${CLA/\"used_percentage\":50/\"used_percentage\":20}" | run claude >/dev/null; wait_file
ok "claude, point = window: unknown" "$(jq -c '[.windowPercent,.compactPercent,.compactAtTokens]' "$F")" '[20,null,null]'
printf 'cat > "%s"\n' "$T/got" > "$chain"; printf 'a\nb\n\n\n' > "$T/sent"
"$SL" agy < "$T/sent"; ok "chain gets identical input" "$(cmp "$T/sent" "$T/got" && echo same)" same

for code in 0 7; do
  printf 'printf "prev:"; wc -c; exit %s\n' "$code" > "$chain"
  want="prev:${#AGY}"
  got="$(printf '%s' "$AGY" | run agy | tr -d ' ')"; ok "chain output, exit $code" "$got" "$want"
  printf '%s' "$AGY" | run agy >/dev/null; ok "chain exit $code" "$?" "$code"
  printf 'cat >/dev/null; echo prev; exit %s\n' "$code" > "$chain"
  got="$(printf '%s' "$AGY" | PATH="$T/nojq" "$SL" agy)"; r=$?; ok "chain without jq, exit $code" "$got/$r" "prev/$code"
  got="$(printf 'not json' | "$SL" agy)"; r=$?; ok "chain with broken input, exit $code" "$got/$r" "prev/$code"
done
mkdir "$T/alone"; cp "$SL" "$T/alone/"
got="$(printf '%s' "$AGY" | "$T/alone/kraal-telemetry-statusline" agy)"; r=$?; ok "chain with the collector missing" "$got/$r" "prev/7"
sleep 0.3; rm -f "$F"
printf '%s' "$AGY" | HC_TERMINAL_ID='../x' "$SL" agy >/dev/null; printf 'not json' | "$SL" agy >/dev/null; sleep 0.4
ok "bad terminal id / bad input write nothing" "$(ls "$HOME/.local/state/kraal/telemetry/agents" | wc -l)" 0
echo "$SL agy" > "$chain"; ok "never chains itself" "$(printf '%s' "$AGY" | timeout 5 "$SL" agy)" "M · ctx 25%"

# --- install.sh: --bin-dir with spaces & string statusLine restore ---
space_bin="$T/bin with spaces"
space_claude="$T/space-claude"
orig_sl_cmd="printf 'orig-statusline'"
mkdir -p "$space_claude"
printf '{"statusLine":"%s"}\n' "$orig_sl_cmd" > "$space_claude/settings.json"
CLAUDE_CONFIG_DIR="$space_claude" "$src/install.sh" --claude --bin-dir "$space_bin"
ok "install.sh installs kraal-telemetry-gc" "$([ -x "$space_bin/kraal-telemetry-gc" ] && echo yes || echo no)" yes
installed_cmd="$(jq -r '.statusLine.command' "$space_claude/settings.json")"
ok "install.sh quotes --bin-dir with spaces" "$(printf '%s' "$CLA" | sh -c "$installed_cmd")" "orig-statusline"
CLAUDE_CONFIG_DIR="$space_claude" "$src/install.sh" --claude --uninstall
ok "uninstall restores original string statusLine type" "$(jq -r '.statusLine | type' "$space_claude/settings.json")" string
ok "uninstall restores original string statusLine value" "$(jq -r '.statusLine' "$space_claude/settings.json")" "$orig_sl_cmd"

# --- kraal-telemetry-gc: PID-reuse-safe fail-closed GC ---
GC="$src/kraal-telemetry-gc"
gc_state="$T/gc-state"
gc_agents="$gc_state/kraal/telemetry/agents"
gc_proc="$T/gc-proc"
gc_hc="$T/gc-hc"
mkdir -p "$gc_agents" "$gc_proc/1111" "$gc_proc/2222" "$gc_proc/3333" "$gc_proc/4444"

# Helper to build synthetic /proc/<pid>/stat with field 22 = $2 (including spaces/parens in comm)
write_stat() {
  local p="$1" ticks="$2" comm="${3:-agent (v1)}"
  printf '%s (%s) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %s 0 0\n' "$p" "$comm" "$ticks" > "$gc_proc/$p/stat"
}

write_stat 1111 100001 "claude"
write_stat 2222 999999 "reused (proc)"
write_stat 3333 300003 "agy"
write_stat 4444 400004 "self-agent"

cat > "$gc_hc" <<'EOF'
#!/usr/bin/env bash
printf '{"terminals":[{"address":"t_live","state":"live"},{"address":"t_closed_state","state":"closed"}]}\n'
EOF
chmod +x "$gc_hc"

# 1. Live terminal + live PID -> KEPT
printf '{"terminal":"t_live","pid":1111,"pidStartTicks":100001}\n' > "$gc_agents/t_live.json"
# 2. Closed terminal + live PID (same start ticks) -> KEPT
printf '{"terminal":"t_closed_livepid","pid":3333,"pidStartTicks":300003}\n' > "$gc_agents/t_closed_livepid.json"
# 3. Closed terminal + reused PID (different start ticks) -> PRUNED
printf '{"terminal":"t_reused","pid":2222,"pidStartTicks":200002}\n' > "$gc_agents/t_reused.json"
# 4. Closed terminal + dead PID (/proc/5555 absent) -> PRUNED
printf '{"terminal":"t_dead","pid":5555,"pidStartTicks":500005}\n' > "$gc_agents/t_dead.json"
# 5. Closed terminal + dead PID using pidStartTime alias -> PRUNED
printf '{"terminal":"t_dead_alias","pid":5556,"pidStartTime":500006}\n' > "$gc_agents/t_dead_alias.json"
# 6. Uncertain: malformed JSON -> KEPT
printf '{not valid json\n' > "$gc_agents/t_malformed.json"
# 7. Uncertain: missing pidStartTicks -> KEPT
printf '{"terminal":"t_noticks","pid":5557}\n' > "$gc_agents/t_noticks.json"
# 8. Active self terminal ($HC_TERMINAL_ID) even if absent from hc ls -> KEPT
printf '{"terminal":"t_self","pid":5558,"pidStartTicks":400004}\n' > "$gc_agents/t_self.json"

XDG_STATE_HOME="$gc_state" KRAAL_PROC_DIR="$gc_proc" KRAAL_HC_BIN="$gc_hc" HC_TERMINAL_ID="t_self" "$GC"
ok "gc keeps live terminal file" "$([ -f "$gc_agents/t_live.json" ] && echo kept || echo pruned)" kept
ok "gc keeps closed terminal with live matching PID" "$([ -f "$gc_agents/t_closed_livepid.json" ] && echo kept || echo pruned)" kept
ok "gc prunes closed terminal with reused PID (start ticks differ)" "$([ -f "$gc_agents/t_reused.json" ] && echo kept || echo pruned)" pruned
ok "gc prunes closed terminal with dead PID" "$([ -f "$gc_agents/t_dead.json" ] && echo kept || echo pruned)" pruned
ok "gc prunes closed terminal with dead PID (pidStartTime alias)" "$([ -f "$gc_agents/t_dead_alias.json" ] && echo kept || echo pruned)" pruned
ok "gc keeps malformed json file" "$([ -f "$gc_agents/t_malformed.json" ] && echo kept || echo pruned)" kept
ok "gc keeps file missing pidStartTicks" "$([ -f "$gc_agents/t_noticks.json" ] && echo kept || echo pruned)" kept
ok "gc keeps active self terminal file" "$([ -f "$gc_agents/t_self.json" ] && echo kept || echo pruned)" kept

# Uncertain hc failure / missing hc -> prunes NOTHING
printf '{"terminal":"t_dead2","pid":5559,"pidStartTicks":500009}\n' > "$gc_agents/t_dead2.json"
cat > "$T/gc-hc-bad" <<'EOF'
#!/usr/bin/env bash
printf 'not-json\n'
EOF
chmod +x "$T/gc-hc-bad"
XDG_STATE_HOME="$gc_state" KRAAL_PROC_DIR="$gc_proc" KRAAL_HC_BIN="$T/gc-hc-bad" HC_TERMINAL_ID="t_self" "$GC"
ok "gc keeps dead file when hc returns invalid json" "$([ -f "$gc_agents/t_dead2.json" ] && echo kept || echo pruned)" kept
XDG_STATE_HOME="$gc_state" KRAAL_PROC_DIR="$gc_proc" KRAAL_HC_BIN="$T/nonexistent-hc" HC_TERMINAL_ID="t_self" "$GC"
ok "gc keeps dead file when hc is missing" "$([ -f "$gc_agents/t_dead2.json" ] && echo kept || echo pruned)" kept

[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
