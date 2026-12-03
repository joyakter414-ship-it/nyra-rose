import type { AppEnv } from "./env";
import { kvGet, kvSet } from "./db";

export interface NeuronUsageReport {
  isLive: boolean;
  accountWide: boolean;
  freePerDay: number;
  limitReached: boolean;
  remainingNeurons: number;
  resetsAtMs: number;
  today: { day: string; neurons: number; requests: number };
  recent: Array<{ day: string; neurons: number; requests: number }>;
}

export interface DailyNeuronStatus {
  todayUtc: string;
  usedNeurons: number;
  requests: number;
  freePerDay: number;
  remainingNeurons: number;
  limitReached: boolean;
  resetsAtMs: number;
}

const CLIENT_ID = "54d11594-84e4-41aa-b438-e81b8fa78ee7";
export const FREE_NEURONS_PER_DAY = 10_000;
const CF_TODAY_CACHE_KEY = "cf_neurons_today_cache";

function getUtcDayResetMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
}

/**
 * Fast check of today's UTC Neuron usage against the 10,000 free daily limit.
 * Automatically resets at 00:00 UTC (6:00 AM BD) when a new UTC day starts.
 */
export async function getDailyNeuronStatus(env: AppEnv): Promise<DailyNeuronStatus> {
  const nowMs = Date.now();
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const resetsAtMs = getUtcDayResetMs(nowMs);

  const [d1Row, cfCache] = await Promise.all([
    env.DB.prepare("SELECT neurons, requests FROM usage WHERE day = ?")
      .bind(todayUtc)
      .first<{ neurons: number; requests: number }>()
      .catch(() => null),
    kvGet<{ day: string; neurons: number; requests: number; at: number }>(env, CF_TODAY_CACHE_KEY).catch(() => null),
  ]);

  const d1Neurons = Number(d1Row?.neurons ?? 0);
  const d1Requests = Number(d1Row?.requests ?? 0);
  const cfFresh = cfCache && cfCache.day === todayUtc && nowMs - cfCache.at < 120_000;
  const cfNeurons = cfFresh ? Number(cfCache.neurons ?? 0) : 0;
  const cfRequests = cfFresh ? Number(cfCache.requests ?? 0) : 0;

  const usedNeurons = Math.round(Math.max(d1Neurons, cfNeurons) * 10) / 10;
  const requests = Math.max(d1Requests, cfRequests);
  const remainingNeurons = Math.max(0, Math.round((FREE_NEURONS_PER_DAY - usedNeurons) * 10) / 10);

  return {
    todayUtc,
    usedNeurons,
    requests,
    freePerDay: FREE_NEURONS_PER_DAY,
    remainingNeurons,
    limitReached: usedNeurons >= FREE_NEURONS_PER_DAY,
    resetsAtMs,
  };
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

/**
 * Obtain a valid Cloudflare Access Token using the OAuth refresh token.
 */
async function getCloudflareAccessToken(env: AppEnv): Promise<string | null> {
  if (!env.CF_REFRESH_TOKEN) return null;

  const cached = await kvGet<CachedToken>(env, "cf_token_cache");
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.accessToken;
  }

  try {
    const params = new URLSearchParams();
    params.set("grant_type", "refresh_token");
    params.set("client_id", CLIENT_ID);
    params.set("refresh_token", env.CF_REFRESH_TOKEN);

    const res = await fetch("https://dash.cloudflare.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });

    if (!res.ok) {
      console.warn("Could not refresh Cloudflare token:", res.status);
      return null;
    }

    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return null;

    const expiresAt = Date.now() + (data.expires_in ?? 3600) * 1000;
    await kvSet(env, "cf_token_cache", { accessToken: data.access_token, expiresAt });
    return data.access_token;
  } catch (err) {
    console.warn("Error refreshing Cloudflare access token:", err);
    return null;
  }
}

/**
 * Fetch live account-wide Cloudflare Workers AI (Neuron) analytics via GraphQL.
 * Shows true real-time Neurons consumed across the account (including Lady Jane + Nyra Rose).
 */
export async function getLiveNeuronUsage(env: AppEnv): Promise<NeuronUsageReport> {
  const today = new Date().toISOString().slice(0, 10);
  const accountId = env.CF_ACCOUNT_ID || "b1063110432e3589537a148bd49d57ee";

  // 0. Return cached Cloudflare analytics for 2 minutes to avoid unnecessary KV writes and external GraphQL calls
  try {
    const [cached, d1Today] = await Promise.all([
      kvGet<{
        day: string;
        neurons: number;
        requests: number;
        recent?: Array<{ day: string; neurons: number; requests: number }>;
        at: number;
      }>(env, CF_TODAY_CACHE_KEY).catch(() => null),
      env.DB.prepare("SELECT neurons, requests FROM usage WHERE day = ?")
        .bind(today)
        .first<{ neurons: number; requests: number }>()
        .catch(() => null),
    ]);

    if (cached && cached.day === today && Date.now() - cached.at < 120_000 && Array.isArray(cached.recent)) {
      const effectiveTodayNeurons = Math.round(Math.max(Number(cached.neurons ?? 0), Number(d1Today?.neurons ?? 0)) * 10) / 10;
      const effectiveTodayRequests = Math.max(Number(cached.requests ?? 0), Number(d1Today?.requests ?? 0));
      return {
        isLive: true,
        accountWide: true,
        freePerDay: FREE_NEURONS_PER_DAY,
        limitReached: effectiveTodayNeurons >= FREE_NEURONS_PER_DAY,
        remainingNeurons: Math.max(0, Math.round((FREE_NEURONS_PER_DAY - effectiveTodayNeurons) * 10) / 10),
        resetsAtMs: getUtcDayResetMs(),
        today: {
          day: today,
          neurons: effectiveTodayNeurons,
          requests: effectiveTodayRequests,
        },
        recent: cached.recent,
      };
    }
  } catch {
    // Continue to live GraphQL or D1 fallback
  }

  // 1. Try Live Cloudflare GraphQL API
  try {
    const accessToken = await getCloudflareAccessToken(env);
    if (accessToken) {
      const startDate = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const query = `query {
        viewer {
          accounts(filter: { accountTag: "${accountId}" }) {
            aiInferenceAdaptiveGroups(
              limit: 10
              filter: { date_geq: "${startDate}" }
              orderBy: [date_DESC]
            ) {
              count
              sum {
                totalNeurons
              }
              dimensions {
                date
              }
            }
          }
        }
      }`;

      const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query }),
      });

      if (res.ok) {
        const json = (await res.json()) as {
          data?: {
            viewer?: {
              accounts?: Array<{
                aiInferenceAdaptiveGroups?: Array<{
                  count: number;
                  sum: { totalNeurons: number };
                  dimensions: { date: string };
                }>;
              }>;
            };
          };
        };

        const groups = json.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups ?? [];
        const todayGroup = groups.find((g) => g.dimensions?.date === today);

        const recent = groups.map((g) => ({
          day: g.dimensions?.date,
          neurons: Math.round((g.sum?.totalNeurons || 0) * 10) / 10,
          requests: g.count || 0,
        }));

        const cfTodayNeurons = Math.round((todayGroup?.sum?.totalNeurons || 0) * 10) / 10;
        const cfTodayRequests = todayGroup?.count || 0;
        await kvSet(env, CF_TODAY_CACHE_KEY, {
          day: today,
          neurons: cfTodayNeurons,
          requests: cfTodayRequests,
          recent,
          at: Date.now(),
        }).catch(() => {});

        const d1Today = await env.DB.prepare("SELECT neurons, requests FROM usage WHERE day = ?")
          .bind(today)
          .first<{ neurons: number; requests: number }>()
          .catch(() => null);
        const effectiveTodayNeurons = Math.round(Math.max(cfTodayNeurons, Number(d1Today?.neurons ?? 0)) * 10) / 10;
        const effectiveTodayRequests = Math.max(cfTodayRequests, Number(d1Today?.requests ?? 0));

        return {
          isLive: true,
          accountWide: true,
          freePerDay: FREE_NEURONS_PER_DAY,
          limitReached: effectiveTodayNeurons >= FREE_NEURONS_PER_DAY,
          remainingNeurons: Math.max(0, Math.round((FREE_NEURONS_PER_DAY - effectiveTodayNeurons) * 10) / 10),
          resetsAtMs: getUtcDayResetMs(),
          today: {
            day: today,
            neurons: effectiveTodayNeurons,
            requests: effectiveTodayRequests,
          },
          recent,
        };
      }
    }
  } catch (err) {
    console.warn("Failed fetching live Cloudflare Neuron analytics, falling back to local D1:", err);
  }

  // 2. Fallback to local D1 usage table
  const localUsage = await env.DB.prepare(
    "SELECT day, neurons, requests FROM usage ORDER BY day DESC LIMIT 7"
  ).all<{ day: string; neurons: number; requests: number }>();

  const todayRow = localUsage.results.find((u) => u.day === today) ?? { day: today, neurons: 0, requests: 0 };
  return {
    isLive: false,
    accountWide: false,
    freePerDay: FREE_NEURONS_PER_DAY,
    limitReached: todayRow.neurons >= FREE_NEURONS_PER_DAY,
    remainingNeurons: Math.max(0, Math.round((FREE_NEURONS_PER_DAY - todayRow.neurons) * 10) / 10),
    resetsAtMs: getUtcDayResetMs(),
    today: todayRow,
    recent: localUsage.results,
  };
}
