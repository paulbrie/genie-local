// Spiridush Portal's side panel: a thin shell around the project portal's page (https://<server>/…/portal), which is
// served by the Spiridush server and so always its latest. The shell holds no code of the portal: it frames the page
// and adds the one thing a web page can't see, the tab the person is on (its address, title and a screenshot),
// when they click "Attach this page".
//
// The page and the shell talk with postMessage, each checking who the other is:
//   page  → shell  { type: "spiridus-portal:ready", canTicket }      it loaded, and whether this person may file requests
//   shell → page   { type: "spiridus-portal:page", url, title, screenshot }   the tab to attach (screenshot: a JPEG data URL, or null)

const $ = (id) => document.getElementById(id);
const setup = $("setup");
const app = $("app");
const frame = $("frame");
const attach = $("attach");
const note = $("note");

/** `{ page, token }` of an invitation link (https://host/base/portal#token), or null. */
function parseLink(text) {
  try {
    const u = new URL(text.trim());
    const token = u.hash.slice(1);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return null;
    if (!/\/portal$/.test(u.pathname) || !/^[\w-]{40,64}$/.test(token)) return null;
    return { page: u.origin + u.pathname, token };
  } catch {
    return null;
  }
}

let origin = null; // the portal's origin: the only one the shell listens to and talks to

async function show() {
  const { portal } = await chrome.storage.local.get("portal");
  if (!portal) {
    app.hidden = true;
    setup.hidden = false;
    frame.removeAttribute("src");
    origin = null;
    return;
  }
  origin = new URL(portal.page).origin;
  attach.disabled = true;
  note.textContent = "";
  setup.hidden = true;
  app.hidden = false;
  // The token rides in the fragment, as in the link itself: never sent to the server as part of the address.
  frame.src = `${portal.page}#${portal.token}`;
}

setup.addEventListener("submit", async (e) => {
  e.preventDefault();
  const portal = parseLink($("link").value);
  const error = $("setup-error");
  if (!portal) {
    error.textContent = "That doesn't look like an invitation link.";
    error.hidden = false;
    return;
  }
  error.hidden = true;
  $("link").value = "";
  await chrome.storage.local.set({ portal });
  await show();
});

$("change").addEventListener("click", async () => {
  if (!confirm("Use another invitation link? The panel opens that one from now on (the portal inside keeps every project you've opened).")) return;
  await chrome.storage.local.remove("portal");
  await show();
});

window.addEventListener("message", (e) => {
  if (!origin || e.origin !== origin || e.source !== frame.contentWindow) return;
  if (e.data?.type === "spiridus-portal:ready") attach.disabled = !e.data.canTicket;
});

const say = (text) => {
  note.textContent = text;
  if (text) setTimeout(() => note.textContent === text && (note.textContent = ""), 6000);
};

attach.addEventListener("click", async () => {
  if (!origin) return;
  attach.disabled = true;
  try {
    // First, while the click still counts: Chrome asks once for leave to see pages (needed for a screenshot).
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: ["<all_urls>"] });
    } catch {
      /* asked outside a click, or refused by policy: the address still goes */
    }
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.url || !/^https?:/.test(tab.url)) {
      say("This tab can't be attached. Open the page you mean and try again.");
      return;
    }
    let screenshot = null;
    if (granted) {
      try {
        screenshot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
      } catch {
        /* a page Chrome won't capture: the address still goes */
      }
    }
    frame.contentWindow.postMessage({ type: "spiridus-portal:page", url: tab.url, title: tab.title ?? "", screenshot }, origin);
    say(screenshot ? "Attached, with a screenshot." : "Attached (no screenshot).");
  } catch (e) {
    console.error("attach", e);
    say("Couldn't attach this page.");
  } finally {
    attach.disabled = false;
  }
});

void show();
