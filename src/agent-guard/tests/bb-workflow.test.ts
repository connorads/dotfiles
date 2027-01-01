import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { decide } from "../src/policy.ts";
import { fixtureOptions } from "./helpers.ts";

describe("bb_workflow_file", () => {
  const cwd = "/home/fixture/app-one";

  const denied = [
    "bb workflows validate --file $BB_THREAD_STORAGE/review/wf.js",
    'bb workflows validate --file "$BB_THREAD_STORAGE/check.workflow.js"',
    "bb workflows validate --file=${BB_THREAD_STORAGE}/review.js",
    "bb workflows validate --file /tmp/sample-workflow.js",
    "bb workflows validate --file /private/tmp/audit.js",
    "bb workflows validate --file /var/tmp/audit.js",
    "bb workflows validate --file $TMPDIR/sample-audit.js",
    'bb workflows validate --file="${TMPDIR}/audit.js"',
    "bb workflows validate --file /home/fixture/.bb/thread-storage/thr_1/wf.js",
    "bb workflows validate --file ~/.bb/thread-storage/thr_1/wf.js",
    "bb workflows run --file /home/fixture/app-two/workflows/run.js",
    "bb workflows validate --file ../app-two/wf.js",
    "bb workflow validate --file /tmp/wf.js",
    "bb --server http://127.0.0.1:38886 workflows validate --file /tmp/wf.js",
    '"$BB_CLI" workflows validate --file /tmp/wf.js',
    "BB_WORKFLOW_FILE_OK=0 bb workflows validate --file /tmp/wf.js",
  ];

  for (const command of denied) {
    test(`denies external --file: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions("eval", { cwd }));
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "bb_workflow_file", command);
      assert.equal(d.bypass, "BB_WORKFLOW_FILE_OK", command);
      assert.match(d.reason, /--script|inline/i);
    });
  }

  test("denies thread-storage path even when cwd is home directory", () => {
    const cmd = "bb workflows validate --file /home/fixture/.bb/thread-storage/thr_1/wf.js";
    const d = decide({ kind: "shell", command: cmd }, fixtureOptions("eval", { cwd: "/home/fixture" }));
    assert.equal(d.kind, "deny");
    assert.equal(d.policy, "bb_workflow_file");
  });

  const allowed = [
    "bb workflows validate --file workflows/review.js",
    "bb workflows validate --file ./scripts/wf.js",
    "bb workflows validate --file=workflows/nested/review.js",
    "bb workflows validate --file /home/fixture/app-one/workflows/review.js",
    "bb workflows run --file /home/fixture/app-one/wf.js",
    "bb workflows validate --script 'export default () => {}'",
    "bb workflows run --script 'return 1'",
    "bb workflows validate --help",
    "bb workflows --help",
    "BB_WORKFLOW_FILE_OK=1 bb workflows validate --file /tmp/wf.js",
    'BB_WORKFLOW_FILE_OK=true bb workflows validate --file "$BB_THREAD_STORAGE/wf.js"',
    'echo "bb workflows validate --file /tmp/wf.js"',
    'git commit -m "block bb workflows validate --file /tmp/x"',
  ];

  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions("eval", { cwd }));
      assert.equal(d.kind, "pass", command);
    });
  }
});
