import type { ReactNode } from "react";

export type ChipTone = "neutral" | "urgent" | "danger" | "accent";

const TONES: Record<ChipTone, string> = {
  neutral: "border-border bg-surface text-muted",
  urgent: "border-urgent bg-surface text-urgent",
  danger: "border-danger bg-surface text-danger",
  accent: "border-accent bg-surface text-accent",
};

/** A small label. Purely visual: the caller supplies any live region. */
export function Chip({ tone = "neutral", children }: { tone?: ChipTone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex min-h-8 items-center rounded-full border px-3 text-sm font-medium ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}
