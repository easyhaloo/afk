export const WORKSPACE_CONSENT_KEY = 'afk.workspace.consent';
let sessionConsent = false;

export function hasWorkspaceConsent(): boolean {
  if (sessionConsent) return true;
  if (typeof window === 'undefined') return false;
  try {
    sessionConsent = window.sessionStorage.getItem(WORKSPACE_CONSENT_KEY) === '1';
  } catch {
    return false;
  }
  return sessionConsent;
}

export function grantWorkspaceConsent(): void {
  sessionConsent = true;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(WORKSPACE_CONSENT_KEY, '1');
  } catch {
    // Keep the in-memory flag when sessionStorage is unavailable.
  }
}

export function clearWorkspaceConsent(): void {
  sessionConsent = false;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(WORKSPACE_CONSENT_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}
