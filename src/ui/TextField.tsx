import { type InputHTMLAttributes, useId } from "react";

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "id"> {
  label: string;
  /** Shown under the field and announced politely. */
  error?: string | null;
}

export function TextField({ label, error, className = "", ...input }: TextFieldProps) {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <input
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={errorId}
        className={`min-h-12 w-full rounded-xl border border-border bg-surface px-3 text-text placeholder:text-muted ${className}`}
        {...input}
      />
      {/* Always present so a screen reader announces text that appears later. */}
      <p id={errorId} aria-live="polite" className="min-h-[1.5em] text-danger">
        {error ?? ""}
      </p>
    </div>
  );
}
