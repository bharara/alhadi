import { z } from "zod";
import type { Env, SessionUser } from "../env";
import { ApiError } from "../http";
import type { Caller } from "./caller";

export type ToolContext = { env: Env; caller: Caller };

/** Only active admins can connect. */
export const asUser = ({ caller }: ToolContext): SessionUser => ({ id: caller.id, username: caller.username, role: "admin" });

type ToolDefinition<Input extends z.ZodObject> = {
  name: string;
  title: string;
  description: string;
  input: Input;
  access: "read" | "write";
  /** Whether it changes something that exists rather than adding. */
  destructive?: boolean;
  /** Whether it publishes outside the CRM and website. */
  openWorld?: boolean;
  run: (ctx: ToolContext, input: z.output<Input>) => Promise<unknown>;
};

export type Tool = Omit<ToolDefinition<z.ZodObject>, "run"> & {
  /** Validates raw MCP arguments, runs the tool and writes an audit line. */
  call: (ctx: ToolContext, rawInput: unknown) => Promise<unknown>;
};

export function defineTool<Input extends z.ZodObject>(definition: ToolDefinition<Input>): Tool {
  const { name, title, description, input, access, destructive, openWorld } = definition;
  return {
    name,
    title,
    description,
    access,
    destructive,
    openWorld,
    input,
    async call(ctx, rawInput) {
      const parsed = input.safeParse(rawInput ?? {});
      if (!parsed.success) throw new ApiError(422, parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
      const started = Date.now();
      // Queryable in Workers observability: who ran what, from which app.
      const audit = { tool: name, access, caller: ctx.caller.username, client: ctx.caller.client_name, input: access === "write" ? summarize(parsed.data) : parsed.data };
      try {
        const result = await definition.run(ctx, parsed.data);
        console.log("[mcp:audit]", JSON.stringify({ ...audit, ok: true, ms: Date.now() - started }));
        return result;
      } catch (error) {
        console.log("[mcp:audit]", JSON.stringify({ ...audit, ok: false, error: error instanceof Error ? error.message : String(error), ms: Date.now() - started }));
        throw error;
      }
    },
  };
}

// Long fields (an article body) are logged by length, not content.
function summarize(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === "string" && v.length > 300 ? `<${v.length} chars>` : v]));
}
