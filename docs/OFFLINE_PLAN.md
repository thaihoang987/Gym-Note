# Kế hoạch: database và offline cho Gym Note

Trạng thái: **đã triển khai GĐ0–GĐ5 (v0.8.0)**, xem mục 0 về những chỗ khác với bản kế hoạch ban đầu. Quyết định đã chốt: **1 tài khoản chỉ dùng trên 1 thiết bị tại một thời điểm**, các thiết bị khác bị logout. Vì vậy không cần merge giữa nhiều thiết bị. Khi một thiết bị bị thay thế, nó **giữ outbox và đăng nhập lại để đẩy tiếp** (đã xác nhận, xem mục 6).

## 0. Trạng thái triển khai và khác biệt so với kế hoạch

| GĐ | Kết quả | Kiểm thử |
|---|---|---|
| 0 Server | `users.session_id` + `SESSION_REPLACED`, bảng `applied_ops` (`X-Op-Id`), mã lỗi `code`, `c:<clientId>` trong path/body | `test/server/offline.test.mjs` (9) |
| 1 Dexie + outbox | `src/data/dataStore.js`: dữ liệu app trong IndexedDB, outbox dual-write, `persist()`, flush `pagehide` | `test/client/dataStore.test.js` (8) + e2e |
| 2 Id client | flush dùng `clientId` + `c:<id>`, bỏ remap, hoãn thao tác phụ thuộc khi thao tác tạo chưa sync | `test/e2e/gd2.test.mjs` |
| 3 Đọc từ DB local | giữ cache khi ghi, làm mới ngầm; tải sẵn history/chi tiết 8 session/set của buổi đang chạy/body composition | `test/e2e/gd3.test.mjs` |
| 4 UI | badge trạng thái, Trung tâm đồng bộ, màn hình phiên bị thay thế, badge `⟲` cho routine/cân nặng | `test/client/syncState.test.js` (10) + `test/e2e/gd4.test.mjs` |
| 5 Kiểm thử | e2e cả buổi tập offline (reload giữa chừng, đồng bộ không trùng) | `test/e2e/gd5.test.mjs` |

**Khác với kế hoạch, và lý do**
- **Bảng `client_refs` thay cho cột `client_id` ở từng bảng**: một bảng ánh xạ `(user, clientId) -> (kind, row_id)`, không phải `ALTER TABLE` năm bảng, và xử lý được trường hợp session được dùng lại (`reused`) mà clientId mới vẫn trỏ đúng.
- **Không có endpoint `/api/snapshot`**: client gọi song song các GET hiện có (`warmOfflineData`) và ghi vào IndexedDB. Ít code server hơn và không nhân đôi logic của các handler.
- **Không viết lớp repository / `liveQuery`**: UI vẫn đọc qua `api()` (mạng trước, cache khi lỗi) cộng lớp phủ hàng đợi hiện có (`applyOffline*`). Dữ liệu cache và outbox đã chuyển sang IndexedDB nhưng chưa chuyển cách các màn hình đọc. Đây là phần lớn nhất còn lại nếu muốn bỏ hẳn `applyOffline*`.
- **Id tạm vẫn dạng `offline_*` trong UI** (session là số lớn); chỉ bỏ phần remap khi sync, vì server tự resolve `c:<id>`.
- **Outbox vẫn ghi đôi sang localStorage** (không tắt ở GĐ5): bản sao an toàn nếu iOS xoá IndexedDB; dữ liệu cache khác đã bỏ khỏi localStorage.
- **DB local hỏng**: client chỉ gửi thao tác trong outbox (không đẩy cả trạng thái lên server) nên không thể đè dữ liệu server; chế độ degraded (không mở được IndexedDB) chạy bằng bộ nhớ + localStorage và hiện cảnh báo trong Trung tâm đồng bộ.

**Chưa kiểm chứng**: hành vi IndexedDB trên iPhone thật (PWA đã cài, nhiều ngày), thiết bị thật mất mạng giữa lúc đang flush.

## 1. Hiện trạng và vấn đề

