# ĐẶC TẢ KỸ THUẬT: SILLYTAVERN ANIMA IMAGE GENERATION EXTENSION & COMFYUI BRIDGE

> **Phiên bản tài liệu:** 2.0
> **Cập nhật lần cuối:** 2026-12-24  
> **Ghi chú:** Mục 1–8 mô tả đúng hiện trạng hiện tại của hệ thống. Mục 9 đặc tả các kiến trúc nâng cấp gồm Multi-Workflow Engine hỗ trợ cả họ Anima lẫn MiniMax H3, Background Job Queue chạy nền, xóa file ảnh vật lý trên ổ cứng, và lộ trình đề xuất.

---

## 1. Phạm vi và Mục tiêu Hệ thống

Hệ thống gồm 02 thành phần triển khai trên máy cá nhân chạy SillyTavern (ST) và 01 thành phần phục vụ kiểm thử cục bộ:

1. **SillyTavern UI Extension** (`extension/index.js`, `extension/style.css`, root `manifest.json`, extension key: `anima_image`, phiên bản UI: `v0.4.0`): Quản lý danh sách nhân vật, kích hoạt thủ công theo từng tin nhắn, gọi LLM theo Connection Profile, duyệt/chỉnh sửa tham số trước khi tạo ảnh, hiển thị/ẩn ảnh cuối tin nhắn, Lightbox xem chi tiết và gom ảnh vào khu vực Gallery. *(Đã xóa file rỗng `extension/manifest.json`; chỉ sử dụng `manifest.json` tại thư mục gốc. Lưu ý: `manifest.json` hiện còn ghi `"version": "0.1.0"`, sẽ đồng bộ trong bản cập nhật kế tiếp).*
2. **SillyTavern Server Plugin** (`server-plugin/anima-bridge/index.mjs`, plugin ID: `anima-bridge`, route: `/api/plugins/anima-bridge/*`): Trung gian HTTP giữa trình duyệt và ComfyUI (Mock cục bộ hoặc Google Colab qua Cloudflare Access), xử lý xác thực Service Token, tải ảnh tham chiếu (reference image), sanitize và ánh xạ workflow JSON, gửi `/prompt`, poll `/history`, dừng sớm khi client ngắt kết nối và lưu ảnh kết quả xuống ổ cứng cục bộ.
3. **Local Mock ComfyUI Server** (`mock-comfyui/mock-comfyui.mjs`): Máy chủ Node.js độc lập giả lập HTTP API của ComfyUI (mặc định `http://127.0.0.1:8188`, `delayMs: 800ms`, tùy chọn `--require-auth`) để kiểm thử toàn bộ luồng mà không tiêu thụ Google Colab Compute Units (CU).

### Ràng buộc cốt lõi
* **Kích hoạt:** Thủ công theo yêu cầu người dùng trên từng tin nhắn AI.
* **Cách ly API chính:** Ảnh đã tạo và metadata của extension không được đưa vào nội dung gửi lên Main Chat API.
* **Trang phục động:** Không hardcode tag trang phục mặc định; trang phục phải được LLM sinh động dựa trên văn bản định nghĩa nhân vật và ngữ cảnh đoạn chat.
* **Hỗ trợ đa cảnh / đa nhân vật:** Một tin nhắn có thể tách thành 1 hoặc nhiều cảnh; mỗi cảnh có thể dùng workflow khác nhau (hiện tại: `Anima T2I` hoặc `Anima SnapRef v3`; lộ trình Mục 9.1 mở rộng sang đa workflow / đa họ model).
* **Dữ liệu nhân vật:** Lưu trữ cục bộ trong `extensionSettings.anima_image.characters` (có thể liên kết trực tiếp SillyTavern Card qua `st_avatar`).
* **Bảo mật repo:** `credentials.json`, `data/`, `**/data/`, và `character.json` đã được đưa vào `.gitignore`.

---

## 2. Kiến trúc Tổng thể

```text
[SillyTavern Browser UI Extension — anima_image]
   │
   ├── (1) LLM Calls via ST ConnectionManagerRequestService.sendRequest()
   │       ├── Profile A: Orchestrator LLM (phân tích cảnh, nhân vật, trang phục)
   │       └── Profile B: Worker Prompt Writer LLM (sinh POSITIVE / NEGATIVE)
   │
   └── (2) Same-Origin HTTP -> /api/plugins/anima-bridge/*
           │
[SillyTavern Node.js Server Plugin — anima-bridge]  (config.yaml: enableServerPlugins: true)
   │   - Đọc CF-Access-Client-Id / CF-Access-Client-Secret từ data/credentials.json
   │   - Đọc file ảnh ref cục bộ & lưu ảnh kết quả vào data/<user>/user/images/anima_gen/
   │
   └── (3) HTTP(S) + Cloudflare Access Service Token Headers
           ├── [Dev/Test] http://127.0.0.1:8188          (mock-comfyui/mock-comfyui.mjs)
           └── [Prod]     https://colab.hfuwcsdev.id.vn  (ComfyUI trên Google Colab)
```

### Lý do kiến trúc dùng Server Plugin
* Tránh lỗi CORS preflight (`OPTIONS`) bị Cloudflare Access chuyển hướng (redirect) khi trình duyệt gửi trực tiếp custom header `CF-Access-Client-Id` / `CF-Access-Client-Secret`.
* Không lưu trữ `CF-Access-Client-Secret` trong bộ nhớ trình duyệt (`localStorage` / frontend state).
* Lưu trực tiếp file ảnh kết quả vào ổ cứng máy cục bộ để ảnh không bị mất khi phiên Colab kết thúc.

---

## 3. Đặc tả Giao tiếp và Bảo mật

### 3.1. Giao diện ST Server Plugin (`/api/plugins/anima-bridge/`)
* Hợp đồng module theo đặc tả SillyTavern Server Plugin: export `info` (`{ id: "anima-bridge", name, description }`), `init(router)`, và `exit()`.
* Yêu cầu cấu hình ST: `enableServerPlugins: true` trong `config.yaml`.

