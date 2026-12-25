import type { ReactNode } from "react";

/**
 * One screen: a centred phone-width column that fills the height, with a header, a scrolling body
 * and an optional bottom bar. Respects the device's safe-area insets.
 */
export function Screen({
  header,
  bottomBar,
  children,
}: {
  header?: ReactNode;
  bottomBar?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto flex h-full w-full max-w-[30rem] flex-col pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
      {header ? (
        <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border px-4 pt-[env(safe-area-inset-top)]">
          {header}
        </header>
      ) : (
        <div className="shrink-0 pt-[env(safe-area-inset-top)]" />
      )}
      <main className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</main>
      {bottomBar ? (
        <footer className="shrink-0 border-t border-border px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {bottomBar}
        </footer>
      ) : null}
    </div>
  );
}
