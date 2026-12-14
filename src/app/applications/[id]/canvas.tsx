"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  generateAction,
  rescoreAction,
  answerWorkConditionAction,
  skipWorkConditionAction,
  saveDraftAction,
  finalizeResumeAction,
  reopenResumeAction,
  suggestTrimAction,
  autoFillLayoutAction,
  measureResumesAction,
  saveLayoutAction,
  proofreadResumeAction,
  dismissProofreadAction,
  syncResumeLanguageAction,
  type TrimSuggestion,
} from "./actions";
import { ProofreadPanel } from "./ProofreadPanel";
import { scrollToFirstMark } from "./ProofreadMarks";
import {
  applyToResume,
  issuesForCard,
  nextCardKey,
  proofreadCardKeys,
  resumeMarks,
  type ProofreadIssue,
} from "@/lib/resumes/proofreadTypes";
import { ConfirmDialog } from "@/app/ConfirmDialog";
import { ResumePageCanvas } from "./ResumePageCanvas";
import { TrimDialog, applyTrimSuggestions, findMinimalTrim } from "./TrimDialog";
import { LayoutMenu } from "@/app/LayoutMenu";
import {
  readLayoutSettings,
  resolveMetrics,
  type PdfFit,
  type ResumeLayoutSettings,
} from "@/lib/resumes/typography";
import { JdGapDialog } from "./JdGapDialog";
import { LangSwitch } from "@/app/LangSwitch";
import { ProgressBar, Spinner, useEstimatedProgress } from "@/app/ProgressBar";
import type { ChatRewrite, GeneratedResume } from "@/lib/resumes/generateResume";
import { hasRequiredContact, type ResumeContact } from "@/lib/resumes/contact";
import { ContactDialog } from "@/app/ContactForm";
import { CheckIcon, LinkIcon, UnlinkIcon, CloseIcon, RedoIcon, UndoIcon } from "@/app/icons";
import { useFlash } from "@/app/useFlash";
import { useAutoSave } from "@/app/useAutoSave";
import { SaveStatus } from "@/app/SaveStatus";
import { useUndoShortcuts } from "@/app/useUndoShortcuts";
import { SectionLabelsProvider, useSectionLabelsStore, type SectionLabelChange } from "@/app/SectionLabels";
import type { CustomSectionLabels } from "@/lib/resumes/sectionLabels";
import { computeAtsScore, coveredByResume } from "@/lib/resumes/atsScore";
import { JdChecklist } from "./JdChecklist";
import { StatusMessage } from "@/app/StatusMessage";
import { InfoTip } from "@/app/InfoTip";
import { ResumeChatPanel } from "./ResumeChatPanel";
import { normalize, splitList } from "@/lib/resumes/background";
import { updateBackgroundAction } from "@/app/experience/actions";
import { mergeResumeEdits } from "@/lib/resumes/mergeResume";
import {
  CoverLetterOptionsFields,
  choiceInvalid,
  choiceToQuery,
  initialChoice,
  type CoverLetterChoice,
} from "./cover-letter/CoverLetterOptions";

type ResumeMap = Record<string, GeneratedResume["resume"]>;
type ChecklistMap = Record<string, GeneratedResume["jd_match_checklist"]>;
type GapsMap = Record<string, string[]>;

interface CanvasProps {
  applicationId: string;
  languages: string[];
  initialDraft: ResumeMap | null;
  initialChecklist: ChecklistMap;
  initialAtsScore: number | null;
  initialGaps: GapsMap;
  initialFinalized: boolean;
  contact: ResumeContact;
  /** 求職信已經生成過：工具列的「寫求職信」直接跳過去，不再跳語言視窗。 */
  hasCoverLetter: boolean;
  /** 上次選過的求職信語言，沒有就用履歷的語言，當作語言視窗的預設勾選。 */
  initialCoverLetterLanguages: string[];
  /** 有設 FIRECRAWL_API_KEY 才能在寫求職信前先研究公司。 */
  researchAvailable: boolean;
  /** 流程步驟列，放在左欄最上面，跟 A4 同寬。 */
  stepBar: ReactNode;
  /** 使用者改過的區塊標題（全帳號共用）。 */
  initialSectionLabels: Record<"zh" | "en", CustomSectionLabels>;
  /** 從新增應徵按「下一步：生成履歷」過來（?generate=1）：一進來就開始生成。 */
  autoGenerate?: boolean;
}

type Resume = GeneratedResume["resume"];
type TrimPlan = { suggestions: TrimSuggestion[]; checked: boolean[] };

// 上一步／下一步最多記幾步。
const UNDO_LIMIT = 30;
/**
 * 上一步／下一步的一步：履歷內容記改之前的整份；區塊標題（全帳號共用、另外存）記改之前跟之後的字，
 * 退回時把標題存回去（2026-12-14 Z 要求：以前改了標題按上一步退不回來）。
 */
type HistoryStep = { kind: "resume"; draft: ResumeMap } | ({ kind: "label" } & SectionLabelChange);
// 取捨建議最多請 AI 補幾輪（一輪不夠塞回一頁才會補下一輪）。
const TRIM_MAX_ROUNDS = 3;
// 一個語言停止修改幾毫秒後，同步到另一個語言。
const SYNC_DELAY_MS = 3000;

