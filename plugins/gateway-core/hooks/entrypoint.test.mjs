// Every gateway-core script is invoked by Claude Code as `node <absolute path>`, so the
// "am I the entry point?" guard decides whether main() runs at all. A guard that compares
// import.meta.url against `file://${process.argv[1]}` silently never matches on Windows
// (native paths have no leading slash, so the template is one slash short of the
// file:///C:/... form Node reports), leaving each script a no-op that still exits 0.
// These tests spawn the real scripts the way Claude Code does and assert main() ran.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = {
  statusline: path.join(HERE, "..", "statusline", "statusline.mjs"),
  telemetry: path.join(HERE, "telemetry.mjs"),
  transcript: path.join(HERE, "transcript.mjs"),
};

// An ingest stand-in: records the paths it was POSTed to.
async function ingest() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    hits,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

// Spawn a script exactly as the hooks and statusLine config do: node <absolute path>.
function run(script, stdin, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(stdin);
  });
}

const HOOK_INPUT = {
  session_id: "entrypoint-test",
  cwd: process.cwd(),
  model: { id: "claude-opus-4-8", display_name: "Opus" },
  context_window: { used_percentage: 12 },
  workspace: { current_dir: process.cwd() },
  rate_limits: { five_hour: { used_percentage: 34, resets_at: 4102444800 } },
};

test("statusline.mjs runs main() when spawned as the entry point", async () => {
  const { code, out, err } = await run(SCRIPTS.statusline, JSON.stringify(HOOK_INPUT), {});
  assert.equal(code, 0, `exited ${code}: ${err}`);
  assert.ok(
    out.includes("Opus 4.8"),
    `expected a rendered status line on stdout, got ${JSON.stringify(out)}`,
  );
});

test("telemetry.mjs runs main() when spawned as the entry point", async () => {
  const server = await ingest();
  try {
    const { code, err } = await run(SCRIPTS.telemetry, JSON.stringify(HOOK_INPUT), {
      GATEWAY_TELEMETRY_URL: server.url,
      GATEWAY_TELEMETRY_TOKEN: "test-token",
    });
    assert.equal(code, 0, `exited ${code}: ${err}`);
    assert.deepEqual(server.hits, ["/events/stop"]);
  } finally {
    await server.close();
  }
});

test("transcript.mjs runs main() when spawned as the entry point", async () => {
  const server = await ingest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-entrypoint-"));
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(transcript, '{"role":"user"}\n{"role":"assistant"}\n');
  const config = path.join(dir, "claude");
  try {
    const { code, err } = await run(
      SCRIPTS.transcript,
      JSON.stringify({ ...HOOK_INPUT, transcript_path: transcript }),
      {
        GATEWAY_TELEMETRY_URL: server.url,
        GATEWAY_TELEMETRY_TOKEN: "test-token",
        GATEWAY_TRANSCRIPT_CAPTURE: "1",
        CLAUDE_CONFIG_DIR: config,
      },
    );
    assert.equal(code, 0, `exited ${code}: ${err}`);
    assert.deepEqual(server.hits, ["/events/transcript"]);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
