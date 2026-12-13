// 求職信長度：跟求職網站一樣算字元，空格、標點、換行都算（2026-11-04 從「英文算 words、中文不含空白」改過來，
// 原本的算法跟網站對不上，英文填的上限會被當成 words，等於沒限制到）。署名下面的聯絡方式那一行不算（見 withoutContactLine）。
// 畫面上顯示的字數、生成時的「字數上限」、「跟 AI 聊」要求的字數都用同一套算法。

export function letterLength(text: string): number {
  return [...text.replace(/\r\n/g, "\n")].length;
}

export const LETTER_LENGTH_UNIT = "字";

/**
 * 字數不算署名下面的聯絡方式那一行：求職網站本身有聯絡資料欄位，貼上去時會拿掉（2026-11-04 Z）。
 * 信裡找不到那一行（使用者自己改過）就整封算。
 */
export function withoutContactLine(letter: string, contactLine: string): string {
  const at = contactLine ? letter.lastIndexOf(contactLine) : -1;
  if (at < 0) return letter;
  return `${letter.slice(0, at).replace(/\n$/, "")}${letter.slice(at + contactLine.length)}`.trimEnd();
}

/** 英文平均一個 word 大約 6 個字元（含後面的空格），給 AI 抓篇幅用。 */
export function approxWords(chars: number): number {
  return Math.round(chars / 6);
}

/**
 * 使用者填的字數是「目標」，不只是上限：填 N 字，要寫在 N−100 到 N 字之間（2026-12-08 Z：要 1000 字只給 500 多字，
 * 以前只叫 AI「在 N 字以內」還先打 9 折，AI 寫得很保守，也沒檢查太短）。上限 N 照樣不能超過，求職網站會擋。
 */
export const LENGTH_TOLERANCE = 100;

export interface LengthRange {
  min: number;
  max: number;
}

export function targetRange(limit: number): LengthRange {
  return { min: Math.max(0, limit - LENGTH_TOLERANCE), max: limit };
}

/**
 * 給 AI 的篇幅指示：整封信的範圍扣掉署名名字（nameCost），換成本文的範圍，叫 AI 對準中間值，
 * 再照四段式分配每段大約幾個字元。AI 自己數整封信的字元很不準，給每段的篇幅比較抓得準；英文另外附大約幾個 words。
 */
export function lengthInstruction(range: LengthRange, nameCost: number, lang: string): string {
  const min = Math.max(50, range.min - nameCost);
  const max = Math.max(min, range.max - nameCost);
  const target = Math.round((min + max) / 2);
  const part = (ratio: number) => {
    const chars = Math.round((target * ratio) / 10) * 10;
    return lang === "zh" ? `約 ${chars} 字元` : `約 ${chars} 字元（大約 ${approxWords(chars)} words）`;
  };
  return [
    `字數目標：信的本文（不含 {{SIGNATURE}}）要寫在 ${min} 到 ${max} 個字元之間，目標 ${target} 個字元，空格、標點、換行都算；不能超過 ${max}，也不能少於 ${min}。這個字數優先於「篇幅半頁到一頁」。`,
    `各段大約這樣分配：第一段${part(0.15)}；第二段${part(0.2)}；第三段${part(0.5)}；第四段${part(0.15)}。`,
    `篇幅不夠時，用履歷、經歷資料庫裡的事實把第三段的案例講得更具體（問題的背景、你的做法、結果的比較基準），或多回應一條 JD 條件、多加一個資料裡有的案例；不能編造，也不能用重複的話或空泛的形容詞湊字數。篇幅太長時保留四段結構，優先減少第三段的案例數量（留最有力的 1 到 2 個）。`,
  ].join("\n");
}

/** 只有上限（例如「跟 AI 聊」說「再短一點」、照記下來的上限縮）：本文要在多少字元以內。 */
export function maxOnlyInstruction(limit: number, nameCost: number, lang: string): string {
  const max = Math.max(50, limit - nameCost);
  const hint = lang === "zh" ? "" : `（大約 ${approxWords(max)} words）`;
  return `本文（不含 {{SIGNATURE}}）要在 ${max} 個字元以內${hint}，空格、標點、換行都算。篇幅縮短時保留四段結構，優先減少第三段的案例數量。`;
}

export type FitStatus = "ok" | "over" | "under";

function fitStatus(length: number, range: LengthRange): FitStatus {
  if (length > range.max) return "over";
  if (length < range.min) return "under";
  return "ok";
}

/**
 * AI 寫完由程式量長度：超過上限請它縮短、少於下限請它加長，把實際字數告訴它，最多重寫 2 次。
 * 還是不在範圍內，就從寫過的版本挑最接近的（超過上限的排最後，求職網站會擋），回傳 status 讓畫面提醒使用者，不會悄悄交出來。
 * 生成求職信跟「跟 AI 聊」共用；只有上限時 range.min 給 0。
 */
export async function fitToRange<T>(
  first: T,
  range: LengthRange,
  measure: (result: T) => number,
  retry: (previous: T, length: number, status: Exclude<FitStatus, "ok">) => Promise<T>,
): Promise<{ result: T; length: number; status: FitStatus }> {
  const penalty = (length: number) =>
    length > range.max ? 100_000 + (length - range.max) : length < range.min ? range.min - length : 0;
  let current = { result: first, length: measure(first) };
  let best = current;
  for (let attempt = 0; attempt < 2; attempt++) {
    const status = fitStatus(current.length, range);
    if (status === "ok") break;
    const result = await retry(current.result, current.length, status);
    current = { result, length: measure(result) };
    if (penalty(current.length) < penalty(best.length)) best = current;
  }
  return { ...best, status: fitStatus(best.length, range) };
}

/**
 * 求職信字數上限可以填的範圍。下限是「四段式求職信至少要這麼長才寫得完整」：
 * 上限設 50 字時 AI 只能擠出電報式的句子（真實發生過），所以中文至少 200 字、英文至少 700 字（大約 120 words）。
 */
export const WORD_LIMIT_MAX = 5000;

export function wordLimitMin(lang: string): number {
  return lang === "zh" ? 200 : 700;
}

export function isValidWordLimit(lang: string, n: number): boolean {
  return Number.isInteger(n) && n >= wordLimitMin(lang) && n <= WORD_LIMIT_MAX;
}
