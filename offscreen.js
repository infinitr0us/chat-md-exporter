// Offscreen documents have DOM APIs the MV3 service worker lacks — here, only
// URL.createObjectURL. The background worker asks us to mint a blob: URL for the
// exported Markdown or HTML and to revoke it once the download reaches a terminal state.
//
// A BLOBS-reason document has no automatic lifetime limit, so we defend against
// leaks from an unexpectedly terminated service worker: every URL auto-expires
// after URL_EXPIRY_MS, and the document closes itself once no URLs remain.
const URL_EXPIRY_MS = 10 * 60 * 1000;
const ALLOWED_TYPES = new Set(["text/markdown;charset=utf-8", "text/html;charset=utf-8"]);

const liveUrls = new Set();
const expiryTimers = new Map();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) {
    return false;
  }
  if (message.kind === "create-blob-url" && typeof message.content === "string") {
    const type = ALLOWED_TYPES.has(message.mimeType) ? message.mimeType : "text/markdown;charset=utf-8";
    const blob = new Blob([message.content], { type });
    const url = URL.createObjectURL(blob);
    trackUrl(url);
    sendResponse({ url });
    return false;
  }
  if (message.kind === "revoke-blob-url" && typeof message.url === "string") {
    // Respond before releasing — releasing the last URL closes this document.
    sendResponse({ ok: true });
    releaseUrl(message.url);
    return false;
  }
  return false;
});

function trackUrl(url) {
  liveUrls.add(url);
  expiryTimers.set(
    url,
    setTimeout(() => {
      // The worker normally revokes promptly; if it died first, don't hold the
      // blob (and this document) alive for the rest of the browser session.
      releaseUrl(url);
    }, URL_EXPIRY_MS),
  );
}

function releaseUrl(url) {
  if (!liveUrls.has(url)) {
    return;
  }
  liveUrls.delete(url);
  clearTimeout(expiryTimers.get(url));
  expiryTimers.delete(url);
  URL.revokeObjectURL(url);
  if (liveUrls.size === 0) {
    window.close();
  }
}