| Vấn đề | Hiện tại | Hậu quả |
|---|---|---|
| Lưu trữ | localStorage (~5MB, đồng bộ, 25 chỗ `setItem`) | Đầy là mất cache, chặn main thread, khó mở rộng |
| Đọc dữ liệu | Cache GET rồi phủ hàng đợi lên (`applyOffline*`) | Mỗi loại dữ liệu một hàm riêng, dễ lệch, nhiều bug |
| Id khi tạo offline | `offline_*` rồi remap khi flush | Phải map group/routine/session thủ công, thứ tự flush dễ hỏng |
| Phân loại lỗi | Khớp chuỗi message (`'invalid'`, `'already'`) | Có thể bỏ nhầm thao tác |
| Idempotency | Chỉ `workout_logs.client_id` | Replay các endpoint khác có thể tạo bản ghi trùng |
| Phiên đăng nhập | Token HMAC không lưu server, nhiều thiết bị đăng nhập song song | Không ép được "1 thiết bị" |
| UI trạng thái | Chỉ có online/offline và số chờ (đã thêm `failed`) | Không xem được từng thao tác lỗi |
| Test | Không có test tự động cho offline | Mọi lần sửa đều rủi ro |

## 2. Nguyên tắc thiết kế
1. **Local DB là nguồn dữ liệu của UI.** Ghi: cập nhật local và thêm vào outbox trong cùng một transaction. Đọc: luôn đọc local.
2. **Outbox idempotent.** Mỗi thao tác có `opId` (UUID). Server nhớ `opId` đã áp dụng, replay không tạo bản trùng.
3. **Id do client sinh** cho entity tạo mới. Không còn remap `offline_*`.
4. **Lỗi có mã** (`code`), client không đoán theo message.
5. **Không bao giờ mất dữ liệu chưa sync trong im lặng.** Bỏ thao tác nào thì báo người dùng.
6. **Migrate an toàn:** chạy song song (dual) trước khi bỏ localStorage, có đường quay lại.

## 3. Phạm vi
**Có offline:** tập (log set, hoàn tất, xoá session), group, routine, schedule rule, preferences bài tập, ghi chú, cân nặng, settings, xem dashboard, lịch sử gần đây, chi tiết session đã cache, phân tích đã cache.

**Không có offline (chỉ báo cần server):** quét body composition, quản lý user, import backup, tạo/sửa custom exercise có ảnh, đăng nhập lần đầu.

## 4. Kiến trúc đích

### 4.1 Server (SQLite, giữ nguyên engine)

**Bảng và cột thêm mới**
```sql
ALTER TABLE users ADD COLUMN session_id TEXT;             -- phiên đang hợp lệ (GĐ0)
CREATE TABLE applied_ops (
  user_id INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  method TEXT NOT NULL, path TEXT NOT NULL,
  status INTEGER NOT NULL, response TEXT,                 -- phản hồi đã trả, để replay giống hệt
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, op_id)
);                                                          -- dọn bản ghi > 30 ngày
-- client_id (UUID) cho entity tạo được offline
ALTER TABLE custom_groups            ADD COLUMN client_id TEXT;
ALTER TABLE routines                 ADD COLUMN client_id TEXT;
ALTER TABLE routine_schedule_rules   ADD COLUMN client_id TEXT;
ALTER TABLE workout_sessions         ADD COLUMN client_id TEXT;
ALTER TABLE body_weight_logs         ADD COLUMN client_id TEXT;
-- mỗi bảng: CREATE UNIQUE INDEX ... ON (user_id, client_id) WHERE client_id IS NOT NULL
-- workout_logs đã có client_id
```
Khoá chính số nguyên giữ nguyên. `client_id` chỉ dùng để idempotency và tham chiếu.

**Middleware `X-Op-Id`:** với request ghi (POST/PUT/PATCH/DELETE) có header `X-Op-Id`: nếu đã có trong `applied_ops` thì trả lại đúng `status` + `response` đã lưu, nếu chưa thì chạy handler rồi lưu kết quả (mọi `2xx` và lỗi `4xx` xác định).