| Method | Endpoint | Chức năng (thực tế hiện tại) |
| :--- | :--- | :--- |
| `GET` | `/config` | Trả về cấu hình công khai (`target_url`, `has_cf_token`, `cf_client_id_preview`, `poll_interval_ms`, `timeout_ms`). Không trả secret. |
| `GET` | `/health` | Kiểm tra kết nối tới target ComfyUI (`GET /system_stats`, timeout `8000ms`), trả về trạng thái kết nối, mã HTTP, `error_type` (nếu lỗi) và `system_stats`. |
| `POST` | `/config/credentials` | Lưu/cập nhật URL target, Cloudflare Access Service Token (`cf_access_client_id`, `cf_access_client_secret`), `poll_interval_ms` (≥ `200ms`), `timeout_ms` (`5000`–`600000ms`), hoặc xóa token (`clear_cf_token: true`). Ghi file với mode `0o600`. |
| `POST` | `/refs/upload` | Kiểm tra dung lượng (`≤ 10 MB`) và magic bytes (`PNG` / `JPEG` / `WebP`), lưu file ảnh ref cục bộ, trả `{ ok, ref_id, filename, size, url }`. |
| `GET` | `/refs/:filename` | Trả về file ảnh ref (chống path traversal, `Cache-Control: private, max-age=3600`, `X-Content-Type-Options: nosniff`). |
| `DELETE` | `/refs/:filename` | Xóa file ảnh ref cục bộ. |
| `GET` | `/workflows` | Trả về trạng thái của các workflow (`exists`, `updated_at`, `node_count`, `node_map`, `nodes_summary`). |
| `POST` | `/workflows/upload` | Nhận workflow ComfyUI `Export (API)` JSON (từ chối UI format có mảng `nodes` + `links`), chạy `sanitizeApiWorkflow()` (loại bỏ node thiếu `class_type`), lưu file và tự gợi ý `node_map` bằng `suggestNodeMap()`. Trả `{ ok, workflow_type, node_count, removed_count, node_map, nodes_summary }`. |
| `POST` | `/workflows/map` | Lưu/cập nhật thủ công `node_map` JSON cho workflow tương ứng. |
| `POST` | `/generate` | Đồng bộ cho 1 cảnh: upload ref (nếu SnapRef) → `applyNodeMap()` → `POST /prompt` → `pollComfyHistory()` → `downloadAndSaveOutputImage()` → trả về `image_url` + metadata (`width`, `height`, `steps`, `cfg`, `sampler`, `scheduler`, `seed`, `snapref_params`, `refs_used`, `used_workflow_template`, `created_at`). Theo dõi `req.on("close")` để dừng polling sớm khi client ngắt kết nối (HTTP `499 CLIENT_ABORTED`). |
| `POST` | `/cancel/:prompt_id` | Hiện tại bỏ qua giá trị `:prompt_id` và gọi thẳng `POST /interrupt` tới ComfyUI (frontend gọi `/cancel/active`). *(Sẽ nâng cấp hủy chính xác theo `job_id`/`prompt_id` ở Mục 9.2).* |

### 3.2. Giao tiếp Server Plugin -> ComfyUI (Colab / Mock)
Mọi HTTP request tới target đều đính kèm header Cloudflare Access nếu đã cấu hình (`redirect: "manual"`):
```http
CF-Access-Client-Id: <client_id>
CF-Access-Client-Secret: <client_secret>
```

Trình tự gọi API ComfyUI chuẩn cho 01 cảnh:
1. *(Nếu workflow là SnapRef v3)* `POST /upload/image` (`multipart/form-data`, kèm `image` và `overwrite=true`, timeout `30000ms`) cho tối đa 2 ảnh ref → lấy `name` và `subfolder`.
2. `POST /prompt` (`application/json`, `{ "prompt": <mapped_workflow_json>, "client_id": <uuid> }`, timeout `15000ms`) → nhận `prompt_id`.
3. Polling `GET /history/{prompt_id}` (mặc định `poll_interval_ms = 500ms`, `timeout_ms = 180000ms`, request timeout `10000ms`) cho đến khi có `images[0]` ở node output ưu tiên (`output_node_id`), fallback sang node output đầu tiên có ảnh, hoặc phát hiện `status_str === "error"` / `clientAborted`.
4. `GET /view?filename=<name>&subfolder=<sub_folder>&type=<type>` (timeout `30000ms`) → lưu file PNG xuống ổ cứng cục bộ.

### 3.3. Xử lý lỗi HTTP & Tunnel
* HTTP `301/302/303/307/308/401/403` hoặc `Content-Type: text/html` chứa chuỗi Cloudflare Access → `AUTH_ERROR`.
* HTTP `502/503/504/530` → `TUNNEL_OFFLINE`.
* ComfyUI trả `node_errors` khác rỗng → HTTP `400`, `error_type: "NODE_ERRORS"`, trả nguyên văn `node_errors`.
* Lỗi thực thi trong `/history` → HTTP `502`, `COMFYUI_EXECUTION_ERROR`.
* Quá `timeout_ms` → HTTP `504`, `TIMEOUT`.
* Client hủy kết nối giữa lúc poll → dừng poll ngay, không ghi file thừa (`CLIENT_ABORTED`).
* Thiếu file ref cục bộ → `REF_NOT_FOUND`.

### 3.4. Cơ chế Ánh xạ Workflow JSON (Node Mapping — hiện tại)
Hiện tại hỗ trợ 02 workflow (`ALLOWED_WORKFLOWS = ["anima_t2i", "anima_snapref_v3"]`), lưu tại `plugins/anima-bridge/data/workflows/<type>.json` và `<type>.map.json`. Nếu chưa nạp template hoặc truyền `force_mock: true`, server gửi payload `_mock_meta` cho Mock ComfyUI.

