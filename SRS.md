# ĐẶC TẢ KỸ THUẬT (SRS): SILLYTAVERN ANIMA IMAGE EXTENSION & COMFYUI BRIDGE

> **Phiên bản tài liệu:** 3.0 (Đồng bộ thực tế mã nguồn `v0.5.0`)  
> **Cập nhật lần cuối:** 2026-12-30  
> **Trạng thái mã nguồn tham chiếu:** Branch `main` (`EXT_VERSION = "0.5.0"`, `manifest.json = "0.5.0"`)  
> **Mục đích:** Tài liệu đặc tả kỹ thuật chuẩn và bản đồ kiến trúc đầy đủ dùng làm ngữ cảnh gốc (Single Source of Truth) cho các phiên làm việc tiếp theo.

---

## 1. Phạm vi, Thành phần & Ràng buộc Cốt lõi

Hệ thống triển khai cục bộ trên máy chạy **SillyTavern (ST)**, gồm 02 thành phần sản phẩm và 01 máy chủ giả lập kiểm thử:

1. **SillyTavern UI Extension** (`manifest.json`, `extension/index.js`, `extension/modules/*.js`, `extension/style.css`; extension key: `anima_image`, phiên bản `0.5.0`):
   * Tổ chức theo **native ES Modules** (11 module con dưới `extension/modules/` + entry `extension/index.js`).
   * Quản lý Multi-Workflow UI, Character Registry, Pipeline AI 3 tầng (kèm lời nhắc OOC cho Điều phối), Preview Modal có thể thu nhỏ, Background Job Tray/Drawer, Inline Message Gallery, Gallery Drawer phân trang, Lightbox với Quick Actions và Backup/Restore JSON.
2. **SillyTavern Server Plugin** (`server-plugin/anima-bridge/index.mjs`, `workflows.mjs`, `jobs.mjs`; plugin ID: `anima-bridge`, base route: `/api/plugins/anima-bridge/*`):
   * Trung gian HTTP same-origin giữa trình duyệt và ComfyUI (Mock cục bộ hoặc Google Colab qua Cloudflare Access).
   * Quản lý Multi-Workflow Registry (`registry.json`, `schema_version: 2`), sanitize/validate/apply `node_map`, chạy **Background Job Queue** với SSE real-time, upload `refs` / `init_image`, lưu ảnh đa nhánh xuống ổ cứng và hỗ trợ xóa file PNG vật lý.
3. **Local Mock ComfyUI Server** (`mock-comfyui/mock-comfyui.mjs`):
   * Máy chủ Node.js độc lập giả lập đầy đủ HTTP API của ComfyUI (`/system_stats`, `/upload/image`, `/prompt`, `/queue`, `/history/:id`, `/view`, `/interrupt`), hỗ trợ đa nhánh output và kiểm thử toàn luồng **0 CU**.

### Ràng buộc Cốt lõi (Bất biến cần duy trì ở các session sau)
* **Kích hoạt thủ công:** Chỉ chạy khi người dùng chủ động bấm nút tạo ảnh trên tin nhắn hoặc Quick Actions trong Lightbox.
* **Cách ly tuyệt đối khỏi Main Chat API:** Ảnh và metadata chỉ lưu tại `message.extra.anima_image`; tuyệt đối không ghi vào `message.mes` hoặc trường vision/multimodal gửi lên Main Chat LLM.
* **Trang phục động:** Không hardcode tag trang phục cố định trong hệ thống; trang phục do Orchestrator suy luận động từ định nghĩa nhân vật + ngữ cảnh chat.
* **Style Tags nguyên văn (`pinned_style_tags`):** Khi nhân vật có `style_tags`, hệ thống tự chèn nguyên văn (giữ nguyên ngoặc trọng số, escape `\(`, `\)`) vào đầu `POSITIVE`, đồng thời tự lọc `masterpiece` và các `@artist` bị Worker LLM viết lại/biến dạng.
* **Lời nhắc OOC chỉ dành cho Điều phối:** `orchestrator_custom_note` / `user_director_note` chỉ gửi cho **Orchestrator (Tầng 1)**, không bao giờ gửi trực tiếp sang Worker (Tầng 3).
* **Bảo mật & `.gitignore`:** `credentials.json`, `data/`, `**/data/`, `character.json`, `prompts/`, `node_modules/`, `*.log` luôn nằm trong `.gitignore`; Export Backup JSON **không bao giờ** xuất Cloudflare Access Token.

---

## 2. Kiến trúc Tổng thể & Bản đồ Mã nguồn

```text
[SillyTavern Browser UI Extension — anima_image v0.5.0]
   │
   ├── (1) LLM Calls via ST ConnectionManagerRequestService.sendRequest()
   │       ├── Profile A: Orchestrator LLM (Tầng 1 — phân tích cảnh, trang phục + OOC note)
   │       └── Profile B: Worker Prompt Writer LLM (Tầng 3 — viết POSITIVE / NEGATIVE)
   │
   └── (2) Same-Origin HTTP + SSE -> /api/plugins/anima-bridge/*
           │
[SillyTavern Node.js Server Plugin — anima-bridge]  (config.yaml: enableServerPlugins: true)
   │   - workflows.mjs : Multi-Workflow Registry (registry.json), sanitize, suggest, validate, apply
   │   - jobs.mjs      : Persistent Background Queue (jobs.json), SSE stream, multi-output downloader
   │   - index.mjs     : Express router, CF credentials (0o600), refs CRUD, physical PNG DELETE
   │
   └── (3) HTTP(S) + Cloudflare Access Service Token Headers (redirect: "manual")
           ├── [Dev/Test] http://127.0.0.1:8188          (mock-comfyui/mock-comfyui.mjs)
           └── [Prod]     https://colab.hfuwcsdev.id.vn  (ComfyUI trên Google Colab)
```

