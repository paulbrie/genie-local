// Spiridush Portal: the toolbar button opens the side panel. Nothing else runs in the background, and nothing is kept here.
chrome.runtime.onInstalled.addListener(async () => {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (e) {
    console.error("side panel behaviour", e);
  }
});