`suggestNodeMap()` tự động phát hiện các node chuẩn:
* `checkpoint_name`: `UNETLoader.unet_name` hoặc `CheckpointLoaderSimple.ckpt_name`.
* `seed`: `RandomNoise.noise_seed` hoặc `KSampler.seed`.
* `cfg` / `positive_prompt` / `negative_prompt`: `CFGGuider.cfg` và lần theo liên kết `positive`/`negative` → `text`.
* `steps` / `scheduler`: `BasicScheduler` hoặc `BetaSamplingScheduler`.
* `sampler_name`: `KSamplerSelect.sampler_name`.
* `split_step`: `SplitSigmas.step`.
* `width` / `height`: `EmptyLatentImage`.
* `output_node_id`: `SaveImage` hoặc `PreviewImage` đầu tiên.
* *(Riêng `anima_snapref_v3`)*: `SnapRefSimple` (`snapref_mode`, `snapref_two_char`, `snapref_fidelity`, `ref_image_1`, `ref_image_2`).

Quy tắc đặc biệt trong `applyNodeMap()`:
* Bỏ qua ghi đè `sampler_name` nếu giá trị là `"hybrid"` (giữ cấu hình multi-sampler trong template).
* Bỏ qua ghi đè `scheduler` nếu giá trị là `"beta57"`.
* Nếu `split_step` không được truyền và giá trị hiện tại trong graph `>= steps`, tự đặt `effectiveSplit = max(1, floor(steps * 0.4))`.

---

## 4. Đặc tả Dữ liệu và Lưu trữ

### 4.1. Cấu hình Extension (`extensionSettings.anima_image`)
* `orchestrator_profile_id`: ID của Connection Profile dùng cho Tầng 1.
* `worker_profile_id`: ID của Connection Profile dùng cho Tầng 3.
* `context_window_messages`: Số tin nhắn gần nhất gửi kèm vào Orchestrator (mặc định: `4`, giới hạn UI `0–20`).
* `active_checkpoint`: Một trong 4 giá trị:
  * `anima-aesthetic-v1.1.safetensors`
  * `Anima-2.9B-preview-v1.safetensors`
  * `AnimaYume_v15_base.safetensors`
  * `anima-base-v1.0.safetensors`
* `t2i_guide_text`: Nội dung `anima-t2i-en.txt`.
* `snapref_guide_text`: Nội dung `anima-snapref-en.txt`.
* `default_negative_prompt`: Negative prompt mặc định.
* `global_hide_images`: `boolean` (ẩn/hiện toàn bộ ảnh nhúng trong khung chat).
* `characters`: Danh sách `CharacterRecord[]`.

Các Sampler Preset tích hợp sẵn trong UI:
1. `hybrid`: `sampler = "hybrid"`, `scheduler = "beta"`, `cfg = 4.0`, `steps = 30` (mặc định cho T2I).
2. `cfgpp`: `sampler = "euler_ancestral_cfg_pp"`, `scheduler = "beta"`, `cfg = 2.3`, `steps = 30` (mặc định cho SnapRef v3).
3. `beta57`: `sampler = "res_multistep"`, `scheduler = "beta57"`, `cfg = 4.5`, `steps = 30`.

### 4.2. Schema Character Registry (`CharacterRecord`)
```json
{
  "id": "string (slug duy nhất, vd: 'natsumi_hasegawa')",
  "name": "string (vd: 'Natsumi Hasegawa')",
  "st_avatar": "string (tùy chọn, tên file avatar ST Card để tự nạp description/personality)",
  "aliases": ["string"],
  "identity_tags": "string (chỉ đặc điểm cơ thể/khuôn mặt/tóc/mắt/tai/đuôi/sừng bất biến; KHÔNG trang phục)",
  "character_definition": "string (mô tả nhân vật từ thẻ hoặc paste tay; fallback từ ST Card nếu để trống)",
  "style_tags": "string (tùy chọn)",
  "refs": [
    {
      "ref_id": "string",
      "filename": "string",
      "wearing_note": "string",
      "has_target_style": true
    }
  ]
}
```

### 4.3. Lưu trữ theo Tin nhắn & Cách ly khỏi Main Chat API
* Không chỉnh sửa `message.mes`, không ghi vào trường vision/multimodal của ST.
* Dữ liệu lưu tại `message.extra.anima_image`, persist bằng `saveChat()` (fallback `saveChatConditional()`).

```json
{
  "collapsed": false,
  "items": [
    {
      "item_id": "uuid",
      "scene_index": 1,
      "image_url": "/user/images/anima_gen/<chat_slug>/<timestamp>_<seed>_<hex>.png",
      "created_at": "ISO-8601 timestamp",
      "workflow_type": "anima_t2i | anima_snapref_v3",
      "characters": ["koharu", "mina"],
      "refs_used": ["koharu_wamaid_a1b2c3.png"],
      "snapref_params": {
        "mode": "Character & Style",
        "two_characters": true,
        "fidelity": 0.90
      },
      "width": 512,
      "height": 320,
      "sampler": "euler_ancestral_cfg_pp",
      "scheduler": "beta",
      "cfg": 2.3,
      "steps": 30,
      "seed": 123456789,
      "positive_prompt": "string",
      "negative_prompt": "string"
    }
  ]
}
```

### 4.4. Cấu trúc Thư mục Lưu trữ Cục bộ
* Cấu hình bảo mật plugin: `plugins/anima-bridge/data/credentials.json`.
* Workflow templates & node maps: `plugins/anima-bridge/data/workflows/`.
* Ảnh tham chiếu: `plugins/anima-bridge/data/refs/`.
* Ảnh sinh ra: `data/<user>/user/images/anima_gen/<chat_slug>/<filename>.png` (fallback `req.user?.directories?.userImages`).

---

## 5. Đặc tả Pipeline Xử lý 3 Tầng

Mọi lời gọi LLM ở Tầng 1 và Tầng 3 sử dụng `SillyTavern.getContext().ConnectionManagerRequestService.sendRequest()` trên Connection Profile đã chọn (`stream: false`, `extractData: true`, `includePreset: true`, `includeInstruct: false`).

