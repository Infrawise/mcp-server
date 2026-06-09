import { PublicClientApplication, CryptoProvider, type AccountInfo, type AuthenticationResult, type SilentFlowRequest } from "@azure/msal-node";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const DEFAULT_AUTHORITY = "https://login.microsoftonline.com/common";
const INTERACTIVE_AUTH_TIMEOUT_MS = 180_000;
// Public client app the CLI signs in AS.
const DEFAULT_CLIENT_ID = "9d7c8230-3c1d-4a81-80cb-98f5cb40d2e7";
// Resource API the token is FOR — the backend validates this as the audience.
const DEFAULT_API_CLIENT_ID = "06dc6d06-11f1-4543-bb2c-9c91b263df56";
const DEFAULT_SCOPE = `api://${DEFAULT_API_CLIENT_ID}/delegated_access`;
const CREDENTIALS_DIR = ".infrawise";
const CREDENTIALS_FILE = "mcp-credentials.json";

interface TokenCachePayload {
  authority: string;
  clientId: string;
  scope: string;
  homeAccountId?: string;
  cache: string;
  updatedAt: string;
}

export class NotAuthenticatedError extends Error {
  constructor(message = "Not authenticated with Azure AD. Run: npx @infrawise/mcp-server@latest auth") {
    super(message);
    this.name = "NotAuthenticatedError";
  }
}

class AuthTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthTimeoutError";
  }
}

export interface AuthSettings {
  authority: string;
  clientId: string;
  scope: string;
  tenantId?: string;
}

export interface AuthCommandOptions {
  tenantId?: string;
}

export interface TokenCacheDiagnostics {
  credentialPath: string;
  cacheExists: boolean;
  cacheUpdatedAt?: string;
  cacheAuthority?: string;
  resolvedAuthority: string;
  resolvedTenantId?: string;
  clientId: string;
  scope: string;
}

function normalizeTenantId(raw?: string): string | undefined {
  const tenantId = raw?.trim();
  return tenantId ? tenantId : undefined;
}

function buildTenantAuthority(tenantId: string): string {
  return `https://login.microsoftonline.com/${tenantId}`;
}

function getConfiguredAuthority(): string | undefined {
  const value = process.env.INFRAWISE_AZURE_AUTHORITY?.trim();
  return value ? value : undefined;
}

function resolveTenantOverride(options?: AuthCommandOptions): string | undefined {
  return normalizeTenantId(options?.tenantId) ?? normalizeTenantId(process.env.INFRAWISE_AZURE_TENANT_ID);
}

function getAuthSettings(payload?: TokenCachePayload | null, options?: AuthCommandOptions, authorityOverride?: string): AuthSettings {
  // Client ID is a package constant, not restored from the cache — older caches were
  // minted against the API app and must migrate to the dedicated public client.
  const clientId = process.env.INFRAWISE_AZURE_CLIENT_ID ?? DEFAULT_CLIENT_ID;
  const scope = process.env.INFRAWISE_AZURE_API_SCOPE ?? payload?.scope ?? DEFAULT_SCOPE;
  const tenantId = resolveTenantOverride(options);

  const authority =
    authorityOverride ??
    (tenantId ? buildTenantAuthority(tenantId) : undefined) ??
    getConfiguredAuthority() ??
    payload?.authority ??
    DEFAULT_AUTHORITY;

  return {
    authority,
    clientId,
    scope,
    tenantId,
  };
}

function getCredentialFilePath(): string {
  return path.join(os.homedir(), CREDENTIALS_DIR, CREDENTIALS_FILE);
}

