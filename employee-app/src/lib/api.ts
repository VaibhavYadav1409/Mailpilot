// REST client for MailPilot Enterprise's actual backend (Express + Prisma).
//
// Auth model (see backend/src/routes/auth.ts + middleware/auth.ts):
//  - POST /api/auth/login returns { accessToken, employee } and sets an
//    httpOnly refresh-token cookie.
//  - Every other authenticated request sends `Authorization: Bearer <accessToken>`.
//  - The access token is short-lived; on a 401 we transparently try
//    POST /api/auth/refresh (which reads the httpOnly cookie) once, then
//    retry the original request before giving up.
//
// The access token itself is kept in memory + sessionStorage (not
// localStorage) so it doesn't silently outlive the tab in a shared machine,
// while still surviving a page refresh.

const API_URL = import.meta.env.VITE_API_URL ?? "";
const TOKEN_KEY = "mailpilot.accessToken";

let accessToken: string | null = sessionStorage.getItem(TOKEN_KEY);

export function getAccessToken() {
  return accessToken;
}

export function setAccessToken(token: string | null) {
  accessToken = token;
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

let refreshPromise: Promise<boolean> | null = null;

async function tryRefresh(): Promise<boolean> {
  if (!refreshPromise) {
    refreshPromise = fetch(`${API_URL}/api/auth/refresh`, { method: "POST", credentials: "include" })
      .then(async (res) => {
        if (!res.ok) return false;
        const data = await res.json();
        setAccessToken(data.accessToken);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
}

async function request<T>(path: string, init: RequestInit = {}, _retried = false): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);

  const res = await fetch(`${API_URL}${path}`, { ...init, headers, credentials: "include" });

  if (res.status === 401 && !_retried) {
    const refreshed = await tryRefresh();
    if (refreshed) return request<T>(path, init, true);
  }

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      // non-JSON error body — keep the generic message
    }
    throw new ApiError(message, res.status);
  }

  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

const get = <T>(path: string) => request<T>(path, { method: "GET" });
const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: "POST", body: body !== undefined ? JSON.stringify(body) : undefined });
const patch = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: "PATCH", body: body !== undefined ? JSON.stringify(body) : undefined });

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export interface Employee {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  companyId: string;
  departmentId: string | null;
}

export const authApi = {
  async login(email: string, password: string) {
    const data = await post<{ accessToken: string; employee: Employee }>("/api/auth/login", { email, password });
    setAccessToken(data.accessToken);
    return data.employee;
  },
  async me() {
    const data = await get<{ employee: Employee }>("/api/auth/me");
    return data.employee;
  },
  async logout() {
    try {
      await post("/api/auth/logout");
    } finally {
      setAccessToken(null);
    }
  },
};

// ---------------------------------------------------------------------------
// Gmail / mail account connection (Gmail OAuth + IMAP)
// ---------------------------------------------------------------------------

export interface GmailStatus {
  connected: boolean;
  email: string | null;
  provider: "gmail" | "imap" | "manual" | "outlook" | null;
  googleConfigured: boolean;
  // Whether the Microsoft app registration is configured on the backend —
  // gates the "Connect Outlook" button the same way googleConfigured gates
  // "Connect Gmail".
  microsoftConfigured?: boolean;
  // Conditional Sending: only a connected Gmail account can send through
  // MailPilot. IMAP/manual accounts are read-only — sendDisabledMessage is
  // set (and canSend is false) whenever Reply/Compose/Forward/Send should
  // be hidden or disabled in the UI.
  canSend: boolean;
  sendDisabledMessage: string | null;
}

export const gmailApi = {
  status: () => get<GmailStatus>("/api/gmail/status"),
  /** Fetches the Google OAuth URL, then hands off to it — GET /api/gmail/connect requires the Bearer token, so this can't be a plain <a href>. */
  async connectAndRedirect() {
    const { authUrl } = await get<{ authUrl: string }>("/api/gmail/connect");
    window.location.href = authUrl;
  },
  disconnect: () => post<{ success: boolean }>("/api/gmail/disconnect"),
};

