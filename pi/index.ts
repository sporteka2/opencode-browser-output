/**
 * Pi port of the opencode-browser-output plugin.
 *
 * Opens the final assistant response (and interactive questions with options)
 * in the dedicated themed browser window used by the OpenCode plugin and
 * cline-watcher: same launcher, Firefox profile, link scheme, color-scheme
 * service, themes and output directory.
 *
 * Event mapping (Pi -> OpenCode):
 *   message_end (assistant)  -> session.text.ended
 *   agent_settled            -> session.idle (final, after retries/compaction)
 *   tool_execution_start     -> session.tool.called (question tools)
 *   ui_prompt_start          -> form.created (fallback for UI-only prompts)
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  claimOpen, config, debugLog, extractQuestions, formatError,
  openInBrowser, questionsToMarkdown,
} from "./render.js";

const QUESTION_TOOLS = new Set([
  "question", "pick_one", "pick_many", "confirm", "rank", "rate",
  "ask_text", "ask_image", "ask_file", "ask_code",
  "show_diff", "show_plan", "show_options", "review_section",
  "thumbs", "emoji_react", "slider",
]);

let lastAssistantText = "";
let lastAssistantKey = "";
let openedKey = "";
let lastErrorText = "";
let questionOpenedAt = 0;

function sessionLabel(ctx: ExtensionContext): string {
  const name = ctx.sessionManager.getSessionName();
  if (name) return name;
  const file = ctx.sessionManager.getSessionFile();
  if (file) return file.split(/[\\/]/).pop()!.replace(/\.jsonl$/, "");
  return "Pi";
}

function assistantText(message: any): string {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((c: any) => c?.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text)
    .join("\n")
    .trim();
}

function isQuestionArgs(args: any): boolean {
  if (!args || typeof args !== "object") return false;
  const hasQuestion = typeof args.question === "string" || Array.isArray(args.questions);
  const hasOptions = Array.isArray(args.options) || Array.isArray(args.questions);
  return hasQuestion && hasOptions;
}

function withPending(text: string, extra: string): string {
  return text.length >= 3 ? `${text}\n\n${extra}` : extra;
}

function reset() {
  lastAssistantText = "";
  lastAssistantKey = "";
  openedKey = "";
  lastErrorText = "";
  questionOpenedAt = 0;
}

export default function (pi: ExtensionAPI) {
  debugLog("PI EXTENSION LOADED v1.0.0 (browser-output port)");

  pi.on("session_start", async () => {
    reset();
    debugLog("SESSION START", JSON.stringify(config));
  });

  pi.on("session_shutdown", async () => {
    reset();
    debugLog("SESSION SHUTDOWN");
  });

  pi.on("message_end", async (event) => {
    const message = event.message as any;
    if (message?.role !== "assistant") return;

    const text = assistantText(message);
    if (text.length >= 3) {
      lastAssistantText = text;
      lastAssistantKey = `assistant#${message.timestamp}#${text.length}`;
      debugLog("ASSISTANT TEXT:", lastAssistantKey, "len=", text.length);
    }
    if (message.stopReason === "error" || message.errorMessage) {
      lastErrorText = formatError(
        { type: message.stopReason === "error" ? "assistant.error" : undefined, message: message.errorMessage },
        "Assistant error",
      );
      debugLog("ASSISTANT ERROR:", lastErrorText.slice(0, 300));
    }
  });

  // Final idle boundary: Pi has finished all retries, compactions and queued
  // follow-ups. Open only the last finalized assistant text, once.
  pi.on("agent_settled", async (event, ctx) => {
    if (event.aborted) {
      debugLog("SKIP open (aborted)");
      lastErrorText = "";
      return;
    }
    if (lastErrorText && config.openErrors) {
      const content = withPending(lastAssistantText, `## ⚠️ Execution Error\n\n\`\`\`\n${lastErrorText}\n\`\`\``);
      const key = `pi#error#${lastAssistantKey}`;
      if (claimOpen(key)) {
        openedKey = lastAssistantKey;
        await openInBrowser(content, sessionLabel(ctx));
      } else {
        debugLog("SKIP open (error) already claimed:", key);
      }
      lastErrorText = "";
      return;
    }
    if (lastErrorText) debugLog("SKIP open (error) disabled; set openErrors=true in config.json");
    lastErrorText = "";

    if (!lastAssistantText || lastAssistantKey === openedKey) {
      debugLog("SKIP open (settled) key=", lastAssistantKey);
      return;
    }
    openedKey = lastAssistantKey;
    const key = `pi#${lastAssistantKey}`;
    if (!claimOpen(key)) {
      debugLog("SKIP open (settled) already claimed:", key);
      return;
    }
    await openInBrowser(lastAssistantText, sessionLabel(ctx));
  });

  // Questions asked via a tool (e.g. the example `question` extension) carry
  // the full question and options in tool args.
  pi.on("tool_execution_start", async (event, ctx) => {
    const args = event.args;
    if (!QUESTION_TOOLS.has(event.toolName) && !isQuestionArgs(args)) return;
    const questions = extractQuestions(args);
    const md = questionsToMarkdown(questions);
    if (!md.trim()) return;
    const key = `pi#question#${event.toolCallId}`;
    debugLog("QUESTION TOOL:", event.toolName, "key=", key);
    if (!claimOpen(key)) {
      debugLog("SKIP open (question) already claimed:", key);
      return;
    }
    questionOpenedAt = Date.now();
    openedKey = lastAssistantKey;
    await openInBrowser(withPending(lastAssistantText, md), sessionLabel(ctx));
  });

  // Fallback for UI-only prompts (ctx.ui.select / confirm / input / custom)
  // that do not come through a question tool. Pi emits this best-effort with
  // kind + title only, so a recent question-tool window takes precedence.
  pi.on("ui_prompt_start", async (event, ctx) => {
    if (!ctx.hasUI) return;
    if (Date.now() - questionOpenedAt < 5000) return;
    const title = event.title || "Question";
    const key = `pi#prompt#${event.kind}#${title}`;
    debugLog("UI PROMPT:", event.kind, title);
    if (!claimOpen(key)) return;
    await openInBrowser(withPending(lastAssistantText, `## ${title}`), sessionLabel(ctx));
  });

  // Manual escape hatch: /browser-output opens the last assistant response
  // again (useful if the window was closed or a settle was skipped).
  pi.registerCommand("browser-output", {
    description: "Open the last assistant response in the output browser window",
    handler: async (_args, ctx) => {
      if (!lastAssistantText) {
        ctx.ui.notify("No assistant output yet in this session", "info");
        return;
      }
      if (claimOpen(`pi#manual#${Date.now()}`)) {
        await openInBrowser(lastAssistantText, sessionLabel(ctx));
      }
    },
  });
}
