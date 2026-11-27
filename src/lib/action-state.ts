export interface ActionState {
  ok?: boolean;
  error?: string;
  message?: string;
}

export const initialActionState: ActionState = {};

/** Maps Postgres/PostgREST errors to messages that are safe to show. */
export function friendlyDbError(err: { code?: string; message?: string } | null | undefined, fallback = "Something went wrong. Try again."): string {
  if (!err) return fallback;
  switch (err.code) {
    case "23505":
      return "That already exists.";
    case "42501":
      return "You don't have permission to do that.";
    case "23514":
      return "That value isn't allowed.";
    case "22023":
    case "P0002":
    case "53400":
      return err.message ?? fallback;
    default:
      return fallback;
  }
}
