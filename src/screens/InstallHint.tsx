import { APP_NAME } from "../config.ts";
import { Button } from "../ui/Button.tsx";
import { ShareIcon } from "../ui/icons.tsx";
import { Screen } from "../ui/Screen.tsx";

/**
 * Shown on iPhone and iPad in a Safari tab, BEFORE the sign-in form. Safari and the installed app
 * do not share storage, so signing in here would leave the installed app signed out.
 */
export function InstallHint({ onContinue }: { onContinue: () => void }) {
  return (
    <Screen
      bottomBar={
        <Button variant="secondary" className="w-full" onClick={onContinue}>
          Sign in here instead
        </Button>
      }
    >
      <div className="flex flex-col gap-4 pt-6">
        <h1 className="text-2xl font-semibold">Add {APP_NAME} to your Home Screen</h1>
        <p className="text-muted">
          Do this first. The Home Screen app keeps its own copy of the list, so sign in there.
        </p>
        <ol className="flex list-decimal flex-col gap-3 pl-6">
          <li>
            Tap the Share button <ShareIcon className="inline align-text-bottom" /> in Safari.
          </li>
          <li>Choose “Add to Home Screen”, then tap Add.</li>
          <li>Open {APP_NAME} from your Home Screen and sign in there.</li>
        </ol>
      </div>
    </Screen>
  );
}