### 2.1. Cấu trúc Thư mục & Thành phần
| Đường dẫn | Vai trò |
| :--- | :--- |
| `manifest.json` | Manifest duy nhất tại thư mục gốc ST extension (`version: "0.5.0"`, entry `extension/index.js` + `extension/style.css`). |
| `extension/index.js` | Khởi tạo extension, đăng ký cross-module callbacks, delegated click (capture phase), bind ST events, gắn `globalThis.__animaDebug`. |
| `extension/style.css` | Dark Studio theme, responsive mobile-first (`≤ 768px`, `≤ 640px`, `≤ 380px`), modal/lightbox/drawer/pill/OOC box styling. |
| `extension/modules/constants.js` | Hằng số: `EXT_KEY`, `EXT_VERSION`, `PLUGIN_BASE`, `CHECKPOINTS`, `DEFAULT_NEGATIVE_PROMPT`, `SAMPLER_PRESETS`, `ASPECT_PRESETS`, `RESOLUTION_SELECTOR_RATIOS`, `BUILTIN_WORKFLOW_FALLBACKS`. |
| `extension/modules/state.js` | State dùng chung trong phiên: `editingState`, `activeGalleryNav`, `workflowsCache`, `jobsState`, `minimizedModal`, `nextFieldId()`. |
| `extension/modules/context.js` | `getCtx()`, `getAuthHeaders()`, `apiFetch()`, `getSettings()`, `getGuideText()`/`setGuideText()`, `persistChat()`, `isSafeImageUrl()`, `deleteImageOnServer()`, `getMessageStore()`, `createSceneDraft()`. |
| `extension/modules/dom.js` | Helper DOM (`el`, `makeField`, `makeCheckboxRow`, `makeAccordion`, `makeWfPill`), `showToast()`, `copyToClipboard()`, `syncBodyScrollLock()`. |
| `extension/modules/workflows.js` | Client API tương tác `/workflows/*` và đọc cache (`refreshWorkflows`, `getWorkflowList`, `getEnabledWorkflows`, `getWorkflowById`, CRUD, upload, validate). |
| `extension/modules/jobs.js` | Client Background Queue: SSE `/jobs/stream` + polling fallback, idempotent auto-attach (`buildAttachedItem`), Floating Job Pill (kèm pill khôi phục Preview Modal thu nhỏ), Job Drawer. |
| `extension/modules/pipeline.js` | AI Pipeline 3 tầng: `buildOrchestratorMessages()`, `runOrchestrator()`, `routeScene()`, `buildWorkerMessages()`, `runWorkerForScene()`, `parseWorkerOutput()`, `applyPinnedStyleTags()`, `runFullPipeline()`. |
| `extension/modules/gallery.js` | Inline Message Gallery, Gallery Drawer (phân trang 24 ảnh/lần, filter workflow/character), Lightbox (swipe, keyboard nav, Quick Actions, xóa ảnh vật lý). |
| `extension/modules/preview-modal.js` | Preview & Override Modal: OOC Director Note box, `Test ↔ Prod` 1 chạm, nút Thu nhỏ, Scene Tabs, dynamic workflow form (`size_mode`, `extra_params`, `init_image`, SnapRef), `Re-run`, `Dry-Run`, `Gửi chạy nền (N)`. |
| `extension/modules/characters.js` | UI quản lý Character Registry, liên kết ST Card (`st_avatar`), upload/xóa ảnh ref. |
| `extension/modules/settings.js` | 6 Accordion trong ST Extensions panel: Kết nối & CF, Model & Hiển thị, Multi-Workflow Manager (Visual Node Mapper), LLM Pipeline & Guides, Character Registry, Backup & Restore JSON. |
| `server-plugin/anima-bridge/index.mjs` | Entry ST Server Plugin (`info`, `init(router)`, `exit()`), 25 HTTP endpoints, CF auth, refs & image deletion. |
| `server-plugin/anima-bridge/workflows.mjs` | `createWorkflowStore()`, `sanitizeApiWorkflow()`, `summarizeWorkflow()`, `suggestNodeMap()`, `validateNodeMap()` (kèm check dangling links), `applyNodeMap()`. |
| `server-plugin/anima-bridge/jobs.mjs` | `createJobManager()`, persistent `jobs.json`, concurrency pump, SSE broadcast, multi-output download, targeted cancel/retry/ack. |
| `mock-comfyui/mock-comfyui.mjs` | Mock ComfyUI server (PNG encoder thuần Node, `/queue`, `/interrupt`, đa output node, auth mode). |
| `prompts/*.txt` *(gitignored)* | File guide mẫu cục bộ (`anima-t2i-en.txt`, `anima-snapref-en.txt`) do người dùng nạp thủ công vào Settings. |

### 2.2. Đồ thị Phụ thuộc Module Frontend (Acyclic DAG — Bắt buộc không tạo vòng lặp)
```text
constants.js, state.js
  └──► context.js, dom.js
         └──► workflows.js
                └──► jobs.js          (nhận onMessageUpdated, onOpenLightbox, onJumpToMessage từ index.js)
                       └──► pipeline.js
                              └──► gallery.js         (nhận onOpenPreviewModal từ index.js)
                                     └──► preview-modal.js
                                            └──► characters.js, settings.js
                                                   └──► index.js
```
> **Quy tắc bảo trì:** Khi thêm hàm mới giữa các module ngang cấp hoặc gọi ngược (ví dụ `jobs.js` → `gallery.js` hay `gallery.js` → `preview-modal.js`), phải dùng **callback registration** qua `index.js` (`configureJobCallbacks`, `registerGalleryCallbacks`), không import vòng.

---

## 3. Đặc tả Server Plugin (`anima-bridge`) & Giao tiếp ComfyUI

### 3.1. Danh sách Endpoint HTTP (`/api/plugins/anima-bridge`)
Hợp đồng ST Server Plugin: export `info` (`{ id: "anima-bridge", name, description }`), `init(router)`, `exit()`.