### 5.1. Tầng 1: Orchestrator LLM (Phân tích Cảnh & Trang phục)
* **Đầu vào:** `target_message`, `recent_context` (tối đa `context_window_messages` tin nhắn liền trước, bỏ qua `is_system`), và `character_index` rút gọn (`id`, `name`, `aliases`, `character_definition` — tự fallback lấy từ ST Card nếu trống — và `refs` gồm `ref_id`, `wearing_note`).
* **Đầu ra:** Strict JSON schema gồm mảng `scenes[]` (`scene_index`, `characters[]`, `use_ref_recommended`, `action_and_pose`, `environment_3_layers`, `lighting_and_mood`, `camera_framing`, `rating`).
* **Validation & Retry:** `extractJsonObject()` loại bỏ `<think>...</think>` và markdown code fence; `validateOrchestratorOutput()` kiểm tra `character_id` và `matched_ref_id` khớp Registry. Tự retry tối đa 1 lần kèm thông báo lỗi schema cụ thể.

### 5.2. Tầng 2: Deterministic Router & Context Builder

| Điều kiện của Cảnh | Workflow | Tham số mặc định | Dữ liệu nạp vào Tầng 3 |
| :--- | :--- | :--- | :--- |
| `use_ref_recommended == false` **HOẶC** số nhân vật có `matched_ref_id` = `0` **HOẶC** tổng số nhân vật `> 2` | `anima_t2i` | `HYBRID`, `beta`, `CFG 4.0`, `30 steps` | Guide: `anima-t2i-en.txt`; nạp `identity_tags`, `style_tags`, `current_outfit_description`. |
| `1–2` nhân vật, có `≥ 1` ref, tất cả ref khớp đồ (`outfit_matches_ref == true`) | `anima_snapref_v3` | `Mode: Character & Style`, `Fidelity: 0.90`, `euler_ancestral_cfg_pp` + `beta`, `CFG 2.3`, `30 steps` | Guide: `anima-snapref-en.txt`; bỏ `identity_tags` & `style_tags` của nhân vật có ref (giữ `style_tags` nếu `Mode = Character`). |
| `1–2` nhân vật, có ref nhưng đổi đồ (`outfit_matches_ref == false`) | `anima_snapref_v3` | `Fidelity: 0.65`, `CFG 2.3`, `30 steps` | Bật `outfit_swap_mode: true`, bỏ `identity_tags`, nạp `current_outfit_description`. |
| `2` nhân vật, chỉ `1` nhân vật có ref | `anima_snapref_v3` | `two_characters: true` | Nhân vật có ref bỏ `identity_tags`; nhân vật không có ref giữ `identity_tags` + `current_outfit_description`. |

### 5.3. Tầng 3: Worker Prompt Writer LLM (Sinh Prompt)
* Chạy tuần tự theo từng cảnh để tránh rate-limit / xung đột trạng thái của `ConnectionManagerRequestService`.
* **System Prompt:** guide tương ứng + `ACTIVE_CHECKPOINT` + định dạng bắt buộc `POSITIVE:` / `NEGATIVE:`.
* **Post-Processing Guardrails:**
  * Loại bỏ tag `score_*` nếu checkpoint chứa `anima-aesthetic-v1.1` hoặc `anima-2.9b-preview-v1`.
  * Đếm số tag trong khối tag đầu tiên của `POSITIVE`; hiển thị thanh **tag meter** và cảnh báo trực quan khi vượt `48` (T2I) hoặc `40` (SnapRef).
  * Hỗ trợ **Re-run Worker Prompt** trực tiếp cho từng cảnh trong Preview Modal sau khi đổi workflow/ref/mode/fidelity.

---

## 6. Đặc tả Giao diện Người dùng (UI/UX & Mobile-First)