async function readCachePayload(): Promise<TokenCachePayload | null> {
  const credentialPath = getCredentialFilePath();

  try {
    const raw = await fs.readFile(credentialPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<TokenCachePayload>;

    if (typeof parsed.cache !== "string" || typeof parsed.clientId !== "string" || typeof parsed.scope !== "string") {
      return null;
    }

    return {
      authority: parsed.authority ?? DEFAULT_AUTHORITY,
      clientId: parsed.clientId,
      scope: parsed.scope,
      homeAccountId: parsed.homeAccountId,
      cache: parsed.cache,
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

async function writeCachePayload(payload: TokenCachePayload): Promise<void> {
  const credentialPath = getCredentialFilePath();
  const credentialDir = path.dirname(credentialPath);
  await fs.mkdir(credentialDir, { recursive: true });
  await fs.writeFile(credentialPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });

  try {
    await fs.chmod(credentialPath, 0o600);
  } catch {
    // Best-effort on Windows.
  }
}

async function createClientFromSettings(
  settings: AuthSettings,
  existingPayload?: TokenCachePayload | null,
): Promise<{ client: PublicClientApplication; payload: TokenCachePayload | null }> {
  const payload = existingPayload ?? (await readCachePayload());
  const client = new PublicClientApplication({
    auth: {
      clientId: settings.clientId,
      authority: settings.authority,
    },
  });

  if (payload?.cache) {
    await client.getTokenCache().deserialize(payload.cache);
  }

  return { client, payload };
}

async function getPreferredAccount(client: PublicClientApplication, homeAccountId?: string): Promise<AccountInfo | null> {
  if (homeAccountId) {
    const exact = await client.getTokenCache().getAccountByHomeId(homeAccountId);
    if (exact) {
      return exact;
    }
  }

  const allAccounts = await client.getTokenCache().getAllAccounts();
  return allAccounts[0] ?? null;
}

async function persistClientCache(client: PublicClientApplication, settings: AuthSettings, account?: AccountInfo): Promise<void> {
  const serialized = await client.getTokenCache().serialize();
  await writeCachePayload({
    authority: settings.authority,
    clientId: settings.clientId,
    scope: settings.scope,
    homeAccountId: account?.homeAccountId,
    cache: serialized,
    updatedAt: new Date().toISOString(),
  });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}


function readTenantIdFromResult(result: AuthenticationResult): string | undefined {
  const claims = result.idTokenClaims as Record<string, unknown> | undefined;
  return typeof claims?.tid === "string" ? claims.tid : undefined;
}

function assertTenantCompatibility(result: AuthenticationResult, settings: AuthSettings): void {
  const signedInTenantId = readTenantIdFromResult(result);

  if (settings.tenantId && signedInTenantId && settings.tenantId.toLowerCase() !== signedInTenantId.toLowerCase()) {
    throw new Error(
      `Account/tenant mismatch detected. Configured tenant ${settings.tenantId} does not match signed-in tenant ${signedInTenantId}. Update INFRAWISE_AZURE_TENANT_ID or clear it to use the default authority.`,
    );
  }
}

async function openSystemBrowser(url: string): Promise<void> {
  const platform = process.platform;
  // On Windows, cmd /c start is the reliable browser launcher from Node spawn, but &
  // in the URL is treated as a command separator. Escape each & as ^& (cmd's escape
  // sequence for a literal ampersand) so the full URL reaches the browser intact.
  const [cmd, args] =
    platform === "win32" ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]]
    : platform === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", reject);
    child.unref();
    resolve();
  });
}

