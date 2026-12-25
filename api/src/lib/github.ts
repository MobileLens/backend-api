/** Repositories an issue can be created in. backend-api and frontend-web are public. */
export const ISSUE_REPOS = ["backend-api", "frontend-web", "android-app", "ios-app"] as const;
export type IssueRepo = (typeof ISSUE_REPOS)[number];

const OWNER = "MobileLens";
const TIMEOUT_MS = 10_000;

/** Creates an issue and returns its address; null = GitHub refused or didn't answer (the reason is in the log). */
export async function createIssue(token: string, repo: IssueRepo, issue: { title: string; body: string }): Promise<string | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${OWNER}/${repo}/issues`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "mobilens-api", // GitHub refuses requests without it
      },
      body: JSON.stringify(issue),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 201) {
      console.error(`[github] creating an issue failed: ${res.status}`);
      return null;
    }
    const url = ((await res.json()) as { html_url?: unknown }).html_url;
    // staff open this address from the panel, so nothing but GitHub may be saved
    if (typeof url === "string" && url.startsWith("https://github.com/")) return url;
    console.error("[github] the answer has no address of the issue");
  } catch (err) {
    console.error("[github] creating an issue failed:", err);
  }
  return null;
}
