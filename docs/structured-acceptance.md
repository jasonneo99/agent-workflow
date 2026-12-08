# Protected acceptance checks

Operator-supplied acceptance requirements may include `protectedCheckPaths`, an
explicit list of project-relative regular files. The CLI captures their bytes
and modes before enrollment and stores a separate `protectedChecks` binding in
the runtime-owned contract. Include the checks, test runner configuration and
other files that determine the intended verification; omitted files are not
covered. Symlinks, traversal, duplicate paths and oversized scopes are rejected.

The runtime preserves this binding independently of mutable candidate source.
Provider proposals cannot change it. Governed file writes block the selected
paths, command receipts record checks before and after execution, and acceptance
rejects missing or mismatched observations. Independent review also verifies the
current check files and requires the original binding through repaired revisions.
Replays preserve it rather than accepting a new baseline for changed checks.

Changing protected checks requires a separately reviewed new task and enrollment;
candidate approval and source revalidation do not authorize that change. Existing
contracts without this field remain readable but supply no protected-check proof.
This binding detects persistent check drift. It does not replace process/file
isolation or independently prove that a command cannot temporarily alter and
restore files, influence an interpreter, or bypass the selected checks.
