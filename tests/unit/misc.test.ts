import { describe, expect, it } from "vitest";
import { alertText, slackEscape } from "@/lib/alerts";
import { displayPrefix, generateAgentKey, generateToken, hashSecret, isWellFormedAgentKey } from "@/lib/api-keys";
import { conciergeRequest, handoffTopic, systemPrompt } from "@/lib/concierge";
import { csvCell, csvRow } from "@/lib/csv";
import { formatUsd } from "@/lib/format";
import { safeNextPath } from "@/lib/safe-redirect";

describe("api keys", () => {
  it("generates well-formed, unique keys and stores only a hash", () => {
    const a = generateAgentKey();
    const b = generateAgentKey();
    expect(isWellFormedAgentKey(a.key)).toBe(true);
    expect(a.key).not.toBe(b.key);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(hashSecret(a.key));
    expect(a.prefix).toBe(displayPrefix(a.key));
    expect(a.prefix).toHaveLength(12);
  });

  it("rejects malformed keys", () => {
    expect(isWellFormedAgentKey("al_live_short")).toBe(false);
    expect(isWellFormedAgentKey(null)).toBe(false);
    expect(isWellFormedAgentKey("sk-" + "a".repeat(48))).toBe(false);
  });

  it("generates invite tokens", () => {
    const t = generateToken();
    expect(t.hash).toBe(hashSecret(t.token));
  });
});

describe("csv", () => {
  it("quotes and neutralises formulas", () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("=HYPERLINK(\"x\")")).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell(-5)).toBe("-5");
    expect(csvCell(null)).toBe("");
    expect(csvRow([1, "x\ny"])).toBe('1,"x\ny"\r\n');
  });
});

describe("safeNextPath", () => {
  it("allows only same-origin paths", () => {
    expect(safeNextPath("/caps?x=1")).toBe("/caps?x=1");
    expect(safeNextPath("//evil.com")).toBe("/dashboard");
    expect(safeNextPath("/\\evil.com")).toBe("/dashboard");
    expect(safeNextPath("https://evil.com")).toBe("/dashboard");
    expect(safeNextPath(null)).toBe("/dashboard");
  });
});

describe("alerts text", () => {
  it("escapes slack control characters", () => {
    expect(slackEscape("<!channel> & <@U1>")).toBe("&lt;!channel&gt; &amp; &lt;@U1&gt;");
  });

  it("describes the cap", () => {
    const t = alertText(
      {
        id: "1",
        org_id: "o",
        org_name: "Acme",
        kind: "cap_reached",
        attempts: 1,
        channels_sent: [],
        slack_webhook_url: null,
        alert_emails: [],
        payload: { scope: "agent", agent_name: "bot", period: "day", limit_usd: 10, spent_usd: 10.02, resets_at: "2026-11-28T00:00:00Z" },
      },
      "https://app.example",
    );
    expect(t.subject).toContain("bot hit its daily cap ($10.00)");
    expect(t.body).toContain("https://app.example/caps");
    expect(t.body).toContain("HTTP 429");
  });
});

describe("concierge", () => {
  it("hands billing, security and data requests to a person", () => {
    expect(handoffTopic("I want a refund for last month")).toBe("billing");
    expect(handoffTopic("please cancel our subscription")).toBe("billing");
    expect(handoffTopic("I think our account was hacked")).toBe("account_security");
    expect(handoffTopic("delete our data please")).toBe("data_request");
    expect(handoffTopic("can I talk to a human")).toBe("other");
    expect(handoffTopic("how do I set a daily cap?")).toBeNull();
  });

  it("validates conversations", () => {
    expect(conciergeRequest.safeParse({ messages: [{ role: "user", content: "hi" }] }).success).toBe(true);
    expect(conciergeRequest.safeParse({ messages: [{ role: "assistant", content: "hi" }] }).success).toBe(false);
    expect(conciergeRequest.safeParse({ messages: [{ role: "system", content: "x" }] }).success).toBe(false);
    expect(conciergeRequest.safeParse({ messages: [{ role: "user", content: "x".repeat(4001) }] }).success).toBe(false);
  });

  it("fills in the app URL and never invites key sharing", () => {
    const p = systemPrompt({ appUrl: "https://app.example", priceUsdPerMonth: 149 });
    expect(p).toContain("https://app.example/api/v1/proxy/openai/v1");
    expect(p).toContain("$149");
    expect(p).toMatch(/Never ask for, accept or repeat API keys/);
  });
});

describe("format", () => {
  it("formats money", () => {
    expect(formatUsd("1234.5")).toBe("$1,234.50");
    expect(formatUsd(0.01234, { precise: true })).toBe("$0.0123");
    expect(formatUsd("nope")).toBe("$0.00");
  });
});
