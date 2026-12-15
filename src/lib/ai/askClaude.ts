import "server-only";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createServiceClient } from "@/lib/supabase/service";
import { loadMemory, memoryBlock } from "./userMemory";

// 雙模式共用函式：所有需要 AI 的功能（履歷解析、JD 比對生成、ATS 評分、求職信）
// 都只能透過這個函式呼叫 Claude，不要在別的地方直接 new Anthropic() 或 spawn claude CLI。
//
// AI_PROVIDER=local-cli：本機開發用，透過已登入 Pro/Max 的 Claude Code CLI（headless）呼叫，
//                        不用 API Key，用訂閱額度。只能在本機執行，Vercel 上無法使用。
// AI_PROVIDER=api      ：正式環境用，直接打 Messages API。優先用呼叫者自己在 /settings 綁定的
//                        Key（如果有給 supabase client 且有綁），否則退回共用的 ANTHROPIC_API_KEY。

// 模型分兩種（2026-12-15 Z 定案）：
// - 預設用 Opus 5.5：寫東西、做判斷的功能（生成履歷、寫求職信、補充、校稿、中英同步、跟 AI 聊、聊完的檢查）。
//   12-14 曾經只留聊天用 Opus、其他換 Sonnet，Z 隔天就覺得變笨，而且省不多：
//   12-08～12-14 全部用 Opus 共約 $49（換算 API 價格），聊天佔 76%，換成 Sonnet 的那些只佔 24%，等於只省約 12%。
// - FAST_FEATURES 用 Sonnet 5.5：照固定格式抽資料、打分數，Sonnet 做得一樣好。
// 新加的功能沒列進 FAST_FEATURES 就是 Opus，不會悄悄變笨。
// 想換模型：AI_MODEL 換預設的，FAST_MODEL 換 FAST_FEATURES 的，兩個都是環境變數。
const DEFAULT_MODEL = process.env.AI_MODEL || "claude-opus-5-5";
const FAST_MODEL = process.env.FAST_MODEL || "claude-sonnet-5-5";
const FAST_FEATURES = new Set([
  // 從 JD 抽條件、關鍵字，分類條件
  "jd_extract",
  "jd_keywords",
  "jd_classify",
  // 從職缺網頁抓出 JD
  "job_scrape_extract",
  // 上傳履歷時解析並併進經歷資料庫
  "experience_merge",
  // 評分：履歷的 JD 符合度、求職信寫到哪些 JD 條件
  "ats_score",
  "jd_recheck",
]);

function modelFor(feature: string): string {
  return FAST_FEATURES.has(feature) ? FAST_MODEL : DEFAULT_MODEL;
}

const DEFAULT_MAX_TOKENS = 8000;
// Opus 5.5 會先思考再回答，思考用的 token 也算在 max_tokens 裡。各功能給的 maxTokens 是「回答」的長度上限，
// api 模式另外多留這麼多給思考，不然短的功能（maxTokens 500）可能想到一半就被截斷。
const THINKING_HEADROOM_TOKENS = 16000;
// 每百萬 token 的標準價（輸入、輸出，美元），用於 api 模式估算成本寫進 ai_usage_log
// （local-cli 模式直接讀 CLI 回報的 total_cost_usd）。換成這裡沒有的模型，成本記成空的，不亂估。
const PRICE_PER_MTOK: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
};

export interface AskClaudeParams {
  userId: string;
  /** 供 ai_usage_log 分類用，例如 'resume_parse' | 'resume_generate' | 'ats_score' | 'cover_letter' */
  feature: string;
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  // 以前有 temperature（評分類功能設 0 求穩定），2026-12-08 拿掉：新模型的 API 收到 temperature 會直接回錯誤。
  /** 使用者自己的已登入 Supabase client，api 模式會用它查詢使用者是否綁定了自己的 Key */
  supabase?: SupabaseClient;
  /**
   * 思考強度，兩種模式都用。沒指定就用 medium。
   * 一定要明確指定，不然 CLI 會沿用使用者自己 Claude Code 的設定（例如 high），
   * 生成一份履歷會多想好幾倍的時間（Sonnet 5 實測 high 106 秒、medium 41 秒，結果幾乎一樣；low 會出現時態錯誤）。
   */
  effort?: "low" | "medium" | "high";
}

export interface AskClaudeResult {
  text: string;
  provider: "local-cli" | "api";
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
}

