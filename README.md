# Claude for Figma: Console MCP tools trong một plugin

Plugin Figma có khung chat Claude ngay trên màn hình Figma. Chọn frame hoặc layer trên canvas rồi nhờ Claude sửa, như một Figma agent. Claude chạy bằng **Claude Code trên máy bạn, với tài khoản Pro/Max đã đăng nhập**: không cần API key. Claude đọc và sửa file đang mở bằng **toàn bộ bộ tool của [Figma Console MCP](https://github.com/southleft/figma-console-mcp)** (141 tool).

![Khung chat](test/screenshot.png)

## Cài đặt trên Windows

Cần: Figma Desktop, Node.js 20 trở lên (nên dùng 22 LTS), Claude Code đã đăng nhập.

1. **Đăng nhập Claude Code một lần** (bỏ qua nếu đã dùng `claude` trên máy này): mở PowerShell, chạy `claude`, gõ `/login`, chọn tài khoản Claude (gói Max). Chưa có Claude Code thì cài: `npm install -g @anthropic-ai/claude-code`.
2. **Cập nhật Node.js** nếu cần: `winget upgrade OpenJS.NodeJS.LTS` (chưa có thì `winget install OpenJS.NodeJS.LTS`). Kiểm tra bằng `node -v`.
3. Giải nén repo (hoặc file zip) vào một chỗ cố định, ví dụ `C:\Tools\figma-claude-chat`. Đừng để trong Downloads rồi xoá: cầu nối chạy từ chính thư mục này.
4. Vào thư mục `bridge`, bấm đúp **`setup-windows.cmd`**. File này cài thư viện, thêm cầu nối vào khởi động cùng Windows và bật nó luôn.
5. Mở **Figma Desktop**, mở một file, vào **Plugins › Development › Import plugin from manifest…**, chọn `manifest.json` ở thư mục gốc.
6. Chạy **Plugins › Development › Claude for Figma (Console MCP tools)**. Chấm xanh cạnh chữ Claude nghĩa là đã nối với Claude Code.

Từ đó về sau không cần làm gì nữa: cầu nối tự chạy ngầm mỗi khi đăng nhập Windows (gần như không tốn CPU, RAM khi rảnh), mở Figma là dùng được. Figma không cho plugin tự mở khi bật app, nên vẫn mở plugin bằng menu Plugins; mẹo: **Ctrl+Alt+P** chạy lại plugin vừa dùng.

**Tự cập nhật:** mỗi lần đăng nhập Windows, cầu nối kiểm tra GitHub và tự tải bản mới (git pull nếu thư mục là bản git clone, không thì tải zip; zip cần repo để public). Muốn cập nhật ngay: bấm đúp `bridge\update-windows.cmd`, rồi đóng và mở lại plugin trong Figma. Log ở `.figma-claude-bridge\update.log`.

Gỡ tự khởi động: bấm đúp `bridge\uninstall-windows.cmd`. Xem trạng thái: `npm run status` trong thư mục `bridge`.

macOS/Linux: trong `bridge/` chạy `npm install` rồi `npm run install-autostart` (macOS dùng LaunchAgent).

## Cách dùng

Chọn layer trên canvas rồi gõ yêu cầu, ví dụ:

- "Đổi padding và gap của card này sang các biến spacing"
- "Tạo component set Button với Primary/Secondary và Default/Hover/Disabled"
- "Kiểm tra accessibility của frame đang chọn"
- "Chụp màn hình rồi nói xem chỗ nào chưa ổn"

Mỗi lượt gửi kèm tên page và danh sách layer đang chọn (hiện ở chip ◆ trên đầu), nên không cần mô tả lại. Nút **Dừng** dừng giữa chừng, **＋** mở cuộc chat mới, **⚒** xem danh sách tool.

- **Gán tệp (📎):** đính kèm ảnh (PNG, JPG, GIF, WebP; ảnh quá 5 MB tự thu nhỏ), PDF (tối đa 30 MB) và file chữ/code (md, txt, csv, json, html, css, js, ts…, tối đa 1 MB). Kéo thả vào khung chat hoặc dán (Ctrl+V) cũng được.
- **Gán skill (✦):** chọn một hay nhiều skill đã cài trong Claude Code của bạn (`~/.claude/skills` và plugin đã cài). Claude nạp skill đó trước khi làm. Claude cũng tự dùng skill khi thấy hợp. Tắt trong ⚙ nếu không muốn.
- **Giới hạn gói:** thanh dưới header hiện phần trăm đã dùng của phiên 5 giờ và của tuần, cùng giờ reset (lấy từ lệnh `/usage` của Claude Code, không tốn hạn mức). Bấm vào để xem đủ các mục, kể cả riêng Opus/Sonnet và dùng thêm. Vàng khi quá 80%, đỏ khi quá 95%; hết hạn mức thì nút Gửi khoá đến giờ reset. Tự cập nhật sau mỗi lượt chat, có nút ⟳ Làm mới.

**Cài đặt (⚙):** model (mặc định theo Claude Code, hoặc Opus / Sonnet / Haiku / tên model tự nhập), mức effort, hiện tóm tắt suy nghĩ, và **Figma personal access token** (không bắt buộc, chỉ cho các tool đọc Figma REST API: comment, lịch sử version, thư viện đã publish; tạo trong Figma › Settings › Security › Personal access tokens). Mức dùng tính vào hạn mức gói Claude của bạn, như khi dùng Claude Code.

## Cách hoạt động

```
Figma plugin                                   Cầu nối trên máy (bridge/, Node)
  ui.html: khung chat + 141 tool Console MCP     ws://localhost:3923
       │  ▲   WebSocket: chat, tool_call/result  ──►  Claude Agent SDK  ──►  Claude Code (đăng nhập Max)
       ▼  │                                              ▲ MCP server "figma" trong tiến trình:
  code.js: Desktop Bridge của Console MCP                │ liệt kê tool của plugin, chuyển lệnh gọi về plugin
       │
  figma.* Plugin API
```

- **Cầu nối** (`bridge/server.mjs`, `bridge/session.mjs`) chạy Claude Code qua [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) và dùng đăng nhập sẵn có của Claude Code; nó cố ý bỏ `ANTHROPIC_API_KEY` khỏi môi trường để không bao giờ tính tiền API. Claude Code chỉ được dùng tool Figma (`mcp__figma__*`), ToolSearch, và (khi bật skill) Skill cùng Read/Glob/Grep để đọc file của skill: không sửa file trên ổ đĩa, không chạy lệnh. ToolSearch giúp Claude chỉ nạp tool cần dùng thay vì cả 141 tool.
- Cầu nối chỉ nghe trên `127.0.0.1`/`::1` và chỉ nhận kết nối từ plugin Figma. Log ở `%USERPROFILE%\.figma-claude-bridge\bridge.log`.
- **Code tool là code gốc của Console MCP**, đặt trong `vendor/figma-console-mcp/` (MIT). `src/ui/tool-host.ts` dựng một `McpServer` giả để gom các lần đăng ký tool (tên, mô tả, schema, handler), và một "WebSocket server" giả chuyển từng lệnh sang main thread bằng `postMessage`. Main thread chính là `code.js` của Desktop Bridge.
- `scripts/build.mjs` tách lớp lệnh của `ui.html` gốc và nhóm tool design system viết inline trong `src/local.ts`, rồi bundle tất cả bằng esbuild thành một `dist/ui.html`.

## Khi có trục trặc

| Hiện tượng | Cách xử lý |
|---|---|
| Banner vàng "Chưa thấy cầu nối Claude Code" | Chạy `bridge\setup-windows.cmd` lại, hoặc `npm start` trong `bridge` để xem lỗi trực tiếp. |
| "Claude Code chưa đăng nhập" | Mở terminal, chạy `claude`, gõ `/login`. |
| Báo không chạy được Claude Code | Chạy lại `npm install` trong `bridge`. Nếu vẫn lỗi, đặt biến môi trường `CLAUDE_CODE_PATH` trỏ tới `claude.exe`. |
| Cổng 3923 bị chiếm | Đặt biến môi trường `FIGMA_CLAUDE_PORT` cho cầu nối, và sửa `BRIDGE_URL` trong `src/ui/bridge-connection.ts` + `manifest.json`, rồi build lại. |
| Cần xem chi tiết | Đặt `FIGMA_CLAUDE_DEBUG=1` rồi `npm start` trong `bridge`; log ở `.figma-claude-bridge\bridge.log`. |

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
npm test             # test khói trong Chrome headless: figma giả + cầu nối thật với Claude Code giả, không tốn token
```

Cần chạy `npm install` ở cả thư mục gốc và `bridge/`. Sau khi build, trong Figma chỉ cần chạy lại plugin (không phải import lại manifest).

Gỡ lỗi: trong Figma Desktop mở **Plugins › Development › Show/Hide console**. Biến `__claudeTools` trong console của iframe chứa toàn bộ tool, gọi thử được: `await __claudeTools.get("figma_get_status").run({ probe: true })`.

### Cập nhật Console MCP

Bản vendored ghi commit gốc ở `vendor/figma-console-mcp/UPSTREAM_COMMIT`. Để lên bản mới: chép `src/`, `figma-desktop-bridge/` và `LICENSE` của bản mới vào `vendor/figma-console-mcp/`, rồi `npm run build && npm run list-tools && npm test`. Nếu upstream đổi cấu trúc `ui.html`, `local.ts` hoặc lệnh `showUI` trong `code.js`, build sẽ báo marker nào không tìm thấy.

## Cấu trúc

```
manifest.json                 manifest plugin (trỏ vào dist/)
src/main/chat-main.js         phần thêm vào main thread: lưu settings, notify, resize
src/ui/main.ts                khung chat
src/ui/bridge-connection.ts   nối WebSocket tới cầu nối, chạy tool khi Claude Code gọi
bridge/                       cầu nối trên máy: Claude Agent SDK + MCP server, tự khởi động (autostart.mjs, setup-windows.cmd)
src/ui/tool-host.ts           McpServer giả + connector giả, đăng ký tool của Console MCP
src/ui/local-tools.ts         các tool upstream viết inline trong local.ts (console, status, selection…)
src/shims/                    thay thế module Node (fs, pino, jsdom…) trong trình duyệt
scripts/build.mjs             tách code từ vendor, bundle, ghép dist/
vendor/figma-console-mcp/     code gốc Figma Console MCP (MIT)
test/e2e.mjs                  test khói
```

## Giấy phép

Code của Figma Console MCP trong `vendor/` thuộc Southleft và các contributor, giấy phép MIT (`vendor/figma-console-mcp/LICENSE`). Phần còn lại của repo cũng dùng MIT.