async function acquireTokenInteractiveWithTimeout(
  client: PublicClientApplication,
  settings: AuthSettings,
): Promise<AuthenticationResult> {
  const cryptoProvider = new CryptoProvider();
  const { verifier, challenge } = await cryptoProvider.generatePkceCodes();
  const scopes = [settings.scope, "openid", "profile"];

  // Start loopback listener on a random port.
  const server = createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        resolve(addr.port);
      } else {
        server.close();
        reject(new Error("Could not start loopback server. Ensure port 0 is bindable on localhost."));
      }
    });
    server.on("error", (err: NodeJS.ErrnoException) => {
      reject(new Error(`Could not start local sign-in listener (${err.code ?? err.message}). Ensure port 0 is bindable on localhost.`));
    });
  });

  const redirectUri = `http://localhost:${port}`;

  const authCodeUrl = await client.getAuthCodeUrl({
    scopes,
    redirectUri,
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
  });

  console.error(`[Infrawise MCP] Opening browser for sign-in...`);
  openSystemBrowser(authCodeUrl).catch(() => {
    console.error(`[Infrawise MCP] Could not open browser. Sign in manually at: ${authCodeUrl}`);
  });

  // Wait for the authorization code on the loopback listener.
  const code = await new Promise<string>((resolve, reject) => {
    let settled = false;

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      server.close();
      reject(new AuthTimeoutError(
        "Authentication did not complete within 180 seconds. Complete sign-in in the browser.",
      ));
    }, INTERACTIVE_AUTH_TIMEOUT_MS);

    server.on("request", (req, res) => {
      if (settled) { res.writeHead(200); res.end(); return; }

      const url = new URL(req.url ?? "/", `http://localhost:${port}`);
      const error = url.searchParams.get("error");
      const errorDesc = url.searchParams.get("error_description");
      const authCode = url.searchParams.get("code");

      if (error) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><body><h2>Infrawise sign-in failed.</h2>" +
          "<p>Close this tab and re-run <code>npx @infrawise/mcp-server@latest auth</code>.</p></body></html>",
        );
        settled = true;
        clearTimeout(timeout);
        server.close();
        reject(new Error(`${error}: ${errorDesc ?? "unknown error"}`));
        return;
      }

      if (authCode) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><body><h2>Infrawise sign-in complete.</h2>" +
          "<p>You can close this tab and return to your terminal.</p></body></html>",
        );
        settled = true;
        clearTimeout(timeout);
        server.close();
        resolve(authCode);
        return;
      }

      res.writeHead(400);
      res.end();
    });
  });

  const result = await client.acquireTokenByCode({ scopes, redirectUri, code, codeVerifier: verifier });
  if (!result) {
    throw new Error("Token exchange did not return a result.");
  }
  return result;
}


export async function runAuth(options?: AuthCommandOptions): Promise<void> {
  const payload = await readCachePayload();
  const settings = getAuthSettings(payload, options);
  const { client } = await createClientFromSettings(settings, payload);

  let result: AuthenticationResult;
  try {
    result = await acquireTokenInteractiveWithTimeout(client, settings);
  } catch (error) {
    const msg = toErrorMessage(error);
    if (msg.includes("EADDRINUSE") || msg.includes("listen")) {
      throw new Error("Could not start local sign-in listener. Check that port 0 is bindable on localhost.");
    }
    throw error;
  }

  if (!result.account) {
    throw new Error("Interactive authentication did not return an account.");
  }

  assertTenantCompatibility(result, settings);
  await persistClientCache(client, settings, result.account);
  console.error(`[Infrawise MCP] Authentication complete. Token cache saved to ${getCredentialFilePath()}`);
}


export async function getTokenCacheDiagnostics(options?: AuthCommandOptions): Promise<TokenCacheDiagnostics> {
  const payload = await readCachePayload();
  const settings = getAuthSettings(payload, options);
  const credentialPath = getCredentialFilePath();

  let cacheExists = false;
  try {
    await fs.access(credentialPath);
    cacheExists = true;
  } catch {
    cacheExists = false;
  }

  return {
    credentialPath,
    cacheExists,
    cacheUpdatedAt: payload?.updatedAt,
    cacheAuthority: payload?.authority,
    resolvedAuthority: settings.authority,
    resolvedTenantId: settings.tenantId,
    clientId: settings.clientId,
    scope: settings.scope,
  };
}

export async function getAccessToken(options?: AuthCommandOptions): Promise<string> {
  const payload = await readCachePayload();
  const settings = getAuthSettings(payload, options);
  const { client } = await createClientFromSettings(settings, payload);
  const account = await getPreferredAccount(client, payload?.homeAccountId);

  if (!account) {
    throw new NotAuthenticatedError();
  }

  const request: SilentFlowRequest = {
    account,
    scopes: [settings.scope],
  };

  try {
    const result = await client.acquireTokenSilent(request);
    if (!result?.accessToken) {
      throw new NotAuthenticatedError();
    }
    await persistClientCache(client, settings, result.account ?? account);
    return result.accessToken;
  } catch {
    throw new NotAuthenticatedError();
  }
}