// 「中英同步」開關記在這台瀏覽器（每份應徵各一個 key）。localStorage 不能用時記在記憶體，重新整理就回到預設開著。
// 用 useSyncExternalStore 讀：伺服器端一律當作開著，瀏覽器接手後才換成記下來的值，不會跟伺服器畫的對不上。
const SYNC_PREF_EVENT = "jobahn:resume-sync-pref";
const memorySyncOff = new Map<string, boolean>();
function readSyncOff(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return memorySyncOff.get(key) ?? false;
  }
}
function writeSyncOff(key: string, off: boolean) {
  memorySyncOff.set(key, off);
  try {
    if (off) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {
    // 存不了就只在這次開著的頁面有效。
  }
  window.dispatchEvent(new Event(SYNC_PREF_EVENT));
}
function subscribeSyncPref(onChange: () => void) {
  window.addEventListener(SYNC_PREF_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(SYNC_PREF_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** 只比內容，不比字級、間距（排版兩個語言各自調，不用同步）。 */
function sameContent(a?: Resume, b?: Resume): boolean {
  const key = (r?: Resume) => (r ? JSON.stringify({ ...r, layout: undefined }) : "");
  return key(a) === key(b);
}

/** 只差在標點、空白、大小寫、全半形：另一個語言不用跟著改，不用問 AI（以前交給 AI 判斷，AI 會把有實質修改的也當成這種）。 */
function sameWording(a?: Resume, b?: Resume): boolean {
  const key = (r?: Resume) =>
    r
      ? JSON.stringify({ ...r, layout: undefined }, (_, v) =>
          typeof v === "string" ? v.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "") : v,
        )
      : "";
  return key(a) === key(b);
}

type Busy = "generate" | "rescore" | "condition" | "finalize" | "reopen" | "trim" | "proofread" | "fill";

const LANG_LABEL: Record<string, string> = { en: "英文", zh: "中文" };

const ATS_BANDS = [
  { min: 85, max: 100, label: "優秀", desc: "幾乎沒有明顯缺口，可以直接投遞", dot: "ats-band-excellent", text: "ats-band-excellent" },
  { min: 70, max: 84, label: "良好", desc: "已經可以投遞，缺口項目有空再補強", dot: "ats-band-good", text: "ats-band-good" },
  { min: 50, max: 69, label: "及格邊緣", desc: "有明顯缺口，建議先補強再投遞", dot: "ats-band-borderline", text: "ats-band-borderline" },
  { min: 0, max: 49, label: "落差大", desc: "跟 JD 落差明顯，建議大幅修改後再投", dot: "ats-band-weak", text: "ats-band-weak" },
] as const;

function getAtsBand(score: number) {
  return ATS_BANDS.find((b) => score >= b.min && score <= b.max) ?? ATS_BANDS[ATS_BANDS.length - 1];
}

function AtsScoreLegend({ score }: { score: number | null }) {
  return (
    <div className="ats-scale">
      {/* 色條上的 ▼ 標出這份履歷的分數落在哪一段；下面的刻度是各段的起點。 */}
      <div className="ats-scale-track" style={score !== null ? ({ "--ats-score": `${score}%` } as CSSProperties) : undefined}>
        {score !== null && (
          <span className="ats-scale-marker" aria-hidden="true">
            <span className="ats-scale-marker-value">{score}</span>
            <span className="ats-scale-marker-arrow">▼</span>
          </span>
        )}
        <div className="ats-scale-bar">
          <div className="ats-scale-bar-segment ats-scale-bar-segment--weak" />
          <div className="ats-scale-bar-segment ats-scale-bar-segment--borderline" />
          <div className="ats-scale-bar-segment ats-scale-bar-segment--good" />
          <div className="ats-scale-bar-segment ats-scale-bar-segment--excellent" />
        </div>
        <div className="ats-scale-ticks" aria-hidden="true">
          <span className="ats-scale-tick ats-scale-tick--0">0</span>
          <span className="ats-scale-tick ats-scale-tick--50">50</span>
          <span className="ats-scale-tick ats-scale-tick--70">70</span>
          <span className="ats-scale-tick ats-scale-tick--85">85</span>
          <span className="ats-scale-tick ats-scale-tick--100">100</span>
        </div>
      </div>
    </div>
  );
}

/** 四段分數各代表什麼，直接顯示在分數下面；目前落在的那一段加粗、上色。分數怎麼算放在標題旁的 ⓘ。 */
function AtsScoreHelp({ score }: { score: number | null }) {
  const current = score !== null ? getAtsBand(score) : null;
  return (
    <>
      <ul className="ats-band-list">
        {ATS_BANDS.map((b) => (
          <li key={b.label} className={b === current ? `ats-band-list-item--current ${b.text}` : undefined}>
            <span className={`ats-scale-dot ${b.dot}`} />
            {b.min}–{b.max} 分・{b.label}：{b.desc}
          </li>
        ))}
      </ul>
    </>
  );
}

export function Canvas({
  applicationId,
  languages,
  initialDraft,
  initialChecklist,
  initialAtsScore,
  initialGaps,
  initialFinalized,
  contact: initialContact,
  hasCoverLetter,
  initialCoverLetterLanguages,
  researchAvailable,
  stepBar,
  initialSectionLabels,
  autoGenerate = false,
}: CanvasProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [draft, setDraft] = useState<ResumeMap | null>(initialDraft);
  /** 非同步回來的結果（例如聊天的背景檢查）要讀最新的草稿，不能用當時閉包裡的 draft。 */
  const draftRef = useRef(draft);
  /** 「跟 AI 聊」改完的寫法檢查還在背景跑：定案、校稿、重新產生要等它跑完（不然會定案到還沒檢查的內容）。 */
  // 每個語言一段對話，各自有背景檢查：任何一個還在跑就算在檢查。
  const [checkingLangs, setCheckingLangs] = useState<Record<string, boolean>>({});
  const chatChecking = Object.values(checkingLangs).some(Boolean);
  const chatCheckingRef = useRef(chatChecking);
  const chatCheckingHint = chatChecking ? "正在檢查跟 AI 聊改過的條目，幾秒後就能按" : undefined;
  const [checklist, setChecklist] = useState<ChecklistMap>(initialChecklist);
  const [atsScore, setAtsScore] = useState<number | null>(initialAtsScore);
  const [gaps, setGaps] = useState<GapsMap>(initialGaps);
  const [finalized, setFinalized] = useState(initialFinalized);
  const finalizedRef = useRef(finalized);
  const [confirmReopen, setConfirmReopen] = useState(false);
  const [activeLang, setActiveLang] = useState(languages[0]);
  const activeLangRef = useRef(activeLang);
  // 這幾個 ref 給非同步回來的結果讀最新的值。畫面更新完馬上同步（不能在 render 裡直接改 ref，React 會報錯）。
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  useLayoutEffect(() => {
    chatCheckingRef.current = chatChecking;
    finalizedRef.current = finalized;
    activeLangRef.current = activeLang;
  }, [chatChecking, finalized, activeLang]);
  const [message, setMessage] = useState<string | null>(null);
  // 訊息後面的動作按鈕，只在顯示的還是那則訊息時出現：其他動作換了訊息，按鈕就跟著消失。
  const [messageAction, setMessageAction] = useState<{ message: string; label: string; onClick: () => void } | null>(null);
  // 重新檢查評分這種簡短確認不進訊息列，按鈕本身變「✓ 已重新評分」2 秒（見 useFlash）。
  const { flashed, flash } = useFlash();
  // 記錄是哪個動作在跑，進度條的說明文字跟位置才對得上。
  const [busy, setBusy] = useState<Busy | null>(null);
  const isPending = busy !== null;
  const [gapDialog, setGapDialog] = useState<{ item: string; gap: string | null } | null>(null);
  const [coverLangDialog, setCoverLangDialog] = useState(false);
  const [contact, setContact] = useState<ResumeContact>(initialContact);
  // 履歷抬頭表單：generate = 第一次生成履歷前要先填；edit = 點畫布抬頭修改。
  const [contactDialog, setContactDialog] = useState<"generate" | "edit" | null>(null);
  // 一頁限制：用下載時同一套程式排 PDF 來量（measureResumesAction），不是量畫布，
  // 畫面大小、瀏覽器字型都不會影響結果。超出時可以請 AI 建議取捨，下載前也會提醒（不擋）。
  // 記下這次量的是哪一份內容，內容一變就知道結果過期了（顯示「計算中」）。
  const [fitState, setFitState] = useState<{ lang: string; resume: Resume; fit: PdfFit } | null>(null);
  const activeResume = draft?.[activeLang] ?? null;
  const fit = fitState?.lang === activeLang ? fitState.fit : null;
  const measuring = activeResume !== null && fitState?.resume !== activeResume;
  const overflowPt = fit?.overflowPt ?? 0;
  const linePt = resolveMetrics(activeLang, activeResume?.layout).line;
  const overflowLines = Math.ceil(overflowPt / linePt);
  // 使用者按掉超出一頁的警告時，記下當時超出多少；之後又變得更長才再跳出來。
  const [dismissedOverflowPt, setDismissedOverflowPt] = useState<number | null>(null);
  const showOverflowAlert = overflowPt > 0 && (dismissedOverflowPt === null || overflowPt > dismissedOverflowPt);
  const layoutSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [trimPlan, setTrimPlan] = useState<TrimPlan | null>(null);
  const [pendingDownload, setPendingDownload] = useState<string | null>(null);
  // 「上一步」：每次內容有變動前，先把整份草稿存一份；「下一步」：按了上一步之後可以再走回來，
  // 內容又有新的變動就清掉。
  const [past, setPast] = useState<HistoryStep[]>([]);
  const [future, setFuture] = useState<HistoryStep[]>([]);
  // 畫布是直接在 DOM 上編輯的（contentEditable），整份內容被換掉（上一步、套用取捨）時要重新掛載，
  // 畫面才會顯示新的內容。
  const [canvasVersion, setCanvasVersion] = useState(0);
  // 這筆已經有求職信時，按「寫求職信」先問要沿用還是依新履歷重新生成。
  const [coverChoiceDialog, setCoverChoiceDialog] = useState(false);
  // 「跟 AI 聊」面板：浮在右下角，邊聊邊看畫布。
  const [chatOpen, setChatOpen] = useState(false);
  // 「校稿」的建議清單：記下是哪個語言的，切到別的語言就不顯示。校稿時取代右欄的 JD 條件，跟「跟 AI 聊」不同時開。
  // active 是被點選的那張卡（見 proofreadCardKeys），畫布上會標出它要改哪裡。
  const [proofread, setProofread] = useState<{ lang: string; issues: ProofreadIssue[]; active: string | null } | null>(null);
  // 「重新產生履歷」會蓋掉畫布上的內容（含手動改的），先確認。
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [coverChoice, setCoverChoice] = useState<CoverLetterChoice>(() =>
    initialChoice(initialCoverLetterLanguages.length > 0 ? initialCoverLetterLanguages : languages, researchAvailable),
  );

  // AI 動作的預估時間（毫秒），依平常實際跑的時間抓，語言版本越多越久。
  const langCount = Math.max(1, languages.length);
  // 生成會跑好幾輪（生成、補內容填滿一頁、評分），每個語言大約 3 分鐘。
  const generateProgress = useEstimatedProgress(busy === "generate", 180000 * langCount);
  const rescoreProgress = useEstimatedProgress(busy === "rescore", 20000 * langCount);
  // 補摘要（每個語言一次）＋重新評分。
  const conditionProgress = useEstimatedProgress(busy === "condition", 35000 * langCount);
  const finalizeProgress = useEstimatedProgress(busy === "finalize", 2000);
  const trimProgress = useEstimatedProgress(busy === "trim", 20000);
  const proofreadProgress = useEstimatedProgress(busy === "proofread", 40000);

  async function run(kind: Busy, fn: () => Promise<void>) {
    setBusy(kind);
    try {
      // 還在等的中英文同步先跑完（重新產生不用等，內容會整份換掉）。
      if (kind !== "generate") await flushSync();
      // 還沒存的修改先存完：定案、評分這些動作會讀資料庫裡的草稿，也避免晚到的存檔蓋掉 AI 剛寫好的內容。
      await autosave.flush();
      await fn();
    } catch (e) {
      setMessage(`錯誤：${e instanceof Error ? e.message : "發生錯誤，請再試一次"}`);
    } finally {
      setBusy(null);
    }
  }

  // 區塊標題改了就加一，讓上面的量版面重跑一次。
  const [labelsVersion, setLabelsVersion] = useState(0);
  // 區塊標題：使用者改了一次就記成一步，上一步／下一步把標題存回去。
  const sectionLabels = useSectionLabelsStore(initialSectionLabels, {
    onChange: () => setLabelsVersion((v) => v + 1),
    onSaved: (change) => {
      setPast((p) => [...p.slice(-(UNDO_LIMIT - 1)), { kind: "label", ...change }]);
      setFuture([]);
    },
  });

  // 內容、語言、抬頭一變，停 0.6 秒沒再動就重新排一次 PDF 量。
  useEffect(() => {
    if (!activeResume) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const result = await measureResumesAction([activeResume], activeLang, contact);
      if (!cancelled && result.fits) setFitState({ lang: activeLang, resume: activeResume, fit: result.fits[0] });
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // 標題改了也要重量：標題變長可能換行，多出一行。
  }, [activeResume, activeLang, contact, labelsVersion]);

  /** 一次量好幾個版本的 PDF，回傳各自超出一頁多少 pt。 */
  const measureMany = useCallback(
    async (resumes: Resume[]) => {
      const result = await measureResumesAction(resumes, activeLang, contact);
      if (result.error || !result.fits) throw new Error(result.error ?? "量 PDF 版面失敗");
      return result.fits.map((f) => f.overflowPt);
    },
    [activeLang, contact],
  );
  const measureTrim = useCallback(
    async (picked: TrimSuggestion[]) =>
      activeResume ? (await measureMany([applyTrimSuggestions(activeResume, picked)]))[0] : 0,
    [activeResume, measureMany],
  );

  // 一次到位的取捨：AI 依優先順序給建議，這裡把「套前 1 條、前 2 條…」各排一次 PDF 量，
  // 找出剛好塞回一頁的最少組合；全部套上還不夠，就自動請 AI 再補一輪，使用者只會看到一次視窗。
  function handleSuggestTrim() {
    if (!draft) return;
    const base = draft[activeLang];
    setMessage(null);
    void run("trim", async () => {
      let all: TrimSuggestion[] = [];
      let current = base;
      for (let round = 0; round < TRIM_MAX_ROUNDS; round++) {
        const [over] = await measureMany([current]);
        if (over <= 0) break;
        const result = await suggestTrimAction(applicationId, activeLang, current, Math.ceil(over / linePt));
        if (result.error) {
          setMessage(`錯誤：${result.error}`);
          return;
        }
        const fresh = result.suggestions ?? [];
        if (fresh.length === 0) break;
        all = [...all, ...fresh];
        const k = await findMinimalTrim(base, all, measureMany);
        if (k !== null) {
          setTrimPlan({ suggestions: all, checked: all.map((_, i) => i < k) });
          return;
        }
        current = applyTrimSuggestions(base, all);
      }
      setTrimPlan({ suggestions: all, checked: all.map(() => true) });
    });
  }

  /** 排版框框的「自動填滿」：放大字級、撐開段落間距補滿一頁（不呼叫 AI），跟手動調排版一樣存檔。 */
  function handleAutoFill() {
    if (!activeResume) return;
    const lang = activeLang;
    const resume = activeResume;
    setMessage(null);
    void run("fill", async () => {
      const result = await autoFillLayoutAction(lang, resume, contact);
      if (result.error || !result.layout) {
        setMessage(`錯誤：${result.error ?? "自動填滿失敗"}`);
        return;
      }
      changeLayout(result.layout);
      const left = result.spareLines ?? 0;
      if (left >= 2) {
        setMessage(`字級、間距已經調到上限，下面還空大約 ${left} 行，可以跟 AI 聊補一些內容`);
      } else {
        setMessage("已調整排版填滿一頁；不滿意可以用「排版」調回來");
      }
    });
  }

  function handleApplyTrim(picked: TrimSuggestion[]) {
    updateResume(activeLang, (r) => applyTrimSuggestions(r, picked));
    setCanvasVersion((v) => v + 1);
    setTrimPlan(null);
    setMessage(`已套用 ${picked.length} 項取捨，可按「上一步」退回`);
  }

  /** 調字級／間距：畫布馬上套用，停 0.5 秒後存檔（定案後也能調，下載的檔案會跟著變）。 */
  function changeLayout(next: ResumeLayoutSettings) {
    const lang = activeLang;
    setDraft((d) => (d?.[lang] ? { ...d, [lang]: { ...d[lang], layout: next } } : d));
    if (layoutSaveTimer.current) clearTimeout(layoutSaveTimer.current);
    layoutSaveTimer.current = setTimeout(async () => {
      const result = await saveLayoutAction(applicationId, lang, next);
      if (result.error) setMessage(`錯誤：字級／間距沒有存到（${result.error}）`);
    }, 500);
  }

  /** 內容要變動前呼叫：現在這份記進上一步，下一步的紀錄作廢。 */
  function remember(snapshot: ResumeMap) {
    setPast((p) => [...p.slice(-(UNDO_LIMIT - 1)), { kind: "resume", draft: snapshot }]);
    setFuture([]);
  }

  // 全部自動存檔，沒有「儲存」按鈕（2026-10-28 Z 同意）：自己打字改的停 1 秒存（updateResume），
  // 跟 AI 聊、上一步／下一步、套用校稿這種一次換掉的馬上存（autoSave）。在背景存、不鎖按鈕，工具列左邊顯示存檔狀態。
  const saveDraft = useCallback((next: ResumeMap) => saveDraftAction(applicationId, next), [applicationId]);
  const autosave = useAutoSave(saveDraft);
  function autoSave(next: ResumeMap) {
    void autosave.saveNow(next);
  }

  // ---- 中英文同步（2026-11-01 Z 要求兩個語言的內容一致）----
  // 一個語言的內容變了（打字、跟 AI 聊、補充、校稿…），停 3 秒沒再動，就把同樣的修改套到另一個語言（syncResumeLanguageAction）。
  // syncBase 記每個語言上次同步時的內容，跟它比就知道這次改了什麼。
  // 兩個語言同時被換掉（生成、上一步／下一步、補摘要）代表兩邊本來就一致，直接當成新的基準，不同步。
  // 同步過來的內容不另外記一步：按上一步會把兩個語言一起換回使用者改之前的樣子。
  const pairLangs = languages.length === 2 ? languages : null;
  const syncBase = useRef<ResumeMap | null>(initialDraft);
  const prevDraft = useRef<ResumeMap | null>(initialDraft);
  const syncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncChain = useRef<Promise<void>>(Promise.resolve());
  // 兩個語言一起換掉、但其中有使用者還沒同步的修改時（補摘要時順便合併了等待期間的修改），
  // 用這份當基準，不直接拿換上去的內容當基準，那些修改才會同步到另一個語言。
  const pendingSyncBase = useRef<ResumeMap | null>(null);
  const [syncStatus, setSyncStatus] = useState<{ lang: string; state: "syncing" | "done" } | null>(null);
  // AI 判斷另一個語言不用改時，訊息列顯示的那句（附「還是同步過去」）。下一次同步開始時拿掉，那次會一起同步。
  const syncNote = useRef<string | null>(null);

  // 「中英同步」開關（2026-11-04 Z：中文版滿意、英文版太長，只想縮英文）。關掉時各改各的；
  // 再打開不回頭補關掉期間的修改，從那一刻的內容當基準。每份應徵各自記在這台瀏覽器。
  const syncPrefKey = `jobahn:resume-sync-off:${applicationId}`;
  const syncEnabled = !useSyncExternalStore(
    subscribeSyncPref,
    () => readSyncOff(syncPrefKey),
    () => false,
  );
  const syncEnabledRef = useRef(syncEnabled);
  useLayoutEffect(() => {
    syncEnabledRef.current = syncEnabled;
  }, [syncEnabled]);

  function toggleSync(on: boolean) {
    syncEnabledRef.current = on;
    writeSyncOff(syncPrefKey, !on);
    if (syncTimer.current) clearTimeout(syncTimer.current);
    syncTimer.current = null;
    pendingSyncBase.current = null;
    setSyncStatus(null);
    if (syncNote.current) {
      const note = syncNote.current;
      syncNote.current = null;
      setMessage((m) => (m === note ? null : m));
    }
    // 打開：現在兩個語言的內容就是新的基準，關掉期間各自改的不會被同步過去。
    if (on) syncBase.current = draftRef.current;
  }

  function scheduleSync() {
    if (syncTimer.current) clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(() => {
      syncTimer.current = null;
      void queueSyncs();
    }, SYNC_DELAY_MS);
  }

  function queueSyncs() {
    for (const lang of pairLangs ?? []) {
      syncChain.current = syncChain.current.then(() => runSync(lang));
    }
    return syncChain.current;
  }

  /** 定案、評分這類動作前：還在等的同步馬上跑，等它跑完。 */
  function flushSync() {
    if (!syncTimer.current) return syncChain.current;
    clearTimeout(syncTimer.current);
    syncTimer.current = null;
    return queueSyncs();
  }

  /** 「還是同步過去」：AI 判斷不用改、使用者覺得要改時按。 */
  function forceSync(lang: string) {
    syncChain.current = syncChain.current.then(() => runSync(lang, true));
  }

  async function runSync(lang: string, force = false) {
    if (!syncEnabledRef.current) return;
    const other = pairLangs?.find((l) => l !== lang);
    const base = syncBase.current;
    const current = draftRef.current;
    if (!other || !base?.[lang] || !base[other] || !current?.[lang] || !current[other]) return;
    const before = base[lang];
    const after = current[lang];
    const target = current[other];
    if (sameContent(before, after)) return;
    if (sameWording(before, after)) {
      syncBase.current = { ...base, [lang]: after };
      return;
    }
    // 正在打字、或跟 AI 聊的寫法檢查還沒跑完（它還會再改內容）：晚點再同步。
    if (liveEdit.current || chatCheckingRef.current) {
      scheduleSync();
      return;
    }
    if (syncNote.current) {
      const note = syncNote.current;
      syncNote.current = null;
      setMessage((m) => (m === note ? null : m));
    }
    setSyncStatus({ lang: other, state: "syncing" });
    const result = await syncResumeLanguageAction(lang, before, after, target, force).catch((e: unknown) => ({
      error: e instanceof Error ? e.message : "同步失敗",
      resume: undefined,
    }));
    const latest = draftRef.current;
    const baseNow = syncBase.current;
    // 等 AI 的時候把同步關掉了：這次的結果不用。
    if (finalizedRef.current || !syncEnabledRef.current || !latest?.[other] || !baseNow) {
      setSyncStatus(null);
      return;
    }
    if (result.error || !result.resume) {
      setSyncStatus(null);
      setMessage(`錯誤：沒有同步到${LANG_LABEL[other] ?? other}版（${result.error ?? "未知錯誤"}），下次修改時會再試一次`);
      return;
    }
    // 等的期間另一個語言也被改了（或整份被換掉）：這次的結果不用，等那邊停下來再一起同步。
    if (!sameContent(latest[other], target)) {
      setSyncStatus(null);
      scheduleSync();
      return;
    }
    // AI 一個修改都沒給（skipped 是那幾處的名稱）。AI 有給修改、改完剛好跟現在一樣的，代表本來就一致，照一般的同步完成處理。
    if (result.skipped?.length) {
      // 基準不往前移：使用者按「還是同步過去」，或下次修改時，這次的修改會一起再同步一次。
      setSyncStatus(null);
      const places = result.skipped.map((p) => `「${p}」`).join("");
      const note = `你在${LANG_LABEL[lang] ?? lang}版改的${places}，${LANG_LABEL[other] ?? other}版沒有跟著改`;
      syncNote.current = note;
      setMessage(note);
      setMessageAction({ message: note, label: "還是同步過去", onClick: () => forceSync(lang) });
      return;
    }
    const next = { ...latest, [other]: { ...result.resume, layout: latest[other].layout } };
    // 另一個語言自己也有還沒同步的修改時，它的基準不動，之後照常同步回來。
    const otherInSync = sameContent(baseNow[other], target);
    syncBase.current = { ...baseNow, [lang]: after, [other]: otherInSync ? next[other] : baseNow[other] };
    draftRef.current = next;
    setDraft(next);
    if (activeLangRef.current === other) setCanvasVersion((v) => v + 1);
    autoSave(next);
    setSyncStatus({ lang: other, state: "done" });
  }

  useEffect(() => {
    const prev = prevDraft.current;
    prevDraft.current = draft;
    if (!pairLangs || !draft || finalized || !syncEnabledRef.current) return;
    const changed = pairLangs.filter((l) => !sameContent(prev?.[l], draft[l]));
    if (changed.length === 0) return;
    const base = pendingSyncBase.current;
    pendingSyncBase.current = null;
    if (changed.length === 2 || !syncBase.current) {
      syncBase.current = base ?? draft;
      if (syncTimer.current) clearTimeout(syncTimer.current);
      syncTimer.current = null;
      setSyncStatus(null);
      if (base && pairLangs.some((l) => !sameContent(base[l], draft[l]))) scheduleSync();
      return;
    }
    // 同步回來的那一份（跟基準一樣）不用再同步回去。
    if (sameContent(draft[changed[0]], syncBase.current[changed[0]])) return;
    setSyncStatus(null);
    scheduleSync();
    // 只在草稿變動時檢查；其他用到的值都從 ref 讀。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  /** 換成上一步／下一步的內容：只換內容，字級跟間距維持現在的設定（排版設定是另外存的，不算一步）。 */
  function restore(target: ResumeMap) {
    if (!draft) return;
    const next = Object.fromEntries(
      Object.entries(target).map(([lang, r]) => [lang, { ...r, layout: draft[lang]?.layout ?? r.layout }]),
    );
    setDraft(next);
    setCanvasVersion((v) => v + 1);
    autoSave(next);
  }

  /** 把標題存成 value（空字串＝預設），不算新的一步；畫布重新掛載才會顯示新的標題。 */
  function restoreLabel(step: SectionLabelChange, value: string) {
    setCanvasVersion((v) => v + 1);
    void sectionLabels.save(step.language, step.key, value, false).then((err) => {
      if (err) setMessage(`錯誤：標題沒有改回去（${err}）`);
      setCanvasVersion((v) => v + 1);
    });
  }

  // 畫面上的內容換回去就是回饋，不另外顯示訊息（自動儲存失敗才會出現錯誤訊息）。
  function handleUndo() {
    const step = past[past.length - 1];
    if (!step || !draft) return;
    setPast(past.slice(0, -1));
    if (step.kind === "label") {
      setFuture((f) => [...f, step]);
      restoreLabel(step, step.before);
      return;
    }
    setFuture((f) => [...f, { kind: "resume", draft }]);
    restore(step.draft);
  }

  function handleRedo() {
    const step = future[future.length - 1];
    if (!step || !draft) return;
    setFuture(future.slice(0, -1));
    if (step.kind === "label") {
      setPast((p) => [...p.slice(-(UNDO_LIMIT - 1)), step]);
      restoreLabel(step, step.after);
      return;
    }
    setPast((p) => [...p.slice(-(UNDO_LIMIT - 1)), { kind: "resume", draft }]);
    restore(step.draft);
  }

  // Cmd/Ctrl + Z 上一步、Shift + Cmd/Ctrl + Z 下一步（正在某一格打字時先退打的字）。
  useUndoShortcuts({ undo: handleUndo, redo: handleRedo, enabled: !finalized && !isPending });

  /** 超出一頁時先提醒再下載；沒超出就照一般連結直接下載。 */
  function guardDownload(e: React.MouseEvent<HTMLAnchorElement>) {
    // 使用者已經按掉警告（決定保留兩頁）就不再擋。
    if (!showOverflowAlert) return;
    e.preventDefault();
    setPendingDownload(e.currentTarget.href);
  }

  // 第一次生成履歷前，沒有姓名跟 Email 就先跳視窗請使用者填，填完才開始生成。
  // 從新增應徵過來（?generate=1）：一進來就開始生成，把網址上的參數拿掉，重新整理才不會再生成一次。
  // 還沒填履歷抬頭的話，requestGenerate 會先跳出抬頭表單，填完就接著生成。

  function requestGenerate() {
    if (!hasRequiredContact(contact)) {
      setContactDialog("generate");
      return;
    }
    handleGenerate();
  }

  function handleGenerate() {
    setMessage(null);
    // 重新產生時，舊的那份記進上一步，不滿意可以按「上一步」退回去。
    const previous = draft;
    void run("generate", async () => {
      const result = await generateAction(applicationId);
      if (result.error || !result.data) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      if (previous) remember(previous);
      setDraft(result.data.resume_draft);
      setChecklist(result.data.jd_match_checklist);
      setAtsScore(result.data.ats_score);
      setGaps(result.data.ats_gaps);
      setCanvasVersion((v) => v + 1);
      // 第一次生成不顯示「生成完成」，履歷出現在畫布上就是回饋（2026-10-27 Z 要求）；重新產生才提醒可以退回上一版。
      if (previous) setMessage("已重新產生；想回到上一版可以按「上一步」");
    });
  }

  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || !autoGenerate) return;
    autoStarted.current = true;
    // 用瀏覽器原生的 replaceState：router.replace 碰上馬上開始的生成請求會沒生效，網址留著參數，重新整理就會再生成一次。
    window.history.replaceState(null, "", pathname);
    requestGenerate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 畫布上正在打字（還沒失焦）時是 true，見 ResumePageCanvas 的 LiveContext。
  const liveEdit = useRef(false);
  // 打字當下的內容只排程存檔、不進 draft（見 updateResume），失焦才進。
  // AI 結果在這時候回來，要拿這份跟它合併，不然正在打的字會被蓋掉。
  const typedDraft = useRef<ResumeMap | null>(null);

  /** 使用者現在的內容，含正在打、還沒失焦的那一格。 */
  function currentDraft(): ResumeMap | null {
    return typedDraft.current ?? draftRef.current;
  }

  /** AI 照 base 改好的 theirs，跟使用者這段時間的修改合併（見 mergeResumeEdits）。 */
  function mergeWithLatest(lang: string, base: Resume, theirs: Resume) {
    const latest = currentDraft();
    const ours = latest?.[lang] ?? base;
    const { resume, conflicts } = mergeResumeEdits(base, ours, theirs);
    return { resume: { ...resume, layout: ours.layout ?? theirs.layout }, conflicts };
  }

  /** 一次換掉內容（AI 結果、上一步）後：打字的暫存作廢，畫布重新掛載才看得到新內容。 */
  function replaceDraft(next: ResumeMap) {
    typedDraft.current = null;
    draftRef.current = next;
    setDraft(next);
    setCanvasVersion((v) => v + 1);
    autoSave(next);
  }

  function keptNote(conflicts: number) {
    return conflicts > 0 ? `（有 ${conflicts} 處你剛手動改過，保留你的版本）` : "";
  }

  function updateResume(lang: string, updater: (r: Resume) => Resume) {
    if (!draft) return;
    const next = { ...draft, [lang]: updater(draft[lang]) };
    // 失焦也會觸發一次提交，內容沒變就不記進上一步。
    if (JSON.stringify(next[lang]) === JSON.stringify(draft[lang])) return;
    // 打字當下：只排程存檔，畫面狀態跟上一步等失焦再更新（重新渲染會讓游標跑掉）。
    if (liveEdit.current) {
      typedDraft.current = next;
      autosave.schedule(next);
      return;
    }
    typedDraft.current = null;
    remember(draft);
    setDraft(next);
    autosave.schedule(next);
  }

  // 「跟 AI 聊」改好的履歷換進草稿並自動存檔，記進上一步。AI 是照送出當下的 base 改的，
  // 只套 AI 改到的地方，等待期間使用者改的其他地方留著。字級間距維持現在的設定。
  function applyChatRevision(lang: string, base: Resume, next: Resume) {
    const latest = currentDraft();
    if (!latest) return;
    const { resume, conflicts } = mergeWithLatest(lang, base, next);
    remember(latest);
    replaceDraft({ ...latest, [lang]: resume });
    // 這個語言的校稿建議是照改之前的內容給的，改完就不準了。
    setProofread((p) => (p && p.lang === lang ? null : p));
    setMessage(`AI 改好了；不滿意可以按「上一步」${keptNote(conflicts)}`);
  }

  // 「跟 AI 聊」背景檢查回來的改寫：晚幾秒才到，要用最新的草稿（draftRef），不能用送出當下的。
  // 只換文字還是原文的那條；使用者這段時間手動改過，或正在畫布上打字，就不換。
  function applyChatRewrites(lang: string, rewrites: ChatRewrite[]): number {
    const current = draftRef.current;
    if (!current?.[lang] || liveEdit.current || typedDraft.current) return 0;
    const map = new Map(rewrites.map((r) => [r.from, r.to]));
    let applied = 0;
    const swap = (entries: Resume["work_experience"]) =>
      (entries ?? []).map((e) => ({
        ...e,
        bullets: (e.bullets ?? []).map((b) => {
          const to = map.get(b);
          if (!to) return b;
          applied++;
          return to;
        }),
      }));
    const r = current[lang];
    const nextLang = { ...r, work_experience: swap(r.work_experience), leadership: swap(r.leadership) };
    if (applied === 0) return 0;
    const nextDraft = { ...current, [lang]: nextLang };
    remember(current);
    setDraft(nextDraft);
    setCanvasVersion((v) => v + 1);
    autoSave(nextDraft);
    return applied;
  }

  function handleProofread() {
    if (!draft) return;
    const lang = activeLang;
    setMessage(null);
    // 「跟 AI 聊」不跟著關，只有使用者按 × 才關（2026-11-04 Z）。
    setProofread(null);
    void run("proofread", async () => {
      const result = await proofreadResumeAction(applicationId, lang, draft[lang]);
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

  /** 點選一張建議卡：畫布捲到它要改的地方。 */
  function activateProofread(key: string) {
    setProofread((p) => (p ? { ...p, active: key } : p));
    scrollToFirstMark();
  }

  /** 處理掉一張卡（套用或略過）：從清單拿掉，選下一張；最後一張處理完就關掉、換回 JD 條件。 */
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
    void dismissProofreadAction(applicationId, "resume", proofread.lang, picked);
    dropProofreadCard(key);
  }

  // 套用一張卡的校稿建議（格式卡一次好幾項，算一步）：跟「跟 AI 聊」一樣記進上一步、畫布重新掛載、自動存檔。
  // 原文已經被改掉的項目略過。
  function applyProofread(key: string) {
    if (!draft || !proofread) return;
    const lang = proofread.lang;
    const picked = issuesForCard(proofread.issues, key);
    dropProofreadCard(key);
    let next = draft[lang];
    let missed = 0;
    for (const issue of picked) {
      const applied = applyToResume(next, issue);
      if (applied) next = applied;
      else missed++;
    }
    if (missed === picked.length) {
      setMessage("這段已經改過了，找不到原文，略過這一項");
      return;
    }
    const nextDraft = { ...draft, [lang]: next };
    remember(draft);
    setDraft(nextDraft);
    setCanvasVersion((v) => v + 1);
    autoSave(nextDraft);
    setMessage(
      `已套用${picked.length > 1 ? ` ${picked.length - missed} 處` : ""}校稿建議；不滿意可以按「上一步」${missed > 0 ? `（${missed} 處原文已經改過，略過）` : ""}`,
    );
  }

  function handleRescore() {
    if (!draft) return;
    setMessage(null);
    void run("rescore", async () => {
      const result = await rescoreAction(applicationId, draft);
      if (result.error || !result.data) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      setChecklist(result.data.jd_match_checklist);
      setAtsScore(result.data.ats_score);
      setGaps(result.data.ats_gaps);
      flash("rescore");
    });
  }

  // JD 條件清單裡的工作條件（出差這類）：可以配合 → 摘要補一句、重新評分；無法配合 → 只記下來。
  function handleAnswerCondition(item: string, willing: boolean) {
    if (!draft) return;
    setMessage(null);
    const previous = draft;
    void run("condition", async () => {
      const result = await answerWorkConditionAction(applicationId, item, willing, draft);
      if (result.error || !result.data) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      setChecklist(result.data.jd_match_checklist);
      setAtsScore(result.data.ats_score);
      setGaps(result.data.ats_gaps);
      if (willing) {
        // AI 照送出當下的內容改的，兩個語言都只套 AI 改到的地方，等待期間使用者改的留著。
        const theirs = result.data.resume_draft;
        const latest = currentDraft() ?? previous;
        let conflicts = 0;
        const next: ResumeMap = { ...latest };
        for (const lang of Object.keys(theirs)) {
          if (!previous[lang]) {
            next[lang] = theirs[lang];
            continue;
          }
          const merged = mergeWithLatest(lang, previous[lang], theirs[lang]);
          next[lang] = merged.resume;
          conflicts += merged.conflicts;
        }
        // 兩個語言的 AI 結果本來就一致，拿它當同步基準：使用者等待期間改的，之後照常同步到另一個語言。
        pendingSyncBase.current = theirs;
        remember(latest);
        replaceDraft(next);
        setMessage(`摘要補上了這個條件，也重新評分了；不滿意可以按「上一步」${keptNote(conflicts)}`);
      } else {
        setMessage("記下來了，這項不會寫進履歷");
      }
    });
  }

  // 工作條件「略過」／「重新回答」：只改這份應徵的清單，不呼叫 AI、不動履歷。
  function handleSkipCondition(item: string, skipped: boolean) {
    setMessage(null);
    void run("condition", async () => {
      const result = await skipWorkConditionAction(applicationId, item, skipped);
      if (result.error || !result.jd_match_checklist) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      setChecklist(result.jd_match_checklist);
    });
  }

  function handleReopen() {
    setMessage(null);
    void run("reopen", async () => {
      const result = await reopenResumeAction(applicationId);
      if (result.error) {
        setMessage(`錯誤：${result.error}`);
      } else {
        setFinalized(false);
        router.refresh();
      }
      setConfirmReopen(false);
    });
  }

  function handleFinalize() {
    setMessage(null);
    void run("finalize", async () => {
      const result = await finalizeResumeAction(applicationId);
      if (result.error) {
        setMessage(`錯誤：${result.error}`);
        return;
      }
      setFinalized(true);
      setPast([]);
      setFuture([]);
      setMessage("已定案，可以進到求職信步驟了。這次用到的內容會在背景寫回經歷資料庫，大約 1 分鐘");
      // 讓步驟列更新到「寫求職信」。
      router.refresh();
    });
  }

  if (!draft) {
    return (
      <div className="canvas-main">
        {stepBar}
        <div className="card canvas-empty-card">
          <p className="text-body">
            還沒有生成過履歷
            <InfoTip label="生成履歷的說明">
              <ul>
                <li>AI 會依 JD 從經歷資料庫挑選內容、寫成履歷並評分</li>
                <li>每個語言版本大約 3–5 分鐘</li>
                <li>會一直補內容，直到剛好一頁</li>
              </ul>
            </InfoTip>
          </p>
          {generateProgress !== null ? (
            <div className="mt-4">
              <ProgressBar value={generateProgress} label="AI 正在依 JD 挑選經歷、生成履歷…" />
            </div>
          ) : (
            <div className="canvas-empty-actions">
              <button onClick={requestGenerate} disabled={isPending} className="btn btn-primary">
                生成履歷
              </button>
            </div>
          )}
          {message && <p className="text-error mt-3">{message}</p>}
          {contactDialog && (
            <ContactDialog
              initial={contact}
              submitLabel="儲存並生成履歷"
              onSaved={(c) => {
                setContact(c);
                setContactDialog(null);
                handleGenerate();
              }}
              onCancel={() => setContactDialog(null)}
            />
          )}
        </div>
      </div>
    );
  }

  const resume = draft[activeLang];
  if (!resume) return null;
  // 分數直接從這個語言的 JD 條件清單算（公式見 atsScore.ts），清單跟分數永遠對得上；
  // 還沒有清單的舊資料才用資料庫存的分數。
  const langScore = computeAtsScore(checklist[activeLang] ?? []) ?? atsScore;
  const layout = readLayoutSettings(resume.layout, activeLang);
  // 校稿：右欄換成建議清單，畫布標出被點選的那張卡要改哪裡。
  const showProofread = proofread !== null && proofread.lang === activeLang && !finalized;
  const marks = showProofread ? resumeMarks(resume, issuesForCard(proofread.issues, proofread.active)) : undefined;

  return (
    <SectionLabelsProvider store={sectionLabels}>
    <div className="canvas-layout">
      {/* 左欄：A4 上方工具列（左邊語言切換，右邊動作按鈕）+ A4 + 備註。 */}
      <div className="canvas-main">
        {stepBar}
        <div className="canvas-bar">
          <div className="canvas-bar-start">
            <LangSwitch
              options={languages.map((lang) => ({ value: lang, label: LANG_LABEL[lang] ?? lang }))}
              value={activeLang}
              onChange={setActiveLang}
            />
            <LayoutMenu
              language={activeLang}
              layout={layout}
              onChange={changeLayout}
              fit={fit}
              measuring={measuring}
              onAutoFill={handleAutoFill}
              autoFilling={busy === "fill"}
              disabled={isPending}
            />
            {/* 上一步／下一步：跟「Aa」一樣是灰色純圖示，沒有紀錄時變淡、不能按。定案後不能編輯，就不顯示。 */}
            {!finalized && (
              <div className="canvas-history">
                <button
                  type="button"
                  className="icon-btn canvas-history-btn"
                  onClick={handleUndo}
                  disabled={isPending || past.length === 0}
                  title="上一步（⌘Z／Ctrl+Z）"
                  aria-label="上一步"
                >
                  <UndoIcon />
                </button>
                <button
                  type="button"
                  className="icon-btn canvas-history-btn"
                  onClick={handleRedo}
                  disabled={isPending || future.length === 0}
                  title="下一步（⇧⌘Z／Shift+Ctrl+Z）"
                  aria-label="下一步"
                >
                  <RedoIcon />
                </button>
              </div>
            )}
            {!finalized && <SaveStatus state={autosave.state} error={autosave.error} onRetry={() => void autosave.retry()} />}
            {!finalized && syncEnabled && syncStatus && (
              <span className="save-status">
                {syncStatus.state === "syncing"
                  ? `正在同步到${LANG_LABEL[syncStatus.lang] ?? syncStatus.lang}版…`
                  : `已同步到${LANG_LABEL[syncStatus.lang] ?? syncStatus.lang}版`}
              </span>
            )}
          </div>
          <div className="canvas-bar-actions">
            {finalized ? (
              <>
                <button
                  type="button"
                  onClick={() => setConfirmReopen(true)}
                  disabled={isPending}
                  className="btn btn-secondary"
                >
                  回到編輯
                </button>
                <a
                  href={`/applications/${applicationId}/resume-download?lang=${activeLang}&format=docx`}
                  onClick={guardDownload}
                  className="btn btn-secondary"
                >
                  下載 Word
                </a>
                <a
                  href={`/applications/${applicationId}/resume-download?lang=${activeLang}&format=pdf`}
                  onClick={guardDownload}
                  className="btn btn-secondary"
                >
                  下載 PDF
                </a>
                <button
                  type="button"
                  onClick={() => (hasCoverLetter ? setCoverChoiceDialog(true) : setCoverLangDialog(true))}
                  className="btn btn-primary"
                >
                  寫求職信
                </button>
              </>
            ) : (
              <>
                {/* 中英同步開關：灰色圖示按鈕，開著是連結、關掉是斷開的連結，說明在滑鼠移上去的提示裡（2026-11-04 Z 選的）。 */}
                {pairLangs && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-pressed={syncEnabled}
                    aria-label={syncEnabled ? "中英同步：開著" : "中英同步：關掉了"}
                    title={
                      syncEnabled
                        ? "中英同步開著：改一個語言，停 3 秒會把同樣的修改套到另一個語言。按一下關掉，只改眼前這個語言"
                        : "中英同步關掉了：只改眼前這個語言。按一下打開，之後的修改才會同步，關掉期間的不會補"
                    }
                    onClick={() => toggleSync(!syncEnabled)}
                  >
                    {syncEnabled ? <LinkIcon /> : <UnlinkIcon />}
                  </button>
                )}
                {/* 兩頁一樣四顆：跟 AI 聊、重新產生、校稿、主要按鈕「定案」在最右邊（2026-10-28 Z 同意）。
                    存檔改成自動（狀態在左邊），重新檢查評分移到右欄 JD 符合度卡片上。 */}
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
                  disabled={isPending || chatChecking}
                  title={chatCheckingHint}
                  className="btn btn-secondary"
                >
                  重新產生履歷
                </button>
                <button
                  type="button"
                  onClick={handleProofread}
                  disabled={isPending || chatChecking}
                  title={chatCheckingHint}
                  className="btn btn-secondary"
                >
                  {busy === "proofread" && <Spinner />}
                  校稿
                </button>
                <button onClick={handleFinalize} disabled={isPending || chatChecking} title={chatCheckingHint} className="btn btn-primary">
                  定案
                </button>
              </>
            )}
          </div>
        </div>
        <StatusMessage
          message={message}
          onClose={() => setMessage(null)}
          action={
            messageAction && messageAction.message === message
              ? { label: messageAction.label, onClick: messageAction.onClick, disabled: isPending }
              : null
          }
        />

        {generateProgress !== null && (
          <ProgressBar value={generateProgress} label="AI 正在依 JD 重新挑選經歷、產生履歷…" />
        )}
        {rescoreProgress !== null && (
          <ProgressBar value={rescoreProgress} label="重新比對 JD、計算符合度…" />
        )}
        {conditionProgress !== null && (
          <ProgressBar value={conditionProgress} label="把這個條件寫進摘要、重新計算符合度…" />
        )}
        {finalizeProgress !== null && (
          <ProgressBar value={finalizeProgress} label="定案中…" />
        )}
        {proofreadProgress !== null && (
          <ProgressBar value={proofreadProgress} label="校稿中：檢查錯字、文法，跟經歷資料庫對事實…" />
        )}
        {trimProgress !== null && <ProgressBar value={trimProgress} label="AI 正在依 JD 判斷哪些內容可以精簡或刪掉…" />}
        {showOverflowAlert && trimProgress === null && (
          <div className="overflow-alert" role="status">
            <span
              className="overflow-alert-text"
              title="下載的 PDF 會超出一頁，紅色虛線以下是第二頁。可以請 AI 建議取捨，或用「排版」調小字級、上下間距。"
            >
              ⚠ PDF 超出一頁約 {overflowLines} 行（紅線以下），可請 AI 取捨或調小排版
            </span>
            <div className="overflow-alert-actions">
              {finalized ? (
                <span>回到編輯後可以請 AI 建議取捨</span>
              ) : (
                <button type="button" className="btn btn-secondary" onClick={handleSuggestTrim} disabled={isPending}>
                  請 AI 建議取捨
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                aria-label="關掉這個提醒"
                title="關掉這個提醒（決定保留超過一頁）"
                onClick={() => setDismissedOverflowPt(overflowPt)}
              >
                <CloseIcon />
              </button>
            </div>
          </div>
        )}

        <ResumePageCanvas
          key={`${activeLang}-${canvasVersion}`}
          resume={resume}
          language={activeLang}
          contact={contact}
          editable={!finalized && busy !== "generate"}
          pageBreak={overflowPt > 0 ? (fit?.breakAt ?? null) : null}
          marks={marks}
          liveEdit={liveEdit}
          onEditContact={() => setContactDialog("edit")}
          onChangeSummary={(text) => updateResume(activeLang, (r) => ({ ...r, summary: text }))}
          onChangeSkills={(text) => {
            // 手動新加的技能也加進經歷資料庫（2026-12-13 Z）：以後重新產生、開新職缺都用得到，
            // 跟 AI 聊也才不會把它當成資料庫沒有的技能刪掉。只在打完（失焦）時加，打字途中的半個字不加；
            // 只加不刪，履歷上刪掉的技能資料庫照樣留著。
            const skills = splitList(text);
            if (!liveEdit.current && draft?.[activeLang]) {
              const before = new Set((draft[activeLang].skills ?? []).map(normalize));
              const added = skills.filter((s) => s.trim() && !before.has(normalize(s)));
              if (added.length > 0) void updateBackgroundAction(activeLang, { kind: "addSkills", skills: added });
            }
            updateResume(activeLang, (r) => ({ ...r, skills }));
          }}
          onChangeLanguages={(text) => updateResume(activeLang, (r) => ({ ...r, languages: splitList(text) }))}
          onChangeEntryField={(section, index, field, value) =>
            updateResume(activeLang, (r) => {
              const items = [...r[section]];
              const text = value.trim();
              items[index] = { ...items[index], [field]: field === "location" ? text || null : text };
              return { ...r, [section]: items };
            })
          }
          onChangeEducationField={(index, field, value) =>
            updateResume(activeLang, (r) => {
              const items = [...r.education];
              const text = value.trim();
              // 地點、科系那一行可以清空（PDF 就不印）；學校、期間維持字串。
              items[index] = { ...items[index], [field]: field === "location" || field === "detail" ? text || null : text };
              return { ...r, education: items };
            })
          }
          onRemoveEntry={(section, index) => {
            const org = resume[section][index]?.org ?? "";
            updateResume(activeLang, (r) => ({ ...r, [section]: r[section].filter((_, j) => j !== index) }));
            // 畫布是 contentEditable、用位置當 key，刪掉中間一段要重新掛載，後面幾段才不會顯示錯位的內容。
            setCanvasVersion((v) => v + 1);
            setMessage(`已從這份履歷刪除「${org}」，經歷資料庫不受影響；可以按「上一步」退回`);
          }}
          onChangeBullets={(section, index, bullets) =>
            updateResume(activeLang, (r) => {
              const items = [...r[section]];
              items[index] = { ...items[index], bullets };
              return { ...r, [section]: items };
            })
          }
        />

        {finalized && (
          <p className="text-muted-xs">
            已經幫你把這次用到的經歷記錄回
            <Link href="/experience" className="link">
              經歷資料庫
            </Link>
            了。
          </p>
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
            {/* 「重新檢查評分」放在卡片標題旁：它更新的就是這張卡的分數（2026-10-28 從工具列移過來）。 */}
            <div className="card-heading-row">
              <h2 className="heading-card">
                JD 符合度（{LANG_LABEL[activeLang]}）
                <InfoTip label="JD 符合度怎麼算">
                  <ul>
                    <li>逐條比對 JD 條件，不是雇主 ATS 系統的分數</li>
                    <li>必要條件每項 2 分，加分條件每項 1 分</li>
                    <li>部分符合算一半</li>
                    <li>履歷內容沒改，分數就不變</li>
                  </ul>
                </InfoTip>
              </h2>
              {!finalized && (
                <button type="button" onClick={handleRescore} disabled={isPending} className="btn btn-secondary btn--sm">
                  {busy === "rescore" && <Spinner />}
                  {flashed === "rescore" ? (
                    <>
                      <CheckIcon /> 已重新評分
                    </>
                  ) : (
                    "重新評分"
                  )}
                </button>
              )}
            </div>
            <p className="ats-score-value">
              {langScore ?? "—"}
              <span className="ats-score-max"> / 100</span>
              {langScore !== null && (
                <span className={`ats-band-tag ${getAtsBand(langScore).text}`}>
                  {getAtsBand(langScore).label}
                </span>
              )}
            </p>
            <AtsScoreLegend score={langScore} />
            {/* 四段分數的說明直接攤開；公式收在標題旁的 ⓘ（2026-10-23 使用者要求縮起來）。 */}
            <div className="ats-score-help">
              <AtsScoreHelp score={langScore} />
            </div>
            <JdChecklist
              items={checklist[activeLang] ?? []}
              isCovered={coveredByResume}
              language={activeLang}
              legacyGaps={gaps[activeLang] ?? []}
              onDig={finalized ? undefined : (item, gap) => setGapDialog({ item, gap })}
              onAnswerCondition={finalized || isPending ? undefined : handleAnswerCondition}
              onSkipCondition={finalized || isPending ? undefined : handleSkipCondition}
            />
          </div>
        )}
      </div>

      {/* 一個語言一段對話：每個語言各掛一個面板，切換語言只是藏起來，對話不會不見（2026-11-04 Z）。 */}
      {chatOpen &&
        !finalized &&
        languages.map((lang) => {
          const resume = draft?.[lang];
          if (!resume) return null;
          return (
            <ResumeChatPanel
              key={lang}
              applicationId={applicationId}
              language={lang}
              resume={resume}
              title={languages.length > 1 ? `跟 AI 聊（${LANG_LABEL[lang] ?? lang}版）` : undefined}
              hidden={lang !== activeLang}
              onApply={(base, next) => applyChatRevision(lang, base, next)}
              onApplyRewrites={(rewrites) => applyChatRewrites(lang, rewrites)}
              onCheckingChange={(checking) => setCheckingLangs((prev) => ({ ...prev, [lang]: checking }))}
              onClose={() => setChatOpen(false)}
            />
          );
        })}

      {confirmRegenerate && (
        <ConfirmDialog
          title="重新產生履歷？"
          message={`AI 會依 JD 跟經歷資料庫從頭寫一份新的${languages.length > 1 ? `（${languages.map((l) => LANG_LABEL[l] ?? l).join("、")}都會重寫）` : ""}，畫面上現在的內容會被換掉，包括你手動改過的地方。產生完不滿意，可以按「上一步」回到現在這一版。每個語言版本大約 3–5 分鐘。`}
          confirmLabel="重新產生"
          tone="primary"
          onConfirm={() => {
            setConfirmRegenerate(false);
            handleGenerate();
          }}
          onCancel={() => setConfirmRegenerate(false)}
        />
      )}

      {confirmReopen && (
        <ConfirmDialog
          title="回到編輯狀態？"
          message="履歷會回到可以編輯的草稿狀態，改完需要重新定案。重新定案時會跟這次的版本比對，只把改過的內容更新回經歷資料庫，改掉的舊寫法會移除，不會多出重複的條目。"
          confirmLabel="回到編輯"
          tone="primary"
          pending={busy === "reopen"}
          onConfirm={handleReopen}
          onCancel={() => setConfirmReopen(false)}
        />
      )}

      {trimPlan && (
        <TrimDialog
          suggestions={trimPlan.suggestions}
          initialChecked={trimPlan.checked}
          measure={measureTrim}
          linePt={linePt}
          onApply={handleApplyTrim}
          onCancel={() => setTrimPlan(null)}
        />
      )}

      {pendingDownload && (
        <ConfirmDialog
          title="履歷超出一頁"
          message={`下載的 PDF 會超出一頁約 ${overflowLines} 行，多數招募者只看一頁。建議調小字級、間距，或回到編輯請 AI 建議取捨。還是要直接下載嗎？`}
          confirmLabel="仍要下載"
          tone="primary"
          onConfirm={() => {
            window.location.href = pendingDownload;
            setPendingDownload(null);
          }}
          onCancel={() => setPendingDownload(null)}
        />
      )}

      {contactDialog && (
        <ContactDialog
          initial={contact}
          title="修改履歷抬頭"
          submitLabel="儲存"
          onSaved={(c) => {
            setContact(c);
            setContactDialog(null);
            setMessage("已更新履歷抬頭");
          }}
          onCancel={() => setContactDialog(null)}
        />
      )}

      {coverChoiceDialog && (
        <ConfirmDialog
          title="這筆已經有求職信了"
          message="履歷如果改過，建議依新的履歷重新生成；只是想回去看或修改，就沿用現在的求職信。"
          confirmLabel="依新履歷重新生成"
          tone="primary"
          onConfirm={() => {
            setCoverChoiceDialog(false);
            setCoverLangDialog(true);
          }}
          secondaryAction={{
            label: "沿用現在的求職信",
            onClick: () => router.push(`/applications/${applicationId}/cover-letter`),
          }}
          onCancel={() => setCoverChoiceDialog(false)}
        />
      )}

      {coverLangDialog && (
        <ConfirmDialog
          title="生成求職信"
          message="選擇語言（可複選），需要的話設定字數。按「開始生成」後會跳到求職信頁。"
          confirmLabel="開始生成"
          tone="primary"
          confirmDisabled={choiceInvalid(coverChoice)}
          onConfirm={() => router.push(`/applications/${applicationId}/cover-letter?${choiceToQuery(coverChoice)}`)}
          onCancel={() => setCoverLangDialog(false)}
        >
          <CoverLetterOptionsFields value={coverChoice} onChange={setCoverChoice} researchAvailable={researchAvailable} />
        </ConfirmDialog>
      )}

      {gapDialog && (
        <JdGapDialog
          gapText={gapDialog.item}
          gapAnalysis={gapDialog.gap}
          language={activeLang}
          sections={[
            ...resume.work_experience.map((e, i) => ({
              section: "work_experience" as const,
              index: i,
              org: e.org,
              role: e.role,
            })),
            ...resume.leadership.map((e, i) => ({
              section: "leadership" as const,
              index: i,
              org: e.org,
              role: e.role,
            })),
          ]}
          onClose={() => setGapDialog(null)}
          onCommitBullets={(section, index, bulletTexts) => {
            updateResume(activeLang, (r) => {
              const items = [...r[section]];
              items[index] = { ...items[index], bullets: [...items[index].bullets, ...bulletTexts] };
              return { ...r, [section]: items };
            });
            setCanvasVersion((v) => v + 1);
          }}
        />
      )}
    </div>
    </SectionLabelsProvider>
  );
}
