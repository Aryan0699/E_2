import type { ReactNode } from "react";
import { useApp } from "../../app/AppContext";
import { Empty } from "../../components/common/UI";
import { sessionStore } from "./session";

/**
 * Pages that read the user's data need the API session. Sign-in (wallet + account) happens on the Chat page; until
 * then, say so instead of calling the API and showing a 401.
 */
/** `embedded`: shown inside another page (Settings), so it adds no page heading of its own. */
export function RequireSession({ page, embedded, children }: { page: string; embedded?: boolean; children: ReactNode }) {
  const { setPage } = useApp();
  if (!sessionStore.load()) {
    return (
      <>
        {!embedded && (
          <div className="page-heading">
            <div>
              <h1>{page}</h1>
            </div>
          </div>
        )}
        <Empty>
          <p>Sign in first on the Chat page: your account, then your wallet.</p>
          <button className="primary" onClick={() => setPage("Chat")}>
            Go to Chat
          </button>
        </Empty>
      </>
    );
  }
  return <>{children}</>;
}