| Nhóm | Method | Endpoint | Chức năng |
| :--- | :--- | :--- | :--- |
| **Config & Health** | `GET` | `/config` | Trả cấu hình công khai (`target_url`, `has_cf_token`, `cf_client_id_preview`, `poll_interval_ms`, `timeout_ms`, `max_concurrent_jobs`). Không lộ secret. |
| | `GET` | `/health` | Kiểm tra `GET /system_stats` tới target (timeout `8000ms`), trả trạng thái kết nối, `error_type`, `system_stats`. |
| | `POST` | `/config/credentials` | Lưu URL target, CF Service Token (`0o600`), `poll_interval_ms` (≥ 200), `timeout_ms` (`5000–600000`), `max_concurrent_jobs` (`1–4`), hoặc `clear_cf_token: true`. |
| **Refs & Images** | `POST` | `/refs/upload` | Kiểm tra kích thước (`≤ 10 MB`) & magic bytes (`PNG`/`JPEG`/`WebP`), lưu vào `data/refs/`. |
| | `GET` | `/refs/:filename` | Trả file ref (chống path traversal, `Cache-Control: private, max-age=3600`, `nosniff`). |
| | `DELETE` | `/refs/:filename` | Xóa file ref cục bộ. |
| | `DELETE` | `/images/:chat_id/:filename` | Xóa file PNG vật lý trong `data/<user>/user/images/anima_gen/<chat_slug>/<filename>` (chống path traversal; trả `404` nếu file đã không còn). |
| **Multi-Workflow** | `GET` | `/workflows` | Trả toàn bộ registry (`default_t2i_id`, `workflows[]`) kèm `exists`, `node_count`, `node_map`, `nodes_summary`, `validation`. |
| | `POST` | `/workflows` | Tạo mới hoặc clone workflow profile (slug `id` duy nhất). |
| | `PUT` | `/workflows/:id` | Cập nhật metadata, `capabilities`, `size_mode`, `defaults`, `prompt`, `routing`, `output_nodes`, `extra_params`, `node_map`. |
| | `DELETE` | `/workflows/:id` | Xóa workflow custom (chặn xóa nếu đang là `default_t2i_id`). |
| | `POST` | `/workflows/:id/upload` | Upload `Export (API)` JSON (từ chối UI format có `nodes` + `links`), chạy `sanitizeApiWorkflow()` + `suggestNodeMap()` + `validateNodeMap()`. |
| | `POST` | `/workflows/:id/validate` | Validate `node_map`, `output_nodes`, `extra_params` và kiểm tra **dangling links** toàn đồ thị trước khi gửi Colab. |
| | `POST` | `/workflows/upload`, `/workflows/map` | Alias tương thích ngược cho luồng upload/cập nhật map cũ. |
| **Background Jobs** | `POST` | `/jobs` | Đưa 1 hoặc batch nhiều cảnh vào hàng đợi nền (lưu kèm `user_images_root`), trả `202 Accepted` (`{ ok, job_ids, jobs }`). |
| | `GET` | `/jobs` | Liệt kê jobs; hỗ trợ lọc `chat_id`, `status`, `unattached` (chấp nhận `true`, `"true"`, `"1"`, `1`). |
| | `GET` | `/jobs/stream` | SSE stream phát `event: job_update` (heartbeat mỗi `25000ms`). |
| | `GET` | `/jobs/:id` | Chi tiết 1 job (`status`, `progress`, `elapsed_ms`, `queue_position`, `result`, `error`). |
| | `POST` | `/jobs/:id/cancel` | Hủy chính xác job (`queued` → hủy ngay; `running` → `POST /queue { delete: [prompt_id] }` + `POST /interrupt`). |
| | `POST` | `/jobs/:id/retry` | Tạo job mới từ payload job đã lỗi/hủy/interrupted (giữ `user_images_root`, hỗ trợ `randomize_seed` và alias `new_seed`). |
| | `POST` | `/jobs/:id/ack` | Đánh dấu `attached: true` sau khi frontend gắn ảnh vào tin nhắn. |
| | `DELETE` | `/jobs/cleanup` | Dọn lịch sử job đã kết thúc và đã `attached`. |
| **Legacy Sync** | `POST` | `/generate` | Tạo đồng bộ 1 cảnh (giữ tương thích ngược; dừng poll nếu client ngắt kết nối `499 CLIENT_ABORTED`). |
| | `POST` | `/cancel/:prompt_id` | Gọi `POST /interrupt` tới ComfyUI. |

### 3.2. Giao tiếp Server Plugin → ComfyUI & Phân loại Lỗi
Mọi request tới target đều gắn `CF-Access-Client-Id` / `CF-Access-Client-Secret` (nếu đã cấu hình) và dùng `redirect: "manual"`:
1. Nếu có `refs[]` hoặc `init_image`: `POST /upload/image` (`multipart/form-data`, `overwrite=true`, timeout `30s`).
2. `applyNodeMap()` tạo workflow JSON hoàn chỉnh (nếu chưa nạp template hoặc `force_mock: true`, gửi payload `_mock_meta` cho Mock ComfyUI).
3. `POST /prompt` (`{ prompt, client_id }`, timeout `15s`) → nhận `prompt_id`.
4. Polling `GET /history/{prompt_id}` (mặc định `500ms`, timeout tổng `180000ms`) đến khi có output hoặc lỗi.
5. Thu thập **toàn bộ ảnh** từ `output_nodes[]` (hoặc fallback mọi node có `images[]`), tải qua `GET /view` và lưu PNG xuống `data/<user>/user/images/anima_gen/<chat_slug>/`.

Phân loại lỗi chuẩn:
* HTTP `301/302/303/307/308/401/403` hoặc HTML chứa trang đăng nhập Cloudflare Access → `AUTH_ERROR`.
* HTTP `502/503/504/530` → `TUNNEL_OFFLINE`.
* ComfyUI trả `node_errors` khác rỗng → HTTP `400`, `NODE_ERRORS`.
* `status_str === "error"` trong `/history` → HTTP `502`, `COMFYUI_EXECUTION_ERROR`.
* Quá `timeout_ms` → HTTP `504`, `TIMEOUT`.
* Thiếu file ref cục bộ → `REF_NOT_FOUND`.

---

## 4. Multi-Workflow Engine & Node Mapping (`workflows.mjs`)

Hệ thống hỗ trợ linh hoạt nhiều workflow và nhiều họ model (`anima`, `minimax_h3`, `custom`), đã kiểm chứng cấu trúc trên cả Anima (`T2I`, `SnapRef v3`) lẫn 3 workflow mẫu MiniMax H3 (`2Pass_AntiAverage`, `T2I_MultiSampler`, `Image_Edit_MultiSampler`).