### 6.1. Cơ chế Tương tác & Thẩm mỹ
* **Chủ đề:** Dark Studio đồng bộ biến `--SmartTheme*` của SillyTavern, phân biệt màu trực quan **Cyan (`#38bdf8`)** cho T2I và **Violet (`#a78bfa`)** cho SnapRef v3.
* **Delegated Click (Capture Phase):** Mọi hành động chính (`.anima-trigger-btn`, `[data-anima-action="open-gallery"]`, `"open-lightbox"`, `"open-lightbox-gallery"`) được bắt tập trung tại `document.addEventListener("click", ..., true)` kèm `try/catch` và fallback theo index (`data-anima-idx`) cho ảnh cũ thiếu `item_id`.
* **An toàn URL ảnh (`isSafeImageUrl`):** Yêu cầu prefix `/user/images/`, chặn `..` và `\`, cho phép ký tự an toàn gồm cả `%20`, khoảng trắng, `+`, `(`, `)`.
* **Thông báo không chặn:** Toast notification (`showToast()`) tự ẩn sau 3s thay cho `alert()`.

### 6.2. Preview & Override Modal
* Thanh tabs ngang (`Scene 1`, `Scene 2`, ..., `+ Scene`), hỗ trợ checkbox chọn cảnh và hiển thị số lượng trực tiếp trên nút **`Generate (N)`**.
* **Aspect Ratio preset chips 1 chạm:** `512×320 Test`, `832×1216 Dọc`, `1024×1024 Vuông`, `1216×832 Ngang` (mặc định tạo draft mới: `512×320`).
* Khi đổi `two_characters`, bật/tắt trực tiếp `ref2Select.disabled` tại chỗ để giữ nguyên vị trí cuộn.
* Thanh tiến trình mảnh (`anima-progress-track`) khi chạy AI Pipeline hoặc Generate.
* Nút `Hủy job` dùng `AbortController` để hủy đồng thời HTTP request phía browser (cả LLM lẫn `/generate`) và gọi `POST /cancel/active` tới ComfyUI.
* Nút `Dry-Run` hiển thị JSON payload và copy clipboard (có fallback `execCommand('copy')` cho HTTP LAN).

### 6.3. Inline Message Gallery, Gallery Drawer & Lightbox
* **Inline Message Gallery:** Container cuối tin nhắn có badge số ảnh, nút `Gallery`, `Ẩn/Hiện`, lưới ảnh kèm corner pill (`T2I` / `SnapRef`), nút `Info` và `Xóa`. Nhấn trực tiếp vào ảnh mở **Lightbox** (không mở tab mới `_blank`).
* **Gallery Drawer:** Lọc theo **workflow chips** (`Tất cả`, `T2I`, `SnapRef v3`) và dropdown nhân vật.
* **Lightbox:** Hiển thị `width×height`, seed, steps, CFG, sampler/scheduler, SnapRef params, refs; nút **Copy** riêng cho `POSITIVE` và `NEGATIVE`, **Mở ảnh gốc**, **Tới tin nhắn**, điều hướng **‹ / ›** (chuột + phím `ArrowLeft`/`ArrowRight`), nút đóng `×` cố định góc trên. Phím `Escape` đóng đúng lớp modal trên cùng.

### 6.4. Settings Panel (5 Accordion `<details>`)
1. **Kết nối ComfyUI & Cloudflare** (mặc định mở): có chấm trạng thái (`Online`/`Offline`/`No Plugin`), URL, CF Token, nút Lưu, Test Connection, Mở Gallery.
2. **Model & Hiển thị**: checkpoint mặc định, negative prompt mặc định, ẩn toàn bộ ảnh trong chat.
3. **Workflow Templates (Export API)**: badge số template đã nạp (`X/2`), upload JSON, sửa `node_map`, xem tóm tắt nodes.
4. **LLM Pipeline & Guides**: badge profile đã chọn, Orchestrator/Worker Profile, context window, nạp/sửa 2 guide `.txt`.
5. **Character Registry**: badge số nhân vật, liên kết ST Card (`st_avatar`) + nút "Nạp từ Card", upload nhiều ảnh ref có fallback `.is-broken` nếu ảnh bị xóa trên disk.

### 6.5. Thiết kế Responsive & Điện thoại (`≤ 768px` / `≤ 640px` / `≤ 380px`)
* Modal và Lightbox chuyển sang **bottom-sheet** full-width ở `≤ 640px`, bo góc trên `16px`, có `padding-bottom: max(12px, env(safe-area-inset-bottom))`, header & footer cố định.
* **Sizing tường minh chống sụp chiều cao:** `.anima-modal-backdrop` (`z-index: 30000`) và `.anima-lightbox-backdrop` (`z-index: 31000`) dùng `position: fixed !important; top/right/bottom/left: 0; width: 100vw; height: 100vh; height: 100dvh;` thay cho `inset: 0` (tránh lỗi chiều cao `0px` trên Firefox / containing block đặc biệt khiến bottom-sheet bị đẩy ra ngoài tọa độ âm).
* Khóa cuộn nền bằng `body.anima-modal-open { overflow: hidden !important; }` (không dùng `touch-action: none` để không chặn cuộn/chạm trong modal).
* Thanh scene tabs trượt ngang 1 dòng (`overflow-x: auto; -webkit-overflow-scrolling: touch`).
* Input/select/textarea đặt `font-size: 16px` ở `≤ 768px` để chặn iOS Safari auto-zoom.
* Touch target tối thiểu `34px–42px`, lưới ảnh 2 cột trên điện thoại (1 cột nếu `< 380px`), `pointer-events: none` trên `<img>` bên trong button media.

---

## 7. Trạng thái Kiểm thử và Kiểm soát Tiêu thụ CU

| Giai đoạn | Nội dung | Trạng thái |
| :--- | :--- | :--- |
| **Giai đoạn 1** | Local Mock ComfyUI Server (`mock-comfyui/mock-comfyui.mjs`, 0 CU) — kiểm thử trọn luồng từ ST → Bridge → Mock → Gallery → Reload F5. | **Đã hoàn thành** (cần bổ sung test cho các endpoint queue/multi-workflow ở Mục 9). |
| **Giai đoạn 2** | Kiểm thử ngoại tuyến Orchestrator & Worker (0 CU) trên tối thiểu 10 tin nhắn mẫu (1–3 nhân vật, đổi đồ, đa cảnh, không có ref, `nsfw`). | **Chưa chốt báo cáo** (cần chạy lại & lưu bộ test). |
| **Giai đoạn 3** | Kiểm định cách ly khỏi Main Chat API (DevTools Network, 0 CU). | **Chưa chốt báo cáo** (cần xác nhận trên bản `v0.4.0`). |
| **Giai đoạn 4** | Kiểm thử live trên Colab (`https://colab.hfuwcsdev.id.vn`, CU tối thiểu). | **Đạt 1 phần:** `Anima T2I` live thành công (tag `v0.4.0-t2i-live` / commit `a426702`). Còn lại: live `Anima SnapRef v3` (1 và 2 nhân vật). |

---

## 8. Các Hạng mục Phụ thuộc / Còn mở (TBD)
1. **Xác minh thực tế SnapRef v3 trên Colab** (node mapping thực tế của `SnapRefSimple`, `ref_image_1/2`, `fidelity`, upload ảnh ref multipart).
2. **Xác minh hành vi `ConnectionManagerRequestService.sendRequest()`** khi dùng đồng thời 2 Custom OpenAI-compatible Profiles khác API key trên phiên bản ST hiện tại.
3. **Chốt chính xác danh sách `checkpoint_name`, `sampler_name`, `scheduler`** đang cài trên Colab (cho cả Anima và MiniMax H3).
4. **Cấu hình Cloudflare Access Policy** (`Action = Service Auth`) cho domain Colab.

---

## 9. Đặc tả Kiến trúc Nâng cấp (Lộ trình v0.5+)

