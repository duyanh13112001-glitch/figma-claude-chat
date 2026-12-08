// ============================================================================
// Claude chat additions (appended after the upstream Desktop Bridge code.js).
// Settings live in figma.clientStorage, which only this plugin can read and
// which stays on this computer. Every other message goes to the bridge handler.
// ============================================================================
(function () {
  var SETTINGS_KEY = 'claudeChatSettings';
  var bridgeOnMessage = figma.ui.onmessage;

  figma.ui.onmessage = async function (msg) {
    if (msg && typeof msg.type === 'string' && msg.type.indexOf('CHAT_') === 0) {
      try {
        if (msg.type === 'CHAT_LOAD_SETTINGS') {
          var stored = await figma.clientStorage.getAsync(SETTINGS_KEY);
          figma.ui.postMessage({ type: 'CHAT_SETTINGS', requestId: msg.requestId, settings: stored || {} });
        } else if (msg.type === 'CHAT_SAVE_SETTINGS') {
          await figma.clientStorage.setAsync(SETTINGS_KEY, msg.settings || {});
          figma.ui.postMessage({ type: 'CHAT_SETTINGS', requestId: msg.requestId, settings: msg.settings || {} });
        } else if (msg.type === 'CHAT_NOTIFY') {
          figma.notify(String(msg.message || ''), { timeout: msg.timeout || 3000, error: !!msg.error });
        } else if (msg.type === 'CHAT_RESIZE') {
          figma.ui.resize(Math.max(320, msg.width | 0), Math.max(400, msg.height | 0));
        }
      } catch (err) {
        figma.ui.postMessage({ type: 'CHAT_ERROR', requestId: msg.requestId, error: String(err && err.message || err) });
      }
      return;
    }
    return bridgeOnMessage(msg);
  };
})();
