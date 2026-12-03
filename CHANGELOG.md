# Changelog

Ghi lại các thay đổi đáng chú ý của eWork. Định dạng theo [Keep a Changelog](https://keepachangelog.com/vi/1.1.0/). Mục mới nhất đặt trên cùng.

## [2026-12-03] Sản phẩm (văn bản đi): bỏ bộ lọc, ghi lại toàn bộ

### Thay đổi
- Bỏ bộ lọc loại sản phẩm độc lập không điểm, không rework ở cả 2 nơi trong `office-document-context.service.ts`:
  - Khâu nhập (`upsertOfficeDocumentContext`): bỏ skip `STANDALONE_WITHOUT_SCORE_OR_REWORK`, nay mọi văn bản đi đều được lưu.
  - Khâu liệt kê (`listOfficeDocumentContexts`): bỏ đoạn ẩn sản phẩm độc lập không điểm/rework, nay page Sản phẩm hiện toàn bộ.
- Các bộ lọc khác của văn bản đến không đổi (hạn xử lý, nhiệm vụ đã bỏ, quyền xem).

### Lưu ý dữ liệu
- 9 sản phẩm độc lập không điểm/rework đã có sẵn trong DB sẽ hiện ngay.
- Sản phẩm trước đây bị bỏ qua khi nhập (hoặc đã bị script dọn trước đó) chưa có trong DB; chúng chỉ xuất hiện lại khi extension/eOffice đồng bộ lại các văn bản đi đó.

## [2026-12-03] Tự loại bỏ nhiệm vụ không có ghi chú nguồn

### Thêm mới
- Khi extension gửi một văn bản đến có ghi chú nguồn (`observation.comment`) dưới 10 ký tự, ví dụ rỗng hoặc `[GV]`, hệ thống tự chuyển nhiệm vụ sang **Nhiệm vụ đã bỏ** với lý do "Giao việc nhầm". Người thực hiện được ghi là "Hệ thống (tự động)". Ghi chú dạng `Điểm: x` luôn được giữ lại.
- Quy tắc không áp dụng cho nhiệm vụ đang chờ duyệt loại bỏ, đã có kết quả, đang có khiếu nại điểm chờ duyệt, hoặc đã từng được lãnh đạo khôi phục hay từ chối loại bỏ. Nhiệm vụ tạo tay và nhập tay từ eOffice cũng không bị áp dụng.
- Nhiệm vụ do hệ thống loại bỏ sẽ tự khôi phục khi lần đồng bộ sau mang về ghi chú nguồn đủ dài. Nhiệm vụ do người loại bỏ thì không tự khôi phục.
- Không gửi thông báo cho người làm.

### Dữ liệu
- Đã loại bỏ hàng loạt 1.397 nhiệm vụ cũ theo cùng tiêu chí, người thực hiện ghi là "Hệ thống (loại bỏ hàng loạt)". Bản sao trước khi sửa: `backups-db/officedocumentcontexts-before-bulk-discard-20261203-014957.archive.gz`.

### Thay đổi — Giãn cách worker đồng bộ tình trạng văn bản
- Worker đọc tracklog (`runExtensionStatusOnlyIngest`) giờ nghỉ ngẫu nhiên giữa mỗi lần đọc thay vì bắn một loạt liên tiếp, để không bị eOffice nhận diện là bot. Mặc định: batch 15 văn bản/sprint (trước là 25), nghỉ ~4,5s ±35% (khoảng 3–6s) giữa mỗi văn bản. Nhịp sprint 15 phút giữ nguyên.
- Biến môi trường mới: `EXTENSION_STATUS_INGEST_REQUEST_DELAY_MS` (mặc định 4500), `EXTENSION_STATUS_INGEST_REQUEST_JITTER_PERCENT` (mặc định 35). Đặt delay = 0 để tắt giãn cách. `EXTENSION_STATUS_INGEST_BATCH_SIZE` mặc định đổi 25 → 15.
- Chưa bật lại worker: cờ `EXTENSION_STATUS_SYNC_ENABLED` vẫn để `false`.

## [2026-11-25] Loại bỏ nhiệm vụ và page Nhiệm vụ đã bỏ

Spec: `_bmad-output/implementation-artifacts/spec-office-document-discard.md`

### Thêm mới
- Nút **Loại bỏ** trong modal chi tiết nhiệm vụ (page Văn bản, tab Nhiệm vụ).
  - Lãnh đạo (Trưởng phòng của người làm, Chánh văn phòng, Lãnh đạo xã, Admin) loại bỏ ngay, bắt buộc nhập lý do. Nhiệm vụ không tính KPI và người làm nhận thông báo.
  - Chuyên viên phụ trách bấm **Loại bỏ** thì gửi đề nghị cho lãnh đạo duyệt (luồng "việc không cần làm" cũ).
- Page **KPI → Nhiệm vụ đã bỏ** (`/discarded-tasks`) liệt kê các nhiệm vụ đã loại bỏ, cùng giao diện, bộ lọc và chi tiết với page Văn bản. Lãnh đạo khôi phục từ panel trong chi tiết.
- API `POST /api/office-document-contexts/:id/not-required/discard` (body `{ reason }`). Trả 403 khi không đủ quyền, 400 khi thiếu hoặc quá dài lý do hay không phải văn bản đến, 409 khi đang chờ duyệt, đã bỏ hoặc đã có kết quả.
- Lịch sử loại bỏ có thêm hành động `DISCARDED`.
- Không loại bỏ được nhiệm vụ đang có khiếu nại điểm chờ duyệt (409).
- Khi khôi phục một nhiệm vụ do lãnh đạo loại bỏ trực tiếp, người làm nhận thông báo (luồng cũ chỉ báo cho người đề nghị).

### Thay đổi
- `GET /api/office-document-contexts` mặc định không trả về nhiệm vụ đã loại bỏ (`notRequired.status = CONFIRMED`). Muốn xem thì truyền `notRequiredState=CONFIRMED`. Danh sách nhiệm vụ trong side panel extension vì vậy cũng không còn hiện các việc đã bỏ (báo cáo quá hạn vốn đã loại chúng từ trước).
- Page Văn bản bỏ chip lọc "Không cần làm" (đã chuyển sang page Nhiệm vụ đã bỏ) và giữ chip "Chờ xem xét".
- Đổi nhãn: "Chuyển lại lãnh đạo (việc không cần làm)" thành "Loại bỏ"; "Đã xác nhận không cần làm" thành "Đã loại bỏ".
- Ẩn nút "Khai báo việc" và "Thêm sản phẩm" với nhiệm vụ đã loại bỏ (API vốn đã chặn). Page Nhiệm vụ đã bỏ ẩn chip lọc theo hạn xử lý (việc đã bỏ không còn tính hạn).
- Thông báo: đổi nhãn "Việc không cần làm" thành "Nhiệm vụ đã loại bỏ" (icon cấm, màu xám).
