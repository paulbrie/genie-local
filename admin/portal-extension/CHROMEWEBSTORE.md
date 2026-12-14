# Spiridush Portal: Chrome Web Store listing

Last updated: 2026-12-08. Status: not submitted. Everything the Developer Dashboard asks for, to copy from.

## Listing

- **Name:** Spiridush Portal
- **Summary (132 max):** Your project's requests in Chrome's side panel: ask for a change with the page you're on attached, and follow it.
- **Category:** Workflow & Planning
- **Language:** English
- **Description:**
  Spiridush Portal puts your project's requests next to the page you're looking at.
  - Open the side panel and paste the invitation link the project's owner sent you.
  - See what has been asked for and where each request stands: Requested, Being built, Done.
  - Ask for a change in a few words. "Attach this page" adds the address of the tab you're on and a screenshot of it, so nobody has to ask "where did you see that?".
  - Follow the conversation on each request and answer questions.
  - Ask questions about the project in plain language.
  You need an invitation link from the owner of a project on a Spiridush server. Without one the extension does nothing.

## Single purpose

Show a Spiridush project's portal in the side panel and attach the current tab (address, title, screenshot) to a new request, when the user asks.

## Permissions justification

| Permission | Why |
| --- | --- |
| `sidePanel` | The whole interface is a side panel, opened by the toolbar button. |
| `storage` | Keeps the user's invitation link (the server's address and their access token) on this browser, so they paste it once. |
| `tabs` | Reads the active tab's address and title when the user clicks "Attach this page", to put them on their request. Never at any other time. |
| `<all_urls>` (optional host permission) | Asked the first time the user clicks "Attach this page". Chrome requires it to take a screenshot of the visible tab from a side panel (`activeTab` isn't granted by a click inside a side panel). The screenshot is taken only on that click, of the visible tab only. Refused, the request gets the address without a screenshot. |

**Remote code:** none. The side panel frames the portal's web page in an `<iframe>`; that page runs as an ordinary web page, without the extension's rights. The extension's own scripts are all in the package.

## Privacy and data use

- **Collected:** on "Attach this page" only: the active tab's address, title and a screenshot of what is visible (web history / website content). The invitation token (authentication information), stored locally.
- **Sent to:** the Spiridush server named in the user's invitation link, and nowhere else. No analytics, no third parties.
- **Not sold, not used for anything but the request the user is filing.**
- **Privacy policy URL:** to be published by the server's owner (TODO before submitting).

## Assets to prepare

- Icon 128×128: `icon128.png` (shared with Spiridush Bridge; a distinct one would be better).
- At least one screenshot, 1280×800: the side panel beside a page, with a request being written (TODO).

## Version history

- 0.1.0 (2026-12-08): first version. Side panel around the portal page, "Attach this page".

## Before submitting

- [ ] Developer account (one-time fee), publisher verified
- [ ] Privacy policy live at a public URL
- [ ] Screenshot(s)
- [ ] Upload the zip from a project's Access tab (it leaves this file and the README out)
