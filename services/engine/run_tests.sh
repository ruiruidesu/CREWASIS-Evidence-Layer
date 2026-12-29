#!/usr/bin/env bash
# Runs the suite in parallel parts. The repo-pollution guard compares the data
# folders before and after a run, so each part gets its own copy of the code.
set -u
here="$(cd "$(dirname "$0")" && pwd)"; py="${PYTHON:-python}"; n="${PARTS:-6}"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; pids=()
for ((i=0; i<n; i++)); do
  mkdir "$work/$i"; (cd "$here" && tar --exclude=.venv --exclude=.dev --exclude=__pycache__ -cf - .) | tar -xf - -C "$work/$i"
  files=(); k=0
  for f in "$here"/tests/test_*.py; do ((k % n == i)) && files+=("tests/$(basename "$f")"); k=$((k+1)); done
  (cd "$work/$i" && "$py" -m scripts.load_real_data_to_db >/dev/null && "$py" -m pytest -q --basetemp=.tmp "${files[@]}") >"$work/$i.log" 2>&1 & pids+=($!)
done
code=0
for i in "${!pids[@]}"; do wait "${pids[$i]}" || code=1; grep -E "^(FAILED|ERROR|E  )|passed|failed|error|POLLUTION|created:|modified:" "$work/$i.log" | cut -c1-240 | head -40 || cat "$work/$i.log"; done
exit $code