**Tham chiếu theo client id:** các endpoint nhận id path/body dạng số **hoặc** `c:<uuid>` và server tự resolve. Nhờ đó client không phải chờ id thật của group/routine/session vừa tạo để gửi thao tác kế tiếp, flush không còn lỗi "has not synced yet".

**Phiên 1 thiết bị (GĐ0):** `/api/login` sinh `session_id` mới, đưa vào token, ghi đè `users.session_id`. `verifyToken` kiểm tra khớp, không khớp thì `401` với `code: SESSION_REPLACED`. Báo cho thiết bị cũ qua SSE đã có sẵn (`sseClients`).

**Mã lỗi chuẩn** (`{ error, code }`):

| code | HTTP | Client xử lý |
|---|---|---|
| `UNAUTHORIZED` | 401 | Dừng sync, giữ outbox, yêu cầu đăng nhập lại |
| `SESSION_REPLACED` | 401 | Dừng sync, giữ outbox, hiện màn hình phiên bị thay thế (mục 6) |
| `NOT_FOUND` | 404 | Thao tác trên thứ đã bị xoá: bỏ thao tác, báo người dùng |
| `VALIDATION` | 400/422 | Đánh dấu `failed` ngay (không thử lại) |
| `RATE_LIMITED` | 429 | Chờ rồi thử lại, không tính lần thất bại |
| `INTERNAL` | 5xx | Thử lại có backoff, tới ngưỡng thì `failed` |

**Endpoint snapshot:** `GET /api/snapshot?sessions=8` trả một lần các thứ cần cho offline: groups (kèm exercises), routines + rules, settings, preferences, ghi chú, cân nặng gần đây, dashboard, N session hoàn tất gần nhất kèm chi tiết, history trang đầu. Kèm `serverTime` và `schemaVersion`. Thay cho việc app đang gọi nhiều GET riêng lẻ rồi tự cache.

### 4.2 Client (IndexedDB qua Dexie)

Mỗi user một DB: `gymnote-<userId>`.

| Store | Khoá | Nội dung |
|---|---|---|
| `groups`, `routines`, `rules` | id (client UUID hoặc id server) | Entity + `serverId?`, `syncStatus` |
| `sessions`, `sessionDetails`, `logs` | id | Session, chi tiết đã cache, set đã log |
| `bodyWeight`, `notes`, `prefs` | id / exerciseId | Dữ liệu người dùng |
| `kv` | key | settings, dashboard snapshot, analytics snapshot, history pages |
| `outbox` | `seq` (tự tăng) | `opId`, `type`, `payload`, `status` (`pending`/`syncing`/`failed`), `attempts`, `lastError`, `createdAt` |
| `meta` | key | `lastSnapshotAt`, `schemaVersion`, `migrationState`, `sessionId` |

**Repository layer** (`src/data/`): toàn bộ màn hình chỉ gọi `repo.*`, không gọi `api()` trực tiếp.
- `repo.mutate(type, payload)`: một transaction Dexie cập nhật store tương ứng **và** thêm dòng outbox. Có reducer cho từng `type` để **gộp** thao tác (thay cho `normalizeOfflineQueueEntries`): sửa nhiều lần cùng preference thì gộp, tạo rồi xoá local thì huỷ cả hai, sửa set chưa sync thì gập vào `log` đang chờ.
- `repo.use*()`: hook đọc dùng Dexie `liveQuery` để UI tự cập nhật khi dữ liệu local đổi.

**Sync engine** (`src/data/sync.js`):
- Chạy đơn luồng (khoá bằng `navigator.locks`), chỉ một flush tại một thời điểm.
- Kích hoạt: mở app, `online`, `visibilitychange` (hiện và ẩn), `pagehide`, timer 8s khi còn outbox, sau mỗi `repo.mutate` (debounce ngắn).
- Xử lý outbox theo `seq`, gửi kèm `X-Op-Id`. Xử lý lỗi theo bảng mã ở 4.1.
- Hết outbox thì gọi `/api/snapshot` và **đối chiếu**: entity còn thao tác `pending` trong outbox giữ bản local, còn lại thay bằng bản server.
- Không bao giờ chạy khi DB local bị hỏng (cờ `corrupted`), để không đè dữ liệu server bằng thứ sai.

