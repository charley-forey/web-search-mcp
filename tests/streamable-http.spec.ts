import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, ChildProcessWithoutNullStreams } from "node:child_process";
import net from "node:net";
import { randomUUID } from "node:crypto";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not allocate free port"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForServerReady(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = 20_000,
): Promise<void> {
  const start = Date.now();
  let output = "";
  await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf-8");
      if (output.includes("streamable_mcp_listening")) {
        cleanup();
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        cleanup();
        reject(new Error(`Server start timeout\n${output}`));
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`Server exited early with code ${code}\n${output}`));
    };
    const cleanup = () => {
      child.stderr.off("data", onData);
      child.off("exit", onExit);
    };
    child.stderr.on("data", onData);
    child.on("exit", onExit);
  });
}

describe("streamable MCP HTTP server", () => {
  let child: ChildProcessWithoutNullStreams;
  let baseUrl: string;
  const mcpPath = "/mcp/search";

  async function callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ status: number; text: string; json: any }> {
    const res = await fetch(`${baseUrl}${mcpPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer test-token",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: randomUUID(),
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const text = await res.text();
    return {
      status: res.status,
      text,
      json: text ? JSON.parse(text) : undefined,
    };
  }

  beforeAll(async () => {
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "--port", String(port)], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        SEARCH_PROVIDER: "duckduckgo",
        MCP_AUTH_TOKEN: "test-token",
        MCP_BASE_PATH: mcpPath,
        SEARCH_AND_EXTRACT_TIMEOUT_MS: "10",
      },
      stdio: "pipe",
    });
    await waitForServerReady(child);
  }, 30_000);

  afterAll(async () => {
    if (child && !child.killed) {
      child.kill("SIGTERM");
    }
  });

  it("returns health JSON", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("returns 404 for unknown route", async () => {
    const res = await fetch(`${baseUrl}/nonsense`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });

  it("rejects unauthenticated mcp requests when token is enabled", async () => {
    const res = await fetch(`${baseUrl}${mcpPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("unauthorized");
  });

  it("handles one-shot tools/call requests", async () => {
    const response = await callTool("current_time");
    expect(response.status).toBe(200);
    expect(response.text.length).toBeGreaterThan(0);
    expect(response.json?.result?.structuredContent?.iso).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
    );
  });

  it("handles sequential tools/call requests", async () => {
    const first = await callTool("current_time");
    const second = await callTool("current_time");
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.text.length).toBeGreaterThan(0);
    expect(second.text.length).toBeGreaterThan(0);
    expect(first.json?.result?.structuredContent?.iso).toBeTruthy();
    expect(second.json?.result?.structuredContent?.iso).toBeTruthy();
  });

  it("handles concurrent tools/call requests", async () => {
    const results = await Promise.all([
      callTool("current_time"),
      callTool("current_time"),
      callTool("current_time"),
    ]);
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(result.text.length).toBeGreaterThan(0);
      expect(result.json?.result?.structuredContent?.iso).toBeTruthy();
    }
  });

  it("returns timeout placeholders for slow search_and_extract runs", async () => {
    const startedAt = Date.now();
    const response = await callTool("search_and_extract", {
      query: "Build Flows",
      max_results: 3,
      max_chars_per_result: 3000,
    });
    const durationMs = Date.now() - startedAt;
    expect(response.status).toBe(200);
    expect(durationMs).toBeLessThan(5000);
    const results = (response.json?.result?.structuredContent?.results ?? []) as Array<{
      error?: string;
      warnings?: string[];
    }>;
    expect(results.length).toBeGreaterThan(0);
    const hasTimeoutEntry = results.some(
      (result) =>
        result.error?.includes("timed out after") ||
        result.warnings?.some((warning) => warning.includes("timed out after")),
    );
    expect(hasTimeoutEntry).toBe(true);
  });
});
