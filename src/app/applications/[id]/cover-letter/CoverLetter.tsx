"use client";

import { LangSwitch } from "@/app/LangSwitch";
import { ConfirmDialog } from "@/app/ConfirmDialog";
import { ProgressBar, Spinner, useEstimatedProgress } from "@/app/ProgressBar";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  generateCoverLetterAction,
  recheckWithCoverLetterAction,
  addToCoverLetterAction,
  autoSaveCoverLetterAction,
  finalizeCoverLetterAction,
  reopenCoverLetterAction,
  proofreadLetterAction,
  dismissProofreadAction,
} from "../actions";
import { ProofreadPanel } from "../ProofreadPanel";
import { scrollToFirstMark } from "../ProofreadMarks";
import {
  applyToText,
  issuesForCard,
  nextCardKey,
  proofreadCardKeys,
  type ProofreadIssue,
} from "@/lib/resumes/proofreadTypes";
import { coveredByResume } from "@/lib/resumes/atsScore";
import { JdChecklist } from "../JdChecklist";
import type { GeneratedResume } from "@/lib/resumes/generateResume";
import { JdFitScore } from "../JdFitScore";
import { StatusMessage } from "@/app/StatusMessage";
import { useFlash } from "@/app/useFlash";
import { CheckIcon, RedoIcon, UndoIcon } from "@/app/icons";
import { useAutoSave } from "@/app/useAutoSave";
import { SaveStatus } from "@/app/SaveStatus";
import { useUndoShortcuts } from "@/app/useUndoShortcuts";
import { CoverLetterChatPanel } from "./CoverLetterChatPanel";
import { LENGTH_TOLERANCE, LETTER_LENGTH_UNIT, letterLength, withoutContactLine } from "@/lib/text/letterLength";
import { LetterEditor } from "./LetterEditor";
import {
  CoverLetterOptionsFields,
  choiceInvalid,
  choiceWordLimits,
  initialChoice,
  type CoverLetterChoice,
} from "./CoverLetterOptions";

type ChecklistMap = Record<string, GeneratedResume["jd_match_checklist"]>;
/** 上一步／下一步記的一份：整份信（所有語言）跟當時右欄的比對結果。 */
type Revision = { draft: Record<string, string>; checklist: ChecklistMap };
const UNDO_LIMIT = 30;
type Busy = "generate" | "recheck" | "add" | "save" | "finalize" | "reopen" | "proofread";

interface CoverLetterProps {
  applicationId: string;
  resumeLanguages: string[];
  initialCoverLetterLanguages: string[];
  initialDraft: Record<string, string> | null;
  /** 履歷頁的 JD 條件清單（key 是履歷語言），求職信還沒比對過時先用它、只算履歷寫到的。 */
  resumeChecklist: ChecklistMap;
  /** 求職信比對過的結果（履歷＋求職信合起來，key 是求職信語言）。 */
  initialLetterChecklist: ChecklistMap;
  initialCompleted: boolean;
  /** 從履歷頁的視窗按確定跳過來時帶的選項（?generate=zh,en&limit_zh=400&research=1），一進來就自動開始生成
   * （已經有舊的求職信也會重新生成，使用者在履歷頁已經選過「依新履歷重新生成」）。 */
  autoGenerate: AutoGenerate | null;
  /** 有設 FIRECRAWL_API_KEY 才能在寫求職信前先研究公司。 */
  researchAvailable: boolean;
  /** 署名下面的聯絡方式那一行（key 是語言）：字數不算它，「複製（不含聯絡方式）」會拿掉它。 */
  contactLines: Record<string, string>;
  /** 記下來的字數上限（key 是語言，migration 0013）：生成時填的、或跟 AI 聊講的數字。 */
  initialWordLimits: Record<string, number>;
  /** 流程步驟列，放在左欄最上面，跟信紙同寬。 */
  stepBar: ReactNode;
}

export interface AutoGenerate {
  languages: string[];
  wordLimits: Record<string, number>;
  research: boolean;
}

const LANG_LABEL: Record<string, string> = { en: "英文", zh: "中文" };

