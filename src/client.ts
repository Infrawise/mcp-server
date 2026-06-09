import { NotAuthenticatedError, getAccessToken } from "./auth.js";

const DEFAULT_API_BASE = "https://api.infrawiseai.com/api";
const REQUEST_TIMEOUT_MS = 120_000;

type OnboardingState = "ACTIVE" | "PENDING_DELEGATION" | "EXPIRED" | "SUSPENDED" | "UNKNOWN";

interface OnboardingStatusRecord {
  status?: string;
}

export interface TenantReadinessEndpointResult {
  ok: boolean;
  status?: number;
  code?: InfrawiseErrorCode;
  message: string;
}

export interface TenantReadinessReport {
  tenantValidation: TenantReadinessEndpointResult;
  onboardingStatus: TenantReadinessEndpointResult & { states?: OnboardingState[] };
}

export type InfrawiseErrorCode =
  | "NOT_AUTHENTICATED"
  | "NOT_ONBOARDED"
  | "PENDING_DELEGATION"
  | "UPSTREAM_ERROR";

export interface InfrawiseRequestOptions {
  accessToken?: string;
  skipTenantCheck?: boolean;
}

export class InfrawiseClientError extends Error {
  code: InfrawiseErrorCode;
  status?: number;

  constructor(code: InfrawiseErrorCode, message: string, status?: number) {
    super(message);
    this.name = "InfrawiseClientError";
    this.code = code;
    this.status = status;
  }
}

function getApiBase(): string {
  const value = process.env.INFRAWISE_API_BASE ?? DEFAULT_API_BASE;
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function getEndpoint(path: string): string {
  const base = getApiBase();
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

async function fetchJson<T>(path: string, token: string): Promise<{ data: T; status: number }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(getEndpoint(path), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      throw new InfrawiseClientError(
        "NOT_AUTHENTICATED",
        "Azure AD token rejected by Infrawise API. Re-authenticate with: npx @infrawise/mcp-server auth",
        response.status,
      );
    }

    if (!response.ok) {
      const body = await response.text();
      throw new InfrawiseClientError(
        "UPSTREAM_ERROR",
        `Infrawise API error (${response.status}) at ${path}: ${body || response.statusText}`,
        response.status,
      );
    }

    return {
      data: (await response.json()) as T,
      status: response.status,
    };
  } catch (error) {
    if (error instanceof InfrawiseClientError) {
      throw error;
    }
    if (error instanceof NotAuthenticatedError) {
      throw new InfrawiseClientError("NOT_AUTHENTICATED", error.message);
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new InfrawiseClientError("UPSTREAM_ERROR", "Infrawise API request timed out after 120 seconds.");
    }
    throw new InfrawiseClientError("UPSTREAM_ERROR", `Unexpected Infrawise API error: ${String(error)}`);
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeOnboardingState(status: string | undefined): OnboardingState {
  const normalized = (status ?? "").toUpperCase();
  if (normalized === "ACTIVE" || normalized === "PENDING_DELEGATION" || normalized === "EXPIRED" || normalized === "SUSPENDED") {
    return normalized;
  }
  return "UNKNOWN";
}

function toEndpointResult(error: unknown, fallbackMessage: string): TenantReadinessEndpointResult {
  if (error instanceof InfrawiseClientError) {
    return {
      ok: false,
      status: error.status,
      code: error.code,
      message: error.message,
    };
  }

  return {
    ok: false,
    message: fallbackMessage,
  };
}

async function assertTenantReady(token: string): Promise<void> {
  const tenantValidation = await fetchJson<{ authorized?: boolean; message?: string }>("/auth/validate-tenant", token);
  if (!tenantValidation.data?.authorized) {
    throw new InfrawiseClientError(
      "NOT_ONBOARDED",
      "Tenant is not authorized in Infrawise. Complete onboarding at https://infrawiseai.com/onboard",
      tenantValidation.status,
    );
  }

  const onboarding = await fetchJson<OnboardingStatusRecord[]>("/onboarding/status", token);
  if (!Array.isArray(onboarding.data) || onboarding.data.length === 0) {
    // Legacy allowlisted tenants may have no onboarding records.
    return;
  }

  const states = onboarding.data.map((entry) => normalizeOnboardingState(entry.status));
  if (states.includes("ACTIVE")) {
    return;
  }
  if (states.includes("PENDING_DELEGATION")) {
    throw new InfrawiseClientError(
      "PENDING_DELEGATION",
      "Infrawise onboarding is pending Lighthouse delegation. Complete setup at https://infrawiseai.com/onboard",
    );
  }
  throw new InfrawiseClientError(
    "NOT_ONBOARDED",
    "No active Infrawise subscription found. Complete onboarding at https://infrawiseai.com/onboard",
  );
}

async function resolveAccessToken(): Promise<string> {
  try {
    return await getAccessToken();
  } catch (error) {
    if (error instanceof NotAuthenticatedError) {
      throw new InfrawiseClientError("NOT_AUTHENTICATED", error.message);
    }
    throw error;
  }
}

export async function ensureTenantReady(): Promise<string> {
  const token = await resolveAccessToken();
  await assertTenantReady(token);
  return token;
}

export async function getTenantReadinessReport(token: string): Promise<TenantReadinessReport> {
  let tenantValidation: TenantReadinessEndpointResult;
  try {
    const validation = await fetchJson<{ authorized?: boolean; message?: string }>("/auth/validate-tenant", token);
    if (validation.data?.authorized) {
      tenantValidation = {
        ok: true,
        status: validation.status,
        message: "Tenant is authorized.",
      };
    } else {
      tenantValidation = {
        ok: false,
        status: validation.status,
        code: "NOT_ONBOARDED",
        message: validation.data?.message ?? "Tenant is not authorized in Infrawise.",
      };
    }
  } catch (error) {
    tenantValidation = toEndpointResult(error, "Unable to validate tenant authorization.");
  }

  let onboardingStatus: TenantReadinessEndpointResult & { states?: OnboardingState[] };
  try {
    const onboarding = await fetchJson<OnboardingStatusRecord[]>("/onboarding/status", token);
    if (!Array.isArray(onboarding.data) || onboarding.data.length === 0) {
      onboardingStatus = {
        ok: true,
        status: onboarding.status,
        message: "No onboarding records found (legacy allowlisted tenant).",
      };
    } else {
      const states = onboarding.data.map((entry) => normalizeOnboardingState(entry.status));
      if (states.includes("ACTIVE")) {
        onboardingStatus = {
          ok: true,
          status: onboarding.status,
          states,
          message: "At least one onboarding record is ACTIVE.",
        };
      } else if (states.includes("PENDING_DELEGATION")) {
        onboardingStatus = {
          ok: false,
          status: onboarding.status,
          code: "PENDING_DELEGATION",
          states,
          message: "Onboarding is pending Lighthouse delegation.",
        };
      } else {
        onboardingStatus = {
          ok: false,
          status: onboarding.status,
          code: "NOT_ONBOARDED",
          states,
          message: "No ACTIVE onboarding records found.",
        };
      }
    }
  } catch (error) {
    onboardingStatus = {
      ...toEndpointResult(error, "Unable to read onboarding status."),
      states: undefined,
    };
  }

  return {
    tenantValidation,
    onboardingStatus,
  };
}

export async function getInfrawiseData<T>(path: string, options: InfrawiseRequestOptions = {}): Promise<T> {
  const token = options.accessToken ?? (await resolveAccessToken());
  if (!options.skipTenantCheck) {
    await assertTenantReady(token);
  }
  const response = await fetchJson<T>(path, token);
  return response.data;
}