**Bảo vệ lưu trữ:** gọi `navigator.storage.persist()` lúc khởi động. Đọc `navigator.storage.estimate()` và cảnh báo khi dùng quá ~80%. Có nút **xuất outbox ra JSON** phòng khi cần cứu dữ liệu. Nếu DB mở lỗi thì hiện màn hình khôi phục thay vì crash.

## 5. Kế hoạch theo giai đoạn

Mỗi giai đoạn tự đứng được, có thể dừng giữa chừng và commit riêng.

### GĐ0: Server nền tảng (tương thích ngược)
Việc: thêm `users.session_id` và luồng `SESSION_REPLACED`; bảng `applied_ops` + middleware `X-Op-Id`; mã lỗi `code` cho mọi lỗi; cột `client_id` + resolve `c:<uuid>`; `/api/snapshot`; `schemaVersion` trong `/api/health`.
Tương thích: client cũ vẫn chạy vì chưa gửi `X-Op-Id` và vẫn dùng id số.
Xong khi: test server (mục 7) pass, client hiện tại không bị ảnh hưởng.

### GĐ1: Dexie + outbox + migrate
Việc: thêm Dexie, định nghĩa schema; chuyển **outbox** từ localStorage sang IndexedDB; nhập `gymOfflineQueue:<uid>` cũ vào outbox một lần (cờ `migrationState`); chế độ `dual` (ghi cả hai nơi, đọc IndexedDB) trong một phiên bản; `persist()`, cảnh báo quota, flush ở `pagehide`; trạng thái sync chuẩn (`offline / syncing / pending / error / auth / ok`).
Rollback: nếu IndexedDB lỗi, rơi về localStorage (vẫn còn bản ghi song song).
Xong khi: cùng hành vi cũ nhưng lưu trong IndexedDB, queue cũ được nhập đầy đủ.

### GĐ2: Id do client sinh
Việc: tạo group, routine, session, rule, cân nặng bằng UUID; gửi `client_id` và dùng `c:<uuid>` làm tham chiếu; **xoá** `groupIdMap`, `routineIdMap`, `sessionIdMap`, logic remap và các lỗi "has not synced yet".
Xong khi: không còn chuỗi `offline_` trong code và flush không cần map id.

### GĐ3: Repository và đọc từ DB local
Chuyển từng nhóm màn hình, **theo thứ tự rủi ro**: (1) màn tập (log set, hoàn tất, xoá) vì quan trọng nhất; (2) group, routine, schedule; (3) cân nặng, ghi chú, preferences, settings; (4) dashboard, lịch sử, phân tích (đọc snapshot). Mỗi nhóm gỡ các hàm `applyOffline*` tương ứng sau khi xong. Gỡ `gymStore` và cache GET cũ ở cuối.
Xong khi: không còn `applyOffline*` và `localStorage` cho dữ liệu app.

### GĐ4: UI trạng thái sync và phiên bị thay thế
Việc: màn hình "Trạng thái đồng bộ" (liệt kê thao tác `pending`/`failed` kèm `lastError`, nút thử lại, bỏ, xuất JSON); badge `⟲` từng item tra từ outbox; màn hình `SESSION_REPLACED`.
Xong khi: người dùng thấy và xử lý được mọi thao tác kẹt.

### GĐ5: Kiểm thử và dọn dẹp
Test (mục 7), tắt hẳn localStorage dual-write, cập nhật README, bump version.

## 6. Luồng phiên 1 thiết bị

1. Thiết bị B đăng nhập: server đổi `session_id`, token A không còn hợp lệ.
2. A đang online: nhận SSE hoặc lần gọi API kế tiếp trả `SESSION_REPLACED`. A **dừng sync nhưng giữ nguyên outbox**.
3. A hiện màn hình: *"Tài khoản đang dùng ở thiết bị khác. Còn N thay đổi chưa đồng bộ."* Hai nút: **Đăng nhập lại và gửi tiếp** (A đá B ra, outbox được đẩy tiếp) hoặc **Bỏ thay đổi chưa gửi và đăng xuất**.
4. A đang offline khi B đăng nhập: không biết gì tới lúc online lần sau, rồi vào luồng ở bước 2.
5. Đăng xuất chủ động **không** xoá outbox nếu còn mục chưa sync. Hỏi người dùng trước.