Phần này đặc tả các nâng cấp đã chốt yêu cầu sau `v0.4.0`, dựa trên nhu cầu thực tế từ các workflow mẫu trong `D:\Dev\example`:
* `api_01_MiniMax_H3_Text_to_Image_2Pass_AntiAverage.json` *(2-pass Bone Structure → Target Aesthetic, `BasicGuider` No CFG, `PrimitiveStringMultiline`, `ResolutionSelector`, `SplitSigmas` 2 Euler + 4 LCM, `VAEDecodeTiled`, `PreviewImage`)*
* `api_01_MiniMax_H3_Text_to_Image_MultiSampler.json` *(1 prompt → **3 nhánh output song song**: Custom Sampler, Dual `er_sde`, 1 Euler + 5 LCM; `BetaSamplingScheduler`, `PrimitiveBoolean` Enable PE?)*
* `api_02_MiniMax_H3_Image_Edit_MultiSampler.json` *(**Image Edit** với `LoadImage` `<Picture 1>`, tự động tính size từ ảnh qua `ResizeImageMaskNode` + `GetImageSize` hoặc bật `Custom Size?` `ComfySwitchNode` → `ResolutionSelector`, **3 nhánh output song song**)*

### 9.1. Multi-Workflow Engine (Hỗ trợ đa workflow & đa họ model)

#### Các yêu cầu kỹ thuật rút ra từ workflow thực tế (`Anima` + `MiniMax H3`)
1. **Không bắt buộc `negative_prompt` hay `CFG`:** MiniMax H3 dùng `BasicGuider` (No CFG) và `MiniMaxH3ImageConditioning` → cần cờ `capabilities.supports_negative_prompt` và `capabilities.supports_cfg`.
2. **Prompt nằm ở nhiều loại node khác nhau & có thể nhiều prompt / workflow:** Không chỉ `CLIPTextEncode.text`, mà cả `PrimitiveStringMultiline.value` (vd: node `24` `user_prompt` + node `32` `Pass 1 Bone Structure` trong workflow 2-pass Anti-Average).
3. **Định dạng prompt theo workflow (`prompt.format`):** Anima dùng `"tags"` (đếm tag, strip `score_*`); MiniMax H3 dùng `"natural_language"` (không đếm danbooru tag, không strip `score_*`, có thể tham chiếu `<Picture 1>`).
4. **Đa chế độ kích thước (`size_mode`):**
   * `"width_height"`: `EmptyLatentImage` (`width`, `height`).
   * `"resolution_selector"`: `ResolutionSelector` (`aspect_ratio`, `megapixels`, `multiple`).
   * `"auto_from_image"`: lấy kích thước từ ảnh đầu vào (`GetImageSize`), có thể kèm công tắc `custom_size` (`PrimitiveBoolean` + `ComfySwitchNode`) chuyển sang `ResolutionSelector`.
5. **Đa nhánh output trong 1 lần chạy (`output_nodes[]`):** Workflow Multi-Sampler trả về **nhiều ảnh** (vd: Branch 1, Branch 2, Branch 3) trong `/history/{prompt_id}`. Server plugin phải thu thập **toàn bộ ảnh từ danh sách `output_nodes[]`** (kèm `label` từng nhánh) thay vì chỉ lấy `images[0]` đầu tiên.
6. **Ảnh đầu vào cho Image Edit / Img2Img / Upscale (`init_image`):** Hỗ trợ chọn ảnh nguồn từ: (a) ảnh vừa tạo trong tin nhắn/Lightbox (**"Send to Workflow ▸"**), (b) ảnh ref trong Character Registry, hoặc (c) upload tạm từ thiết bị → plugin gửi lên ComfyUI `POST /upload/image` và map vào `LoadImage.image`.
7. **Tách biệt họ model / defaults theo từng workflow:** Mỗi workflow tự quản lý `model_family` (`anima` / `minimax_h3` / `custom`), `guide_id`, `defaults` (`test` & `prod`) thay vì ép 1 `active_checkpoint` toàn cục.

#### Schema `plugins/anima-bridge/data/workflows/registry.json`
```json
{
  "schema_version": 2,
  "default_t2i_id": "anima_t2i",
  "workflows": [
    {
      "id": "minimax_h3_edit_multisampler",
      "name": "MiniMax H3 — Image Edit (3 Branches)",
      "short_label": "H3 Edit",
      "model_family": "minimax_h3",
      "category": "image_edit",
      "badge_color": "#f59e0b",
      "enabled": true,
      "capabilities": {
        "supports_negative_prompt": false,
        "supports_cfg": false,
        "supports_refs": true,
        "max_refs": 1,
        "supports_init_image": true,
        "supports_mask": false,
        "requires_ai_prompt": false
      },
      "size_mode": "auto_from_image",
      "defaults": {
        "aspect_ratio": "1:1 (Square)",
        "megapixels": 2,
        "test_megapixels": 1,
        "steps": 6,
        "sampler": "workflow_default",
        "scheduler": "simple"
      },
      "prompt": {
        "format": "natural_language",
        "guide_key": "minimax_h3_edit_guide",
        "tag_limit": null,
        "strip_score_on": []
      },
      "routing": {
        "auto_route": false,
        "priority": 5,
        "rule": "manual_only"
      },
      "workflow_file": "minimax_h3_edit_multisampler.json",
      "node_map_file": "minimax_h3_edit_multisampler.map.json",
      "output_nodes": [
        { "node_id": "69", "label": "Branch 1 (Custom)" },
        { "node_id": "80", "label": "Branch 2 (Dual er_sde)" },
        { "node_id": "90", "label": "Branch 3 (1 Euler + 5 LCM)" }
      ],
      "extra_params": [
        { "key": "custom_size", "label": "Custom Size? (OFF = giữ tỉ lệ ảnh gốc)", "type": "boolean", "default": false, "target": { "node_id": "92", "input_key": "value" } },
        { "key": "enable_pe", "label": "Enable Prompt Enhancer?", "type": "boolean", "default": false, "target": { "node_id": "61", "input_key": "value" } },
        { "key": "resize_mp", "label": "Resize Total MP", "type": "number", "min": 0.5, "max": 4, "step": 0.5, "default": 2, "target": { "node_id": "56", "input_key": "resize_type.megapixels" } }
      ]
    }
  ]
}
```
*(Ghi chú: đối với `api_01_MiniMax_H3_Text_to_Image_2Pass_AntiAverage.json`, khai báo `pass1_prompt` kiểu `textarea` trong `extra_params` map vào node `32.inputs.value`, và `positive_prompt` map vào node `24.inputs.value`.)*

