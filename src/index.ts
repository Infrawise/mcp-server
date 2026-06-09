#!/usr/bin/env node

import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getAccessToken, getTokenCacheDiagnostics, runAuth } from "./auth.js";
import { getTenantReadinessReport, InfrawiseClientError } from "./client.js";
import { getGeneralRecommendations } from "./tools/general-recommendations.js";
import { getIdleResources } from "./tools/idle-resources.js";
import { getSavingsSummary } from "./tools/summary.js";
import { getSkuOptimizations } from "./tools/sku-optimizations.js";

type CliMode = "auth" | "setup" | "doctor" | "server";

interface CliOptions {
  mode: CliMode;
  tenantId?: string;
}

function toToolSuccess(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function toToolError(error: unknown) {
  if (error instanceof InfrawiseClientError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              code: error.code,
              message: error.message,
              status: error.status,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            code: "UPSTREAM_ERROR",
            message: error instanceof Error ? error.message : String(error),
          },
          null,
          2,
        ),
      },
    ],
  };
}

function parseCliOptions(argv: string[]): CliOptions {
  const firstArg = argv[2];
  const mode: CliMode = firstArg === "auth" || firstArg === "setup" || firstArg === "doctor" ? firstArg : "server";
  const optionStart = mode === "server" ? 2 : 3;

  let tenantId: string | undefined;

  for (let i = optionStart; i < argv.length; i += 1) {
    if (argv[i] === "--tenant") {
      i += 1;
      if (i >= argv.length) {
        throw new Error("--tenant requires a value: --tenant <tenantId>");
      }
      tenantId = argv[i];
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }

  return { mode, tenantId };
}

function getClaudeCommand(): string {
  return process.platform === "win32" ? "claude.cmd" : "claude";
}

async function runCommand(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        reject(
          new Error(
            "Claude Code CLI is not installed or not on PATH. Install Claude Code, then retry setup.",
          ),
        );
        return;
      }
      reject(error);
    });

    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function isInfrawiseRegistered(listOutput: string): boolean {
  return /\binfrawise\b/i.test(listOutput);
}

async function listMcpRegistrations(): Promise<string> {
  const result = await runCommand(getClaudeCommand(), ["mcp", "list"]);
  if (result.code !== 0) {
    throw new Error(`Failed to list MCP servers: ${result.stderr || result.stdout || "unknown error"}`);
  }
  return result.stdout;
}

async function addMcpRegistration(): Promise<void> {
  const args = ["mcp", "add", "infrawise", "--", "npx", "@infrawise/mcp-server"];
  const result = await runCommand(getClaudeCommand(), args);
  if (result.code !== 0) {
    throw new Error(`Failed to add MCP server: ${result.stderr || result.stdout || "unknown error"}`);
  }
}

async function runAuthMode(options: CliOptions): Promise<void> {
  await runAuth({ tenantId: options.tenantId });
}

async function runSetupMode(options: CliOptions): Promise<void> {
  await runAuth({ tenantId: options.tenantId });

  const before = await listMcpRegistrations();
  if (!isInfrawiseRegistered(before)) {
    await addMcpRegistration();
  }

  const after = await listMcpRegistrations();
  if (!isInfrawiseRegistered(after)) {
    throw new Error(
      "Setup could not verify the Infrawise MCP registration. Run: claude mcp add infrawise -- npx @infrawise/mcp-server",
    );
  }

  console.error("[Infrawise MCP] READY: Authenticated and registered with Claude Code. Restart Claude Code to load the server.");
}

function printCheck(ok: boolean, label: string, detail: string): void {
  const status = ok ? "PASS" : "FAIL";
  console.error(`[Infrawise MCP Doctor] ${status} - ${label}: ${detail}`);
}

function addFix(fixes: string[], fix: string): void {
  if (!fixes.includes(fix)) {
    fixes.push(fix);
  }
}

