# Spiridush Portal (Chrome extension)

A thin shell: Chrome's side panel framing the project portal's page (`/portal` on a Spiridush server), plus one
button, "Attach this page", which hands the page the active tab's address, title and a screenshot for a new request.

- No code of the portal lives here, and none is fetched: the UI is a web page in an iframe, so it is always the
  server's latest and the extension never needs an update for it (and the Web Store's "no remotely hosted code"
  rule holds: nothing remote runs with the extension's rights).
- It learns its server from the person's invitation link (`https://<server>/admin/portal#<token>`), kept in
  `chrome.storage.local`. The same build works for every server.
- Permissions: `sidePanel`, `storage`, `tabs` (the active tab's address and title), and, asked at the first
  "Attach this page", leave to see pages (`<all_urls>`, optional), which `captureVisibleTab` needs from a side panel.
- The messages between page and shell are in `panel.js`'s header; the page's side is
  `admin/src/components/portal/portal-app.tsx`.

Download it from a project's Access tab (`/api/portal-extension`), then chrome://extensions → Developer mode →
Load unpacked. For non-technical users it has to go through the Chrome Web Store: see `CHROMEWEBSTORE.md`.
