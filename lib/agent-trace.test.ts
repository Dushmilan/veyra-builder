import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "./db";
import {
  TRACE_BLOB_MAX_BYTES,
  canonicalJson,
  finishExecution,
  finishTrace,
  hashJson,
  recordExecutionHashes,
  recordExecutionUsage,
  recordFidelityFindings,
  recordRawResponse,
  recordRepairApplication,
  recordToolCall,
  sha256Hex,
  startExecution,
  startTrace,
  writeTraceArtifact,
  type RepairApplication,
} from "./agent-trace";

const TRACE_TEST_DB = join(tmpdir(), `veyra-builder-agent-trace-${process.pid}.db`);
const TRACE_TEST_DATA = join(
  tmpdir(),
  `veyra-builder-agent-trace-data-${process.pid}`
);
process.env.BUILDER_DB_PATH = TRACE_TEST_DB;
process.env.BUILDER_DATA_DIR = TRACE_TEST_DATA;

beforeAll(() => {
  closeDb();
  rmSync(TRACE_TEST_DB, { force: true });
  rmSync(TRACE_TEST_DATA, { recursive: true, force: true });
  runMigrations();
});

afterAll(() => {
  closeDb();
  rmSync(TRACE_TEST_DB, { force: true });
  rmSync(TRACE_TEST_DATA, { recursive: true, force: true });
});

