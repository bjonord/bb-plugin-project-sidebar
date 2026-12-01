import { useComposer, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

export const QUICK_REPLIES = [
  { id: "go", text: "go", key: "o" },
  { id: "push", text: "push", key: "p" },
  { id: "reply", text: "reply", key: "e" },
  { id: "approve", text: "approve", key: "a" },
  { id: "post", text: "post", key: "s" },
] as const;

export const QUICK_REPLY_SCOPES = ["thread"] as const;

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const shortcutLabel = (key: string) => (isMac ? `⌘⌥${key.toUpperCase()}` : `Ctrl+Alt+${key.toUpperCase()}`);

export async function sendQuickReply(composer: PluginComposerApi, text: string): Promise<void> {
  if (composer.scope.kind !== "thread") return;
  if (!composer.isEmpty) {
    toast(`Clear the draft first, then send "${text}".`);
    return;
  }
  composer.insert(text, { at: "end" });
  // The draft update lands on the next tick; submitting earlier sends an empty draft.
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    await composer.submit();
  } catch (error) {
    toast.error(error instanceof Error ? error.message : String(error));
  }
}

export function QuickReplyButtons() {
  const composer = useComposer();
  if (composer.scope.kind !== "thread") return null;
  const disabled = !composer.isEmpty || composer.isSubmitting;
  return (
    <div className="flex items-center gap-1">
      {QUICK_REPLIES.map((reply) => (
        <button
          key={reply.id}
          type="button"
          disabled={disabled}
          title={disabled ? "Clear the draft to use quick replies" : `Send "${reply.text}" (${shortcutLabel(reply.key)})`}
          aria-keyshortcuts={isMac ? `Meta+Alt+${reply.key.toUpperCase()}` : `Control+Alt+${reply.key.toUpperCase()}`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void sendQuickReply(composer, reply.text)}
          className={cn(
            "flex h-6 items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground/90",
            "hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40",
          )}
        >
          <span>{reply.text}</span>
          <kbd className="font-sans text-[10px] text-muted-foreground">{shortcutLabel(reply.key)}</kbd>
        </button>
      ))}
    </div>
  );
}