/**
 * 會寫出使用者看得到的內容（履歷、求職信、經歷 bullet、聊天回覆）的功能：指令裡自動帶上今天的日期跟「AI 記住的事」，
 * 每個功能都不用自己記得去讀（2026-10-27 Z 要求：叫 AI 記住的事每次都要記住）。
 * 今天的日期：以前沒給，AI 不知道現在幾月，經歷寫「– May. 2026」它還當成目前在職，求職信一直寫「我目前在○○擔任」。
 * 解析上傳檔案、抽 JD 條件、比對評分這類判斷用的功能不帶，免得影響判斷。
 */
const MEMORY_FEATURES = new Set([
  "resume_generate",
  "resume_chat",
  // 只回傳改動對不上時，退回整份重寫的那一次（resumePatch.ts）。
  "resume_chat_full",
  "resume_condition_summary",
  "resume_fit_page",
  // 中英文一起生成時，照主版本改寫另一個語言；之後在一個語言改內容，同步到另一個語言（2026-11-01）。
  "resume_mirror",
  "resume_language_sync",
  "resume_trim",
  "cover_letter",
  "cover_letter_add",
  "cover_letter_chat",
  "experience_elicitation",
  "experience_bulk_scan",
  // 「跟 AI 聊」寫完後的檢查（checkBullets.ts），跟整份檢查一樣要看「AI 記住的事」。
  "experience_elicitation_check",
  "resume_chat_check",
  "experience_quality_check",
  "background_interview",
  // 校稿要拿「AI 記住的事」對照事實（例如已經離職卻寫成目前任職）。
  "resume_proofread",
  "cover_letter_proofread",
]);

export async function askClaude(input: AskClaudeParams): Promise<AskClaudeResult> {
  const provider = process.env.AI_PROVIDER === "api" ? "api" : "local-cli";
  const params = await withContext(input);

  const startedAt = Date.now();
  const result =
    provider === "local-cli" ? await callLocalCli(params) : await callApi(params);

  // 開發時看每一步 AI 花多少時間（生成履歷會連續呼叫好幾次，慢的時候從這裡找是哪一步）。
  if (process.env.NODE_ENV !== "production") {
    console.info(
      `[askClaude] ${params.feature} ${modelFor(params.feature)} ${((Date.now() - startedAt) / 1000).toFixed(1)}s` +
        ` in=${result.inputTokens} out=${result.outputTokens}`,
    );
  }

  await logUsage(params.userId, params.feature, result);

  return result;
}

async function withContext(params: AskClaudeParams): Promise<AskClaudeParams> {
  if (!MEMORY_FEATURES.has(params.feature)) return params;
  // 用 2026-10-27 這種寫法：以前寫成「2026年10月27日」，AI 會跟著把履歷的日期改成中文寫法（2026-10-27 Z 回報）。
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date());
  const dateBlock = `===== 今天的日期 =====\n今天是 ${today}（台北時間）。經歷的結束時間早於今天的，就是已經離職或結束的，不能寫成「目前」在那裡任職或進行中；結束時間寫 Present、至今的才是目前的。`;
  const memory = memoryBlock(await loadMemory(params.supabase ?? createServiceClient(), params.userId));
  return { ...params, systemPrompt: [params.systemPrompt, dateBlock, memory].filter(Boolean).join("\n\n") };
}

async function callLocalCli(params: AskClaudeParams): Promise<AskClaudeResult> {
  const args = [
    "--print",
    "--output-format",
    "json",
    "--model",
    modelFor(params.feature),
    "--tools",
    "",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--system-prompt",
    params.systemPrompt,
    "--max-budget-usd",
    "2",
    "--effort",
    params.effort ?? "medium",
  ];

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("claude", args, {
      cwd: tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", (e) => reject(new Error(`無法啟動 claude CLI：${e.message}`)));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(cliErrorMessage(code, out, err)));
      } else {
        resolve(out);
      }
    });

    child.stdin.write(params.userPrompt);
    child.stdin.end();
  });

  const parsed = JSON.parse(stdout);

  if (parsed.is_error) {
    throw new Error(cliErrorMessage(0, stdout, ""));
  }

  return {
    text: String(parsed.result ?? ""),
    provider: "local-cli",
    // CLI 會自動用 prompt cache，input_tokens 只算沒命中快取的那一點點（以前紀錄裡幾乎都是 2），
    // 要加上讀快取、寫快取的量才是這次真正送進去的 input。成本直接用 CLI 算好的 total_cost_usd。
    inputTokens:
      (parsed.usage?.input_tokens ?? 0) +
      (parsed.usage?.cache_read_input_tokens ?? 0) +
      (parsed.usage?.cache_creation_input_tokens ?? 0),
    outputTokens: parsed.usage?.output_tokens ?? 0,
    estimatedCostUsd:
      typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : null,
  };
}

