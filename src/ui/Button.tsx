import type { ButtonHTMLAttributes } from "react";
import { SpinnerIcon } from "./icons.tsx";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger" | "quietDanger";

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-accent text-accent-contrast",
  secondary: "border border-border bg-surface text-text",
  quiet: "text-accent",
  danger: "bg-danger text-background",
  // A destructive action that is not the point of the screen: outlined, in the danger colour.
  quietDanger: "border border-border bg-surface text-danger",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /** Shows a spinner and ignores taps; the label stays so the button does not change size. */
  loading?: boolean;
}

export function Button({
  variant = "primary",
  loading = false,
  disabled,
  className = "",
  children,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`inline-flex min-h-12 min-w-12 items-center justify-center gap-2 rounded-xl px-4 font-semibold transition-opacity disabled:opacity-50 ${VARIANTS[variant]} ${className}`}
      {...rest}
    >
      {loading ? <SpinnerIcon width={20} height={20} /> : null}
      {children}
    </button>
  );
}