### 4.1. Registry & Khả năng Workflow (`registry.json`, `schema_version: 2`)
* Lần khởi động đầu tiên tự khởi tạo 2 built-in workflow (`anima_t2i`, `anima_snapref_v3`) và migrate template `.json`/`.map.json` cũ nếu có.
* Cấu hình chính trên mỗi workflow profile:
  * `id`, `name`, `short_label`, `model_family` (`anima` | `minimax_h3` | `custom`), `category` (`t2i` | `ref` | `image_edit` | `upscale` | `custom`), `badge_color`, `enabled`.
  * `capabilities`: `supports_negative_prompt`, `supports_cfg`, `supports_refs`, `max_refs`, `supports_init_image`, `supports_mask`, `supports_checkpoint`, `supports_snapref` / `supports_snapref_controls`, `requires_ai_prompt`, `multi_output`.
  * `size_mode`: `"wh"` / `"width_height"` (`EmptyLatentImage`), `"resolution_selector"` (`ResolutionSelector`), hoặc `"auto_from_image"` (`GetImageSize` + công tắc `ComfySwitchNode` tùy chọn).
  * `defaults`: `width`, `height`, `test_width`, `test_height`, `aspect_ratio`, `megapixels`, `test_megapixels`, `multiple`, `steps`, `test_steps`, `cfg`, `sampler`, `scheduler`, `preset_id`, `mode`, `fidelity`.
  * `prompt`: `format` (`"danbooru"` / `"tags"` | `"natural_language"`), `guide_key`, `tag_limit`, `strip_score_on[]`.
  * `routing`: `auto_route`, `priority`, `rule` (`"fallback"` | `"has_ref_max_2_chars"` | `"manual_only"`).
  * `output_nodes[]`: danh sách `{ node_id, label }` để thu thập đa nhánh (vd: 3 nhánh Multi-Sampler) trong 1 lần sinh.
  * `extra_params[]`: tham số động tự render trên UI (`boolean`, `number`, `range`, `select`, `text`, `textarea`) map thẳng vào `{ node_id, input_key }` — **hỗ trợ literal dotted keys** như `"resize_type.megapixels"` của `ResizeImageMaskNode`.

### 4.2. Tự động nhận diện, Kiểm định & Ánh xạ
* **`sanitizeApiWorkflow()`:** Loại bỏ node lỗi hoặc thiếu `class_type` (thường gặp khi export từ UI có node note/group) trước khi lưu.
* **`suggestNodeMap()`:** Nhận diện `UNETLoader`, `CheckpointLoaderSimple`, `RandomNoise`, `KSampler`, `CFGGuider`, `BasicGuider` (No CFG), `CLIPTextEncode`, `PrimitiveStringMultiline` (hỗ trợ nhiều prompt như Pass 1/Pass 2), `PrimitiveBoolean` (Enable PE, Custom Size), `BasicScheduler`, `BetaSamplingScheduler`, `KSamplerSelect`, `SplitSigmas`, `EmptyLatentImage`, `ResolutionSelector`, `LoadImage`, `ResizeImageMaskNode`, `SnapRefSimple`, và đa `SaveImage`/`PreviewImage`.
* **`validateNodeMap()`:**
  * Kiểm tra tồn tại `node_id` và `input_key` của toàn bộ `node_map`, `output_nodes[]`, `extra_params[]`.
  * **Dangling-Link Validation:** Duyệt mọi `node.inputs` trong graph; nếu phát hiện liên kết dạng `[targetNodeId, slotIdx]` trỏ tới `targetNodeId` không tồn tại trong graph (nguyên nhân gây lỗi ComfyUI `KeyError` kiểu `node 13.inputs.sigmas -> '6'`), báo lỗi ngay trước khi gửi lên Colab.
* **Quy tắc đặc biệt trong `applyNodeMap()`:**
  * Bỏ qua ghi đè `sampler_name` nếu giá trị là `"hybrid"` hoặc `"workflow_default"`.
  * Bỏ qua ghi đè `scheduler` nếu giá trị là `"beta57"`.
  * Tự tính `effectiveSplit = max(1, floor(steps * 0.4))` nếu `split_step` hiện tại trong graph `>= steps`.
  * Bỏ qua `cfg` nếu workflow `supports_cfg === false` (vd: `BasicGuider`), bỏ qua `negative_prompt` nếu `supports_negative_prompt === false`.

---

## 5. Background Job Queue (`jobs.mjs` & `jobs.js`)

### 5.1. Vòng đời Trạng thái Job
```mermaid
stateDiagram-v2
    [*] --> queued: POST /jobs (202 Accepted)
    queued --> uploading_refs: Worker lấy job
    uploading_refs --> submitted: Upload refs / init_image xong
    submitted --> running: POST /prompt -> prompt_id
    running --> downloading: /history trả 1..N ảnh output
    downloading --> completed: Lưu PNG (attached=false)
    queued --> cancelled: POST /jobs/:id/cancel
    uploading_refs --> cancelled: Cancel requested
    running --> cancelled: /queue delete + /interrupt
    uploading_refs --> failed: Lỗi upload/ref
    submitted --> failed: NODE_ERRORS / HTTP error
    running --> failed: EXECUTION_ERROR / TIMEOUT
    downloading --> failed: GET /view error
    running --> interrupted: Server restart khi chưa xong
```

### 5.2. Cơ chế Hoạt động & Đồng bộ
* **Persistence:** `plugins/anima-bridge/data/jobs.json`, ring buffer tối đa **100 job**, ghi nguyên tử (`atomicWriteJson` dùng `.tmp` + `renameSync`). Mỗi job lưu kèm `user_images_root` (và giữ nguyên khi `retryJob`) để chạy nền ghi đúng thư mục người dùng ST.
* **Concurrency:** `max_concurrent_jobs` mặc định **`1`** (cấu hình `1–4` trong Settings) để bảo vệ VRAM/CU trên Colab.
* **Khôi phục sau restart:** Server kiểm tra lại `/history/{prompt_id}` cho job đang `running` — tải ảnh nếu đã xong, ngược lại đánh dấu `interrupted` để người dùng bấm `Thử lại`.
* **Real-time Client Sync (`jobs.js`):** Kết nối SSE `GET /jobs/stream` (tự reconnect + fallback polling `2000ms`).
* **Idempotent Auto-Attach:** Khi nhận job `completed` có `attached === false` và khớp `chat_id` hiện tại:
  * Kiểm tra chưa tồn tại item trùng `job_id` + `output_node_id`/`image_url` trong `msg.extra.anima_image.items`.
  * Dùng `buildAttachedItem(job, img)` chuẩn hóa đầy đủ metadata và push toàn bộ `result.images[]` vào tin nhắn, gọi `persistChat()`, re-render inline gallery, hiển thị Toast, và gọi `POST /jobs/:id/ack` (`attached = true`).
  * Nếu job hoàn tất ở chat khác, giữ `attached: false` và tự đồng bộ khi chuyển chat (`CHAT_CHANGED` → `syncUnattachedJobsForCurrentChat()`).
