# weekly-notes

Plugin Claude Code giúp tổng hợp hoạt động trong tuần và soạn báo cáo tuần.

## Chức năng

- Thu thập hoạt động 7 ngày gần nhất: các phiên Claude Code, git commit, và (tuỳ chọn) tin nhắn Slack qua connector Slack của claude.ai.
- Soạn bản nháp báo cáo tuần dạng JSON, hỏi lại bạn những điểm còn thiếu.
- Sau khi bạn duyệt, nộp báo cáo bằng CLI `wr`.

## Yêu cầu

- Claude Code
- Node.js >= 20
- CLI `wr` (weekly-report-cli): công cụ nội bộ của công ty, đã cài và đăng nhập bằng `wr login`, chỉ truy cập được trong mạng LAN công ty. Hãy hỏi team lead để được hướng dẫn cài đặt.
- (Tuỳ chọn) Slack connector đã kết nối trong cài đặt claude.ai

## Cài đặt

Trong Claude Code:

```
/plugin marketplace add keibn29/weekly-notes-skill
/plugin install weekly-notes@weekly-notes-marketplace
```

Hoặc từ shell:

```
claude plugin marketplace add keibn29/weekly-notes-skill
claude plugin install weekly-notes@weekly-notes-marketplace
```

Cập nhật:

```
claude plugin marketplace update weekly-notes-marketplace
claude plugin update weekly-notes@weekly-notes-marketplace
```

Cài thủ công (không dùng plugin): copy thư mục `skills/weekly-notes` vào `~/.claude/skills/`.

Lưu ý: nếu bạn đã có sẵn `~/.claude/skills/weekly-notes`, hãy xoá nó trước khi cài plugin để tránh bị trùng skill.

## Sử dụng

```
/weekly-notes:weekly-notes
/weekly-notes:weekly-notes --week 2026-W47
/weekly-notes:weekly-notes --days 10 --exclude my-secret-project
/weekly-notes:weekly-notes --no-slack
```

Hoặc chỉ cần nói: "tổng hợp tuần" / "viết báo cáo tuần".

Các tham số: `--week`, `--days`, `--since`, `--until`, `--exclude <pattern>`, `--no-config-exclude`, `--no-slack`.

## Cấu hình

File `~/.config/weekly-notes.json` (tôn trọng `XDG_CONFIG_HOME`) chứa danh sách project cần loại khỏi báo cáo:

```json
{ "exclude": ["my-secret-project", "scratch*"], "slack_server": "slack" }
```

Pattern so khớp không phân biệt hoa thường với tên thư mục project/git repo, `*` là glob; `~` loại các phiên chạy ngay tại thư mục home.

## Dùng Slack account riêng cho từng máy

Connector Slack của claude.ai gắn với tài khoản Claude, nên 2 máy dùng chung 1 tài khoản Claude sẽ dùng chung 1 Slack account. Để mỗi máy dùng Slack account riêng, hãy thêm Slack MCP server chính thức ở local:

1. Thêm server:
   ```
   claude mcp add --transport http --scope user slack https://mcp.slack.com/mcp
   ```
   Rồi chạy `/mcp` trong Claude Code, chọn `slack` -> Authenticate và đăng nhập bằng Slack account của máy đó (token chỉ lưu trên máy đó).
2. Nếu OAuth báo thiếu client ID, thêm server kèm client ID (đây là client ID mà cấu hình plugin Claude Code của chính Slack dùng):
   ```
   claude mcp add --transport http --scope user --client-id 1601185624273.8899143856786 --callback-port 3118 slack https://mcp.slack.com/mcp
   ```
   Các cờ `--client-id` và `--callback-port` đã được kiểm tra qua `claude mcp add --help`. Tên field tương đương trong `~/.claude.json` (`oauth.clientId`, `oauth.callbackPort`) CHƯA được kiểm tra, hãy đối chiếu với tài liệu MCP hiện tại của Claude Code nếu muốn sửa tay file này.
3. Ẩn connector claude.ai trên máy đó để không bị lẫn (các connector khác vẫn dùng bình thường), chọn một trong hai:
   - Thêm vào `~/.claude/settings.json`: `"deniedMcpServers": [{"serverName": "claude.ai Slack"}]` (tên field chưa được kiểm tra, hãy đối chiếu tài liệu settings).
   - Hoặc đặt `"slack_server": "slack"` trong `~/.config/weekly-notes.json`. Giá trị khác: `"claude_ai"` (dùng connector), `"off"` (bỏ qua Slack).
4. Lưu ý: workspace phải cho phép tích hợp Slack MCP (admin duyệt). Nếu connector claude.ai đã dùng được trong workspace đó thì nhiều khả năng đã được cho phép.
5. Kiểm tra: `claude mcp list`.

Thứ tự chọn nguồn Slack của skill: `slack_server` trong config; nếu không có thì ưu tiên tool `mcp__slack__*` (local) khi có; cuối cùng mới dùng connector claude.ai.

## English

A Claude Code plugin that collects your last week of activity (Claude Code sessions, git commits, optional Slack via the claude.ai Slack connector), drafts a weekly report JSON for your review, and submits it with the internal `wr` CLI (company LAN only; ask your team lead for install instructions). Install with `/plugin marketplace add keibn29/weekly-notes-skill` then `/plugin install weekly-notes@weekly-notes-marketplace`. Requires Node >= 20. Remove any local `~/.claude/skills/weekly-notes` to avoid duplicates.

## License

MIT