#### API Multi-Workflow bổ sung trên Server Plugin
* `GET /workflows`: trả toàn bộ registry kèm `exists`, `node_count`, `node_map`, `nodes_summary`, `validation`.
* `POST /workflows`: đăng ký hoặc clone workflow mới (slug `id` duy nhất).
* `PUT /workflows/:id`: cập nhật metadata, `capabilities`, `size_mode`, `defaults`, `prompt`, `routing`, `output_nodes`, `extra_params`, `node_map`.
* `DELETE /workflows/:id`: xóa workflow custom (chặn xóa nếu đang là `default_t2i_id` mà chưa đổi mặc định).
* `POST /workflows/:id/upload`: upload `Export (API)` JSON cho workflow `:id`, tự `sanitizeApiWorkflow()` + `suggestNodeMap()` (mở rộng nhận diện `PrimitiveStringMultiline`, `PrimitiveBoolean`, `ResolutionSelector`, `LoadImage`, `BasicGuider`, `ResizeImageMaskNode`, đa `PreviewImage`).
* `POST /workflows/:id/validate`: kiểm tra từng `node_id` / `input_key` (hỗ trợ cả key có dấu chấm như `resize_type.megapixels`) có tồn tại trong JSON hay không trước khi gửi lên Colab.
* Tự động migrate `anima_t2i.json` & `anima_snapref_v3.json` hiện có sang `registry.json` trong lần khởi chạy đầu tiên.
* Giữ alias `POST /workflows/upload` và `POST /workflows/map` cho tương thích ngược.

#### UI Multi-Workflow
* **Visual Node Mapper** trong Settings (thân thiện mobile): chọn `Node ID (class_type)` & `Input key` bằng dropdown + nút **Validate Map** xanh/đỏ từng dòng + toggle **Raw JSON**.
* Preview Modal tự ẩn/hiện khối `NEGATIVE Prompt`, `CFG`, `Ref`, `Init Image`, `Size Mode` (`Width×Height` ↔ `ResolutionSelector` ↔ `Auto from Image`), và tự render `extra_params` (boolean, range, number, select, text, textarea).
* **Guides Registry động**: quản lý nhiều guide `.txt` theo `guide_key` / `model_family`.
* **LightBox Quick Action "Gửi sang Workflow ▸"**: chuyển thẳng 1 ảnh đã tạo vào workflow `Image Edit` / `Upscale` / `Variation` (gắn sẵn `init_image`).

---

### 9.2. Background Job Queue (Chạy nền tại Server Plugin)

Chuyển hàng đợi sinh ảnh sang Server Plugin (`server-plugin/anima-bridge/jobs.mjs`) để không mất tiến trình khi tắt màn hình điện thoại, chuyển app hoặc tải lại trang (F5).

#### Sơ đồ luồng & trạng thái job
```mermaid
stateDiagram-v2
    [*] --> queued: POST /jobs (202 Accepted)
    queued --> uploading_refs: Worker lấy job
    uploading_refs --> submitted: Upload ref / init_image xong
    submitted --> running: POST /prompt -> prompt_id
    running --> downloading: /history trả 1..N ảnh output
    downloading --> completed: Lưu toàn bộ PNG vào user/images (attached=false)
    queued --> cancelled: POST /jobs/:id/cancel
    uploading_refs --> cancelled: Cancel requested
    running --> cancelled: POST /queue delete / /interrupt
    uploading_refs --> failed: Lỗi upload/ref
    submitted --> failed: NODE_ERRORS / HTTP error
    running --> failed: EXECUTION_ERROR / TIMEOUT
    downloading --> failed: GET /view error
    running --> interrupted: Server restart khi chưa xong
```

#### Yêu cầu kỹ thuật
* **Persistence:** `plugins/anima-bridge/data/jobs.json` (ring buffer tối đa 100 job, ghi nguyên tử qua `.tmp` + `fs.renameSync`).
* **Concurrency:** `max_concurrent_jobs` cấu hình trong `credentials.json` (mặc định **`1`** để bảo vệ VRAM và Compute Units trên Colab).
* **Cancel theo đúng `job_id`:**
  * `queued` → chuyển thẳng `cancelled`.
  * `running` có `prompt_id` → gọi `POST /queue` (`{ delete: [prompt_id] }`), nếu đang chạy trên GPU thì gọi `POST /interrupt` và gắn cờ bỏ qua kết quả tải về.
* **Khôi phục sau restart:** kiểm tra 1 lần `/history/{prompt_id}` cho các job đang `running` — nếu ComfyUI đã xong thì tải ảnh về, không thì đánh dấu `interrupted` để user bấm `Retry`.
* **Hỗ trợ đa output trên mỗi job:** `result.images[]` chứa danh sách `1..N` ảnh (mỗi ảnh kèm `output_node_id`, `output_label`, `image_url`, `filename`).

