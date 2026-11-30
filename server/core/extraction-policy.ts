import type { MemorySettings } from "../../shared/memory-types";
import {
  containsSensitivePersonalData,
  redactMemorySecrets,
  validateMemoryFieldsSafety,
} from "./safety";

const AUTOMATIC_MEMORY_NOISE_PATTERNS = [
  /\b(?:stack trace|traceback|enoent|econnrefused|segmentation fault)\b/i,
  /\b(?:exit code \d+|command failed with|timed out after)\b/i,
  /(?:报错日志|堆栈如下|临时试一下|只做这一次|本次临时)/u,
];

export interface MemoryExtractionCandidate {
  title: string;
  content: string;
  keywords?: readonly string[];
  confidence: number;
  sensitive?: boolean;
}

export type MemoryExtractionDecision =
  | { accepted: true; title: string; content: string; keywords: string[]; sensitive: boolean }
  | {
      accepted: false;
      reason: "low-confidence" | "secret" | "sensitive" | "transient" | "oversized";
    };

export function evaluateMemoryExtractionCandidate(input: {
  candidate: MemoryExtractionCandidate;
  explicit: boolean;
  settings: MemorySettings;
}): MemoryExtractionDecision {
  const { candidate, explicit, settings } = input;
  const trimmedTitle = candidate.title.trim();
  const trimmedContent = candidate.content.trim();
  const trimmedKeywords = (candidate.keywords ?? []).map((k) => k.trim()).filter(Boolean);

  if (!trimmedTitle || !trimmedContent || candidate.confidence < (explicit ? 0.5 : 0.65)) {
    return { accepted: false, reason: "low-confidence" };
  }

  const safety = validateMemoryFieldsSafety({
    title: trimmedTitle,
    content: trimmedContent,
    keywords: trimmedKeywords,
  });
  if (!safety.ok) {
    return { accepted: false, reason: "secret" };
  }

  if (trimmedContent.length > 8_000 || trimmedTitle.length > 200) {
    return { accepted: false, reason: "oversized" };
  }
  if (
    !explicit &&
    AUTOMATIC_MEMORY_NOISE_PATTERNS.some(
      (pattern) => pattern.test(trimmedContent) || pattern.test(trimmedTitle),
    )
  ) {
    return { accepted: false, reason: "transient" };
  }

  const title = redactMemorySecrets(trimmedTitle);
  const content = redactMemorySecrets(trimmedContent);
  const keywords = trimmedKeywords.map(redactMemorySecrets);

  const combinedText = `${title}\n${content}\n${keywords.join(" ")}`;
  const sensitive = candidate.sensitive === true || containsSensitivePersonalData(combinedText);
  if (
    sensitive &&
    (settings.sensitiveMemoryPolicy === "exclude" ||
      (settings.sensitiveMemoryPolicy === "manual-only" && !explicit))
  ) {
    return { accepted: false, reason: "sensitive" };
  }
  return { accepted: true, title, content, keywords, sensitive };
}