/**
 * Outlook.com / Microsoft 365 connection. Same shape as gmailApi: Microsoft
 * requires OAuth2 (Basic Auth / app passwords were disabled for Outlook.com),
 * so connecting is a redirect to Microsoft's consent page rather than a
 * username/password form.
 */
export const outlookApi = {
  async connectAndRedirect() {
    const { authUrl } = await get<{ authUrl: string }>("/api/outlook/connect");
    window.location.href = authUrl;
  },
  disconnect: () => post<{ success: boolean }>("/api/outlook/disconnect"),
};

export interface ImapConnectInput {
  email: string;
  imapHost: string;
  imapPort: number;
  imapUser: string;
  imapPass: string;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  smtpSecure: boolean;
}

export const imapApi = {
  connect: (input: ImapConnectInput) => post<{ success: boolean }>("/api/auth/imap", input),
};

// ---------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------

export interface AttachmentRecord {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

export interface EmailRecord {
  id: string;
  threadId: string | null;
  fromAddress: string;
  fromName: string | null;
  toAddresses: string | null; // JSON-encoded string[]
  ccAddresses: string | null; // JSON-encoded string[]
  /** True when this mailbox was in Cc but not To — copied in, not addressed. */
  isCc: boolean;
  subject: string | null;
  receivedAt: string;
  isRead: boolean;
  isStarred: boolean;
  isTrashed: boolean;
  isReplied: boolean;
  /**
   * Whether the AI judged this email to actually warrant a reply.
   * `null` = not yet assessed, and is treated as "needs a reply" everywhere
   * (see Email.requiresReply in schema.prisma) so nothing disappears from
   * Unreplied while the classifier is catching up.
   */
  requiresReply?: boolean | null;
  /** "NEEDS_REPLY" | "ACKNOWLEDGMENT" | "INFORMATIONAL" | "AUTOMATED" */
  replyClassification?: string | null;
  // Omitted from the list endpoint (GET /api/emails) to keep the inbox
  // payload light; only present once the per-email detail fetch
  // (GET /api/emails/:id) resolves. EmailBody/selectedListItem already
  // tolerate this being absent and fall back to `snippet`.
  bodyText?: string | null;
  // Same lazily-loaded shape as bodyText above -- only present after
  // GET /api/emails/:id resolves. Real content for messages that were
  // HTML-only (most marketing/invoice/notification mail); EmailBody
  // renders this in a sandboxed iframe when present.
  bodyHtml?: string | null;
  snippet: string | null;
  category?: { label: string; confidence: number | null } | null;
  attachments?: AttachmentRecord[];
}

export interface SentRecord {
  replyId: string;
  sentAt: string;
  wasAIDraft: boolean;
  wasAIEdited: boolean;
  replyTimeSec: number;
  email: EmailRecord;
}

export type EmailFilter =
  | "all"
  | "unread"
  | "read"
  | "replied"
  | "unreplied"
  | "sent"
  | "promotions"
  | "cc"
  | "no_reply";

export interface EmailListParams {
  filter?: EmailFilter;
  search?: string;
}

/**
 * Translates the employee-app's filter pills into the query params emails.ts
 * actually understands.
 *
 * `replied`/`unreplied` are now resolved server-side via `replyStatus` rather
 * than by filtering the fetched page client-side. The old approach silently
 * under-reported on any mailbox with more than one page of mail: it could
 * only ever hide rows from the 100 it happened to fetch, so "Unreplied" was
 * really "unreplied among the 100 most recent". Server-side filtering is also
 * what lets Unreplied exclude no-reply-needed mail correctly.
 */
function filterToParams(filter: EmailListParams["filter"]): Record<string, string> {
  switch (filter) {
    case "unread":
      return { unreadOnly: "true" };
    case "replied":
      return { replyStatus: "replied" };
    case "unreplied":
      return { replyStatus: "unreplied" };
    case "no_reply":
      return { replyStatus: "no_reply_needed" };
    case "cc":
      return { ccOnly: "true" };
    case "promotions":
      return { categoryLabel: "Spam/Promotional" };
    default:
      return {};
  }
}

export const emailsApi = {
  async list(params: EmailListParams): Promise<EmailRecord[]> {
    // "Sent" is backed by the Reply table (GET /api/emails/sent), not
    // Email rows — map each reply's parent email into the same EmailRecord
    // shape so the rest of the UI (list rendering, selection, detail fetch)
    // doesn't need a special case. isReplied is always true here by
    // definition; subject gets a "Re:" prefix so sent items are visually
    // distinguishable from the inbox view of the same underlying email.
    if (params.filter === "sent") {
      const sent = await emailsApi.sent();
      return sent.map((r) => ({
        ...r.email,
        id: r.email.id,
        subject: r.email.subject ? `Re: ${r.email.subject.replace(/^Re:\s*/i, "")}` : "Re:",
        isReplied: true,
        snippet: `You replied${r.wasAIDraft ? " (AI-assisted)" : ""}`,
      }));
    }

    const query = new URLSearchParams({ limit: "100", ...filterToParams(params.filter) });
    if (params.search) query.set("search", params.search);
    const data = await get<{ emails: EmailRecord[] }>(`/api/emails?${query.toString()}`);
    let emails = data.emails;
    // Promotional mail has its own mailbox (the "promotions" filter above),
    // so every other mailbox — including "all" — should exclude it rather
    // than mixing it back in. Only the "promotions" view itself should see it.
    // "no_reply" is the other exception: promotional mail is by definition
    // no-reply-needed, so excluding it there would leave that view claiming
    // less is being filtered out than actually is.
    if (params.filter !== "promotions" && params.filter !== "no_reply") {
      emails = emails.filter((e) => e.category?.label !== "Spam/Promotional");
    }
    // Filters emails.ts doesn't support server-side are applied here.
    // CC'd mail is deliberately NOT stripped from the other views — being
    // copied in is an extra lens on the same inbox, not a separate mailbox,
    // so "cc" is additive rather than exclusive (unlike promotions).
    if (params.filter === "read") emails = emails.filter((e) => e.isRead);
    return emails;
  },
  /** GET /api/emails/sent — real outgoing-mail history, backed by the Reply table (an Email row is never created for a sent reply). */
  sent: () => get<{ sent: SentRecord[] }>("/api/emails/sent").then((d) => d.sent),
  get: (id: string) => get<{ email: EmailRecord }>(`/api/emails/${id}`).then((d) => d.email),
  /** Full thread for an email (same threadId, same mailbox), oldest-first. */
  thread: (id: string) => get<{ thread: EmailRecord[] }>(`/api/emails/${id}/thread`).then((d) => d.thread),
  sync: () => post<{ synced: number }>("/api/emails/sync"),
  patch: (id: string, data: { isRead?: boolean; isStarred?: boolean; isTrashed?: boolean }) =>
    patch<{ email: EmailRecord }>(`/api/emails/${id}`, data),
  insights: (id: string) =>
    get<{
      summary: string | null;
      priorityScore: number | null;
      priorityRationale: string | null;
      suggestedReply: string | null;
      summaryActionId: string | null;
      priorityActionId: string | null;
      suggestedReplyActionId: string | null;
    }>(`/api/emails/${id}/insights`),
  generateSummary: (id: string, force = false) => post<{ summary: string; actionId?: string }>(`/api/emails/${id}/summary`, { force }),
  generatePriority: (id: string, force = false) =>
    post<{ priorityScore: number; priorityRationale: string; actionId?: string }>(`/api/emails/${id}/priority`, { force }),
  generateSuggestedReply: (id: string, force = false) =>
    post<{ suggestedReply: string; actionId?: string }>(`/api/emails/${id}/suggested-reply`, { force }),
  /** Tells the backend whether an AI suggestion (summary/priority/reply) was actually used — feeds DailyAnalytics.aiAcceptanceRate. */
  recordOutcome: (aiActionId: string, accepted: boolean) =>
    post<{ success: boolean }>("/api/emails/ai-actions/outcome", { aiActionId, accepted }),
  /** Direct-download URL for an inbound attachment; the browser handles auth via the existing session cookie is NOT used here — this opens in-tab so it relies on the Authorization header, hence why callers fetch+blob rather than a plain <a href>. */
  attachmentUrl: (emailId: string, attachmentId: string) => `${API_URL}/api/emails/${emailId}/attachments/${attachmentId}`,
  async downloadAttachment(emailId: string, attachment: AttachmentRecord) {
    const headers = new Headers();
    if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
    const res = await fetch(`${API_URL}/api/emails/${emailId}/attachments/${attachment.id}`, {
      headers,
      credentials: "include",
    });
    if (!res.ok) throw new ApiError(`Failed to download attachment (${res.status})`, res.status);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = attachment.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
  reply: (id: string, data: { body: string; wasAIDraft?: boolean; wasAIEdited?: boolean; attachments?: { filename: string; mimeType: string; data: string }[] }) =>
    post<{ reply: unknown }>(`/api/emails/${id}/reply`, data),
  saveManual: (data: { subject?: string; fromAddress?: string; bodyText: string }) =>
    post<{ email: EmailRecord }>("/api/emails", data).then((d) => d.email),
};

// ---------------------------------------------------------------------------
// MIS Daily Work Report (backend: routes/msi.ts)
// ---------------------------------------------------------------------------

export interface MsiReport {
  id: string;
  reportDate: string; // YYYY-MM-DD business day, decided by the server
  fileName: string;
  fileType: string;
  fileSize: number;
  importantMessage: string | null;
  hasImportantMessage: boolean;
  status: string;
  submittedAt: string;
  updatedAt: string;
  expiresAt: string;
}

/** One day's MIS spreadsheet check (backend misService.getMisStatusForDate). */
export interface MsiMis {
  status: "COMPLETE" | "INCOMPLETE" | "MISSING" | "ERROR" | "NOT_CHECKED" | "OFF";
  submitted: boolean;
  completedAt: string | null;
  missingColumns: string[];
  sources: {
    id: string;
    label: string;
    fileName: string | null;
    webUrl: string;
    status: MsiMis["status"];
    rowCount: number;
    missingColumns: string[];
    blanks: { sheet: string; cell: string; field: string }[];
    note: string | null;
    checkedAt: string | null;
    completedAt?: string | null;
    /** When the Excel file was last saved, and by whom (OneDrive / SharePoint). */
    fileSavedAt?: string | null;
    fileSavedBy?: string | null;
  }[];
}

export interface MyCircle {
  month: string;
  title: string;
  today: string;
  yesterday: string;
  days: { date: string; day: number; dow: string; isOff: boolean }[];
  codes: { code: string; label: string; meaning: string; isCircle: boolean; tone: string }[];
  rules: string[];
  status?: { final: boolean; text: string };
  row: {
    name?: string;
    cells: Record<
      string,
      {
        code: string | null;
        source: string | null;
        note: string | null;
        pending: boolean;
        reason?: string | null;
        markedBy?: string | null;
        /** Deadline, what the file showed then, when the Excel was saved. */
        evidence?: { lines: string[]; filledLateAt: string | null; deadline: string } | null;
      }
    >;
    summary: { circles: number; broughtForward: number; carryForward: number; pendingCircles: number; deductionDays: number; untilNextDeduction: number; message: string };
  } | null;
}

export interface MisDayResult {
  date: string;
  label: string;
  mis: MsiMis;
  /** Approved leave (OL planned / EL emergency) or an HR mark — no MIS needed. */
  excused?: { code: string; reason: string } | null;
}

export interface MsiToday {
  reportDate: string;
  timezone: string;
  serverTime: string;
  submitted: boolean;
  report: MsiReport | null;
  /** MIS checks for the last working day and the one before (empty when no MIS spreadsheet is linked). */
  misDays?: MisDayResult[];
  rules: { maxFileBytes: number; allowedExtensions: string[]; retentionDays: number; maxMessageChars: number };
}

export interface MsiRecent {
  retentionDays: number;
  days: { date: string; label: string; submitted: boolean; report: MsiReport | null }[];
}

export interface MsiUploadBody {
  file?: { fileName: string; dataBase64: string } | null;
  importantMessage?: string | null;
}

/**
 * JSON upload with real progress. fetch() can't report upload progress, so
 * this one call uses XMLHttpRequest (built into the browser — no new
 * dependency). Same auth contract as request(): Bearer token, one silent
 * refresh + retry on 401.
 */
function sendWithProgress<T>(
  method: "POST" | "PATCH",
  path: string,
  body: MsiUploadBody,
  onProgress?: (pct: number) => void,
  _retried = false,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, `${API_URL}${path}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/json");
    if (accessToken) xhr.setRequestHeader("Authorization", `Bearer ${accessToken}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onerror = () => reject(new ApiError("Upload failed. Please try again.", 0));
    xhr.onload = async () => {
      if (xhr.status === 401 && !_retried && (await tryRefresh())) {
        sendWithProgress<T>(method, path, body, onProgress, true).then(resolve, reject);
        return;
      }
      let data: any = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        // non-JSON (e.g. proxy error page)
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data as T);
      else {
        const err = new ApiError(data?.error ?? "Upload failed. Please try again.", xhr.status) as ApiError & { code?: string };
        err.code = data?.code;
        reject(err);
      }
    };
    xhr.send(JSON.stringify(body));
  });
}

