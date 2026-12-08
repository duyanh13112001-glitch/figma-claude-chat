# Claude for Figma: Console MCP tools trong một plugin

Plugin Figma có khung chat Claude ngay trên màn hình Figma. Claude đọc và sửa file đang mở bằng **toàn bộ bộ tool của [Figma Console MCP](https://github.com/southleft/figma-console-mcp)** (141 tool), chạy thẳng qua Figma Plugin API. Không cần Claude Desktop, không cần MCP server, không cần WebSocket: plugin tự gọi Claude API bằng API key của bạn.

![Khung chat](test/screenshot.png)

## Cài đặt (Figma Desktop)

1. Tải repo này về máy (Code › Download ZIP rồi giải nén, hoặc `git clone`).
   Thư mục `dist/` đã có sẵn bản build, không cần cài Node nếu chỉ dùng.
2. Mở **Figma Desktop**, mở một file bất kỳ.
3. Menu **Plugins › Development › Import plugin from manifest…**, chọn file `manifest.json` ở thư mục gốc của repo.
4. Chạy plugin: **Plugins › Development › Claude for Figma (Console MCP tools)**.
5. Lần đầu plugin mở phần **Settings**:
   - **Claude API key**: tạo ở [platform.claude.com › API keys](https://platform.claude.com/settings/keys).
   - **Figma personal access token** (không bắt buộc): chỉ cần cho các tool đọc Figma REST API (comment, lịch sử version, thư viện đã publish, analytics). Tạo trong Figma › Settings › Security › Personal access tokens.
   - Model mặc định `claude-opus-5-5`, effort `high`. Có thể đổi sang `claude-sonnet-5-5` cho rẻ và nhanh hơn.

Key và token được lưu bằng `figma.clientStorage`: chỉ plugin này đọc được, và chỉ nằm trên máy bạn.

## Cách dùng

Chọn layer trên canvas rồi gõ yêu cầu, ví dụ:

- "Đổi padding và gap của card này sang các biến spacing"
- "Tạo component set Button với Primary/Secondary và Default/Hover/Disabled"
- "Kiểm tra accessibility của frame đang chọn"
- "Chụp màn hình rồi nói xem chỗ nào chưa ổn"

Mỗi lượt gửi kèm tên page và danh sách layer đang chọn, nên không cần mô tả lại. Có thể dán ảnh (Ctrl/Cmd+V) vào ô chat. Nút **Stop** dừng giữa chừng, nút **＋** mở cuộc chat mới, nút **⚒** xem danh sách tool.

## Cách hoạt động

```
Khung chat (ui.html, iframe)                          Main thread (code.js)
  Claude API  ◄── fetch ──►  vòng lặp tool use          Desktop Bridge của Console MCP
  141 tool của Console MCP (code gốc)  ── postMessage ──►  figma.* Plugin API
```

- **Code tool là code gốc của Console MCP**, đặt trong `vendor/figma-console-mcp/` (MIT). Trong MCP server, mỗi tool đăng ký lên `McpServer` và gửi lệnh tới plugin Desktop Bridge qua WebSocket. Ở đây `src/ui/tool-host.ts` dựng một `McpServer` giả để gom đúng các lần đăng ký đó (tên, mô tả, schema, handler), và một "WebSocket server" giả chuyển từng lệnh sang main thread bằng `postMessage`. Main thread chính là `code.js` của Desktop Bridge.
- `scripts/build.mjs` tách lớp lệnh của `ui.html` gốc (bỏ phần WebSocket) và nhóm tool design system viết inline trong `src/local.ts`, rồi bundle tất cả bằng esbuild thành một `dist/ui.html`.
- 141 tool tốn khoảng 50k token mỗi request, nên plugin luôn nạp 14 tool hay dùng (`figma_execute`, `figma_get_selection`, `figma_take_screenshot`…) và để phần còn lại sau **tool search** phía server: Claude tự tìm và API nạp tool cần dùng. Có thể đổi sang "gửi tất cả tool" trong Settings.
- Gọi Claude API bằng SDK chính thức `@anthropic-ai/sdk` (streaming, adaptive thinking, prompt caching, server-side fallback khi model từ chối). SDK chạy trong trình duyệt với `dangerouslyAllowBrowser`, tức là gửi header `anthropic-dangerous-direct-browser-access`. Chấp nhận được vì đây là plugin dùng riêng, key là của chính bạn.

## Tool nào chạy được

Danh sách đầy đủ: [TOOLS.md](TOOLS.md). Vài chỗ đã chuyển cho hợp với môi trường plugin:

| Tool | Trong plugin |
|---|---|
| `figma_get_console_logs`, `figma_watch_console`, `figma_clear_console` | Bắt `console.*` trong sandbox của plugin (code chạy qua `figma_execute` và các tool khác). |
| `figma_take_screenshot`, `figma_capture_screenshot` | `exportAsync`, ảnh gửi thẳng cho Claude xem. |
| `figma_navigate` | Đi tới page hoặc node trong file này theo `node-id`. Plugin không mở được file khác. |
| `figma_reload_plugin`, `figma_reconnect` | Đọc lại thông tin file, selection, biến (reload thật sẽ đóng khung chat). |
| `figma_list_open_files`, `figma_get_status` | Chỉ thấy file đang mở plugin. |
| `figma_scan_code_accessibility` | axe-core chạy trong iframe sandbox có CSP, script trong HTML được quét không chạy (thay cho JSDOM). |
| Tool REST (comment, version, library, analytics) | Cần Figma personal access token trong Settings. |

Không chuyển được, vì cần thứ mà plugin không có:

| Tool | Lý do |
|---|---|
| `figma_ds_analyze`, `figma_ds_extract_tokens`, `figma_ds_extract_component`, `figma_ds_scaffold`, `figma_ds_setup_storybook`, `figma_ds_status`, `figma_ds_verify` | Đọc và ghi codebase trên ổ đĩa. |
| `figma_preview_code_connect`, `figma_publish_code_connect`, `figma_unpublish_code_connect` | Chạy Code Connect CLI trong repo của bạn. (Các tool Code Connect còn lại chạy được với file truyền trực tiếp.) |
| `figma_import_html` | Điều khiển Chrome headless để chụp trang web. |
| `figma_execute_across_files`, `figma_pair_plugin` | Cần plugin mở ở nhiều file cùng lúc / cloud relay. |
| `figma_enable_toolsets`, `figma_call` | Công tắc danh sách tool của MCP; ở đây tool search làm việc đó. |

## Build từ source

Cần Node 20 trở lên.

```bash
npm install
npm run build        # dist/code.js + dist/ui.html
npm run watch        # build lại khi sửa code (bản không minify: node scripts/build.mjs --dev)
npm run list-tools   # in danh sách tool, cập nhật TOOLS.md
npm run typecheck
node test/e2e.mjs    # test khói trong Chrome headless: figma giả + Claude API giả, không tốn token
```

Sau khi build, trong Figma chỉ cần chạy lại plugin (không phải import lại manifest).

Gỡ lỗi: trong Figma Desktop mở **Plugins › Development › Show/Hide console**. Biến `__claudeTools` trong console của iframe chứa toàn bộ tool, gọi thử được: `await __claudeTools.get("figma_get_status").run({ probe: true })`.

### Cập nhật Console MCP

Bản vendored ghi commit gốc ở `vendor/figma-console-mcp/UPSTREAM_COMMIT`. Để lên bản mới: chép `src/`, `figma-desktop-bridge/` và `LICENSE` của bản mới vào `vendor/figma-console-mcp/`, rồi `npm run build && npm run list-tools && node test/e2e.mjs`. Nếu upstream đổi cấu trúc `ui.html`, `local.ts` hoặc lệnh `showUI` trong `code.js`, build sẽ báo marker nào không tìm thấy.

## Cấu trúc

```
manifest.json                 manifest plugin (trỏ vào dist/)
src/main/chat-main.js         phần thêm vào main thread: lưu settings, notify, resize
src/ui/main.ts                khung chat
src/ui/agent.ts               vòng lặp Claude API + tool use
src/ui/tool-host.ts           McpServer giả + connector giả, đăng ký tool của Console MCP
src/ui/local-tools.ts         các tool upstream viết inline trong local.ts (console, status, selection…)
src/shims/                    thay thế module Node (fs, pino, jsdom…) trong trình duyệt
scripts/build.mjs             tách code từ vendor, bundle, ghép dist/
vendor/figma-console-mcp/     code gốc Figma Console MCP (MIT)
test/e2e.mjs                  test khói
```

## Giấy phép

Code của Figma Console MCP trong `vendor/` thuộc Southleft và các contributor, giấy phép MIT (`vendor/figma-console-mcp/LICENSE`). Phần còn lại của repo cũng dùng MIT.