/**
 * CLI 失敗時給使用者看的訊息：CLI 會把錯誤包在一整包 JSON 裡，以前整包丟到畫面上，重要的那句看不到（2026-12-15 Z 回報）。
 * 只取出 CLI 自己的說明；訂閱用量到上限、登入過期這兩種常見的，直接講要怎麼辦。
 */
function cliErrorMessage(code: number | null, out: string, err: string): string {
  let detail = (err || out).trim();
  let status: unknown;
  try {
    const parsed = JSON.parse(out);
    if (typeof parsed.result === "string" && parsed.result) detail = parsed.result;
    status = parsed.api_error_status;
  } catch {
    // 不是 JSON（例如 CLI 沒裝好），用原本的輸出
  }
  if (status === 429 || /usage limit|hit your .*limit/i.test(detail)) {
    const reset = detail.match(/resets? ([^(·]+?)\s*(\(|$)/i)?.[1]?.trim();
    return `Claude 訂閱的用量到上限了${reset ? `，${reset}（台北時間）重置後再試` : "，等額度重置後再試"}。（${detail}）`;
  }
  if (status === 401 || /log ?in|authenticat|credential/i.test(detail)) {
    return `Claude CLI 沒有登入或登入過期，請在終端機執行 claude 重新登入後再試。（${detail}）`;
  }
  return `claude CLI 執行失敗${code ? `（結束碼 ${code}）` : ""}：${detail.slice(0, 500)}`;
}

async function callApi(params: AskClaudeParams): Promise<AskClaudeResult> {
  const maxTokens = params.maxTokens ?? DEFAULT_MAX_TOKENS;

  let apiKey = process.env.ANTHROPIC_API_KEY;

  if (params.supabase) {
    const { data } = await params.supabase.rpc("get_user_anthropic_key");
    if (typeof data === "string" && data.length > 0) {
      apiKey = data;
    }
  }

  if (!apiKey) {
    throw new Error(
      "沒有可用的 Anthropic API Key（共用 ANTHROPIC_API_KEY 未設定，使用者也沒有自己綁定）",
    );
  }

  const client = new Anthropic({ apiKey });

  // 用串流再等完整結果：加上思考的空間後 max_tokens 變大，不用串流的話 SDK 會因為可能超過 10 分鐘而拒絕送出。
  // fallbacks: "default"：Opus 5.5 偶爾會誤判內容而拒答（refusal），這時 API 會自動換一個模型重跑同一個請求。
  const response = await client.beta.messages
    .stream({
      model: modelFor(params.feature),
      max_tokens: maxTokens + THINKING_HEADROOM_TOKENS,
      system: params.systemPrompt,
      messages: [{ role: "user", content: params.userPrompt }],
      output_config: { effort: params.effort ?? "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    })
    .finalMessage();

  if (response.stop_reason === "refusal") {
    throw new Error("AI 拒絕回答這次的內容，請調整後再試一次");
  }

  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("");

  return {
    text,
    provider: "api",
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    estimatedCostUsd: estimateCostUsd(
      modelFor(params.feature),
      response.usage.input_tokens,
      response.usage.output_tokens,
    ),
  };
}

function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number | null {
  const price = PRICE_PER_MTOK[model];
  if (!price) return null;
  return (inputTokens / 1_000_000) * price.input + (outputTokens / 1_000_000) * price.output;
}

async function logUsage(
  userId: string,
  feature: string,
  result: AskClaudeResult,
): Promise<void> {
  try {
    const service = createServiceClient();
    await service.from("ai_usage_log").insert({
      user_id: userId,
      provider: result.provider,
      feature,
      input_tokens: result.inputTokens,
      output_tokens: result.outputTokens,
      estimated_cost_usd: result.estimatedCostUsd,
    });
  } catch {
    // 記錄用量失敗不該讓生成流程掛掉，安靜失敗即可
  }
}