* **Floating Job Pill & Drawer:** Hiển thị pill nổi góc dưới phải cho các job đang chạy/lỗi **và** cho Preview Modal đang thu nhỏ khi chạy AI Pipeline. Nhấn mở **Job Drawer** với nút `Hủy`, `Thử lại`, `Thử lại (seed mới)` (`{ randomize_seed: true }`), `Xem ảnh` (mở Lightbox đúng chữ ký), `Tới tin nhắn`.

---

## 6. Đặc tả Pipeline AI 3 Tầng (`pipeline.js`)

Mọi lời gọi LLM Tầng 1 và Tầng 3 đi qua `SillyTavern.getContext().ConnectionManagerRequestService.sendRequest()` (`stream: false`, `extractData: true`, `includePreset: true`, `includeInstruct: false`).

### 6.1. Tầng 1: Orchestrator LLM (Model Điều phối)
* **Hàm:** `buildOrchestratorMessages(mesId, options = {})`, `runOrchestrator(mesId, signal, options = {})`.
* **Đầu vào:**
  * `target_message`: Tin nhắn mục tiêu cần minh họa.
  * `recent_context`: Tối đa `context_window_messages` tin nhắn liền trước (bỏ qua `is_system`).
  * `character_index`: Danh sách nhân vật rút gọn (`id`, `name`, `aliases`, `character_definition` — tự fallback từ ST Card nếu trống — và `refs[{ ref_id, wearing_note }]`).
  * **`user_director_note` (Tùy chọn — chỉ dành cho Tầng 1):** Lấy từ `options.orchestratorNote` (nhập nhanh trong Preview Modal) hoặc fallback `settings.orchestrator_custom_note` (mặc định trong Settings). Khi có nội dung (vd: `"[OOC: Model tạo ảnh hãy mô tả chính xác về chiếc túi màu đen]"`), hệ thống tự chèn **Rule 8** vào System Prompt yêu cầu Orchestrator ưu tiên phản ánh chi tiết này vào các trường mô tả cảnh (`action_and_pose`, `current_outfit_description`, `environment_3_layers`, `lighting_and_mood`, `camera_framing`) mà vẫn trả về **STRICT JSON ONLY**.
* **Validation & Retry:** `extractJsonObject()` lọc `<think>...</think>` và code fence; `validateOrchestratorOutput()` xác minh `character_id` & `matched_ref_id` khớp Registry. Tự động retry tối đa 1 lần kèm thông báo lỗi schema.

### 6.2. Tầng 2: Deterministic Router & Context Builder
* **`selectAutoRouteWorkflow(hasRefMax2Chars)`:** Lọc workflow đang bật có `routing.auto_route !== false`, sắp xếp theo `routing.priority` giảm dần, chọn theo `routing.rule` (`"has_ref_max_2_chars"` ưu tiên cao hơn `"fallback"`).
* **`routeScene(scene, registry, { modeOverride })`:**

| Điều kiện Cảnh | Workflow mặc định | Tham số mặc định | Payload nạp cho Tầng 3 (`worker_payload`) |
| :--- | :--- | :--- | :--- |
| `use_ref_recommended === false` **HOẶC** `0` ref khớp **HOẶC** `> 2` nhân vật | `anima_t2i` | `HYBRID`, `beta`, `CFG 4.0`, `30 steps` | Guide `t2i_guide_text`; nạp `identity_tags`, `current_outfit_description`, `has_custom_style`. Lưu `pinned_style_tags` để hậu xử lý. |
| `1–2` nhân vật, có `≥ 1` ref, tất cả ref khớp trang phục | `anima_snapref_v3` | `Mode: Character & Style`, `Fidelity: 0.90`, `euler_ancestral_cfg_pp` + `beta`, `CFG 2.3`, `30 steps` | Guide `snapref_guide_text`; bỏ `identity_tags` của nhân vật có ref; `pinned_style_tags` chỉ giữ khi `Mode === "Character"`. |
| `1–2` nhân vật, có ref nhưng đổi trang phục (`outfit_matches_ref === false`) | `anima_snapref_v3` | `Fidelity: 0.65`, `CFG 2.3`, `30 steps` | Bật `outfit_swap_mode: true`, giữ `current_outfit_description`, bỏ `identity_tags`. |
| `2` nhân vật, chỉ `1` nhân vật có ref | `anima_snapref_v3` | `two_characters: true` | Nhân vật có ref (`has_ref: true`, `ref_slot: 1`) bỏ `identity_tags`; nhân vật không có ref giữ `identity_tags` + `current_outfit_description`. |