export const msiApi = {
  today: () => get<MsiToday>("/api/msi/reports/today"),
  /** Re-read my MIS spreadsheet now. */
  checkMis: () => request<{ misDays: MisDayResult[] }>("/api/mis/me/check", { method: "POST" }),
  /** My row of the monthly MIS Circle Report. */
  myCircle: (month?: string) => get<MyCircle>(`/api/mis/me/circle${month ? `?month=${month}` : ""}`),
  /** Saves my month of the Circle Report as an Excel file (circles, reasons, salary deduction). */
  async downloadMyCircle(month: string) {
    const doFetch = () => {
      const headers = new Headers();
      if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
      return fetch(`${API_URL}/api/mis/me/circle/export?month=${encodeURIComponent(month)}`, { headers, credentials: "include" });
    };
    let res = await doFetch();
    if (res.status === 401 && (await tryRefresh())) res = await doFetch();
    if (!res.ok) throw new ApiError("Couldn't download the Circle Report. Please try again.", res.status);
    const cd = res.headers.get("Content-Disposition") ?? "";
    const name = /filename\*=UTF-8''([^;]+)/.exec(cd)?.[1];
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = name ? decodeURIComponent(name) : `MIS CIRCLE REPORT ${month}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
  recent: () => get<MsiRecent>("/api/msi/reports/my-reports"),
  submit: (body: MsiUploadBody, onProgress?: (pct: number) => void) =>
    sendWithProgress<{ report: MsiReport }>("POST", "/api/msi/reports", body, onProgress).then((d) => d.report),
  update: (id: string, body: MsiUploadBody, onProgress?: (pct: number) => void) =>
    sendWithProgress<{ report: MsiReport }>("PATCH", `/api/msi/reports/${id}`, body, onProgress).then((d) => d.report),
  withdraw: (id: string) => request<void>(`/api/msi/reports/${id}`, { method: "DELETE" }),
  async download(report: Pick<MsiReport, "id" | "fileName">) {
    const doFetch = () => {
      const headers = new Headers();
      if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
      return fetch(`${API_URL}/api/msi/reports/${report.id}/download`, { headers, credentials: "include" });
    };
    let res = await doFetch();
    if (res.status === 401 && (await tryRefresh())) res = await doFetch();
    if (!res.ok) throw new ApiError("This report file is no longer available.", res.status);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = report.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};
