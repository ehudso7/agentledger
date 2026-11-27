import "server-only";
import { z } from "zod";
import { friendlyDbError } from "@/lib/action-state";
import { generateAgentKey } from "@/lib/api-keys";
import type { getContext } from "@/lib/context";

type Ctx = Awaited<ReturnType<typeof getContext>> & { user: NonNullable<Awaited<ReturnType<typeof getContext>>["user"]>; org: NonNullable<Awaited<ReturnType<typeof getContext>>["org"]> };

export const agentSchema = z.object({
  name: z.string().trim().min(1, "Give the agent a name.").max(80),
  description: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((v) => v || null),
});

/** Inserts a key for an agent as the signed-in admin (RLS checks the role) and returns the plaintext once. */
export async function createKeyForAgent(ctx: Ctx, agentId: string, label: string | null): Promise<{ key: string } | { error: string }> {
  const generated = generateAgentKey();
  const { error } = await ctx.supabase.from("agent_api_keys").insert({
    org_id: ctx.org.id,
    agent_id: agentId,
    key_hash: generated.hash,
    key_prefix: generated.prefix,
    label,
    created_by: ctx.user.id,
  });
  if (error) return { error: friendlyDbError(error) };
  return { key: generated.key };
}

export async function createAgentWithKey(ctx: Ctx, input: z.infer<typeof agentSchema>): Promise<{ agentId: string; key: string } | { error: string }> {
  const { data, error } = await ctx.supabase
    .from("agents")
    .insert({ org_id: ctx.org.id, name: input.name, description: input.description, created_by: ctx.user.id })
    .select("id")
    .single<{ id: string }>();
  if (error || !data) return { error: error?.code === "23505" ? "An agent with that name already exists." : friendlyDbError(error) };
  const key = await createKeyForAgent(ctx, data.id, "default");
  if ("error" in key) return key;
  return { agentId: data.id, key: key.key };
}