### 6.3. Tầng 3: Worker Prompt Writer & Hậu xử lý
* Chạy tuần tự từng cảnh (`runWorkerForScene()`). **Không bao giờ nhận `user_director_note` / OOC.**
* **System Prompt:** `guideText` + `ACTIVE_CHECKPOINT` + (nếu `pinned_style_tags.length > 0`) khối `CUSTOM STYLE RULE` (yêu cầu không thêm `masterpiece` hay `@artist`) + `OUTPUT FORMAT` (`POSITIVE:` / `NEGATIVE:`, hoặc chỉ `POSITIVE:` nếu workflow không hỗ trợ negative / `natural_language`).
* **Hậu xử lý (`parseWorkerOutput` + `applyPinnedStyleTags`):**
  1. `stripCodeFences()` loại bỏ markdown fence nếu LLM lỡ bọc.
  2. `stripScoreTags()` loại bỏ `score_*` cho các checkpoint nằm trong `strip_score_on` (mặc định `anima-aesthetic-v1.1`, `anima-2.9b-preview-v1`; bỏ qua với `natural_language`).
  3. **`applyPinnedStyleTags()`:** Khi `pinned_style_tags` khác rỗng, tách tag top-level bằng `splitTopLevelTags()` (tôn trọng ngoặc `(...)` và escape `\`), loại bỏ `masterpiece` cùng mọi tag `@artist` trùng handle với style đã pin, sau đó **prepend nguyên văn** `pinned_style_tags` vào đầu khối tag đầu tiên (giữ nguyên các đoạn natural language phía sau `\n\n`).
  4. Đếm số tag khối đầu tiên và cảnh báo trên UI nếu vượt `tag_limit` (`48` T2I / `40` SnapRef; bỏ qua với `natural_language`).
* **Guide cục bộ:** `prompts/anima-t2i-en.txt` và `prompts/anima-snapref-en.txt` (nằm trong `.gitignore`) đã được chuẩn hóa format `POSITIVE:` / `NEGATIVE:` thuần, không code fence, không `RECOMMENDED NODE SETTINGS:`, khớp 100% với `parseWorkerOutput()`.

---

## 7. Đặc tả Dữ liệu & Lưu trữ

### 7.1. Cấu hình Extension (`extensionSettings.anima_image`)
| Khóa | Kiểu / Mặc định | Mô tả |
| :--- | :--- | :--- |
| `orchestrator_profile_id` | `string` (`""`) | Connection Profile cho Orchestrator (Tầng 1). |
| `worker_profile_id` | `string` (`""`) | Connection Profile cho Worker (Tầng 3). |
| `context_window_messages` | `number` (`4`, `0–20`) | Số tin nhắn liền trước đưa vào Orchestrator. |
| `orchestrator_custom_note` | `string` (`""`) | Lời nhắc OOC mặc định cho Orchestrator (tự điền vào Preview Modal). |
| `active_checkpoint` | `string` | 1 trong 4 checkpoint Anima (`anima-aesthetic-v1.1`, `Anima-2.9B-preview-v1`, `AnimaYume_v15_base`, `anima-base-v1.0`). |
| `t2i_guide_text` | `string` (`""`) | Guide T2I (`anima-t2i-en.txt`). |
| `snapref_guide_text` | `string` (`""`) | Guide SnapRef (`anima-snapref-en.txt`). |
| `custom_guides` | `Record<string, string>` | Bộ guides động theo `guide_key` cho workflow custom (vd: MiniMax H3). |
| `default_negative_prompt` | `string` | Negative prompt mặc định. |
| `global_hide_images` | `boolean` (`false`) | Ẩn toàn bộ ảnh nhúng trong khung chat. |
| `enable_notifications` | `boolean` (`false`) | Bật thông báo trình duyệt khi job nền xong ở tab nền. |
| `test_mode` | `boolean` (`true`) | Trạng thái 1-tap `Test (nhanh)` ↔ `Prod (đẹp)`. |
| `confirm_run_ai` | `boolean` (`true`) | Hỏi xác nhận trước khi bấm `Run AI` khi đã có bản nháp đang sửa. |
| `auto_expand_ooc` | `boolean` (`false`) | Luôn mở sẵn khung Lời nhắc Điều phối (OOC) trong Preview Modal. |
| `auto_minimize_on_run_ai` | `boolean` (`false`) | Tự thu nhỏ Preview Modal khi bấm `Run AI`. |
| `auto_enqueue_after_run_ai` | `boolean` (`false`) | Tự gửi các cảnh vào hàng đợi nền ngay khi `Run AI` hoàn tất. |
| `show_quick_generate` | `boolean` (`true`) | Hiện nút Quick Generate (`⚡`) cạnh icon đũa phép trên mỗi tin nhắn AI. |
| `auto_save_drafts` | `boolean` (`true`) | Tự lưu tạm bản nháp cảnh khi đóng Preview Modal. |
| `confirm_delete_image` | `boolean` (`true`) | Hỏi xác nhận trước khi xóa ảnh khỏi tin nhắn và ổ cứng. |
| `debug_mode` | `boolean` (`false`) | Lưu & hiển thị model LLM + raw response phục vụ debug. |
| `group1_lora_mode` | `"auto" \| "off" \| "preset"` (`"auto"`) | Chế độ mặc định Group 1 Enhancer LoRAs (`preset` giữ nguyên trước/trong/sau `Run AI`). |
| `default_group1_lora_preset_id` | `string` (`""`) | ID preset Group 1 LoRA mặc định khi `group1_lora_mode === "preset"`. |
| `group1_lora_presets` | `LoraPreset[]` | Danh sách combo LoRA đã lưu (mặc định 4 combo: `combo_core_mp`, `combo_core_imp`, `combo_detail_duo`, `combo_full_light`). |
| `orchestrator_note_presets` | `NotePreset[]` | Danh sách preset lời nhắc OOC chọn nhanh cho Orchestrator. |
| `characters` | `CharacterRecord[]` | Danh bạ nhân vật (`id`, `name`, `st_avatar`, `aliases`, `identity_tags`, `character_definition`, `style_tags`, `refs[]`). |

### 7.2. Schema Item Lưu trong Tin nhắn (`message.extra.anima_image`)
```json
{
  "collapsed": false,
  "items": [
    {
      "item_id": "string (unique)",
      "job_id": "string | null",
      "output_node_id": "string | null",
      "output_label": "string",
      "scene_index": 1,
      "image_url": "/user/images/anima_gen/<chat_slug>/<filename>.png",
      "filename": "<filename>.png",
      "created_at": "ISO-8601 timestamp",
      "workflow_type": "anima_t2i | anima_snapref_v3 | <custom_id>",
      "characters": ["char_id_1"],
      "refs_used": ["ref_filename.png"],
      "snapref_params": { "mode": "Character & Style", "two_characters": false, "fidelity": 0.9 },
      "extra_params": {},
      "init_image": "string",
      "width": 832,
      "height": 1216,
      "sampler": "hybrid",
      "scheduler": "beta",
      "cfg": 4.0,
      "steps": 30,
      "seed": 123456789,
      "positive_prompt": "string",
      "negative_prompt": "string"
    }
  ]
}
```

### 7.3. Cấu trúc Lưu trữ Cục bộ & Backup JSON
* `plugins/anima-bridge/data/credentials.json` (`0o600`): Target URL, CF Token, timeouts, `max_concurrent_jobs`.
* `plugins/anima-bridge/data/workflows/registry.json` + `<id>.json` + `<id>.map.json`.
* `plugins/anima-bridge/data/refs/<filename>`: Ảnh tham chiếu nhân vật.
* `plugins/anima-bridge/data/jobs.json`: Lịch sử hàng đợi nền (tối đa 100 job).
* `data/<user>/user/images/anima_gen/<chat_slug>/<filename>.png`: Ảnh kết quả lưu bền vững.
* **Backup & Restore JSON** (Settings → Accordion 6): Xuất/nhập (`merge` hoặc `replace`) gồm `characters`, `custom_guides`, `t2i_guide_text`, `snapref_guide_text`, `orchestrator_custom_note`, `default_negative_prompt`, `active_checkpoint`, `workflows[]` (profiles + `node_map`). **Tuyệt đối không chứa CF credentials.**

---

## 8. Đặc tả Giao diện Người dùng (UI/UX & Ràng buộc CSS/Mobile)

### 8.1. Các Màn hình Chính
1. **Preview & Override Modal (`preview-modal.js`):**
   * Header: Tiêu đề `Anima · Message #N`, nút 1 chạm `Test (nhanh)` ↔ `Prod (đẹp)`, nút **Thu nhỏ** (hiện khi đang chạy AI Pipeline — ẩn modal thành floating pill để tiếp tục chat), nút `Run AI`, nút `×`.
   * Đoạn trích tin nhắn (`.anima-snippet`) + khung thu gọn **Lời nhắc kèm Điều phối (OOC)** (`.anima-ooc-box`, tự mở nếu có giá trị mặc định, có `Lưu mặc định` & `Xóa`, badge đếm ký tự).
   * Thanh Scene Tabs (`Scene 1`, `+ Scene`) + form động theo `workflow.capabilities`, `size_mode`, `extra_params`, `init_image` (chọn từ ảnh chat / ref / upload máy), SnapRef controls, nút `Re-run` (Tầng 3), cảnh báo bảo vệ CU (`> 1.5MP` hoặc `node_map` chưa hợp lệ), `Dry-Run`, `Gửi chạy nền (N)`.
2. **Inline Gallery, Gallery Drawer & Lightbox (`gallery.js`):**
   * Inline Gallery cuối tin nhắn có corner pill tên workflow, nút `Info`, nút `Xóa` (xóa cả tin nhắn lẫn PNG trên ổ cứng).
   * Gallery Drawer phân trang **24 ảnh/lần** + nút `Tải thêm`, lọc theo workflow chips & nhân vật.
   * Lightbox hỗ trợ vuốt trái/phải trên cảm ứng, phím `ArrowLeft`/`ArrowRight`/`Escape`, copy riêng `POSITIVE`/`NEGATIVE`, và thanh **Quick Actions**: `Re-roll (seed mới)`, `Reuse Params`, `Thêm làm Ref`, `Gửi sang Workflow ▸` (đính kèm `init_image`), `Tới tin nhắn`, `Xóa`.
3. **Settings Panel (`settings.js` — 6 Accordions `<details>`):**
   1. *Kết nối ComfyUI & Cloudflare* (kèm `Max Concurrent Jobs`, Browser Notification toggle, mở Gallery/Jobs).
   2. *Model & Hiển thị*.
   3. *Multi-Workflow Manager* (tạo/clone/xóa workflow, upload API JSON, **Visual Node Mapper** + nút **Validate Map** + Raw JSON, `<datalist>` gợi ý Aspect Ratio / Sampler / Scheduler, ẩn/hiện defaults theo `size_mode`, giữ nguyên `cfg = 0`).
   4. *LLM Pipeline & Guides* (Profiles, Context Window, **Lời nhắc mặc định cho Điều phối (OOC)**, 2 guides mặc định + Custom Guides Manager).
   5. *Character Registry*.
   6. *Backup & Restore JSON*.

### 8.2. Quy tắc CSS & Mobile Bắt buộc (Tránh tái phát lỗi đã gặp)
* **Backdrop full-viewport tường minh:** `.anima-modal-backdrop` (`z-index: 30000`), `.anima-lightbox-backdrop` (`z-index: 31000`), `.anima-job-drawer-backdrop` phải dùng `position: fixed !important; top: 0; right: 0; bottom: 0; left: 0; width: 100vw; height: 100vh; height: 100dvh; margin: 0; box-sizing: border-box;` (không dùng `inset: 0` đơn thuần vì Firefox/mobile có thể tính chiều cao `0px`).
* **Override `[hidden]` bắt buộc:** Vì backdrop dùng `display: flex`, phải luôn giữ rule `.anima-modal-backdrop[hidden], .anima-lightbox-backdrop[hidden], .anima-job-drawer-backdrop[hidden] { display: none !important; }` để nút **Thu nhỏ** hoạt động đúng.
* **Khóa cuộn nền an toàn:** `syncBodyScrollLock()` chỉ đếm backdrop đang mở (`:not([hidden])`); khóa bằng `body.anima-modal-open { overflow: hidden !important; }` và **không** gắn `touch-action: none` lên `body`.
* **Chống bóp layout & auto-zoom mobile:** `.anima-modal-body > *, .anima-job-drawer-body > *` có `flex-shrink: 0`; các nút header dùng `white-space: nowrap !important`; input/select/textarea đặt `font-size: 16px !important` ở `@media (max-width: 768px)`; áp dụng `color-scheme: dark`.
* **Delegated Click (Capture Phase):** Toàn bộ action chính được xử lý qua `document.addEventListener("click", handleDelegatedClick, true)` trong `extension/index.js` kèm `pointer-events: none` trên `<img>` trong button.

---

## 9. Kiểm thử, Debug & Ghi chú Vận hành cho Session Sau

### 9.1. Công cụ Kiểm thử Cục bộ (0 CU)
* **Chạy Mock ComfyUI:**
  ```powershell
  node mock-comfyui/mock-comfyui.mjs --port 8188 --delay 800
  # Tùy chọn xác thực giả lập Cloudflare Access: --require-auth
  ```
* **Console Debug Handle trong trình duyệt (`window.__animaDebug`):**
  Expose trực tiếp: `extractJsonObject`, `validateOrchestratorOutput`, `routeScene`, `parseWorkerOutput`, `getConnectionProfiles`, `buildOrchestratorMessages`, `runOrchestrator`, `runWorkerForScene`, `runFullPipeline`, `refreshWorkflows`, `openJobDrawer`, `fetchJobs`.
* **Bộ kiểm tra tĩnh trước khi commit:**
  1. `node --check` trên toàn bộ 16 file `.js`/`.mjs`.
  2. Kiểm tra import/export hợp lệ & **0 vòng phụ thuộc (zero cycles)** trong `extension/`.
  3. Kiểm tra cân bằng dấu ngoặc `{}` của `extension/style.css` (`balance === 0`, `min >= 0`).
  4. Kiểm tra khớp phiên bản `manifest.json` và `EXT_VERSION` trong `constants.js`.

### 9.2. Lưu ý Vận hành & Môi trường
* **Áp dụng thay đổi:** Sửa file trong `server-plugin/` yêu cầu **khởi động lại SillyTavern**; sửa file trong `extension/` yêu cầu **hard refresh (`Ctrl+Shift+R`)**.
* **Reset Built-in Workflows:** Nếu sửa `buildBuiltinWorkflows()` trên server mà đĩa đã có `plugins/anima-bridge/data/workflows/registry.json` cũ (và không có workflow custom cần giữ), xóa `registry.json` rồi khởi động lại ST để tự seed lại defaults sạch.
* **Nạp lại Prompt Guides:** Khi chỉnh sửa file trong `prompts/`, phải vào **Settings → LLM Pipeline & Guides** nạp lại file `.txt` (extension không tự đọc file từ thư mục `prompts/`).
* **Môi trường phát triển Windows:** Shell mặc định là Windows PowerShell 5.1 (không dùng `&&`/`||`, dùng `;` và kiểm tra `$?`).

### 9.3. Trạng thái Kiểm thử & Hạng mục Mở (TBD)
| Hạng mục | Trạng thái | Ghi chú cho Session sau |
| :--- | :--- | :--- |
| Kiến trúc v0.5.0 (Modular ES Modules, Multi-Workflow Engine, Background Queue, Physical PNG Delete, OOC Director Note, Pinned Style Tags, Mobile UI) | **Đã hoàn thành & merge vào `main`** | Đã qua kiểm thử tĩnh, unit test pipeline/OOC/audit và integration test 0-CU với Mock ComfyUI. |
| Group 1 Enhancer LoRAs + Combo Presets + Default Preset + `debug_mode` + UX settings + Mobile Pill In-Place Fix + `auto_enqueue_after_run_ai` + **Quick Generate (`⚡`)** + **Backend Auto PNG Compression (giữ metadata)** | **Đã triển khai cục bộ** | Đã qua static check & unit test cục bộ; cần restart SillyTavern + hard refresh để test live. |
| Live Colab: `Anima T2I` | **Đạt** | Đã xác minh live (`v0.4.0-t2i-live`), cần test lại trên `v0.5.0` Background Queue + Pinned Style + OOC Note + Power Lora Loader. |
| Live Colab: `Anima SnapRef v3` (1 & 2 nhân vật, `Character` vs `Character & Style`, `outfit_swap_mode`) | **Chưa chốt live** | Cần xác minh `SnapRefSimple` mapping & multipart upload ref thực tế trên Colab. |
| Live Colab: `MiniMax H3` (T2I 2-Pass, T2I Multi-Sampler 3 nhánh, Image Edit Multi-Sampler) | **Chưa chốt live** | Đã pass integration test với Mock ComfyUI + JSON thực tế; cần test live trên Colab. |
| Benchmark ngoại tuyến LLM (10 tin nhắn mẫu) & Kiểm định DevTools Network (cách ly Main Chat API) | **Chưa chốt báo cáo** | Chạy kiểm tra định kỳ khi thay đổi schema Orchestrator/Worker. |

---

## 10. Phạm vi Mở rộng Chưa Thực hiện (Planned / Out-of-Scope Backlog)

Các hạng mục dưới đây đã được ghi nhận làm backlog định hướng mở rộng và **chưa được triển khai** trong phiên bản hiện tại:

| # | Hạng mục | Mô tả ngắn | Giá trị / Ghi chú kỹ thuật |
| :--- | :--- | :--- | :--- |
| 1 | **UI cấu hình nén ảnh trong Settings** | Thêm cụm tùy chọn trong *Model & Hiển thị* (bật/tắt nén, chọn `auto`/`png`/`webp`/`jpeg`, `quality`, tùy chọn xóa metadata) kèm nhãn backend đang dùng (`sharp` / `jimp` / `zlib-png`). | Backend đã có sẵn các khóa trong `credentials.json` & `/config/credentials`; mặc định hiện tại ưu tiên **giữ PNG metadata** (`format: "auto"`, `image_strip_metadata: false`). |
| 2 | **Thumbnail riêng cho Gallery trên điện thoại** | Khi có `sharp`, sinh thêm bản thu nhỏ (~480px WebP, 20–40 KB) để lưới Gallery cuộn mượt trên mạng di động, trong khi Lightbox vẫn mở ảnh gốc. | Giảm băng thông & bộ nhớ trình duyệt khi cuộc trò chuyện có hàng trăm ảnh. |
| 3 | **Nén hàng loạt ảnh cũ (One-click cleanup)** | Nút trong Settings quét `/user/images/anima_gen/`, nén lại các ảnh PNG cũ đã lưu trước đó (giữ nguyên metadata) và báo tổng MB tiết kiệm được. | Hỗ trợ thu hồi dung lượng ổ cứng cho dữ liệu lịch sử mà không cần render lại. |
| 4 | **Thử lại tất cả job lỗi (Retry All Failed)** | Thêm nút trong Job Drawer để đưa toàn bộ job ở trạng thái `failed` / `interrupted` trở lại hàng đợi chỉ với 1 lần bấm. | Hữu ích khi Colab tunnel tạm rớt rồi kết nối lại. |
| 5 | **Đánh dấu Yêu thích (`is_favorite`) & Dọn ảnh không thích** | Cho phép ghim/yêu thích ảnh ngay trên card/lightbox, thêm bộ lọc *Yêu thích* trong Gallery và hành động dọn các ảnh không được ghim (có xác nhận). | An toàn hơn khi quản lý chat dài nhiều ảnh biến thể. |
| 6 | **Batch Seed / Variation (1–4 biến thể)** | Thêm ô `Số biến thể (1–4)` trong Preview Modal để gửi nền nhiều seed khác nhau cho cùng 1 prompt trong 1 thao tác. | Dễ chọn tấm đẹp nhất mà không cần nhân bản tab cảnh thủ công. |
| 7 | **So sánh A/B Before/After** | Chế độ xem đối chiếu cạnh nhau (hoặc thanh trượt) 2 ảnh trong Gallery/Lightbox. | Tiện đánh giá các combo Group 1 LoRA (`combo_core_mp` vs `combo_core_imp` vs `combo_full_light`) hoặc so sánh các checkpoint Anima. |
| 8 | **Preset theo Character Card / Scene Profile** | Cho phép gắn `default_group1_lora_preset_id` hoặc `orchestrator_custom_note` riêng theo từng Character Card đang mở. | Không phải đổi preset/OOC thủ công mỗi khi chuyển sang card nhân vật khác. |
| 9 | **Hiển thị dung lượng & thời gian tạo trong Lightbox Metadata** | Đưa `size_bytes`, `compression_method` (từ backend nén ảnh) và `elapsed_ms` (từ job) thành metadata chips trong Lightbox. | Dữ liệu `size_bytes`/`compression_method` đã được backend trả về; chỉ cần gắn thêm lên `buildAttachedItem()` và Lightbox UI. |