// 求職信頁：跟履歷頁同一套版面。左欄工具列 + A4 信紙（直接在信紙上編輯），右欄 JD 符合度清單。
export function CoverLetter({
  applicationId,
  resumeLanguages,
  initialCoverLetterLanguages,
  initialDraft,
  resumeChecklist,
  initialLetterChecklist,
  initialCompleted,
  autoGenerate,
  researchAvailable,
  contactLines,
  initialWordLimits,
  stepBar,
}: CoverLetterProps) {
  const router = useRouter();
  const pathname = usePathname();
  // 還沒有求職信時，頁面上直接選語言、字數上限、要不要研究公司。
  const [choice, setChoice] = useState<CoverLetterChoice>(() =>
    initialChoice(
      autoGenerate
        ? autoGenerate.languages
        : initialCoverLetterLanguages.length > 0
          ? initialCoverLetterLanguages
          : resumeLanguages,
      researchAvailable,
    ),
  );
  const selectedLangs = choice.languages;
  const [draft, setDraft] = useState<Record<string, string> | null>(initialDraft);
  const [wordLimits, setWordLimits] = useState<Record<string, number>>(initialWordLimits);
  /** AI 回覆晚到時要讀最新的草稿：等的時候可能切到另一個語言改了信，不能用送出當下閉包裡的 draft 蓋掉。 */
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const [letterChecklist, setLetterChecklist] = useState<ChecklistMap>(initialLetterChecklist);
  const checklistRef = useRef(letterChecklist);
  useLayoutEffect(() => {
    checklistRef.current = letterChecklist;
  }, [letterChecklist]);
  const [completed, setCompleted] = useState(initialCompleted);
  const [activeLang, setActiveLang] = useState(
    initialDraft ? (Object.keys(initialDraft)[0] ?? selectedLangs[0]) : selectedLangs[0],
  );
  const [message, setMessage] = useState<string | null>(null);
  // 重新比對、複製這種簡短確認不進訊息列，按鈕本身變「✓ 已比對」2 秒（見 useFlash）。
  const { flashed, flash } = useFlash();
  const [busy, setBusy] = useState<Busy | null>(null);
  const isPending = busy !== null;

  const langCount = Math.max(1, selectedLangs.length);
  const [researching, setResearching] = useState(false);
  // JD 裡找不到填的公司名稱：可能 JD 貼錯，醒目提醒（不是一般的小字訊息）。
  // 這次生成參考了哪些公司網頁（列出來讓使用者自己確認查的是不是對的公司）。
  const [researchSources, setResearchSources] = useState<string[]>([]);
  // 「跟 AI 聊」面板：浮在右下角，邊聊邊看信。
  const [chatOpen, setChatOpen] = useState(false);
  // 「校稿」的建議清單：記下是哪個語言的，切到別的語言就不顯示。校稿時取代右欄的 JD 條件對照，跟「跟 AI 聊」不同時開。
  // active 是被點選的那張卡（見 proofreadCardKeys），信紙上會標出它要改哪裡。
  const [proofread, setProofread] = useState<{ lang: string; issues: ProofreadIssue[]; active: string | null } | null>(null);
  // 上一步／下一步：跟履歷頁一樣最多記 30 步（2026-12-14 Z 回報：以前只記一步，AI 改完就回不到更早的版本，
  // 自己打字後連那一步也沒了）。每次 AI 改、重新產生、套用校稿、補充都記一步；自己打字從開始打到離開信紙算一步。
  // 退回時信跟右欄比對結果一起換回去。紀錄只存在這次開著的頁面，重新整理就清空。
  const [past, setPast] = useState<Revision[]>([]);
  const [future, setFuture] = useState<Revision[]>([]);
  // 正在打字：打第一個字時先把打字前的信記進上一步，離開信紙（或做了別的動作）才算打完。
  const [typing, setTyping] = useState(false);
  /** 內容要變動前呼叫：現在這份記進上一步，下一步的紀錄作廢。 */
  const remember = (snapshot: Revision | null) => {
    if (!snapshot) return;
    setPast((p) => [...p.slice(-(UNDO_LIMIT - 1)), snapshot]);
    setFuture([]);
  };
  // 「重新產生」視窗：跟第一次產生一樣選語言、字數上限、要不要研究公司。
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  // 「補充進求職信」：記下第一次補充前的信（每個語言），跟現在的信比對，新加的字標綠底；只標最新一次，下一個動作就清掉（見 startAction）。
  const [addedBase, setAddedBase] = useState<Record<string, string>>({});
  // 生成完會接著比對職缺符合度，多抓 20 秒。
  const generateProgress = useEstimatedProgress(busy === "generate", 30000 * langCount + 20000 + (researching ? 15000 : 0));
  const recheckProgress = useEstimatedProgress(busy === "recheck", 20000);
  // 補完會立刻比對一次（沒過再補、再比一次），比單純補充多抓一倍時間。
  const addProgress = useEstimatedProgress(busy === "add", 50000);
  const proofreadProgress = useEstimatedProgress(busy === "proofread", 40000);

  async function run(kind: Busy, fn: () => Promise<void>) {
    setBusy(kind);
    try {
      // 還沒存的修改先存完：重新比對、補充、定案會用到資料庫裡的信，也避免晚到的存檔蓋掉 AI 剛寫好的信。
      await autosave.flush();
      await fn();
    } catch (e) {
      setMessage(`錯誤：${e instanceof Error ? e.message : "發生錯誤，請再試一次"}`);
    } finally {
      setBusy(null);
    }
  }

  // 綠底只標最新一次補充或跟 AI 聊改到的字：任何下一個動作（補充、跟 AI 聊、復原、重新比對、重新產生、儲存、定案、自己打字）都先清掉，
  // 不然兩次補充的綠底疊在一起，分不出哪些是這次加的（2026-10-27 Z 要求）。
  const clearHighlight = () => setAddedBase((prev) => (Object.keys(prev).length > 0 ? {} : prev));
  function startAction() {
    setMessage(null);
    clearHighlight();
    setTyping(false);
  }

  function handleGenerate(options: AutoGenerate) {
    // 重新產生時記下舊的那封，產生完可以按「上一步」拿回來。
    const previous = draft ? { draft, checklist: letterChecklist } : null;
    startAction();
    setResearching(options.research);
    void run("generate", async () => {
      const result = await generateCoverLetterAction(applicationId, options.languages, {
        wordLimits: options.wordLimits,
        research: options.research,
      });
      if (result.error || !result.data) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      setDraft(result.data.cover_letter_draft);
      setWordLimits(result.data.wordLimits);
      remember(previous);
      // 信換了，上一封信的比對結果不適用。
      setLetterChecklist({});
      setActiveLang(options.languages[0]);
      const { researchSources: sources, companyMismatch } = result.data;
      setResearchSources(sources ?? []);
      // JD 沒寫公司名稱：併進生成完成的訊息，看完按 × 就沒了（2026-10-27 Z 要求，以前是一直掛在信紙上方的黃色提示）。
      const companyNote = companyMismatch
        ? `。JD 裡沒寫公司名稱，信是照你填的「${companyMismatch}」寫的${sources && sources.length > 0 ? "，公司資料也是用這個名稱查的" : ""}，請確認公司是對的`
        : "";
      // 生成成功本身不顯示訊息（信出現在信紙上就是回饋，2026-10-27 Z 要求，跟履歷頁一樣），
      // 只在有要使用者注意的事時才說：查不到公司資料、JD 沒寫公司名稱、重新產生可以退回上一版、比對失敗。
      const noResearch = sources !== null && sources.length === 0 ? "查不到這間公司的具體資料，應徵動機改用職位內容來寫" : "";
      // 生成完直接比對一次，右欄才看得到信補上了哪些條件（以前要自己按「重新比對」，沒按就只顯示履歷的結果）。
      // 之後手動改信、跟 AI 聊改過，還是按「重新比對」更新。
      const recheck = await recheckWithCoverLetterAction(applicationId, result.data.cover_letter_draft);
      if (recheck.error || !recheck.data) {
        setMessage(`求職信生成完成，但比對職缺符合度失敗：${recheck.error ?? "請按「重新比對」再試一次"}${companyNote}`);
        return;
      }
      setLetterChecklist(recheck.data.cover_letter_checklist);
      // AI 改了 2 次還是不在目標範圍：講清楚太長或太短多少，讓使用者自己改或叫 AI 再改。
      const overNote = Object.entries(result.data.offTarget)
        .map(([lang, { length, min, max }]) =>
          length > max
            ? `${LANG_LABEL[lang] ?? lang}版共 ${length} 字，超過上限 ${max} 字 ${length - max} 字，可以自己刪減或用「跟 AI 聊」再縮`
            : `${LANG_LABEL[lang] ?? lang}版共 ${length} 字，比目標 ${min}～${max} 字少 ${min - length} 字（資料裡能寫的事實可能不夠），可以用「跟 AI 聊」叫它補哪一段`,
        )
        .join("。");
      const notes = [overNote, previous ? "已重新產生，不滿意可以按「上一步」" : "", noResearch, companyNote.replace(/^。/, "")].filter(Boolean);
      if (notes.length > 0) setMessage(notes.join("。"));
    });
  }

  // 全部自動存檔，沒有「儲存」按鈕（2026-10-28 Z 同意）：自己打字改的停 1 秒存，補充、跟 AI 聊、上一步這種一次換掉的馬上存。
  // 工具列左邊顯示存檔狀態，存失敗可以按「重試」。
  const saveLetter = useCallback(
    (v: { draft: Record<string, string>; checklist?: ChecklistMap; checkedLangs?: string[] }) =>
      autoSaveCoverLetterAction(applicationId, v.draft, v.checklist, v.checkedLangs),
    [applicationId],
  );
  const autosave = useAutoSave(saveLetter);
  /** 馬上存；回傳要接在訊息後面的字（存成功不用多說，工具列左邊會顯示「已自動儲存」）。 */
  async function autoSave(next: Record<string, string>, checklist?: ChecklistMap, checkedLangs?: string[]) {
    const ok = await autosave.saveNow({ draft: next, checklist, checkedLangs });
    return ok ? "" : "，但自動儲存失敗，請按左上的「重試」";
  }

  // 「跟 AI 聊」改好的信換進草稿並自動存檔，改到的字標綠底，記下改之前的那一版，可以按「上一步」拿回來。
  function applyChatRevision(lang: string, next: string, wordLimit: number | null) {
    const draft = draftRef.current;
    const letterChecklist = checklistRef.current;
    if (!draft) return;
    setWordLimits((prev) => {
      const { [lang]: _old, ...rest } = prev; // eslint-disable-line @typescript-eslint/no-unused-vars
      return wordLimit ? { ...rest, [lang]: wordLimit } : rest;
    });
    const nextDraft = { ...draft, [lang]: next };
    startAction();
    // AI 改到的字也標綠底，一樣下一個動作就清掉。
    setAddedBase({ [lang]: draft[lang] ?? "" });
    remember({ draft, checklist: letterChecklist });
    setDraft(nextDraft);
    // 這個語言的校稿建議是照改之前的信給的，改完就不準了。
    setProofread((p) => (p && p.lang === lang ? null : p));
    void run("save", async () => {
      const saved = await autoSave(nextDraft);
      setMessage(`AI 改好了${saved}；不滿意可以按「上一步」`);
    });
  }

  // 上一步／下一步：信跟右欄對照一起換回去，也自動存檔。畫面上的信換掉就是回饋，不另外顯示訊息（存失敗才會說）。
  // 在背景存、不鎖按鈕，可以連續點（2026-12-14 Z 要求）；存檔會排隊一個接一個存，最後存進去的一定是畫面上這一版。
  function swapRevision(target: Revision) {
    startAction();
    setDraft(target.draft);
    setLetterChecklist(target.checklist);
    if (!(activeLang in target.draft)) setActiveLang(Object.keys(target.draft)[0]);
    void autoSave(target.draft, target.checklist).then((saved) => {
      if (saved) setMessage(saved.replace(/^，但/, ""));
    });
  }

  function undoRevision() {
    const previous = past[past.length - 1];
    if (!previous || !draft) return;
    setPast(past.slice(0, -1));
    setFuture((f) => [...f, { draft, checklist: letterChecklist }]);
    swapRevision(previous);
  }

  function redoRevision() {
    const next = future[future.length - 1];
    if (!next || !draft) return;
    setFuture(future.slice(0, -1));
    setPast((p) => [...p.slice(-(UNDO_LIMIT - 1)), { draft, checklist: letterChecklist }]);
    swapRevision(next);
  }

  // Cmd/Ctrl + Z 上一步、Shift + Cmd/Ctrl + Z 下一步（正在信紙上打字時先退打的字，跟履歷頁一樣）。
  useUndoShortcuts({ undo: undoRevision, redo: redoRevision, enabled: !completed && !isPending });

  // 從履歷頁帶 ?generate= 過來：一進來就開始生成，並把網址上的參數拿掉，重新整理才不會再生成一次。
  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || !autoGenerate) return;
    autoStarted.current = true;
    // 用瀏覽器原生的 replaceState：router.replace 碰上馬上開始的生成請求會沒生效，網址留著參數，重新整理就會再生成一次。
    window.history.replaceState(null, "", pathname);
    handleGenerate(autoGenerate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleProofread() {
    if (!draft) return;
    const lang = activeLang;
    startAction();
    // 「跟 AI 聊」不跟著關，只有使用者按 × 才關（2026-11-04 Z）。
    setProofread(null);
    void run("proofread", async () => {
      const result = await proofreadLetterAction(applicationId, lang, draft[lang] ?? "");
      if (result.error || !result.issues) {
        setMessage(`錯誤：${result.error ?? "校稿失敗，請再試一次"}`);
        return;
      }
      if (result.issues.length === 0) {
        setMessage("校稿完成，沒發現問題");
        return;
      }
      setProofread({ lang, issues: result.issues, active: proofreadCardKeys(result.issues)[0] ?? null });
      scrollToFirstMark();
    });
  }

  /** 點選一張建議卡：信紙捲到它要改的地方。 */
  function activateProofread(key: string) {
    setProofread((p) => (p ? { ...p, active: key } : p));
    scrollToFirstMark();
  }

  /** 處理掉一張卡（套用或略過）：從清單拿掉，選下一張；最後一張處理完就關掉、換回 JD 條件對照。 */
  function dropProofreadCard(key: string) {
    if (!proofread) return;
    const before = proofreadCardKeys(proofread.issues);
    const done = new Set(issuesForCard(proofread.issues, key).map((i) => i.id));
    const issues = proofread.issues.filter((i) => !done.has(i.id));
    if (issues.length === 0) {
      setProofread(null);
      return;
    }
    setProofread({ ...proofread, issues, active: nextCardKey(before, key, proofreadCardKeys(issues)) });
    scrollToFirstMark();
  }

  /** 按「略過」「知道了」：記下來（之後校稿不再列），再從清單拿掉。 */
  function skipProofread(key: string) {
    if (!proofread) return;
    const picked = issuesForCard(proofread.issues, key).map((i) => ({ category: i.category, quote: i.quote }));
    void dismissProofreadAction(applicationId, "letter", proofread.lang, picked);
    dropProofreadCard(key);
  }

  // 套用一張卡的校稿建議（格式卡一次好幾項）：改到的字標綠底（只標這一次）、可以按「上一步」、自動存檔。
  // 原文已經被改掉的項目略過。
  function applyProofread(key: string) {
    if (!draft || !proofread) return;
    const lang = proofread.lang;
    const before = draft[lang] ?? "";
    const picked = issuesForCard(proofread.issues, key);
    dropProofreadCard(key);
    let next = before;
    let missed = 0;
    for (const issue of picked) {
      const applied = applyToText(next, issue);
      if (applied !== null) next = applied;
      else missed++;
    }
    startAction();
    if (missed === picked.length) {
      setMessage("這段已經改過了，找不到原文，略過這一項");
      return;
    }
    const nextDraft = { ...draft, [lang]: next };
    remember({ draft, checklist: letterChecklist });
    setDraft(nextDraft);
    setAddedBase({ [lang]: before });
    void run("save", async () => {
      const saved = await autoSave(nextDraft);
      setMessage(
        `已套用${picked.length > 1 ? ` ${picked.length - missed} 處` : ""}校稿建議${saved}；不滿意可以按「上一步」${missed > 0 ? `（${missed} 處原文已經改過，略過）` : ""}`,
      );
    });
  }

  function handleRecheck() {
    if (!draft) return;
    startAction();
    void run("recheck", async () => {
      const result = await recheckWithCoverLetterAction(applicationId, draft);
      if (result.error || !result.data) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      setLetterChecklist(result.data.cover_letter_checklist);
      flash("recheck");
    });
  }

  // 「補充進求職信」：使用者勾了就等於確認自己具備，AI 每項都補（找不到事實的寫成能力陳述）；補上的條件右欄直接標成已寫到。
  function handleAddToLetter(items: GeneratedResume["jd_match_checklist"]) {
    if (!draft) return;
    const lang = activeLang;
    const before = draft[lang] ?? "";
    startAction();
    void run("add", async () => {
      const result = await addToCoverLetterAction(
        applicationId,
        lang,
        before,
        items.map((i) => ({ item: i.item, kind: i.kind ?? "requirement", partial: !!i.partial, gap: i.partial ? (i.gap ?? null) : null })),
      );
      if (result.error || !result.letter) {
        setMessage(`錯誤：${result.error ?? "補充失敗，請再試一次"}`);
        return;
      }
      const added = result.added ?? [];
      const failed = result.failed ?? [];
      if (result.letter === before) {
        setMessage(
          failed.length > 0
            ? `沒有補進任何條件：${failed.map((f) => `「${f.item}」${f.reason}`).join("；")}`
            : "沒有補進任何條件",
        );
        return;
      }
      // 右欄直接換成伺服器照這封新信比對的結果（跟「重新比對」同一套標準），一起存；
      // 之後信沒改就按「重新比對」會沿用，改了信重新比對，標準也一樣。
      const nextDraft = { ...draft, [lang]: result.letter };
      const nextChecklist = result.checklist ? { ...letterChecklist, [lang]: result.checklist } : letterChecklist;
      remember({ draft, checklist: letterChecklist });
      setDraft(nextDraft);
      setAddedBase({ [lang]: before });
      setLetterChecklist(nextChecklist);
      const saved = await autoSave(nextDraft, nextChecklist, result.checklist ? [lang] : []);
      const noExample = result.noExample?.length ?? 0;
      // 補充不會為了字數去縮別的段落（補充只動要補的句子），超過上限就提醒。
      const addedLength = letterLength(withoutContactLine(result.letter, contactLines[lang] ?? ""));
      const limit = wordLimits[lang];
      setMessage(
        [
          added.length > 0 ? `已補進 ${added.length} 項並通過比對${saved}` : `信改了，但補的項目都沒通過比對${saved}`,
          noExample > 0 && `其中 ${noExample} 項沒有具體事例，寫成能力陳述，有實例可以用「跟 AI 聊」補`,
          failed.length > 0 &&
            `${failed.map((f) => `「${f.item}」`).join("、")}補了兩次還是沒通過比對（${failed.map((f) => f.reason).filter(Boolean).join("；")}）`,
          `新加的字標成綠底，不滿意可以按「上一步」`,
          limit && addedLength > limit && `補完共 ${addedLength} 字，超過上限 ${limit} 字，可以用「跟 AI 聊」說「再短一點」`,
        ]
          .filter(Boolean)
          .join("，"),
      );
    });
  }

  function handleFinalize() {
    if (!draft) return;
    startAction();
    void run("finalize", async () => {
      const result = await finalizeCoverLetterAction(applicationId, draft);
      if (result.error) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      setCompleted(true);
      setMessage("已定案");
      // 讓標題列的步驟列更新到「完成」。
      router.refresh();
    });
  }

  function handleReopen() {
    startAction();
    void run("reopen", async () => {
      const result = await reopenCoverLetterAction(applicationId);
      if (result.error) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      setCompleted(false);
      setMessage("已回到編輯，改完記得重新定案");
      // 步驟列的「完成」要拿掉打勾。
      router.refresh();
    });
  }

  function handleCopy(text: string, key = "copy") {
    navigator.clipboard.writeText(text).then(
      () => flash(key),
      () => setMessage("錯誤：複製失敗，請直接選取信的內容複製"),
    );
  }

  const draftLangs = draft ? selectedLangs.filter((l) => l in draft) : [];
  const chatLangs = draft ? (draftLangs.length > 0 ? draftLangs : Object.keys(draft)) : [];
  // 校稿：右欄換成建議清單，信紙標出被點選的那張卡要改哪裡。
  const showProofread = proofread !== null && proofread.lang === activeLang && !completed && draft !== null;
  const letterText = draft?.[activeLang] ?? "";
  // 字數不算聯絡方式那一行（2026-11-04 Z：貼到 104 這類網站會拿掉它，算進去就跟網站對不上）。
  const contactLine = contactLines[activeLang] ?? "";
  const letterWithoutContact = withoutContactLine(letterText, contactLine);
  const hasContactLine = letterWithoutContact !== letterText;
  const currentLength = letterLength(letterWithoutContact);
  const currentLimit = wordLimits[activeLang];
  const overLimit = !!currentLimit && currentLength > currentLimit;
  const lengthLabel = `共 ${currentLength}${currentLimit ? `／${currentLimit}` : ""} ${LETTER_LENGTH_UNIT}${hasContactLine ? "（不含聯絡方式）" : ""}`;
  const checklistLang = resumeLanguages.includes(activeLang) ? activeLang : resumeLanguages[0];
  // 這封信比對過就用比對結果；還沒比對過，先顯示履歷本身寫到的。
  const checklistItems =
    letterChecklist[activeLang] ??
    (resumeChecklist[checklistLang] ?? []).map((i) => ({
      ...i,
      covered: coveredByResume(i),
      source: coveredByResume(i) ? ("resume" as const) : null,
    }));

  return (
    <div className="canvas-layout">
      <div className="canvas-main">
        {stepBar}
        {draft && (
          <div className="canvas-bar">
            {/* 左邊：語言、字數、上一步／下一步、存檔狀態，跟履歷頁一樣（2026-10-28）。 */}
            <div className="canvas-bar-start">
              <LangSwitch
                options={(draftLangs.length > 0 ? draftLangs : Object.keys(draft)).map((lang) => ({
                  value: lang,
                  label: LANG_LABEL[lang] ?? lang,
                }))}
                value={activeLang}
                onChange={setActiveLang}
              />
              <span
                className={`letter-length ${overLimit ? "letter-length--over" : ""}`}
                title={currentLimit ? `字數 ${currentLimit} 字（目標 ${Math.max(0, currentLimit - LENGTH_TOLERANCE)}～${currentLimit} 字）${overLimit ? `，超過 ${currentLength - currentLimit} 字` : ""}` : undefined}
              >
                {lengthLabel}
              </span>
              {!completed && (
                <div className="canvas-history">
                  <button
                    type="button"
                    className="icon-btn canvas-history-btn"
                    onClick={undoRevision}
                    disabled={isPending || past.length === 0}
                    title="上一步（⌘Z／Ctrl+Z）"
                    aria-label="上一步"
                  >
                    <UndoIcon />
                  </button>
                  <button
                    type="button"
                    className="icon-btn canvas-history-btn"
                    onClick={redoRevision}
                    disabled={isPending || future.length === 0}
                    title="下一步（⇧⌘Z／Shift+Ctrl+Z）"
                    aria-label="下一步"
                  >
                    <RedoIcon />
                  </button>
                </div>
              )}
              {!completed && <SaveStatus state={autosave.state} error={autosave.error} onRetry={() => void autosave.retry()} />}
            </div>
            <div className="canvas-bar-actions">
              {!completed ? (
                <>
                  {/* 跟履歷頁一樣四顆：跟 AI 聊、重新產生、校稿、主要按鈕「定案」在最右邊（2026-10-28 Z 同意）。
                      存檔改成自動、上一步在左邊，重新比對移到右欄 JD 條件對照卡片上。 */}
                  <button
                    type="button"
                    onClick={() => {
                      setChatOpen((v) => !v);
                      setProofread(null);
                    }}
                    disabled={isPending && !chatOpen}
                    className="btn btn-secondary"
                  >
                    跟 AI 聊
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRegenerate(true)}
                    disabled={isPending}
                    className="btn btn-secondary"
                  >
                    重新產生
                  </button>
                  <button type="button" onClick={handleProofread} disabled={isPending} className="btn btn-secondary">
                    {busy === "proofread" && <Spinner />}
                    校稿
                  </button>
                  <button type="button" onClick={handleFinalize} disabled={isPending} className="btn btn-primary">
                    {busy === "finalize" && <Spinner />}
                    定案
                  </button>
                </>
              ) : (
                <>
                  <button type="button" onClick={handleReopen} disabled={isPending} className="btn btn-secondary">
                    {busy === "reopen" && <Spinner />}
                    編輯
                  </button>
                  <Link href="/" className="btn btn-secondary">
                    回首頁
                  </Link>
                  {/* 貼到求職網站用：網站本身有聯絡資料欄位，不用再附聯絡方式那一行。 */}
                  {hasContactLine && (
                    <button type="button" onClick={() => handleCopy(letterWithoutContact, "copy-plain")} className="btn btn-secondary">
                      {flashed === "copy-plain" ? (
                        <>
                          <CheckIcon /> 已複製
                        </>
                      ) : (
                        "複製（不含聯絡方式）"
                      )}
                    </button>
                  )}
                  <button type="button" onClick={() => handleCopy(draft[activeLang] ?? "")} className="btn btn-primary">
                    {flashed === "copy" ? (
                      <>
                        <CheckIcon /> 已複製
                      </>
                    ) : (
                      "複製求職信"
                    )}
                  </button>
                </>
              )}
            </div>
          </div>
        )}
        {draft && <StatusMessage message={message} onClose={() => setMessage(null)} />}

        {draft && generateProgress !== null && (
          <ProgressBar value={generateProgress} label="AI 正在依履歷跟 JD 重新寫求職信…" />
        )}
        {recheckProgress !== null && (
          <ProgressBar value={recheckProgress} label="用履歷＋求職信重新比對 JD…" />
        )}
        {proofreadProgress !== null && (
          <ProgressBar value={proofreadProgress} label="校稿中：檢查錯字、文法，跟經歷資料庫對事實…" />
        )}
        {addProgress !== null && (
          <ProgressBar value={addProgress} label="補進求職信，補完立刻比對一次…" />
        )}

        {draft ? (
          <>
            <div className="letter-page">
              <LetterEditor
                label={`${LANG_LABEL[activeLang] ?? activeLang}求職信`}
                value={letterText}
                base={completed ? null : (addedBase[activeLang] ?? null)}
                readOnly={completed}
                marks={showProofread ? issuesForCard(proofread.issues, proofread.active) : undefined}
                committed={typing ? undefined : letterText}
                onChange={(text) => {
                  const next = { ...draft, [activeLang]: text };
                  if (!typing) {
                    remember({ draft, checklist: letterChecklist });
                    setTyping(true);
                  }
                  setDraft(next);
                  clearHighlight();
                  autosave.schedule({ draft: next });
                }}
                onBlur={() => setTyping(false)}
              />
            </div>
          </>
        ) : (
          <div className="letter-page letter-page--empty">
            {generateProgress !== null ? (
              <ProgressBar
                value={generateProgress}
                label={researching ? "先上網研究這間公司，再依履歷跟 JD 寫求職信…" : "AI 正在依履歷跟 JD 寫求職信…"}
              />
            ) : (
              <>
                <p className="text-body">選擇語言（可複選），需要的話設定字數。</p>
                <CoverLetterOptionsFields value={choice} onChange={setChoice} researchAvailable={researchAvailable} />
                <button
                  type="button"
                  onClick={() =>
                    handleGenerate({
                      languages: choice.languages,
                      wordLimits: choiceWordLimits(choice),
                      research: choice.research && researchAvailable,
                    })
                  }
                  disabled={isPending || choiceInvalid(choice)}
                  className="btn btn-primary"
                >
                  開始生成
                </button>
                {message && <p className="text-error">{message}</p>}
              </>
            )}
          </div>
        )}
      </div>

      <div className="canvas-sidebar canvas-sidebar--match">
        {showProofread ? (
          <ProofreadPanel
            issues={proofread.issues}
            activeKey={proofread.active}
            disabled={isPending}
            onActivate={activateProofread}
            onApply={applyProofread}
            onSkip={skipProofread}
            onClose={() => setProofread(null)}
          />
        ) : (
            <div className="card card--sm">
              {/* 「重新比對」放在卡片標題旁：它更新的就是這張卡（2026-10-28 從工具列移過來）。 */}
              <div className="card-heading-row">
                <h2 className="heading-card">JD 條件對照</h2>
                {!completed && draft && (
                  <button type="button" onClick={handleRecheck} disabled={isPending} className="btn btn-secondary btn--sm">
                    {busy === "recheck" && <Spinner />}
                    {flashed === "recheck" ? (
                      <>
                        <CheckIcon /> 已比對
                      </>
                    ) : (
                      "重新比對"
                    )}
                  </button>
                )}
              </div>
              <JdFitScore
                items={checklistItems.filter((i) => !i.invalid)}
                note={
                  <ul>
                    <li>履歷＋求職信合起來涵蓋的 JD 條件比例</li>
                    <li>軟實力、工作條件也算，這兩類靠求職信補</li>
                    <li>生成時會自動比對，之後改了信要按「重新比對」</li>
                    <li>信沒改，比對結果就不變</li>
                  </ul>
                }
              />
              <JdChecklist
                items={checklistItems}
                isCovered={(i) => i.covered}
                scope="letter"
                language={checklistLang}
                onAddToLetter={completed || isPending || !draft ? undefined : handleAddToLetter}
              />
              {researchSources.length > 0 && <ResearchSources urls={researchSources} />}
            </div>
        )}
      </div>

      {confirmRegenerate && (
        <ConfirmDialog
          title="重新產生求職信？"
          message="AI 會依履歷、經歷資料庫跟 JD 從頭寫一封新的，畫面上現在的信會被換掉，包括你手動改過的地方。產生完不滿意，可以按「上一步」拿回現在這一封。"
          confirmLabel="重新產生"
          tone="primary"
          confirmDisabled={choiceInvalid(choice)}
          onConfirm={() => {
            setConfirmRegenerate(false);
            handleGenerate({
              languages: choice.languages,
              wordLimits: choiceWordLimits(choice),
              research: choice.research && researchAvailable,
            });
          }}
          onCancel={() => setConfirmRegenerate(false)}
        >
          <CoverLetterOptionsFields value={choice} onChange={setChoice} researchAvailable={researchAvailable} />
        </ConfirmDialog>
      )}

      {/* 一個語言一段對話：每個語言各掛一個面板，切換語言只是藏起來，對話不會不見（2026-11-04 Z）。 */}
      {chatOpen &&
        !completed &&
        draft &&
        chatLangs.map((lang) => (
          <CoverLetterChatPanel
            key={lang}
            applicationId={applicationId}
            language={lang}
            letter={draft[lang] ?? ""}
            title={chatLangs.length > 1 ? `跟 AI 聊（${LANG_LABEL[lang] ?? lang}版）` : undefined}
            hidden={lang !== activeLang}
            onApply={(next, wordLimit) => applyChatRevision(lang, next, wordLimit)}
            onClose={() => setChatOpen(false)}
          />
        ))}
    </div>
  );
}

/**
 * 這次參考的公司網頁：整個框是一個下拉，箭頭在最右邊，點開才列出網址。
 * JD 沒寫公司名時用提醒框（請使用者確認公司），有寫就只是一般說明。
 */
/** 右欄最下面：這次生成參考的公司網頁，平常收起來，點開才看得到連結。 */
function ResearchSources({ urls }: { urls: string[] }) {
  return (
    <details className="research-sources">
      <summary className="research-sources-summary">
        <span>參考了 {urls.length} 個公司網頁</span>
        <span className="research-sources-arrow" aria-hidden="true" />
      </summary>
      <ul className="research-sources-list">
        {urls.map((url) => (
          <li key={url}>
            <a href={url} target="_blank" rel="noreferrer" className="research-sources-link">
              {url}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}