Rủi ro đã biết: nếu A bị mất máy thì thay đổi chưa sync của A mất. Chấp nhận theo quyết định "1 thiết bị".

## 7. Kiểm thử

**Server (`node:test`, thêm script `npm test`):**
- `X-Op-Id` trùng thì trả đúng phản hồi cũ và không tạo thêm bản ghi.
- `c:<uuid>` resolve đúng cho group/routine/session/rule.
- `SESSION_REPLACED` sau khi đăng nhập ở nơi khác; token cũ bị từ chối.
- Mỗi lỗi trả đúng `code`.
- `/api/snapshot` trả đủ dữ liệu và đúng người dùng.

**Client (Vitest, logic thuần):** reducer gộp thao tác outbox (tạo rồi xoá, sửa nhiều lần, sửa set chưa sync); phân loại lỗi theo `code` và đếm lần thử; đối chiếu snapshot giữ bản local khi còn thao tác `pending`.

**E2E (Playwright, `context.setOffline`):**
- Tập offline vài set, hoàn tất, online lại thì lên server đủ, không trùng.
- Tạo group và routine offline, thêm bài tập và gán lịch, rồi sync.
- Xoá thứ vừa tạo offline: server không nhận gì.
- Đăng nhập ở thiết bị thứ hai khi A còn outbox: A giữ outbox, đăng nhập lại thì gửi tiếp.
- Server trả 500 liên tiếp: thao tác chuyển `failed` sau ngưỡng, không chặn các thao tác khác.
- Đóng/mở lại app khi còn outbox: dữ liệu còn nguyên.
- Mất kết nối giữa chừng lúc flush: không mất và không nhân đôi.
- DB local hỏng: không sync đè, hiện màn hình khôi phục.

**Thiết bị thật:** cài PWA lên iPhone, bật chế độ máy bay vài ngày, kiểm tra IndexedDB còn dữ liệu (xác nhận chính sách xoá 7 ngày không áp dụng cho PWA đã cài).

## 8. Rủi ro và cách giảm

| Rủi ro | Giảm |
|---|---|
| GĐ3 đụng mọi màn hình | Chuyển theo nhóm, giữ nhánh cũ đến khi nhóm đó xong, commit riêng mỗi nhóm |
| Migrate làm mất queue cũ | Chế độ `dual`, nhập một lần có cờ, giữ bản localStorage thêm một phiên bản |
| iOS xoá IndexedDB | `persist()`, cảnh báo quota, nút xuất outbox, test trên máy thật |
| Replay trùng bản ghi | `applied_ops` + `client_id` unique |
| Bỏ nhầm thao tác hợp lệ | Chỉ bỏ theo `code` (`NOT_FOUND`, `VALIDATION`), luôn báo người dùng |
| Phiên bị thay thế làm mất dữ liệu | Giữ outbox, cho đăng nhập lại và gửi tiếp |

## 9. Ước lượng

| GĐ | Công sức tương đối |
|---|---|
| 0 Server | Nhỏ-vừa |
| 1 Dexie + outbox | Vừa |
| 2 Id client | Vừa |
| 3 Repository | **Lớn nhất** |
| 4 UI | Nhỏ-vừa |
| 5 Test + dọn dẹp | Vừa |

## 10. Tham khảo
- openGym (AGPL, chỉ lấy ý tưởng): `docs/ARCHITECTURE.md`, `frontend/src/store/useStore.js`: revision, flush `pagehide`, trạng thái sync.
- Liftosaur: `src/utils/persistence.ts`: shard IndexedDB, rollout `legacy → dual → sharded`, test storage corruption.
- Actual Budget (MIT): `packages/crdt`: timestamp HLC (không dùng vì 1 thiết bị, ghi lại để tham khảo).
- Background Sync không chạy trên iOS Safari, nên flush phải do app tự kích hoạt khi mở/hiện/ẩn.