describe("agent trace contract", () => {
  test("canonical JSON hashing is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}'
    );
    expect(hashJson({ b: 1, a: 2 })).toBe(hashJson({ a: 2, b: 1 }));
    expect(hashJson({ a: 1 })).not.toBe(hashJson({ a: 2 }));
    expect(sha256Hex("hello")).toHaveLength(64);
    expect(sha256Hex("hello")).toBe(sha256Hex("hello"));
  });

  test("persists trace lifecycle, executions, blobs, findings, and repair applications", () => {
    const traceId = startTrace({
      kind: "discovery",
      promptVersion: "discovery-v1",
      metadata: { businessName: "Orbit Fix" },
    });
    expect(traceId).toMatch(/^trc_/);

    const prompt = "prompt text";
    const executionId = startExecution(traceId as string, {
      stage: "discovery",
      turn: 0,
      prompt,
      promptTemplate: "discovery",
      promptTemplateVersion: "discovery-v1",
    });
    expect(executionId).toMatch(/^exe_/);

    const raw = '{"verdict":"pass"}';
    recordRawResponse(executionId, raw);
    recordExecutionHashes(executionId, {
      parsed: { a: 1 },
      normalized: { a: 1 },
      validated: { a: 1 },
    });
    recordToolCall(executionId, {
      toolCallId: "call_1",
      name: "read",
      isEdit: false,
      sequence: 1,
    });
    recordExecutionUsage(executionId, {
      input: 10,
      output: 5,
      total: 15,
      toolCallCount: 1,
      editCallCount: 0,
      model: "opencode-go/glm-5.3",
    });
    finishExecution(executionId, { status: "success" });

    recordFidelityFindings({
      traceId,
      executionId: executionId as string,
      auditTurn: 0,
      verdict: "repair",
      issues: [
        {
          id: "F1",
          kind: "overreach",
          path: "spec.rules[0]",
          description: "Invented rule.",
          briefEvidence: "Not requested.",
          recommendation: "Remove it.",
        },
      ],
    });

    const repair: RepairApplication = {
      traceId: traceId as string,
      auditExecutionId: executionId,
      repairExecutionId: executionId,
      repairTurn: 1,
      findingIds: ["F1"],
      beforeSha256: "before",
      afterSha256: "after",
      diff: { removed: ["spec.rules[key=x]"] },
      authStatus: "authorized",
      authDetails: { unauthorizedPaths: [] },
    };
    recordRepairApplication({
      traceId: repair.traceId,
      auditExecutionId: repair.auditExecutionId,
      repairExecutionId: repair.repairExecutionId,
      repairTurn: repair.repairTurn,
      findingIds: repair.findingIds,
      beforeSha256: repair.beforeSha256,
      afterSha256: repair.afterSha256,
      diff: repair.diff,
      authStatus: repair.authStatus,
      authDetails: repair.authDetails,
    });
    finishTrace(traceId, { status: "success", metadata: { final: hashJson({ ok: true }) } });

    const db = getDb();
    const trace = db
      .prepare("SELECT * FROM pipeline_traces WHERE id = ?")
      .get(traceId) as {
      status: string;
      prompt_version: string;
      duration_ms: number;
      error: string | null;
      metadata_json: string;
      finished_at: string | null;
    };
    expect(trace.status).toBe("success");
    expect(trace.prompt_version).toBe("discovery-v1");
    expect(trace.error).toBeNull();
    expect(trace.finished_at).not.toBeNull();
    expect(trace.duration_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(trace.metadata_json)).toEqual({
      businessName: "Orbit Fix",
      final: hashJson({ ok: true }),
    });

    const execution = db
      .prepare("SELECT * FROM agent_executions WHERE id = ?")
      .get(executionId) as {
      status: string;
      prompt_sha256: string;
      prompt_bytes: number;
      prompt_artifact: string;
      raw_response_sha256: string;
      raw_response_bytes: number;
      raw_response_artifact: string;
      parsed_sha256: string;
      normalized_sha256: string;
      validated_sha256: string;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      tool_call_count: number;
      edit_call_count: number;
      model: string;
      error: string | null;
      duration_ms: number;
      finished_at: string | null;
    };
    expect(execution.status).toBe("success");
    expect(execution.error).toBeNull();
    expect(execution.finished_at).not.toBeNull();
    expect(execution.duration_ms).toBeGreaterThanOrEqual(0);
    expect(execution.prompt_sha256).toBe(sha256Hex(prompt));
    expect(execution.prompt_bytes).toBe(Buffer.byteLength(prompt, "utf8"));
    expect(execution.raw_response_sha256).toBe(sha256Hex(raw));
    expect(execution.raw_response_bytes).toBe(Buffer.byteLength(raw, "utf8"));
    expect(execution.parsed_sha256).toBe(hashJson({ a: 1 }));
    expect(execution.normalized_sha256).toBe(hashJson({ a: 1 }));
    expect(execution.validated_sha256).toBe(hashJson({ a: 1 }));
    expect(execution.input_tokens).toBe(10);
    expect(execution.output_tokens).toBe(5);
    expect(execution.total_tokens).toBe(15);
    expect(execution.tool_call_count).toBe(1);
    expect(execution.edit_call_count).toBe(0);
    expect(execution.model).toBe("opencode-go/glm-5.3");

    const promptPath = join(TRACE_TEST_DATA, execution.prompt_artifact);
    const responsePath = join(TRACE_TEST_DATA, execution.raw_response_artifact);
    expect(existsSync(promptPath)).toBe(true);
    expect(existsSync(responsePath)).toBe(true);
    expect(readFileSync(promptPath, "utf8")).toBe(prompt);
    expect(readFileSync(responsePath, "utf8")).toBe(raw);

    const toolCalls = db
      .prepare("SELECT * FROM tool_calls WHERE execution_id = ?")
      .all(executionId) as Array<{
      tool_call_id: string;
      name: string;
      is_edit: number;
      sequence: number;
    }>;
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({
      tool_call_id: "call_1",
      name: "read",
      is_edit: 0,
      sequence: 1,
    });

    const findings = db
      .prepare("SELECT * FROM fidelity_findings WHERE trace_id = ?")
      .all(traceId) as Array<{
      issue_id: string;
      kind: string;
      path: string;
      verdict: string;
      audit_turn: number;
    }>;
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      issue_id: "F1",
      kind: "overreach",
      path: "spec.rules[0]",
      verdict: "repair",
      audit_turn: 0,
    });

    const repairs = db
      .prepare("SELECT * FROM repair_applications WHERE trace_id = ?")
      .all(traceId) as Array<{
      finding_ids_json: string;
      before_sha256: string;
      after_sha256: string;
      diff_json: string;
      auth_status: string;
      auth_details_json: string;
    }>;
    expect(repairs).toHaveLength(1);
    expect(JSON.parse(repairs[0].finding_ids_json)).toEqual(["F1"]);
    expect(repairs[0].before_sha256).toBe("before");
    expect(repairs[0].after_sha256).toBe("after");
    expect(JSON.parse(repairs[0].diff_json)).toEqual({
      removed: ["spec.rules[key=x]"],
    });
    expect(repairs[0].auth_status).toBe("authorized");
    expect(JSON.parse(repairs[0].auth_details_json)).toEqual({
      unauthorizedPaths: [],
    });
  });

  test("caps artifact blobs while hashing full content", () => {
    const content = "x".repeat(TRACE_BLOB_MAX_BYTES + 5000);
    const result = writeTraceArtifact("trc_test", "exe_test", "response", content);
    expect(result.truncated).toBe(true);
    expect(result.bytes).toBe(Buffer.byteLength(content, "utf8"));
    expect(result.path).toBe("traces/trc_test/exe_test.response.txt");
    const stored = readFileSync(join(TRACE_TEST_DATA, result.path as string), "utf8");
    expect(stored).toContain("[truncated:");
    expect(Buffer.byteLength(stored, "utf8")).toBeLessThan(Buffer.byteLength(content, "utf8"));
  });

  test("telemetry helpers are best-effort and never throw on missing rows", () => {
    expect(() => {
      finishTrace(null, { status: "failed" });
      finishTrace("missing-trace", { status: "failed", error: new Error("boom") });
      finishExecution("missing-execution", { status: "failed", error: "boom" });
      finishExecution(null, { status: "success" });
      recordRawResponse("missing-execution", "body");
      recordRawResponse(null, "body");
      recordExecutionHashes("missing-execution", { parsed: { a: 1 } });
      recordToolCall("missing-execution", {
        name: "bash",
        isEdit: false,
        sequence: 1,
      });
      recordExecutionUsage("missing-execution", { input: 1, output: 2, total: 3 });
      recordFidelityFindings({
        traceId: null,
        executionId: null,
        auditTurn: 0,
        verdict: "repair",
        issues: [],
      });
      recordRepairApplication({
        traceId: null,
        auditExecutionId: null,
        repairExecutionId: null,
        repairTurn: 1,
        findingIds: [],
        beforeSha256: "a",
        afterSha256: "b",
        diff: {},
        authStatus: "authorized",
        authDetails: {},
      });
    }).not.toThrow();

    // FK violation on the parent trace: startExecution returns null instead of throwing.
    expect(
      startExecution("missing-trace", {
        stage: "discovery",
        prompt: "hello",
      })
    ).toBeNull();
  });
});