async function runDoctorMode(_options: CliOptions): Promise<void> {
  const cache = await getTokenCacheDiagnostics();
  const fixes: string[] = [];
  const authCommand = "npx @infrawise/mcp-server@latest auth";

  printCheck(cache.cacheExists, "Token cache", cache.cacheExists ? `Found at ${cache.credentialPath}` : `Missing at ${cache.credentialPath}`);
  if (!cache.cacheExists) {
    addFix(fixes, `Authenticate: ${authCommand}`);
  }

  const authorityMatchesCache = !cache.cacheAuthority || cache.cacheAuthority === cache.resolvedAuthority;
  printCheck(
    authorityMatchesCache,
    "Authority",
    `Resolved=${cache.resolvedAuthority}${cache.cacheAuthority ? `, cached=${cache.cacheAuthority}` : ""}`,
  );
  if (!authorityMatchesCache) {
    addFix(fixes, `Re-authenticate to refresh authority metadata: ${authCommand}`);
  }

  let token: string | undefined;
  try {
    token = await getAccessToken();
    printCheck(true, "Silent token acquisition", "Access token acquired successfully.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    printCheck(false, "Silent token acquisition", message);
    addFix(fixes, `Re-authenticate: ${authCommand}`);
  }

  if (!token) {
    console.error("[Infrawise MCP Doctor] Not ready.");
    if (fixes.length > 0) {
      console.error("[Infrawise MCP Doctor] Fix steps:");
      fixes.forEach((fix, index) => {
        console.error(`${index + 1}. ${fix}`);
      });
    }
    process.exitCode = 1;
    return;
  }

  const readiness = await getTenantReadinessReport(token);

  printCheck(readiness.tenantValidation.ok, "Tenant validation (/auth/validate-tenant)", readiness.tenantValidation.message);
  if (!readiness.tenantValidation.ok) {
    if (readiness.tenantValidation.code === "NOT_AUTHENTICATED") {
      addFix(fixes, `Re-authenticate: ${authCommand}`);
    } else {
      addFix(fixes, "Get early access and complete onboarding: https://infrawiseai.com");
    }
  }

  const onboardingDetail = readiness.onboardingStatus.states?.length
    ? `${readiness.onboardingStatus.message} States=${readiness.onboardingStatus.states.join(",")}`
    : readiness.onboardingStatus.message;
  printCheck(readiness.onboardingStatus.ok, "Onboarding status (/onboarding/status)", onboardingDetail);
  if (!readiness.onboardingStatus.ok) {
    if (readiness.onboardingStatus.code === "PENDING_DELEGATION") {
      addFix(fixes, "Finish Lighthouse delegation in onboarding: https://infrawiseai.com");
    } else if (readiness.onboardingStatus.code === "NOT_AUTHENTICATED") {
      addFix(fixes, `Re-authenticate: ${authCommand}`);
    } else {
      addFix(fixes, "Ensure at least one ACTIVE Infrawise onboarding record: https://infrawiseai.com");
    }
  }

  const ready = fixes.length === 0;
  if (ready) {
    console.error("[Infrawise MCP Doctor] READY: All checks passed.");
    return;
  }

  console.error("[Infrawise MCP Doctor] Not ready.");
  console.error("[Infrawise MCP Doctor] Fix steps:");
  fixes.forEach((fix, index) => {
    console.error(`${index + 1}. ${fix}`);
  });
  process.exitCode = 1;
}

async function runServerMode(): Promise<void> {
  const server = new McpServer({
    name: "@infrawise/mcp-server",
    version: "0.4.0",
  });

  const filterSchema = {
    subscription_filter: z
      .string()
      .uuid()
      .optional()
      .describe("Optional subscription ID to filter results. When omitted, returns merged results across all accessible subscriptions."),
  };

  server.tool(
    "get_idle_resources",
    "Retrieve idle and zombie Azure resources that can be deleted or deallocated for cost savings.",
    filterSchema,
    async ({ subscription_filter }) => {
      try {
        const result = await getIdleResources(subscription_filter);
        return toToolSuccess(result);
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "get_sku_optimizations",
    "Retrieve rightsizing recommendations for overprovisioned resources.",
    filterSchema,
    async ({ subscription_filter }) => {
      try {
        const result = await getSkuOptimizations(subscription_filter);
        return toToolSuccess(result);
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "get_general_recommendations",
    "Retrieve strategic purchasing and licensing optimization recommendations.",
    filterSchema,
    async ({ subscription_filter }) => {
      try {
        const result = await getGeneralRecommendations(subscription_filter);
        return toToolSuccess(result);
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "get_savings_summary",
    "Aggregate savings totals across idle resources, SKU rightsizing, and general recommendations.",
    filterSchema,
    async ({ subscription_filter }) => {
      try {
        const result = await getSavingsSummary(subscription_filter);
        return toToolSuccess(result);
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function main(): Promise<void> {
  try {
    const options = parseCliOptions(process.argv);
    if (options.mode === "auth") {
      await runAuthMode(options);
      return;
    }
    if (options.mode === "setup") {
      await runSetupMode(options);
      return;
    }
    if (options.mode === "doctor") {
      await runDoctorMode(options);
      return;
    }
    await runServerMode();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[Infrawise MCP] ${message}`);
    process.exitCode = 1;
  }
}

await main();
