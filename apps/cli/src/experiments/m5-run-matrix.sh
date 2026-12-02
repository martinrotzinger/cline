#!/usr/bin/env bash
# M5 fork-vs-preparation benchmark matrix runner.
#
# Runs the full grid sequentially: tests 1-5 x variants B|F x reps.
# Resumable: a run whose output dir already exists (completed EXIT:0 marker)
# is skipped, so an interrupted matrix continues where it stopped.
#
# Usage: bash apps/cli/src/experiments/m5-run-matrix.sh [reps] [tests]
set -u
# This script lives at apps/cli/src/experiments/ → two levels up = apps/cli.
CLI_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REPS="${1:-2}"
TESTS="${2:-1 2 3 4 5}"
OUT=/tmp/m5-bench
SUMMARY="$OUT/matrix-summary.txt"
mkdir -p "$OUT"
: > "$SUMMARY"

for test in $TESTS; do
  for variant in B F; do
    for rep in $(seq 1 "$REPS"); do
      # Resume check: any existing run dir for this cell counts as done.
      if ls -d "$OUT"/test"$test"-"$variant"-"$rep"-* >/dev/null 2>&1; then
        echo "skip test$test-$variant-$rep (dir exists)" | tee -a "$SUMMARY"
        continue
      fi
      echo "=== run test$test variant $variant rep $rep $(date -Is)" | tee -a "$SUMMARY"
      (
        cd "$CLI_DIR" || exit 1
        timeout 560 bun src/experiments/m5-fork-benchmark.ts \
          --test "$test" --variant "$variant" --rep "$rep" --out "$OUT" \
          > "$OUT/.last-run.log" 2>&1
      )
      code=$?
      echo "exit=$code test$test-$variant-$rep" | tee -a "$SUMMARY"
      if [ "$code" -ne 0 ]; then
        echo "--- last log tail ---" | tee -a "$SUMMARY"
        tail -25 "$OUT/.last-run.log" | tee -a "$SUMMARY"
      fi
      sleep 3
    done
  done
done
echo "MATRIX DONE $(date -Is)" | tee -a "$SUMMARY"