#### API Background Jobs
| Method | Endpoint | Chức năng |
| :--- | :--- | :--- |
| `POST` | `/jobs` | Đưa 1 hoặc batch nhiều cảnh vào hàng đợi nền, trả `202 Accepted` ngay (`{ ok, job_ids }`). |
| `GET` | `/jobs` | Lấy danh sách job (hỗ trợ lọc `chat_id`, `status`, `unattached=true`). |
| `GET` | `/jobs/:id` | Chi tiết 1 job (`status`, `progress`, `elapsed_ms`, `queue_position`, `result`, `error`). |
| `GET` | `/jobs/stream` | SSE stream gửi sự kiện `job_update` real-time (kèm fallback polling `2000ms` phía client). |
| `POST` | `/jobs/:id/cancel` | Hủy chính xác 1 job. |
| `POST` | `/jobs/:id/retry` | Tạo job mới từ payload của job lỗi/hủy/interrupted (tùy chọn `randomize_seed: true`). |
| `POST` | `/jobs/:id/ack` | Xác nhận frontend đã gắn ảnh vào `message.extra.anima_image` (`attached: true`). |
| `DELETE` | `/jobs/cleanup` | Xóa lịch sử các job kết thúc đã `attached`. |

#### UX chạy nền phía Browser
* **Preview Modal không khóa chat:** nút **`Gửi chạy nền (N)`** đẩy vào server queue rồi đóng modal ngay; khi đang chạy AI Pipeline (Tầng 1–3) có nút **Thu nhỏ** thành floating pill để người dùng vẫn cuộn/gõ chat được.
* **Floating Job Tray (Mobile-friendly):** pill thu gọn góc dưới phải (tôn trọng `safe-area-inset-bottom`) hiển thị số job `running/queued` + badge lỗi; bấm mở **Job Drawer** (bottom-sheet ở `≤ 640px`) với nút `Hủy`, `Thử lại`, `Xem ảnh`, `Tới tin nhắn`.
* **Idempotent Auto-Attach:** khi nhận job `completed` với `attached: false` và đúng `chat_id` đang mở, kiểm tra chưa tồn tại `item.job_id` → push toàn bộ `result.images[]` vào `msg.extra.anima_image.items`, gọi `persistChat()`, re-render inline gallery, báo Toast và gọi `POST /jobs/:id/ack`. Nếu hoàn tất ở chat khác thì giữ `attached: false` và tự gắn khi người dùng chuyển về chat đó (`CHAT_CHANGED`).
* **Browser Notification (tùy chọn):** chỉ xin quyền thông báo khi người dùng chủ động bật trong Settings.

---

### 9.3. Xóa file ảnh vật lý trên ổ cứng (Đã chốt yêu cầu)
* Bổ sung endpoint trên Server Plugin:
  * `DELETE /images/:chat_id/:filename` — kiểm tra path traversal (`sanitizeSlug(chat_id)` + regex filename + xác minh nằm trong `data/<user>/user/images/anima_gen/`), xóa file PNG trên ổ cứng (trả `200` kèm `{ ok: true, deleted: true }` hoặc `404` nếu file không còn tồn tại).
* Hành vi trên UI khi bấm nút **Xóa** trên ảnh (trong tin nhắn / Lightbox / Gallery):
  * Xác nhận rõ: xóa ảnh khỏi tin nhắn **và xóa file PNG trên ổ cứng**.
  * Nếu ảnh được tạo từ job nền hay đa nhánh, chỉ xóa đúng file ảnh người dùng chọn (`filename`).
  * Xóa khỏi `store.items` + gọi `persistChat()` + gọi `DELETE /images/:chat_id/:filename` (nếu server trả `404` thì vẫn coi là gỡ thành công khỏi tin nhắn và gửi thông báo).

---

### 9.4. Lộ trình Các Nâng cấp Đề xuất Khác

| Ưu tiên | Hạng mục | Lợi ích chính |
| :--- | :--- | :--- |
| **P1** | **Quick Actions trong Lightbox:** `Re-roll (seed mới)`, `Reuse Params` (nạp lại vào Preview Modal), `Thêm làm Ref` (lưu ảnh thành ref nhân vật trong 1 bước), `Gửi sang Workflow ▸` (Image Edit / Upscale). | Tối ưu thao tác lặp lại, đặc biệt tiện trên điện thoại. |
| **P1** | **Chế độ Test ↔ Prod 1 chạm** theo từng workflow (tự chuyển giữa `test_width/height` hoặc `test_megapixels` ít steps vs cấu hình chất lượng cao). | Tiết kiệm Compute Units (CU) của Google Colab. |
| **P1** | **Đồng bộ version** `manifest.json` (`0.1.0` → `0.5.0`) cùng `EXT_VERSION`. | Tránh nhầm lẫn phiên bản khi debug/cập nhật. |
| **P2** | **Backup Import / Export JSON** (Character Registry + Workflow Registry & `node_map` + Guides, **loại trừ tuyệt đối CF Token**). | Dễ sao lưu & đồng bộ cấu hình giữa PC và các thiết bị khác. |
| **P2** | **Phân trang Gallery** (load 24 ảnh/lần + "Tải thêm") & **Swipe trái/phải trong Lightbox** trên mobile. | Cuộn mượt khi 1 đoạn chat có > 100 ảnh. |
| **P2** | **Cảnh báo bảo vệ CU trước khi gửi queue:** cảnh báo nếu ảnh `> 1.5MP` (trừ workflow chủ động cấu hình MP cao như MiniMax H3), nếu `node_map` chưa validate pass, hoặc nếu Colab/tunnel đang offline. | Tránh render lỗi/OOM tốn CU. |
| **P3** | **Nâng cấp `mock-comfyui.mjs`:** bổ sung `/queue` (xem/xóa), `/interrupt`, giả lập đa output node (test Multi-Sampler), giả lập lỗi (`NODE_ERRORS`, `EXECUTION_ERROR`, `TIMEOUT`) và trễ biến thiên. | Test đầy đủ Background Queue & Multi-Workflow tại máy cục bộ (0 CU). |
| **P3** | **Modularize `extension/index.js`** (~3,485 dòng) thành các ES module nhỏ (`api.js`, `workflows.js`, `jobs.js`, `pipeline.js`, `gallery.js`, `modal.js`, `settings.js`) sau khi xác nhận loader của ST hỗ trợ native ES module. | Dễ bảo trì và mở rộng lâu dài. |
